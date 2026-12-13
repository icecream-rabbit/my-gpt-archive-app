import { parse as parseCsvSync } from 'csv-parse/sync';
import type { Project } from '../src/types/archive.ts';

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

const MAX_SIDEBAR_INPUT_BYTES = 5 * 1024 * 1024; // 5 MB safety cap

const UNGROUPED_PROJECT_NAMES = new Set([
  'ungrouped',
  'uncategorized',
  'unclassified',
  'unsorted',
  'no project',
  'none',
  '(none)',
  'other',
  'general chats',
]);

function normalizeTextInput(raw: string): string {
  return String(raw || '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n');
}

function cleanChatTitle(raw: unknown): string {
  if (typeof raw !== 'string' && typeof raw !== 'number') return '';
  let s = String(raw).trim();
  if (!s) return '';
  // Convert markdown link `[Title](https://...)` -> `Title`
  const mdLink = s.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
  if (mdLink) {
    s = mdLink[1].trim();
  }
  // Strip wrapping bold/italic markers if entire title is wrapped
  if (/^\*\*(.+)\*\*$/.test(s)) {
    s = s.slice(2, -2).trim();
  } else if (/^__(.+)__$/.test(s)) {
    s = s.slice(2, -2).trim();
  }
  return s.replace(/\s+/g, ' ').trim();
}

function cleanProjectName(raw: unknown): string {
  if (typeof raw !== 'string' && typeof raw !== 'number') return '';
  let s = String(raw).trim();
  if (!s) return '';
  s = s.replace(/^\*\*|\*\*$/g, '').replace(/^__|__$/g, '').trim();
  s = s.replace(/:\s*$/, '').trim();
  return s.replace(/\s+/g, ' ').trim();
}

function isUngroupedLabel(name: string): boolean {
  return UNGROUPED_PROJECT_NAMES.has(name.trim().toLowerCase());
}

function createAccumulator() {
  const projectOrder: string[] = [];
  const projectsByKey = new Map<
    string,
    { name: string; chats: SidebarChatEntry[]; seenChatKeys: Set<string> }
  >();
  const ungrouped: SidebarChatEntry[] = [];
  const seenUngrouped = new Set<string>();
  const warnings: string[] = [];

  const ensureProject = (rawName: string): string => {
    const clean = cleanProjectName(rawName);
    const key = clean.toLowerCase();
    if (!projectsByKey.has(key)) {
      projectsByKey.set(key, {
        name: clean,
        chats: [],
        seenChatKeys: new Set(),
      });
      projectOrder.push(key);
    }
    return key;
  };

  const addChat = (rawProject: string | null | undefined, rawTitle: string, externalId?: string | null) => {
    const title = cleanChatTitle(rawTitle);
    if (!title) return;
    const chatKey = title.toLowerCase();
    const ext = externalId ? String(externalId).trim() : null;

    if (!rawProject || isUngroupedLabel(rawProject)) {
      if (!seenUngrouped.has(chatKey)) {
        seenUngrouped.add(chatKey);
        ungrouped.push({ title, ...(ext ? { external_id: ext } : {}) });
      }
      return;
    }

    const pKey = ensureProject(rawProject);
    const bucket = projectsByKey.get(pKey)!;
    if (!bucket.seenChatKeys.has(chatKey)) {
      bucket.seenChatKeys.add(chatKey);
      bucket.chats.push({ title, ...(ext ? { external_id: ext } : {}) });
    }
  };

  const build = (format: SidebarListFormat): ParsedSidebarList => {
    const projects: SidebarProjectGroup[] = projectOrder.map((k) => {
      const b = projectsByKey.get(k)!;
      return {
        name: b.name,
        chats: b.chats,
      };
    });
    const totalChats =
      projects.reduce((sum, p) => sum + p.chats.length, 0) + ungrouped.length;
    return {
      detected_format: format,
      projects,
      ungrouped_chats: ungrouped,
      total_projects: projects.length,
      total_chats: totalChats,
      warnings,
    };
  };

  return { ensureProject, addChat, warnings, build };
}

function extractTitleFromNode(node: unknown): { title: string; externalId?: string | null } | null {
  if (typeof node === 'string' || typeof node === 'number') {
    const t = cleanChatTitle(node);
    return t ? { title: t } : null;
  }
  if (!node || typeof node !== 'object' || Array.isArray(node)) return null;
  const obj = node as Record<string, unknown>;
  const rawTitle = obj.title ?? obj.name ?? obj.chat ?? obj.conversation ?? obj.label;
  const title = cleanChatTitle(rawTitle);
  if (!title) return null;
  const rawExt = obj.external_id ?? obj.conversation_id ?? obj.id;
  const externalId =
    typeof rawExt === 'string' || typeof rawExt === 'number' ? String(rawExt).trim() : null;
  return { title, externalId };
}

function parseJsonSidebarList(text: string): ParsedSidebarList {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (err) {
    throw new Error(
      `Invalid JSON syntax: ${err instanceof Error ? err.message : 'could not parse JSON'}`
    );
  }

  const acc = createAccumulator();

  const processProjectObject = (obj: Record<string, unknown>) => {
    const projName = cleanProjectName(
      obj.project ?? obj.project_name ?? obj.name ?? obj.title ?? obj.folder ?? obj.category ?? obj.group
    );
    const listField = obj.chats ?? obj.conversations ?? obj.items ?? obj.children;
    if (Array.isArray(listField)) {
      if (projName && !isUngroupedLabel(projName)) {
        acc.ensureProject(projName);
      }
      for (const item of listField) {
        if (item && typeof item === 'object' && !Array.isArray(item)) {
          const itemObj = item as Record<string, unknown>;
          const nestedChildren = itemObj.chats ?? itemObj.conversations ?? itemObj.items ?? itemObj.children;
          if (Array.isArray(nestedChildren)) {
            // Subfolder or nested group inside project: keep under the parent project so structure stays flat Project -> Chat
            for (const sub of nestedChildren) {
              const extracted = extractTitleFromNode(sub);
              if (extracted) {
                acc.addChat(projName || null, extracted.title, extracted.externalId);
              }
            }
            continue;
          }
        }
        const extracted = extractTitleFromNode(item);
        if (extracted) {
          acc.addChat(projName || null, extracted.title, extracted.externalId);
        }
      }
      return;
    }

    // Flat row: { project: "Work", title: "Chat A" }
    const flatTitle = cleanChatTitle(
      obj.chat ?? obj.chat_title ?? obj.conversation ?? obj.conversation_title ?? obj.title
    );
    const flatProj = cleanProjectName(
      obj.project ?? obj.project_name ?? obj.folder ?? obj.category ?? obj.group ?? ''
    );
    if (flatTitle) {
      const ext = obj.external_id ?? obj.conversation_id ?? obj.id;
      acc.addChat(
        flatProj || null,
        flatTitle,
        typeof ext === 'string' || typeof ext === 'number' ? String(ext) : null
      );
    } else if (projName && !isUngroupedLabel(projName)) {
      acc.ensureProject(projName);
    }
  };

  if (Array.isArray(data)) {
    for (const entry of data) {
      if (typeof entry === 'string') {
        acc.addChat(null, entry);
      } else if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
        processProjectObject(entry as Record<string, unknown>);
      }
    }
  } else if (data && typeof data === 'object') {
    const obj = data as Record<string, unknown>;
    const projectsField = obj.projects ?? obj.groups ?? obj.folders ?? obj.categories;
    const ungroupedField =
      obj.ungrouped ?? obj.uncategorized ?? obj.unclassified ?? obj.chats ?? obj.conversations;

    if (Array.isArray(projectsField)) {
      for (const p of projectsField) {
        if (p && typeof p === 'object' && !Array.isArray(p)) {
          processProjectObject(p as Record<string, unknown>);
        } else if (typeof p === 'string') {
          acc.ensureProject(p);
        }
      }
      if (Array.isArray(ungroupedField)) {
        for (const u of ungroupedField) {
          const extracted = extractTitleFromNode(u);
          if (extracted) acc.addChat(null, extracted.title, extracted.externalId);
        }
      }
    } else if (projectsField && typeof projectsField === 'object' && !Array.isArray(projectsField)) {
      // { projects: { "Work": ["Chat 1"], ... } }
      for (const [k, v] of Object.entries(projectsField as Record<string, unknown>)) {
        if (Array.isArray(v)) {
          if (!isUngroupedLabel(k)) acc.ensureProject(k);
          for (const item of v) {
            const extracted = extractTitleFromNode(item);
            if (extracted) acc.addChat(k, extracted.title, extracted.externalId);
          }
        }
      }
      if (Array.isArray(ungroupedField)) {
        for (const u of ungroupedField) {
          const extracted = extractTitleFromNode(u);
          if (extracted) acc.addChat(null, extracted.title, extracted.externalId);
        }
      }
    } else {
      // Key-value map schema: { "Florence": ["Florence 1", "Florence 2"], "Code": [...] }
      const metadataKeys = new Set([
        'exported_at',
        'version',
        'app',
        'source',
        'generated_at',
        'profile',
        'profile_name',
        'total',
        'count',
      ]);
      for (const [k, v] of Object.entries(obj)) {
        if (metadataKeys.has(k.toLowerCase())) continue;
        if (Array.isArray(v)) {
          if (!isUngroupedLabel(k)) acc.ensureProject(k);
          for (const item of v) {
            const extracted = extractTitleFromNode(item);
            if (extracted) acc.addChat(k, extracted.title, extracted.externalId);
          }
        } else if (v && typeof v === 'object') {
          processProjectObject({ name: k, ...(v as Record<string, unknown>) });
        }
      }
    }
  } else {
    throw new Error('JSON sidebar list must be an object or array.');
  }

  return acc.build('json');
}

function parseMarkdownSidebarList(text: string): ParsedSidebarList {
  const acc = createAccumulator();
  const lines = text.split('\n');

  // Check if there is a single top-level H1 document title followed by H2/H3 project headings
  const h1Count = lines.filter((l) => /^#\s+/.test(l.trim())).length;
  const h2OrH3Count = lines.filter((l) => /^#{2,4}\s+/.test(l.trim())).length;
  let hasH1DocWrapper = false;
  if (h1Count === 1 && h2OrH3Count >= 1) {
    // Verify no bullet items appear between the single H1 and the first H2/H3
    const firstH1Idx = lines.findIndex((l) => /^#\s+/.test(l.trim()));
    const firstSubIdx = lines.findIndex((l) => /^#{2,4}\s+/.test(l.trim()));
    if (firstH1Idx !== -1 && firstSubIdx > firstH1Idx) {
      const between = lines
        .slice(firstH1Idx + 1, firstSubIdx)
        .some((l) => /^\s*(?:[-*+]|\d+[.)])\s+/.test(l));
      hasH1DocWrapper = !between;
    }
  }

  const hasAnyHeading = h1Count > 0 || h2OrH3Count > 0;
  let currentProject: string | null = null;
  let topIndentBulletProject: string | null = null;
  let currentLevel2Project: string | null = null;

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();
    if (!trimmed || /^---+$/.test(trimmed) || /^===+$/.test(trimmed)) continue;

    // Heading line
    const headingMatch = trimmed.match(/^(#{1,6})\s+(.+)$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const headingText = cleanProjectName(headingMatch[2]);
      if (level === 1 && hasH1DocWrapper) {
        // Skip document banner heading like `# ChatGPT Sidebar`
        continue;
      }
      if (hasH1DocWrapper && level === 2) {
        currentLevel2Project = headingText;
        currentProject = headingText;
        if (headingText && !isUngroupedLabel(headingText)) acc.ensureProject(headingText);
        continue;
      }
      if (hasH1DocWrapper && level >= 3 && currentLevel2Project) {
        // Subheading under H2 (e.g. folder) still rolls up to the H2 project
        currentProject = currentLevel2Project;
        continue;
      }
      currentProject = headingText;
      if (headingText && !isUngroupedLabel(headingText)) acc.ensureProject(headingText);
      continue;
    }

    // Bullet / numbered list item
    const bulletMatch = rawLine.match(/^(\s*)(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.+)$/);
    if (bulletMatch) {
      const indentWidth = bulletMatch[1].replace(/\t/g, '  ').length;
      const itemText = bulletMatch[2].trim();

      if (hasAnyHeading) {
        const cleaned = cleanChatTitle(itemText);
        if (cleaned) acc.addChat(currentProject, cleaned);
        continue;
      }

      // Headingless Markdown: top-level bullet with indented children acts as Project -> Chat
      if (indentWidth === 0) {
        const nextNonEmpty = lines.slice(i + 1).find((l) => l.trim().length > 0);
        const nextIndentedBullet =
          nextNonEmpty && /^\s+(?:[-*+]|\d+[.)])\s+/.test(nextNonEmpty);
        if (nextIndentedBullet || /:\s*$/.test(itemText)) {
          const proj = cleanProjectName(itemText);
          topIndentBulletProject = proj;
          if (proj && !isUngroupedLabel(proj)) acc.ensureProject(proj);
        } else {
          const cleaned = cleanChatTitle(itemText);
          if (cleaned) acc.addChat(topIndentBulletProject, cleaned);
        }
      } else {
        const cleaned = cleanChatTitle(itemText);
        if (cleaned) acc.addChat(topIndentBulletProject, cleaned);
      }
      continue;
    }

    // Bold standalone label ending with colon: `**Work**:` or `Work:`
    if (/^(?:\*\*[^*]+\*\*|[^:]{1,80}):\s*$/.test(trimmed)) {
      const proj = cleanProjectName(trimmed);
      currentProject = proj;
      topIndentBulletProject = proj;
      if (proj && !isUngroupedLabel(proj)) acc.ensureProject(proj);
      continue;
    }

    // Fallback plain text line under a heading
    if (currentProject) {
      const cleaned = cleanChatTitle(trimmed);
      if (cleaned) acc.addChat(currentProject, cleaned);
    }
  }

  return acc.build('markdown');
}

function parseCsvSidebarList(text: string): ParsedSidebarList {
  const acc = createAccumulator();
  let rows: string[][];
  try {
    rows = parseCsvSync(text, {
      skip_empty_lines: true,
      relax_column_count: true,
      trim: true,
    }) as string[][];
  } catch (err) {
    throw new Error(
      `Invalid CSV syntax: ${err instanceof Error ? err.message : 'could not parse CSV'}`
    );
  }

  if (rows.length === 0) {
    return acc.build('csv');
  }

  const headerNorm = rows[0].map((c) => String(c || '').trim().toLowerCase().replace(/\s+/g, '_'));
  const projectHeaders = new Set([
    'project',
    'project_name',
    'folder',
    'category',
    'group',
    'sidebar_project',
    'section',
  ]);
  const titleHeaders = new Set([
    'chat',
    'chat_title',
    'title',
    'conversation',
    'conversation_title',
    'name',
    'item',
  ]);
  const idHeaders = new Set(['id', 'external_id', 'conversation_id']);

  let projectCol = headerNorm.findIndex((h) => projectHeaders.has(h));
  let titleCol = headerNorm.findIndex((h) => titleHeaders.has(h));
  const idCol = headerNorm.findIndex((h) => idHeaders.has(h));
  const hasHeader = projectCol !== -1 || titleCol !== -1;

  if (!hasHeader) {
    if (rows[0].length >= 2) {
      projectCol = 0;
      titleCol = 1;
    } else {
      projectCol = -1;
      titleCol = 0;
    }
  }

  const dataRows = hasHeader ? rows.slice(1) : rows;
  for (const row of dataRows) {
    const rawProj = projectCol >= 0 && projectCol < row.length ? row[projectCol] : '';
    const rawTitle = titleCol >= 0 && titleCol < row.length ? row[titleCol] : '';
    const rawId = idCol >= 0 && idCol < row.length ? row[idCol] : '';
    const proj = cleanProjectName(rawProj);
    const title = cleanChatTitle(rawTitle);
    if (title) {
      acc.addChat(proj || null, title, rawId || null);
    } else if (proj && !isUngroupedLabel(proj)) {
      acc.ensureProject(proj);
    }
  }

  return acc.build('csv');
}

function parsePlainTextSidebarList(text: string): ParsedSidebarList {
  const acc = createAccumulator();
  const lines = text.split('\n');

  // Check if arrow/delimiter lines dominate (`Project -> Chat` or `Project > Chat`)
  const nonEmptyLines = lines.map((l) => l.trimEnd()).filter((l) => l.trim().length > 0);
  const hasIndentation = nonEmptyLines.some((l) => /^(?:  +|\t)\S/.test(l));
  const hasColonHeaders = nonEmptyLines.some((l) => /^[^:\n]{1,80}:\s*$/.test(l.trim()));
  const hasBracketHeaders = nonEmptyLines.some((l) => /^\[[^\]]{1,80}\]$/.test(l.trim()));
  const hasBullets = nonEmptyLines.some((l) => /^\s*(?:[-*+]|\d+[.)])\s+/.test(l));

  let currentProject: string | null = null;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const trimmed = raw.trim();
    if (!trimmed) {
      // Blank line resets implicit block project only if neither colon headers nor indentation are used
      if (!hasColonHeaders && !hasBracketHeaders && !hasIndentation) {
        currentProject = null;
      }
      continue;
    }

    // [Project Name] or === Project Name ===
    const bracketMatch = trimmed.match(/^\[([^\]]{1,100})\]$/);
    if (bracketMatch) {
      const proj = cleanProjectName(bracketMatch[1]);
      currentProject = proj;
      if (proj && !isUngroupedLabel(proj)) acc.ensureProject(proj);
      continue;
    }

    const bannerMatch = trimmed.match(/^(?:===|---)\s*(.+?)\s*(?:===|---)$/);
    if (bannerMatch) {
      const proj = cleanProjectName(bannerMatch[1]);
      currentProject = proj;
      if (proj && !isUngroupedLabel(proj)) acc.ensureProject(proj);
      continue;
    }

    // `Project Name:` (no value after colon)
    const colonHeaderMatch = trimmed.match(/^([^:\n]{1,100}):\s*$/);
    if (colonHeaderMatch && !/^\s*(?:[-*+]|\d+[.)])\s+/.test(raw)) {
      const proj = cleanProjectName(colonHeaderMatch[1]);
      currentProject = proj;
      if (proj && !isUngroupedLabel(proj)) acc.ensureProject(proj);
      continue;
    }

    // Inline mapping `Project -> Chat` or `Project > Chat`
    const arrowMatch = trimmed.match(/^([^>\n-]{1,80}?)\s*(?:->|=>|>)\s*(.+)$/);
    if (arrowMatch) {
      const proj = cleanProjectName(arrowMatch[1]);
      const title = cleanChatTitle(arrowMatch[2]);
      if (proj && title) {
        acc.addChat(proj, title);
        continue;
      }
    }

    // Bullet item
    const bulletMatch = raw.match(/^(\s*)(?:[-*+]|\d+[.)])\s+(.+)$/);
    if (bulletMatch) {
      const indentWidth = bulletMatch[1].replace(/\t/g, '  ').length;
      const item = bulletMatch[2].trim();
      if (indentWidth === 0 && !hasColonHeaders && !hasBracketHeaders) {
        const nextLine = lines.slice(i + 1).find((l) => l.trim().length > 0);
        const nextIsIndented = nextLine && /^(?:  +|\t)/.test(nextLine);
        if (nextIsIndented) {
          const proj = cleanProjectName(item);
          currentProject = proj;
          if (proj && !isUngroupedLabel(proj)) acc.ensureProject(proj);
          continue;
        }
      }
      const title = cleanChatTitle(item);
      if (title) acc.addChat(currentProject, title);
      continue;
    }

    // Indented line belongs to currentProject
    const isIndented = /^(?:  +|\t)/.test(raw);
    if (isIndented) {
      const title = cleanChatTitle(trimmed);
      if (title) acc.addChat(currentProject, title);
      continue;
    }

    // Non-indented line without colon:
    // If followed by indented lines or bullets, treat as Project header!
    const nextNonEmpty = lines.slice(i + 1).find((l) => l.trim().length > 0);
    const nextIndentedOrBullet =
      nextNonEmpty &&
      (/^(?:  +|\t)/.test(nextNonEmpty) ||
        (!hasColonHeaders && !hasBracketHeaders && /^\s*(?:[-*+]|\d+[.)])\s+/.test(nextNonEmpty)));
    if (nextIndentedOrBullet) {
      const proj = cleanProjectName(trimmed);
      currentProject = proj;
      if (proj && !isUngroupedLabel(proj)) acc.ensureProject(proj);
      continue;
    }

    if (currentProject) {
      const title = cleanChatTitle(trimmed);
      if (title) acc.addChat(currentProject, title);
    } else if (!hasIndentation && !hasColonHeaders && !hasBracketHeaders && !hasBullets) {
      // Pure flat list without hierarchy
      const title = cleanChatTitle(trimmed);
      if (title) acc.addChat(null, title);
    } else {
      // Block separator or standalone project/chat
      const title = cleanChatTitle(trimmed);
      if (title) acc.addChat(currentProject, title);
    }
  }

  return acc.build('text');
}

function detectSidebarFormat(text: string, filenameOrFormat?: string): SidebarListFormat {
  const hint = String(filenameOrFormat || '').trim().toLowerCase();
  if (hint === 'json' || hint.endsWith('.json')) return 'json';
  if (hint === 'markdown' || hint === 'md' || hint.endsWith('.md') || hint.endsWith('.markdown')) {
    return 'markdown';
  }
  if (hint === 'csv' || hint.endsWith('.csv')) return 'csv';
  if (hint === 'text' || hint === 'txt' || hint.endsWith('.txt')) return 'text';

  const trimmed = text.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      JSON.parse(trimmed);
      return 'json';
    } catch {
      // fall through
    }
  }

  const nonEmpty = trimmed.split('\n').filter((l) => l.trim().length > 0);
  if (
    nonEmpty.some((l) => /^#{1,6}\s+/.test(l.trim())) ||
    nonEmpty.some((l) => /^\s*[-*+]\s+\[[^\]]+\]\([^)]+\)/.test(l))
  ) {
    return 'markdown';
  }

  // Heuristic for CSV: at least 2 lines, first lines contain commas and no obvious markdown/colon-block structure
  if (
    nonEmpty.length >= 2 &&
    nonEmpty.slice(0, 5).every((l) => l.includes(',')) &&
    !nonEmpty.some((l) => /^[^,]+:\s*$/.test(l.trim()))
  ) {
    return 'csv';
  }

  if (nonEmpty.some((l) => /^\s*(?:[-*+]|\d+[.)])\s+/.test(l))) {
    // Check if pure markdown or plain text; both parsers handle bullets, markdown also handles headings/bold
    if (nonEmpty.some((l) => /\*\*[^*]+\*\*/.test(l))) {
      return 'markdown';
    }
  }

  return 'text';
}

export function parseSidebarListContent(
  rawText: string,
  filenameOrFormat?: string
): ParsedSidebarList {
  if (Buffer.byteLength(rawText || '', 'utf8') > MAX_SIDEBAR_INPUT_BYTES) {
    throw new Error('Sidebar list input exceeds the 5 MB limit.');
  }

  const normalized = normalizeTextInput(rawText);
  if (!normalized.trim()) {
    throw new Error('Sidebar list is empty. Upload a file or paste a Project → Chat list.');
  }

  const format = detectSidebarFormat(normalized, filenameOrFormat);
  let parsed: ParsedSidebarList;

  if (format === 'json') {
    parsed = parseJsonSidebarList(normalized);
  } else if (format === 'markdown') {
    parsed = parseMarkdownSidebarList(normalized);
  } else if (format === 'csv') {
    parsed = parseCsvSidebarList(normalized);
  } else {
    parsed = parsePlainTextSidebarList(normalized);
  }

  if (parsed.projects.length === 0 && parsed.ungrouped_chats.length === 0) {
    throw new Error(
      `Could not detect any Projects or Chats from the ${format.toUpperCase()} input. Check the formatting and try again.`
    );
  }

  if (parsed.projects.length === 0 && parsed.ungrouped_chats.length > 0) {
    parsed.warnings.push(
      'No Project groups were detected — only ungrouped chat titles were found. AI sorting requires at least one Project group.'
    );
  }

  return parsed;
}

export function annotateSidebarProjectsWithArchive(
  parsed: ParsedSidebarList,
  existingProjects: Array<Pick<Project, 'id' | 'name'>>
): ParsedSidebarList {
  const byLowerName = new Map<string, Pick<Project, 'id' | 'name'>>();
  for (const p of existingProjects) {
    byLowerName.set(p.name.trim().toLowerCase(), p);
  }

  return {
    ...parsed,
    projects: parsed.projects.map((grp) => {
      const existing = byLowerName.get(grp.name.trim().toLowerCase());
      return {
        ...grp,
        exists_in_archive: Boolean(existing),
        existing_project_id: existing ? existing.id : null,
      };
    }),
  };
}
