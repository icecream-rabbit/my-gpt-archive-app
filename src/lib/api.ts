import { getActiveTabProfileId } from './profileSession';
import type {
  AiProviderType,
  ApplySortResult,
  ArchiveMessage,
  ArchiveStats,
  AssistantActivity,
  AssistantMessage,
  AssistantPermissionLevel,
  AssistantSession,
  AssistantSessionDetail,
  AttachmentRelinkResult,
  AttachmentScanReport,
  BackupInspectionResult,
  ConversationSummary,
  Folder,
  GitHubCredentialStatus,
  GitHubUpdateCheckResult,
  ImportInspectionResponse,
  KnowledgePage,
  MessageVersion,
  Note,
  NoteVersion,
  OrderingRepairPreviewResult,
  OrderingRepairSnapshotSummary,
  OrderingScanItem,
  ParsedSidebarList,
  ParsedTitleMatchSource,
  ProfileInfo,
  Project,
  SearchResultItem,
  SidebarProjectGroup,
  SortJobSnapshot,
  Tag,
  TitleMatchPreviewResult,
  TrueMergeRecord,
  TrueMergeSourceSummary,
  UpdatesOverviewResponse,
  VirtualMerge,
} from '../types/archive';

function buildAuthHeaders(existing?: HeadersInit, isFormData = false): HeadersInit {
  const headers = new Headers(existing);
  if (!isFormData && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  const profileId = getActiveTabProfileId();
  if (profileId) {
    headers.set('X-Profile-Id', profileId);
  }
  return headers;
}

export class ApiError extends Error {
  status: number;
  code?: string;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

type MissingProfileRecoveryHandler = () => Promise<string | null>;

let missingProfileRecoveryHandler: MissingProfileRecoveryHandler | null = null;
let inFlightRecoveryPromise: Promise<string | null> | null = null;

export function registerMissingProfileRecovery(
  handler: MissingProfileRecoveryHandler | null
): void {
  missingProfileRecoveryHandler = handler;
}

function runSingleFlightProfileRecovery(): Promise<string | null> {
  if (!missingProfileRecoveryHandler) {
    return Promise.resolve(null);
  }
  if (!inFlightRecoveryPromise) {
    inFlightRecoveryPromise = missingProfileRecoveryHandler().finally(() => {
      inFlightRecoveryPromise = null;
    });
  }
  return inFlightRecoveryPromise;
}

function isRecoverableProfileResponse(status: number, code?: string, msg?: string): boolean {
  if (status === 404 && (code === 'PROFILE_NOT_FOUND' || msg?.includes('Selected profile no longer exists'))) {
    return true;
  }
  if (status === 400 && (code === 'INVALID_PROFILE_ID' || msg?.includes('Invalid profile identifier'))) {
    return true;
  }
  return false;
}

async function requestJson<T>(
  url: string,
  options?: RequestInit,
  allowProfileRecovery = true
): Promise<T> {
  const isFormData = options?.body instanceof FormData;
  const method = (options?.method || 'GET').toUpperCase();
  const res = await fetch(url, {
    ...options,
    headers: buildAuthHeaders(options?.headers, isFormData),
  });
  if (!res.ok) {
    let msg = `Request failed (${res.status})`;
    let code: string | undefined;
    try {
      const err = await res.json();
      if (err?.error) msg = err.error;
      if (typeof err?.code === 'string') code = err.code;
    } catch {
      // ignore
    }

    const canRecover =
      allowProfileRecovery &&
      missingProfileRecoveryHandler &&
      !url.startsWith('/api/profiles') &&
      !options?.signal?.aborted &&
      isRecoverableProfileResponse(res.status, code, msg);

    if (canRecover) {
      const recoveredId = await runSingleFlightProfileRecovery();
      // Only transparently retry safe idempotent GET requests; never replay mutations!
      if (recoveredId && method === 'GET' && !options?.signal?.aborted) {
        return requestJson<T>(url, options, false);
      }
    }

    throw new ApiError(msg, res.status, code);
  }
  return res.json() as Promise<T>;
}

export const api = {
  // Profiles
  listProfiles: () =>
    requestJson<{
      default_profile_id: string;
      fallback_legacy: boolean;
      profiles: ProfileInfo[];
    }>('/api/profiles'),

  createProfile: (name: string) =>
    requestJson<{ profile: ProfileInfo }>('/api/profiles', {
      method: 'POST',
      body: JSON.stringify({ name }),
    }),

  renameProfile: (id: string, name: string) =>
    requestJson<{ profile: ProfileInfo }>(`/api/profiles/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ name }),
    }),

  deleteProfile: (id: string) =>
    requestJson<{ ok: boolean }>(`/api/profiles/${encodeURIComponent(id)}?confirm=true`, {
      method: 'DELETE',
    }),

  downloadProfileBackup: async (profileId: string) => {
    const res = await fetch(`/api/profiles/${encodeURIComponent(profileId)}/backup`, {
      headers: buildAuthHeaders(undefined, true),
    });
    if (!res.ok) {
      let msg = 'Failed to generate profile backup.';
      try {
        const err = await res.json();
        if (err?.error) msg = err.error;
      } catch {
        // ignore
      }
      throw new Error(msg);
    }
    const blob = await res.blob();
    const disp = res.headers.get('Content-Disposition') || '';
    const match = disp.match(/filename="([^"]+)"/);
    triggerBlobDownload(blob, match ? match[1] : 'MyGPTArchive_Backup.zip');
  },

  inspectBackupZip: (file: File) => {
    const fd = new FormData();
    fd.append('file', file);
    return requestJson<BackupInspectionResult>('/api/profiles/restore/inspect', {
      method: 'POST',
      body: fd,
    });
  },

  restoreProfileBackup: (params: {
    file: File;
    mode: 'new_profile' | 'existing_profile';
    targetProfileId?: string;
    newProfileName?: string;
    confirm?: boolean;
  }) => {
    const fd = new FormData();
    fd.append('file', params.file);
    fd.append('mode', params.mode);
    if (params.targetProfileId) fd.append('target_profile_id', params.targetProfileId);
    if (params.newProfileName) fd.append('new_profile_name', params.newProfileName);
    if (params.confirm) fd.append('confirm', 'true');
    return requestJson<{
      ok: boolean;
      profile_id: string;
      profile_name: string;
      restored_conversations: number;
      restored_messages: number;
      restored_attachments: number;
      pre_restore_backup_path?: string;
    }>('/api/profiles/restore', {
      method: 'POST',
      body: fd,
    });
  },

  getStats: () => requestJson<ArchiveStats>('/api/stats'),

  getSettings: () => requestJson<Record<string, string>>('/api/settings'),
  saveSettings: (settings: Record<string, string>) =>
    requestJson<{ ok: boolean }>('/api/settings', {
      method: 'PUT',
      body: JSON.stringify(settings),
    }),

  shutdownServer: () =>
    requestJson<{ ok: boolean; message: string }>('/api/system/shutdown', { method: 'POST' }),

  // Application Updates & Private GitHub Repository
  getHealth: () =>
    requestJson<{
      ok: boolean;
      app: string;
      version: string;
      installed_commit_sha?: string | null;
      git_branch?: string | null;
      git_commit_short?: string | null;
      is_dirty?: boolean;
      verification_status?: 'verified' | 'modified_local' | 'unverified';
      build_id?: string;
      build_date?: string;
      build_source?: string;
      dist_stale?: boolean;
      schema_version: number;
      pid: number;
      uptime_ms: number;
    }>('/api/health'),

  getUpdatesStatus: () => requestJson<UpdatesOverviewResponse>('/api/updates/status'),

  connectGitHubToken: (token: string) =>
    requestJson<{
      ok: boolean;
      credential_status: GitHubCredentialStatus;
      permission_warning: string | null;
    }>('/api/updates/github/connect', {
      method: 'POST',
      body: JSON.stringify({ token }),
    }),

  disconnectGitHubToken: () =>
    requestJson<{ ok: boolean; credential_status: GitHubCredentialStatus }>(
      '/api/updates/github/disconnect',
      { method: 'DELETE' }
    ),

  checkForUpdates: () =>
    requestJson<GitHubUpdateCheckResult>('/api/updates/check', { method: 'POST' }),

  installUpdate: (confirm = true) =>
    requestJson<{
      ok: boolean;
      job_id: string;
      target_version: string;
      previous_version: string;
      target_commit_sha?: string | null;
      message: string;
    }>('/api/updates/install', {
      method: 'POST',
      body: JSON.stringify({ confirm }),
    }),

  // Conversations
  listConversations: (
    params: Record<string, string | number | undefined | null>,
    options?: { signal?: AbortSignal }
  ) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
    }
    return requestJson<{ items: ConversationSummary[]; total: number }>(
      `/api/conversations?${qs.toString()}`,
      options?.signal ? { signal: options.signal } : undefined
    );
  },

  getConversationIds: (params: Record<string, string | number | undefined | null>) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
    }
    return requestJson<{ ids: string[]; total: number }>(
      `/api/conversations/ids?${qs.toString()}`
    );
  },

  listConversationSources: () =>
    requestJson<{ sources: Array<{ source: string; count: number }> }>('/api/conversations/sources'),

  getConversation: (id: string, includeBranches = false) =>
    requestJson<{
      conversation: ConversationSummary & { current_node: string | null; has_raw_json: number };
      messages: ArchiveMessage[];
      branch_message_count: number;
      notes: Note[];
      editable_copies: Array<{ id: string; title: string; updated_at: number }>;
      included_in_merges: Array<{ id: string; title: string }>;
      true_merge_info?: {
        true_merge: Omit<TrueMergeRecord, 'sources'>;
        sources: TrueMergeSourceSummary[];
      } | null;
    }>(`/api/conversations/${id}?includeBranches=${includeBranches ? '1' : '0'}`),

  getRawJson: (id: string) =>
    requestJson<{ raw_json: unknown }>(`/api/conversations/${id}/raw`),

  createConversation: (data: {
    title: string;
    project_id?: string | null;
    folder_id?: string | null;
    messages?: Array<{ role: string; content: string }>;
  }) =>
    requestJson<{ id: string }>('/api/conversations', {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  cloneConversation: (id: string, title?: string) =>
    requestJson<{ id: string; title: string }>(`/api/conversations/${id}/clone`, {
      method: 'POST',
      body: JSON.stringify({ title }),
    }),

  updateConversation: (
    id: string,
    patch: {
      title?: string;
      project_id?: string | null;
      folder_id?: string | null;
      is_favorite?: boolean;
      is_archived?: boolean;
      is_trashed?: boolean;
    }
  ) =>
    requestJson<{ ok: boolean }>(`/api/conversations/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),

  bulkConversations: (
    ids: string[],
    action: string,
    extra?: {
      project_id?: string | null;
      folder_id?: string | null;
      tag_names?: string[];
      confirm?: boolean;
    }
  ) =>
    requestJson<{ ok: boolean; affected: number }>('/api/conversations/bulk', {
      method: 'POST',
      body: JSON.stringify({ ids, action, ...extra }),
    }),

  deleteConversationPermanently: (id: string) =>
    requestJson<{ ok: boolean }>(`/api/conversations/${id}?confirm=true`, {
      method: 'DELETE',
    }),

  // Messages & Version History
  addMessage: (
    conversationId: string,
    role: 'user' | 'assistant' | 'system' | 'developer' | 'tool',
    content: string
  ) =>
    requestJson<{ id: string }>(`/api/conversations/${conversationId}/messages`, {
      method: 'POST',
      body: JSON.stringify({ role, content }),
    }),

  editMessage: (messageId: string, content: string, editor_note?: string) =>
    requestJson<{ ok: boolean }>(`/api/messages/${messageId}`, {
      method: 'PATCH',
      body: JSON.stringify({ content, editor_note }),
    }),

  deleteMessage: (messageId: string) =>
    requestJson<{ ok: boolean; conversation_id: string; remaining_count: number }>(
      `/api/messages/${messageId}`,
      {
        method: 'DELETE',
      }
    ),

  getMessageVersions: (messageId: string) =>
    requestJson<{ versions: MessageVersion[] }>(`/api/messages/${messageId}/versions`),

  restoreMessageVersion: (messageId: string, version_id: string) =>
    requestJson<{ ok: boolean; restored_content: string }>(
      `/api/messages/${messageId}/restore-version`,
      {
        method: 'POST',
        body: JSON.stringify({ version_id }),
      }
    ),

  // Search
  search: (params: Record<string, string | number | undefined | null>) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
    }
    return requestJson<{ results: SearchResultItem[]; total: number }>(
      `/api/search?${qs.toString()}`
    );
  },

  // Projects, Folders, Tags
  listProjects: () => requestJson<{ projects: Project[] }>('/api/projects'),
  createProject: (data: { name: string; description?: string; color?: string }) =>
    requestJson<{ project: Project }>('/api/projects', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  updateProject: (
    id: string,
    patch: { name?: string; description?: string; color?: string; icon?: string; is_favorite?: boolean }
  ) =>
    requestJson<{ ok: boolean }>(`/api/projects/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  deleteProject: (id: string) =>
    requestJson<{ ok: boolean }>(`/api/projects/${id}`, { method: 'DELETE' }),

  listFolders: () => requestJson<{ folders: Folder[] }>('/api/folders'),
  createFolder: (data: { name: string; project_id?: string | null; parent_id?: string | null }) =>
    requestJson<{ folder: Folder }>('/api/folders', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  updateFolder: (
    id: string,
    patch: {
      name?: string;
      project_id?: string | null;
      parent_id?: string | null;
      color?: string;
      icon?: string;
      is_favorite?: boolean;
    }
  ) =>
    requestJson<{ ok: boolean }>(`/api/folders/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  deleteFolder: (id: string) =>
    requestJson<{ ok: boolean }>(`/api/folders/${id}`, { method: 'DELETE' }),

  listTags: () => requestJson<{ tags: Tag[] }>('/api/tags'),
  updateTag: (id: string, patch: { color?: string; icon?: string }) =>
    requestJson<{ ok: boolean }>(`/api/tags/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  addConversationTag: (conversationId: string, name: string) =>
    requestJson<{ tag: Tag }>(`/api/conversations/${conversationId}/tags`, {
      method: 'POST',
      body: JSON.stringify({ name }),
    }),
  removeConversationTag: (conversationId: string, tagId: string) =>
    requestJson<{ ok: boolean }>(`/api/conversations/${conversationId}/tags/${tagId}`, {
      method: 'DELETE',
    }),

  // Virtual Merges
  listMerges: () => requestJson<{ merges: VirtualMerge[] }>('/api/merges'),
  createMerge: (data: {
    title: string;
    description?: string;
    conversation_ids: string[];
    project_id?: string | null;
    folder_id?: string | null;
  }) =>
    requestJson<{ id: string }>('/api/merges', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  getMergeReader: (id: string) =>
    requestJson<{
      merge: Omit<VirtualMerge, 'items'>;
      source_sections: Array<{
        conversation_id: string;
        external_id: string | null;
        title: string;
        position: number;
        start_index: number;
        message_count: number;
        created_at: number;
      }>;
      messages: ArchiveMessage[];
    }>(`/api/merges/${id}/reader`),
  updateMerge: (id: string, patch: { title?: string; description?: string; is_favorite?: boolean }) =>
    requestJson<{ ok: boolean }>(`/api/merges/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  reorderMerge: (id: string, conversation_ids: string[]) =>
    requestJson<{ ok: boolean }>(`/api/merges/${id}/reorder`, {
      method: 'POST',
      body: JSON.stringify({ conversation_ids }),
    }),
  addMergeItem: (id: string, conversation_id: string) =>
    requestJson<{ ok: boolean }>(`/api/merges/${id}/items`, {
      method: 'POST',
      body: JSON.stringify({ conversation_id }),
    }),
  removeMergeItem: (id: string, conversation_id: string) =>
    requestJson<{ ok: boolean }>(`/api/merges/${id}/items/${conversation_id}`, {
      method: 'DELETE',
    }),
  dissolveMerge: (id: string) =>
    requestJson<{ ok: boolean }>(`/api/merges/${id}`, { method: 'DELETE' }),

  // True Merges (Physical Database Merge + Lossless Recovery)
  listTrueMerges: () => requestJson<{ true_merges: TrueMergeRecord[] }>('/api/true-merges'),
  createTrueMerge: (data: {
    title: string;
    conversation_ids: string[];
    project_id?: string | null;
    folder_id?: string | null;
    confirm: boolean;
  }) =>
    requestJson<{
      true_merge_id: string;
      merged_conversation_id: string;
      title: string;
      source_count: number;
      total_messages: number;
      duplicate_skipped_count: number;
    }>('/api/true-merges', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  unmergeTrueMerge: (id: string, confirm = true) =>
    requestJson<{ ok: boolean; restored_conversation_ids: string[] }>(
      `/api/true-merges/${id}/unmerge`,
      {
        method: 'POST',
        body: JSON.stringify({ confirm }),
      }
    ),

  // Notes
  listNotes: (params?: { conversationId?: string; projectId?: string }) => {
    const qs = new URLSearchParams();
    if (params?.conversationId) qs.set('conversationId', params.conversationId);
    if (params?.projectId) qs.set('projectId', params.projectId);
    return requestJson<{ notes: Note[] }>(`/api/notes?${qs.toString()}`);
  },
  createNote: (data: {
    title: string;
    content: string;
    conversation_id?: string | null;
    message_id?: string | null;
    project_id?: string | null;
    folder_id?: string | null;
    note_type?: Note['note_type'];
  }) =>
    requestJson<{ note: Note }>('/api/notes', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  updateNote: (
    id: string,
    patch: { title?: string; content?: string; project_id?: string | null; folder_id?: string | null }
  ) =>
    requestJson<{ ok: boolean }>(`/api/notes/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  getNoteVersions: (id: string) =>
    requestJson<{ versions: NoteVersion[] }>(`/api/notes/${id}/versions`),
  deleteNote: (id: string) =>
    requestJson<{ ok: boolean }>(`/api/notes/${id}`, { method: 'DELETE' }),

  // Knowledge Library
  listKnowledge: () => requestJson<{ pages: KnowledgePage[] }>('/api/knowledge'),
  createKnowledge: (data: Partial<KnowledgePage>) =>
    requestJson<{ page: KnowledgePage }>('/api/knowledge', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  updateKnowledge: (id: string, data: Partial<KnowledgePage>) =>
    requestJson<{ page: KnowledgePage }>(`/api/knowledge/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    }),
  deleteKnowledge: (id: string) =>
    requestJson<{ ok: boolean }>(`/api/knowledge/${id}`, { method: 'DELETE' }),
  extractKnowledgeLocal: (data: {
    conversation_ids: string[];
    category: KnowledgePage['category'];
    title?: string;
    project_id?: string | null;
  }) =>
    requestJson<{ page: KnowledgePage }>('/api/knowledge/extract-local', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  extractKnowledgeAi: (data: {
    conversation_ids: string[];
    category: KnowledgePage['category'];
    title?: string;
    project_id?: string | null;
    provider: AiProviderType | 'custom_openai';
    custom_endpoint?: string;
    custom_model?: string;
    user_confirmed_external_send: boolean;
  }) =>
    requestJson<{ page: KnowledgePage }>('/api/knowledge/extract-ai', {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  listOllamaModels: (url: string) =>
    requestJson<{
      baseUrl: string;
      models: Array<{ name: string; size?: number; modified_at?: string }>;
    }>('/api/ai/ollama/models', {
      method: 'POST',
      body: JSON.stringify({ url }),
    }),

  testOllamaChatModel: (data: { url?: string; model?: string }) =>
    requestJson<{
      ok: boolean;
      model: string;
      endpoint: string;
      message: string;
    }>('/api/ai/ollama/test-chat', {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  testOllamaEmbeddingModel: (data: { url?: string; model?: string }) =>
    requestJson<{
      ok: boolean;
      model: string;
      endpoint: string;
      dimensions: number;
      message: string;
    }>('/api/ai/ollama/test-embedding', {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  testAiConnection: (data: {
    provider: AiProviderType | 'custom_openai';
    url?: string;
    model?: string;
    apiKey?: string;
  }) =>
    requestJson<{
      ok: boolean;
      provider: AiProviderType;
      message: string;
      models?: Array<{ name: string; size?: number; modified_at?: string }>;
    }>('/api/ai/test', {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  // Title Match Sort (Offline, Pure Program)
  parseTitleMatchFiles: (files: File[]) => {
    const fd = new FormData();
    for (const f of files) {
      fd.append('files', f);
    }
    return requestJson<ParsedTitleMatchSource>('/api/title-sort/parse-files', {
      method: 'POST',
      body: fd,
    });
  },

  parseTitleMatchText: (content: string, format?: string) =>
    requestJson<ParsedTitleMatchSource>('/api/title-sort/parse-text', {
      method: 'POST',
      body: JSON.stringify({ content, format }),
    }),

  previewTitleMatchSort: (data: {
    conversation_ids: string[];
    project_lists: SidebarProjectGroup[];
  }) =>
    requestJson<TitleMatchPreviewResult>('/api/title-sort/preview', {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  applyTitleMatchSort: (
    decisions: Array<{ conversation_id: string; target_project_name: string | null }>
  ) =>
    requestJson<ApplySortResult>('/api/title-sort/apply', {
      method: 'POST',
      body: JSON.stringify({ decisions }),
    }),

  // Context AI Sort Chats
  parseSidebarListFile: (file: File) => {
    const fd = new FormData();
    fd.append('file', file);
    return requestJson<ParsedSidebarList>('/api/sort-chats/parse', {
      method: 'POST',
      body: fd,
    });
  },

  parseSidebarListText: (content: string, format?: string) =>
    requestJson<ParsedSidebarList>('/api/sort-chats/parse', {
      method: 'POST',
      body: JSON.stringify({ content, format }),
    }),

  startSortChatsJob: (data: {
    conversation_ids: string[];
    sidebar_projects: SidebarProjectGroup[];
    provider: AiProviderType | 'custom_openai';
    use_exact_title_match?: boolean;
    custom_endpoint?: string;
    custom_model?: string;
    user_confirmed_external_send?: boolean;
  }) =>
    requestJson<{ job: SortJobSnapshot }>('/api/sort-chats/jobs', {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  getSortChatsJob: (jobId: string) =>
    requestJson<{ job: SortJobSnapshot }>(`/api/sort-chats/jobs/${encodeURIComponent(jobId)}`),

  stopSortChatsJob: (jobId: string) =>
    requestJson<{ job: SortJobSnapshot }>(
      `/api/sort-chats/jobs/${encodeURIComponent(jobId)}/stop`,
      { method: 'POST' }
    ),

  retrySortChatsJob: (
    jobId: string,
    mode: 'failed_and_unprocessed' | 'all' = 'failed_and_unprocessed'
  ) =>
    requestJson<{ job: SortJobSnapshot }>(
      `/api/sort-chats/jobs/${encodeURIComponent(jobId)}/retry`,
      {
        method: 'POST',
        body: JSON.stringify({ mode }),
      }
    ),

  applySortChats: (
    decisions: Array<{ conversation_id: string; target_project_name: string | null }>
  ) =>
    requestJson<ApplySortResult>('/api/sort-chats/apply', {
      method: 'POST',
      body: JSON.stringify({ decisions }),
    }),

  // AI Assistant
  listAssistantSessions: () =>
    requestJson<{ sessions: AssistantSession[] }>('/api/assistant/sessions'),

  createAssistantSession: (data?: {
    title?: string;
    permission_level?: AssistantPermissionLevel;
    provider?: AiProviderType | 'custom_openai';
    scoped_project_ids?: string[];
    scoped_conversation_ids?: string[];
  }) =>
    requestJson<{ session: AssistantSession }>('/api/assistant/sessions', {
      method: 'POST',
      body: JSON.stringify(data || {}),
    }),

  getAssistantSession: (sessionId: string) =>
    requestJson<AssistantSessionDetail>(`/api/assistant/sessions/${encodeURIComponent(sessionId)}`),

  updateAssistantSession: (
    sessionId: string,
    patch: {
      title?: string;
      permission_level?: AssistantPermissionLevel;
      provider?: AiProviderType | 'custom_openai';
      scoped_project_ids?: string[];
      scoped_conversation_ids?: string[];
    }
  ) =>
    requestJson<{ session: AssistantSession }>(
      `/api/assistant/sessions/${encodeURIComponent(sessionId)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(patch),
      }
    ),

  deleteAssistantSession: (sessionId: string) =>
    requestJson<{ ok: boolean }>(`/api/assistant/sessions/${encodeURIComponent(sessionId)}`, {
      method: 'DELETE',
    }),

  instructAssistant: (
    sessionId: string,
    data: {
      instruction: string;
      permission_level?: AssistantPermissionLevel;
      provider?: AiProviderType | 'custom_openai';
      user_confirmed_external_send?: boolean;
      request_id?: string;
    },
    options?: { signal?: AbortSignal }
  ) =>
    requestJson<{
      cancelled?: boolean;
      user_message: AssistantMessage;
      assistant_message: AssistantMessage;
      activity: AssistantActivity;
      session: AssistantSession;
    }>(`/api/assistant/sessions/${encodeURIComponent(sessionId)}/instruct`, {
      method: 'POST',
      body: JSON.stringify(data),
      signal: options?.signal,
    }),

  cancelAssistantRequest: (requestId: string) =>
    requestJson<{ cancelled: boolean }>('/api/assistant/cancel', {
      method: 'POST',
      body: JSON.stringify({ request_id: requestId }),
    }),

  listAssistantActivities: (sessionId?: string, limit = 100) => {
    const qs = new URLSearchParams();
    if (sessionId) qs.set('sessionId', sessionId);
    qs.set('limit', String(limit));
    return requestJson<{ activities: AssistantActivity[] }>(`/api/assistant/activities?${qs.toString()}`);
  },

  approveAssistantActivity: (activityId: string, confirmDestructive = false) =>
    requestJson<{ activity: AssistantActivity; message: AssistantMessage }>(
      `/api/assistant/activities/${encodeURIComponent(activityId)}/approve`,
      {
        method: 'POST',
        body: JSON.stringify({ confirm_destructive: confirmDestructive }),
      }
    ),

  rejectAssistantActivity: (activityId: string, reason?: string) =>
    requestJson<{ activity: AssistantActivity; message: AssistantMessage }>(
      `/api/assistant/activities/${encodeURIComponent(activityId)}/reject`,
      {
        method: 'POST',
        body: JSON.stringify({ reason }),
      }
    ),

  undoAssistantActivity: (activityId: string) =>
    requestJson<{
      undone_activity: AssistantActivity;
      audit_activity: AssistantActivity;
      message: AssistantMessage;
    }>(`/api/assistant/activities/${encodeURIComponent(activityId)}/undo`, {
      method: 'POST',
    }),

  undoLatestAssistantActivity: (sessionId?: string) =>
    requestJson<{
      undone_activity: AssistantActivity;
      audit_activity: AssistantActivity;
      message: AssistantMessage;
    }>('/api/assistant/undo-latest', {
      method: 'POST',
      body: JSON.stringify(sessionId ? { session_id: sessionId } : {}),
    }),

  // Import / Export / Backup
  inspectImport: (file: File) => {
    const fd = new FormData();
    fd.append('file', file);
    return requestJson<ImportInspectionResponse>('/api/import/inspect', {
      method: 'POST',
      body: fd,
    });
  },
  inspectImportBatch: (
    files: File[],
    onProgress?: (pct: number, stage: 'uploading' | 'parsing') => void
  ): Promise<ImportInspectionResponse> => {
    return new Promise((resolve, reject) => {
      const fd = new FormData();
      for (const file of files) {
        fd.append('files', file, file.name);
      }

      const xhr = new XMLHttpRequest();
      xhr.open('POST', '/api/import/inspect-batch', true);
      const pid = getActiveTabProfileId();
      if (pid) {
        xhr.setRequestHeader('X-Profile-Id', pid);
      }

      xhr.upload.onprogress = (evt) => {
        if (evt.lengthComputable && evt.total > 0) {
          const pct = Math.min(99, Math.round((evt.loaded / evt.total) * 100));
          onProgress?.(pct, 'uploading');
        }
      };

      xhr.upload.onload = () => {
        onProgress?.(100, 'parsing');
      };

      xhr.onerror = () => {
        reject(new Error('Network error while uploading files.'));
      };

      xhr.onload = () => {
        try {
          const data = JSON.parse(xhr.responseText || '{}');
          if (xhr.status >= 200 && xhr.status < 300) {
            resolve(data as ImportInspectionResponse);
          } else {
            reject(new Error(data?.error || `Import inspection failed (${xhr.status}).`));
          }
        } catch {
          reject(new Error(`Invalid server response (${xhr.status}).`));
        }
      };

      xhr.send(fd);
    });
  },
  commitImport: (data: {
    session_id: string;
    decisions: Array<{
      temp_id: string;
      action: 'import' | 'skip' | 'overwrite' | 'copy';
      existing_conversation_id?: string | null;
    }>;
    project_id?: string | null;
    folder_id?: string | null;
    tag_names?: string[];
  }) =>
    requestJson<{ imported: number; skipped: number; overwritten: number; conversation_ids: string[] }>(
      '/api/import/commit',
      {
        method: 'POST',
        body: JSON.stringify(data),
      }
    ),
  getImportLogs: () =>
    requestJson<{
      logs: Array<{
        id: string;
        filename: string;
        format: string;
        total_found: number;
        imported_count: number;
        skipped_count: number;
        overwritten_count: number;
        created_at: number;
      }>;
    }>('/api/import/logs'),

  downloadExport: async (params: {
    scope: string;
    format: string;
    id?: string;
    selectedIds?: string[];
  }) => {
    const res = await fetch('/api/export', {
      method: 'POST',
      headers: buildAuthHeaders(),
      body: JSON.stringify(params),
    });
    if (!res.ok) {
      let msg = 'Export failed.';
      try {
        const err = await res.json();
        if (err?.error) msg = err.error;
      } catch {
        // ignore
      }
      throw new Error(msg);
    }
    const blob = await res.blob();
    const disp = res.headers.get('Content-Disposition') || '';
    const match = disp.match(/filename="([^"]+)"/);
    const filename = match ? match[1] : `export.${params.format}`;
    triggerBlobDownload(blob, filename);
  },

  downloadBackup: async () => {
    const res = await fetch('/api/backup/download', {
      headers: buildAuthHeaders(undefined, true),
    });
    if (!res.ok) throw new Error('Failed to generate backup archive.');
    const blob = await res.blob();
    const disp = res.headers.get('Content-Disposition') || '';
    const match = disp.match(/filename="([^"]+)"/);
    triggerBlobDownload(blob, match ? match[1] : 'my-gpt-archive-backup.zip');
  },

  restoreBackup: (file: File) => {
    const fd = new FormData();
    fd.append('file', file);
    fd.append('confirm', 'true');
    return requestJson<{ ok: boolean; restored_conversations: number; restored_attachments: number }>(
      '/api/backup/restore',
      {
        method: 'POST',
        body: fd,
      }
    );
  },

  // Message Ordering Inspection & Non-Destructive Repair
  scanOrderingIssues: (options?: { onlyProblems?: boolean; limit?: number; signal?: AbortSignal }) => {
    const qs = new URLSearchParams();
    if (options?.onlyProblems) qs.set('onlyProblems', '1');
    if (options?.limit) qs.set('limit', String(options.limit));
    return requestJson<{
      total_scanned: number;
      needs_repair_count: number;
      ambiguous_conversations_count: number;
      items: OrderingScanItem[];
    }>(`/api/ordering-repair/scan?${qs.toString()}`, { signal: options?.signal });
  },

  previewOrderingRepair: (
    data: { conversation_id: string; allow_ai_fallback?: boolean },
    options?: { signal?: AbortSignal }
  ) =>
    requestJson<OrderingRepairPreviewResult>('/api/ordering-repair/preview', {
      method: 'POST',
      body: JSON.stringify(data),
      signal: options?.signal,
    }),

  applyOrderingRepair: (data: {
    conversation_id: string;
    confirm: boolean;
    proposed_order?: Array<{
      message_id: string;
      branch_index: number;
      is_active_branch: number;
    }>;
    source_note?: string;
  }) =>
    requestJson<{
      ok: boolean;
      changed: boolean;
      snapshot_id: string | null;
      conversation_id: string;
      updated_messages: number;
      new_active_count: number;
    }>('/api/ordering-repair/apply', {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  applyBatchOrderingRepair: (
    data: {
      conversation_ids: string[];
      confirm: boolean;
      allow_ai_fallback?: boolean;
    },
    options?: { signal?: AbortSignal }
  ) =>
    requestJson<{
      ok: boolean;
      batch_id: string;
      repaired_count: number;
      skipped_count: number;
      cancelled: boolean;
      snapshot_ids: string[];
    }>('/api/ordering-repair/apply-batch', {
      method: 'POST',
      body: JSON.stringify(data),
      signal: options?.signal,
    }),

  listOrderingSnapshots: (conversationId?: string) => {
    const qs = new URLSearchParams();
    if (conversationId) qs.set('conversationId', conversationId);
    return requestJson<{ snapshots: OrderingRepairSnapshotSummary[] }>(
      `/api/ordering-repair/snapshots?${qs.toString()}`
    );
  },

  undoOrderingRepair: (data: {
    snapshot_id?: string;
    batch_id?: string;
    conversation_id?: string;
    confirm: boolean;
  }) =>
    requestJson<{
      ok: boolean;
      reverted_snapshots: number;
      restored_conversations: string[];
    }>('/api/ordering-repair/undo', {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  // Image Attachment Scan & Relink/Recovery
  scanAttachments: (conversationId?: string) => {
    const qs = new URLSearchParams();
    if (conversationId) qs.set('conversationId', conversationId);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return requestJson<AttachmentScanReport>(`/api/attachments/scan${suffix}`);
  },

  relinkAttachments: (files: File[], conversationId?: string) => {
    const fd = new FormData();
    if (conversationId) {
      fd.append('conversation_id', conversationId);
    }
    for (const file of files) {
      fd.append('files', file);
    }
    return requestJson<AttachmentRelinkResult>('/api/attachments/relink', {
      method: 'POST',
      body: fd,
    });
  },
};

function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
