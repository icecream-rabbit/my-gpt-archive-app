import React, { useEffect, useMemo, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  Bot,
  Check,
  Code2,
  Copy,
  Download,
  Edit3,
  FileImage,
  HelpCircle,
  History,
  ImageOff,
  Paperclip,
  StickyNote,
  Terminal,
  Trash2,
  User,
  Wrench,
  ZoomIn,
} from 'lucide-react';
import { formatBytes, formatDate } from '../lib/format';
import { appendProfileQuery } from '../lib/profileSession';
import type {
  ArchiveMessage,
  MessageAttachment,
  Note,
  ReaderDisplayMode,
} from '../types/archive';

export interface ImagePreviewPayload {
  src: string;
  name: string;
  mimeType?: string;
  detectedFormat?: string;
  size?: number;
  width?: number;
  height?: number;
}

export interface ToolGroupInfo {
  isFirstInGroup: boolean;
  isLastInGroup: boolean;
  groupSize: number;
  indexInGroup: number;
}

interface ReaderMessageItemProps {
  msg: ArchiveMessage;
  absIdx: number;
  displayMode: ReaderDisplayMode;
  serifProse: boolean;
  canManageMessages: boolean;
  showEditControls: boolean;
  selectionMode: boolean;
  isChecked: boolean;
  isActiveSearchMatch: boolean;
  isSearchHit: boolean;
  copiedId: string | null;
  msgNotes: Note[];
  editingMsg: { id: string; content: string; note: string } | null;
  toolGroupInfo?: ToolGroupInfo;
  onRegisterRef: (id: string, el: HTMLDivElement | null) => void;
  onToggleSelect: (id: string) => void;
  onStartAddNote: (messageId: string) => void;
  onCopyMessage: (msg: ArchiveMessage) => void;
  onStartEdit: (msg: ArchiveMessage) => void;
  onChangeEditing: (next: { id: string; content: string; note: string } | null) => void;
  onSaveEdit: () => void;
  onOpenVersions: (messageId: string) => void;
  onRequestDelete: (msg: ArchiveMessage) => void;
  onPreviewImage?: (img: ImagePreviewPayload) => void;
}

function stripPointerPrefix(val: string | undefined | null): string {
  if (!val) return '';
  return String(val)
    .trim()
    .replace(/^(file-service:\/\/|sediment:\/\/)/i, '')
    .replace(/^\/+/, '');
}

function isPreviewableAttachment(att: MessageAttachment): boolean {
  if (att.preview_supported === false) return false;
  if (att.preview_supported === true) return true;
  const mime = (att.mime_type || '').toLowerCase();
  if (!mime.startsWith('image/')) return false;
  if (mime === 'image/tiff' || mime === 'image/heic' || mime === 'image/heif') return false;
  return true;
}

function findAttachmentForToken(
  token: string,
  attachments: MessageAttachment[]
): MessageAttachment | undefined {
  let decoded = token;
  try {
    decoded = decodeURIComponent(token);
  } catch {
    // ignore
  }
  const clean = stripPointerPrefix(decoded);
  return attachments.find((att) => {
    const attCleanPtr = stripPointerPrefix(att.asset_pointer);
    const attCleanPath = att.file_path ? att.file_path.replace(/^\/+/, '') : '';
    return (
      att.id === decoded ||
      att.id === clean ||
      att.asset_pointer === decoded ||
      attCleanPtr === clean ||
      att.name === decoded ||
      att.original_path === clean ||
      (attCleanPath && (`/api/attachments/${attCleanPath}` === decoded || attCleanPath === clean))
    );
  });
}

function prepareMessageContentForRender(
  rawContent: string,
  attachments: MessageAttachment[]
): string {
  let next = rawContent || '';

  // Upgrade legacy "[Image Attachment: <token>]" lines inline
  next = next.replace(/\[Image Attachment:\s*([^\]]+)\]/g, (_full, rawTok: string) => {
    const tok = rawTok.trim();
    const matched = findAttachmentForToken(tok, attachments);
    const label = (matched?.name || tok.replace(/^(file-service:\/\/|sediment:\/\/)/i, '') || 'Image').replace(
      /[\[\]\r\n]/g,
      ' '
    );
    if (matched?.file_path && matched.status !== 'missing') {
      return `![${label}](/api/attachments/${matched.file_path})`;
    }
    return `![${label}](__missing_attachment__/${encodeURIComponent(tok)})`;
  });

  // Upgrade unresolved "__asset__/<tok>" links if attachment is already resolved or missing
  next = next.replace(/__asset__\/([^\s)"']+)/g, (_full, rawTok: string) => {
    const matched = findAttachmentForToken(rawTok, attachments);
    if (matched?.file_path && matched.status !== 'missing') {
      return `/api/attachments/${matched.file_path}`;
    }
    return `__missing_attachment__/${encodeURIComponent(rawTok)}`;
  });

  return next;
}

function collectInlineImageRefs(markdownText: string): Set<string> {
  const refs = new Set<string>();
  const mdImgRe = /!\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
  let m: RegExpExecArray | null;
  while ((m = mdImgRe.exec(markdownText)) !== null) {
    const url = m[1].trim();
    refs.add(url);
    try {
      refs.add(decodeURIComponent(url));
    } catch {
      // ignore
    }
  }
  return refs;
}

function isAttachmentRenderedInline(
  att: MessageAttachment,
  inlineRefs: Set<string>
): boolean {
  if (inlineRefs.size === 0) return false;
  const candidates = [
    att.file_path ? `/api/attachments/${att.file_path}` : null,
    att.file_path || null,
    `__missing_attachment__/${att.id}`,
    `__missing_attachment__/${encodeURIComponent(att.id)}`,
    att.asset_pointer ? `__missing_attachment__/${att.asset_pointer}` : null,
    att.asset_pointer ? `__missing_attachment__/${encodeURIComponent(att.asset_pointer)}` : null,
  ].filter((x): x is string => Boolean(x));

  for (const c of candidates) {
    if (inlineRefs.has(c)) return true;
  }

  for (const ref of inlineRefs) {
    if (ref.startsWith('__missing_attachment__/')) {
      const token = ref.slice('__missing_attachment__/'.length);
      let decoded = token;
      try {
        decoded = decodeURIComponent(token);
      } catch {
        // ignore
      }
      const clean = stripPointerPrefix(decoded);
      if (
        clean === stripPointerPrefix(att.id) ||
        clean === stripPointerPrefix(att.asset_pointer) ||
        clean === att.original_path ||
        decoded === att.name
      ) {
        return true;
      }
    }
  }
  return false;
}

interface InlineMessageImageProps {
  src?: string;
  alt?: string;
  attachments: MessageAttachment[];
  compact: boolean;
  onPreviewImage?: (img: ImagePreviewPayload) => void;
}

const InlineMessageImage: React.FC<InlineMessageImageProps> = ({
  src,
  alt,
  attachments,
  compact,
  onPreviewImage,
}) => {
  const [loadFailed, setLoadFailed] = useState(false);

  useEffect(() => {
    setLoadFailed(false);
  }, [src]);

  const rawSrc = typeof src === 'string' ? src.trim() : '';
  const isMissingToken = rawSrc.startsWith('__missing_attachment__/');
  const tokenAfterMissing = isMissingToken
    ? (() => {
        const raw = rawSrc.slice('__missing_attachment__/'.length);
        try {
          return decodeURIComponent(raw);
        } catch {
          return raw;
        }
      })()
    : '';

  const matchedAtt = useMemo(() => {
    if (!rawSrc) return undefined;
    if (isMissingToken) {
      return findAttachmentForToken(tokenAfterMissing, attachments);
    }
    return findAttachmentForToken(rawSrc, attachments);
  }, [rawSrc, isMissingToken, tokenAfterMissing, attachments]);

  const displayName = matchedAtt?.name || alt || tokenAfterMissing || 'Image attachment';

  if (!rawSrc || isMissingToken || matchedAtt?.status === 'missing' || (!matchedAtt?.file_path && loadFailed)) {
    return (
      <span className="my-2 inline-flex max-w-md items-start gap-2.5 rounded-lg border border-dashed border-amber-300 dark:border-amber-800/80 bg-amber-50/70 dark:bg-amber-950/20 px-3.5 py-2.5 text-xs text-amber-900 dark:text-amber-200">
        <ImageOff className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
        <span className="min-w-0">
          <span className="block font-semibold">Missing Attachment</span>
          <span className="block truncate text-amber-800 dark:text-amber-300 font-mono text-[11px]">
            {displayName}
          </span>
          {(matchedAtt?.mime_type || matchedAtt?.size) && (
            <span className="block text-[11px] text-amber-700/80 dark:text-amber-400/80 tabular-nums mt-0.5">
              {matchedAtt.detected_format || matchedAtt.mime_type}
              {matchedAtt.size ? ` · ${formatBytes(matchedAtt.size)}` : ''}
            </span>
          )}
          <span className="block text-[11px] text-amber-700/90 dark:text-amber-300/80 mt-1">
            Original image file was not included or has not been relinked yet.
          </span>
        </span>
      </span>
    );
  }

  const resolvedSrc = appendProfileQuery(rawSrc);

  // Explicit non-previewable format (e.g. HEIC, HEIF, TIFF) or failed inline decode on valid file
  if ((matchedAtt && !isPreviewableAttachment(matchedAtt)) || loadFailed) {
    return (
      <span className="my-2 inline-flex max-w-md items-center justify-between gap-3 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-900/70 px-3.5 py-2.5 text-xs">
        <span className="flex items-start gap-2.5 min-w-0">
          <FileImage className="w-4 h-4 text-blue-600 dark:text-blue-400 shrink-0 mt-0.5" />
          <span className="min-w-0">
            <span className="block font-medium text-zinc-900 dark:text-zinc-100 truncate">
              {displayName}
            </span>
            <span className="block text-[11px] text-zinc-500 dark:text-zinc-400 tabular-nums mt-0.5">
              {matchedAtt?.detected_format || matchedAtt?.mime_type || 'Image'}
              {matchedAtt?.width && matchedAtt?.height
                ? ` · ${matchedAtt.width}×${matchedAtt.height}`
                : ''}
              {matchedAtt?.size ? ` · ${formatBytes(matchedAtt.size)}` : ''}
            </span>
            <span className="block text-[11px] text-zinc-500 dark:text-zinc-400 mt-0.5">
              Inline preview not supported by browser — original file preserved.
            </span>
          </span>
        </span>
        <a
          href={resolvedSrc}
          download={displayName}
          className="inline-flex items-center gap-1 shrink-0 px-2.5 py-1.5 rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-800 text-blue-600 dark:text-blue-400 hover:bg-zinc-100 dark:hover:bg-zinc-700 font-medium"
        >
          <Download className="w-3.5 h-3.5" />
          <span>Download</span>
        </a>
      </span>
    );
  }

  return (
    <span className="my-2 inline-block max-w-full align-top">
      <button
        type="button"
        onClick={() =>
          onPreviewImage?.({
            src: resolvedSrc,
            name: displayName,
            mimeType: matchedAtt?.mime_type,
            detectedFormat: matchedAtt?.detected_format,
            size: matchedAtt?.size,
            width: matchedAtt?.width,
            height: matchedAtt?.height,
          })
        }
        className="group relative block text-left rounded-lg overflow-hidden border border-zinc-200 dark:border-zinc-700/80 bg-zinc-50 dark:bg-zinc-900/50 focus:outline-none focus:ring-2 focus:ring-blue-500"
        title="Click to enlarge"
      >
        <img
          src={resolvedSrc}
          alt={alt || displayName}
          referrerPolicy="no-referrer"
          loading="lazy"
          onError={() => setLoadFailed(true)}
          className={`${
            compact ? 'max-h-56' : 'max-h-[420px]'
          } max-w-full w-auto object-contain block cursor-zoom-in`}
        />
        <span className="pointer-events-none opacity-0 group-hover:opacity-100 transition-opacity absolute bottom-2 right-2 inline-flex items-center gap-1 px-2 py-1 rounded bg-black/70 text-white text-[11px]">
          <ZoomIn className="w-3 h-3" />
          <span>Expand</span>
        </span>
      </button>
    </span>
  );
};

export const ReaderMessageItem: React.FC<ReaderMessageItemProps> = React.memo(
  ({
    msg,
    absIdx,
    displayMode,
    serifProse,
    canManageMessages,
    showEditControls,
    selectionMode,
    isChecked,
    isActiveSearchMatch,
    isSearchHit,
    copiedId,
    msgNotes,
    editingMsg,
    toolGroupInfo,
    onRegisterRef,
    onToggleSelect,
    onStartAddNote,
    onCopyMessage,
    onStartEdit,
    onChangeEditing,
    onSaveEdit,
    onOpenVersions,
    onRequestDelete,
    onPreviewImage,
  }) => {
    const normalizedRole = String(msg.role || '').trim().toLowerCase();
    const isUser = normalizedRole === 'user' || normalizedRole === 'human';
    const isAssistant = normalizedRole === 'assistant' || normalizedRole === 'model';
    const isSystem = normalizedRole === 'system';
    const isDeveloper = normalizedRole === 'developer';
    const isTool = normalizedRole === 'tool';
    const isUnknown = !isUser && !isAssistant && !isSystem && !isDeveloper && !isTool;

    const isAltBranch = msg.is_active_branch === 0;
    const isEditingThis = editingMsg?.id === msg.id;

    const originalRoleRaw =
      typeof msg.metadata?.original_role === 'string' && msg.metadata.original_role.trim()
        ? msg.metadata.original_role.trim()
        : null;

    const preparedContent = useMemo(
      () => prepareMessageContentForRender(msg.content, msg.attachments),
      [msg.content, msg.attachments]
    );

    const remainingAttachments = useMemo(() => {
      if (msg.attachments.length === 0) return [];
      const inlineRefs = collectInlineImageRefs(preparedContent);
      return msg.attachments.filter((att) => !isAttachmentRenderedInline(att, inlineRefs));
    }, [msg.attachments, preparedContent]);

    const highlightRing = isActiveSearchMatch
      ? 'border-blue-600 ring-2 ring-blue-500/25'
      : isSearchHit
      ? 'border-amber-400 dark:border-amber-600'
      : isAltBranch
      ? 'border-dashed border-zinc-300 dark:border-zinc-700 opacity-85'
      : '';

    const getPrimaryAuthorDisplay = () => {
      const cleanAuthor = msg.author_name?.trim() || '';
      if (isUser) {
        if (!cleanAuthor || cleanAuthor.toLowerCase() === 'user') return 'User';
        return `${cleanAuthor} · User`;
      }
      if (isAssistant) {
        if (!cleanAuthor || cleanAuthor.toLowerCase() === 'assistant') return 'Assistant';
        return `${cleanAuthor} · Assistant`;
      }
      if (isSystem) {
        if (!cleanAuthor || cleanAuthor.toLowerCase() === 'system') return 'System';
        return `${cleanAuthor} · System`;
      }
      if (isDeveloper) {
        if (!cleanAuthor || cleanAuthor.toLowerCase() === 'developer') return 'Developer';
        return `${cleanAuthor} · Developer`;
      }
      if (isTool) {
        if (!cleanAuthor || cleanAuthor.toLowerCase() === 'tool') return 'Tool';
        return `Tool · ${cleanAuthor}`;
      }
      if (originalRoleRaw) {
        return `Unknown Role (${originalRoleRaw})`;
      }
      if (cleanAuthor && !cleanAuthor.toLowerCase().startsWith('unknown')) {
        return `Unknown Role (${cleanAuthor})`;
      }
      return 'Unknown Role';
    };

    const renderAttachments = (compact = false) => {
      if (remainingAttachments.length === 0) return null;
      return (
        <div
          className={`${
            compact ? 'mt-2 pt-2' : 'mt-3.5 pt-3'
          } border-t border-zinc-200/70 dark:border-zinc-800/70 space-y-2`}
        >
          <div className="text-[11px] font-medium text-zinc-500 dark:text-zinc-400 flex items-center gap-1">
            <Paperclip className="w-3 h-3" />
            <span>Attachments ({remainingAttachments.length})</span>
          </div>
          <div className="flex flex-wrap gap-2.5">
            {remainingAttachments.map((att) => {
              const isMissing = att.status === 'missing' || !att.file_path;
              const isImageMime = Boolean(att.mime_type?.startsWith('image/'));
              const canPreview = isImageMime && !isMissing && isPreviewableAttachment(att);
              const url = att.file_path
                ? appendProfileQuery(`/api/attachments/${att.file_path}`)
                : null;

              if (isMissing && !(att.asset_pointer && /^https?:\/\//i.test(att.asset_pointer))) {
                return (
                  <div
                    key={att.id}
                    className="rounded border border-dashed border-amber-300 dark:border-amber-800/80 p-2.5 bg-amber-50/70 dark:bg-amber-950/20 text-xs max-w-xs flex items-start gap-2"
                  >
                    <ImageOff className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                    <div className="min-w-0">
                      <div className="font-semibold text-amber-900 dark:text-amber-200">
                        Missing Attachment
                      </div>
                      <div className="truncate font-mono text-[11px] text-amber-800 dark:text-amber-300">
                        {att.name}
                      </div>
                      {(att.detected_format || att.mime_type || att.size) && (
                        <div className="text-[11px] text-amber-700/80 dark:text-amber-400/80 tabular-nums mt-0.5">
                          {att.detected_format || att.mime_type || 'file'}
                          {att.size ? ` · ${formatBytes(att.size)}` : ''}
                        </div>
                      )}
                    </div>
                  </div>
                );
              }

              return (
                <div
                  key={att.id}
                  className="rounded border border-zinc-200 dark:border-zinc-700 p-2 bg-zinc-50/90 dark:bg-zinc-900/60 text-xs max-w-xs"
                >
                  {canPreview && url ? (
                    <button
                      type="button"
                      onClick={() =>
                        onPreviewImage?.({
                          src: url,
                          name: att.name,
                          mimeType: att.mime_type,
                          detectedFormat: att.detected_format,
                          size: att.size,
                          width: att.width,
                          height: att.height,
                        })
                      }
                      className="block mb-1.5 cursor-zoom-in"
                      title="Click to enlarge"
                    >
                      <img
                        src={url}
                        alt={att.name}
                        referrerPolicy="no-referrer"
                        loading="lazy"
                        className={`${
                          compact ? 'max-h-32' : 'max-h-48'
                        } rounded object-contain`}
                      />
                    </button>
                  ) : isImageMime && url ? (
                    <div className="flex items-center gap-1.5 text-[11px] text-zinc-500 dark:text-zinc-400 mb-1.5">
                      <FileImage className="w-3.5 h-3.5 text-blue-600 dark:text-blue-400 shrink-0" />
                      <span>Preview unsupported in browser · preserved</span>
                    </div>
                  ) : null}

                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate font-medium text-zinc-800 dark:text-zinc-200">
                      {att.name}
                    </span>
                    {url && (
                      <a
                        href={url}
                        download={att.name}
                        className="text-blue-600 dark:text-blue-400 shrink-0 hover:underline"
                      >
                        Download
                      </a>
                    )}
                  </div>
                  {(att.detected_format || att.mime_type || att.size || (att.width && att.height)) && (
                    <div className="text-[11px] text-zinc-400 mt-0.5 tabular-nums">
                      {att.detected_format || att.mime_type || 'file'}
                      {att.width && att.height ? ` · ${att.width}×${att.height}` : ''}
                      {att.size ? ` · ${formatBytes(att.size)}` : ''}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      );
    };

    const renderNotes = (compact = false) => {
      if (msgNotes.length === 0) return null;
      return (
        <div
          className={`${
            compact ? 'mt-2 pt-2' : 'mt-3 pt-3'
          } border-t border-zinc-200/70 dark:border-zinc-800/70 space-y-1.5`}
        >
          {msgNotes.map((n) => (
            <div
              key={n.id}
              className="p-2.5 rounded border border-amber-200 dark:border-amber-900/60 bg-amber-50/80 dark:bg-amber-950/25 text-xs"
            >
              <div className="font-semibold text-amber-900 dark:text-amber-300">
                Note: {n.title}
              </div>
              <div className="text-zinc-700 dark:text-zinc-300 mt-1 whitespace-pre-wrap">
                {n.content}
              </div>
            </div>
          ))}
        </div>
      );
    };

    const renderBodyOrEditor = (compact = false) => {
      if (isEditingThis && editingMsg) {
        return (
          <div className="space-y-2.5">
            <textarea
              rows={compact ? 4 : 6}
              value={editingMsg.content}
              onChange={(e) =>
                onChangeEditing({ ...editingMsg, content: e.target.value })
              }
              className="w-full p-3 text-sm rounded-md border border-blue-500 bg-white dark:bg-zinc-900 text-zinc-900 dark:text-zinc-100 font-mono outline-none"
            />
            <div className="flex flex-wrap items-center justify-between gap-2">
              <input
                value={editingMsg.note}
                onChange={(e) =>
                  onChangeEditing({ ...editingMsg, note: e.target.value })
                }
                placeholder="Revision note (optional)..."
                className="flex-1 min-w-[180px] px-2.5 py-1.5 text-xs rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-zinc-900 dark:text-zinc-100"
              />
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => onChangeEditing(null)}
                  className="px-3 py-1.5 text-xs rounded border border-zinc-300 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={onSaveEdit}
                  className="px-3 py-1.5 text-xs font-medium rounded bg-blue-600 text-white hover:bg-blue-700"
                >
                  Save Version
                </button>
              </div>
            </div>
          </div>
        );
      }

      return (
        <div
          className={`archive-prose ${compact ? 'archive-prose-compact' : ''} ${
            serifProse ? 'font-serif-prose' : ''
          }`}
        >
          <ReactMarkdown
            remarkPlugins={[remarkGfm]}
            components={{
              img: ({ src, alt }) => (
                <InlineMessageImage
                  src={typeof src === 'string' ? src : undefined}
                  alt={alt}
                  attachments={msg.attachments}
                  compact={compact}
                  onPreviewImage={onPreviewImage}
                />
              ),
              a: ({ href, children, ...props }) => (
                <a
                  {...props}
                  href={typeof href === 'string' ? appendProfileQuery(href) : href}
                >
                  {children}
                </a>
              ),
            }}
          >
            {preparedContent}
          </ReactMarkdown>
        </div>
      );
    };

    const renderActionButtons = () => (
      <div className="flex items-center gap-0.5 shrink-0">
        <button
          type="button"
          onClick={() => onStartAddNote(msg.id)}
          className="p-1 rounded hover:bg-zinc-200/70 dark:hover:bg-zinc-800 text-zinc-500 dark:text-zinc-400"
          title="Attach note to this message"
        >
          <StickyNote className="w-3.5 h-3.5" />
        </button>
        <button
          type="button"
          onClick={() => onCopyMessage(msg)}
          className="p-1 rounded hover:bg-zinc-200/70 dark:hover:bg-zinc-800 text-zinc-500 dark:text-zinc-400"
          title="Copy message"
        >
          {copiedId === msg.id ? (
            <Check className="w-3.5 h-3.5 text-emerald-600" />
          ) : (
            <Copy className="w-3.5 h-3.5" />
          )}
        </button>
        {canManageMessages && (
          <>
            <button
              type="button"
              onClick={() => onStartEdit(msg)}
              className="p-1 rounded hover:bg-zinc-200/70 dark:hover:bg-zinc-800 text-zinc-500 dark:text-zinc-400"
              title="Edit message (preserves version history)"
            >
              <Edit3 className="w-3.5 h-3.5" />
            </button>
            {(showEditControls || msg.is_edited === 1) && (
              <button
                type="button"
                onClick={() => onOpenVersions(msg.id)}
                className="p-1 rounded hover:bg-zinc-200/70 dark:hover:bg-zinc-800 text-zinc-500 dark:text-zinc-400"
                title="View version history"
              >
                <History className="w-3.5 h-3.5" />
              </button>
            )}
            <button
              type="button"
              onClick={() => onRequestDelete(msg)}
              className="p-1 rounded hover:bg-red-100 dark:hover:bg-red-950/40 text-zinc-500 hover:text-red-600 dark:text-zinc-400 dark:hover:text-red-400"
              title="Delete message"
            >
              <Trash2 className="w-3.5 h-3.5" />
            </button>
          </>
        )}
      </div>
    );

    const renderRoleIcon = () => {
      if (isUser) return <User className="w-3.5 h-3.5 text-blue-600 dark:text-blue-400 shrink-0" />;
      if (isAssistant) return <Bot className="w-3.5 h-3.5 text-zinc-600 dark:text-zinc-300 shrink-0" />;
      if (isSystem) return <Terminal className="w-3.5 h-3.5 text-zinc-500 dark:text-zinc-400 shrink-0" />;
      if (isDeveloper) return <Code2 className="w-3.5 h-3.5 text-indigo-600 dark:text-indigo-400 shrink-0" />;
      if (isTool) return <Wrench className="w-3.5 h-3.5 text-zinc-500 dark:text-zinc-400 shrink-0" />;
      return <HelpCircle className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400 shrink-0" />;
    };

    const renderMetaStrip = (showInlineRoleIcon = false) => (
      <div className="flex items-center gap-1.5 min-w-0 flex-wrap">
        {selectionMode && (
          <input
            type="checkbox"
            checked={isChecked}
            onChange={() => onToggleSelect(msg.id)}
            className="rounded border-zinc-400"
            aria-label={`Select message ${absIdx + 1}`}
          />
        )}
        {showInlineRoleIcon && renderRoleIcon()}
        <span
          className={`font-semibold truncate ${
            isUnknown
              ? 'text-amber-800 dark:text-amber-300'
              : isDeveloper
              ? 'text-indigo-800 dark:text-indigo-300'
              : 'text-zinc-900 dark:text-zinc-100'
          }`}
        >
          {getPrimaryAuthorDisplay()}
        </span>
        <span className="text-zinc-400">·</span>
        <span className="text-zinc-500 dark:text-zinc-400 tabular-nums">#{absIdx + 1}</span>
        {msg.created_at && (
          <>
            <span className="text-zinc-400">·</span>
            <span className="text-zinc-500 dark:text-zinc-400 tabular-nums font-mono text-[11px]">
              {formatDate(msg.created_at, true)}
            </span>
          </>
        )}
        {isAltBranch && (
          <>
            <span className="text-zinc-400">·</span>
            <span className="text-amber-600 dark:text-amber-400 font-medium">
              Alt Branch ({msg.branch_index + 1})
            </span>
          </>
        )}
        {msg.is_edited === 1 && (
          <>
            <span className="text-zinc-400">·</span>
            <span className="text-blue-600 dark:text-blue-400 font-medium">Edited</span>
          </>
        )}
        {msg.original_conversation_title && (
          <>
            <span className="text-zinc-400">·</span>
            <span
              className="text-zinc-500 dark:text-zinc-400 italic truncate max-w-[180px]"
              title={`Original conversation: ${msg.original_conversation_title}${
                msg.original_conversation_id ? ` (${msg.original_conversation_id})` : ''
              }`}
            >
              from {msg.original_conversation_title}
            </span>
          </>
        )}
      </div>
    );

    // 1. CHAT APP MODE
    if (displayMode === 'chat') {
      if (isSystem || isDeveloper || isTool || isUnknown) {
        const groupedToolRadius =
          isTool && toolGroupInfo && toolGroupInfo.groupSize > 1
            ? `${toolGroupInfo.isFirstInGroup ? 'rounded-t-lg' : 'rounded-t-none border-t-0'} ${
                toolGroupInfo.isLastInGroup ? 'rounded-b-lg' : 'rounded-b-none'
              }`
            : 'rounded-lg';

        const cardStyle = isSystem
          ? 'border-dashed border-zinc-300 dark:border-zinc-700 bg-zinc-100/80 dark:bg-zinc-900/60'
          : isDeveloper
          ? 'border-dashed border-indigo-200 dark:border-indigo-900/70 bg-indigo-50/45 dark:bg-indigo-950/20'
          : isTool
          ? 'border-zinc-300 dark:border-zinc-700/80 bg-zinc-50 dark:bg-[#10141D]'
          : 'border-amber-300/90 dark:border-amber-800/70 bg-amber-50/50 dark:bg-amber-950/20';

        return (
          <div
            ref={(el) => onRegisterRef(msg.id, el)}
            data-message-role={msg.role}
            data-alignment="center"
            className={`w-full ${
              isTool && toolGroupInfo && !toolGroupInfo.isFirstInGroup ? '-mt-4' : ''
            }`}
          >
            {isTool && toolGroupInfo && toolGroupInfo.isFirstInGroup && toolGroupInfo.groupSize > 1 && (
              <div className="flex items-center gap-1.5 px-3.5 py-1.5 rounded-t-lg border border-b-0 border-zinc-300 dark:border-zinc-700/80 bg-zinc-100 dark:bg-zinc-900 text-[11px] font-medium text-zinc-600 dark:text-zinc-300 tabular-nums">
                <Wrench className="w-3 h-3" />
                <span>Tool Activity ({toolGroupInfo.groupSize} steps)</span>
              </div>
            )}

            <div
              className={`border transition-colors ${
                isTool && toolGroupInfo && toolGroupInfo.groupSize > 1 && toolGroupInfo.isFirstInGroup
                  ? 'rounded-t-none ' + (toolGroupInfo.isLastInGroup ? 'rounded-b-lg' : 'rounded-b-none')
                  : groupedToolRadius
              } ${highlightRing || cardStyle}`}
            >
              <div className="flex items-center justify-between gap-3 px-3.5 py-2 border-b border-zinc-200/70 dark:border-zinc-800/70 text-xs">
                {renderMetaStrip(true)}
                {renderActionButtons()}
              </div>
              <div className="px-4 py-2.5 min-w-0 overflow-x-auto text-sm">
                {renderBodyOrEditor(true)}
                {renderAttachments(true)}
                {renderNotes(true)}
              </div>
            </div>
          </div>
        );
      }

      const avatar = (
        <div
          className={`w-7 h-7 rounded-full flex items-center justify-center shrink-0 mt-1 border text-xs font-semibold ${
            isUser
              ? 'bg-blue-600 border-blue-600 text-white'
              : 'bg-white dark:bg-[#171D29] border-zinc-300 dark:border-zinc-700 text-zinc-700 dark:text-zinc-200'
          }`}
          aria-hidden="true"
        >
          {isUser ? <User className="w-3.5 h-3.5" /> : <Bot className="w-3.5 h-3.5" />}
        </div>
      );

      return (
        <div
          ref={(el) => onRegisterRef(msg.id, el)}
          data-message-role={normalizedRole || msg.role}
          data-alignment={isUser ? 'right' : 'left'}
          className={`flex w-full ${isUser ? 'justify-end' : 'justify-start'}`}
        >
          <div
            className={`flex items-start gap-2.5 min-w-0 max-w-[82%] sm:max-w-[72%] ${
              isUser ? 'justify-end ml-auto' : 'justify-start mr-auto'
            }`}
          >
            {!isUser && avatar}

            <div
              className={`min-w-0 w-fit max-w-full rounded-2xl border transition-colors text-left ${
                isUser ? 'rounded-br-sm' : 'rounded-bl-sm'
              } ${
                highlightRing ||
                (isUser
                  ? 'border-blue-200 dark:border-blue-800/80'
                  : 'border-zinc-200 dark:border-zinc-800')
              } ${
                isUser ? 'bg-[#EAF1FE] dark:bg-[#182742]' : 'bg-white dark:bg-[#141923]'
              }`}
            >
              <div
                className={`flex items-center justify-between gap-3 px-4 py-2 border-b text-xs ${
                  isUser
                    ? 'border-blue-200/70 dark:border-blue-800/50'
                    : 'border-zinc-200/70 dark:border-zinc-800/70'
                }`}
              >
                {renderMetaStrip()}
                {renderActionButtons()}
              </div>

              <div className="px-4 py-3 min-w-0 overflow-x-auto">
                {renderBodyOrEditor(false)}
                {renderAttachments(false)}
                {renderNotes(false)}
              </div>
            </div>

            {isUser && avatar}
          </div>
        </div>
      );
    }

    // 2. COMPACT MODE
    if (displayMode === 'compact') {
      const compactSurface = isUser
        ? 'bg-[#F3F5FA] dark:bg-[#161D2C] border-zinc-200 dark:border-zinc-800'
        : isUnknown
        ? 'bg-amber-50/40 dark:bg-amber-950/15 border-amber-300/80 dark:border-amber-800/70'
        : isSystem || isDeveloper || isTool
        ? 'bg-zinc-50 dark:bg-[#10141D] border-dashed border-zinc-300 dark:border-zinc-700'
        : 'bg-white dark:bg-[#11151E] border-zinc-200 dark:border-zinc-800';

      return (
        <div
          ref={(el) => onRegisterRef(msg.id, el)}
          data-message-role={msg.role}
          className={`rounded-md border transition-colors ${
            highlightRing || compactSurface
          }`}
        >
          <div className="flex items-center justify-between gap-3 px-3 py-1.5 border-b border-zinc-200/60 dark:border-zinc-800/60 text-[11px]">
            {renderMetaStrip(true)}
            {renderActionButtons()}
          </div>
          <div className="px-3 py-2 min-w-0 overflow-x-auto">
            {renderBodyOrEditor(true)}
            {renderAttachments(true)}
            {renderNotes(true)}
          </div>
        </div>
      );
    }

    // 3. DOCUMENT MODE
    const docSurface = isUser
      ? 'bg-[#EFECE6] dark:bg-[#161C28] border-zinc-200 dark:border-zinc-800'
      : isUnknown
      ? 'bg-amber-50/40 dark:bg-amber-950/15 border-amber-300/80 dark:border-amber-800/70'
      : isSystem || isDeveloper || isTool
      ? 'bg-zinc-50 dark:bg-[#10141D] border-dashed border-zinc-300 dark:border-zinc-700'
      : 'bg-white dark:bg-[#12161F] border-zinc-200 dark:border-zinc-800';

    return (
      <div
        ref={(el) => onRegisterRef(msg.id, el)}
        data-message-role={msg.role}
        className={`rounded-lg border transition-colors ${
          highlightRing || docSurface
        }`}
      >
        <div className="flex items-center justify-between gap-3 px-4 py-2.5 border-b border-zinc-200/70 dark:border-zinc-800/70 text-xs">
          {renderMetaStrip(true)}
          {renderActionButtons()}
        </div>

        <div className="px-5 py-4 min-w-0 overflow-x-auto">
          {renderBodyOrEditor(false)}
          {renderAttachments(false)}
          {renderNotes(false)}
        </div>
      </div>
    );
  }
);

ReaderMessageItem.displayName = 'ReaderMessageItem';
