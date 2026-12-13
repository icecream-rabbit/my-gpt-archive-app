import { getDb } from './db.ts';
import {
  annotateSidebarProjectsWithArchive,
  parseSidebarListContent,
  type ParsedSidebarList,
  type SidebarChatEntry,
  type SidebarProjectGroup,
} from './sidebarListParser.ts';
import { applySortChatsDecisions, type ApplySortDecisionInput, type ApplySortResult } from './sortChats.ts';

export interface TitleListConflict {
  normalized_title: string;
  display_title: string;
  projects: string[];
}

export interface ParsedTitleMatchSource {
  projects: SidebarProjectGroup[];
  ungrouped_chats: SidebarChatEntry[];
  conflicts: TitleListConflict[];
  total_projects: number;
  total_chats: number;
  file_count: number;
  warnings: string[];
}

export interface TitleMatchItem {
  conversation_id: string;
  conversation_title: string;
  source: string;
  message_count: number;
  current_project_id: string | null;
  current_project_name: string | null;
  suggested_project_name: string | null;
  suggested_project_exists: boolean;
  match_kind: 'exact_title' | 'normalized_title' | 'conflict' | 'none';
  matched_list_title: string | null;
  status: 'matched' | 'unchanged' | 'unmatched';
  is_conflict: boolean;
  conflict_projects: string[];
  reason: string;
}

export interface TitleMatchPreviewResult {
  summary: {
    total: number;
    matched_count: number;
    unchanged_count: number;
    unmatched_count: number;
    conflict_count: number;
    exact_match_count: number;
    normalized_match_count: number;
  };
  conflicts: TitleListConflict[];
  items: TitleMatchItem[];
}

interface TitleTargetRow {
  id: string;
  title: string;
  source: string;
  message_count: number;
  project_id: string | null;
  project_name: string | null;
}

/**
 * Normalizes whitespace and Unicode width while keeping letter case intact so
 * exact-cased title matches can be preferred over case-folded matches.
 */
export function normalizeTitleExactTrimmed(raw: string): string {
  return String(raw || '')
    .normalize('NFKC')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Case-insensitive, whitespace-normalized title key used by offline Title Match Sorting.
 */
export function normalizeTitleKey(raw: string): string {
  return normalizeTitleExactTrimmed(raw).toLowerCase();
}

function projectNameFromFilename(filename: string): string {
  const base = String(filename || '')
    .replace(/^.*[\\/]/, '')
    .replace(/\.(?:txt|md|markdown|json|csv)$/i, '')
    .trim();
  return base || 'Imported Project';
}

function normalizeParsedForSingleProjectFile(
  parsed: ParsedSidebarList,
  filename?: string
): ParsedSidebarList {
  if (
    parsed.projects.length === 0 &&
    parsed.ungrouped_chats.length > 0 &&
    filename &&
    filename.includes('.')
  ) {
    const projectName = projectNameFromFilename(filename);
    const warnings = parsed.warnings.filter(
      (w) => !w.includes('No Project groups were detected')
    );
    return {
      ...parsed,
      projects: [
        {
          name: projectName,
          chats: [...parsed.ungrouped_chats],
        },
      ],
      ungrouped_chats: [],
      total_projects: 1,
      total_chats: parsed.ungrouped_chats.length,
      warnings,
    };
  }
  return parsed;
}

export function detectTitleListConflicts(
  projects: SidebarProjectGroup[]
): TitleListConflict[] {
  const byTitleKey = new Map<
    string,
    { displayTitle: string; projectMap: Map<string, string> }
  >();

  for (const grp of projects) {
    const projectName = String(grp?.name || '').trim();
    if (!projectName) continue;
    const projectKey = projectName.toLowerCase();
    for (const chat of Array.isArray(grp.chats) ? grp.chats : []) {
      const displayTitle = normalizeTitleExactTrimmed(chat?.title || '');
      const titleKey = normalizeTitleKey(displayTitle);
      if (!titleKey) continue;
      let bucket = byTitleKey.get(titleKey);
      if (!bucket) {
        bucket = { displayTitle, projectMap: new Map() };
        byTitleKey.set(titleKey, bucket);
      }
      if (!bucket.projectMap.has(projectKey)) {
        bucket.projectMap.set(projectKey, projectName);
      }
    }
  }

  const conflicts: TitleListConflict[] = [];
  for (const [normKey, bucket] of byTitleKey.entries()) {
    if (bucket.projectMap.size > 1) {
      conflicts.push({
        normalized_title: normKey,
        display_title: bucket.displayTitle,
        projects: Array.from(bucket.projectMap.values()),
      });
    }
  }
  conflicts.sort((a, b) => a.display_title.localeCompare(b.display_title));
  return conflicts;
}

function mergeParsedProjectLists(
  parsedSources: ParsedSidebarList[],
  existingProjects: Array<{ id: string; name: string }>
): ParsedTitleMatchSource {
  const projectOrder: string[] = [];
  const mergedProjects = new Map<
    string,
    { name: string; chats: SidebarChatEntry[]; seenTitleKeys: Set<string> }
  >();
  const ungrouped: SidebarChatEntry[] = [];
  const seenUngroupedKeys = new Set<string>();
  const warnings: string[] = [];

  for (const src of parsedSources) {
    for (const w of src.warnings || []) {
      if (!warnings.includes(w)) warnings.push(w);
    }
    for (const grp of src.projects || []) {
      const cleanName = String(grp?.name || '').trim();
      if (!cleanName) continue;
      const projKey = cleanName.toLowerCase();
      let target = mergedProjects.get(projKey);
      if (!target) {
        target = { name: cleanName, chats: [], seenTitleKeys: new Set() };
        mergedProjects.set(projKey, target);
        projectOrder.push(projKey);
      }
      for (const chat of grp.chats || []) {
        const cleanTitle = normalizeTitleExactTrimmed(chat?.title || '');
        const tKey = normalizeTitleKey(cleanTitle);
        if (!tKey || target.seenTitleKeys.has(tKey)) continue;
        target.seenTitleKeys.add(tKey);
        target.chats.push({
          title: cleanTitle,
          ...(chat.external_id ? { external_id: chat.external_id } : {}),
        });
      }
    }
    for (const u of src.ungrouped_chats || []) {
      const cleanTitle = normalizeTitleExactTrimmed(u?.title || '');
      const uKey = normalizeTitleKey(cleanTitle);
      if (!uKey || seenUngroupedKeys.has(uKey)) continue;
      seenUngroupedKeys.add(uKey);
      ungrouped.push({
        title: cleanTitle,
        ...(u.external_id ? { external_id: u.external_id } : {}),
      });
    }
  }

  const combinedProjects: SidebarProjectGroup[] = projectOrder.map((k) => {
    const entry = mergedProjects.get(k)!;
    return {
      name: entry.name,
      chats: entry.chats,
    };
  });

  const annotated = annotateSidebarProjectsWithArchive(
    {
      detected_format: parsedSources[0]?.detected_format || 'text',
      projects: combinedProjects,
      ungrouped_chats: ungrouped,
      total_projects: combinedProjects.length,
      total_chats:
        combinedProjects.reduce((sum, p) => sum + p.chats.length, 0) + ungrouped.length,
      warnings,
    },
    existingProjects
  );

  const conflicts = detectTitleListConflicts(annotated.projects);
  if (conflicts.length > 0) {
    warnings.push(
      `Detected ${conflicts.length} duplicate conversation title${
        conflicts.length === 1 ? '' : 's'
      } appearing in multiple Projects. Ambiguous titles will be left Unmatched.`
    );
  }

  return {
    projects: annotated.projects,
    ungrouped_chats: annotated.ungrouped_chats,
    conflicts,
    total_projects: annotated.projects.length,
    total_chats: annotated.total_chats,
    file_count: parsedSources.length,
    warnings,
  };
}

export function parseTitleMatchFiles(
  files: Array<{ originalname: string; content: string }>
): ParsedTitleMatchSource {
  if (!Array.isArray(files) || files.length === 0) {
    throw new Error('Upload at least one Project TXT, Markdown, CSV, or JSON file.');
  }

  const parsedList: ParsedSidebarList[] = [];
  for (const file of files) {
    const rawParsed = parseSidebarListContent(file.content, file.originalname);
    parsedList.push(normalizeParsedForSingleProjectFile(rawParsed, file.originalname));
  }

  const db = getDb();
  const existingProjects = db.prepare('SELECT id, name FROM projects').all() as Array<{
    id: string;
    name: string;
  }>;
  return mergeParsedProjectLists(parsedList, existingProjects);
}

export function parseTitleMatchText(
  content: string,
  filenameOrFormat?: string
): ParsedTitleMatchSource {
  const rawParsed = parseSidebarListContent(content, filenameOrFormat);
  const normalized = normalizeParsedForSingleProjectFile(rawParsed, filenameOrFormat);
  const db = getDb();
  const existingProjects = db.prepare('SELECT id, name FROM projects').all() as Array<{
    id: string;
    name: string;
  }>;
  return mergeParsedProjectLists([normalized], existingProjects);
}

/**
 * Pure offline title-matching preview.
 * Reads ONLY conversation titles & current project assignments from `conversations`.
 * NEVER reads `messages` or calls any AI provider.
 */
export function previewTitleMatchSort(params: {
  conversation_ids: string[];
  project_lists: SidebarProjectGroup[];
}): TitleMatchPreviewResult {
  const db = getDb();
  const rawConvIds = Array.isArray(params.conversation_ids)
    ? Array.from(new Set(params.conversation_ids.map((id) => String(id || '').trim()).filter(Boolean)))
    : [];

  if (rawConvIds.length === 0) {
    throw new Error('Select at least one conversation to match by title.');
  }

  const cleanProjects: SidebarProjectGroup[] = [];
  const seenProjectKeys = new Set<string>();
  for (const p of Array.isArray(params.project_lists) ? params.project_lists : []) {
    const name = String(p?.name || '').trim();
    if (!name) continue;
    const key = name.toLowerCase();
    if (seenProjectKeys.has(key)) continue;
    seenProjectKeys.add(key);
    cleanProjects.push({
      name,
      chats: Array.isArray(p.chats)
        ? p.chats
            .map((c) => ({
              title: normalizeTitleExactTrimmed(c?.title || ''),
              external_id: c?.external_id || null,
            }))
            .filter((c) => Boolean(c.title))
        : [],
    });
  }

  if (cleanProjects.length === 0) {
    throw new Error('Provide at least one Project title list before running Title Match Sort.');
  }

  const existingDbProjects = db
    .prepare('SELECT id, name FROM projects')
    .all() as Array<{ id: string; name: string }>;
  const existingProjectNames = new Set(existingDbProjects.map((p) => p.name.trim().toLowerCase()));

  // Build normalized title index -> all matching Project entries
  const titleIndex = new Map<
    string,
    Array<{ projectName: string; rawTitle: string; exactTrimmed: string }>
  >();
  for (const grp of cleanProjects) {
    for (const chat of grp.chats) {
      const exactTrimmed = normalizeTitleExactTrimmed(chat.title);
      const normKey = normalizeTitleKey(exactTrimmed);
      if (!normKey) continue;
      const list = titleIndex.get(normKey) || [];
      list.push({
        projectName: grp.name,
        rawTitle: chat.title,
        exactTrimmed,
      });
      titleIndex.set(normKey, list);
    }
  }

  const conflicts = detectTitleListConflicts(cleanProjects);

  // Query conversation titles only (never messages)
  const placeholders = rawConvIds.map(() => '?').join(',');
  const convRows = db
    .prepare(
      `SELECT c.id, c.title, c.source, c.message_count, c.project_id, p.name as project_name
       FROM conversations c
       LEFT JOIN projects p ON c.project_id = p.id
       WHERE c.id IN (${placeholders}) AND c.is_trashed = 0 AND c.merged_into_id IS NULL`
    )
    .all(...rawConvIds) as unknown as TitleTargetRow[];

  const convById = new Map(convRows.map((r) => [r.id, r]));
  const orderedTargets = rawConvIds
    .map((id) => convById.get(id))
    .filter((r): r is TitleTargetRow => Boolean(r));

  if (orderedTargets.length === 0) {
    throw new Error('None of the selected conversations are active or eligible for title matching.');
  }

  let matchedCount = 0;
  let unchangedCount = 0;
  let unmatchedCount = 0;
  let conflictCount = 0;
  let exactMatchCount = 0;
  let normalizedMatchCount = 0;

  const items: TitleMatchItem[] = [];

  for (const conv of orderedTargets) {
    const convExact = normalizeTitleExactTrimmed(conv.title);
    const convKey = normalizeTitleKey(convExact);
    const hits = convKey ? titleIndex.get(convKey) || [] : [];

    // Deduplicate matched projects case-insensitively
    const projectMap = new Map<string, string>();
    for (const h of hits) {
      const pKey = h.projectName.trim().toLowerCase();
      if (!projectMap.has(pKey)) {
        projectMap.set(pKey, h.projectName);
      }
    }
    const uniqueProjects = Array.from(projectMap.values());

    if (uniqueProjects.length === 0) {
      unmatchedCount++;
      items.push({
        conversation_id: conv.id,
        conversation_title: conv.title,
        source: conv.source,
        message_count: conv.message_count,
        current_project_id: conv.project_id,
        current_project_name: conv.project_name,
        suggested_project_name: null,
        suggested_project_exists: false,
        match_kind: 'none',
        matched_list_title: null,
        status: 'unmatched',
        is_conflict: false,
        conflict_projects: [],
        reason: 'No matching title found in the loaded Project lists.',
      });
      continue;
    }

    if (uniqueProjects.length > 1) {
      unmatchedCount++;
      conflictCount++;
      items.push({
        conversation_id: conv.id,
        conversation_title: conv.title,
        source: conv.source,
        message_count: conv.message_count,
        current_project_id: conv.project_id,
        current_project_name: conv.project_name,
        suggested_project_name: null,
        suggested_project_exists: false,
        match_kind: 'conflict',
        matched_list_title: hits[0]?.rawTitle || null,
        status: 'unmatched',
        is_conflict: true,
        conflict_projects: uniqueProjects,
        reason: `Ambiguous title conflict: "${conv.title}" appears in ${uniqueProjects
          .map((p) => `"${p}"`)
          .join(', ')}. Placed in Unmatched for manual review.`,
      });
      continue;
    }

    const targetProject = uniqueProjects[0];
    const exactHit = hits.find((h) => h.exactTrimmed === convExact);
    const chosenHit = exactHit || hits[0];
    const matchKind = exactHit ? 'exact_title' : 'normalized_title';
    if (matchKind === 'exact_title') exactMatchCount++;
    else normalizedMatchCount++;

    const alreadyAssigned =
      Boolean(conv.project_name) &&
      conv.project_name!.trim().toLowerCase() === targetProject.toLowerCase();

    if (alreadyAssigned) {
      unchangedCount++;
    } else {
      matchedCount++;
    }

    items.push({
      conversation_id: conv.id,
      conversation_title: conv.title,
      source: conv.source,
      message_count: conv.message_count,
      current_project_id: conv.project_id,
      current_project_name: conv.project_name,
      suggested_project_name: targetProject,
      suggested_project_exists: existingProjectNames.has(targetProject.toLowerCase()),
      match_kind: matchKind,
      matched_list_title: chosenHit.rawTitle,
      status: alreadyAssigned ? 'unchanged' : 'matched',
      is_conflict: false,
      conflict_projects: [],
      reason:
        matchKind === 'exact_title'
          ? `Exact title match found in "${targetProject}".`
          : `Normalized title match (trimmed/case-insensitive) found in "${targetProject}".`,
    });
  }

  return {
    summary: {
      total: items.length,
      matched_count: matchedCount,
      unchanged_count: unchangedCount,
      unmatched_count: unmatchedCount,
      conflict_count: conflictCount,
      exact_match_count: exactMatchCount,
      normalized_match_count: normalizedMatchCount,
    },
    conflicts,
    items,
  };
}

export function applyTitleMatchDecisions(decisions: ApplySortDecisionInput[]): ApplySortResult {
  return applySortChatsDecisions(decisions);
}
