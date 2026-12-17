import React, { useState } from 'react';
import * as LucideIcons from 'lucide-react';
import {
  Archive,
  Bookmark,
  BookOpen,
  Camera,
  Code,
  Compass,
  FlaskConical,
  Globe,
  Heart,
  Lightbulb,
  Palette,
  Sparkles,
  Zap,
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

type SidebarIconComponent = React.ComponentType<{ className?: string; style?: React.CSSProperties }>;

const allLucideIcons = Object.entries(LucideIcons)
  .filter(([name, component]) =>
    /^[A-Z]/.test(name) &&
    name !== 'Icon' &&
    (typeof component === 'function' || (typeof component === 'object' && component !== null))
  )
  .map(([name, component]) => ({ name, Icon: component as SidebarIconComponent }))
  .sort((a, b) => a.name.localeCompare(b.name));

const getSidebarIcon = (name: string | null | undefined, fallback: SidebarIconComponent) =>
  allLucideIcons.find((item) => item.name === name)?.Icon || fallback;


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
  onUpdateAppearance: (
    kind: 'project' | 'folder' | 'tag',
    id: string,
    patch: { icon: string; color: string }
  ) => Promise<void>;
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
  onUpdateAppearance,
}) => {
  const [expandedFolders, setExpandedFolders] = useState<Record<string, boolean>>({});
  const [newProjectOpen, setNewProjectOpen] = useState(false);
  const [newProjectName, setNewProjectName] = useState('');
  const [newFolderTarget, setNewFolderTarget] = useState<{
    parentId: string | null;
    projectId: string | null;
  } | null>(null);
  const [newFolderName, setNewFolderName] = useState('');
  const [iconSearch, setIconSearch] = useState('');
  const [appearanceItem, setAppearanceItem] = useState<{
    kind: 'project' | 'folder' | 'tag';
    id: string;
    name: string;
    icon: string;
    color: string;
  } | null>(null);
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

  const iconOptions = allLucideIcons;
  const filteredIconOptions = iconOptions.filter(({ name }) => name.toLowerCase().includes(iconSearch.trim().toLowerCase()));
  const colourOptions = ['#2563EB', '#0D9488', '#16A34A', '#65A30D', '#CA8A04', '#EA580C', '#DC2626', '#DB2777', '#9333EA', '#64748B'];
  const navButtonClass = (isActive: boolean) =>
    `w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-md text-[13px] transition-colors whitespace-nowrap ${
      isActive
        ? 'bg-blue-600/10 text-blue-700 dark:bg-blue-500/15 dark:text-blue-300 font-medium'
        : 'text-zinc-700 dark:text-zinc-300 hover:bg-zinc-200/60 dark:hover:bg-zinc-800/70'
    }`;

  const renderFolderTree = (parentId: string | null, depth = 0): React.ReactNode => {
    const children = folders.filter((f) => (f.parent_id || null) === parentId);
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
                {(() => {
                  const FolderItemIcon = getSidebarIcon(folder.icon, FolderIcon);
                  return <FolderItemIcon className="w-3.5 h-3.5 shrink-0" style={{ color: folder.color || '#64748B' }} />;
                })()}
                <span className="truncate">{folder.name}</span>
              </button>
            </div>
            <div className="flex items-center gap-0.5 shrink-0">
              <div className="flex items-center gap-0.5">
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
                  title="Customise folder appearance"
                  onClick={() => setAppearanceItem({ kind: 'folder', id: folder.id, name: folder.name, icon: folder.icon || 'Folder', color: folder.color || '#64748B' })}
                  className="p-1 rounded hover:bg-zinc-300/70 dark:hover:bg-zinc-700 text-zinc-500"
                >
                  <Palette className="w-3 h-3" />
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
              {projects.map((proj) => {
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
                      {(() => {
                        const ProjectItemIcon = getSidebarIcon(proj.icon, Layers);
                        return <ProjectItemIcon className="w-3.5 h-3.5 shrink-0" style={{ color: proj.color || '#2563EB' }} />;
                      })()}
                      <span className="truncate">{proj.name}</span>
                    </button>
                    <div className="flex items-center gap-0.5 shrink-0">
                      <div className="flex items-center gap-0.5">
                        <button
                          type="button"
                          title="Customise project appearance"
                          onClick={() => setAppearanceItem({ kind: 'project', id: proj.id, name: proj.name, icon: proj.icon || 'Layers', color: proj.color || '#2563EB' })}
                          className="p-1 rounded hover:bg-zinc-300/70 dark:hover:bg-zinc-700 text-zinc-500"
                        >
                          <Palette className="w-3 h-3" />
                        </button>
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
            <div className="space-y-0.5">{renderFolderTree(null, 0)}</div>
          )}
        </div>

        {/* Tags */}
        {tags.length > 0 && (
          <div className="space-y-1">
            <div className="px-2 text-xs font-medium text-zinc-500 dark:text-zinc-400">Tags</div>
            <div className="space-y-0.5">
              {tags.map((t) => {
                const TagItemIcon = getSidebarIcon(t.icon, TagIcon);
                return (
                  <div key={t.id} className="group flex items-center gap-1">
                    <button type="button" onClick={() => onSelectNav('tag', t.id)} className={`min-w-0 flex-1 flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-md text-[13px] transition-colors ${activeNav === 'tag' && activeTagId === t.id ? 'bg-blue-600/10 text-blue-700 dark:bg-blue-500/15 dark:text-blue-300 font-medium' : 'text-zinc-700 dark:text-zinc-300 hover:bg-zinc-200/60 dark:hover:bg-zinc-800/70'}`}>
                      <span className="flex items-center gap-2 truncate"><TagItemIcon className="w-3.5 h-3.5 shrink-0" style={{ color: t.color || '#A855F7' }} /><span className="truncate">#{t.name}</span></span>
                      <span className="text-[11px] tabular-nums text-zinc-400 dark:text-zinc-500">{t.usage_count ?? 0}</span>
                    </button>
                    <button type="button" title="Customise tag appearance" aria-label={`Customise ${t.name} appearance`} onClick={() => setAppearanceItem({ kind: 'tag', id: t.id, name: t.name, icon: t.icon || 'Tag', color: t.color || '#A855F7' })} className="block p-1 rounded hover:bg-zinc-300/70 dark:hover:bg-zinc-700 text-zinc-500"><Palette className="w-3 h-3" /></button>
                  </div>
                );
              })}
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
      {appearanceItem && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/40 p-4" role="presentation" onMouseDown={(e) => { if (e.target === e.currentTarget) setAppearanceItem(null); }}>
          <section role="dialog" aria-modal="true" aria-label="Customise sidebar appearance" className="w-full max-w-sm rounded-xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 shadow-2xl p-4 space-y-4">
            <div className="flex items-center justify-between gap-3"><div className="min-w-0"><h3 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">Customise appearance</h3><p className="text-xs text-zinc-500 dark:text-zinc-400 truncate">{appearanceItem.name}</p></div><button type="button" onClick={() => setAppearanceItem(null)} className="text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200" aria-label="Close">×</button></div>
            <div><p className="text-xs font-medium text-zinc-600 dark:text-zinc-300 mb-2">Icon</p><input type="search" value={iconSearch} onChange={(e) => setIconSearch(e.target.value)} placeholder="Search Lucide icons..." aria-label="Search icons" className="mb-2 w-full rounded-md border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-950 px-2.5 py-2 text-xs text-zinc-900 dark:text-zinc-100 outline-none focus:border-blue-500" /><div className="max-h-56 overflow-y-auto pr-1"><div className="grid grid-cols-6 sm:grid-cols-8 gap-1.5">{filteredIconOptions.map(({ name, Icon }) => <button key={name} type="button" title={name} aria-label={name} onClick={() => setAppearanceItem((item) => item ? { ...item, icon: name } : item)} className={`p-2 rounded-md border ${appearanceItem.icon === name ? 'border-blue-500 bg-blue-50 dark:bg-blue-950/40' : 'border-zinc-200 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800'}`}><Icon className="w-4 h-4 mx-auto" style={{ color: appearanceItem.color }} /></button>)}</div>{filteredIconOptions.length === 0 && <p className="py-4 text-center text-xs text-zinc-500">No matching icons.</p>}</div></div>
            <div><p className="text-xs font-medium text-zinc-600 dark:text-zinc-300 mb-2">Colour</p><div className="flex flex-wrap items-center gap-2 mb-2">{colourOptions.map((colour) => <button key={colour} type="button" title={colour} aria-label={`Colour ${colour}`} onClick={() => setAppearanceItem((item) => item ? { ...item, color: colour } : item)} className={`w-6 h-6 rounded-full border-2 ${appearanceItem.color.toUpperCase() === colour.toUpperCase() ? 'border-zinc-900 dark:border-white scale-110' : 'border-white dark:border-zinc-800'}`} style={{ backgroundColor: colour }} />)}<input type="color" aria-label="Custom colour" value={appearanceItem.color} onChange={(e) => setAppearanceItem((item) => item ? { ...item, color: e.target.value } : item)} className="w-8 h-8 p-0.5 rounded border border-zinc-300 dark:border-zinc-700 bg-transparent cursor-pointer" /></div><div className="flex items-center gap-2 text-xs text-zinc-500 dark:text-zinc-400"><span className="w-3 h-3 rounded-full" style={{ backgroundColor: appearanceItem.color }} />{appearanceItem.color}</div></div>
            <div className="flex justify-between gap-2 pt-1"><button type="button" onClick={() => setAppearanceItem((item) => item ? { ...item, icon: item.kind === 'project' ? 'Layers' : item.kind === 'folder' ? 'Folder' : 'Tag', color: item.kind === 'project' ? '#2563EB' : item.kind === 'folder' ? '#64748B' : '#A855F7' } : item)} className="px-3 py-2 text-xs rounded-md border border-zinc-200 dark:border-zinc-700 text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800">Reset defaults</button><div className="flex gap-2"><button type="button" onClick={() => setAppearanceItem(null)} className="px-3 py-2 text-xs rounded-md text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800">Cancel</button><button type="button" onClick={async () => { const item = appearanceItem; await onUpdateAppearance(item.kind, item.id, { icon: item.icon, color: item.color }); setAppearanceItem(null); }} className="px-3 py-2 text-xs rounded-md bg-blue-600 text-white hover:bg-blue-700">Save</button></div></div>
          </section>
        </div>
      )}
    </aside>
  );
};
