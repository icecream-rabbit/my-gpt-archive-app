import React, { useEffect, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { History, Plus, Save, Search, StickyNote, Trash2, X } from 'lucide-react';
import { api } from '../lib/api';
import { formatDate } from '../lib/format';
import type { Folder, Note, NoteVersion, Project } from '../types/archive';

interface NotesViewProps {
  projects: Project[];
  folders: Folder[];
  onRefreshStats: () => Promise<void>;
  onOpenConversation: (conversationId: string, messageId?: string | null) => void;
}

export const NotesView: React.FC<NotesViewProps> = ({
  projects,
  folders,
  onRefreshStats,
  onOpenConversation,
}) => {
  const [notes, setNotes] = useState<Note[]>([]);
  const [loading, setLoading] = useState(true);
  const [filterText, setFilterText] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [draftTitle, setDraftTitle] = useState('');
  const [draftContent, setDraftContent] = useState('');
  const [draftProjectId, setDraftProjectId] = useState('');
  const [draftFolderId, setDraftFolderId] = useState('');
  const [previewMode, setPreviewMode] = useState(false);
  const [saving, setSaving] = useState(false);
  const [versionsModal, setVersionsModal] = useState<NoteVersion[] | null>(null);

  const loadNotes = async () => {
    setLoading(true);
    try {
      const res = await api.listNotes();
      setNotes(res.notes);
      if (res.notes.length > 0 && !selectedId) {
        selectNote(res.notes[0]);
      }
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadNotes();
  }, []);

  const selectNote = (n: Note) => {
    setSelectedId(n.id);
    setDraftTitle(n.title);
    setDraftContent(n.content);
    setDraftProjectId(n.project_id || '');
    setDraftFolderId(n.folder_id || '');
  };

  const handleCreateNote = async () => {
    const res = await api.createNote({
      title: 'Untitled Note',
      content: '',
      note_type: 'user_note',
    });
    await loadNotes();
    await onRefreshStats();
    selectNote(res.note);
    setPreviewMode(false);
  };

  const handleSave = async () => {
    if (!selectedId) return;
    setSaving(true);
    try {
      await api.updateNote(selectedId, {
        title: draftTitle.trim() || 'Untitled Note',
        content: draftContent,
        project_id: draftProjectId || null,
        folder_id: draftFolderId || null,
      });
      await loadNotes();
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (id: string) => {
    await api.deleteNote(id);
    if (selectedId === id) {
      setSelectedId(null);
      setDraftTitle('');
      setDraftContent('');
    }
    await loadNotes();
    await onRefreshStats();
  };

  const filteredNotes = notes.filter((n) => {
    const q = filterText.trim().toLowerCase();
    if (!q) return true;
    return (
      n.title.toLowerCase().includes(q) ||
      n.content.toLowerCase().includes(q) ||
      (n.conversation_title || '').toLowerCase().includes(q)
    );
  });

  const activeNote = notes.find((n) => n.id === selectedId) || null;

  return (
    <div className="flex-1 flex flex-col h-full overflow-hidden">
      <div className="shrink-0 border-b border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#12161F] px-6 py-4 flex items-center justify-between gap-4">
        <div>
          <h1 className="text-base font-semibold">Notes & Annotations</h1>
          <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">
            Standalone notes and conversation/message annotations kept separate from original imported records
          </p>
        </div>
        <button
          type="button"
          onClick={handleCreateNote}
          className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-md bg-blue-600 text-white hover:bg-blue-700 whitespace-nowrap"
        >
          <Plus className="w-3.5 h-3.5" />
          <span>New Standalone Note</span>
        </button>
      </div>

      <div className="flex-1 flex overflow-hidden">
        {/* Note List */}
        <div className="w-80 shrink-0 border-r border-zinc-200 dark:border-zinc-800 bg-[#F9F9F8] dark:bg-[#0B0E14] flex flex-col overflow-hidden">
          <div className="p-3 border-b border-zinc-200 dark:border-zinc-800">
            <div className="flex items-center gap-2 px-2.5 py-1.5 rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900">
              <Search className="w-3.5 h-3.5 text-zinc-400" />
              <input
                value={filterText}
                onChange={(e) => setFilterText(e.target.value)}
                placeholder="Filter notes..."
                className="w-full text-xs bg-transparent outline-none"
              />
            </div>
          </div>

          <div className="flex-1 overflow-y-auto p-2.5 space-y-1.5">
            {loading ? (
              <p className="text-xs text-zinc-500 p-4">Loading notes...</p>
            ) : filteredNotes.length === 0 ? (
              <div className="p-6 text-center text-xs text-zinc-500 space-y-2">
                <StickyNote className="w-7 h-7 mx-auto text-zinc-400" />
                <p>No notes found.</p>
              </div>
            ) : (
              filteredNotes.map((n) => (
                <button
                  key={n.id}
                  type="button"
                  onClick={() => selectNote(n)}
                  className={`w-full text-left p-3 rounded-md border transition-colors ${
                    selectedId === n.id
                      ? 'border-blue-600 bg-white dark:bg-[#12161F]'
                      : 'border-zinc-200 dark:border-zinc-800 bg-white/70 dark:bg-[#12161F]/60 hover:bg-white dark:hover:bg-[#12161F]'
                  }`}
                >
                  <div className="text-sm font-medium truncate">{n.title}</div>
                  <div className="text-[11px] text-zinc-500 dark:text-zinc-400 mt-1 tabular-nums truncate">
                    {n.note_type === 'user_note' ? 'User Note' : n.note_type} · {formatDate(n.updated_at)}
                  </div>
                  {n.conversation_title && (
                    <div className="text-[11px] text-blue-600 dark:text-blue-400 mt-0.5 truncate">
                      Linked: {n.conversation_title}
                    </div>
                  )}
                </button>
              ))
            )}
          </div>
        </div>

        {/* Note Editor */}
        <div className="flex-1 flex flex-col overflow-hidden bg-white dark:bg-[#12161F]">
          {!activeNote ? (
            <div className="flex-1 flex items-center justify-center text-sm text-zinc-500">
              Select a note or create a new standalone note.
            </div>
          ) : (
            <>
              <div className="shrink-0 px-6 py-3 border-b border-zinc-200 dark:border-zinc-800 flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2 text-xs text-zinc-500">
                  <span>{activeNote.note_type === 'user_note' ? 'User-Written Note' : activeNote.note_type}</span>
                  {activeNote.conversation_id && (
                    <>
                      <span>·</span>
                      <button
                        type="button"
                        onClick={() =>
                          onOpenConversation(activeNote.conversation_id!, activeNote.message_id)
                        }
                        className="text-blue-600 dark:text-blue-400 hover:underline"
                      >
                        Open Linked Conversation
                      </button>
                    </>
                  )}
                </div>

                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setPreviewMode((v) => !v)}
                    className="px-2.5 py-1.5 text-xs rounded border border-zinc-300 dark:border-zinc-700"
                  >
                    {previewMode ? 'Edit' : 'Preview'}
                  </button>
                  <button
                    type="button"
                    onClick={async () => {
                      const res = await api.getNoteVersions(activeNote.id);
                      setVersionsModal(res.versions);
                    }}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs rounded border border-zinc-300 dark:border-zinc-700"
                  >
                    <History className="w-3.5 h-3.5" />
                    <span>History</span>
                  </button>
                  <button
                    type="button"
                    disabled={saving}
                    onClick={handleSave}
                    className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium rounded bg-blue-600 text-white hover:bg-blue-700"
                  >
                    <Save className="w-3.5 h-3.5" />
                    <span>{saving ? 'Saving...' : 'Save'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => handleDelete(activeNote.id)}
                    className="p-1.5 rounded border border-zinc-300 dark:border-zinc-700 text-zinc-500 hover:text-red-600"
                    title="Delete note"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>

              <div className="flex-1 overflow-y-auto p-6 max-w-4xl w-full space-y-4">
                <input
                  value={draftTitle}
                  onChange={(e) => setDraftTitle(e.target.value)}
                  placeholder="Note title..."
                  className="w-full text-lg font-semibold bg-transparent border-b border-zinc-200 dark:border-zinc-800 pb-2 outline-none focus:border-blue-500"
                />

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                  <div>
                    <label className="block text-zinc-500 mb-1">Project</label>
                    <select
                      value={draftProjectId}
                      onChange={(e) => setDraftProjectId(e.target.value)}
                      className="w-full px-2.5 py-1.5 rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900"
                    >
                      <option value="">No Project</option>
                      {projects.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="block text-zinc-500 mb-1">Folder</label>
                    <select
                      value={draftFolderId}
                      onChange={(e) => setDraftFolderId(e.target.value)}
                      className="w-full px-2.5 py-1.5 rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900"
                    >
                      <option value="">No Folder</option>
                      {folders.map((f) => (
                        <option key={f.id} value={f.id}>
                          {f.name}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                {previewMode ? (
                  <div className="archive-prose pt-2">
                    <ReactMarkdown remarkPlugins={[remarkGfm]}>
                      {draftContent || '*Empty note*'}
                    </ReactMarkdown>
                  </div>
                ) : (
                  <textarea
                    rows={16}
                    value={draftContent}
                    onChange={(e) => setDraftContent(e.target.value)}
                    placeholder="Write Markdown notes..."
                    className="w-full p-3 text-sm font-mono rounded-md border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900/50 outline-none focus:border-blue-500"
                  />
                )}
              </div>
            </>
          )}
        </div>
      </div>

      {/* Note Version History Modal */}
      {versionsModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="w-full max-w-xl max-h-[80vh] flex flex-col rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#12161F] shadow-xl">
            <div className="flex items-center justify-between px-5 py-3.5 border-b border-zinc-200 dark:border-zinc-800">
              <h3 className="text-sm font-semibold">Note Version History</h3>
              <button type="button" onClick={() => setVersionsModal(null)} className="text-zinc-400">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="flex-1 overflow-y-auto p-5 space-y-3">
              {versionsModal.map((v) => (
                <div
                  key={v.id}
                  className="p-3 rounded border border-zinc-200 dark:border-zinc-800 space-y-1.5 text-xs"
                >
                  <div className="flex items-center justify-between">
                    <span className="font-semibold tabular-nums">
                      Version {v.version_number} · {formatDate(v.created_at, true)}
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        setDraftTitle(v.title);
                        setDraftContent(v.content);
                        setVersionsModal(null);
                      }}
                      className="text-blue-600 dark:text-blue-400 hover:underline"
                    >
                      Load into Editor
                    </button>
                  </div>
                  <div className="font-medium">{v.title}</div>
                  <pre className="p-2 rounded bg-zinc-100 dark:bg-zinc-900 whitespace-pre-wrap max-h-36 overflow-y-auto">
                    {v.content}
                  </pre>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
