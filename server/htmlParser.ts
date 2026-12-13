import * as cheerio from 'cheerio';
import type { AnyNode, Element } from 'domhandler';
import { defaultAuthorNameForRole, resolveMessageRole } from './roleUtils.ts';
import type { ConversationSource, MessageAttachment, MessageRole } from '../src/types/archive.ts';

export interface HtmlParsedMessage {
  external_message_id: string | null;
  role: MessageRole;
  author_name: string;
  content: string;
  attachments: MessageAttachment[];
  metadata?: Record<string, unknown>;
  created_at: number | null;
}

export interface HtmlParsedConversation {
  title: string;
  source: ConversationSource;
  external_id: string | null;
  created_at: number | null;
  messages: HtmlParsedMessage[];
  warnings: string[];
  embedded_chatgpt_json?: Array<Record<string, unknown>>;
}

function parseTimestampText(raw: string | undefined | null): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const num = Number(trimmed);
  if (Number.isFinite(num) && trimmed.length >= 9) {
    return num < 1e12 ? Math.round(num * 1000) : Math.round(num);
  }
  const parsed = Date.parse(trimmed);
  if (!Number.isNaN(parsed)) return parsed;
  return null;
}

function cleanTitle(raw: string): string {
  return raw
    .replace(/\s*[|\-–—]\s*(ChatGPT|OpenAI|Claude|Anthropic|Gemini|Google Gemini|Poe)\s*$/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function collapseBlankLines(text: string): string {
  return text.replace(/\n{3,}/g, '\n\n').trim();
}

export function domNodeToMarkdown(
  $: cheerio.CheerioAPI,
  node: AnyNode,
  attachmentsOut: MessageAttachment[],
  listDepth = 0
): string {
  if (node.type === 'text') {
    return (node as unknown as { data?: string }).data?.replace(/[ \t\r\n]+/g, ' ') || '';
  }

  if (node.type !== 'tag') return '';
  const el = node as Element;
  const tag = el.tagName?.toLowerCase() || '';

  // Skip noise / UI chrome
  if (
    tag === 'script' ||
    tag === 'style' ||
    tag === 'noscript' ||
    tag === 'template' ||
    tag === 'button' ||
    tag === 'svg' ||
    tag === 'input' ||
    tag === 'textarea' ||
    tag === 'select'
  ) {
    return '';
  }

  const $el = $(el);

  if (tag === 'br') return '\n';
  if (tag === 'hr') return '\n\n---\n\n';

  if (tag === 'img') {
    const src = $el.attr('src') || '';
    const alt = ($el.attr('alt') || 'image').trim();
    if (src) {
      let nameGuess = 'image';
      if (src.startsWith('data:')) {
        const mimeMatch = src.match(/^data:image\/([a-zA-Z0-9.+-]+)[;,]/i);
        const sub = (mimeMatch?.[1] || 'png').toLowerCase().replace(/\+xml$/, '').replace('jpeg', 'jpg');
        nameGuess = `${alt.replace(/[^a-zA-Z0-9_-]/g, '_') || 'embedded'}.${sub}`;
      } else {
        nameGuess = src.split('?')[0].split('#')[0].split('/').pop() || alt || 'image';
      }
      attachmentsOut.push({
        id: `${attachmentsOut.length}-${nameGuess}`,
        name: nameGuess,
        asset_pointer: src,
        original_path: src.startsWith('data:') ? undefined : src.split('?')[0].split('#')[0],
      });
      return `\n\n![${alt}](${src})\n\n`;
    }
    return '';
  }

  if (tag === 'pre') {
    // Strip common "Copy code" header buttons before reading code text
    const clone = $el.clone();
    clone.find('button, .copy-btn, .code-header, [aria-label*="Copy"]').remove();
    const codeEl = clone.find('code').first();
    const target = codeEl.length ? codeEl : clone;
    const classAttr = target.attr('class') || clone.attr('class') || '';
    const langMatch = classAttr.match(/(?:language-|lang-)([a-zA-Z0-9_+-]+)/);
    const lang = langMatch ? langMatch[1] : '';
    const codeText = target.text().replace(/^\n+|\n+$/g, '');
    return `\n\n\`\`\`${lang}\n${codeText}\n\`\`\`\n\n`;
  }

  if (tag === 'code') {
    const text = $el.text().trim();
    if (!text) return '';
    return `\`${text.replace(/`/g, '\\`')}\``;
  }

  if (tag === 'a') {
    const href = ($el.attr('href') || '').trim();
    const label = collapseBlankLines(
      el.children.map((c) => domNodeToMarkdown($, c, attachmentsOut, listDepth)).join('')
    );
    if (!href || href.startsWith('#') || href.startsWith('javascript:')) {
      return label;
    }
    return `[${label || href}](${href})`;
  }

  if (tag === 'strong' || tag === 'b') {
    const inner = el.children.map((c) => domNodeToMarkdown($, c, attachmentsOut, listDepth)).join('').trim();
    return inner ? `**${inner}**` : '';
  }

  if (tag === 'em' || tag === 'i') {
    const inner = el.children.map((c) => domNodeToMarkdown($, c, attachmentsOut, listDepth)).join('').trim();
    return inner ? `*${inner}*` : '';
  }

  if (tag === 'del' || tag === 's') {
    const inner = el.children.map((c) => domNodeToMarkdown($, c, attachmentsOut, listDepth)).join('').trim();
    return inner ? `~~${inner}~~` : '';
  }

  if (/^h[1-6]$/.test(tag)) {
    const level = Number(tag[1]);
    const inner = el.children.map((c) => domNodeToMarkdown($, c, attachmentsOut, listDepth)).join('').trim();
    return inner ? `\n\n${'#'.repeat(level)} ${inner}\n\n` : '';
  }

  if (tag === 'blockquote') {
    const inner = collapseBlankLines(
      el.children.map((c) => domNodeToMarkdown($, c, attachmentsOut, listDepth)).join('')
    );
    if (!inner) return '';
    const quoted = inner
      .split('\n')
      .map((line) => `> ${line}`)
      .join('\n');
    return `\n\n${quoted}\n\n`;
  }

  if (tag === 'ul' || tag === 'ol') {
    const isOrdered = tag === 'ol';
    const items: string[] = [];
    let idx = 1;
    $el.children('li').each((_, li) => {
      const indent = '  '.repeat(listDepth);
      const prefix = isOrdered ? `${idx++}. ` : '- ';
      const content = collapseBlankLines(
        (li as Element).children.map((c) => domNodeToMarkdown($, c, attachmentsOut, listDepth + 1)).join('')
      );
      if (content) {
        const lines = content.split('\n');
        const first = `${indent}${prefix}${lines[0]}`;
        const rest = lines.slice(1).map((l) => `${indent}  ${l}`);
        items.push([first, ...rest].join('\n'));
      }
    });
    return items.length > 0 ? `\n\n${items.join('\n')}\n\n` : '';
  }

  if (tag === 'table') {
    const rows: string[][] = [];
    $el.find('tr').each((_, tr) => {
      const cells: string[] = [];
      $(tr)
        .children('th, td')
        .each((__, cell) => {
          const cellText = collapseBlankLines(
            (cell as Element).children.map((c) => domNodeToMarkdown($, c, attachmentsOut, listDepth)).join('')
          )
            .replace(/\n+/g, ' ')
            .replace(/\|/g, '\\|');
          cells.push(cellText);
        });
      if (cells.length > 0) rows.push(cells);
    });
    if (rows.length === 0) return '';
    const colCount = Math.max(...rows.map((r) => r.length));
    const padRow = (r: string[]) =>
      `| ${Array.from({ length: colCount }, (_, i) => r[i] || '').join(' | ')} |`;
    const mdRows = [
      padRow(rows[0]),
      `| ${Array.from({ length: colCount }, () => '---').join(' | ')} |`,
      ...rows.slice(1).map(padRow),
    ];
    return `\n\n${mdRows.join('\n')}\n\n`;
  }

  const inner = el.children.map((c) => domNodeToMarkdown($, c, attachmentsOut, listDepth)).join('');
  if (tag === 'p' || tag === 'div' || tag === 'section' || tag === 'article' || tag === 'li') {
    return `\n\n${inner}\n\n`;
  }
  return inner;
}

function elementToMarkdown($: cheerio.CheerioAPI, $el: cheerio.Cheerio<AnyNode>): {
  markdown: string;
  attachments: MessageAttachment[];
} {
  const attachments: MessageAttachment[] = [];
  const raw = ($el.toArray() as AnyNode[])
    .map((n) => domNodeToMarkdown($, n, attachments, 0))
    .join('');
  return {
    markdown: collapseBlankLines(raw),
    attachments,
  };
}

function stripPageNoise($: cheerio.CheerioAPI): void {
  const noiseSelectors = [
    'script',
    'style',
    'noscript',
    'template',
    'nav',
    'footer',
    'aside',
    '[role="navigation"]',
    '[role="banner"]',
    '[role="complementary"]',
    '[role="contentinfo"]',
    'form',
    'textarea',
    'button',
    '.sidebar',
    '.nav',
    '.navbar',
    '.menu',
    '.ad',
    '.ads',
    '.advertisement',
    '.cookie-banner',
    '.cookie-consent',
  ];
  $(noiseSelectors.join(', ')).remove();

  // Remove <header> unless it holds conversation turns
  $('header').each((_, el) => {
    const $h = $(el);
    if (
      $h.find(
        '[data-message-author-role], [data-role], [data-sender], [data-author], [data-testid*="conversation-turn"]'
      ).length === 0
    ) {
      $h.remove();
    }
  });
}

function extractEmbeddedChatGptJson(html: string): Array<Record<string, unknown>> | null {
  // Official ChatGPT export chat.html often embeds `var jsonData = [...]`
  const match = html.match(/(?:var|let|const)\s+jsonData\s*=\s*(\[[\s\S]*?\]);\s*(?:<\/script>|var|let|const|function)/);
  if (!match) return null;
  try {
    const parsed = JSON.parse(match[1]);
    if (Array.isArray(parsed) && parsed.length > 0 && parsed[0]?.mapping) {
      return parsed as Array<Record<string, unknown>>;
    }
  } catch {
    return null;
  }
  return null;
}

interface ParsedSpeakerHeader {
  role: MessageRole;
  originalRole: string;
  authorName: string;
  inlineContent: string;
  timestamp: number | null;
  confidence: 'explicit' | 'formatted' | 'bare';
  isPronounOnly: boolean;
}

const KNOWN_SPEAKER_PREFIX_RE =
  /^(You said|You|User|Human|Prompt|Me|ChatGPT said|ChatGPT|GPT-4o|GPT-4|GPT-3\.5|GPT|Assistant|AI|Claude|Gemini|Bard|Model|Bot|System|Developer|Tool|Function)$/i;

const PRONOUN_ONLY_SPEAKER_RE = /^(You|Me)$/i;

function parseSpeakerHeader(
  rawText: string,
  options?: { allowBareStandalone?: boolean }
): ParsedSpeakerHeader | null {
  const trimmed = rawText.replace(/\u00a0/g, ' ').trim();
  if (!trimmed || trimmed.length > 140) return null;

  // 1. Optional Markdown heading prefix (# .. ######)
  const headingMatch = trimmed.match(/^(#{1,6})\s+(.+)$/);
  const hasHeading = Boolean(headingMatch);
  const afterHeading = headingMatch ? headingMatch[2].trim() : trimmed;

  // 2. Colon-separated speaker turn (e.g. "You: Hello~", "**ChatGPT:** Hi", "**You**: Hello~", "User:")
  const colonMatch = afterHeading.match(
    /^(?:\*\*|__|\*)?([A-Za-z][A-Za-z0-9 ._-]{0,36}?)(?:\*\*|__|\*)?\s*:\s*(?:\*\*|__|\*)?\s*(.*)$/
  );
  if (colonMatch) {
    const candidate = colonMatch[1].replace(/\*\*|__|\*/g, '').trim();
    if (KNOWN_SPEAKER_PREFIX_RE.test(candidate)) {
      const resolved = resolveMessageRole(candidate);
      if (resolved.recognized) {
        const inlineContent = colonMatch[2].trim();
        // Check if "inlineContent" is actually just a timestamp like "2026-01-01 10:00"
        const maybeTs = inlineContent.length <= 40 ? parseTimestampText(inlineContent) : null;
        return {
          role: resolved.role,
          originalRole: resolved.originalRole || candidate,
          authorName: candidate.replace(/\s+said$/i, '').trim(),
          inlineContent: maybeTs ? '' : inlineContent,
          timestamp: maybeTs,
          confidence: 'explicit',
          isPronounOnly: PRONOUN_ONLY_SPEAKER_RE.test(candidate),
        };
      }
    }
  }

  // 3. Standalone speaker label (no trailing prose; optional bold wrapper and/or timestamp)
  const boldMatch = afterHeading.match(/^(?:\*\*|__)(.+?)(?:\*\*|__)$/);
  const italicMatch = !boldMatch ? afterHeading.match(/^\*([^*]+)\*$/) : null;
  const hasFormatting = hasHeading || Boolean(boldMatch) || Boolean(italicMatch);
  const unwrapped = (boldMatch?.[1] ?? italicMatch?.[1] ?? afterHeading)
    .replace(/\*\*|__/g, '')
    .trim();

  // Strip optional trailing timestamp / date separated by ·, |, —, -, or (...)
  let speakerPart = unwrapped;
  let timestamp: number | null = null;
  const tsTailMatch = unwrapped.match(
    /^(.+?)\s*(?:[·|—\-]\s*|\()\s*(\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:?\d{2})?)?|\d{1,2}:\d{2}(?::\d{2})?\s*(?:AM|PM)?|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{1,2},?\s+\d{2,4}(?:\s+\d{1,2}:\d{2}(?:\s*(?:AM|PM))?)?)\s*\)?$/i
  );
  if (tsTailMatch) {
    speakerPart = tsTailMatch[1].trim();
    timestamp = parseTimestampText(tsTailMatch[2]);
  } else {
    speakerPart = speakerPart.replace(/[:\-]+$/, '').trim();
  }

  // Allow optional model qualifier after brand name (e.g. "ChatGPT 4o", "Claude 3.5 Sonnet")
  const brandModelMatch = speakerPart.match(
    /^(ChatGPT|Claude|Gemini|GPT)\s+([a-zA-Z0-9._-]{1,16}(?:\s+[a-zA-Z0-9._-]{1,16})?)$/i
  );
  const speakerCore = brandModelMatch ? brandModelMatch[1] : speakerPart;

  if (!KNOWN_SPEAKER_PREFIX_RE.test(speakerCore)) {
    return null;
  }

  if (!hasFormatting && !options?.allowBareStandalone) {
    return null;
  }

  const resolved = resolveMessageRole(speakerCore);
  if (!resolved.recognized) return null;

  return {
    role: resolved.role,
    originalRole: speakerPart,
    authorName: speakerPart.replace(/\s+said$/i, '').trim(),
    inlineContent: '',
    timestamp,
    confidence: hasFormatting ? 'formatted' : 'bare',
    isPronounOnly: PRONOUN_ONLY_SPEAKER_RE.test(speakerCore),
  };
}

function findStandaloneSpeakerElement(
  $: cheerio.CheerioAPI,
  $node: cheerio.Cheerio<AnyNode>
): { element: cheerio.Cheerio<AnyNode>; parsed: ParsedSpeakerHeader } | null {
  const candidates = $node.find(
    'h1, h2, h3, h4, h5, h6, dt, header, .header, .meta, .speaker, .author, .sender, .role, .author-name, .user-name, .sr-only, strong, b, span, p, div'
  );
  for (let i = 0; i < candidates.length; i++) {
    const $cand = $(candidates[i]);
    if ($cand.closest('pre, code, blockquote').length > 0) continue;
    // Only inspect header-like elements near the start of the turn (avoid matching a lone "You" paragraph deep inside a long reply)
    if ($cand.prevAll().filter((_, prev) => $(prev).text().trim().length > 0).length > 1) continue;
    if ($cand.find('pre, table, ul, ol').length > 0) continue;

    // Clone without embedded <time> to also support `<div><span>You</span><time>...</time></div>`
    const text = $cand.text().replace(/\s+/g, ' ').trim();
    if (!text || text.length > 80) continue;

    const parsed = parseSpeakerHeader(text, { allowBareStandalone: true });
    if (parsed && !parsed.inlineContent) {
      return { element: $cand, parsed };
    }

    // Also handle `<div class="header"><span>You</span><time>...</time></div>`
    if ($cand.find('time, .time, .timestamp').length > 0) {
      const noTimeClone = $cand.clone();
      noTimeClone.find('time, .time, .timestamp').remove();
      const withoutTime = noTimeClone.text().replace(/\s+/g, ' ').trim();
      const parsedNoTime = parseSpeakerHeader(withoutTime, { allowBareStandalone: true });
      if (parsedNoTime && !parsedNoTime.inlineContent) {
        const timeText =
          $cand.find('time').first().attr('datetime') ||
          $cand.find('time, .time, .timestamp').first().text();
        return {
          element: $cand,
          parsed: {
            ...parsedNoTime,
            timestamp: parsedNoTime.timestamp ?? parseTimestampText(timeText),
          },
        };
      }
    }
  }
  return null;
}

function detectRoleFromContainer(
  $: cheerio.CheerioAPI,
  $node: cheerio.Cheerio<AnyNode>
): {
  role: MessageRole;
  originalRole: string | null;
  authorLabel: string;
  sourceHint: ConversationSource | null;
  matchedLabelEl?: cheerio.Cheerio<AnyNode>;
  extractedTimestamp?: number | null;
} {
  const candidateHints: string[] = [];

  // 1. Direct attributes on node or nested [data-message-author-role]
  const nestedAuthorRole = $node.find('[data-message-author-role]').first().attr('data-message-author-role');
  const directAttrs = [
    $node.attr('data-message-author-role'),
    nestedAuthorRole,
    $node.attr('data-turn'),
    $node.attr('data-message-role'),
    $node.attr('data-role'),
    $node.attr('data-sender'),
    $node.attr('data-author'),
    $node.attr('data-from'),
    $node.attr('data-speaker'),
    $node.attr('data-type'),
    $node.attr('aria-label'),
  ];
  for (const attr of directAttrs) {
    if (typeof attr === 'string' && attr.trim()) {
      candidateHints.push(attr.trim());
    }
  }

  // 2. Boolean attributes like data-is-user="true" / data-is-author="true"
  const isUserAttr = $node.attr('data-is-user') ?? $node.attr('data-from-user');
  let isUserBool: boolean | undefined;
  if (isUserAttr === 'true' || isUserAttr === '1') isUserBool = true;
  else if (isUserAttr === 'false' || isUserAttr === '0') isUserBool = false;

  // 3. data-testid (only when it contains role words, avoiding generic conversation-turn-2)
  const testId = $node.attr('data-testid') || '';
  if (testId && /(user|human|assistant|model|chatgpt|claude|gemini|system|developer|tool)/i.test(testId)) {
    candidateHints.push(testId);
  }

  // 4. Explicit child speaker/author/sr-only label (e.g. ChatGPT <h5 class="sr-only">You said:</h5>)
  const $explicitLabel = $node
    .find('.author, .sender, .role, .speaker, .author-name, .user-name, .sr-only, h5, h6')
    .first();
  const authorLabel = $explicitLabel.text().trim();
  if (authorLabel && authorLabel.length <= 60) {
    candidateHints.push(authorLabel);
  }

  // 5. Class names on the node itself (e.g. "chat-message user-message", "font-claude-message")
  const classAttr = $node.attr('class') || '';
  if (classAttr) {
    candidateHints.push(classAttr);
  }

  let sourceHint: ConversationSource | null = null;
  const combinedText = candidateHints.join(' ').toLowerCase();
  if (combinedText.includes('claude')) sourceHint = 'claude';
  else if (combinedText.includes('chatgpt')) sourceHint = 'chatgpt';
  else if (combinedText.includes('gemini')) sourceHint = 'gemini';

  for (const hint of candidateHints) {
    const resolved = resolveMessageRole(hint);
    if (resolved.recognized) {
      return {
        role: resolved.role,
        originalRole: resolved.originalRole,
        authorLabel,
        sourceHint,
      };
    }
  }

  // 6. Inspect leading standalone visible speaker element inside the container
  const standalone = findStandaloneSpeakerElement($, $node);
  if (standalone) {
    const lowerAuth = standalone.parsed.authorName.toLowerCase();
    const detectedSrc: ConversationSource | null =
      sourceHint ||
      (lowerAuth.includes('claude')
        ? 'claude'
        : lowerAuth.includes('chatgpt')
        ? 'chatgpt'
        : lowerAuth.includes('gemini')
        ? 'gemini'
        : null);
    return {
      role: standalone.parsed.role,
      originalRole: standalone.parsed.originalRole,
      authorLabel: standalone.parsed.authorName,
      sourceHint: detectedSrc,
      matchedLabelEl: standalone.element,
      extractedTimestamp: standalone.parsed.timestamp,
    };
  }

  if (typeof isUserBool === 'boolean') {
    const resolved = resolveMessageRole('', { isUser: isUserBool });
    return {
      role: resolved.role,
      originalRole: resolved.originalRole,
      authorLabel,
      sourceHint,
    };
  }

  const rawFallback =
    directAttrs.find((a) => typeof a === 'string' && a.trim().length > 0) || authorLabel || null;
  return {
    role: 'unknown',
    originalRole: rawFallback ? rawFallback.trim() : null,
    authorLabel,
    sourceHint,
  };
}

function buildSourceBrand(source: ConversationSource): string {
  if (source === 'claude') return 'Claude';
  if (source === 'gemini') return 'Gemini';
  if (source === 'chatgpt') return 'ChatGPT';
  return 'Assistant';
}

function detectBrandFromAuthor(author: string, current: ConversationSource): ConversationSource {
  if (current !== 'html') return current;
  const lower = author.toLowerCase();
  if (lower.includes('chatgpt') || lower.includes('gpt')) return 'chatgpt';
  if (lower.includes('claude')) return 'claude';
  if (lower.includes('gemini')) return 'gemini';
  return current;
}

function extractMessagesFromDomElement(
  $: cheerio.CheerioAPI,
  $node: cheerio.Cheerio<AnyNode>,
  detectedSource: ConversationSource
): { msg: HtmlParsedMessage | null; detectedSource: ConversationSource } {
  const detected = detectRoleFromContainer($, $node);
  const nextSource = detected.sourceHint && detectedSource === 'html' ? detected.sourceHint : detectedSource;

  const timeAttr =
    $node.attr('data-timestamp') ||
    $node.find('time').first().attr('datetime') ||
    $node.find('time, .timestamp, .time').first().text();
  const created = detected.extractedTimestamp ?? parseTimestampText(timeAttr);

  const clone = $node.clone();
  // Remove matched standalone speaker element inside the clone if one was detected
  if (detected.matchedLabelEl) {
    const targetText = detected.matchedLabelEl.text().replace(/\s+/g, ' ').trim();
    const targetTag = (detected.matchedLabelEl.get(0) as Element | undefined)?.tagName?.toLowerCase();
    clone.find(targetTag || '*').each((_, cand) => {
      const $c = $(cand);
      if ($c.text().replace(/\s+/g, ' ').trim() === targetText) {
        $c.remove();
        return false;
      }
      return undefined;
    });
  }
  clone
    .find('.timestamp, .time, time, .author-badge, .sr-only, .author, .sender, .role, .speaker, .author-name, .user-name')
    .remove();

  const { markdown, attachments } = elementToMarkdown($, clone);

  let finalRole = detected.role;
  let finalOriginalRole = detected.originalRole;
  let cleaned = markdown.trim();

  // Strip leading speaker line if still present at top of message markdown
  const firstBreak = cleaned.indexOf('\n');
  const firstLine = (firstBreak >= 0 ? cleaned.slice(0, firstBreak) : cleaned).trim();
  const restLines = firstBreak >= 0 ? cleaned.slice(firstBreak + 1).trim() : '';
  const leadHeader = parseSpeakerHeader(firstLine, { allowBareStandalone: true });
  if (leadHeader) {
    if (finalRole === 'unknown') {
      finalRole = leadHeader.role;
      finalOriginalRole = leadHeader.originalRole;
    }
    if (leadHeader.role === finalRole || finalRole !== 'unknown') {
      cleaned = leadHeader.inlineContent
        ? [leadHeader.inlineContent, restLines].filter(Boolean).join('\n\n')
        : restLines;
    }
  }

  cleaned = cleaned.trim();
  if (!cleaned && attachments.length === 0) {
    return { msg: null, detectedSource: nextSource };
  }

  const finalBrandSource = detectBrandFromAuthor(detected.authorLabel, nextSource);
  const brand = buildSourceBrand(finalBrandSource);

  return {
    detectedSource: finalBrandSource,
    msg: {
      external_message_id: $node.attr('data-message-id') || $node.attr('id') || null,
      role: finalRole,
      author_name:
        detected.authorLabel && detected.authorLabel.length < 30 && finalRole !== 'unknown'
          ? detected.authorLabel.replace(/[:\-]\s*$/, '')
          : defaultAuthorNameForRole(finalRole, finalOriginalRole, brand),
      content: cleaned,
      attachments,
      metadata: {
        original_role: finalOriginalRole,
        role_recognized: finalRole !== 'unknown',
      },
      created_at: created,
    },
  };
}

function getSubstantiveChildElements(
  $: cheerio.CheerioAPI,
  $container: cheerio.Cheerio<AnyNode>
): cheerio.Cheerio<AnyNode>[] {
  const result: cheerio.Cheerio<AnyNode>[] = [];
  $container.children().each((_, child) => {
    const $c = $(child);
    const tag = (child as Element).tagName?.toLowerCase() || '';
    if (tag === 'script' || tag === 'style' || tag === 'noscript' || tag === 'template') return;
    if ($c.text().trim() || $c.find('img, pre, table').length > 0) {
      result.push($c);
    }
  });
  return result;
}

function tryParseStructuralDomTurns(
  $: cheerio.CheerioAPI,
  title: string
): { messages: HtmlParsedMessage[]; detectedSource: ConversationSource } {
  let detectedSource: ConversationSource = 'html';

  // 3B-1. Definition list <dl> (<dt>You</dt><dd>Hello~</dd>)
  const dlList = $('dl').toArray();
  for (const dl of dlList) {
    const $dl = $(dl);
    const dts = $dl.children('dt');
    let recognizedCount = 0;
    dts.each((_, dt) => {
      if (parseSpeakerHeader($(dt).text(), { allowBareStandalone: true })) recognizedCount++;
    });
    if (dts.length >= 2 && recognizedCount >= 1) {
      const msgs: HtmlParsedMessage[] = [];
      let currentHeader: ParsedSpeakerHeader | null = null;
      let currentRawLabel: string | null = null;
      let bufHtml: cheerio.Cheerio<AnyNode>[] = [];

      const flushDl = () => {
        if (!currentHeader && !currentRawLabel) {
          bufHtml = [];
          return;
        }
        const atts: MessageAttachment[] = [];
        const parts: string[] = [];
        for (const $dd of bufHtml) {
          const res = elementToMarkdown($, $dd);
          if (res.markdown) parts.push(res.markdown);
          atts.push(...res.attachments);
        }
        const content = collapseBlankLines(parts.join('\n\n'));
        if (content || atts.length > 0) {
          const role = currentHeader ? currentHeader.role : 'unknown';
          const orig = currentHeader ? currentHeader.originalRole : currentRawLabel;
          if (currentHeader) detectedSource = detectBrandFromAuthor(currentHeader.authorName, detectedSource);
          msgs.push({
            external_message_id: null,
            role,
            author_name: defaultAuthorNameForRole(role, orig, buildSourceBrand(detectedSource)),
            content,
            attachments: atts,
            metadata: { original_role: orig, role_recognized: role !== 'unknown' },
            created_at: currentHeader?.timestamp ?? null,
          });
        }
        bufHtml = [];
      };

      $dl.children('dt, dd').each((_, child) => {
        const tag = (child as Element).tagName?.toLowerCase();
        const $c = $(child);
        if (tag === 'dt') {
          flushDl();
          const dtText = $c.text().trim();
          currentHeader = parseSpeakerHeader(dtText, { allowBareStandalone: true });
          currentRawLabel = dtText || null;
        } else if (tag === 'dd') {
          bufHtml.push($c);
        }
      });
      flushDl();

      if (msgs.length >= 2) {
        return { messages: msgs, detectedSource };
      }
    }
  }

  // 3B-2. Two-column speaker table (<tr><td>You</td><td>Hello~</td></tr>)
  const tables = $('table').toArray();
  for (const tbl of tables) {
    const $rows = $(tbl).find('tr');
    let recognizedRows = 0;
    $rows.each((_, tr) => {
      const firstCell = $(tr).children('th, td').first().text().trim();
      if (parseSpeakerHeader(firstCell, { allowBareStandalone: true })) recognizedRows++;
    });
    if (recognizedRows >= 2) {
      const msgs: HtmlParsedMessage[] = [];
      $rows.each((_, tr) => {
        const cells = $(tr).children('th, td');
        if (cells.length < 2) return;
        const firstText = $(cells[0]).text().trim();
        const header = parseSpeakerHeader(firstText, { allowBareStandalone: true });
        if (!header && /^(role|speaker|author|sender)$/i.test(firstText)) return; // table header row

        const atts: MessageAttachment[] = [];
        const parts: string[] = [];
        let ts = header?.timestamp ?? null;
        for (let ci = 1; ci < cells.length; ci++) {
          const $cell = $(cells[ci]);
          const cellText = $cell.text().trim();
          if (ci > 1 && cellText.length <= 40 && !ts) {
            const parsedTs = parseTimestampText(cellText);
            if (parsedTs) {
              ts = parsedTs;
              continue;
            }
          }
          const res = elementToMarkdown($, $cell);
          if (res.markdown) parts.push(res.markdown);
          atts.push(...res.attachments);
        }
        const content = collapseBlankLines(parts.join('\n\n'));
        if (!content && atts.length === 0) return;

        const role = header ? header.role : 'unknown';
        const orig = header ? header.originalRole : firstText || null;
        if (header) detectedSource = detectBrandFromAuthor(header.authorName, detectedSource);
        msgs.push({
          external_message_id: null,
          role,
          author_name: defaultAuthorNameForRole(role, orig, buildSourceBrand(detectedSource)),
          content,
          attachments: atts,
          metadata: { original_role: orig, role_recognized: role !== 'unknown' },
          created_at: ts,
        });
      });
      if (msgs.length >= 2) {
        return { messages: msgs, detectedSource };
      }
    }
  }

  // 3B-3. Find main conversation container (descend single-child non-label wrappers)
  let $root: cheerio.Cheerio<AnyNode>;
  if ($('main').first().length) {
    $root = $('main').first();
  } else if ($('article').length >= 2) {
    $root = $('article').first().parent();
  } else if ($('article').length === 1) {
    $root = $('article').first();
  } else {
    $root = $('body').first();
  }

  let children = getSubstantiveChildElements($, $root);
  let guard = 0;
  while (children.length === 1 && guard < 8) {
    const only = children[0];
    const onlyTag = (only.get(0) as Element | undefined)?.tagName?.toLowerCase() || '';
    if (onlyTag === 'pre' || onlyTag === 'table' || onlyTag === 'ul' || onlyTag === 'ol') break;
    if (parseSpeakerHeader(only.text().trim(), { allowBareStandalone: true })) break;
    const inner = getSubstantiveChildElements($, only);
    if (inner.length === 0) break;
    $root = only;
    children = inner;
    guard++;
  }

  // Expand single wrapper child if there is e.g. `<h1>Title</h1>` + `<div class="chat">...children...</div>`
  if (children.length >= 2 && children.length <= 4) {
    const richContainer = children.find((c) => {
      const tag = (c.get(0) as Element | undefined)?.tagName?.toLowerCase() || '';
      if (tag === 'pre' || tag === 'table' || tag === 'ul' || tag === 'ol' || tag === 'blockquote') {
        return false;
      }
      const sub = getSubstantiveChildElements($, c);
      if (sub.length < 2) return false;
      let labelHits = 0;
      for (const s of sub) {
        if (parseSpeakerHeader(s.text().replace(/\s+/g, ' ').trim(), { allowBareStandalone: true })) {
          labelHits++;
        } else if (findStandaloneSpeakerElement($, s)) {
          labelHits++;
        }
      }
      return labelHits >= 2;
    });
    if (richContainer) {
      children = getSubstantiveChildElements($, richContainer);
    }
  }

  // Case A: Repeated turn-container siblings (each child holds both a speaker label and message content)
  if (children.length >= 2) {
    let containerTurnHits = 0;
    for (const $c of children) {
      const fullText = $c.text().replace(/\s+/g, ' ').trim();
      const isBareLabelOnly = Boolean(parseSpeakerHeader(fullText, { allowBareStandalone: true }));
      if (!isBareLabelOnly && findStandaloneSpeakerElement($, $c)) {
        containerTurnHits++;
      }
    }
    if (containerTurnHits >= 2) {
      const msgs: HtmlParsedMessage[] = [];
      for (const $c of children) {
        const fullText = $c.text().replace(/\s+/g, ' ').trim();
        if (cleanTitle(fullText) === title && !findStandaloneSpeakerElement($, $c)) continue;
        const extracted = extractMessagesFromDomElement($, $c, detectedSource);
        detectedSource = extracted.detectedSource;
        if (extracted.msg) msgs.push(extracted.msg);
      }
      if (msgs.length >= 2) {
        return { messages: msgs, detectedSource };
      }
    }
  }

  // Case B: Flat alternating sibling elements (<p>You</p><p>Hello~</p><p>ChatGPT</p><p>Hi</p>)
  if (children.length >= 2) {
    const parsedSiblings = children.map(($c) => {
      const tag = ($c.get(0) as Element | undefined)?.tagName?.toLowerCase() || '';
      const isCodeOrQuote = tag === 'pre' || tag === 'code' || tag === 'blockquote' || tag === 'table';
      const plainText = $c.text().replace(/\s+/g, ' ').trim();
      let header = !isCodeOrQuote
        ? parseSpeakerHeader(plainText, { allowBareStandalone: true })
        : null;
      if (!header && !isCodeOrQuote && $c.find('time, .time, .timestamp').length > 0) {
        const cloneNoTime = $c.clone();
        cloneNoTime.find('time, .time, .timestamp').remove();
        const labelOnly = cloneNoTime.text().replace(/\s+/g, ' ').trim();
        const parsedNoTime = parseSpeakerHeader(labelOnly, { allowBareStandalone: true });
        if (parsedNoTime && !parsedNoTime.inlineContent) {
          const timeText =
            $c.find('time').first().attr('datetime') ||
            $c.find('time, .time, .timestamp').first().text();
          header = {
            ...parsedNoTime,
            timestamp: parsedNoTime.timestamp ?? parseTimestampText(timeText),
          };
        }
      }
      const isHeadingOrFormatted =
        /^h[1-6]$/.test(tag) ||
        Boolean($c.children('strong, b').length === 1 && $c.children().length === 1);
      return { $c, tag, plainText, header, isHeadingOrFormatted };
    });

    const speakerElements = parsedSiblings.filter((s) => s.header !== null);
    const hasReliableSpeakerSequence =
      speakerElements.length >= 2 ||
      speakerElements.some(
        (s) =>
          s.header &&
          (!s.header.isPronounOnly || s.header.confidence !== 'bare' || s.isHeadingOrFormatted)
      );

    if (hasReliableSpeakerSequence && speakerElements.length >= 1) {
      const msgs: HtmlParsedMessage[] = [];
      let activeHeader: ParsedSpeakerHeader | null = null;
      let activeHasStarted = false;
      let contentParts: string[] = [];
      let contentAttachments: MessageAttachment[] = [];

      const flushFlat = () => {
        const body = collapseBlankLines(contentParts.join('\n\n'));
        if (activeHasStarted && activeHeader) {
          if (body || contentAttachments.length > 0) {
            detectedSource = detectBrandFromAuthor(activeHeader.authorName, detectedSource);
            msgs.push({
              external_message_id: null,
              role: activeHeader.role,
              author_name: defaultAuthorNameForRole(
                activeHeader.role,
                activeHeader.originalRole,
                buildSourceBrand(detectedSource)
              ),
              content: body,
              attachments: contentAttachments,
              metadata: {
                original_role: activeHeader.originalRole,
                role_recognized: activeHeader.role !== 'unknown',
              },
              created_at: activeHeader.timestamp ?? null,
            });
          }
        } else if (body && cleanTitle(body.replace(/^#+\s*/, '')) !== title) {
          // Preserve substantive pre-turn content as unknown instead of discarding
          msgs.push({
            external_message_id: null,
            role: 'unknown',
            author_name: 'Unknown Role',
            content: body,
            attachments: contentAttachments,
            metadata: { original_role: null, role_recognized: false },
            created_at: null,
          });
        }
        contentParts = [];
        contentAttachments = [];
      };

      for (const item of parsedSiblings) {
        if (item.header) {
          flushFlat();
          activeHeader = item.header;
          activeHasStarted = true;
          if (item.header.inlineContent) {
            const { markdown, attachments } = elementToMarkdown($, item.$c);
            const firstBreak = markdown.indexOf('\n');
            const firstLine = (firstBreak >= 0 ? markdown.slice(0, firstBreak) : markdown).trim();
            const rest = firstBreak >= 0 ? markdown.slice(firstBreak + 1).trim() : '';
            const mdHeader = parseSpeakerHeader(firstLine, { allowBareStandalone: true });
            const inlineMd = mdHeader?.inlineContent
              ? [mdHeader.inlineContent, rest].filter(Boolean).join('\n\n')
              : item.header.inlineContent;
            if (inlineMd) contentParts.push(inlineMd);
            if (attachments.length > 0) contentAttachments.push(...attachments);
          }
        } else {
          const { markdown, attachments } = elementToMarkdown($, item.$c);
          if (markdown) contentParts.push(markdown);
          if (attachments.length > 0) contentAttachments.push(...attachments);
        }
      }
      flushFlat();

      if (msgs.some((m) => m.role !== 'unknown')) {
        return { messages: msgs, detectedSource };
      }
    }
  }

  return { messages: [], detectedSource };
}

export function parseHtmlConversation(html: string, filename: string): HtmlParsedConversation {
  // Check for official ChatGPT chat.html embedded JSON before stripping scripts
  const embeddedJson = extractEmbeddedChatGptJson(html);
  const $ = cheerio.load(html);

  // Extract best title BEFORE stripping <header> / chrome
  const titleCandidates = [
    $('meta[property="og:title"]').attr('content'),
    $('title').first().text(),
    $('main h1').first().text(),
    $('h1').first().text(),
  ]
    .map((t) => cleanTitle(t || ''))
    .filter((t) => t && !/^(chatgpt|claude|gemini|untitled|document)$/i.test(t));

  const fallbackTitle = filename
    .replace(/\.(html?|docx)$/i, '')
    .replace(/[_-]+/g, ' ')
    .trim();
  const title = titleCandidates[0] || fallbackTitle || 'Imported HTML Conversation';

  if (embeddedJson) {
    return {
      title,
      source: 'chatgpt',
      external_id: null,
      created_at: null,
      messages: [],
      warnings: [],
      embedded_chatgpt_json: embeddedJson,
    };
  }

  stripPageNoise($);

  const messages: HtmlParsedMessage[] = [];
  const warnings: string[] = [];
  let detectedSource: ConversationSource = 'html';

  // Pattern 1: ChatGPT / OpenAI DOM (`[data-message-author-role]`)
  const roleNodes = $('[data-message-author-role]').filter(
    (_, el) => $(el).find('[data-message-author-role]').length === 0
  );
  if (roleNodes.length > 0) {
    detectedSource = 'chatgpt';
    roleNodes.each((_, el) => {
      const $node = $(el);
      const rawRole = ($node.attr('data-message-author-role') ?? '').trim();
      const roleRes = resolveMessageRole(rawRole);
      const extMsgId = $node.attr('data-message-id') || null;
      const timeAttr =
        $node.find('time').first().attr('datetime') ||
        $node.closest('article').find('time').first().attr('datetime') ||
        $node.attr('data-timestamp');
      const created = parseTimestampText(timeAttr);

      const clone = $node.clone();
      clone.find('.sr-only, .timestamp, .time, time, .author-badge').remove();
      const { markdown, attachments } = elementToMarkdown($, clone);
      if (!markdown && attachments.length === 0) return;

      const explicitAuthor = ($node.attr('data-author-name') || '').trim();
      messages.push({
        external_message_id: extMsgId,
        role: roleRes.role,
        author_name:
          explicitAuthor || defaultAuthorNameForRole(roleRes.role, roleRes.originalRole, 'ChatGPT'),
        content: markdown,
        attachments,
        metadata: {
          original_role: roleRes.originalRole,
          role_recognized: roleRes.recognized,
        },
        created_at: created,
      });
    });
  }

  // Pattern 2: Gemini custom elements (`user-query`, `model-response`)
  if (messages.length === 0 && ($('user-query').length > 0 || $('model-response').length > 0)) {
    detectedSource = 'gemini';
    $('user-query, model-response').each((_, el) => {
      const $node = $(el);
      const tag = (el as Element).tagName.toLowerCase();
      const role: MessageRole = tag === 'user-query' ? 'user' : 'assistant';
      const clone = $node.clone();
      clone.find('.sr-only, .timestamp, .time, time').remove();
      const { markdown, attachments } = elementToMarkdown($, clone);
      if (!markdown && attachments.length === 0) return;
      messages.push({
        external_message_id: $node.attr('id') || null,
        role,
        author_name: role === 'user' ? 'User' : 'Gemini',
        content: markdown,
        attachments,
        metadata: { original_role: tag, role_recognized: true },
        created_at: parseTimestampText($node.find('time').first().attr('datetime')),
      });
    });
  }

  // Pattern 3A: Structured HTML turn containers with explicit selectors
  if (messages.length === 0) {
    const combinedExplicitSelector = [
      'article[data-testid*="conversation-turn"]',
      '[data-message-role]',
      '[data-role]',
      '[data-sender]',
      '[data-author]',
      '[data-from]',
      '[data-speaker]',
      '[data-testid="user-message"]',
      '[data-testid="assistant-message"]',
      '.font-claude-message',
    ].join(', ');

    const candidateGroups: Array<{ selector: string; minNodes: number }> = [
      { selector: combinedExplicitSelector, minNodes: 1 },
      { selector: '.chat-message', minNodes: 1 },
      { selector: '.message', minNodes: 1 },
      { selector: '.conversation-turn', minNodes: 1 },
      { selector: '.turn', minNodes: 2 },
    ];

    for (const group of candidateGroups) {
      const nodes = $(group.selector).filter((_, el) => $(el).find(group.selector).length === 0);
      if (nodes.length >= group.minNodes) {
        nodes.each((_, el) => {
          const extracted = extractMessagesFromDomElement($, $(el), detectedSource);
          detectedSource = extracted.detectedSource;
          if (extracted.msg) messages.push(extracted.msg);
        });
        if (messages.length > 0) break;
      }
    }
  }

  // Pattern 3B: Generic structural HTML turns (<dl>, <table>, repeated turn containers, alternating label/content siblings)
  if (messages.length === 0) {
    const structural = tryParseStructuralDomTurns($, title);
    if (structural.messages.length > 0) {
      detectedSource = structural.detectedSource;
      messages.push(...structural.messages);
    }
  }

  // Pattern 4: Fallback — Convert main/article/body to clean Markdown and split by speaker turns
  if (messages.length === 0) {
    const root = $('main').first().length
      ? $('main').first()
      : $('article').length === 1
      ? $('article').first()
      : $('body').first();

    const { markdown, attachments } = elementToMarkdown($, root);
    const lines = markdown.split('\n');

    interface CandidateLineTurn {
      lineIdx: number;
      header: ParsedSpeakerHeader;
    }

    // First pass: find candidate speaker lines outside fenced code blocks
    const candidates: CandidateLineTurn[] = [];
    let inFence = false;
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (/^```/.test(trimmed)) {
        inFence = !inFence;
        continue;
      }
      if (inFence) continue;
      if (/^>\s?/.test(trimmed)) continue; // never treat blockquoted text as speaker turn

      const prevLineBlankOrStart = i === 0 || lines[i - 1].trim() === '';
      // Find next non-empty line to ensure standalone speaker label actually precedes message text (unless inlineContent exists)
      let nextNonEmptyIdx = i + 1;
      while (nextNonEmptyIdx < lines.length && lines[nextNonEmptyIdx].trim() === '') {
        nextNonEmptyIdx++;
      }
      const hasFollowingContent = nextNonEmptyIdx < lines.length;

      const parsed = parseSpeakerHeader(trimmed, {
        allowBareStandalone: prevLineBlankOrStart && hasFollowingContent,
      });
      if (!parsed) continue;
      if (!parsed.inlineContent && !hasFollowingContent) continue;

      candidates.push({ lineIdx: i, header: parsed });
    }

    // Verify we don't accidentally match a single lone bare pronoun ("You" / "Me") in non-chat prose
    const hasReliableTurns =
      candidates.length >= 2 ||
      candidates.some(
        (c) => c.header.confidence !== 'bare' || !c.header.isPronounOnly
      );

    if (hasReliableTurns && candidates.length > 0) {
      const turnAtLine = new Map<number, ParsedSpeakerHeader>();
      for (const c of candidates) turnAtLine.set(c.lineIdx, c.header);

      let currentHeader: ParsedSpeakerHeader | null = null;
      let buf: string[] = [];

      const flush = () => {
        const body = collapseBlankLines(buf.join('\n'));
        if (currentHeader && body) {
          detectedSource = detectBrandFromAuthor(currentHeader.authorName, detectedSource);
          messages.push({
            external_message_id: null,
            role: currentHeader.role,
            author_name: defaultAuthorNameForRole(
              currentHeader.role,
              currentHeader.originalRole,
              buildSourceBrand(detectedSource)
            ),
            content: body,
            attachments: [],
            metadata: {
              original_role: currentHeader.originalRole,
              role_recognized: currentHeader.role !== 'unknown',
            },
            created_at: currentHeader.timestamp ?? null,
          });
        } else if (!currentHeader && body && cleanTitle(body.replace(/^#+\s*/, '')) !== title) {
          messages.push({
            external_message_id: null,
            role: 'unknown',
            author_name: 'Unknown Role',
            content: body,
            attachments: [],
            metadata: { original_role: null, role_recognized: false },
            created_at: null,
          });
        }
        buf = [];
      };

      for (let i = 0; i < lines.length; i++) {
        const header = turnAtLine.get(i);
        if (header) {
          flush();
          currentHeader = header;
          if (header.inlineContent) buf.push(header.inlineContent);
        } else {
          buf.push(lines[i]);
        }
      }
      flush();
    }

    if (messages.length > 0 && attachments.length > 0) {
      messages[0].attachments.push(...attachments);
    } else if (messages.length === 0 && markdown.trim()) {
      warnings.push(
        'No User/Assistant role markers were found in this HTML document. Preserved content with an "unknown" role instead of guessing.'
      );
      messages.push({
        external_message_id: null,
        role: 'unknown',
        author_name: 'Unknown Role (HTML Document)',
        content: markdown.trim(),
        attachments,
        metadata: { original_role: null, role_recognized: false, role_unidentified: true },
        created_at: null,
      });
    }
  }

  const unknownCount = messages.filter((m) => m.role === 'unknown').length;
  if (unknownCount > 0 && warnings.length === 0) {
    warnings.push(
      `${unknownCount} message${unknownCount === 1 ? '' : 's'} in "${title}" had missing or unrecognized role metadata and ${unknownCount === 1 ? 'was' : 'were'} preserved as "unknown".`
    );
  }

  return {
    title,
    source: detectedSource,
    external_id: null,
    created_at: messages.find((m) => m.created_at != null)?.created_at || null,
    messages,
    warnings,
  };
}
