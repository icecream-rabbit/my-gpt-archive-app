import React, { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  FileArchive,
  FileText,
  FolderPlus,
  Image as ImageIcon,
  Loader2,
  Plus,
  RefreshCw,
  Upload,
  X,
} from 'lucide-react';
import { api } from '../lib/api';
import { formatBytes, formatDate, formatSourceLabel } from '../lib/format';
import type {
  AttachmentRelinkResult,
  AttachmentScanReport,
  Folder,
  ImportInspectionResponse,
  Project,
} from '../types/archive';

interface ImportModalProps {
  open: boolean;
  activeProfileName?: string;
  projects: Project[];
  folders: Folder[];
  onClose: () => void;
  onImported: () => Promise<void>;
}

const ACCEPTED_EXTENSIONS =
  'image/*,.html,.htm,.json,.md,.markdown,.txt,.csv,.zip,.pdf,.docx,.png,.jpg,.jpeg,.gif,.webp,.svg,.bmp,.avif,.heic,.heif,.tif,.tiff,.ico,.dat,.mp3,.wav,.ogg,.m4a,.mp4,.webm';

const RESTORE_ACCEPTED_EXTENSIONS =
  'image/*,.zip,.dat,.png,.jpg,.jpeg,.gif,.webp,.svg,.bmp,.avif,.heic,.heif,.tif,.tiff,.ico';

function detectClientFormatLabel(filename: string): string {
  const ext = filename.split('.').pop()?.toLowerCase() || '';
  const map: Record<string, string> = {
    html: 'HTML',
    htm: 'HTML',
    json: 'JSON',
    md: 'Markdown',
    markdown: 'Markdown',
    txt: 'Text',
    csv: 'CSV',
    zip: 'ZIP Archive',
    pdf: 'PDF',
    docx: 'DOCX',
    png: 'PNG Image',
    jpg: 'JPEG Image',
    jpeg: 'JPEG Image',
    gif: 'GIF Image',
    webp: 'WebP Image',
    svg: 'SVG Image',
    bmp: 'BMP Image',
    avif: 'AVIF Image',
    heic: 'HEIC Image',
    heif: 'HEIF Image',
    tif: 'TIFF Image',
    tiff: 'TIFF Image',
    ico: 'ICO Image',
    dat: 'Asset Data (.dat)',
  };
  return map[ext] || (ext ? ext.toUpperCase() : 'Asset File');
}

function mergeUniqueFiles(existing: File[], incoming: File[]): File[] {
  const map = new Map<string, File>();
  for (const f of existing) {
    map.set(`${f.name}::${f.size}::${f.lastModified}`, f);
  }
  for (const f of incoming) {
    map.set(`${f.name}::${f.size}::${f.lastModified}`, f);
  }
  return Array.from(map.values());
}

export const ImportModal: React.FC<ImportModalProps> = ({
  open,
  activeProfileName,
  projects,
  folders,
  onClose,
  onImported,
}) => {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const addMoreInputRef = useRef<HTMLInputElement | null>(null);
  const restoreInputRef = useRef<HTMLInputElement | null>(null);

  const [activeTab, setActiveTab] = useState<'import' | 'restore'>('import');
  const [selectedFiles, setSelectedFiles] = useState<File[]>([]);
  const [dragActive, setDragActive] = useState(false);
  const [inspecting, setInspecting] = useState(false);
  const [uploadPct, setUploadPct] = useState(0);
  const [uploadStage, setUploadStage] = useState<'uploading' | 'parsing' | null>(null);
  const [committing, setCommitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [inspection, setInspection] = useState<ImportInspectionResponse | null>(null);
  const [actions, setActions] = useState<Record<string, 'import' | 'skip' | 'overwrite' | 'copy'>>({});
  const [projectId, setProjectId] = useState<string>('');
  const [folderId, setFolderId] = useState<string>('');
  const [tagsInput, setTagsInput] = useState<string>('');
  const [resultSummary, setResultSummary] = useState<{
    imported: number;
    skipped: number;
    overwritten: number;
  } | null>(null);

  const [scanReport, setScanReport] = useState<AttachmentScanReport | null>(null);
  const [scanLoading, setScanLoading] = useState(false);
  const [relinking, setRelinking] = useState(false);
  const [relinkResult, setRelinkResult] = useState<AttachmentRelinkResult | null>(null);
  const [relinkError, setRelinkError] = useState<string | null>(null);

  const loadRestoreScan = async () => {
    setScanLoading(true);
    setRelinkError(null);
    try {
      const report = await api.scanAttachments();
      setScanReport(report);
    } catch (err) {
      setRelinkError(err instanceof Error ? err.message : 'Failed to scan attachments.');
    } finally {
      setScanLoading(false);
    }
  };

  useEffect(() => {
    if (open && activeTab === 'restore') {
      void loadRestoreScan();
    }
  }, [open, activeTab]);

  if (!open) return null;

  const reset = () => {
    setSelectedFiles([]);
    setDragActive(false);
    setInspecting(false);
    setUploadPct(0);
    setUploadStage(null);
    setInspection(null);
    setActions({});
    setError(null);
    setResultSummary(null);
    setProjectId('');
    setFolderId('');
    setTagsInput('');
    setRelinkResult(null);
    setRelinkError(null);
  };

  const runGlobalRelink = async (files: File[]) => {
    setRelinking(true);
    setRelinkError(null);
    try {
      const res = await api.relinkAttachments(files);
      setRelinkResult(res);
      await loadRestoreScan();
      await onImported();
    } catch (err) {
      setRelinkError(err instanceof Error ? err.message : 'Failed to restore images.');
    } finally {
      setRelinking(false);
    }
  };

  const runBatchInspect = async (filesToInspect: File[]) => {
    if (filesToInspect.length === 0) return;
    setError(null);
    setResultSummary(null);
    setInspecting(true);
    setUploadPct(0);
    setUploadStage('uploading');

    try {
      const resp = await api.inspectImportBatch(filesToInspect, (pct, stage) => {
        setUploadPct(pct);
        setUploadStage(stage);
      });
      setInspection(resp);
      const initialActions: Record<string, 'import' | 'skip' | 'overwrite' | 'copy'> = {};
      for (const item of resp.items) {
        initialActions[item.temp_id] = item.default_action;
      }
      setActions(initialActions);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to inspect uploaded files.');
    } finally {
      setInspecting(false);
      setUploadStage(null);
    }
  };

  const handleFilesAdded = async (fileList: FileList | File[] | null | undefined, append = false) => {
    if (!fileList) return;
    const incoming = Array.from(fileList);
    if (incoming.length === 0) return;
    const nextFiles = append ? mergeUniqueFiles(selectedFiles, incoming) : incoming;
    setSelectedFiles(nextFiles);
    await runBatchInspect(nextFiles);
  };

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (!inspecting && !committing) {
      setDragActive(true);
    }
  };

  const handleDragLeave = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setDragActive(false);
  };

  const handleDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setDragActive(false);
    if (inspecting || committing) return;
    const dropped = e.dataTransfer?.files;
    if (dropped && dropped.length > 0) {
      await handleFilesAdded(dropped, Boolean(inspection));
    }
  };

  const setBulkDuplicateAction = (act: 'skip' | 'overwrite' | 'copy') => {
    if (!inspection) return;
    const next = { ...actions };
    for (const item of inspection.items) {
      if (item.duplicate_status !== 'new') {
        next[item.temp_id] = act;
      }
    }
    setActions(next);
  };

  const handleCommit = async () => {
    if (!inspection || inspection.items.length === 0) return;
    setCommitting(true);
    setError(null);
    try {
      const decisions = inspection.items.map((item) => ({
        temp_id: item.temp_id,
        action: actions[item.temp_id] || 'import',
        existing_conversation_id: item.existing_conversation_id,
      }));
      const tagNames = tagsInput
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean);
      const res = await api.commitImport({
        session_id: inspection.session_id,
        decisions,
        project_id: projectId || null,
        folder_id: folderId || null,
        tag_names: tagNames,
      });
      setResultSummary(res);
      await onImported();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to commit import.');
    } finally {
      setCommitting(false);
    }
  };

  const totalSelectedBytes = selectedFiles.reduce((sum, f) => sum + f.size, 0);
  const parsedFileCount = inspection?.files?.filter((f) => f.status === 'parsed').length ?? 0;
  const failedFileCount = inspection?.files?.filter((f) => f.status === 'error').length ?? 0;
  const assetFileCount = inspection?.files?.filter((f) => f.status === 'asset_only').length ?? 0;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      <div className="w-full max-w-5xl max-h-[90vh] flex flex-col rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#12161F] text-zinc-900 dark:text-zinc-100 shadow-xl">
        {/* Header */}
        <div className="px-5 pt-4 pb-3 border-b border-zinc-200 dark:border-zinc-800 space-y-3">
          <div className="flex items-center justify-between">
            <div>
              <h2 className="text-base font-semibold">
                Import AI Conversations{activeProfileName ? ` → ${activeProfileName}` : ''}
              </h2>
              <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">
                External imports add conversations strictly to the current profile (for My GPT Archive backups, use Manage Profiles → Restore). Supports HTML, JSON, ZIP, Markdown, Text, CSV, PDF, DOCX, and all common image formats.
              </p>
            </div>
            <button
              type="button"
              onClick={() => {
                reset();
                onClose();
              }}
              className="p-1.5 rounded-md hover:bg-zinc-100 dark:hover:bg-zinc-800 text-zinc-500"
              aria-label="Close"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
          <div className="flex items-center gap-2 text-xs">
            <button
              type="button"
              onClick={() => setActiveTab('import')}
              className={`px-3 py-1.5 rounded-md font-medium border transition-colors ${
                activeTab === 'import'
                  ? 'border-blue-600 bg-blue-50 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300'
                  : 'border-zinc-200 dark:border-zinc-800 text-zinc-600 dark:text-zinc-400 hover:bg-zinc-100 dark:hover:bg-zinc-800'
              }`}
            >
              Import Conversations
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('restore')}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md font-medium border transition-colors ${
                activeTab === 'restore'
                  ? 'border-blue-600 bg-blue-50 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300'
                  : 'border-zinc-200 dark:border-zinc-800 text-zinc-600 dark:text-zinc-400 hover:bg-zinc-100 dark:hover:bg-zinc-800'
              }`}
            >
              <ImageIcon className="w-3.5 h-3.5" />
              <span>Restore Images to Existing Chats</span>
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-5 space-y-4">
          {activeTab === 'restore' ? (
            <div className="space-y-4">
              <div className="p-3.5 rounded-md border border-zinc-200 dark:border-zinc-800 bg-zinc-50/70 dark:bg-zinc-900/40 text-xs text-zinc-600 dark:text-zinc-300 leading-relaxed">
                Non-destructively scans already-imported conversations for missing image attachments or legacy <span className="font-mono">[Image Attachment: ...]</span> placeholders and restores inline rendering from local files or uploaded ChatGPT ZIP/asset files—preserving all conversation IDs, projects, tags, notes, and edited history.
              </div>

              {relinkError && (
                <div className="flex items-start gap-2 p-3 rounded-md border border-red-300 dark:border-red-800 bg-red-50 dark:bg-red-950/40 text-xs text-red-700 dark:text-red-300">
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>{relinkError}</span>
                </div>
              )}

              {scanLoading ? (
                <div className="flex items-center gap-2 text-xs text-zinc-500 py-4">
                  <Loader2 className="w-4 h-4 animate-spin text-blue-600" />
                  <span>Scanning archive image references...</span>
                </div>
              ) : scanReport ? (
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
                  <div className="p-3 rounded-md border border-zinc-200 dark:border-zinc-800">
                    <div className="text-lg font-semibold tabular-nums">
                      {scanReport.conversations_with_attachments}
                    </div>
                    <div className="text-zinc-500">Chats with Media</div>
                  </div>
                  <div className="p-3 rounded-md border border-zinc-200 dark:border-zinc-800">
                    <div className="text-lg font-semibold tabular-nums text-emerald-600 dark:text-emerald-400">
                      {scanReport.available_attachments}
                    </div>
                    <div className="text-zinc-500">Available Images</div>
                  </div>
                  <div className="p-3 rounded-md border border-zinc-200 dark:border-zinc-800">
                    <div className="text-lg font-semibold tabular-nums text-amber-600 dark:text-amber-400">
                      {scanReport.missing_attachments}
                    </div>
                    <div className="text-zinc-500">Missing Images</div>
                  </div>
                  <div className="p-3 rounded-md border border-zinc-200 dark:border-zinc-800">
                    <div className="text-lg font-semibold tabular-nums text-blue-600 dark:text-blue-400">
                      {scanReport.legacy_placeholder_messages}
                    </div>
                    <div className="text-zinc-500">Legacy Messages</div>
                  </div>
                </div>
              ) : null}

              {relinkResult && (
                <div className="p-3.5 rounded-md border border-emerald-300 dark:border-emerald-800 bg-emerald-50/70 dark:bg-emerald-950/25 text-xs text-emerald-900 dark:text-emerald-200 space-y-1">
                  <div className="font-semibold flex items-center gap-1.5">
                    <CheckCircle2 className="w-4 h-4 text-emerald-600" />
                    <span>Image Restoration Completed</span>
                  </div>
                  <div className="tabular-nums">
                    Updated {relinkResult.conversations_updated} conversation{relinkResult.conversations_updated === 1 ? '' : 's'} ({relinkResult.messages_updated} message{relinkResult.messages_updated === 1 ? '' : 's'}) · Restored {relinkResult.attachments_restored} image{relinkResult.attachments_restored === 1 ? '' : 's'} · Indexed {relinkResult.uploaded_assets_indexed} uploaded asset{relinkResult.uploaded_assets_indexed === 1 ? '' : 's'} · Remaining missing: {relinkResult.attachments_still_missing}
                  </div>
                </div>
              )}

              <div className="flex flex-wrap items-center gap-3">
                <button
                  type="button"
                  disabled={relinking}
                  onClick={() => void runGlobalRelink([])}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-md border border-zinc-300 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-50"
                >
                  {relinking ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <RefreshCw className="w-3.5 h-3.5" />
                  )}
                  <span>Re-index Local Attachments</span>
                </button>
                <button
                  type="button"
                  disabled={relinking}
                  onClick={() => restoreInputRef.current?.click()}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-md bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-50"
                >
                  <Upload className="w-3.5 h-3.5" />
                  <span>Upload Export ZIP or Image Assets (.dat, PNG, WebP, SVG...)</span>
                </button>
                <input
                  ref={restoreInputRef}
                  type="file"
                  multiple
                  accept={RESTORE_ACCEPTED_EXTENSIONS}
                  disabled={relinking}
                  onChange={(e) => {
                    const list = e.target.files ? Array.from(e.target.files) : [];
                    e.target.value = '';
                    if (list.length > 0) {
                      void runGlobalRelink(list);
                    }
                  }}
                  className="hidden"
                />
              </div>

              {scanReport && scanReport.items.length > 0 && (
                <div className="border border-zinc-200 dark:border-zinc-800 rounded-md overflow-hidden">
                  <div className="px-3 py-2 bg-zinc-50 dark:bg-zinc-900/60 border-b border-zinc-200 dark:border-zinc-800 text-xs font-medium text-zinc-700 dark:text-zinc-300">
                    Conversations with Image Attachments ({scanReport.items.length})
                  </div>
                  <div className="max-h-60 overflow-y-auto">
                    <table className="w-full text-left text-xs">
                      <thead className="bg-zinc-50/60 dark:bg-zinc-900/40 border-b border-zinc-200 dark:border-zinc-800 text-zinc-500">
                        <tr>
                          <th className="py-1.5 px-3 font-medium">Conversation</th>
                          <th className="py-1.5 px-3 font-medium text-right">Available</th>
                          <th className="py-1.5 px-3 font-medium text-right">Missing</th>
                          <th className="py-1.5 px-3 font-medium text-right">Legacy</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-zinc-200 dark:divide-zinc-800">
                        {scanReport.items.map((item) => (
                          <tr key={item.conversation_id}>
                            <td className="py-1.5 px-3 max-w-[280px]">
                              <div className="font-medium truncate">{item.title}</div>
                            </td>
                            <td className="py-1.5 px-3 text-right tabular-nums text-emerald-600 dark:text-emerald-400">
                              {item.available_attachments}
                            </td>
                            <td className="py-1.5 px-3 text-right tabular-nums text-amber-600 dark:text-amber-400">
                              {item.missing_attachments}
                            </td>
                            <td className="py-1.5 px-3 text-right tabular-nums text-zinc-500">
                              {item.legacy_placeholder_messages}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </div>
          ) : (
            <>
          {error && (
            <div className="flex items-start gap-2.5 p-3 rounded-md border border-red-300 dark:border-red-800 bg-red-50 dark:bg-red-950/40 text-sm text-red-700 dark:text-red-300">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{error}</span>
            </div>
          )}

          {/* Upload & Parse Progress Bar */}
          {(inspecting || committing) && (
            <div className="p-4 rounded-md border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900/50 space-y-2.5">
              <div className="flex items-center justify-between text-xs">
                <div className="flex items-center gap-2 font-medium text-zinc-800 dark:text-zinc-200">
                  <Loader2 className="w-3.5 h-3.5 animate-spin text-blue-600" />
                  {committing
                    ? 'Saving imported conversations, attachments, and search index...'
                    : uploadStage === 'parsing'
                    ? `Parsing ${selectedFiles.length} file${selectedFiles.length === 1 ? '' : 's'} & checking for duplicates...`
                    : `Uploading ${selectedFiles.length} file${selectedFiles.length === 1 ? '' : 's'} (${formatBytes(totalSelectedBytes)})...`}
                </div>
                <span className="tabular-nums font-mono text-zinc-500 dark:text-zinc-400">
                  {committing ? 'Committing' : `${uploadPct}%`}
                </span>
              </div>
              <div className="w-full h-1.5 rounded-full bg-zinc-200 dark:bg-zinc-800 overflow-hidden">
                <div
                  className={`h-full bg-blue-600 transition-all duration-200 ${
                    uploadStage === 'parsing' || committing ? 'animate-pulse' : ''
                  }`}
                  style={{ width: `${committing ? 100 : Math.max(8, uploadPct)}%` }}
                />
              </div>

              {/* Live File Queue Preview during upload/parse */}
              {inspecting && selectedFiles.length > 0 && (
                <div className="pt-2 border-t border-zinc-200 dark:border-zinc-800 max-h-44 overflow-y-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="text-zinc-500 dark:text-zinc-400">
                      <tr>
                        <th className="py-1 pr-3 font-medium">File</th>
                        <th className="py-1 px-3 font-medium">Format</th>
                        <th className="py-1 px-3 font-medium">Size</th>
                        <th className="py-1 pl-3 font-medium text-right">Status</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-zinc-200/70 dark:divide-zinc-800/70">
                      {selectedFiles.map((f) => (
                        <tr key={`${f.name}-${f.size}-${f.lastModified}`}>
                          <td className="py-1.5 pr-3 font-medium truncate max-w-[260px]">{f.name}</td>
                          <td className="py-1.5 px-3 font-mono text-[11px] text-zinc-500">
                            {detectClientFormatLabel(f.name)}
                          </td>
                          <td className="py-1.5 px-3 tabular-nums text-zinc-500">
                            {formatBytes(f.size)}
                          </td>
                          <td className="py-1.5 pl-3 text-right text-blue-600 dark:text-blue-400">
                            {uploadStage === 'parsing' ? 'Parsing...' : 'Uploading...'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}

          {resultSummary ? (
            <div className="space-y-4">
              <div className="p-6 rounded-lg border border-zinc-200 dark:border-zinc-800 text-center space-y-3">
                <CheckCircle2 className="w-10 h-10 text-emerald-600 mx-auto" />
                <h3 className="text-base font-semibold">Import Completed</h3>
                <p className="text-sm text-zinc-600 dark:text-zinc-300 tabular-nums">
                  Imported {resultSummary.imported} new · Updated {resultSummary.overwritten} · Skipped{' '}
                  {resultSummary.skipped}
                </p>
                <div className="pt-2 flex justify-center gap-3">
                  <button
                    type="button"
                    onClick={reset}
                    className="px-4 py-2 text-xs font-medium rounded-md border border-zinc-300 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                  >
                    Import More Files
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      reset();
                      onClose();
                    }}
                    className="px-4 py-2 text-xs font-medium rounded-md bg-blue-600 text-white hover:bg-blue-700"
                  >
                    Done
                  </button>
                </div>
              </div>

              {inspection?.files && inspection.files.length > 0 && (
                <div className="border border-zinc-200 dark:border-zinc-800 rounded-md overflow-hidden">
                  <div className="px-3.5 py-2 bg-zinc-50 dark:bg-zinc-900/60 border-b border-zinc-200 dark:border-zinc-800 text-xs font-medium text-zinc-600 dark:text-zinc-300">
                    Processed Files Summary
                  </div>
                  <table className="w-full text-left text-xs">
                    <thead className="bg-zinc-50/50 dark:bg-zinc-900/40 border-b border-zinc-200 dark:border-zinc-800 text-zinc-500 dark:text-zinc-400">
                      <tr>
                        <th className="py-2 px-3 font-medium">File Name</th>
                        <th className="py-2 px-3 font-medium">Format</th>
                        <th className="py-2 px-3 font-medium">Size</th>
                        <th className="py-2 px-3 font-medium">Result</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-zinc-200 dark:divide-zinc-800">
                      {inspection.files.map((f) => (
                        <tr key={f.file_id}>
                          <td className="py-2 px-3 font-medium max-w-[260px] truncate">{f.filename}</td>
                          <td className="py-2 px-3 font-mono text-[11px] text-zinc-500">
                            {f.detected_format}
                          </td>
                          <td className="py-2 px-3 tabular-nums text-zinc-500">
                            {formatBytes(f.size_bytes)}
                          </td>
                          <td className="py-2 px-3">
                            {f.status === 'error' ? (
                              <span className="text-red-600 dark:text-red-400">
                                Failed — {f.error}
                              </span>
                            ) : f.status === 'asset_only' ? (
                              <span className="text-zinc-500 dark:text-zinc-400">
                                Companion Asset Attached
                              </span>
                            ) : (
                              <span className="text-emerald-600 dark:text-emerald-400 tabular-nums">
                                Succeeded ({f.conversation_count} conversation{f.conversation_count === 1 ? '' : 's'})
                              </span>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          ) : !inspection ? (
            !inspecting && (
              <div
                onClick={() => fileInputRef.current?.click()}
                className={`flex flex-col items-center justify-center border-2 border-dashed rounded-lg p-10 cursor-pointer transition-colors ${
                  dragActive
                    ? 'border-blue-600 bg-blue-50/60 dark:bg-blue-950/20'
                    : 'border-zinc-300 dark:border-zinc-700 hover:border-blue-500 bg-zinc-50/50 dark:bg-zinc-900/30'
                }`}
              >
                <Upload className="w-9 h-9 text-zinc-400 mb-3" />
                <span className="text-sm font-medium text-center">
                  {dragActive
                    ? 'Drop files here to upload and inspect'
                    : 'Drag and drop files here, or click to select multiple files'}
                </span>
                <span className="text-xs text-zinc-500 dark:text-zinc-400 mt-1.5 text-center max-w-xl leading-relaxed">
                  Conversation & text: <span className="font-mono">.html .htm .json .md .markdown .txt .csv</span>
                  {' · '}Archives & Docs: <span className="font-mono">.zip .pdf .docx</span>
                  {' · '}Images: <span className="font-mono">.png .jpg .gif .webp .svg .avif .heic .tiff .bmp .ico .dat</span>
                </span>
                <span className="text-[11px] text-zinc-400 dark:text-zinc-500 mt-1">
                  You can mix formats in the same batch or include companion images alongside HTML exports.
                </span>
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  accept={ACCEPTED_EXTENSIONS}
                  disabled={inspecting}
                  onChange={(e) => {
                    void handleFilesAdded(e.target.files, false);
                    e.target.value = '';
                  }}
                  className="hidden"
                />
              </div>
            )
          ) : (
            <>
              {/* Role Identification Warning Banner */}
              {inspection.warnings && inspection.warnings.length > 0 && (
                <div className="p-3.5 rounded-md border border-amber-300 dark:border-amber-800 bg-amber-50/90 dark:bg-amber-950/30 text-xs text-amber-900 dark:text-amber-200 space-y-1">
                  <div className="flex items-center gap-1.5 font-semibold">
                    <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
                    <span>Role Identification Notice</span>
                  </div>
                  <ul className="list-disc pl-5 space-y-0.5 text-amber-800 dark:text-amber-300">
                    {inspection.warnings.map((w, i) => (
                      <li key={i}>{w}</li>
                    ))}
                  </ul>
                </div>
              )}

              {/* Batch Inspection Summary Bar */}
              <div className="flex flex-wrap items-center justify-between gap-3 p-3.5 rounded-md border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900/40">
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <FileArchive className="w-4 h-4 text-blue-600 shrink-0" />
                  <span className="font-semibold text-sm">{inspection.filename}</span>
                  <span className="text-zinc-400">·</span>
                  <span className="text-zinc-600 dark:text-zinc-300 tabular-nums">
                    {parsedFileCount} parsed
                    {assetFileCount > 0 ? `, ${assetFileCount} asset${assetFileCount === 1 ? '' : 's'}` : ''}
                    {failedFileCount > 0 ? (
                      <span className="text-red-600 dark:text-red-400 font-medium">
                        {`, ${failedFileCount} failed`}
                      </span>
                    ) : null}
                  </span>
                  <span className="text-zinc-400">·</span>
                  <span className="text-zinc-500 dark:text-zinc-400 tabular-nums">
                    {inspection.total_conversations} conversation{inspection.total_conversations === 1 ? '' : 's'} ({inspection.new_count} new,{' '}
                    {inspection.duplicate_count} duplicate/matching)
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={inspecting || committing}
                    onClick={() => addMoreInputRef.current?.click()}
                    className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium rounded border border-zinc-300 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    Add Files
                  </button>
                  <input
                    ref={addMoreInputRef}
                    type="file"
                    multiple
                    accept={ACCEPTED_EXTENSIONS}
                    disabled={inspecting || committing}
                    onChange={(e) => {
                      void handleFilesAdded(e.target.files, true);
                      e.target.value = '';
                    }}
                    className="hidden"
                  />
                  {inspection.duplicate_count > 0 && (
                    <div className="flex items-center gap-1 text-xs">
                      <span className="text-zinc-500 dark:text-zinc-400 mr-0.5">Duplicates:</span>
                      <button
                        type="button"
                        onClick={() => setBulkDuplicateAction('skip')}
                        className="px-2 py-1 rounded border border-zinc-300 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                      >
                        Skip All
                      </button>
                      <button
                        type="button"
                        onClick={() => setBulkDuplicateAction('overwrite')}
                        className="px-2 py-1 rounded border border-zinc-300 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                      >
                        Update Existing
                      </button>
                      <button
                        type="button"
                        onClick={() => setBulkDuplicateAction('copy')}
                        className="px-2 py-1 rounded border border-zinc-300 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                      >
                        Import as Copy
                      </button>
                    </div>
                  )}
                </div>
              </div>

              {/* Per-File Status Table */}
              {inspection.files && inspection.files.length > 0 && (
                <div className="border border-zinc-200 dark:border-zinc-800 rounded-md overflow-hidden">
                  <div className="px-3 py-2 bg-zinc-50 dark:bg-zinc-900/60 border-b border-zinc-200 dark:border-zinc-800 flex items-center justify-between text-xs">
                    <span className="font-medium text-zinc-700 dark:text-zinc-300 flex items-center gap-1.5">
                      <FileText className="w-3.5 h-3.5 text-zinc-400" />
                      Uploaded Files ({inspection.files.length})
                    </span>
                    <span className="text-[11px] text-zinc-400">
                      Drop more files anywhere in this window to add to batch
                    </span>
                  </div>
                  <div className="max-h-48 overflow-y-auto">
                    <table className="w-full text-left text-xs">
                      <thead className="bg-zinc-50/70 dark:bg-zinc-900/40 border-b border-zinc-200 dark:border-zinc-800 text-zinc-500 dark:text-zinc-400">
                        <tr>
                          <th className="py-1.5 px-3 font-medium">File Name</th>
                          <th className="py-1.5 px-3 font-medium">Format</th>
                          <th className="py-1.5 px-3 font-medium">Size</th>
                          <th className="py-1.5 px-3 font-medium">Found</th>
                          <th className="py-1.5 px-3 font-medium">Status</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-zinc-200 dark:divide-zinc-800">
                        {inspection.files.map((f) => (
                          <tr key={f.file_id} className="hover:bg-zinc-50/60 dark:hover:bg-zinc-900/30">
                            <td className="py-2 px-3 max-w-[240px]">
                              <div className="font-medium truncate">{f.filename}</div>
                              {f.status === 'error' && f.error && (
                                <div className="text-[11px] text-red-600 dark:text-red-400 mt-0.5 break-words">
                                  {f.error}
                                </div>
                              )}
                              {f.status === 'parsed' && f.warnings && f.warnings.length > 0 && (
                                <div className="text-[11px] text-amber-700 dark:text-amber-400 mt-0.5 break-words">
                                  {f.warnings.join(' ')}
                                </div>
                              )}
                            </td>
                            <td className="py-2 px-3 font-mono text-[11px] text-zinc-600 dark:text-zinc-400">
                              {f.detected_format}
                            </td>
                            <td className="py-2 px-3 tabular-nums text-zinc-500">
                              {formatBytes(f.size_bytes)}
                            </td>
                            <td className="py-2 px-3 tabular-nums text-zinc-600 dark:text-zinc-300">
                              {f.status === 'asset_only'
                                ? 'Asset'
                                : `${f.conversation_count} conv${f.conversation_count === 1 ? '' : 's'}`}
                            </td>
                            <td className="py-2 px-3">
                              {f.status === 'error' ? (
                                <span className="inline-flex items-center gap-1 text-red-600 dark:text-red-400 font-medium">
                                  <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                                  Failed
                                </span>
                              ) : f.status === 'asset_only' ? (
                                <span className="inline-flex items-center gap-1 text-zinc-600 dark:text-zinc-400 font-medium">
                                  <FolderPlus className="w-3.5 h-3.5 shrink-0" />
                                  Asset Ready
                                </span>
                              ) : (
                                <span className="inline-flex items-center gap-1 text-emerald-600 dark:text-emerald-400 font-medium">
                                  <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                                  Success
                                </span>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}

              {/* Optional Organization (never mandatory before import) */}
              {inspection.items.length > 0 && (
                <div className="grid grid-cols-1 md:grid-cols-3 gap-3 p-3.5 rounded-md border border-zinc-200 dark:border-zinc-800">
                  <div>
                    <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-400 mb-1">
                      Project (optional — organize later)
                    </label>
                    <select
                      value={projectId}
                      onChange={(e) => setProjectId(e.target.value)}
                      className="w-full px-2.5 py-1.5 text-xs rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900"
                    >
                      <option value="">Unsorted / Leave Unassigned</option>
                      {projects.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-400 mb-1">
                      Folder (optional)
                    </label>
                    <select
                      value={folderId}
                      onChange={(e) => setFolderId(e.target.value)}
                      className="w-full px-2.5 py-1.5 text-xs rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900"
                    >
                      <option value="">No Folder</option>
                      {folders.map((f) => (
                        <option key={f.id} value={f.id}>
                          {f.name}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-400 mb-1">
                      Tags (comma-separated, optional)
                    </label>
                    <input
                      value={tagsInput}
                      onChange={(e) => setTagsInput(e.target.value)}
                      placeholder="e.g. worldbuilding, research"
                      className="w-full px-2.5 py-1.5 text-xs rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900"
                    />
                  </div>
                </div>
              )}

              {/* Conversation Preview List */}
              {inspection.items.length > 0 ? (
                <div className="border border-zinc-200 dark:border-zinc-800 rounded-md overflow-hidden">
                  <table className="w-full text-left text-xs">
                    <thead className="bg-zinc-50 dark:bg-zinc-900/60 border-b border-zinc-200 dark:border-zinc-800 text-zinc-500 dark:text-zinc-400">
                      <tr>
                        <th className="py-2 px-3 font-medium">Conversation Title</th>
                        <th className="py-2 px-3 font-medium">Source / File</th>
                        <th className="py-2 px-3 font-medium">Messages</th>
                        <th className="py-2 px-3 font-medium">Created</th>
                        <th className="py-2 px-3 font-medium">Status</th>
                        <th className="py-2 px-3 font-medium text-right">Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-zinc-200 dark:divide-zinc-800">
                      {inspection.items.map((item) => {
                        const isDup = item.duplicate_status !== 'new';
                        return (
                          <tr key={item.temp_id} className="hover:bg-zinc-50 dark:hover:bg-zinc-900/30">
                            <td className="py-2 px-3 max-w-[240px]">
                              <div className="font-medium truncate">{item.title}</div>
                              {item.external_id && (
                                <div className="text-[11px] font-mono text-zinc-400 truncate">
                                  {item.external_id}
                                </div>
                              )}
                            </td>
                            <td className="py-2 px-3 max-w-[180px]">
                              <div className="font-medium text-zinc-700 dark:text-zinc-300">
                                {formatSourceLabel(item.source)}
                              </div>
                              {item.source_filename && (
                                <div className="text-[11px] text-zinc-400 truncate" title={item.source_filename}>
                                  {item.source_filename}
                                </div>
                              )}
                            </td>
                            <td className="py-2 px-3 tabular-nums text-zinc-600 dark:text-zinc-300">
                              {item.message_count}
                              {item.branch_message_count > 0 && (
                                <span className="text-zinc-400"> (+{item.branch_message_count} alt)</span>
                              )}
                              {item.attachment_count > 0 && (
                                <span className="text-zinc-400"> · {item.attachment_count} files</span>
                              )}
                              {Boolean(item.unknown_role_count) && (
                                <div className="text-[11px] text-amber-700 dark:text-amber-400 font-medium">
                                  {item.unknown_role_count} unknown role
                                </div>
                              )}
                            </td>
                            <td className="py-2 px-3 tabular-nums text-zinc-500">
                              {formatDate(item.created_at)}
                            </td>
                            <td className="py-2 px-3">
                              {isDup ? (
                                <span className="inline-flex items-center gap-1 text-amber-600 dark:text-amber-400 font-medium">
                                  <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                                  {item.duplicate_status === 'exact_duplicate'
                                    ? 'Exact duplicate'
                                    : item.duplicate_status === 'updated_version'
                                    ? 'Newer version exists'
                                    : 'Matching title'}
                                </span>
                              ) : (
                                <span className="text-emerald-600 dark:text-emerald-400 font-medium">
                                  New
                                </span>
                              )}
                            </td>
                            <td className="py-2 px-3 text-right">
                              <select
                                value={actions[item.temp_id] || item.default_action}
                                onChange={(e) =>
                                  setActions((prev) => ({
                                    ...prev,
                                    [item.temp_id]: e.target.value as 'import' | 'skip' | 'overwrite' | 'copy',
                                  }))
                                }
                                className="px-2 py-1 text-xs rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900"
                              >
                                {!isDup && <option value="import">Import</option>}
                                {isDup && item.existing_conversation_id && (
                                  <option value="overwrite">Update Existing Record</option>
                                )}
                                {isDup && <option value="copy">Import as Separate Copy</option>}
                                <option value="skip">Skip</option>
                              </select>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              ) : (
                <div className="p-6 text-center text-xs text-zinc-500 dark:text-zinc-400 border border-zinc-200 dark:border-zinc-800 rounded-md">
                  No importable conversations were extracted from the uploaded files. Review the file errors above or choose different files.
                </div>
              )}
            </>
          )}
            </>
          )}
        </div>

        {/* Footer */}
        {activeTab === 'import' && inspection && !resultSummary && (
          <div className="flex items-center justify-between px-5 py-3.5 border-t border-zinc-200 dark:border-zinc-800 bg-zinc-50/70 dark:bg-zinc-900/40">
            <button
              type="button"
              disabled={inspecting || committing}
              onClick={reset}
              className="px-3 py-1.5 text-xs font-medium rounded-md border border-zinc-300 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-50"
            >
              Clear & Choose Different Files
            </button>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={committing}
                onClick={() => {
                  reset();
                  onClose();
                }}
                className="px-3 py-1.5 text-xs font-medium rounded-md hover:bg-zinc-100 dark:hover:bg-zinc-800"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={committing || inspecting || inspection.items.length === 0}
                onClick={handleCommit}
                className="px-4 py-1.5 text-xs font-medium rounded-md bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-50"
              >
                {committing
                  ? 'Importing...'
                  : `Commit ${inspection.items.filter((i) => (actions[i.temp_id] || i.default_action) !== 'skip').length} to Archive`}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
