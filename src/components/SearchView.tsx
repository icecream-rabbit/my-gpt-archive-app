import React, { useEffect, useState } from 'react';
import { BookOpen, ExternalLink, MessageSquare, Search, StickyNote } from 'lucide-react';
import { api } from '../lib/api';
import { formatDate, formatSourceLabel, splitHighlightExcerpt } from '../lib/format';
import type { Folder, Project, SearchResultItem } from '../types/archive';

interface SearchViewProps {
  query: string;
  projects: Project[];
  folders: Folder[];
  onQueryChange: (q: string) => void;
  onOpenConversation: (conversationId: string, messageId?: string | null) => void;
  onOpenNotes: () => void;
  onOpenKnowledge: () => void;
}

export const SearchView: React.FC<SearchViewProps> = ({
  query,
  projects,
  folders,
  onQueryChange,
  onOpenConversation,
  onOpenNotes,
  onOpenKnowledge,
}) => {
  const [results, setResults] = useState<SearchResultItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [projectId, setProjectId] = useState('');
  const [folderId, setFolderId] = useState('');
  const [source, setSource] = useState('');
  const [favoriteOnly, setFavoriteOnly] = useState(false);
  const [archivedMode, setArchivedMode] = useState('exclude');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');

  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed) {
      setResults([]);
      return;
    }
    const timer = setTimeout(async () => {
      setLoading(true);
      try {
        const res = await api.search({
          q: trimmed,
          projectId: projectId || undefined,
          folderId: folderId || undefined,
          source: source || undefined,
          favorite: favoriteOnly ? '1' : undefined,
          archived: archivedMode,
          dateFrom: dateFrom ? new Date(dateFrom).getTime() : undefined,
          dateTo: dateTo ? new Date(dateTo).getTime() + 86400000 - 1 : undefined,
        });
        setResults(res.results);
      } finally {
        setLoading(false);
      }
    }, 180);
    return () => clearTimeout(timer);
  }, [query, projectId, folderId, source, favoriteOnly, archivedMode, dateFrom, dateTo]);

  return (
    <div className="flex-1 flex flex-col h-full overflow-hidden">
      <div className="shrink-0 border-b border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#12161F] px-6 py-4 space-y-3">
        <div className="flex items-center gap-3">
          <div className="flex-1 flex items-center gap-2 px-3 py-2 rounded-md border border-zinc-300 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-900">
            <Search className="w-4 h-4 text-zinc-400 shrink-0" />
            <input
              autoFocus
              value={query}
              onChange={(e) => onQueryChange(e.target.value)}
              placeholder="Search titles, user messages, AI responses, notes, tags, and knowledge..."
              className="w-full text-sm bg-transparent outline-none"
            />
          </div>
          <span className="text-xs text-zinc-500 tabular-nums shrink-0">
            {loading ? 'Searching...' : `${results.length} results`}
          </span>
        </div>

        {/* Search Filters */}
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <select
            value={projectId}
            onChange={(e) => setProjectId(e.target.value)}
            className="px-2.5 py-1.5 rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900"
          >
            <option value="">All Projects</option>
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>

          <select
            value={folderId}
            onChange={(e) => setFolderId(e.target.value)}
            className="px-2.5 py-1.5 rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900"
          >
            <option value="">All Folders</option>
            {folders.map((f) => (
              <option key={f.id} value={f.id}>
                {f.name}
              </option>
            ))}
          </select>

          <select
            value={source}
            onChange={(e) => setSource(e.target.value)}
            className="px-2.5 py-1.5 rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900"
          >
            <option value="">All Sources</option>
            <option value="chatgpt">ChatGPT</option>
            <option value="claude">Claude</option>
            <option value="gemini">Gemini</option>
            <option value="html">HTML</option>
            <option value="json">JSON</option>
            <option value="markdown">Markdown</option>
            <option value="text">Text</option>
            <option value="csv">CSV</option>
            <option value="pdf">PDF</option>
            <option value="docx">DOCX</option>
            <option value="internal">Internal</option>
          </select>

          <select
            value={archivedMode}
            onChange={(e) => setArchivedMode(e.target.value)}
            className="px-2.5 py-1.5 rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900"
          >
            <option value="exclude">Active Only</option>
            <option value="include">Include Archived</option>
            <option value="only">Archived Only</option>
          </select>

          <label className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded border border-zinc-300 dark:border-zinc-700 cursor-pointer">
            <input
              type="checkbox"
              checked={favoriteOnly}
              onChange={(e) => setFavoriteOnly(e.target.checked)}
            />
            <span>Favorites</span>
          </label>

          <div className="flex items-center gap-1.5">
            <span className="text-zinc-500">From</span>
            <input
              type="date"
              value={dateFrom}
              onChange={(e) => setDateFrom(e.target.value)}
              className="px-2 py-1 rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900"
            />
            <span className="text-zinc-500">To</span>
            <input
              type="date"
              value={dateTo}
              onChange={(e) => setDateTo(e.target.value)}
              className="px-2 py-1 rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900"
            />
          </div>
        </div>
      </div>

      <div className="flex-1 overflow-y-auto p-6 bg-[#F9F9F8] dark:bg-[#0B0E14]">
        <div className="max-w-4xl mx-auto space-y-2.5">
          {!query.trim() ? (
            <div className="p-10 text-center text-sm text-zinc-500">
              Type a keyword or phrase above to run a full-text SQLite FTS5 search across your archive.
            </div>
          ) : loading && results.length === 0 ? (
            <div className="p-10 text-center text-sm text-zinc-500">Searching archive...</div>
          ) : results.length === 0 ? (
            <div className="p-10 text-center text-sm text-zinc-500">
              No matches found for "{query}".
            </div>
          ) : (
            results.map((r, idx) => {
              const parts = splitHighlightExcerpt(r.excerpt);
              return (
                <button
                  key={`${r.type}-${r.id}-${idx}`}
                  type="button"
                  onClick={() => {
                    if (r.type === 'note' && !r.conversation_id) onOpenNotes();
                    else if (r.type === 'knowledge') onOpenKnowledge();
                    else if (r.conversation_id) onOpenConversation(r.conversation_id, r.message_id);
                  }}
                  className="w-full text-left p-4 rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#12161F] hover:border-blue-500 transition-colors space-y-1.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      {r.type === 'note' ? (
                        <StickyNote className="w-4 h-4 text-amber-600 shrink-0" />
                      ) : r.type === 'knowledge' ? (
                        <BookOpen className="w-4 h-4 text-emerald-600 shrink-0" />
                      ) : (
                        <MessageSquare className="w-4 h-4 text-blue-600 shrink-0" />
                      )}
                      <span className="font-semibold text-sm truncate">{r.title}</span>
                    </div>
                    <ExternalLink className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
                  </div>

                  <div className="text-[11px] text-zinc-500 dark:text-zinc-400 tabular-nums">
                    {r.type === 'message'
                      ? r.role === 'user'
                        ? 'User message'
                        : r.role === 'assistant'
                        ? 'Assistant response'
                        : r.role === 'system'
                        ? 'System message'
                        : r.role === 'developer'
                        ? 'Developer message'
                        : r.role === 'tool'
                        ? 'Tool output'
                        : 'Unknown role message'
                      : r.type === 'note'
                      ? 'Note'
                      : r.type === 'knowledge'
                      ? 'Knowledge Page'
                      : 'Conversation'}
                    {r.source && ` · ${formatSourceLabel(r.source)}`}
                    {r.created_at && ` · ${formatDate(r.created_at, true)}`}
                  </div>

                  <p className="text-xs text-zinc-700 dark:text-zinc-300 leading-relaxed">
                    {parts.map((part, i) =>
                      part.hit ? (
                        <mark
                          key={i}
                          className="bg-amber-200/80 dark:bg-amber-500/30 text-zinc-950 dark:text-amber-100 px-0.5 rounded"
                        >
                          {part.text}
                        </mark>
                      ) : (
                        <span key={i}>{part.text}</span>
                      )
                    )}
                  </p>
                </button>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
};
