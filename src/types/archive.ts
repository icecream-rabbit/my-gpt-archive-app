export type ConversationSource =
  | 'chatgpt'
  | 'claude'
  | 'gemini'
  | 'html'
  | 'csv'
  | 'pdf'
  | 'docx'
  | 'json'
  | 'markdown'
  | 'text'
  | 'internal';

export type MessageRole = 'user' | 'assistant' | 'system' | 'developer' | 'tool' | 'unknown';

export type AiProviderType = 'ollama' | 'openai_compatible' | 'gemini';

export type ProvenanceType =
  | 'original_source'
  | 'user_written'
  | 'local_extracted'
  | 'ai_summary'
  | 'ai_suggestion'
  | 'unverified';

export interface MessageAttachment {
  id: string;
  name: string;
  mime_type?: string;
  size?: number;
  file_path?: string;
  asset_pointer?: string;
  original_path?: string;
  width?: number;
  height?: number;
  detected_format?: string;
  preview_supported?: boolean;
  status?: 'available' | 'missing';
  dalle_prompt?: string;
}

export interface Project {
  id: string;
  name: string;
  description: string;
  color: string;
  icon?: string;
  is_favorite: number;
  created_at: number;
  updated_at: number;
  conversation_count?: number;
}

export interface Folder {
  id: string;
  name: string;
  project_id: string | null;
  parent_id: string | null;
  color?: string;
  icon?: string;
  is_favorite: number;
  created_at: number;
  updated_at: number;
  conversation_count?: number;
}

export interface Tag {
  id: string;
  name: string;
  color?: string;
  icon?: string;
  created_at: number;
  usage_count?: number;
}

export type ReaderDisplayMode = 'chat' | 'document' | 'compact';

export interface ConversationSummary {
  id: string;
  external_id: string | null;
  import_hash: string;
  title: string;
  source: ConversationSource;
  is_external: number;
  cloned_from_id: string | null;
  cloned_from_title?: string | null;
  model_slug: string | null;
  project_id: string | null;
  folder_id: string | null;
  is_favorite: number;
  is_archived: number;
  is_trashed: number;
  trashed_at: number | null;
  message_count: number;
  created_at: number;
  updated_at: number;
  imported_at: number;
  tags: Tag[];
  project_name?: string | null;
  project_color?: string | null;
  folder_name?: string | null;
  preview_text?: string | null;
  match_excerpt?: string | null;
  match_message_id?: string | null;
  match_role?: string | null;
  match_in?: 'title' | 'message' | 'project' | 'folder' | 'tag' | null;
  merged_into_id?: string | null;
  is_true_merged?: number;
  true_merge_id?: string | null;
  true_merge_source_count?: number;
}

export interface ArchiveMessage {
  id: string;
  conversation_id: string;
  external_message_id: string | null;
  parent_external_id: string | null;
  branch_index: number;
  is_active_branch: number;
  role: MessageRole;
  author_name: string;
  content: string;
  content_type: string;
  attachments: MessageAttachment[];
  metadata: Record<string, unknown>;
  sequence_order: number;
  created_at: number | null;
  updated_at: number | null;
  is_edited: number;
  source_conversation_id?: string;
  source_conversation_title?: string;
  original_conversation_id?: string | null;
  original_conversation_title?: string | null;
}

export interface MessageVersion {
  id: string;
  message_id: string;
  conversation_id: string;
  version_number: number;
  content: string;
  editor_note: string;
  created_at: number;
}

export interface Note {
  id: string;
  title: string;
  content: string;
  conversation_id: string | null;
  message_id: string | null;
  project_id: string | null;
  folder_id: string | null;
  note_type: 'user_note' | 'ai_summary' | 'ai_suggestion' | 'unverified';
  created_at: number;
  updated_at: number;
  tags?: Tag[];
  conversation_title?: string | null;
}

export interface NoteVersion {
  id: string;
  note_id: string;
  version_number: number;
  title: string;
  content: string;
  created_at: number;
}

export interface MergeItem {
  id: string;
  merge_id: string;
  conversation_id: string;
  position: number;
  added_at: number;
  conversation?: ConversationSummary;
}

export interface VirtualMerge {
  id: string;
  title: string;
  description: string;
  project_id: string | null;
  folder_id: string | null;
  is_favorite: number;
  created_at: number;
  updated_at: number;
  items: MergeItem[];
  total_messages?: number;
}

export interface TrueMergeSourceSummary {
  id: string;
  true_merge_id: string;
  source_conversation_id: string;
  source_title: string;
  source_external_id: string | null;
  source_platform: string;
  position: number;
  original_message_count: number;
}

export interface TrueMergeRecord {
  id: string;
  merged_conversation_id: string;
  title: string;
  status: 'active' | 'unmerged';
  source_count: number;
  total_messages: number;
  duplicate_skipped_count: number;
  created_at: number;
  unmerged_at: number | null;
  merged_conversation_exists?: boolean;
  sources: TrueMergeSourceSummary[];
}

export interface KnowledgeLink {
  id: string;
  knowledge_page_id: string;
  conversation_id: string;
  message_id: string | null;
  excerpt: string;
  created_at: number;
  conversation_title?: string;
  message_role?: string;
  message_created_at?: number | null;
}

export interface KnowledgePage {
  id: string;
  title: string;
  category: 'summary' | 'character' | 'worldbuilding' | 'research' | 'topic' | 'comparison';
  content: string;
  provenance: ProvenanceType;
  model_used: string | null;
  project_id: string | null;
  created_at: number;
  updated_at: number;
  links: KnowledgeLink[];
}

export interface SearchResultItem {
  type: 'message' | 'conversation' | 'note' | 'knowledge';
  id: string;
  conversation_id: string | null;
  message_id: string | null;
  title: string;
  excerpt: string;
  role?: string;
  source?: string;
  created_at: number | null;
  project_id?: string | null;
  folder_id?: string | null;
}

export interface ImportFileStatus {
  file_id: string;
  filename: string;
  size_bytes: number;
  detected_format: string;
  status: 'parsed' | 'error' | 'asset_only';
  error?: string;
  warnings?: string[];
  conversation_count: number;
  duplicate_count: number;
  new_count: number;
}

export interface ImportInspectionItem {
  temp_id: string;
  external_id: string | null;
  import_hash: string;
  title: string;
  source: ConversationSource;
  source_filename?: string;
  source_format?: string;
  model_slug: string | null;
  message_count: number;
  branch_message_count: number;
  attachment_count: number;
  unknown_role_count?: number;
  role_warnings?: string[];
  created_at: number;
  updated_at: number;
  duplicate_status: 'new' | 'exact_duplicate' | 'updated_version' | 'same_title';
  existing_conversation_id: string | null;
  existing_title: string | null;
  existing_updated_at: number | null;
  default_action: 'import' | 'skip' | 'overwrite' | 'copy';
}

export interface ImportInspectionResponse {
  session_id: string;
  filename: string;
  detected_format: string;
  total_conversations: number;
  duplicate_count: number;
  new_count: number;
  total_files?: number;
  failed_files?: number;
  asset_files?: number;
  warnings?: string[];
  files?: ImportFileStatus[];
  items: ImportInspectionItem[];
}

export interface ArchiveStats {
  total_conversations: number;
  active_conversations: number;
  uncategorized_conversations?: number;
  in_project_conversations?: number;
  in_folder_conversations?: number;
  favorite_conversations: number;
  archived_conversations: number;
  trashed_conversations: number;
  total_messages: number;
  total_merges: number;
  total_true_merges?: number;
  total_notes: number;
  total_knowledge_pages: number;
  total_projects: number;
  total_folders: number;
  total_tags: number;
  db_path: string;
  attachments_path: string;
  db_size_bytes: number;
  gemini_configured: boolean;
  profile_id?: string;
  profile_name?: string;
}

export interface ProfileInfo {
  id: string;
  name: string;
  is_default: boolean;
  created_at: number;
  updated_at: number;
  conversation_count: number;
  message_count: number;
  db_size_bytes: number;
  attachments_bytes: number;
  attachments_count: number;
  total_size_bytes: number;
}

export interface BackupInspectionResult {
  valid: boolean;
  app: string;
  backup_format_version: number;
  app_version: string | null;
  profile_id: string | null;
  profile_name: string;
  exported_at: string | null;
  counts: {
    conversations: number;
    messages: number;
    projects: number;
    folders: number;
    tags: number;
    merges: number;
    notes: number;
    knowledge_pages: number;
    attachments: number;
  };
  integrity_verified: boolean;
  has_name_collision: boolean;
  warnings: string[];
}

export interface GitHubCredentialStatus {
  connected: boolean;
  source: 'env' | 'os_credential_store' | 'encrypted_local_store' | 'none';
  storage_backend: string;
  repo: string;
  branch: string;
  username: string | null;
  permission_note: string | null;
  verified_at: number | null;
}

export type BuildVerificationStatus = 'verified' | 'modified_local' | 'unverified';

export type UpdateStatusCategory =
  | 'up_to_date'
  | 'update_available'
  | 'local_unverified'
  | 'github_unavailable';

export interface GitHubUpdateCheckResult {
  ok: boolean;
  repo: string;
  branch: string;
  current_version: string;
  latest_version: string | null;
  current_commit_sha?: string | null;
  latest_commit_sha?: string | null;
  observed_remote_commit_sha?: string | null;
  baseline_unverified?: boolean;
  status_category?: UpdateStatusCategory;
  git_branch?: string | null;
  is_dirty?: boolean;
  verification_status?: BuildVerificationStatus;
  build_id?: string;
  build_date?: string;
  update_available: boolean;
  update_reason?: 'new_version' | 'new_commit' | 'up_to_date' | 'ahead_of_remote';
  release_notes: string | null;
  published_at: string | null;
  checked_at: number;
  connected: boolean;
  error_code?:
    | 'no_credentials'
    | 'auth_failed'
    | 'access_denied'
    | 'offline'
    | 'rate_limited'
    | 'invalid_version'
    | 'unknown';
  error?: string;
}

export type UpdateJobState =
  | 'idle'
  | 'checking'
  | 'downloading'
  | 'verifying'
  | 'prepared'
  | 'stopping_server'
  | 'backing_up'
  | 'installing'
  | 'migrating'
  | 'restarting'
  | 'completed'
  | 'rolling_back'
  | 'rolled_back'
  | 'failed';

export interface UpdateStatusRecord {
  job_id: string | null;
  state: UpdateJobState;
  progress_percent: number;
  downloaded_bytes?: number;
  total_bytes?: number | null;
  step_label: string;
  previous_version: string;
  target_version: string | null;
  installed_version?: string | null;
  installed_commit_sha?: string | null;
  target_commit_sha?: string | null;
  build_id?: string | null;
  build_date?: string | null;
  error: string | null;
  recovered?: boolean;
  updated_at: number;
  completed_at?: number;
}

export interface UpdatesOverviewResponse {
  current_version: string;
  package_version?: string | null;
  version_consistent?: boolean;
  installed_commit_sha?: string | null;
  git_branch?: string | null;
  git_commit_short?: string | null;
  has_git?: boolean;
  is_dirty?: boolean;
  dirty_files_count?: number;
  dist_stale?: boolean;
  verification_status?: BuildVerificationStatus;
  build_id?: string;
  build_date?: string;
  build_source?: string;
  schema_version: number;
  release_date: string | null;
  channel: string;
  data_root_dir: string;
  data_root_source?: string;
  runtime_environment?: string;
  updater_dir: string;
  pre_update_backup_count: number;
  credential_status: GitHubCredentialStatus;
  last_check: GitHubUpdateCheckResult | null;
  update_status: UpdateStatusRecord;
}

export type SidebarListFormat = 'json' | 'markdown' | 'csv' | 'text';

export interface SidebarChatEntry {
  title: string;
  external_id?: string | null;
}

export interface SidebarProjectGroup {
  name: string;
  chats: SidebarChatEntry[];
  exists_in_archive?: boolean;
  existing_project_id?: string | null;
}

export interface ParsedSidebarList {
  detected_format: SidebarListFormat;
  projects: SidebarProjectGroup[];
  ungrouped_chats: SidebarChatEntry[];
  total_projects: number;
  total_chats: number;
  warnings: string[];
}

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

export interface ApplySortResult {
  ok: boolean;
  applied_count: number;
  skipped_count: number;
  created_projects: Array<{ id: string; name: string }>;
}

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

export type AssistantPermissionLevel = 'read' | 'suggest' | 'edit';

export type AssistantActionKind =
  | 'none'
  | 'read_analysis'
  | 'assign_project'
  | 'assign_folder'
  | 'rename_conversation'
  | 'add_tags'
  | 'remove_tags'
  | 'set_favorite'
  | 'set_archived'
  | 'move_to_trash'
  | 'restore_from_trash'
  | 'create_project'
  | 'rename_project'
  | 'true_merge'
  | 'permanent_delete'
  | 'undo_activity';

export type AssistantActivityStatus =
  | 'completed'
  | 'pending_approval'
  | 'executed'
  | 'rejected'
  | 'undone'
  | 'cancelled'
  | 'failed';

export interface AssistantProposalItem {
  kind: 'conversation' | 'project' | 'activity';
  id: string;
  title: string;
  before_value: string;
  after_value: string;
}

export interface AssistantProposal {
  action_kind: AssistantActionKind;
  summary: string;
  affected_items: AssistantProposalItem[];
  requires_destructive_confirm: boolean;
  destructive_warning?: string;
  undoable_preview: boolean;
  payload: Record<string, unknown>;
}

export interface AssistantActualChange {
  kind: 'conversation' | 'project' | 'activity';
  id: string;
  title: string;
  detail: string;
}

export interface AssistantSession {
  id: string;
  title: string;
  permission_level: AssistantPermissionLevel;
  provider: AiProviderType;
  scoped_project_ids: string[];
  scoped_conversation_ids: string[];
  created_at: number;
  updated_at: number;
}

export interface AssistantMessage {
  id: string;
  session_id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  activity_id: string | null;
  created_at: number;
}

export interface AssistantActivity {
  id: string;
  session_id: string;
  user_instruction: string;
  ai_interpretation: string;
  explanation: string;
  permission_level: AssistantPermissionLevel;
  action_kind: AssistantActionKind;
  proposal: AssistantProposal | null;
  status: AssistantActivityStatus;
  requires_destructive_confirm: boolean;
  actual_changes: AssistantActualChange[];
  undoable: boolean;
  execution_result: string;
  model_used: string | null;
  created_at: number;
  updated_at: number;
}

export interface AssistantSessionDetail {
  session: AssistantSession;
  messages: AssistantMessage[];
  activities: AssistantActivity[];
}

export type OrderingTimestampStatus =
  | 'reliable'
  | 'identical'
  | 'conversation_fallback'
  | 'missing';

export type OrderingPreviewResolutionSource =
  | 'timestamp'
  | 'structure'
  | 'ai_reconstructed'
  | 'preserved_uncertain';

export type OrderingPreviewConfidence = 'high' | 'medium' | 'low' | 'uncertain';

export interface OrderingRepairPreviewItem {
  message_id: string;
  external_message_id: string | null;
  parent_external_id: string | null;
  role: string;
  author_name: string;
  content_snippet: string;
  current_index: number;
  proposed_index: number;
  current_branch_index: number;
  proposed_branch_index: number;
  current_is_active_branch: number;
  proposed_is_active_branch: number;
  created_at: number | null;
  timestamp_status: OrderingTimestampStatus;
  resolution_source: OrderingPreviewResolutionSource;
  confidence: OrderingPreviewConfidence;
  is_ambiguous: boolean;
  moved: boolean;
}

export interface OrderingRepairPreviewResult {
  conversation_id: string;
  conversation_title: string;
  source: string;
  total_messages: number;
  moved_count: number;
  branch_changes_count: number;
  needs_repair: boolean;
  has_raw_json: boolean;
  reliable_ts_count: number;
  missing_or_identical_ts_count: number;
  ambiguous_count: number;
  ai_used: boolean;
  ai_model_used: string | null;
  ai_error: string | null;
  overall_confidence: OrderingPreviewConfidence;
  strategy_summary: string;
  warnings: string[];
  can_undo: boolean;
  latest_snapshot_id: string | null;
  items: OrderingRepairPreviewItem[];
}

export interface OrderingScanItem {
  conversation_id: string;
  title: string;
  source: string;
  message_count: number;
  moved_count: number;
  branch_changes_count: number;
  needs_repair: boolean;
  ambiguous_count: number;
  reliable_ts_count: number;
  missing_or_identical_ts_count: number;
  overall_confidence: OrderingPreviewConfidence;
  strategy_summary: string;
  can_undo: boolean;
}

export interface OrderingRepairSnapshotSummary {
  id: string;
  batch_id: string | null;
  conversation_id: string;
  conversation_title: string;
  previous_message_count: number;
  new_message_count: number;
  source_note: string;
  created_at: number;
  reverted_at: number | null;
}

export interface AttachmentScanConversationSummary {
  conversation_id: string;
  external_id: string | null;
  title: string;
  total_attachments: number;
  available_attachments: number;
  missing_attachments: number;
  legacy_placeholder_messages: number;
  recoverable_from_local: number;
}

export interface AttachmentScanReport {
  scanned_conversations: number;
  conversations_with_attachments: number;
  conversations_needing_attention: number;
  total_attachments: number;
  available_attachments: number;
  missing_attachments: number;
  legacy_placeholder_messages: number;
  items: AttachmentScanConversationSummary[];
}

export interface AttachmentRelinkResult {
  conversations_scanned: number;
  conversations_updated: number;
  messages_updated: number;
  attachments_restored: number;
  attachments_already_available: number;
  attachments_still_missing: number;
  uploaded_assets_indexed: number;
  updated_conversation_ids: string[];
}
