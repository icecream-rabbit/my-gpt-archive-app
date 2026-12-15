import React, { useState } from 'react';
import {
  Archive,
  BookOpen,
  Bot,
  ChevronDown,
  ChevronRight,
  Folder as FolderIcon,
  FolderPlus,
  FolderSync,
  GitMerge,
  Inbox,
  Layers,
  ListChecks,
  MessageSquare,
  Pencil,
  Plus,
  Star,
  StickyNote,
  Tag as TagIcon,
  Trash2,
} from 'lucide-react';
import type { ArchiveStats, Folder, Project, Tag } from '../types/archive';

export type NavSection =
  | 'all'
  | 'favorites'
  | 'uncategorized'
  | 'merges'
  | 'notes'
  | 'knowledge'
  | 'title_sort'
  | 'sort_chats'
  | 'assistant'
  | 'archived'
  | 'trashed'
  | 'project'
  | 'folder'
  | 'tag'
  | 'search';

interface SidebarProps {
  collapsed: boolean;
  activeNav: NavSection;
  activeProjectId: string | null;
  activeFolderId: string | null;
  activeTagId: string | null;
  stats: ArchiveStats | null;
  projects: Project[];
  folders: Folder[];
  tags: Tag[];
  onSelectNav: (nav: NavSection, id?: string) => void;
  onCreateProject: (name: string) => Promise<void>;
  onRenameProject: (id: string, name: string) => Promise<void>;
  onToggleFavoriteProject: (p: Project) => Promise<void>;
  onDeleteProject: (id: string) => Promise<void>;
  onCreateFolder: (name: string, parentId: string | null, projectId: string | null) => Promise<void>;
  onRenameFolder: (id: string, name: string) => Promise<void>;
  onToggleFavoriteFolder: (f: Folder) => Promise<void>;
  onDeleteFolder: (id: string) => Promise<void>;
}

export const Sidebar: React.FC<SidebarProps> = ({
  collapsed,
  activeNav,
  activeProjectId,
  activeFolderId,
  activeTagId,
  stats,
  projects,
  folders,
  tags,
  onSelectNav,
  onCreateProject,
  onRenameProject,
  onToggleFavoriteProject,
  onDeleteProject,
  onCreateFolder,
  onRenameFolder,
  onToggleFavoriteFolder,
  onDeleteFolder,
}) => {
  const [expandedFolders, setExpandedFolders] = useState<Record<string, boolean>>({});
  const [newProjectOpen, setNewProjectOpen] = useState(false);
  const [newProjectName, setNewProjectName] = useState('');
  const [newFolderTarget, setNewFolderTarget] = useState<{
    parentId: string | null;
    projectId: string | null;
  } | null>(null);
  const [newFolderName, setNewFolderName] = useState('');
  const [editingItem, setEditingItem] = useState<{
    kind: 'project' | 'folder';
    id: string;
    name: string;
  } | null>(null);

  if (collapsed) {
    return null;
  }

  const toggleExpand = (id: string) => {
    setExpandedFolders((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const handleAddProject = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newProjectName.trim()) return;
    await onCreateProject(newProjectName.trim());
    setNewProjectName('');
    setNewProjectOpen(false);
  };

  const handleAddFolder = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newFolderName.trim() || !newFolderTarget) return;
    await onCreateFolder(newFolderName.trim(), newFolderTarget.parentId, newFolderTarget.projectId);
    if (newFolderTarget.parentId) {
      setExpandedFolders((prev) => ({ ...prev, [newFolderTarget.parentId!]: true }));
    }
    setNewFolderName('');
    setNewFolderTarget(null);
  };

  const handleRenameSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingItem || !editingItem.name.trim()) return;
    if (editingItem.kind === 'project') {
      await onRenameProject(editingItem.id, editingItem.name.trim());
    } else {
      await onRenameFolder(editingItem.id, editingItem.name.trim());
    }
    setEditingItem(null);
  };

  const navButtonClass = (isActive: boolean) =>
    `w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-md text-[13px] transition-colors whitespace-nowrap ${
      isActive
        ? 'bg-blue-600/10 text-blue-700 dark:bg-blue-500/15 dark:text-blue-300 font-medium'
        : 'text-zinc-700 dark:text-zinc-300 hover:bg-zinc-200/60 dark:hover:bg-zinc-800/70'
    }`;

  const renderFolderTree = (parentId: string | null, depth = 0, pinnedRoot?: boolean): React.ReactNode => {
    const children = folders.filter(
      (f) =>
        (f.parent_id || null) === parentId &&
        (parentId !== null || pinnedRoot === undefined || Boolean(f.is_favorite) === pinnedRoot)
    );
    if (children.length === 0) return null;

    return children.map((folder) => {
      const hasChildren = folders.some((c) => c.parent_id === folder.id);
      const isExpanded = Boolean(expandedFolders[folder.id]);
      const isSelected = activeNav === 'folder' && activeFolderId === folder.id;

      if (editingItem?.kind === 'folder' && editingItem.id === folder.id) {
        return (
          <form
            key={folder.id}
            onSubmit={handleRenameSubmit}
            className="flex items-center gap-1 py-1"
            style={{ paddingLeft: `${depth * 14 + 8}px` }}
          >
            <input
              autoFocus
              value={editingItem.name}
              onChange={(e) => setEditingItem({ ...editingItem, name: e.target.value })}
              onBlur={() => setEditingItem(null)}
              className="w-full px-2 py-1 text-xs rounded border border-blue-500 bg-white dark:bg-zinc-900 text-zinc-900 dark:text-zinc-100 outline-none"
            />
          </form>
        );
      }

      return (
        <div key={folder.id}>
          <div
            className={`group flex items-center justify-between gap-1 pr-1.5 py-1 rounded-md text-[13px] transition-colors ${
              isSelected
                ? 'bg-blue-600/10 text-blue-700 dark:bg-blue-500/15 dark:text-blue-300 font-medium'
                : 'text-zinc-700 dark:text-zinc-300 hover:bg-zinc-200/60 dark:hover:bg-zinc-800/70'
            }`}
            style={{ paddingLeft: `${depth * 14 + 6}px` }}
          >
            <div className="flex items-center gap-1.5 min-w-0 flex-1">
              <button
                type="button"
                onClick={() => toggleExpand(folder.id)}
                className={`p-0.5 rounded hover:bg-zinc-300/60 dark:hover:bg-zinc-700/60 shrink-0 ${
                  hasChildren ? 'opacity-100' : 'opacity-0 pointer-events-none'
                }`}
                aria-label={isExpanded ? 'Collapse folder' : 'Expand folder'}
              >
                {isExpanded ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
              </button>
              <button
                type="button"
                onClick={() => onSelectNav('folder', folder.id)}
                className="flex items-center gap-1.5 min-w-0 flex-1 text-left"
              >
                <FolderIcon className="w-3.5 h-3.5 shrink-0 text-zinc-500 dark:text-zinc-400" />
                <span className="truncate">{folder.name}</span>
              </button>
            </div>
            <div className="flex items-center gap-0.5 shrink-0">
              <div className="hidden group-hover:flex items-center gap-0.5">
                <button
                  type="button"
                  title="New Subfolder"
                  onClick={() =>
                    setNewFolderTarget({ parentId: folder.id, projectId: folder.project_id })
                  }
                  className="p-1 rounded hover:bg-zinc-300/70 dark:hover:bg-zinc-700 text-zinc-500"
                >
                  <FolderPlus className="w-3 h-3" />
                </button>
                <button
                  type="button"
                  title={folder.is_favorite ? 'Unfavorite folder' : 'Favorite folder'}
                  onClick={() => onToggleFavoriteFolder(folder)}
                  className="p-1 rounded hover:bg-zinc-300/70 dark:hover:bg-zinc-700 text-zinc-500"
                >
                  <Star
                    className={`w-3 h-3 ${folder.is_favorite ? 'fill-amber-500 text-amber-500' : ''}`}
                  />
                </button>
                <button
                  type="button"
                  title="Rename folder"
                  onClick={() => setEditingItem({ kind: 'folder', id: folder.id, name: folder.name })}
                  className="p-1 rounded hover:bg-zinc-300/70 dark:hover:bg-zinc-700 text-zinc-500"
                >
                  <Pencil className="w-3 h-3" />
                </button>
                <button
                  type="button"
                  title="Delete folder"
                  onClick={() => onDeleteFolder(folder.id)}
                  className="p-1 rounded hover:bg-red-500/15 text-zinc-500 hover:text-red-600"
                >
                  <Trash2 className="w-3 h-3" />
                </button>
              </div>
              <span className="text-[11px] tabular-nums text-zinc-400 dark:text-zinc-500 group-hover:hidden px-1">
                {folder.conversation_count || 0}
              </span>
            </div>
          </div>
          {isExpanded && renderFolderTree(folder.id, depth + 1)}
        </div>
      );
    });
  };

  return (
    <aside className="w-[264px] shrink-0 border-r border-zinc-200 dark:border-zinc-800 bg-[#F4F4F2] dark:bg-[#0E121A] flex flex-col h-full select-none overflow-hidden">
      <div className="flex-1 overflow-y-auto px-2.5 py-3 space-y-5">
        {/* Primary Archive Navigation */}
        <div className="space-y-0.5">
          <button type="button" onClick={() => onSelectNav('all')} className={navButtonClass(activeNav === 'all')}>
            <span className="flex items-center gap-2 truncate">
              <MessageSquare className="w-4 h-4 shrink-0 text-zinc-500 dark:text-zinc-400" />
              <span>All Conversations</span>
            </span>
            <span className="text-[11px] tabular-nums text-zinc-500 dark:text-zinc-400">
              {stats?.active_conversations ?? 0}
            </span>
          </button>

          <button
            type="button"
            onClick={() => onSelectNav('favorites')}
            className={navButtonClass(activeNav === 'favorites')}
          >
            <span className="flex items-center gap-2 truncate">
              <Star className="w-4 h-4 shrink-0 text-zinc-500 dark:text-zinc-400" />
              <span>Favorites</span>
            </span>
            <span className="text-[11px] tabular-nums text-zinc-500 dark:text-zinc-400">
              {stats?.favorite_conversations ?? 0}
            </span>
          </button>

          <button
            type="button"
            onClick={() => onSelectNav('uncategorized')}
            className={navButtonClass(activeNav === 'uncategorized')}
          >
            <span className="flex items-center gap-2 truncate">
              <Inbox className="w-4 h-4 shrink-0 text-zinc-500 dark:text-zinc-400" />
              <span>Unsorted Inbox</span>
            </span>
            <span className="text-[11px] tabular-nums text-zinc-500 dark:text-zinc-400">
              {stats?.uncategorized_conversations ?? 0}
            </span>
          </button>

          <button
            type="button"
            onClick={() => onSelectNav('merges')}
            className={navButtonClass(activeNav === 'merges')}
          >
            <span className="flex items-center gap-2 truncate">
              <GitMerge className="w-4 h-4 shrink-0 text-zinc-500 dark:text-zinc-400" />
              <span>Merged Collections</span>
            </span>
            <span className="text-[11px] tabular-nums text-zinc-500 dark:text-zinc-400">
              {stats?.total_merges ?? 0}
            </span>
          </button>

          <button
            type="button"
            onClick={() => onSelectNav('notes')}
            className={navButtonClass(activeNav === 'notes')}
          >
            <span className="flex items-center gap-2 truncate">
              <StickyNote className="w-4 h-4 shrink-0 text-zinc-500 dark:text-zinc-400" />
              <span>Notes & Annotations</span>
            </span>
            <span className="text-[11px] tabular-nums text-zinc-500 dark:text-zinc-400">
              {stats?.total_notes ?? 0}
            </span>
          </button>

          <button
            type="button"
            onClick={() => onSelectNav('knowledge')}
            className={navButtonClass(activeNav === 'knowledge')}
          >
            <span className="flex items-center gap-2 truncate">
              <BookOpen className="w-4 h-4 shrink-0 text-zinc-500 dark:text-zinc-400" />
              <span>Knowledge Library</span>
            </span>
            <span className="text-[11px] tabular-nums text-zinc-500 dark:text-zinc-400">
              {stats?.total_knowledge_pages ?? 0}
            </span>
          </button>

          <button
            type="button"
            onClick={() => onSelectNav('title_sort')}
            className={navButtonClass(activeNav === 'title_sort')}
          >
            <span className="flex items-center gap-2 truncate">
              <ListChecks className="w-4 h-4 shrink-0 text-zinc-500 dark:text-zinc-400" />
              <span>Title Match Sort</span>
            </span>
          </button>

          <button
            type="button"
            onClick={() => onSelectNav('sort_chats')}
            className={navButtonClass(activeNav === 'sort_chats')}
          >
            <span className="flex items-center gap-2 truncate">
              <FolderSync className="w-4 h-4 shrink-0 text-zinc-500 dark:text-zinc-400" />
              <span>Context AI Sort</span>
            </span>
          </button>

          <button
            type="button"
            onClick={() => onSelectNav('assistant')}
            className={navButtonClass(activeNav === 'assistant')}
          >
            <span className="flex items-center gap-2 truncate">
              <Bot className="w-4 h-4 shrink-0 text-zinc-500 dark:text-zinc-400" />
              <span>AI Assistant</span>
            </span>
          </button>
        </div>

        {/* Projects */}
        <div className="space-y-1">
          <div className="flex items-center justify-between px-2 text-xs font-medium text-zinc-500 dark:text-zinc-400">
            <span>Projects</span>
            <button
              type="button"
              onClick={() => setNewProjectOpen((v) => !v)}
              className="p-1 rounded hover:bg-zinc-200 dark:hover:bg-zinc-800 text-zinc-600 dark:text-zinc-300"
              title="New Project"
            >
              <Plus className="w-3.5 h-3.5" />
            </button>
          </div>

          {newProjectOpen && (
            <form onSubmit={handleAddProject} className="px-1.5 py-1 flex items-center gap-1">
              <input
                autoFocus
                placeholder="Project name..."
                value={newProjectName}
                onChange={(e) => setNewProjectName(e.target.value)}
                className="flex-1 min-w-0 px-2 py-1 text-xs rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-zinc-900 dark:text-zinc-100 outline-none focus:border-blue-500"
              />
              <button
                type="submit"
                className="px-2 py-1 text-xs rounded bg-blue-600 text-white hover:bg-blue-700 shrink-0"
              >
                Add
              </button>
            </form>
          )}

          {projects.length === 0 ? (
            <p className="px-2.5 text-xs text-zinc-400 dark:text-zinc-500">No projects yet</p>
          ) : (
            <div className="space-y-0.5">
              {[
                { label: 'Pinned Projects', items: projects.filter((proj) => Boolean(proj.is_favorite)) },
                { label: 'Other Projects', items: projects.filter((proj) => !proj.is_favorite) },
              ].filter((group) => group.items.length > 0).map((group) => (
                <div key={group.label} className="space-y-0.5">
                  <div className="px-2 pt-2 pb-1 text-[11px] font-semibold uppercase tracking-wide text-zinc-400 dark:text-zinc-500 border-t border-zinc-200/80 dark:border-zinc-800/80">
                    {group.label}
                  </div>
                  <div className="space-y-0.5">
                    {group.items.map((proj) => {
                if (editingItem?.kind === 'project' && editingItem.id === proj.id) {
                  return (
                    <form key={proj.id} onSubmit={handleRenameSubmit} className="px-2 py-1">
                      <input
                        autoFocus
                        value={editingItem.name}
                        onChange={(e) => setEditingItem({ ...editingItem, name: e.target.value })}
                        onBlur={() => setEditingItem(null)}
                        className="w-full px-2 py-1 text-xs rounded border border-blue-500 bg-white dark:bg-zinc-900 text-zinc-900 dark:text-zinc-100 outline-none"
                      />
                    </form>
                  );
                }

                const isSelected = activeNav === 'project' && activeProjectId === proj.id;
                return (
                  <div
                    key={proj.id}
                    className={`group flex items-center justify-between gap-1 px-2.5 py-1.5 rounded-md text-[13px] transition-colors ${
                      isSelected
                        ? 'bg-blue-600/10 text-blue-700 dark:bg-blue-500/15 dark:text-blue-300 font-medium'
                        : 'text-zinc-700 dark:text-zinc-300 hover:bg-zinc-200/60 dark:hover:bg-zinc-800/70'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => onSelectNav('project', proj.id)}
                      className="flex items-center gap-2 min-w-0 flex-1 text-left"
                    >
                      <Layers className="w-3.5 h-3.5 shrink-0" style={{ color: proj.color || '#2563EB' }} />
                      <span className="truncate">{proj.name}</span>
                    </button>
                    <div className="flex items-center gap-0.5 shrink-0">
                      <div className="hidden group-hover:flex items-center gap-0.5">
                        <button
                          type="button"
                          title={proj.is_favorite ? 'Unfavorite project' : 'Favorite project'}
                          onClick={() => onToggleFavoriteProject(proj)}
                          className="p-1 rounded hover:bg-zinc-300/70 dark:hover:bg-zinc-700 text-zinc-500"
                        >
                          <Star
                            className={`w-3 h-3 ${proj.is_favorite ? 'fill-amber-500 text-amber-500' : ''}`}
                          />
                        </button>
                        <button
                          type="button"
                          title="Rename project"
                          onClick={() =>
                            setEditingItem({ kind: 'project', id: proj.id, name: proj.name })
                          }
                          className="p-1 rounded hover:bg-zinc-300/70 dark:hover:bg-zinc-700 text-zinc-500"
                        >
                          <Pencil className="w-3 h-3" />
                        </button>
                        <button
                          type="button"
                          title="Delete project"
                          onClick={() => onDeleteProject(proj.id)}
                          className="p-1 rounded hover:bg-red-500/15 text-zinc-500 hover:text-red-600"
                        >
                          <Trash2 className="w-3 h-3" />
                        </button>
                      </div>
                      <span className="text-[11px] tabular-nums text-zinc-400 dark:text-zinc-500 group-hover:hidden px-1">
                        {proj.conversation_count || 0}
                      </span>
                    </div>
                  </div>
                );
              })}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Folders */}
        <div className="space-y-1">
          <div className="flex items-center justify-between px-2 text-xs font-medium text-zinc-500 dark:text-zinc-400">
            <span>Folders</span>
            <button
              type="button"
              onClick={() => setNewFolderTarget({ parentId: null, projectId: activeProjectId })}
              className="p-1 rounded hover:bg-zinc-200 dark:hover:bg-zinc-800 text-zinc-600 dark:text-zinc-300"
              title="New Folder"
            >
              <Plus className="w-3.5 h-3.5" />
            </button>
          </div>

          {newFolderTarget && (
            <form onSubmit={handleAddFolder} className="px-1.5 py-1 flex items-center gap-1">
              <input
                autoFocus
                placeholder={newFolderTarget.parentId ? 'Subfolder name...' : 'Folder name...'}
                value={newFolderName}
                onChange={(e) => setNewFolderName(e.target.value)}
                className="flex-1 min-w-0 px-2 py-1 text-xs rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-zinc-900 dark:text-zinc-100 outline-none focus:border-blue-500"
              />
              <button
                type="submit"
                className="px-2 py-1 text-xs rounded bg-blue-600 text-white hover:bg-blue-700 shrink-0"
              >
                Add
              </button>
              <button
                type="button"
                onClick={() => setNewFolderTarget(null)}
                className="px-1.5 py-1 text-xs text-zinc-500 hover:text-zinc-700"
              >
                ×
              </button>
            </form>
          )}

          {folders.length === 0 ? (
            <p className="px-2.5 text-xs text-zinc-400 dark:text-zinc-500">No folders yet</p>
          ) : (
            <div className="space-y-0.5">
              <div className="px-2 pt-2 pb-1 text-[11px] font-semibold uppercase tracking-wide text-zinc-400 dark:text-zinc-500 border-t border-zinc-200/80 dark:border-zinc-800/80">
                Pinned Folders
              </div>
              {renderFolderTree(null, 0, true) || (
                <p className="px-2.5 py-1 text-xs text-zinc-400 dark:text-zinc-500">No pinned folders</p>
              )}
              <div className="px-2 pt-3 pb-1 text-[11px] font-semibold uppercase tracking-wide text-zinc-400 dark:text-zinc-500 border-t border-zinc-200/80 dark:border-zinc-800/80">
                Other Folders
              </div>
              {renderFolderTree(null, 0, false) || (
                <p className="px-2.5 py-1 text-xs text-zinc-400 dark:text-zinc-500">No other folders</p>
              )}
            </div>
          )}
        </div>

        {/* Tags */}
        {tags.length > 0 && (
          <div className="space-y-1">
            <div className="px-2 text-xs font-medium text-zinc-500 dark:text-zinc-400">Tags</div>
            <div className="space-y-0.5">
              {tags.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => onSelectNav('tag', t.id)}
                  className={navButtonClass(activeNav === 'tag' && activeTagId === t.id)}
                >
                  <span className="flex items-center gap-2 truncate">
                    <TagIcon className="w-3.5 h-3.5 shrink-0 text-zinc-400" />
                    <span className="truncate">#{t.name}</span>
                  </span>
                  <span className="text-[11px] tabular-nums text-zinc-400 dark:text-zinc-500">
                    {t.usage_count ?? 0}
                  </span>
                </button>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* Bottom Archive & Trash */}
      <div className="border-t border-zinc-200 dark:border-zinc-800 p-2 space-y-0.5">
        <button
          type="button"
          onClick={() => onSelectNav('archived')}
          className={navButtonClass(activeNav === 'archived')}
        >
          <span className="flex items-center gap-2 truncate">
            <Archive className="w-4 h-4 shrink-0 text-zinc-500 dark:text-zinc-400" />
            <span>Archive</span>
          </span>
          <span className="text-[11px] tabular-nums text-zinc-500 dark:text-zinc-400">
            {stats?.archived_conversations ?? 0}
          </span>
        </button>

        <button
          type="button"
          onClick={() => onSelectNav('trashed')}
          className={navButtonClass(activeNav === 'trashed')}
        >
          <span className="flex items-center gap-2 truncate">
            <Trash2 className="w-4 h-4 shrink-0 text-zinc-500 dark:text-zinc-400" />
            <span>Trash</span>
          </span>
          <span className="text-[11px] tabular-nums text-zinc-500 dark:text-zinc-400">
            {stats?.trashed_conversations ?? 0}
          </span>
        </button>
      </div>
    </aside>
  );
};
