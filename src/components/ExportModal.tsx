import React, { useEffect, useState } from 'react';
import { Download, X } from 'lucide-react';
import { api } from '../lib/api';
import type { Folder, Project, VirtualMerge } from '../types/archive';

interface ExportModalProps {
  open: boolean;
  initialScope?: 'conversation' | 'merge' | 'selected' | 'folder' | 'project' | 'archive';
  initialId?: string;
  selectedIds?: string[];
  projects: Project[];
  folders: Folder[];
  merges: VirtualMerge[];
  onClose: () => void;
}

export const ExportModal: React.FC<ExportModalProps> = ({
  open,
  initialScope = 'archive',
  initialId = '',
  selectedIds = [],
  projects,
  folders,
  merges,
  onClose,
}) => {
  const [scope, setScope] = useState(initialScope);
  const [targetId, setTargetId] = useState(initialId);
  const [format, setFormat] = useState('markdown');
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setScope(initialScope);
      setTargetId(initialId);
      setError(null);
    }
  }, [open, initialScope, initialId]);

  if (!open) return null;

  const handleExport = async () => {
    setExporting(true);
    setError(null);
    try {
      await api.downloadExport({
        scope,
        format,
        id: targetId || undefined,
        selectedIds: scope === 'selected' ? selectedIds : undefined,
      });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Export failed.');
    } finally {
      setExporting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
      <div className="w-full max-w-lg rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#12161F] text-zinc-900 dark:text-zinc-100 shadow-xl">
        <div className="flex items-center justify-between px-5 py-4 border-b border-zinc-200 dark:border-zinc-800">
          <div>
            <h2 className="text-base font-semibold">Export Archive Data</h2>
            <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">
              Generate portable files, Notion-compatible ZIP packages, or full archive backups
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-md hover:bg-zinc-100 dark:hover:bg-zinc-800 text-zinc-500"
            aria-label="Close"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 space-y-4">
          {error && (
            <div className="p-3 rounded-md border border-red-300 dark:border-red-800 bg-red-50 dark:bg-red-950/40 text-xs text-red-700 dark:text-red-300">
              {error}
            </div>
          )}

          <div>
            <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-400 mb-1.5">
              Export Scope
            </label>
            <select
              value={scope}
              onChange={(e) => {
                setScope(e.target.value as typeof scope);
                setTargetId('');
              }}
              className="w-full px-3 py-2 text-sm rounded-md border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900"
            >
              <option value="archive">Entire Archive (non-trashed)</option>
              {initialScope === 'conversation' && initialId && (
                <option value="conversation">Current Conversation</option>
              )}
              {selectedIds.length > 0 && (
                <option value="selected">Selected Conversations ({selectedIds.length})</option>
              )}
              <option value="merge">One Merged Collection</option>
              <option value="project">One Project</option>
              <option value="folder">One Folder (including subfolders)</option>
            </select>
          </div>

          {scope === 'merge' && (
            <div>
              <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-400 mb-1.5">
                Select Merged Collection
              </label>
              <select
                value={targetId}
                onChange={(e) => setTargetId(e.target.value)}
                className="w-full px-3 py-2 text-sm rounded-md border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900"
              >
                <option value="">Choose a merged collection...</option>
                {merges.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.title} ({m.items.length} conversations)
                  </option>
                ))}
              </select>
            </div>
          )}

          {scope === 'project' && (
            <div>
              <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-400 mb-1.5">
                Select Project
              </label>
              <select
                value={targetId}
                onChange={(e) => setTargetId(e.target.value)}
                className="w-full px-3 py-2 text-sm rounded-md border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900"
              >
                <option value="">Choose a project...</option>
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </div>
          )}

          {scope === 'folder' && (
            <div>
              <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-400 mb-1.5">
                Select Folder
              </label>
              <select
                value={targetId}
                onChange={(e) => setTargetId(e.target.value)}
                className="w-full px-3 py-2 text-sm rounded-md border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900"
              >
                <option value="">Choose a folder...</option>
                {folders.map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.name}
                  </option>
                ))}
              </select>
            </div>
          )}

          <div>
            <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-400 mb-1.5">
              Format
            </label>
            <div className="grid grid-cols-2 gap-2">
              {[
                { id: 'markdown', label: 'Markdown (.md)', desc: 'Clean readable prose' },
                { id: 'json', label: 'JSON (.json)', desc: 'Structured data + metadata' },
                { id: 'txt', label: 'Plain Text (.txt)', desc: 'Universal transcript' },
                { id: 'csv', label: 'CSV (.csv)', desc: 'Tabular message spreadsheet' },
                { id: 'notion_zip', label: 'Notion-Compatible ZIP', desc: 'MD + folders + attachments' },
                { id: 'backup_zip', label: 'Full SQLite Backup ZIP', desc: 'Complete DB + attachments' },
              ].map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setFormat(opt.id)}
                  className={`p-2.5 rounded-md border text-left transition-colors ${
                    format === opt.id
                      ? 'border-blue-600 bg-blue-600/8 dark:bg-blue-500/15'
                      : 'border-zinc-200 dark:border-zinc-800 hover:bg-zinc-50 dark:hover:bg-zinc-900/50'
                  }`}
                >
                  <div className="text-xs font-semibold">{opt.label}</div>
                  <div className="text-[11px] text-zinc-500 dark:text-zinc-400 mt-0.5">{opt.desc}</div>
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="flex items-center justify-end gap-2 px-5 py-3.5 border-t border-zinc-200 dark:border-zinc-800 bg-zinc-50/70 dark:bg-zinc-900/40">
          <button
            type="button"
            onClick={onClose}
            className="px-3 py-1.5 text-xs font-medium rounded-md hover:bg-zinc-100 dark:hover:bg-zinc-800"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={
              exporting ||
              ((scope === 'merge' || scope === 'project' || scope === 'folder') &&
                !targetId &&
                format !== 'backup_zip')
            }
            onClick={handleExport}
            className="inline-flex items-center gap-1.5 px-4 py-1.5 text-xs font-medium rounded-md bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-50"
          >
            <Download className="w-3.5 h-3.5" />
            {exporting ? 'Generating...' : 'Download Export'}
          </button>
        </div>
      </div>
    </div>
  );
};
