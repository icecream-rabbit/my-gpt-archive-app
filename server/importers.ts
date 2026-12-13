import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parse as parseCsv } from 'csv-parse/sync';
import JSZip from 'jszip';
import mammoth from 'mammoth';
import { extractText, getDocumentProxy, getMeta } from 'unpdf';
import {
  getCurrentAttachmentsDir,
  getCurrentProfileId,
  getDb,
  runTransaction,
  syncConversationFts,
} from './db.ts';
import {
  reconstructChatGptNodeOrder,
  toMsTimestamp,
  toOptionalMsTimestampInt,
} from './chatgptOrdering.ts';
import { parseHtmlConversation } from './htmlParser.ts';
import { defaultAuthorNameForRole, resolveMessageRole } from './roleUtils.ts';
import {
  addAssetToIndex,
  createAssetIndex,
  extractFileIdTokens,
  inspectImageBuffer,
  resolveAssetInIndex,
  saveAssetToConversationDir,
  stripAssetPointerScheme,
  type AssetIndex,
} from './imageAssets.ts';
import type {
  ConversationSource,
  ImportFileStatus,
  ImportInspectionItem,
  ImportInspectionResponse,
  MessageAttachment,
  MessageRole,
} from '../src/types/archive.ts';

interface ParsedMessage {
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
}

export interface ParsedConversation {
  temp_id: string;
  external_id: string | null;
  import_hash: string;
  title: string;
  source: ConversationSource;
  source_filename: string;
  source_format: string;
  model_slug: string | null;
  created_at: number;
  updated_at: number;
  current_node: string | null;
  raw_json: string;
  messages: ParsedMessage[];
  warnings?: string[];
}

interface PendingImportSession {
  session_id: string;
  profile_id: string;
  filename: string;
  detected_format: string;
  created_at: number;
  conversations: ParsedConversation[];
  asset_index: AssetIndex;
}

const pendingSessions = new Map<string, PendingImportSession>();

const NON_IMAGE_MEDIA_EXTENSIONS = new Set([
  '.mp3',
  '.wav',
  '.ogg',
  '.m4a',
  '.mp4',
  '.webm',
]);

const DOCUMENT_EXTENSIONS = new Set([
  '.html',
  '.htm',
  '.json',
  '.md',
  '.markdown',
  '.txt',
  '.csv',
  '.zip',
  '.pdf',
  '.docx',
]);

const CHATGPT_METADATA_JSON_FILES = new Set([
  'user.json',
  'shared_conversations.json',
  'message_feedback.json',
  'model_comparisons.json',
]);

// Clean up sessions older than 45 minutes
function cleanupOldSessions(): void {
  const cutoff = Date.now() - 45 * 60 * 1000;
  for (const [id, session] of pendingSessions.entries()) {
    if (session.created_at < cutoff) {
      pendingSessions.delete(id);
    }
  }
}

function sha256(input: string): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

function normalizeAttachmentKey(att: MessageAttachment): string {
  const tokens = [
    ...extractFileIdTokens(att.asset_pointer),
    ...extractFileIdTokens(att.id),
    ...extractFileIdTokens(att.name),
  ];
  if (tokens.length > 0) return tokens[0].toLowerCase();
  const stripped = stripAssetPointerScheme(att.asset_pointer || att.id || att.name);
  return stripped.toLowerCase();
}

export function mergeAndDedupeMessageAttachments(
  attachments: MessageAttachment[]
): MessageAttachment[] {
  const merged: MessageAttachment[] = [];
  const byKey = new Map<string, number>();

  for (const rawAtt of attachments) {
    const key = normalizeAttachmentKey(rawAtt);
    const existingIdx = key ? byKey.get(key) : undefined;
    if (existingIdx !== undefined) {
      const prev = merged[existingIdx];
      const prevIsGenericName =
        !prev.name ||
        prev.name === 'image-attachment' ||
        prev.name === 'attachment' ||
        prev.name === prev.id ||
        prev.name === stripAssetPointerScheme(prev.asset_pointer);
      const nextName =
        rawAtt.name && (!prevIsGenericName ? prev.name : rawAtt.name);
      merged[existingIdx] = {
        ...prev,
        ...rawAtt,
        id: prev.id || rawAtt.id,
        name: nextName || prev.name || rawAtt.name,
        asset_pointer: prev.asset_pointer || rawAtt.asset_pointer,
        original_path: prev.original_path || rawAtt.original_path,
        mime_type: prev.mime_type || rawAtt.mime_type,
        size: prev.size ?? rawAtt.size,
        width: prev.width ?? rawAtt.width,
        height: prev.height ?? rawAtt.height,
        dalle_prompt: prev.dalle_prompt || rawAtt.dalle_prompt,
      };
    } else {
      if (key) byKey.set(key, merged.length);
      merged.push({ ...rawAtt });
    }
  }
  return merged;
}

function extractPartText(part: unknown): { text: string; attachments: MessageAttachment[] } {
  if (typeof part === 'string') {
    return { text: part, attachments: [] };
  }
  if (!part || typeof part !== 'object') {
    return { text: '', attachments: [] };
  }
  const obj = part as Record<string, unknown>;
  const attachments: MessageAttachment[] = [];

  if (obj.content_type === 'image_asset_pointer' || typeof obj.asset_pointer === 'string') {
    const pointer = String(obj.asset_pointer || '').trim();
    const cleanId = stripAssetPointerScheme(pointer);
    const meta = (obj.metadata as Record<string, unknown>) || {};
    const dalle = (meta.dalle as Record<string, unknown>) || {};
    const dallePrompt =
      typeof dalle.prompt === 'string' && dalle.prompt.trim() ? dalle.prompt.trim() : undefined;
    const promptNote = dallePrompt ? `\n\n[Generated Image Prompt: ${dallePrompt}]` : '';
    const token = cleanId || pointer || crypto.randomUUID();
    const declaredName =
      typeof obj.name === 'string' && obj.name.trim()
        ? obj.name.trim()
        : path.basename(cleanId) || 'image-attachment';
    const declaredMime =
      typeof obj.mime_type === 'string'
        ? obj.mime_type
        : typeof obj.mimeType === 'string'
        ? obj.mimeType
        : undefined;

    attachments.push({
      id: cleanId || token,
      name: declaredName,
      mime_type: declaredMime,
      size: typeof obj.size_bytes === 'number' ? obj.size_bytes : undefined,
      asset_pointer: pointer || token,
      original_path: cleanId || undefined,
      width: typeof obj.width === 'number' ? obj.width : undefined,
      height: typeof obj.height === 'number' ? obj.height : undefined,
      dalle_prompt: dallePrompt,
    });

    const safeAlt = (
      typeof obj.name === 'string' && obj.name.trim()
        ? obj.name.trim()
        : dallePrompt
        ? dallePrompt.slice(0, 80)
        : path.basename(cleanId) || 'Image'
    )
      .replace(/[\[\]\r\n]/g, ' ')
      .trim();

    return {
      text: `![${safeAlt || 'Image'}](__asset__/${token})${promptNote}`,
      attachments,
    };
  }

  if (typeof obj.text === 'string') {
    return { text: obj.text, attachments };
  }
  if (typeof obj.content === 'string') {
    return { text: obj.content, attachments };
  }

  return { text: JSON.stringify(obj), attachments };
}

export function parseChatGptConversation(
  raw: Record<string, unknown>,
  sourceFilename = 'conversations.json',
  sourceFormat = 'chatgpt_json'
): ParsedConversation {
  const now = Date.now();
  const externalId =
    (typeof raw.id === 'string' && raw.id) ||
    (typeof raw.conversation_id === 'string' && raw.conversation_id) ||
    null;
  const title = (typeof raw.title === 'string' && raw.title.trim()) || 'Untitled Conversation';
  const createdAt = toMsTimestamp(raw.create_time, now);
  const updatedAt = toMsTimestamp(raw.update_time, createdAt);
  const currentNode = typeof raw.current_node === 'string' ? raw.current_node : null;
  const mapping = (raw.mapping && typeof raw.mapping === 'object' ? raw.mapping : {}) as Record<
    string,
    Record<string, unknown>
  >;

  const { orderedNodes } = reconstructChatGptNodeOrder(raw);

  const messages: ParsedMessage[] = [];
  let detectedModel: string | null =
    typeof raw.default_model_slug === 'string' ? raw.default_model_slug : null;
  let seq = 0;

  for (const { nodeKey, externalMessageId, parentExternalId, branchIndex, isActiveBranch } of orderedNodes) {
    const node = mapping[nodeKey];
    const msg = node?.message as Record<string, unknown> | null | undefined;
    if (!msg || typeof msg !== 'object') continue;

    const author = (msg.author as Record<string, unknown>) || {};
    const roleRes = resolveMessageRole(author.role);
    const role = roleRes.role;
    const meta = (msg.metadata as Record<string, unknown>) || {};
    const enrichedMeta: Record<string, unknown> = {
      ...meta,
      original_role: roleRes.originalRole,
      role_recognized: roleRes.recognized,
    };

    if (!detectedModel && typeof meta.model_slug === 'string') {
      detectedModel = meta.model_slug;
    }

    const isVisuallyHidden = meta.is_visually_hidden_from_conversation === true;
    const contentObj = (msg.content as Record<string, unknown>) || {};
    const contentType = typeof contentObj.content_type === 'string' ? contentObj.content_type : 'text';

    const partsText: string[] = [];
    const attachments: MessageAttachment[] = [];

    if (Array.isArray(contentObj.parts)) {
      for (const part of contentObj.parts) {
        const extracted = extractPartText(part);
        if (extracted.text) partsText.push(extracted.text);
        attachments.push(...extracted.attachments);
      }
    } else if (contentType === 'thoughts' && Array.isArray(contentObj.thoughts)) {
      for (const t of contentObj.thoughts as Array<Record<string, unknown>>) {
        if (typeof t?.content === 'string' && t.content.trim()) {
          partsText.push(t.content);
        } else if (typeof t?.summary === 'string' && t.summary.trim()) {
          partsText.push(t.summary);
        }
      }
    } else if (contentType === 'user_editable_context') {
      const profile = typeof contentObj.user_profile === 'string' ? contentObj.user_profile.trim() : '';
      const instr = typeof contentObj.user_instructions === 'string' ? contentObj.user_instructions.trim() : '';
      if (profile) partsText.push(`User Profile:\n${profile}`);
      if (instr) partsText.push(`Custom Instructions:\n${instr}`);
    } else if (typeof contentObj.text === 'string') {
      partsText.push(contentObj.text);
    } else if (typeof contentObj.result === 'string') {
      partsText.push(contentObj.result);
    } else if (contentObj.content && typeof contentObj.content === 'string') {
      partsText.push(contentObj.content);
    }

    if (Array.isArray(meta.attachments)) {
      for (const att of meta.attachments) {
        if (att && typeof att === 'object') {
          const a = att as Record<string, unknown>;
          const attId = String(a.id || crypto.randomUUID());
          attachments.push({
            id: attId,
            name: String(a.name || a.id || 'attachment'),
            mime_type:
              typeof a.mimeType === 'string'
                ? a.mimeType
                : typeof a.mime_type === 'string'
                ? a.mime_type
                : undefined,
            size: typeof a.size === 'number' ? a.size : undefined,
            width: typeof a.width === 'number' ? a.width : undefined,
            height: typeof a.height === 'number' ? a.height : undefined,
            asset_pointer: typeof a.id === 'string' ? a.id : undefined,
          });
        }
      }
    }

    const dedupedAttachments = mergeAndDedupeMessageAttachments(attachments);
    const combinedContent = partsText.join('\n\n').trim();
    if (!combinedContent && dedupedAttachments.length === 0) continue;
    if (isVisuallyHidden && role === 'system' && !combinedContent) continue;

    const authorName =
      typeof author.name === 'string' && author.name.trim()
        ? author.name.trim()
        : defaultAuthorNameForRole(role, roleRes.originalRole, 'ChatGPT');

    const msgCreated = toOptionalMsTimestampInt(msg.create_time);
    const msgUpdated = toOptionalMsTimestampInt(msg.update_time);

    messages.push({
      external_message_id: externalMessageId,
      parent_external_id: parentExternalId,
      branch_index: branchIndex,
      is_active_branch: isActiveBranch,
      role,
      author_name: authorName,
      content: combinedContent,
      content_type: contentType,
      attachments: dedupedAttachments,
      metadata: enrichedMeta,
      sequence_order: seq++,
      created_at: msgCreated,
      updated_at: msgUpdated,
    });
  }

  const warnings: string[] = [];
  const unknownCount = messages.filter((m) => m.role === 'unknown').length;
  if (unknownCount > 0) {
    warnings.push(
      `${unknownCount} message${unknownCount === 1 ? '' : 's'} had unrecognized or missing author.role and ${unknownCount === 1 ? 'was' : 'were'} preserved as "unknown".`
    );
  }

  const hashBasis = JSON.stringify({
    externalId,
    title,
    firstMsg: messages[0]?.content?.slice(0, 200) || '',
    count: messages.length,
    lastMsg: messages[messages.length - 1]?.content?.slice(0, 200) || '',
  });

  return {
    temp_id: crypto.randomUUID(),
    external_id: externalId,
    import_hash: sha256(hashBasis),
    title,
    source: 'chatgpt',
    source_filename: sourceFilename,
    source_format: sourceFormat,
    model_slug: detectedModel,
    created_at: createdAt,
    updated_at: updatedAt,
    current_node: currentNode,
    raw_json: JSON.stringify(raw),
    messages,
    warnings,
  };
}

function parseClaudeOrGenericJson(
  raw: Record<string, unknown>,
  fallbackTitle: string,
  sourceFilename: string,
  sourceFormat = 'json'
): ParsedConversation {
  const now = Date.now();
  const isClaude = Array.isArray(raw.chat_messages);
  const rawMsgs = isClaude
    ? (raw.chat_messages as Array<Record<string, unknown>>)
    : Array.isArray(raw.messages)
    ? (raw.messages as Array<Record<string, unknown>>)
    : [];

  const title =
    (typeof raw.name === 'string' && raw.name.trim()) ||
    (typeof raw.title === 'string' && raw.title.trim()) ||
    fallbackTitle;
  const externalId =
    (typeof raw.uuid === 'string' && raw.uuid) ||
    (typeof raw.external_id === 'string' && raw.external_id) ||
    (typeof raw.id === 'string' && raw.id) ||
    null;

  const createdAt = toMsTimestamp(raw.created_at ?? raw.create_time, now);
  const updatedAt = toMsTimestamp(raw.updated_at ?? raw.update_time, createdAt);

  const messages: ParsedMessage[] = rawMsgs.map((m, idx) => {
    const rawRoleCandidate =
      m.role ?? m.sender ?? m.from ?? m.type ?? m.speaker ?? m.author;
    const isUserHint = typeof m.is_user === 'boolean' ? m.is_user : typeof m.isUser === 'boolean' ? m.isUser : undefined;
    const roleRes = resolveMessageRole(rawRoleCandidate, { isUser: isUserHint });
    const role = roleRes.role;

    let text = '';
    const partAttachments: MessageAttachment[] = [];
    if (typeof m.text === 'string') text = m.text;
    else if (typeof m.content === 'string') text = m.content;
    else if (Array.isArray(m.content)) {
      text = m.content
        .map((c) => {
          if (typeof c === 'string') return c;
          const extracted = extractPartText(c);
          if (extracted.attachments.length > 0) {
            partAttachments.push(...extracted.attachments);
          }
          return extracted.text;
        })
        .filter(Boolean)
        .join('\n\n');
    } else if (Array.isArray(m.parts)) {
      text = (m.parts as unknown[])
        .map((p) => {
          const extracted = extractPartText(p);
          if (extracted.attachments.length > 0) {
            partAttachments.push(...extracted.attachments);
          }
          return extracted.text;
        })
        .filter(Boolean)
        .join('\n\n');
    }
    const metaAtts: MessageAttachment[] = Array.isArray(m.attachments)
      ? (m.attachments as Array<Record<string, unknown>>).map((a) => ({
          id: String(a.id || crypto.randomUUID()),
          name: String(a.file_name || a.name || 'attachment'),
          mime_type:
            typeof a.file_type === 'string'
              ? a.file_type
              : typeof a.mime_type === 'string'
              ? a.mime_type
              : typeof a.mimeType === 'string'
              ? a.mimeType
              : undefined,
          size:
            typeof a.file_size === 'number'
              ? a.file_size
              : typeof a.size === 'number'
              ? a.size
              : undefined,
          file_path: typeof a.file_path === 'string' ? a.file_path : undefined,
          asset_pointer:
            typeof a.asset_pointer === 'string'
              ? a.asset_pointer
              : typeof a.id === 'string'
              ? a.id
              : undefined,
        }))
      : [];
    const atts = mergeAndDedupeMessageAttachments([...partAttachments, ...metaAtts]);

    const authorObjName =
      m.author && typeof m.author === 'object' && typeof (m.author as Record<string, unknown>).name === 'string'
        ? String((m.author as Record<string, unknown>).name).trim()
        : '';
    const assistantBrand = isClaude ? 'Claude' : raw.source === 'gemini' ? 'Gemini' : 'Assistant';

    return {
      external_message_id:
        typeof m.uuid === 'string' ? m.uuid : typeof m.id === 'string' ? m.id : null,
      parent_external_id: null,
      branch_index: 0,
      is_active_branch: 1,
      role,
      author_name:
        typeof m.author_name === 'string' && m.author_name.trim()
          ? m.author_name.trim()
          : authorObjName || defaultAuthorNameForRole(role, roleRes.originalRole, assistantBrand),
      content: text,
      content_type: typeof m.content_type === 'string' ? m.content_type : 'text',
      attachments: atts,
      metadata: {
        original_role: roleRes.originalRole,
        role_recognized: roleRes.recognized,
      },
      sequence_order: idx,
      created_at: toOptionalMsTimestampInt(m.created_at),
      updated_at: toOptionalMsTimestampInt(m.updated_at),
    };
  });

  const source: ConversationSource = isClaude
    ? 'claude'
    : raw.source === 'gemini'
    ? 'gemini'
    : raw.source === 'chatgpt'
    ? 'chatgpt'
    : 'json';

  const warnings: string[] = [];
  const unknownCount = messages.filter((m) => m.role === 'unknown').length;
  if (unknownCount > 0) {
    warnings.push(
      `${unknownCount} message${unknownCount === 1 ? '' : 's'} had missing or unrecognized role metadata and ${unknownCount === 1 ? 'was' : 'were'} preserved as "unknown".`
    );
  }

  const hashBasis = JSON.stringify({
    externalId,
    title,
    count: messages.length,
    first: messages[0]?.content?.slice(0, 200) || '',
  });

  return {
    temp_id: crypto.randomUUID(),
    external_id: externalId,
    import_hash: sha256(hashBasis),
    title,
    source,
    source_filename: sourceFilename,
    source_format: sourceFormat,
    model_slug: typeof raw.model_slug === 'string' ? raw.model_slug : null,
    created_at: createdAt,
    updated_at: updatedAt,
    current_node: null,
    raw_json: JSON.stringify(raw),
    messages,
    warnings,
  };
}

function parseJsonBuffer(
  buffer: Buffer,
  filename: string
): { conversations: ParsedConversation[]; detectedFormat: string } {
  const text = buffer.toString('utf8');
  const parsed = JSON.parse(text);
  const conversations: ParsedConversation[] = [];
  let detectedFormat = 'json';

  if (Array.isArray(parsed)) {
    for (const item of parsed) {
      if (item && typeof item === 'object') {
        if ((item as Record<string, unknown>).mapping) {
          conversations.push(parseChatGptConversation(item as Record<string, unknown>, filename, 'chatgpt_json'));
        } else if (
          Array.isArray((item as Record<string, unknown>).messages) ||
          Array.isArray((item as Record<string, unknown>).chat_messages)
        ) {
          conversations.push(
            parseClaudeOrGenericJson(
              item as Record<string, unknown>,
              path.basename(filename, '.json'),
              filename,
              'json'
            )
          );
        }
      }
    }
    if (conversations[0]?.source === 'chatgpt') detectedFormat = 'chatgpt_json';
    else if (conversations[0]?.source === 'claude') detectedFormat = 'claude_json';
  } else if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    if (Array.isArray(obj.conversations)) {
      detectedFormat = 'archive_json';
      for (const item of obj.conversations as Array<Record<string, unknown>>) {
        if (item.mapping) {
          conversations.push(parseChatGptConversation(item, filename, 'chatgpt_json'));
        } else {
          conversations.push(
            parseClaudeOrGenericJson(item, path.basename(filename, '.json'), filename, 'json')
          );
        }
      }
    } else if (obj.mapping) {
      detectedFormat = 'chatgpt_json';
      conversations.push(parseChatGptConversation(obj, filename, 'chatgpt_json'));
    } else {
      conversations.push(
        parseClaudeOrGenericJson(obj, path.basename(filename, '.json'), filename, 'json')
      );
      if (conversations[0]?.source === 'claude') detectedFormat = 'claude_json';
    }
  }

  if (conversations.length === 0) {
    throw new Error(`No compatible conversation structure found in JSON file "${path.basename(filename)}".`);
  }

  return { conversations, detectedFormat };
}

function parseTranscriptText(
  textContent: string,
  filename: string,
  format: 'markdown' | 'text' | 'pdf',
  overrides?: { title?: string; createdAt?: number }
): ParsedConversation {
  const now = overrides?.createdAt ?? Date.now();
  const baseName = path.basename(filename, path.extname(filename)).replace(/[_-]+/g, ' ').trim();
  const lines = textContent.replace(/\r\n/g, '\n').split('\n');

  let title = overrides?.title?.trim() || baseName || 'Imported Transcript';
  let startLine = 0;

  if (format === 'markdown' && lines[0]?.startsWith('# ')) {
    const h1 = lines[0].replace(/^#\s+/, '').trim();
    if (h1) {
      title = h1;
      startLine = 1;
    }
  }

  const speakerPattern =
    /^(?:#{1,4}\s*)?(?:\*\*|__)?(User|Human|You said|You|Prompt|Me|Assistant|ChatGPT said|ChatGPT|GPT-4|GPT|AI|Claude|Gemini|System|Developer|Tool|Function)(?:\*\*|__)?\s*[:\-]\s*(.*)$/i;
  const headingSpeakerPattern =
    /^#{1,4}\s+(User|Human|You said|You|Prompt|Assistant|ChatGPT said|ChatGPT|AI|Claude|Gemini|System|Developer|Tool|Function)\s*$/i;

  const messages: ParsedMessage[] = [];
  const warnings: string[] = [];
  let currentRole: MessageRole | null = null;
  let currentOriginalRole: string | null = null;
  let currentAuthor = '';
  let buffer: string[] = [];

  const flush = () => {
    const body = buffer.join('\n').trim();
    if (body && currentRole) {
      messages.push({
        external_message_id: null,
        parent_external_id: null,
        branch_index: 0,
        is_active_branch: 1,
        role: currentRole,
        author_name: currentAuthor,
        content: body,
        content_type: 'text',
        attachments: [],
        metadata: {
          original_role: currentOriginalRole,
          role_recognized: currentRole !== 'unknown',
        },
        sequence_order: messages.length,
        created_at: null,
        updated_at: null,
      });
    }
    buffer = [];
  };

  for (let i = startLine; i < lines.length; i++) {
    const line = lines[i];
    const m1 = line.match(speakerPattern);
    const m2 = line.match(headingSpeakerPattern);
    if (m1) {
      flush();
      const speaker = m1[1].replace(/\s+said$/i, '').trim();
      const res = resolveMessageRole(speaker);
      currentRole = res.role;
      currentOriginalRole = res.originalRole;
      currentAuthor = speaker;
      if (m1[2]) buffer.push(m1[2]);
    } else if (m2) {
      flush();
      const speaker = m2[1].replace(/\s+said$/i, '').trim();
      const res = resolveMessageRole(speaker);
      currentRole = res.role;
      currentOriginalRole = res.originalRole;
      currentAuthor = speaker;
    } else {
      buffer.push(line);
    }
  }
  flush();

  if (messages.length === 0 && textContent.trim()) {
    warnings.push(
      `No User/Assistant speaker markers were found in "${path.basename(filename)}". Preserved content as "unknown" role instead of guessing.`
    );
    messages.push({
      external_message_id: null,
      parent_external_id: null,
      branch_index: 0,
      is_active_branch: 1,
      role: 'unknown',
      author_name:
        format === 'markdown'
          ? 'Unknown Role (Markdown)'
          : format === 'pdf'
          ? 'Unknown Role (PDF)'
          : 'Unknown Role (Text)',
      content: textContent.trim(),
      content_type: 'text',
      attachments: [],
      metadata: { original_role: null, role_recognized: false, role_unidentified: true },
      sequence_order: 0,
      created_at: now,
      updated_at: now,
    });
  }

  return {
    temp_id: crypto.randomUUID(),
    external_id: null,
    import_hash: sha256(`${format}::${title}::${textContent.slice(0, 4000)}::${textContent.length}`),
    title,
    source: format,
    source_filename: filename,
    source_format: format,
    model_slug: null,
    created_at: now,
    updated_at: now,
    current_node: null,
    raw_json: JSON.stringify({ filename, format, raw_text: textContent }),
    messages,
    warnings,
  };
}

function materializeDataUriAttachments(
  messages: ParsedMessage[],
  assetIndex: AssetIndex
): void {
  for (const msg of messages) {
    for (const att of msg.attachments) {
      const ptr = att.asset_pointer || '';
      const dataMatch = ptr.match(/^data:([^;]+);base64,([\s\S]+)$/i);
      if (dataMatch) {
        const declaredMime = dataMatch[1].toLowerCase();
        const b64 = dataMatch[2].replace(/\s+/g, '');
        try {
          const dataBuf = Buffer.from(b64, 'base64');
          const inspected = inspectImageBuffer(dataBuf, att.name || '', declaredMime);
          const extGuess = inspected.canonicalExtension || '.png';
          const assetKey = `embedded-${sha256(b64).slice(0, 12)}${extGuess}`;
          const entry = addAssetToIndex(assetIndex, assetKey, dataBuf, inspected.mimeType);
          att.name = att.name && !att.name.startsWith('data:') ? att.name : assetKey;
          att.mime_type = entry.mimeType;
          att.detected_format = entry.formatLabel;
          att.preview_supported = entry.previewSupported;
          att.size = entry.size;
          att.width = att.width ?? entry.width;
          att.height = att.height ?? entry.height;
          // Rewrite inline markdown reference from huge base64 string to compact asset key marker
          const marker = `__asset__/${assetKey}`;
          if (msg.content.includes(ptr)) {
            msg.content = msg.content.split(ptr).join(marker);
          }
          att.asset_pointer = assetKey;
        } catch {
          // keep original if invalid base64
        }
      }
    }
  }
}

function parseHtmlBuffer(
  buffer: Buffer,
  filename: string,
  assetIndex: AssetIndex,
  options?: { overrideSource?: ConversationSource; sourceFormat?: string }
): { conversations: ParsedConversation[]; detectedFormat: string } {
  const html = buffer.toString('utf8');
  if (!html.trim()) {
    throw new Error(`HTML file "${path.basename(filename)}" is empty.`);
  }

  const parsed = parseHtmlConversation(html, filename);

  if (parsed.embedded_chatgpt_json && parsed.embedded_chatgpt_json.length > 0) {
    const convs = parsed.embedded_chatgpt_json.map((item) =>
      parseChatGptConversation(item, filename, 'html_chatgpt_export')
    );
    return { conversations: convs, detectedFormat: 'html_chatgpt_export' };
  }

  if (parsed.messages.length === 0) {
    throw new Error(`No conversation turns or readable content could be extracted from "${path.basename(filename)}".`);
  }

  const now = parsed.created_at ?? Date.now();
  const messages: ParsedMessage[] = parsed.messages.map((m, idx) => ({
    external_message_id: m.external_message_id,
    parent_external_id: null,
    branch_index: 0,
    is_active_branch: 1,
    role: m.role,
    author_name: m.author_name,
    content: m.content,
    content_type: 'text',
    attachments: m.attachments,
    metadata: m.metadata || {},
    sequence_order: idx,
    created_at: m.created_at,
    updated_at: m.created_at,
  }));

  materializeDataUriAttachments(messages, assetIndex);

  const validDates = messages.map((m) => m.created_at).filter((d): d is number => typeof d === 'number' && d > 0);
  const createdAt = validDates.length > 0 ? Math.min(...validDates) : now;
  const updatedAt = validDates.length > 0 ? Math.max(...validDates) : createdAt;

  const finalSource: ConversationSource =
    options?.overrideSource && parsed.source === 'html' ? options.overrideSource : parsed.source;
  const formatLabel =
    options?.sourceFormat ||
    (parsed.source !== 'html' ? `html_${parsed.source}` : 'html');

  const conv: ParsedConversation = {
    temp_id: crypto.randomUUID(),
    external_id: parsed.external_id,
    import_hash: sha256(
      JSON.stringify({
        format: formatLabel,
        title: parsed.title,
        count: messages.length,
        first: messages[0]?.content?.slice(0, 250) || '',
        last: messages[messages.length - 1]?.content?.slice(0, 250) || '',
      })
    ),
    title: parsed.title,
    source: finalSource,
    source_filename: filename,
    source_format: formatLabel,
    model_slug: null,
    created_at: createdAt,
    updated_at: updatedAt,
    current_node: null,
    raw_json: JSON.stringify({
      filename,
      format: formatLabel,
      detected_source: parsed.source,
      message_count: messages.length,
    }),
    messages,
    warnings: parsed.warnings || [],
  };

  return { conversations: [conv], detectedFormat: formatLabel };
}

function getCsvField(row: Record<string, string>, keys: string[]): string {
  const rowEntries = Object.entries(row);
  for (const candidate of keys) {
    for (const [k, v] of rowEntries) {
      if (k.toLowerCase().trim() === candidate && typeof v === 'string' && v.trim()) {
        return v.trim();
      }
    }
  }
  return '';
}

function parseCsvBuffer(
  buffer: Buffer,
  filename: string
): { conversations: ParsedConversation[]; detectedFormat: string } {
  const csvText = buffer.toString('utf8');
  if (!csvText.trim()) {
    throw new Error(`CSV file "${path.basename(filename)}" is empty.`);
  }

  const records = parseCsv(csvText, {
    columns: true,
    skip_empty_lines: true,
    trim: true,
    bom: true,
    relax_column_count: true,
  }) as Array<Record<string, string>>;

  if (!Array.isArray(records) || records.length === 0) {
    throw new Error(`No data rows found in CSV file "${path.basename(filename)}".`);
  }

  const headers = Object.keys(records[0] || {}).map((h) => h.toLowerCase().trim());
  const promptCols = ['prompt', 'user_message', 'question', 'user', 'input'];
  const responseCols = ['response', 'assistant_message', 'answer', 'assistant', 'output', 'completion'];
  const hasTurnPair =
    promptCols.some((c) => headers.includes(c)) && responseCols.some((c) => headers.includes(c));

  const convIdCols = ['conversation_id', 'thread_id', 'chat_id', 'session_id'];
  const titleCols = ['conversation_title', 'title', 'chat_title', 'topic', 'subject', 'name'];
  const roleCols = ['role', 'sender', 'author', 'speaker', 'from'];
  const contentCols = ['content', 'message', 'text', 'body', 'transcript', 'value'];
  const timeCols = ['timestamp', 'created_at', 'create_time', 'date', 'time', 'sent_at'];
  const modelCols = ['model', 'model_slug', 'engine'];

  const fallbackTitle = path.basename(filename, path.extname(filename)).replace(/[_-]+/g, ' ').trim();
  const grouped = new Map<
    string,
    {
      externalId: string | null;
      title: string;
      modelSlug: string | null;
      rows: Array<Record<string, string>>;
    }
  >();

  for (const row of records) {
    const extId = getCsvField(row, convIdCols) || null;
    const rowTitle = getCsvField(row, titleCols);
    const groupKey = extId || rowTitle || fallbackTitle || 'CSV Import';
    let group = grouped.get(groupKey);
    if (!group) {
      group = {
        externalId: extId,
        title: rowTitle || (extId ? `Conversation ${extId}` : fallbackTitle || 'Imported CSV Conversation'),
        modelSlug: getCsvField(row, modelCols) || null,
        rows: [],
      };
      grouped.set(groupKey, group);
    }
    group.rows.push(row);
  }

  const now = Date.now();
  const conversations: ParsedConversation[] = [];

  for (const group of grouped.values()) {
    const messages: ParsedMessage[] = [];
    for (const row of group.rows) {
      const timeStr = getCsvField(row, timeCols);
      const ts = timeStr ? toMsTimestamp(timeStr, now) : null;

      if (hasTurnPair) {
        const promptText = getCsvField(row, promptCols);
        const responseText = getCsvField(row, responseCols);
        if (promptText) {
          messages.push({
            external_message_id: null,
            parent_external_id: null,
            branch_index: 0,
            is_active_branch: 1,
            role: 'user',
            author_name: 'User',
            content: promptText,
            content_type: 'text',
            attachments: [],
            metadata: {},
            sequence_order: messages.length,
            created_at: ts,
            updated_at: ts,
          });
        }
        if (responseText) {
          messages.push({
            external_message_id: null,
            parent_external_id: null,
            branch_index: 0,
            is_active_branch: 1,
            role: 'assistant',
            author_name: 'Assistant',
            content: responseText,
            content_type: 'text',
            attachments: [],
            metadata: {},
            sequence_order: messages.length,
            created_at: ts,
            updated_at: ts,
          });
        }
      } else {
        const roleRaw = getCsvField(row, roleCols);
        let contentText = getCsvField(row, contentCols);
        if (!contentText) {
          // Serialize remaining columns into readable key/value markdown if no standard message column exists
          const kv = Object.entries(row)
            .filter(([, v]) => typeof v === 'string' && v.trim())
            .map(([k, v]) => `**${k}**: ${v.trim()}`)
            .join('\n');
          contentText = kv;
        }
        if (!contentText) continue;

        const roleRes = roleRaw ? resolveMessageRole(roleRaw) : { role: 'unknown' as MessageRole, originalRole: null, recognized: false };
        const role = roleRes.role;
        const authorName = roleRaw
          ? roleRaw
          : defaultAuthorNameForRole(role, roleRes.originalRole);

        messages.push({
          external_message_id: null,
          parent_external_id: null,
          branch_index: 0,
          is_active_branch: 1,
          role,
          author_name: authorName,
          content: contentText,
          content_type: 'text',
          attachments: [],
          metadata: {
            original_role: roleRes.originalRole,
            role_recognized: roleRes.recognized,
          },
          sequence_order: messages.length,
          created_at: ts,
          updated_at: ts,
        });
      }
    }

    if (messages.length === 0) continue;

    const warnings: string[] = [];
    const unknownCount = messages.filter((m) => m.role === 'unknown').length;
    if (unknownCount > 0) {
      warnings.push(
        `${unknownCount} CSV row${unknownCount === 1 ? '' : 's'} lacked a recognizable role column value and ${unknownCount === 1 ? 'was' : 'were'} preserved as "unknown".`
      );
    }

    const validDates = messages
      .map((m) => m.created_at)
      .filter((d): d is number => typeof d === 'number' && d > 0);
    const createdAt = validDates.length > 0 ? Math.min(...validDates) : now;
    const updatedAt = validDates.length > 0 ? Math.max(...validDates) : createdAt;

    conversations.push({
      temp_id: crypto.randomUUID(),
      external_id: group.externalId,
      import_hash: sha256(
        JSON.stringify({
          format: 'csv',
          title: group.title,
          count: messages.length,
          first: messages[0]?.content?.slice(0, 250) || '',
          last: messages[messages.length - 1]?.content?.slice(0, 250) || '',
        })
      ),
      title: group.title,
      source: 'csv',
      source_filename: filename,
      source_format: 'csv',
      model_slug: group.modelSlug,
      created_at: createdAt,
      updated_at: updatedAt,
      current_node: null,
      raw_json: JSON.stringify({ filename, format: 'csv', row_count: group.rows.length }),
      messages,
      warnings,
    });
  }

  if (conversations.length === 0) {
    throw new Error(`No readable conversation messages found in CSV "${path.basename(filename)}".`);
  }

  return { conversations, detectedFormat: 'csv' };
}

async function parsePdfBuffer(
  buffer: Buffer,
  filename: string
): Promise<{ conversations: ParsedConversation[]; detectedFormat: string }> {
  const pdf = await getDocumentProxy(new Uint8Array(buffer));
  const [textResult, metaResult] = await Promise.all([
    extractText(pdf, { mergePages: true }),
    getMeta(pdf, { parseDates: true }).catch(() => null),
  ]);

  const extracted = typeof textResult.text === 'string' ? textResult.text.trim() : '';
  if (!extracted) {
    throw new Error(
      `No selectable text could be extracted from PDF "${path.basename(filename)}" (it may be scanned or image-only).`
    );
  }

  const pdfTitle =
    typeof metaResult?.info?.Title === 'string' && metaResult.info.Title.trim()
      ? metaResult.info.Title.trim()
      : undefined;
  const creationDate =
    metaResult?.info?.CreationDate instanceof Date && !Number.isNaN(metaResult.info.CreationDate.getTime())
      ? metaResult.info.CreationDate.getTime()
      : undefined;

  const conv = parseTranscriptText(extracted, filename, 'pdf', {
    title: pdfTitle,
    createdAt: creationDate,
  });

  return { conversations: [conv], detectedFormat: 'pdf' };
}

async function parseDocxBuffer(
  buffer: Buffer,
  filename: string,
  assetIndex: AssetIndex
): Promise<{ conversations: ParsedConversation[]; detectedFormat: string }> {
  const result = await mammoth.convertToHtml({ buffer });
  const htmlContent = result.value || '';
  if (!htmlContent.trim()) {
    throw new Error(`No readable text could be extracted from DOCX "${path.basename(filename)}".`);
  }

  const baseTitle = path.basename(filename, path.extname(filename)).replace(/[_-]+/g, ' ').trim();
  const wrappedHtml = `<!DOCTYPE html><html><head><title>${baseTitle}</title></head><body><main>${htmlContent}</main></body></html>`;
  return parseHtmlBuffer(Buffer.from(wrappedHtml, 'utf8'), filename, assetIndex, {
    overrideSource: 'docx',
    sourceFormat: 'docx',
  });
}

async function parseSingleDocumentBuffer(
  buffer: Buffer,
  filename: string,
  assetIndex: AssetIndex
): Promise<{ conversations: ParsedConversation[]; detectedFormat: string }> {
  const ext = path.extname(filename).toLowerCase();

  if (ext === '.zip') {
    return parseZipBuffer(buffer, filename, assetIndex);
  }
  if (ext === '.json') {
    return parseJsonBuffer(buffer, filename);
  }
  if (ext === '.html' || ext === '.htm') {
    return parseHtmlBuffer(buffer, filename, assetIndex);
  }
  if (ext === '.md' || ext === '.markdown') {
    return {
      conversations: [parseTranscriptText(buffer.toString('utf8'), filename, 'markdown')],
      detectedFormat: 'markdown',
    };
  }
  if (ext === '.txt') {
    return {
      conversations: [parseTranscriptText(buffer.toString('utf8'), filename, 'text')],
      detectedFormat: 'text',
    };
  }
  if (ext === '.csv') {
    return parseCsvBuffer(buffer, filename);
  }
  if (ext === '.pdf') {
    return parsePdfBuffer(buffer, filename);
  }
  if (ext === '.docx') {
    return parseDocxBuffer(buffer, filename, assetIndex);
  }

  throw new Error(
    `Unsupported file extension "${ext || '(none)'}". Supported formats: .html, .htm, .json, .md, .markdown, .txt, .csv, .zip, .pdf, .docx`
  );
}

export async function parseZipBufferToAssetsAndConversations(
  buffer: Buffer,
  zipFilename: string,
  assetIndex: AssetIndex
): Promise<{ conversations: ParsedConversation[]; detectedFormat: string }> {
  return parseZipBuffer(buffer, zipFilename, assetIndex);
}

async function parseZipBuffer(
  buffer: Buffer,
  zipFilename: string,
  assetIndex: AssetIndex
): Promise<{ conversations: ParsedConversation[]; detectedFormat: string }> {
  const zip = await JSZip.loadAsync(buffer);

  // Guard: Keep Profile Backup ZIPs strictly separate from external conversation Import
  const manifestFile = zip.file('manifest.json');
  const sqliteFile = zip.file('archive.sqlite');
  if (manifestFile && sqliteFile) {
    try {
      const m = JSON.parse(await manifestFile.async('string')) as Record<string, unknown>;
      if (m.app === 'My GPT Archive') {
        throw new Error(
          `"${path.basename(zipFilename)}" is a My GPT Archive Backup ZIP. Use "Manage Profiles → Restore Backup" instead of Import.`
        );
      }
    } catch (err) {
      if (err instanceof Error && err.message.includes('Manage Profiles')) {
        throw err;
      }
    }
  }

  const conversations: ParsedConversation[] = [];
  let conversationsJsonEntry: { path: string; entry: JSZip.JSZipObject } | null = null;
  const documentEntries: Array<{ path: string; ext: string; entry: JSZip.JSZipObject }> = [];

  for (const [entryPath, entry] of Object.entries(zip.files)) {
    if (entry.dir) continue;
    const baseNameRaw = path.basename(entryPath);
    if (
      entryPath.includes('__MACOSX/') ||
      baseNameRaw === '.DS_Store' ||
      baseNameRaw.toLowerCase() === 'thumbs.db'
    ) {
      continue;
    }

    const base = baseNameRaw.toLowerCase();
    const ext = path.extname(base);

    if (base === 'conversations.json') {
      conversationsJsonEntry = { path: entryPath, entry };
    } else if (ext === '.json' && CHATGPT_METADATA_JSON_FILES.has(base)) {
      // Ignore ChatGPT metadata files that are not conversations
      continue;
    } else if (DOCUMENT_EXTENSIONS.has(ext) && ext !== '.zip') {
      documentEntries.push({ path: entryPath, ext, entry });
    } else {
      const fileBuf = await entry.async('nodebuffer');
      addAssetToIndex(assetIndex, entryPath, fileBuf);
    }
  }

  const subFormats = new Set<string>();
  const entryErrors: string[] = [];

  if (conversationsJsonEntry) {
    subFormats.add('chatgpt_json');
    const jsonBuf = await conversationsJsonEntry.entry.async('nodebuffer');
    const res = parseJsonBuffer(jsonBuf, `${zipFilename}:${conversationsJsonEntry.path}`);
    conversations.push(...res.conversations);
  }

  for (const doc of documentEntries) {
    // Official ChatGPT export ZIPs include both conversations.json and chat.html representing the same data.
    // Skip chat.html when conversations.json is already present in the same ZIP to prevent duplicate imports.
    if (conversationsJsonEntry && path.basename(doc.path).toLowerCase() === 'chat.html') {
      continue;
    }
    try {
      const docBuf = await doc.entry.async('nodebuffer');
      const displaySourceName = `${path.basename(zipFilename)}/${doc.path}`;
      const res = await parseSingleDocumentBuffer(docBuf, displaySourceName, assetIndex);
      subFormats.add(res.detectedFormat);
      conversations.push(...res.conversations);
    } catch (err) {
      entryErrors.push(
        `${doc.path}: ${err instanceof Error ? err.message : 'Failed to parse entry'}`
      );
    }
  }

  if (conversations.length === 0) {
    if (entryErrors.length > 0) {
      throw new Error(`ZIP archive "${path.basename(zipFilename)}" failed: ${entryErrors.slice(0, 3).join('; ')}`);
    }
    throw new Error(
      `No compatible conversation files (.json, .html, .md, .txt, .csv, .pdf, .docx) found inside "${path.basename(zipFilename)}".`
    );
  }

  const detectedFormat = conversationsJsonEntry
    ? 'chatgpt_zip'
    : subFormats.size === 1
    ? `zip (${Array.from(subFormats)[0]})`
    : `zip (${Array.from(subFormats).join(', ')})`;

  return { conversations, detectedFormat };
}

function buildDuplicateChecks(conversations: ParsedConversation[]): {
  items: ImportInspectionItem[];
  duplicateCount: number;
} {
  const db = getDb();
  const findByExternal = db.prepare(
    'SELECT id, title, updated_at FROM conversations WHERE external_id = ? AND is_trashed = 0 LIMIT 1'
  );
  const findByHash = db.prepare(
    'SELECT id, title, updated_at FROM conversations WHERE import_hash = ? AND is_trashed = 0 LIMIT 1'
  );
  const findByTitle = db.prepare(
    'SELECT id, title, updated_at FROM conversations WHERE LOWER(title) = LOWER(?) AND is_trashed = 0 LIMIT 1'
  );

  const items: ImportInspectionItem[] = [];
  let duplicateCount = 0;

  for (const conv of conversations) {
    let dupStatus: ImportInspectionItem['duplicate_status'] = 'new';
    let existing: { id: string; title: string; updated_at: number } | undefined;

    if (conv.external_id) {
      existing = findByExternal.get(conv.external_id) as typeof existing;
      if (existing) {
        dupStatus =
          conv.updated_at > existing.updated_at ? 'updated_version' : 'exact_duplicate';
      }
    }

    if (!existing) {
      existing = findByHash.get(conv.import_hash) as typeof existing;
      if (existing) {
        dupStatus = 'exact_duplicate';
      }
    }

    if (!existing) {
      existing = findByTitle.get(conv.title) as typeof existing;
      if (existing) {
        dupStatus = 'same_title';
      }
    }

    if (dupStatus !== 'new') duplicateCount++;

    const activeCount = conv.messages.filter((m) => m.is_active_branch === 1).length;
    const branchCount = conv.messages.filter((m) => m.is_active_branch === 0).length;
    const attCount = conv.messages.reduce((sum, m) => sum + m.attachments.length, 0);
    const unknownRoleCount = conv.messages.filter((m) => m.role === 'unknown').length;

    items.push({
      temp_id: conv.temp_id,
      external_id: conv.external_id,
      import_hash: conv.import_hash,
      title: conv.title,
      source: conv.source,
      source_filename: conv.source_filename,
      source_format: conv.source_format,
      model_slug: conv.model_slug,
      message_count: activeCount,
      branch_message_count: branchCount,
      attachment_count: attCount,
      unknown_role_count: unknownRoleCount,
      role_warnings: conv.warnings || [],
      created_at: conv.created_at,
      updated_at: conv.updated_at,
      duplicate_status: dupStatus,
      existing_conversation_id: existing?.id || null,
      existing_title: existing?.title || null,
      existing_updated_at: existing?.updated_at || null,
      default_action:
        dupStatus === 'exact_duplicate'
          ? 'skip'
          : dupStatus === 'updated_version'
          ? 'overwrite'
          : 'import',
    });
  }

  return { items, duplicateCount };
}

export interface UploadedFileInput {
  buffer: Buffer;
  originalname: string;
  size: number;
  mimetype?: string;
}

export async function inspectUploadedFiles(
  files: UploadedFileInput[]
): Promise<ImportInspectionResponse> {
  cleanupOldSessions();
  if (!files || files.length === 0) {
    throw new Error('No files uploaded.');
  }

  const allConversations: ParsedConversation[] = [];
  const sharedAssetIndex = createAssetIndex();
  const fileStatuses: ImportFileStatus[] = [];
  const documentFiles: UploadedFileInput[] = [];

  // Pass 1: Register companion assets (images identified by signature or MIME/extension, including .dat & extensionless, plus audio/video)
  for (const file of files) {
    const ext = path.extname(file.originalname).toLowerCase();
    if (DOCUMENT_EXTENSIONS.has(ext)) {
      documentFiles.push(file);
      continue;
    }

    const inspected = inspectImageBuffer(file.buffer, file.originalname, file.mimetype);
    const isMediaAsset =
      NON_IMAGE_MEDIA_EXTENSIONS.has(ext) ||
      Boolean(file.mimetype && (file.mimetype.startsWith('audio/') || file.mimetype.startsWith('video/')));

    if (inspected.isImage || isMediaAsset) {
      const entry = addAssetToIndex(sharedAssetIndex, file.originalname, file.buffer, file.mimetype);
      fileStatuses.push({
        file_id: crypto.randomUUID(),
        filename: file.originalname,
        size_bytes: file.size || file.buffer.length,
        detected_format: entry.isImage
          ? `${entry.formatLabel} image`
          : `${ext.replace(/^\./, '').toUpperCase() || 'MEDIA'} asset`,
        status: 'asset_only',
        conversation_count: 0,
        duplicate_count: 0,
        new_count: 0,
      });
    } else {
      documentFiles.push(file);
    }
  }

  const detectedFormats = new Set<string>();
  const convToFileStatus = new Map<string, ImportFileStatus>();

  // Pass 2: Parse each document/archive file independently
  for (const file of documentFiles) {
    const ext = path.extname(file.originalname).toLowerCase();
    const fStatus: ImportFileStatus = {
      file_id: crypto.randomUUID(),
      filename: file.originalname,
      size_bytes: file.size || file.buffer.length,
      detected_format: ext ? ext.replace(/^\./, '').toUpperCase() : 'UNKNOWN',
      status: 'parsed',
      warnings: [],
      conversation_count: 0,
      duplicate_count: 0,
      new_count: 0,
    };

    try {
      const res = await parseSingleDocumentBuffer(file.buffer, file.originalname, sharedAssetIndex);
      fStatus.detected_format = res.detectedFormat;
      fStatus.conversation_count = res.conversations.length;
      detectedFormats.add(res.detectedFormat);
      const fileWarnings = new Set<string>();
      for (const conv of res.conversations) {
        allConversations.push(conv);
        convToFileStatus.set(conv.temp_id, fStatus);
        for (const w of conv.warnings || []) fileWarnings.add(w);
      }
      if (fileWarnings.size > 0) {
        fStatus.warnings = Array.from(fileWarnings);
      }
    } catch (err) {
      fStatus.status = 'error';
      fStatus.error = err instanceof Error ? err.message : 'Failed to parse file.';
    }

    fileStatuses.push(fStatus);
  }

  const { items, duplicateCount } = buildDuplicateChecks(allConversations);

  for (const item of items) {
    const fsEntry = convToFileStatus.get(item.temp_id);
    if (fsEntry) {
      if (item.duplicate_status === 'new') fsEntry.new_count++;
      else fsEntry.duplicate_count++;
    }
  }

  const sessionId = crypto.randomUUID();
  const displayFilename =
    files.length === 1
      ? files[0].originalname
      : `${files.length} files (${files
          .slice(0, 3)
          .map((f) => f.originalname)
          .join(', ')}${files.length > 3 ? ', ...' : ''})`;

  const detectedFormatSummary =
    detectedFormats.size === 0
      ? 'none'
      : detectedFormats.size === 1
      ? Array.from(detectedFormats)[0]
      : `batch (${Array.from(detectedFormats).join(', ')})`;

  pendingSessions.set(sessionId, {
    session_id: sessionId,
    profile_id: getCurrentProfileId(),
    filename: displayFilename,
    detected_format: detectedFormatSummary,
    created_at: Date.now(),
    conversations: allConversations,
    asset_index: sharedAssetIndex,
  });

  const failedFiles = fileStatuses.filter((f) => f.status === 'error').length;
  const assetFiles = fileStatuses.filter((f) => f.status === 'asset_only').length;
  const allWarnings = Array.from(
    new Set(allConversations.flatMap((c) => c.warnings || []))
  );

  return {
    session_id: sessionId,
    filename: displayFilename,
    detected_format: detectedFormatSummary,
    total_conversations: allConversations.length,
    duplicate_count: duplicateCount,
    new_count: allConversations.length - duplicateCount,
    total_files: files.length,
    failed_files: failedFiles,
    asset_files: assetFiles,
    warnings: allWarnings,
    files: fileStatuses,
    items,
  };
}

export async function inspectUploadedFile(
  buffer: Buffer,
  filename: string
): Promise<ImportInspectionResponse> {
  const resp = await inspectUploadedFiles([
    {
      buffer,
      originalname: filename,
      size: buffer.length,
    },
  ]);
  if (resp.total_conversations === 0 && resp.files?.[0]?.status === 'error') {
    throw new Error(resp.files[0].error || 'Failed to parse uploaded file.');
  }
  return resp;
}

export interface CommitDecision {
  temp_id: string;
  action: 'import' | 'skip' | 'overwrite' | 'copy';
  existing_conversation_id?: string | null;
}

export function commitImportSession(params: {
  session_id: string;
  decisions: CommitDecision[];
  project_id?: string | null;
  folder_id?: string | null;
  tag_names?: string[];
}): { imported: number; skipped: number; overwritten: number; conversation_ids: string[] } {
  const session = pendingSessions.get(params.session_id);
  if (!session) {
    throw new Error('Import session expired or not found. Please upload the file again.');
  }
  const activeProfileId = getCurrentProfileId();
  if (session.profile_id !== activeProfileId) {
    throw new Error('Import session belongs to a different profile. Please re-inspect files inside this profile.');
  }

  const decisionMap = new Map<string, CommitDecision>();
  for (const d of params.decisions) {
    decisionMap.set(d.temp_id, d);
  }

  const db = getDb();
  const now = Date.now();
  let imported = 0;
  let skipped = 0;
  let overwritten = 0;
  const createdIds: string[] = [];

  runTransaction(db, () => {
    const tagIds: string[] = [];
    if (Array.isArray(params.tag_names)) {
      const findTag = db.prepare('SELECT id FROM tags WHERE LOWER(name) = LOWER(?)');
      const insertTag = db.prepare('INSERT INTO tags (id, name, created_at) VALUES (?, ?, ?)');
      for (const rawName of params.tag_names) {
        const name = rawName.trim();
        if (!name) continue;
        let row = findTag.get(name) as { id: string } | undefined;
        if (!row) {
          const tid = crypto.randomUUID();
          insertTag.run(tid, name, now);
          row = { id: tid };
        }
        tagIds.push(row.id);
      }
    }

    const insertConv = db.prepare(`
      INSERT INTO conversations (
        id, external_id, import_hash, title, source, is_external, cloned_from_id,
        model_slug, project_id, folder_id, is_favorite, is_archived, is_trashed,
        message_count, created_at, updated_at, imported_at, raw_json, current_node
      ) VALUES (?, ?, ?, ?, ?, 1, NULL, ?, ?, ?, 0, 0, 0, ?, ?, ?, ?, ?, ?)
    `);

    const insertMsg = db.prepare(`
      INSERT INTO messages (
        id, conversation_id, external_message_id, parent_external_id, branch_index,
        is_active_branch, role, author_name, content, content_type, attachments_json,
        metadata_json, sequence_order, created_at, updated_at, is_edited
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
    `);

    const insertConvTag = db.prepare(
      'INSERT OR IGNORE INTO conversation_tags (conversation_id, tag_id) VALUES (?, ?)'
    );

    for (const conv of session.conversations) {
      const dec = decisionMap.get(conv.temp_id);
      const action = dec?.action || 'import';

      if (action === 'skip') {
        skipped++;
        continue;
      }

      let targetConvId: string = crypto.randomUUID();
      let targetTitle = conv.title;

      if (action === 'overwrite' && dec?.existing_conversation_id) {
        targetConvId = dec.existing_conversation_id;
        db.prepare('DELETE FROM messages WHERE conversation_id = ?').run(targetConvId);
        db.prepare(
          `UPDATE conversations SET
             title = ?, import_hash = ?, model_slug = ?, message_count = ?,
             updated_at = ?, imported_at = ?, raw_json = ?, current_node = ?
           WHERE id = ?`
        ).run(
          conv.title,
          conv.import_hash,
          conv.model_slug,
          conv.messages.filter((m) => m.is_active_branch === 1).length,
          conv.updated_at,
          now,
          conv.raw_json,
          conv.current_node,
          targetConvId
        );
        overwritten++;
      } else {
        if (action === 'copy') {
          targetTitle = `${conv.title} (Imported Copy)`;
        }
        insertConv.run(
          targetConvId,
          action === 'copy' ? null : conv.external_id,
          conv.import_hash,
          targetTitle,
          conv.source,
          conv.model_slug,
          params.project_id || null,
          params.folder_id || null,
          conv.messages.filter((m) => m.is_active_branch === 1).length,
          conv.created_at,
          conv.updated_at,
          now,
          conv.raw_json,
          conv.current_node
        );
        imported++;
      }

      const attachmentsRootDir = getCurrentAttachmentsDir(activeProfileId);
      for (const msg of conv.messages) {
        let updatedContent = msg.content;
        const resolvedAttachments: MessageAttachment[] = msg.attachments.map((att) => {
          const cleanPointer = stripAssetPointerScheme(att.asset_pointer);
          const candidateTokens = Array.from(
            new Set([cleanPointer, att.asset_pointer, att.id, att.name].filter((s): s is string => Boolean(s)))
          );
          const resolved = resolveAssetInIndex(session.asset_index, att, {
            conversationExternalId: conv.external_id,
            messageExternalId: msg.external_message_id,
          });
          const matchedEntry = resolved.entry;

          if (matchedEntry) {
            const saved = saveAssetToConversationDir({
              attachmentsDir: attachmentsRootDir,
              conversationId: targetConvId,
              entry: matchedEntry,
            });

            for (const tok of candidateTokens) {
              if (updatedContent.includes(`__asset__/${tok}`)) {
                updatedContent = updatedContent.split(`__asset__/${tok}`).join(saved.publicUrl);
              }
              if (!tok.startsWith('http://') && !tok.startsWith('https://')) {
                if (updatedContent.includes(`(${tok})`)) {
                  updatedContent = updatedContent.split(`(${tok})`).join(`(${saved.publicUrl})`);
                }
                if (updatedContent.includes(`[Image Attachment: ${tok}]`)) {
                  const safeAlt = (att.name || matchedEntry.filename || 'Image').replace(/[\[\]\r\n]/g, ' ');
                  updatedContent = updatedContent
                    .split(`[Image Attachment: ${tok}]`)
                    .join(`![${safeAlt}](${saved.publicUrl})`);
                }
              }
            }

            const humanName =
              att.name &&
              att.name !== 'image-attachment' &&
              att.name !== 'attachment' &&
              att.name !== cleanPointer
                ? att.name
                : matchedEntry.filename;

            return {
              ...att,
              name: humanName,
              mime_type: matchedEntry.mimeType || att.mime_type,
              detected_format: matchedEntry.formatLabel,
              preview_supported: matchedEntry.previewSupported,
              size: matchedEntry.size,
              width: att.width ?? matchedEntry.width,
              height: att.height ?? matchedEntry.height,
              file_path: saved.filePath,
              status: 'available',
            };
          }

          const isExternalHttpUrl = Boolean(
            att.asset_pointer && /^https?:\/\//i.test(att.asset_pointer)
          );
          if (!isExternalHttpUrl) {
            const missingUrl = `__missing_attachment__/${encodeURIComponent(att.id || cleanPointer || att.name || 'missing')}`;
            for (const tok of candidateTokens) {
              if (updatedContent.includes(`__asset__/${tok}`)) {
                updatedContent = updatedContent.split(`__asset__/${tok}`).join(missingUrl);
              }
              if (updatedContent.includes(`(${tok})`)) {
                updatedContent = updatedContent.split(`(${tok})`).join(`(${missingUrl})`);
              }
            }
          }

          return {
            ...att,
            status: isExternalHttpUrl ? att.status : 'missing',
          };
        });

        insertMsg.run(
          crypto.randomUUID(),
          targetConvId,
          msg.external_message_id,
          msg.parent_external_id,
          msg.branch_index,
          msg.is_active_branch,
          msg.role,
          msg.author_name,
          updatedContent,
          msg.content_type,
          JSON.stringify(resolvedAttachments),
          JSON.stringify(msg.metadata),
          msg.sequence_order,
          msg.created_at,
          msg.updated_at
        );
      }

      for (const tagId of tagIds) {
        insertConvTag.run(targetConvId, tagId);
      }

      syncConversationFts(db, targetConvId);
      createdIds.push(targetConvId);
    }

    db.prepare(
      `INSERT INTO import_logs (id, filename, format, total_found, imported_count, skipped_count, overwritten_count, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      crypto.randomUUID(),
      session.filename,
      session.detected_format,
      session.conversations.length,
      imported,
      skipped,
      overwritten,
      now
    );
  });

  pendingSessions.delete(params.session_id);
  return { imported, skipped, overwritten, conversation_ids: createdIds };
}
