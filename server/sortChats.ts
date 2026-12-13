import crypto from 'node:crypto';
import { getCurrentProfileId, getDb, runTransaction } from './db.ts';
import {
  DEFAULT_OLLAMA_CHAT_MODEL,
  generateChatCompletion,
  type AiProviderType,
} from './aiProvider.ts';
import { sanitizeSecretFromText } from './credentials.ts';
import { runWithProfileContext } from './profiles.ts';
import type { SidebarProjectGroup } from './sidebarListParser.ts';

export type SortConfidence = 'high' | 'medium' | 'low';
export type SortJobStatus = 'running' | 'completed' | 'stopped' | 'error';

export interface SortSuggestionItem {
  conversation_id: string;
  conversation_title: string;
  source: string;
  message_count: number;
  current_project_id: string | null;
  current_project_name: string | null;
  suggested_project_name: string | null;
  suggested_project_exists: boolean;
  confidence: SortConfidence;
  reason: string;
  match_method: 'exact_sidebar_match' | 'ai_model' | 'error';
  matched_example_title?: string | null;
  status: 'suggested' | 'unchanged' | 'no_match' | 'error';
  error?: string;
}

export interface SortJobSnapshot {
  job_id: string;
  profile_id: string;
  status: SortJobStatus;
  provider: AiProviderType;
  model_label: string | null;
  total: number;
  processed: number;
  suggested_count: number;
  unchanged_count: number;
  no_match_count: number;
  error_count: number;
  current_conversation_id: string | null;
  current_conversation_title: string | null;
  started_at: number;
  updated_at: number;
  finished_at: number | null;
  error: string | null;
  results: SortSuggestionItem[];
}

interface StoredSortJobConfig {
  conversation_ids: string[];
  sidebar_projects: SidebarProjectGroup[];
  provider: AiProviderType;
  use_exact_title_match: boolean;
  custom_endpoint?: string;
  custom_model?: string;
  user_confirmed_external_send?: boolean;
}

interface InternalSortJob extends SortJobSnapshot {
  config: StoredSortJobConfig;
  abortController: AbortController;
  stopRequested: boolean;
}

interface TargetConversationRow {
  id: string;
  title: string;
  source: string;
  model_slug: string | null;
  message_count: number;
  project_id: string | null;
  project_name: string | null;
}

interface SortJobDbRow {
  job_id: string;
  status: string;
  provider: string;
  model_label: string | null;
  total: number;
  processed: number;
  suggested_count: number;
  unchanged_count: number;
  no_match_count: number;
  error_count: number;
  current_conversation_id: string | null;
  current_conversation_title: string | null;
  config_json: string;
  results_json: string;
  error: string | null;
  started_at: number;
  updated_at: number;
  finished_at: number | null;
}

const PROJECT_PALETTE = [
  '#2563EB',
  '#0D9488',
  '#D97706',
  '#7C3AED',
  '#DC2626',
  '#059669',
  '#0284C7',
  '#4F46E5',
];

export const SORT_BATCH_SIZE = 5;
const MAX_JOBS_STORED = 24;
const jobsMap = new Map<string, InternalSortJob>();

function pruneOldJobs() {
  if (jobsMap.size <= MAX_JOBS_STORED) return;
  const completed = Array.from(jobsMap.values())
    .filter((j) => j.status !== 'running')
    .sort((a, b) => a.updated_at - b.updated_at);
  for (const j of completed) {
    if (jobsMap.size <= MAX_JOBS_STORED) break;
    jobsMap.delete(j.job_id);
  }
}

function recomputeJobCounters(job: SortJobSnapshot): void {
  let suggested = 0;
  let unchanged = 0;
  let noMatch = 0;
  let errorCount = 0;
  for (const r of job.results) {
    if (r.status === 'suggested') suggested++;
    else if (r.status === 'unchanged') unchanged++;
    else if (r.status === 'no_match') noMatch++;
    else if (r.status === 'error') errorCount++;
  }
  job.processed = job.results.length;
  job.suggested_count = suggested;
  job.unchanged_count = unchanged;
  job.no_match_count = noMatch;
  job.error_count = errorCount;
}

function persistSortJob(job: InternalSortJob): void {
  try {
    runWithProfileContext(job.profile_id, () => {
      const db = getDb(job.profile_id);
      db.prepare(
        `INSERT INTO sort_chat_jobs (
           job_id, status, provider, model_label,
           total, processed, suggested_count, unchanged_count, no_match_count, error_count,
           current_conversation_id, current_conversation_title,
           config_json, results_json, error,
           started_at, updated_at, finished_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(job_id) DO UPDATE SET
           status = excluded.status,
           provider = excluded.provider,
           model_label = excluded.model_label,
           total = excluded.total,
           processed = excluded.processed,
           suggested_count = excluded.suggested_count,
           unchanged_count = excluded.unchanged_count,
           no_match_count = excluded.no_match_count,
           error_count = excluded.error_count,
           current_conversation_id = excluded.current_conversation_id,
           current_conversation_title = excluded.current_conversation_title,
           config_json = excluded.config_json,
           results_json = excluded.results_json,
           error = excluded.error,
           updated_at = excluded.updated_at,
           finished_at = excluded.finished_at`
      ).run(
        job.job_id,
        job.status,
        job.provider,
        job.model_label,
        job.total,
        job.processed,
        job.suggested_count,
        job.unchanged_count,
        job.no_match_count,
        job.error_count,
        job.current_conversation_id,
        job.current_conversation_title,
        JSON.stringify(job.config),
        JSON.stringify(job.results),
        job.error,
        job.started_at,
        job.updated_at,
        job.finished_at
      );
    });
  } catch {
    // Non-fatal persistence failure (e.g. if profile deleted mid-run)
  }
}

function readSortJobFromDb(jobId: string, profileId: string): InternalSortJob | null {
  try {
    return runWithProfileContext(profileId, () => {
      const db = getDb(profileId);
      const row = db
        .prepare('SELECT * FROM sort_chat_jobs WHERE job_id = ?')
        .get(jobId) as SortJobDbRow | undefined;
      if (!row) return null;

      let parsedResults: SortSuggestionItem[] = [];
      try {
        const rawRes = JSON.parse(row.results_json);
        if (Array.isArray(rawRes)) parsedResults = rawRes as SortSuggestionItem[];
      } catch {
        parsedResults = [];
      }

      let parsedConfig: StoredSortJobConfig = {
        conversation_ids: parsedResults.map((r) => r.conversation_id),
        sidebar_projects: [],
        provider: (row.provider as AiProviderType) || 'ollama',
        use_exact_title_match: false,
      };
      try {
        const rawCfg = JSON.parse(row.config_json);
        if (rawCfg && typeof rawCfg === 'object') {
          parsedConfig = rawCfg as StoredSortJobConfig;
        }
      } catch {
        // fallback to minimal config
      }

      const persistedStatus: SortJobStatus =
        row.status === 'running'
          ? 'stopped'
          : row.status === 'completed' || row.status === 'stopped' || row.status === 'error'
          ? row.status
          : 'stopped';

      return {
        job_id: row.job_id,
        profile_id: profileId,
        status: persistedStatus,
        provider: (row.provider as AiProviderType) || 'ollama',
        model_label: row.model_label,
        total: row.total,
        processed: row.processed,
        suggested_count: row.suggested_count,
        unchanged_count: row.unchanged_count,
        no_match_count: row.no_match_count,
        error_count: row.error_count,
        current_conversation_id: null,
        current_conversation_title: null,
        started_at: row.started_at,
        updated_at: row.updated_at,
        finished_at: row.finished_at ?? row.updated_at,
        error: row.error,
        results: parsedResults,
        config: parsedConfig,
        abortController: new AbortController(),
        stopRequested: false,
      };
    });
  } catch {
    return null;
  }
}

function toPublicSnapshot(job: InternalSortJob): SortJobSnapshot {
  return {
    job_id: job.job_id,
    profile_id: job.profile_id,
    status: job.status,
    provider: job.provider,
    model_label: job.model_label,
    total: job.total,
    processed: job.processed,
    suggested_count: job.suggested_count,
    unchanged_count: job.unchanged_count,
    no_match_count: job.no_match_count,
    error_count: job.error_count,
    current_conversation_id: job.current_conversation_id,
    current_conversation_title: job.current_conversation_title,
    started_at: job.started_at,
    updated_at: job.updated_at,
    finished_at: job.finished_at,
    error: job.error,
    results: [...job.results],
  };
}

function normalizeTitleForExactMatch(raw: string): string {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

function buildConversationExcerpt(conversationId: string): string {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT role, content
       FROM messages
       WHERE conversation_id = ? AND is_active_branch = 1
       ORDER BY sequence_order ASC`
    )
    .all(conversationId) as Array<{ role: string; content: string }>;

  if (rows.length === 0) return '(No messages recorded)';

  const picked: Array<{ role: string; content: string }> = [];
  if (rows.length <= 4) {
    picked.push(...rows);
  } else {
    picked.push(rows[0], rows[1], rows[rows.length - 2], rows[rows.length - 1]);
  }

  let budget = 1800;
  const parts: string[] = [];
  for (const m of picked) {
    const cleaned = String(m.content || '').replace(/\s+/g, ' ').trim();
    if (!cleaned) continue;
    const chunk = `[${m.role}]: ${cleaned.slice(0, 500)}`;
    if (budget - chunk.length < 0 && parts.length > 0) break;
    parts.push(chunk);
    budget -= chunk.length;
  }
  return parts.join('\n') || '(Empty message content)';
}

function buildSidebarStructurePromptSection(projects: SidebarProjectGroup[]): string {
  const maxExamplesPerProject = projects.length > 20 ? 8 : 14;
  return projects
    .map((p, idx) => {
      const examples = p.chats
        .slice(0, maxExamplesPerProject)
        .map((c) => c.title.replace(/\s+/g, ' ').trim())
        .filter(Boolean);
      const overflow =
        p.chats.length > maxExamplesPerProject
          ? ` (+${p.chats.length - maxExamplesPerProject} more)`
          : '';
      return `${idx + 1}. Project: "${p.name}"${
        examples.length > 0
          ? `\n   Example chats: ${examples.map((t) => `"${t}"`).join(', ')}${overflow}`
          : '\n   Example chats: (none listed)'
      }`;
    })
    .join('\n');
}

function extractJsonObjectFromText(raw: string): Record<string, unknown> | null {
  const text = String(raw || '').trim();
  if (!text) return null;

  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // continue
  }

  const fenceMatch = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch) {
    try {
      const parsed = JSON.parse(fenceMatch[1].trim());
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // continue
    }
  }

  const firstBrace = text.indexOf('{');
  const lastBrace = text.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    try {
      const parsed = JSON.parse(text.slice(firstBrace, lastBrace + 1));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  }

  return null;
}

function resolveAllowedProjectName(
  candidate: unknown,
  allowedByLower: Map<string, string>
): string | null {
  if (typeof candidate !== 'string') return null;
  const trimmed = candidate.trim().replace(/^["'`]+|["'`]+$/g, '').trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (
    lower === '__unclassified__' ||
    lower === 'unclassified' ||
    lower === 'uncategorized' ||
    lower === 'none' ||
    lower === 'null' ||
    lower === 'n/a'
  ) {
    return null;
  }
  const exact = allowedByLower.get(lower);
  if (exact) return exact;

  const withoutPrefix = trimmed.replace(/^project:\s*/i, '').trim().toLowerCase();
  return allowedByLower.get(withoutPrefix) || null;
}

function normalizeConfidence(raw: unknown): SortConfidence {
  const s = String(raw || '').trim().toLowerCase();
  if (s === 'high' || s === 'medium' || s === 'low') return s;
  return 'medium';
}

function validateAndBuildContext(
  profileId: string,
  config: {
    conversation_ids: string[];
    sidebar_projects: SidebarProjectGroup[];
    provider: AiProviderType | 'custom_openai';
    use_exact_title_match?: boolean;
    custom_endpoint?: string;
    custom_model?: string;
    user_confirmed_external_send?: boolean;
  }
) {
  const db = getDb(profileId);

  const normalizedProvider: AiProviderType =
    config.provider === 'ollama'
      ? 'ollama'
      : config.provider === 'openai_compatible' || config.provider === 'custom_openai'
      ? 'openai_compatible'
      : 'gemini';

  if (normalizedProvider !== 'ollama' && !config.user_confirmed_external_send) {
    throw new Error(
      'Explicit user confirmation is required before sending conversations to an external or custom AI endpoint.'
    );
  }

  const rawConvIds = Array.isArray(config.conversation_ids)
    ? Array.from(new Set(config.conversation_ids.map((id) => String(id || '').trim()).filter(Boolean)))
    : [];
  if (rawConvIds.length === 0) {
    throw new Error('Select at least one conversation to sort.');
  }
  if (rawConvIds.length > 1000) {
    throw new Error('You can process up to 1,000 conversations per sorting job.');
  }

  const cleanProjects: SidebarProjectGroup[] = [];
  const seenProjectKeys = new Set<string>();
  for (const p of Array.isArray(config.sidebar_projects) ? config.sidebar_projects : []) {
    const name = String(p?.name || '').trim();
    if (!name) continue;
    const key = name.toLowerCase();
    if (seenProjectKeys.has(key)) continue;
    seenProjectKeys.add(key);
    cleanProjects.push({
      name,
      chats: Array.isArray(p.chats)
        ? p.chats
            .map((c) => ({ title: String(c?.title || '').trim(), external_id: c?.external_id || null }))
            .filter((c) => Boolean(c.title))
        : [],
    });
  }

  if (cleanProjects.length === 0) {
    throw new Error('Provide at least one Project from a Sidebar List before starting AI Sort.');
  }

  const settingsRows = db.prepare('SELECT key, value FROM settings').all() as Array<{
    key: string;
    value: string;
  }>;
  const settingsMap: Record<string, string> = {};
  for (const r of settingsRows) settingsMap[r.key] = r.value;

  if (normalizedProvider === 'ollama') {
    // Default chat model is phi4-mini:latest unless customized in Settings -> Optional AI Engine
    const _resolvedModel = (
      config.custom_model ||
      settingsMap.ai_ollama_chat_model ||
      DEFAULT_OLLAMA_CHAT_MODEL
    ).trim();
    void _resolvedModel;
  } else if (normalizedProvider === 'openai_compatible') {
    const endpoint = (
      config.custom_endpoint ||
      settingsMap.ai_openai_url ||
      settingsMap.custom_llm_endpoint ||
      ''
    ).trim();
    const model = (
      config.custom_model ||
      settingsMap.ai_openai_chat_model ||
      settingsMap.custom_llm_model ||
      ''
    ).trim();
    if (!endpoint || !model) {
      throw new Error(
        'OpenAI-compatible endpoint URL and model must be configured in Settings -> Optional AI Engine.'
      );
    }
  } else {
    if (!String(process.env.GEMINI_API_KEY || '').trim()) {
      throw new Error(
        'GEMINI_API_KEY is not configured on the server. Configure Gemini or choose Ollama / OpenAI-Compatible.'
      );
    }
  }

  const placeholders = rawConvIds.map(() => '?').join(',');
  const convRows = db
    .prepare(
      `SELECT c.id, c.title, c.source, c.model_slug, c.message_count, c.project_id, p.name as project_name
       FROM conversations c
       LEFT JOIN projects p ON c.project_id = p.id
       WHERE c.id IN (${placeholders}) AND c.is_trashed = 0 AND c.merged_into_id IS NULL`
    )
    .all(...rawConvIds) as unknown as TargetConversationRow[];

  const convById = new Map(convRows.map((r) => [r.id, r]));
  const orderedTargets = rawConvIds
    .map((id) => convById.get(id))
    .filter((r): r is TargetConversationRow => Boolean(r));

  if (orderedTargets.length === 0) {
    throw new Error('None of the selected conversations are active or eligible for sorting.');
  }

  const existingDbProjects = db
    .prepare('SELECT id, name FROM projects')
    .all() as Array<{ id: string; name: string }>;
  const existingProjectNames = new Set(existingDbProjects.map((p) => p.name.trim().toLowerCase()));

  const allowedProjectByLower = new Map<string, string>();
  const exactTitleToProjects = new Map<string, Array<{ projectName: string; exampleTitle: string }>>();
  for (const grp of cleanProjects) {
    allowedProjectByLower.set(grp.name.toLowerCase(), grp.name);
    for (const chat of grp.chats) {
      const norm = normalizeTitleForExactMatch(chat.title);
      if (!norm) continue;
      const arr = exactTitleToProjects.get(norm) || [];
      arr.push({ projectName: grp.name, exampleTitle: chat.title });
      exactTitleToProjects.set(norm, arr);
    }
  }

  const storedConfig: StoredSortJobConfig = {
    conversation_ids: orderedTargets.map((t) => t.id),
    sidebar_projects: cleanProjects,
    provider: normalizedProvider,
    use_exact_title_match: config.use_exact_title_match !== false,
    custom_endpoint: config.custom_endpoint,
    custom_model: config.custom_model,
    user_confirmed_external_send: Boolean(config.user_confirmed_external_send),
  };

  return {
    normalizedProvider,
    cleanProjects,
    orderedTargets,
    existingProjectNames,
    allowedProjectByLower,
    exactTitleToProjects,
    storedConfig,
  };
}

function scheduleBatchLoop(params: {
  job: InternalSortJob;
  targetsToRun: TargetConversationRow[];
  cleanProjects: SidebarProjectGroup[];
  existingProjectNames: Set<string>;
  allowedProjectByLower: Map<string, string>;
  exactTitleToProjects: Map<string, Array<{ projectName: string; exampleTitle: string }>>;
}): void {
  const {
    job,
    targetsToRun,
    cleanProjects,
    existingProjectNames,
    allowedProjectByLower,
    exactTitleToProjects,
  } = params;
  const profileId = job.profile_id;
  const sidebarSection = buildSidebarStructurePromptSection(cleanProjects);
  const useExactMatch = job.config.use_exact_title_match;

  const systemInstruction = `You organize a user's personal archived AI conversations into their existing ChatGPT Sidebar Project structure.
STRICT RULES:
1. You MUST choose a project ONLY from the provided list of Projects (exact spelling). Never invent, rename, merge, or abbreviate project names.
2. If the conversation does not fit any provided Project clearly, return "__UNCLASSIFIED__".
3. Respond with ONLY a valid JSON object (no surrounding markdown prose):
{"project":"<Exact Project Name or __UNCLASSIFIED__>","confidence":"high|medium|low","reason":"<one concise sentence explaining why>"}`;

  void (async () => {
    try {
      for (let batchStart = 0; batchStart < targetsToRun.length; batchStart += SORT_BATCH_SIZE) {
        if (job.stopRequested || job.abortController.signal.aborted) {
          break;
        }
        const batch = targetsToRun.slice(batchStart, batchStart + SORT_BATCH_SIZE);

        for (const conv of batch) {
          if (job.stopRequested || job.abortController.signal.aborted) {
            break;
          }

          job.current_conversation_id = conv.id;
          job.current_conversation_title = conv.title;
          job.updated_at = Date.now();

          let suggestion: SortSuggestionItem;

          try {
            const normConvTitle = normalizeTitleForExactMatch(conv.title);
            const exactHits = useExactMatch ? exactTitleToProjects.get(normConvTitle) || [] : [];
            const uniqueExactProjects = Array.from(new Set(exactHits.map((h) => h.projectName)));

            if (uniqueExactProjects.length === 1) {
              const targetProject = uniqueExactProjects[0];
              const alreadyAssigned =
                Boolean(conv.project_name) &&
                conv.project_name!.trim().toLowerCase() === targetProject.toLowerCase();
              suggestion = {
                conversation_id: conv.id,
                conversation_title: conv.title,
                source: conv.source,
                message_count: conv.message_count,
                current_project_id: conv.project_id,
                current_project_name: conv.project_name,
                suggested_project_name: targetProject,
                suggested_project_exists: existingProjectNames.has(targetProject.toLowerCase()),
                confidence: 'high',
                reason: `Exact title match found under "${targetProject}" in the imported sidebar list.`,
                match_method: 'exact_sidebar_match',
                matched_example_title: exactHits[0].exampleTitle,
                status: alreadyAssigned ? 'unchanged' : 'suggested',
              };
            } else {
              const excerpt = runWithProfileContext(profileId, () => buildConversationExcerpt(conv.id));
              const userPrompt = `User's Sidebar Project Structure (choose ONLY from these exact Project names):
${sidebarSection}

Conversation to classify:
- Title: "${conv.title}"
- Source platform: ${conv.source}${conv.model_slug ? ` (${conv.model_slug})` : ''}
- Current archive Project: ${conv.project_name ? `"${conv.project_name}"` : '(Unclassified)'}
- Message count: ${conv.message_count}
- Content excerpt:
${excerpt}

Return JSON only: {"project": "...", "confidence": "high|medium|low", "reason": "..."}`;

              const completion = await runWithProfileContext(profileId, () => {
                const activeDb = getDb(profileId);
                return generateChatCompletion({
                  db: activeDb,
                  providerOverride: job.provider,
                  customEndpointOverride: job.config.custom_endpoint,
                  customModelOverride: job.config.custom_model,
                  systemInstruction,
                  userPrompt,
                  signal: job.abortController.signal,
                });
              });

              if (job.stopRequested || job.abortController.signal.aborted) {
                break;
              }

              if (!job.model_label) {
                job.model_label = completion.modelLabel;
              }

              const parsedJson = extractJsonObjectFromText(completion.text);
              const rawSuggested = parsedJson
                ? parsedJson.project ?? parsedJson.suggested_project ?? parsedJson.project_name
                : null;
              const resolvedProject = resolveAllowedProjectName(rawSuggested, allowedProjectByLower);
              const confidence = normalizeConfidence(parsedJson?.confidence);
              const rawReason =
                parsedJson && typeof parsedJson.reason === 'string' && parsedJson.reason.trim()
                  ? parsedJson.reason.trim()
                  : resolvedProject
                  ? `Classified into "${resolvedProject}" based on conversation topic and sidebar examples.`
                  : 'No clear fit found in the provided sidebar projects.';

              if (!resolvedProject) {
                const returnedUnknown =
                  typeof rawSuggested === 'string' &&
                  rawSuggested.trim() &&
                  !['__unclassified__', 'unclassified', 'uncategorized', 'none', 'null'].includes(
                    rawSuggested.trim().toLowerCase()
                  );
                suggestion = {
                  conversation_id: conv.id,
                  conversation_title: conv.title,
                  source: conv.source,
                  message_count: conv.message_count,
                  current_project_id: conv.project_id,
                  current_project_name: conv.project_name,
                  suggested_project_name: null,
                  suggested_project_exists: false,
                  confidence: returnedUnknown ? 'low' : confidence,
                  reason: returnedUnknown
                    ? `Model suggested unrecognized project "${String(rawSuggested).trim()}" — kept unclassified so your project structure is preserved.`
                    : rawReason,
                  match_method: 'ai_model',
                  status: 'no_match',
                };
              } else {
                const alreadyAssigned =
                  Boolean(conv.project_name) &&
                  conv.project_name!.trim().toLowerCase() === resolvedProject.toLowerCase();
                suggestion = {
                  conversation_id: conv.id,
                  conversation_title: conv.title,
                  source: conv.source,
                  message_count: conv.message_count,
                  current_project_id: conv.project_id,
                  current_project_name: conv.project_name,
                  suggested_project_name: resolvedProject,
                  suggested_project_exists: existingProjectNames.has(resolvedProject.toLowerCase()),
                  confidence,
                  reason: rawReason,
                  match_method: 'ai_model',
                  status: alreadyAssigned ? 'unchanged' : 'suggested',
                };
              }
            }
          } catch (err) {
            if (
              job.stopRequested ||
              job.abortController.signal.aborted ||
              (err instanceof Error && err.name === 'AbortError')
            ) {
              break;
            }

            const savedKey = runWithProfileContext(profileId, () => {
              const activeDb = getDb(profileId);
              return (
                activeDb.prepare("SELECT value FROM settings WHERE key = 'ai_openai_api_key'").get() as
                  | { value?: string }
                  | undefined
              )?.value;
            });
            const safeMsg = sanitizeSecretFromText(
              err instanceof Error ? err.message : 'Failed to classify conversation.',
              savedKey ? [savedKey] : []
            );
            suggestion = {
              conversation_id: conv.id,
              conversation_title: conv.title,
              source: conv.source,
              message_count: conv.message_count,
              current_project_id: conv.project_id,
              current_project_name: conv.project_name,
              suggested_project_name: null,
              suggested_project_exists: false,
              confidence: 'low',
              reason: safeMsg,
              match_method: 'error',
              status: 'error',
              error: safeMsg,
            };
          }

          // Replace existing result entry if retrying same conversation ID, otherwise append
          const existingIdx = job.results.findIndex(
            (r) => r.conversation_id === suggestion.conversation_id
          );
          if (existingIdx !== -1) {
            job.results[existingIdx] = suggestion;
          } else {
            job.results.push(suggestion);
          }

          recomputeJobCounters(job);
          job.updated_at = Date.now();
          // Incremental SQLite save after each completed result
          persistSortJob(job);
        }

        // Yield between small batches so API requests and stop controls stay responsive
        if (
          batchStart + SORT_BATCH_SIZE < targetsToRun.length &&
          !job.stopRequested &&
          !job.abortController.signal.aborted
        ) {
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
      }

      if (job.stopRequested || job.abortController.signal.aborted) {
        job.status = 'stopped';
      } else {
        job.status = 'completed';
      }
    } catch (err) {
      if (job.stopRequested || job.abortController.signal.aborted) {
        job.status = 'stopped';
      } else {
        job.status = 'error';
        job.error = sanitizeSecretFromText(
          err instanceof Error ? err.message : 'AI sorting job failed unexpectedly.'
        );
      }
    } finally {
      job.current_conversation_id = null;
      job.current_conversation_title = null;
      job.finished_at = Date.now();
      job.updated_at = job.finished_at;
      persistSortJob(job);
    }
  })();
}

export function startSortChatsJob(params: {
  conversation_ids: string[];
  sidebar_projects: SidebarProjectGroup[];
  provider: AiProviderType | 'custom_openai';
  use_exact_title_match?: boolean;
  custom_endpoint?: string;
  custom_model?: string;
  user_confirmed_external_send?: boolean;
}): SortJobSnapshot {
  const profileId = getCurrentProfileId();
  const ctx = validateAndBuildContext(profileId, params);

  const now = Date.now();
  const jobId = crypto.randomUUID();
  const job: InternalSortJob = {
    job_id: jobId,
    profile_id: profileId,
    status: 'running',
    provider: ctx.normalizedProvider,
    model_label: null,
    total: ctx.orderedTargets.length,
    processed: 0,
    suggested_count: 0,
    unchanged_count: 0,
    no_match_count: 0,
    error_count: 0,
    current_conversation_id: ctx.orderedTargets[0].id,
    current_conversation_title: ctx.orderedTargets[0].title,
    started_at: now,
    updated_at: now,
    finished_at: null,
    error: null,
    results: [],
    config: ctx.storedConfig,
    abortController: new AbortController(),
    stopRequested: false,
  };

  pruneOldJobs();
  jobsMap.set(jobId, job);
  persistSortJob(job);

  scheduleBatchLoop({
    job,
    targetsToRun: ctx.orderedTargets,
    cleanProjects: ctx.cleanProjects,
    existingProjectNames: ctx.existingProjectNames,
    allowedProjectByLower: ctx.allowedProjectByLower,
    exactTitleToProjects: ctx.exactTitleToProjects,
  });

  return toPublicSnapshot(job);
}

export function retrySortChatsJob(
  jobId: string,
  mode: 'failed_and_unprocessed' | 'all' = 'failed_and_unprocessed',
  profileId?: string
): SortJobSnapshot | null {
  const targetProfile = profileId || getCurrentProfileId();
  let job = jobsMap.get(jobId);
  if (job && job.profile_id !== targetProfile) {
    return null;
  }
  if (!job) {
    const fromDb = readSortJobFromDb(jobId, targetProfile);
    if (!fromDb) return null;
    job = fromDb;
    pruneOldJobs();
    jobsMap.set(jobId, job);
  }

  if (job.status === 'running') {
    throw new Error('Cannot retry while this sorting job is currently running. Stop it first.');
  }

  const ctx = validateAndBuildContext(targetProfile, {
    ...job.config,
    // Keep external confirmation that was verified when job was started
    user_confirmed_external_send:
      job.config.provider === 'ollama'
        ? false
        : Boolean(job.config.user_confirmed_external_send ?? true),
  });

  let targetsToRun: TargetConversationRow[];
  if (mode === 'all') {
    job.results = [];
    targetsToRun = ctx.orderedTargets;
  } else {
    const succeededIds = new Set(
      job.results.filter((r) => r.status !== 'error').map((r) => r.conversation_id)
    );
    // Keep all successful results; strip prior error entries so they are re-evaluated cleanly
    job.results = job.results.filter((r) => r.status !== 'error');
    targetsToRun = ctx.orderedTargets.filter((t) => !succeededIds.has(t.id));
  }

  if (targetsToRun.length === 0) {
    throw new Error('No failed or remaining unprocessed conversations need retry.');
  }

  job.status = 'running';
  job.stopRequested = false;
  job.abortController = new AbortController();
  job.error = null;
  job.finished_at = null;
  job.total = ctx.orderedTargets.length;
  job.current_conversation_id = targetsToRun[0].id;
  job.current_conversation_title = targetsToRun[0].title;
  recomputeJobCounters(job);
  job.updated_at = Date.now();

  persistSortJob(job);

  scheduleBatchLoop({
    job,
    targetsToRun,
    cleanProjects: ctx.cleanProjects,
    existingProjectNames: ctx.existingProjectNames,
    allowedProjectByLower: ctx.allowedProjectByLower,
    exactTitleToProjects: ctx.exactTitleToProjects,
  });

  return toPublicSnapshot(job);
}

export function getSortChatsJob(jobId: string, profileId?: string): SortJobSnapshot | null {
  const targetProfile = profileId || getCurrentProfileId();
  const job = jobsMap.get(jobId);
  if (job) {
    if (job.profile_id !== targetProfile) return null;
    return toPublicSnapshot(job);
  }
  const fromDb = readSortJobFromDb(jobId, targetProfile);
  if (!fromDb) return null;
  return toPublicSnapshot(fromDb);
}

export function stopSortChatsJob(jobId: string, profileId?: string): SortJobSnapshot | null {
  const targetProfile = profileId || getCurrentProfileId();
  const job = jobsMap.get(jobId);
  if (!job || job.profile_id !== targetProfile) return null;

  if (job.status === 'running') {
    job.stopRequested = true;
    job.status = 'stopped';
    job.current_conversation_id = null;
    job.current_conversation_title = null;
    job.finished_at = Date.now();
    job.updated_at = job.finished_at;
    try {
      job.abortController.abort();
    } catch {
      // ignore
    }
    persistSortJob(job);
  }
  return toPublicSnapshot(job);
}

export interface ApplySortDecisionInput {
  conversation_id: string;
  target_project_name: string | null;
}

export interface ApplySortResult {
  ok: boolean;
  applied_count: number;
  skipped_count: number;
  created_projects: Array<{ id: string; name: string }>;
}

export function applySortChatsDecisions(decisions: ApplySortDecisionInput[]): ApplySortResult {
  const db = getDb();
  const cleanDecisions = Array.isArray(decisions)
    ? decisions
        .map((d) => ({
          conversation_id: String(d?.conversation_id || '').trim(),
          target_project_name:
            typeof d?.target_project_name === 'string' && d.target_project_name.trim()
              ? d.target_project_name.trim()
              : null,
        }))
        .filter((d) => Boolean(d.conversation_id))
    : [];

  if (cleanDecisions.length === 0) {
    throw new Error('Select at least one approved suggestion to apply.');
  }

  const now = Date.now();
  const createdProjects: Array<{ id: string; name: string }> = [];
  let appliedCount = 0;
  let skippedCount = 0;

  runTransaction(db, () => {
    const existingRows = db.prepare('SELECT id, name FROM projects').all() as Array<{
      id: string;
      name: string;
    }>;
    const projectByLowerName = new Map<string, { id: string; name: string }>();
    for (const p of existingRows) {
      projectByLowerName.set(p.name.trim().toLowerCase(), p);
    }

    const insertProjectStmt = db.prepare(
      'INSERT INTO projects (id, name, description, color, is_favorite, created_at, updated_at) VALUES (?, ?, ?, ?, 0, ?, ?)'
    );
    const touchProjectStmt = db.prepare('UPDATE projects SET updated_at = ? WHERE id = ?');
    const getConvStmt = db.prepare(
      'SELECT id, project_id FROM conversations WHERE id = ? AND is_trashed = 0 AND merged_into_id IS NULL'
    );
    const updateConvProjectStmt = db.prepare('UPDATE conversations SET project_id = ? WHERE id = ?');

    const touchedProjectIds = new Set<string>();

    for (const item of cleanDecisions) {
      const conv = getConvStmt.get(item.conversation_id) as
        | { id: string; project_id: string | null }
        | undefined;
      if (!conv) {
        skippedCount++;
        continue;
      }

      let targetProjectId: string | null = null;
      if (item.target_project_name) {
        const lower = item.target_project_name.toLowerCase();
        let proj = projectByLowerName.get(lower);
        if (!proj) {
          const newId = crypto.randomUUID();
          const color = PROJECT_PALETTE[(existingRows.length + createdProjects.length) % PROJECT_PALETTE.length];
          insertProjectStmt.run(
            newId,
            item.target_project_name,
            'Created from Project Sorting',
            color,
            now,
            now
          );
          proj = { id: newId, name: item.target_project_name };
          projectByLowerName.set(lower, proj);
          createdProjects.push(proj);
        }
        targetProjectId = proj.id;
      }

      if ((conv.project_id || null) === targetProjectId) {
        skippedCount++;
        continue;
      }

      updateConvProjectStmt.run(targetProjectId, conv.id);
      if (targetProjectId) {
        touchedProjectIds.add(targetProjectId);
      }
      appliedCount++;
    }

    for (const pid of touchedProjectIds) {
      touchProjectStmt.run(now, pid);
    }
  });

  return {
    ok: true,
    applied_count: appliedCount,
    skipped_count: skippedCount,
    created_projects: createdProjects,
  };
}
