import crypto from 'node:crypto';
import { getDb, runTransaction, syncKnowledgeFts } from './db.ts';
import { generateChatCompletion, type AiProviderType } from './aiProvider.ts';
import type { KnowledgePage, ProvenanceType } from '../src/types/archive.ts';

type KnowledgeCategory = KnowledgePage['category'];

interface SourceMsgRow {
  id: string;
  conversation_id: string;
  conversation_title: string;
  role: string;
  author_name: string;
  content: string;
  created_at: number | null;
}

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'that', 'this', 'with', 'you', 'your', 'from', 'are', 'was',
  'were', 'have', 'has', 'had', 'not', 'but', 'what', 'when', 'where', 'which',
  'who', 'why', 'how', 'can', 'could', 'would', 'should', 'will', 'about', 'into',
  'than', 'then', 'them', 'they', 'their', 'there', 'here', 'some', 'more', 'most',
  'also', 'just', 'like', 'make', 'made', 'using', 'used', 'does', 'did', 'been',
  'being', 'each', 'other', 'only', 'very', 'much', 'such', 'over', 'after', 'before',
  'user', 'assistant', 'chatgpt', 'claude', 'gemini', 'please', 'thanks', 'thank',
  'sure', 'certainly', 'however', 'therefore', 'because', 'while', 'between',
]);

function loadMessagesForKnowledge(conversationIds: string[]): SourceMsgRow[] {
  if (conversationIds.length === 0) return [];
  const db = getDb();
  const placeholders = conversationIds.map(() => '?').join(',');
  return db
    .prepare(
      `SELECT m.id, m.conversation_id, c.title as conversation_title, m.role, m.author_name, m.content, m.created_at
       FROM messages m
       JOIN conversations c ON m.conversation_id = c.id
       WHERE m.conversation_id IN (${placeholders}) AND m.is_active_branch = 1
       ORDER BY c.created_at ASC, m.sequence_order ASC`
    )
    .all(...conversationIds) as unknown as SourceMsgRow[];
}

function extractSentences(text: string): string[] {
  return text
    .replace(/```[\s\S]*?```/g, ' [code block] ')
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 20 && s.length <= 420);
}

function extractTopKeywords(texts: string[], limit = 15): Array<{ term: string; count: number }> {
  const counts = new Map<string, number>();
  for (const t of texts) {
    const words = t.toLowerCase().match(/[a-z][a-z0-9'-]{2,}/g) || [];
    for (const w of words) {
      if (STOP_WORDS.has(w)) continue;
      counts.set(w, (counts.get(w) || 0) + 1);
    }
  }
  return Array.from(counts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([term, count]) => ({ term, count }));
}

function extractProperEntities(messages: SourceMsgRow[]): Array<{
  entity: string;
  mentions: number;
  samples: Array<{ conversation_id: string; message_id: string; conversation_title: string; excerpt: string }>;
}> {
  const entityMap = new Map<
    string,
    {
      mentions: number;
      samples: Array<{ conversation_id: string; message_id: string; conversation_title: string; excerpt: string }>;
    }
  >();

  const regex = /\b([A-Z][a-z]{2,}(?:\s+[A-Z][a-z]{2,}){0,2})\b/g;

  for (const msg of messages) {
    const clean = msg.content.replace(/```[\s\S]*?```/g, '');
    let match: RegExpExecArray | null;
    const seenInMsg = new Set<string>();
    while ((match = regex.exec(clean)) !== null) {
      const candidate = match[1].trim();
      const lower = candidate.toLowerCase();
      if (STOP_WORDS.has(lower) || candidate.length < 3) continue;
      if (/^(The|This|That|These|Those|When|Where|Here|There|Please|Note|Summary|Chapter|Part)\b/.test(candidate)) {
        continue;
      }
      const entry = entityMap.get(candidate) || { mentions: 0, samples: [] };
      entry.mentions++;
      if (!seenInMsg.has(candidate) && entry.samples.length < 3) {
        seenInMsg.add(candidate);
        const idx = Math.max(0, match.index - 60);
        const excerpt = clean.slice(idx, idx + 180).replace(/\s+/g, ' ').trim();
        entry.samples.push({
          conversation_id: msg.conversation_id,
          message_id: msg.id,
          conversation_title: msg.conversation_title,
          excerpt,
        });
      }
      entityMap.set(candidate, entry);
    }
  }

  const allEntries = Array.from(entityMap.entries()).sort((a, b) => b[1].mentions - a[1].mentions);
  const multiMention = allEntries.filter(([, v]) => v.mentions >= 2);
  const chosen = multiMention.length >= 2 ? multiMention : allEntries;
  return chosen
    .slice(0, 20)
    .map(([entity, data]) => ({ entity, ...data }));
}

export function runLocalKnowledgeExtraction(params: {
  conversation_ids: string[];
  category: KnowledgeCategory;
  title?: string;
  project_id?: string | null;
}): KnowledgePage {
  const messages = loadMessagesForKnowledge(params.conversation_ids);
  if (messages.length === 0) {
    throw new Error('No messages found in the selected conversations.');
  }

  const uniqueConvs = new Map<string, string>();
  for (const m of messages) {
    uniqueConvs.set(m.conversation_id, m.conversation_title);
  }
  const convTitles = Array.from(uniqueConvs.values());
  const defaultTitle =
    params.title?.trim() ||
    `${params.category[0].toUpperCase() + params.category.slice(1)}: ${convTitles[0]}${
      convTitles.length > 1 ? ` (+${convTitles.length - 1})` : ''
    }`;

  const linksToCreate: Array<{ conversation_id: string; message_id: string | null; excerpt: string }> = [];
  const mdLines: string[] = [];

  mdLines.push(`> Provenance: Local Deterministic Analysis (offline, no external AI used)`);
  mdLines.push('');

  if (params.category === 'summary') {
    const userPrompts = messages.filter((m) => m.role === 'user');
    const assistantReplies = messages.filter((m) => m.role === 'assistant');
    const keywords = extractTopKeywords(messages.map((m) => m.content), 10);

    mdLines.push(`## Overview`);
    mdLines.push(
      `Analyzed **${messages.length}** messages across **${uniqueConvs.size}** conversation(s): ${convTitles.join(', ')}.`
    );
    mdLines.push(`- **Key Topics**: ${keywords.map((k) => `${k.term} (${k.count})`).join(', ') || 'None detected'}`);
    mdLines.push('');

    mdLines.push(`## Key Prompts & Questions (${userPrompts.length})`);
    for (const p of userPrompts.slice(0, 12)) {
      const snippet = p.content.replace(/\s+/g, ' ').slice(0, 180).trim();
      mdLines.push(`- **${p.conversation_title}**: "${snippet}${p.content.length > 180 ? '...' : ''}"`);
      linksToCreate.push({
        conversation_id: p.conversation_id,
        message_id: p.id,
        excerpt: snippet,
      });
    }
    mdLines.push('');

    mdLines.push(`## Key Extracted Points from Responses`);
    let pointCount = 0;
    for (const r of assistantReplies) {
      const headings = r.content.match(/^#{1,3}\s+.+$/gm) || [];
      const sentences = extractSentences(r.content);
      const highlight = headings[0]?.replace(/^#+\s*/, '') || sentences[0];
      if (highlight) {
        mdLines.push(`- **${r.conversation_title}**: ${highlight}`);
        if (linksToCreate.length < 24) {
          linksToCreate.push({
            conversation_id: r.conversation_id,
            message_id: r.id,
            excerpt: highlight.slice(0, 200),
          });
        }
        pointCount++;
        if (pointCount >= 14) break;
      }
    }
  } else if (params.category === 'character' || params.category === 'worldbuilding') {
    const entities = extractProperEntities(messages);
    mdLines.push(
      `## Extracted ${params.category === 'character' ? 'Characters & Named Entities' : 'Worldbuilding Concepts & Proper Nouns'}`
    );
    if (entities.length === 0) {
      mdLines.push('No recurring proper-noun entities (2+ mentions) were detected automatically.');
    } else {
      for (const ent of entities) {
        mdLines.push(`### ${ent.entity} (${ent.mentions} mentions)`);
        for (const s of ent.samples) {
          mdLines.push(`- *${s.conversation_title}*: "${s.excerpt}..."`);
          linksToCreate.push({
            conversation_id: s.conversation_id,
            message_id: s.message_id,
            excerpt: `${ent.entity}: ${s.excerpt}`,
          });
        }
        mdLines.push('');
      }
    }
  } else if (params.category === 'research') {
    mdLines.push(`## Research Notes & Technical Artifacts`);
    const headings: Array<{ heading: string; msg: SourceMsgRow }> = [];
    const codeSnippets: Array<{ lang: string; preview: string; msg: SourceMsgRow }> = [];

    for (const m of messages) {
      const hs = m.content.match(/^#{1,3}\s+(.+)$/gm) || [];
      for (const h of hs.slice(0, 3)) {
        headings.push({ heading: h.replace(/^#+\s*/, '').trim(), msg: m });
      }
      const codeMatch = m.content.match(/```([a-zA-Z0-9_-]*)\n([\s\S]{10,300})/);
      if (codeMatch) {
        codeSnippets.push({
          lang: codeMatch[1] || 'code',
          preview: codeMatch[2].split('\n').slice(0, 4).join('\n'),
          msg: m,
        });
      }
    }

    if (headings.length > 0) {
      mdLines.push(`### Structured Sections Found`);
      for (const item of headings.slice(0, 20)) {
        mdLines.push(`- **${item.heading}** (*${item.msg.conversation_title}*)`);
        linksToCreate.push({
          conversation_id: item.msg.conversation_id,
          message_id: item.msg.id,
          excerpt: item.heading,
        });
      }
      mdLines.push('');
    }

    if (codeSnippets.length > 0) {
      mdLines.push(`### Code & Technical Snippets (${codeSnippets.length})`);
      for (const cs of codeSnippets.slice(0, 8)) {
        mdLines.push(`- Language: \`${cs.lang}\` in *${cs.msg.conversation_title}*`);
        linksToCreate.push({
          conversation_id: cs.msg.conversation_id,
          message_id: cs.msg.id,
          excerpt: cs.preview.slice(0, 140),
        });
      }
    }
  } else if (params.category === 'topic') {
    const keywords = extractTopKeywords(messages.map((m) => m.content), 25);
    mdLines.push(`## Recurring Terms & Topic Frequency`);
    mdLines.push('');
    mdLines.push('| Term | Occurrences |');
    mdLines.push('| --- | --- |');
    for (const k of keywords) {
      mdLines.push(`| ${k.term} | ${k.count} |`);
    }
    for (const [cid, title] of uniqueConvs.entries()) {
      const firstMsg = messages.find((m) => m.conversation_id === cid);
      linksToCreate.push({
        conversation_id: cid,
        message_id: firstMsg?.id || null,
        excerpt: `Topic analysis across ${title}`,
      });
    }
  } else {
    // comparison
    mdLines.push(`## Multi-Conversation Comparison`);
    const perConvKeywords = new Map<string, Set<string>>();
    for (const [cid, title] of uniqueConvs.entries()) {
      const convMsgs = messages.filter((m) => m.conversation_id === cid);
      const kws = extractTopKeywords(convMsgs.map((m) => m.content), 12);
      perConvKeywords.set(cid, new Set(kws.map((k) => k.term)));
      mdLines.push(`### ${title}`);
      mdLines.push(`- Messages: ${convMsgs.length}`);
      mdLines.push(`- Top terms: ${kws.slice(0, 8).map((k) => k.term).join(', ')}`);
      mdLines.push('');
      if (convMsgs[0]) {
        linksToCreate.push({
          conversation_id: cid,
          message_id: convMsgs[0].id,
          excerpt: `Comparison source: ${title} (${convMsgs.length} messages)`,
        });
      }
    }
    if (uniqueConvs.size >= 2) {
      const sets = Array.from(perConvKeywords.values());
      const shared = Array.from(sets[0]).filter((term) => sets.slice(1).every((s) => s.has(term)));
      mdLines.push(`### Shared Terms Across All Selected Conversations`);
      mdLines.push(shared.length > 0 ? shared.join(', ') : 'No exact top-keyword overlap detected.');
    }
  }

  return saveKnowledgePage({
    title: defaultTitle,
    category: params.category,
    content: mdLines.join('\n'),
    provenance: 'local_extracted',
    model_used: 'Local Deterministic Analyzer',
    project_id: params.project_id || null,
    links: linksToCreate,
  });
}

export async function runExternalAiKnowledgeExtraction(params: {
  conversation_ids: string[];
  category: KnowledgeCategory;
  title?: string;
  project_id?: string | null;
  provider?: AiProviderType | 'custom_openai';
  custom_endpoint?: string;
  custom_model?: string;
  user_confirmed_external_send: boolean;
}): Promise<KnowledgePage> {
  if (!params.user_confirmed_external_send) {
    throw new Error('Explicit user confirmation is required before sending archived conversations to an AI provider.');
  }

  const messages = loadMessagesForKnowledge(params.conversation_ids);
  if (messages.length === 0) {
    throw new Error('No messages found in the selected conversations.');
  }

  const uniqueConvs = new Map<string, string>();
  for (const m of messages) uniqueConvs.set(m.conversation_id, m.conversation_title);
  const convTitles = Array.from(uniqueConvs.values());

  // Build compact transcript with message IDs for traceable citations
  const transcriptLines: string[] = [];
  let charBudget = 60000;
  for (const m of messages) {
    const line = `[conv=${m.conversation_id} msg=${m.id} role=${m.role}] ${m.content.slice(0, 1800)}`;
    if (charBudget - line.length < 0) break;
    transcriptLines.push(line);
    charBudget -= line.length;
  }

  const prompt = `You are analyzing a user's private archived AI conversations to build a structured "${params.category}" knowledge page.
Keep strict factual grounding in the provided messages. Never invent facts not in the transcript.
Return clean Markdown with headings, bullet points, and explicitly cite message IDs in parentheses like (msg: <id>) whenever stating a fact.

Conversations included: ${convTitles.join(', ')}

Transcript:
${transcriptLines.join('\n\n')}`;

  const db = getDb();
  const { text: generatedMarkdown, modelLabel } = await generateChatCompletion({
    db,
    providerOverride: params.provider,
    customEndpointOverride: params.custom_endpoint,
    customModelOverride: params.custom_model,
    systemInstruction:
      'Produce an accurate, well-structured Markdown knowledge page grounded strictly in the provided conversation archive. Cite exact message IDs.',
    userPrompt: prompt,
  });

  const links = Array.from(uniqueConvs.entries()).map(([cid, title]) => {
    const firstMsg = messages.find((m) => m.conversation_id === cid);
    return {
      conversation_id: cid,
      message_id: firstMsg?.id || null,
      excerpt: `AI synthesis source: ${title}`,
    };
  });

  return saveKnowledgePage({
    title:
      params.title?.trim() ||
      `AI ${params.category[0].toUpperCase() + params.category.slice(1)}: ${convTitles[0]}`,
    category: params.category,
    content: generatedMarkdown,
    provenance: 'ai_summary',
    model_used: modelLabel,
    project_id: params.project_id || null,
    links,
  });
}

export function saveKnowledgePage(params: {
  id?: string;
  title: string;
  category: KnowledgeCategory;
  content: string;
  provenance: ProvenanceType;
  model_used?: string | null;
  project_id?: string | null;
  links?: Array<{ conversation_id: string; message_id?: string | null; excerpt?: string }>;
}): KnowledgePage {
  const db = getDb();
  const now = Date.now();
  const pageId = params.id || crypto.randomUUID();

  runTransaction(db, () => {
    const existing = db.prepare('SELECT id FROM knowledge_pages WHERE id = ?').get(pageId) as
      | { id: string }
      | undefined;

    if (existing) {
      db.prepare(
        `UPDATE knowledge_pages SET title = ?, category = ?, content = ?, provenance = ?, model_used = ?, project_id = ?, updated_at = ?
         WHERE id = ?`
      ).run(
        params.title,
        params.category,
        params.content,
        params.provenance,
        params.model_used || null,
        params.project_id || null,
        now,
        pageId
      );
      if (Array.isArray(params.links)) {
        db.prepare('DELETE FROM knowledge_links WHERE knowledge_page_id = ?').run(pageId);
      }
    } else {
      db.prepare(
        `INSERT INTO knowledge_pages (id, title, category, content, provenance, model_used, project_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        pageId,
        params.title,
        params.category,
        params.content,
        params.provenance,
        params.model_used || null,
        params.project_id || null,
        now,
        now
      );
    }

    if (Array.isArray(params.links)) {
      const insertLink = db.prepare(
        `INSERT INTO knowledge_links (id, knowledge_page_id, conversation_id, message_id, excerpt, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      );
      for (const link of params.links) {
        insertLink.run(
          crypto.randomUUID(),
          pageId,
          link.conversation_id,
          link.message_id || null,
          link.excerpt || '',
          now
        );
      }
    }

    syncKnowledgeFts(db, pageId);
  });

  return getKnowledgePageById(pageId)!;
}

export function getKnowledgePageById(pageId: string): KnowledgePage | null {
  const db = getDb();
  const row = db.prepare('SELECT * FROM knowledge_pages WHERE id = ?').get(pageId) as
    | Omit<KnowledgePage, 'links'>
    | undefined;
  if (!row) return null;

  const links = db
    .prepare(
      `SELECT kl.*, c.title as conversation_title, m.role as message_role, m.created_at as message_created_at
       FROM knowledge_links kl
       JOIN conversations c ON kl.conversation_id = c.id
       LEFT JOIN messages m ON kl.message_id = m.id
       WHERE kl.knowledge_page_id = ?
       ORDER BY kl.created_at ASC`
    )
    .all(pageId) as unknown as KnowledgePage['links'];

  return { ...row, links };
}
