import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import JSZip from 'jszip';
import { getCurrentAttachmentsDir, getCurrentProfileId, runTransaction, syncConversationFts } from './db.ts';
import {
  addAssetToIndex,
  createAssetIndex,
  extractFileIdTokens,
  inspectImageBuffer,
  isPreviewSupportedMime,
  resolveAssetInIndex,
  saveAssetToConversationDir,
  stripAssetPointerScheme,
  type AssetIndex,
} from './imageAssets.ts';
import { mergeAndDedupeMessageAttachments, type UploadedFileInput } from './importers.ts';
import type {
  ArchiveMessage,
  AttachmentRelinkResult,
  AttachmentScanConversationSummary,
  AttachmentScanReport,
  MessageAttachment,
} from '../src/types/archive.ts';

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

function readFileHeaderSafe(fullPath: string, maxBytes = 65536): Buffer {
  const fd = fs.openSync(fullPath, 'r');
  try {
    const stat = fs.fstatSync(fd);
    const toRead = Math.min(stat.size, maxBytes);
    const buf = Buffer.allocUnsafe(toRead);
    const bytesRead = fs.readSync(fd, buf, 0, toRead, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    fs.closeSync(fd);
  }
}

export function resolveSafeAttachmentDiskPath(
  attachmentsDir: string,
  relFilePath: string | undefined | null
): string | null {
  if (!relFilePath || typeof relFilePath !== 'string') return null;
  const cleaned = relFilePath.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!cleaned) return null;
  const rootResolved = path.resolve(attachmentsDir);
  const full = path.resolve(rootResolved, cleaned);
  if (!full.startsWith(rootResolved + path.sep)) return null;
  try {
    if (fs.existsSync(full) && fs.statSync(full).isFile()) {
      return full;
    }
  } catch {
    return null;
  }
  return null;
}

export function hydrateMessageAttachmentsOnRead(
  messages: ArchiveMessage[],
  attachmentsDir = getCurrentAttachmentsDir()
): ArchiveMessage[] {
  const rootResolved = path.resolve(attachmentsDir);
  return messages.map((msg) => {
    if (!Array.isArray(msg.attachments) || msg.attachments.length === 0) {
      return msg;
    }
    const hydrated = msg.attachments.map((att): MessageAttachment => {
      const diskPath = resolveSafeAttachmentDiskPath(rootResolved, att.file_path);
      if (diskPath) {
        const needsInspect =
          !att.mime_type ||
          att.mime_type === 'application/octet-stream' ||
          !att.detected_format ||
          att.preview_supported === undefined;
        if (needsInspect) {
          try {
            const head = readFileHeaderSafe(diskPath);
            const inspected = inspectImageBuffer(head, path.basename(diskPath), att.mime_type);
            return {
              ...att,
              mime_type:
                att.mime_type && att.mime_type !== 'application/octet-stream'
                  ? att.mime_type
                  : inspected.mimeType,
              detected_format: att.detected_format || inspected.formatLabel,
              preview_supported:
                att.preview_supported !== undefined
                  ? att.preview_supported
                  : inspected.isImage
                  ? inspected.previewSupported
                  : isPreviewSupportedMime(att.mime_type),
              width: att.width ?? inspected.width,
              height: att.height ?? inspected.height,
              status: 'available',
            };
          } catch {
            return {
              ...att,
              preview_supported:
                att.preview_supported !== undefined
                  ? att.preview_supported
                  : isPreviewSupportedMime(att.mime_type),
              status: 'available',
            };
          }
        }
        return {
          ...att,
          status: 'available',
        };
      }

      if (att.asset_pointer && /^https?:\/\//i.test(att.asset_pointer)) {
        return {
          ...att,
          status: att.status || 'available',
        };
      }

      return {
        ...att,
        status: 'missing',
      };
    });

    return {
      ...msg,
      attachments: hydrated,
    };
  });
}

function indexLocalDirectoryIntoAssetIndex(
  dirPath: string,
  relPrefix: string,
  index: AssetIndex
): void {
  if (!fs.existsSync(dirPath)) return;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return;
  }
  for (const ent of entries) {
    const full = path.join(dirPath, ent.name);
    const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
    if (ent.isDirectory()) {
      indexLocalDirectoryIntoAssetIndex(full, rel, index);
    } else if (ent.isFile()) {
      try {
        const buf = fs.readFileSync(full);
        addAssetToIndex(index, rel, buf);
      } catch {
        // ignore unreadable local file
      }
    }
  }
}

function extractRawAttachmentsByMessageId(rawJsonStr: string | null): Map<string, MessageAttachment[]> {
  const byMsgId = new Map<string, MessageAttachment[]>();
  if (!rawJsonStr) return byMsgId;

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(rawJsonStr) as Record<string, unknown>;
  } catch {
    return byMsgId;
  }
  if (!parsed || typeof parsed !== 'object') return byMsgId;

  const collectFromNode = (msgId: string, msgObj: Record<string, unknown>) => {
    const collected: MessageAttachment[] = [];
    const content = (msgObj.content as Record<string, unknown>) || {};
    const parts = Array.isArray(content.parts) ? content.parts : [];
    for (const part of parts) {
      if (part && typeof part === 'object') {
        const obj = part as Record<string, unknown>;
        if (obj.content_type === 'image_asset_pointer' || typeof obj.asset_pointer === 'string') {
          const pointer = String(obj.asset_pointer || '').trim();
          const cleanId = stripAssetPointerScheme(pointer);
          const meta = (obj.metadata as Record<string, unknown>) || {};
          const dalle = (meta.dalle as Record<string, unknown>) || {};
          const dallePrompt =
            typeof dalle.prompt === 'string' && dalle.prompt.trim() ? dalle.prompt.trim() : undefined;
          collected.push({
            id: cleanId || pointer || crypto.randomUUID(),
            name:
              typeof obj.name === 'string' && obj.name.trim()
                ? obj.name.trim()
                : path.basename(cleanId) || 'image-attachment',
            mime_type:
              typeof obj.mime_type === 'string'
                ? obj.mime_type
                : typeof obj.mimeType === 'string'
                ? obj.mimeType
                : undefined,
            size: typeof obj.size_bytes === 'number' ? obj.size_bytes : undefined,
            asset_pointer: pointer || cleanId,
            original_path: cleanId || undefined,
            width: typeof obj.width === 'number' ? obj.width : undefined,
            height: typeof obj.height === 'number' ? obj.height : undefined,
            dalle_prompt: dallePrompt,
          });
        }
      }
    }

    const msgMeta = (msgObj.metadata as Record<string, unknown>) || {};
    if (Array.isArray(msgMeta.attachments)) {
      for (const a of msgMeta.attachments) {
        if (!a || typeof a !== 'object') continue;
        const ao = a as Record<string, unknown>;
        const id = typeof ao.id === 'string' ? ao.id : String(ao.name || '');
        const name = typeof ao.name === 'string' ? ao.name : id || 'attachment';
        collected.push({
          id: id || crypto.randomUUID(),
          name,
          mime_type: typeof ao.mimeType === 'string' ? ao.mimeType : typeof ao.mime_type === 'string' ? ao.mime_type : undefined,
          size: typeof ao.size === 'number' ? ao.size : undefined,
          asset_pointer: id || undefined,
          original_path: typeof ao.original_path === 'string' ? ao.original_path : undefined,
          width: typeof ao.width === 'number' ? ao.width : undefined,
          height: typeof ao.height === 'number' ? ao.height : undefined,
        });
      }
    }

    if (collected.length > 0) {
      byMsgId.set(msgId, mergeAndDedupeMessageAttachments(collected));
    }
  };

  if (parsed.mapping && typeof parsed.mapping === 'object') {
    const mapping = parsed.mapping as Record<string, Record<string, unknown>>;
    for (const [nodeId, node] of Object.entries(mapping)) {
      const msg = node?.message as Record<string, unknown> | undefined;
      if (msg && typeof msg === 'object') {
        const key = typeof msg.id === 'string' ? msg.id : nodeId;
        collectFromNode(key, msg);
      }
    }
  } else {
    const arr = Array.isArray(parsed.messages)
      ? parsed.messages
      : Array.isArray(parsed.chat_messages)
      ? parsed.chat_messages
      : [];
    for (const m of arr) {
      if (m && typeof m === 'object') {
        const mo = m as Record<string, unknown>;
        const key =
          typeof mo.uuid === 'string' ? mo.uuid : typeof mo.id === 'string' ? mo.id : '';
        if (key) collectFromNode(key, mo);
      }
    }
  }

  return byMsgId;
}

function extractPlaceholderAttachmentsFromContent(content: string): MessageAttachment[] {
  const out: MessageAttachment[] = [];
  if (!content) return out;

  const legacyRe = /\[Image Attachment:\s*([^\]]+)\]/g;
  let m: RegExpExecArray | null;
  while ((m = legacyRe.exec(content)) !== null) {
    const raw = m[1].trim();
    if (!raw) continue;
    const clean = stripAssetPointerScheme(raw);
    out.push({
      id: clean || raw,
      name: path.basename(clean || raw) || 'image-attachment',
      asset_pointer: raw,
      original_path: clean || undefined,
    });
  }

  const assetProtoRe = /\]\((?:__asset__|__missing_attachment__)\/([^)\s]+)\)/g;
  while ((m = assetProtoRe.exec(content)) !== null) {
    let raw = m[1].trim();
    try {
      raw = decodeURIComponent(raw);
    } catch {
      // keep raw
    }
    if (!raw) continue;
    const clean = stripAssetPointerScheme(raw);
    out.push({
      id: clean || raw,
      name: path.basename(clean || raw) || 'image-attachment',
      asset_pointer: raw,
      original_path: clean || undefined,
    });
  }

  return out;
}

function hasLegacyOrMissingTokens(content: string): boolean {
  return (
    content.includes('[Image Attachment:') ||
    content.includes('__asset__/') ||
    content.includes('__missing_attachment__/')
  );
}

export function scanExistingConversationImages(
  db: DatabaseSync,
  conversationId?: string
): AttachmentScanReport {
  const attachmentsDir = path.resolve(getCurrentAttachmentsDir(getCurrentProfileId()));

  const convRows = (
    conversationId
      ? db
          .prepare('SELECT id, external_id, title FROM conversations WHERE id = ? AND is_trashed = 0')
          .all(conversationId)
      : db
          .prepare('SELECT id, external_id, title FROM conversations WHERE is_trashed = 0 ORDER BY updated_at DESC')
          .all()
  ) as Array<{ id: string; external_id: string | null; title: string }>;

  const msgStmt = db.prepare(
    'SELECT id, external_message_id, content, attachments_json FROM messages WHERE conversation_id = ?'
  );

  const items: AttachmentScanConversationSummary[] = [];
  let conversationsWithAttachments = 0;
  let conversationsNeedingAttention = 0;
  let totalAttachments = 0;
  let availableAttachments = 0;
  let missingAttachments = 0;
  let totalLegacyMsgs = 0;

  for (const conv of convRows) {
    const msgs = msgStmt.all(conv.id) as Array<{
      id: string;
      external_message_id: string | null;
      content: string;
      attachments_json: string;
    }>;

    let convTotal = 0;
    let convAvailable = 0;
    let convMissing = 0;
    let convLegacyMsgs = 0;
    const missingAttsList: Array<{ att: MessageAttachment; msgExtId: string | null }> = [];

    for (const msg of msgs) {
      let atts: MessageAttachment[] = [];
      try {
        const parsedAtts = JSON.parse(msg.attachments_json || '[]');
        atts = Array.isArray(parsedAtts) ? (parsedAtts as MessageAttachment[]) : [];
      } catch {
        atts = [];
      }
      const placeholders = extractPlaceholderAttachmentsFromContent(msg.content);
      const combined = mergeAndDedupeMessageAttachments([...atts, ...placeholders]);

      if (hasLegacyOrMissingTokens(msg.content)) {
        convLegacyMsgs++;
      }

      for (const att of combined) {
        const diskPath = resolveSafeAttachmentDiskPath(attachmentsDir, att.file_path);
        const isExternal = Boolean(att.asset_pointer && /^https?:\/\//i.test(att.asset_pointer));
        convTotal++;
        if (diskPath || isExternal) {
          convAvailable++;
        } else {
          convMissing++;
          missingAttsList.push({ att, msgExtId: msg.external_message_id });
        }
      }
    }

    let recoverableFromLocal = 0;
    if (convMissing > 0) {
      const localIndex = createAssetIndex();
      indexLocalDirectoryIntoAssetIndex(path.join(attachmentsDir, conv.id), conv.id, localIndex);
      if (conv.external_id && !conv.external_id.includes('..') && !conv.external_id.includes('/')) {
        indexLocalDirectoryIntoAssetIndex(
          path.join(attachmentsDir, conv.external_id),
          conv.external_id,
          localIndex
        );
      }
      if (localIndex.entries.length > 0) {
        for (const item of missingAttsList) {
          const res = resolveAssetInIndex(localIndex, item.att, {
            conversationExternalId: conv.external_id,
            messageExternalId: item.msgExtId,
          });
          if (res.entry) recoverableFromLocal++;
        }
      }
    }

    totalAttachments += convTotal;
    availableAttachments += convAvailable;
    missingAttachments += convMissing;
    totalLegacyMsgs += convLegacyMsgs;

    if (convTotal > 0 || convLegacyMsgs > 0) {
      conversationsWithAttachments++;
      if (convMissing > 0 || convLegacyMsgs > 0) {
        conversationsNeedingAttention++;
      }
      items.push({
        conversation_id: conv.id,
        external_id: conv.external_id,
        title: conv.title,
        total_attachments: convTotal,
        available_attachments: convAvailable,
        missing_attachments: convMissing,
        legacy_placeholder_messages: convLegacyMsgs,
        recoverable_from_local: recoverableFromLocal,
      });
    }
  }

  return {
    scanned_conversations: convRows.length,
    conversations_with_attachments: conversationsWithAttachments,
    conversations_needing_attention: conversationsNeedingAttention,
    total_attachments: totalAttachments,
    available_attachments: availableAttachments,
    missing_attachments: missingAttachments,
    legacy_placeholder_messages: totalLegacyMsgs,
    items,
  };
}

export async function relinkAndRestoreExistingImages(
  db: DatabaseSync,
  params?: {
    uploadedFiles?: UploadedFileInput[];
    conversationId?: string;
  }
): Promise<AttachmentRelinkResult> {
  const activeProfileId = getCurrentProfileId();
  const attachmentsDir = path.resolve(getCurrentAttachmentsDir(activeProfileId));
  const uploadedAssetIndex = createAssetIndex();
  let uploadedAssetsIndexed = 0;

  for (const file of params?.uploadedFiles || []) {
    const ext = path.extname(file.originalname).toLowerCase();
    if (ext === '.zip') {
      const zip = await JSZip.loadAsync(file.buffer);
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
        const entryExt = path.extname(baseNameRaw).toLowerCase();
        if (DOCUMENT_EXTENSIONS.has(entryExt)) {
          continue;
        }
        const buf = await entry.async('nodebuffer');
        const inspected = inspectImageBuffer(buf, baseNameRaw);
        if (inspected.isImage || entryExt === '.dat' || !entryExt) {
          addAssetToIndex(uploadedAssetIndex, entryPath, buf);
          uploadedAssetsIndexed++;
        }
      }
    } else if (!DOCUMENT_EXTENSIONS.has(ext)) {
      const inspected = inspectImageBuffer(file.buffer, file.originalname, file.mimetype);
      if (inspected.isImage || ext === '.dat' || !ext || (file.mimetype && file.mimetype.startsWith('image/'))) {
        addAssetToIndex(uploadedAssetIndex, file.originalname, file.buffer, file.mimetype);
        uploadedAssetsIndexed++;
      }
    }
  }

  const convRows = (
    params?.conversationId
      ? db
          .prepare('SELECT id, external_id, title, raw_json FROM conversations WHERE id = ? AND is_trashed = 0')
          .all(params.conversationId)
      : db
          .prepare('SELECT id, external_id, title, raw_json FROM conversations WHERE is_trashed = 0')
          .all()
  ) as Array<{ id: string; external_id: string | null; title: string; raw_json: string | null }>;

  let conversationsUpdated = 0;
  let messagesUpdated = 0;
  let attachmentsRestored = 0;
  let attachmentsAlreadyAvailable = 0;
  let attachmentsStillMissing = 0;
  const updatedConversationIds: string[] = [];

  runTransaction(db, () => {
    const selectMsgs = db.prepare(
      'SELECT id, external_message_id, content, attachments_json, is_edited FROM messages WHERE conversation_id = ? ORDER BY sequence_order ASC'
    );
    const updateMsg = db.prepare(
      'UPDATE messages SET content = ?, attachments_json = ? WHERE id = ?'
    );
    const maxVerStmt = db.prepare(
      'SELECT COALESCE(MAX(version_number), 0) AS max_v FROM message_versions WHERE message_id = ?'
    );
    const insertVersionStmt = db.prepare(
      `INSERT INTO message_versions (id, message_id, conversation_id, version_number, content, editor_note, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    );

    const now = Date.now();

    for (const conv of convRows) {
      const convLocalIndex = createAssetIndex();
      indexLocalDirectoryIntoAssetIndex(path.join(attachmentsDir, conv.id), conv.id, convLocalIndex);
      if (conv.external_id && !conv.external_id.includes('..') && !conv.external_id.includes('/')) {
        indexLocalDirectoryIntoAssetIndex(
          path.join(attachmentsDir, conv.external_id),
          conv.external_id,
          convLocalIndex
        );
      }

      const rawAttsMap = extractRawAttachmentsByMessageId(conv.raw_json);
      const msgs = selectMsgs.all(conv.id) as Array<{
        id: string;
        external_message_id: string | null;
        content: string;
        attachments_json: string;
        is_edited: number;
      }>;

      let convChanged = false;

      for (const msg of msgs) {
        let existingAtts: MessageAttachment[] = [];
        try {
          const parsedAtts = JSON.parse(msg.attachments_json || '[]');
          existingAtts = Array.isArray(parsedAtts) ? (parsedAtts as MessageAttachment[]) : [];
        } catch {
          existingAtts = [];
        }
        const rawAtts = msg.external_message_id ? rawAttsMap.get(msg.external_message_id) || [] : [];
        const placeholderAtts = extractPlaceholderAttachmentsFromContent(msg.content);

        const mergedAtts = mergeAndDedupeMessageAttachments([
          ...existingAtts,
          ...rawAtts,
          ...placeholderAtts,
        ]);

        if (mergedAtts.length === 0) continue;

        let updatedContent = msg.content;
        const finalAttachments: MessageAttachment[] = mergedAtts.map((att) => {
          const cleanPointer = stripAssetPointerScheme(att.asset_pointer);
          const candidateTokens = Array.from(
            new Set(
              [
                cleanPointer,
                att.asset_pointer,
                att.id,
                att.name,
                att.original_path,
                ...extractFileIdTokens(att.asset_pointer),
                ...extractFileIdTokens(att.id),
              ].filter((s): s is string => Boolean(s))
            )
          );

          const existingDiskPath = resolveSafeAttachmentDiskPath(attachmentsDir, att.file_path);
          if (existingDiskPath && att.file_path) {
            attachmentsAlreadyAvailable++;
            const publicUrl = `/api/attachments/${att.file_path}`;
            for (const tok of candidateTokens) {
              if (updatedContent.includes(`__asset__/${tok}`)) {
                updatedContent = updatedContent.split(`__asset__/${tok}`).join(publicUrl);
              }
              const encodedTok = encodeURIComponent(tok);
              if (updatedContent.includes(`__missing_attachment__/${tok}`)) {
                updatedContent = updatedContent.split(`__missing_attachment__/${tok}`).join(publicUrl);
              }
              if (updatedContent.includes(`__missing_attachment__/${encodedTok}`)) {
                updatedContent = updatedContent.split(`__missing_attachment__/${encodedTok}`).join(publicUrl);
              }
              if (!tok.startsWith('http://') && !tok.startsWith('https://')) {
                if (updatedContent.includes(`(${tok})`)) {
                  updatedContent = updatedContent.split(`(${tok})`).join(`(${publicUrl})`);
                }
                if (updatedContent.includes(`[Image Attachment: ${tok}]`)) {
                  const safeAlt = (att.name || 'Image').replace(/[\[\]\r\n]/g, ' ');
                  updatedContent = updatedContent
                    .split(`[Image Attachment: ${tok}]`)
                    .join(`![${safeAlt}](${publicUrl})`);
                }
              }
            }

            if (
              !att.mime_type ||
              att.mime_type === 'application/octet-stream' ||
              !att.detected_format ||
              att.preview_supported === undefined
            ) {
              try {
                const head = readFileHeaderSafe(existingDiskPath);
                const inspected = inspectImageBuffer(head, path.basename(existingDiskPath), att.mime_type);
                return {
                  ...att,
                  mime_type:
                    att.mime_type && att.mime_type !== 'application/octet-stream'
                      ? att.mime_type
                      : inspected.mimeType,
                  detected_format: att.detected_format || inspected.formatLabel,
                  preview_supported:
                    att.preview_supported !== undefined
                      ? att.preview_supported
                      : inspected.isImage
                      ? inspected.previewSupported
                      : isPreviewSupportedMime(att.mime_type),
                  width: att.width ?? inspected.width,
                  height: att.height ?? inspected.height,
                  status: 'available',
                };
              } catch {
                // fall through
              }
            }
            return { ...att, status: 'available' };
          }

          const ctx = {
            conversationExternalId: conv.external_id,
            messageExternalId: msg.external_message_id,
          };
          const localRes = resolveAssetInIndex(convLocalIndex, att, ctx);
          const matchedEntry =
            localRes.entry || resolveAssetInIndex(uploadedAssetIndex, att, ctx).entry;

          if (matchedEntry) {
            const saved = saveAssetToConversationDir({
              attachmentsDir,
              conversationId: conv.id,
              entry: matchedEntry,
            });
            attachmentsRestored++;

            for (const tok of candidateTokens) {
              if (updatedContent.includes(`__asset__/${tok}`)) {
                updatedContent = updatedContent.split(`__asset__/${tok}`).join(saved.publicUrl);
              }
              const encodedTok = encodeURIComponent(tok);
              if (updatedContent.includes(`__missing_attachment__/${tok}`)) {
                updatedContent = updatedContent.split(`__missing_attachment__/${tok}`).join(saved.publicUrl);
              }
              if (updatedContent.includes(`__missing_attachment__/${encodedTok}`)) {
                updatedContent = updatedContent.split(`__missing_attachment__/${encodedTok}`).join(saved.publicUrl);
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
            attachmentsStillMissing++;
            const missingUrl = `__missing_attachment__/${encodeURIComponent(
              att.id || cleanPointer || att.name || 'missing'
            )}`;
            for (const tok of candidateTokens) {
              if (updatedContent.includes(`__asset__/${tok}`)) {
                updatedContent = updatedContent.split(`__asset__/${tok}`).join(missingUrl);
              }
              if (!tok.startsWith('http://') && !tok.startsWith('https://')) {
                if (updatedContent.includes(`(${tok})`)) {
                  updatedContent = updatedContent.split(`(${tok})`).join(`(${missingUrl})`);
                }
                if (updatedContent.includes(`[Image Attachment: ${tok}]`)) {
                  const safeAlt = (att.name || 'Missing Image').replace(/[\[\]\r\n]/g, ' ');
                  updatedContent = updatedContent
                    .split(`[Image Attachment: ${tok}]`)
                    .join(`![${safeAlt}](${missingUrl})`);
                }
              }
            }
          }

          return {
            ...att,
            file_path: undefined,
            status: isExternalHttpUrl ? att.status || 'available' : 'missing',
          };
        });

        const nextAttachmentsJson = JSON.stringify(finalAttachments);
        const contentChanged = updatedContent !== msg.content;
        const jsonChanged = nextAttachmentsJson !== msg.attachments_json;

        if (contentChanged || jsonChanged) {
          if (contentChanged && msg.is_edited === 1) {
            const maxRow = maxVerStmt.get(msg.id) as { max_v: number };
            insertVersionStmt.run(
              crypto.randomUUID(),
              msg.id,
              conv.id,
              Number(maxRow?.max_v || 0) + 1,
              msg.content,
              'Auto-backup before image relink',
              now
            );
          }
          updateMsg.run(updatedContent, nextAttachmentsJson, msg.id);
          messagesUpdated++;
          convChanged = true;
        }
      }

      if (convChanged) {
        syncConversationFts(db, conv.id);
        conversationsUpdated++;
        updatedConversationIds.push(conv.id);
      }
    }
  });

  return {
    conversations_scanned: convRows.length,
    conversations_updated: conversationsUpdated,
    messages_updated: messagesUpdated,
    attachments_restored: attachmentsRestored,
    attachments_already_available: attachmentsAlreadyAvailable,
    attachments_still_missing: attachmentsStillMissing,
    uploaded_assets_indexed: uploadedAssetsIndexed,
    updated_conversation_ids: updatedConversationIds,
  };
}
