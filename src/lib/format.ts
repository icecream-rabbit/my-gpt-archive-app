export function formatDate(ms: number | null | undefined, includeTime = false): string {
  if (!ms || !Number.isFinite(ms)) return 'No timestamp';
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return 'No timestamp';
  if (includeTime) {
    return d.toLocaleString(undefined, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  }
  return d.toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });
}

export function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let idx = 0;
  let val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val.toFixed(idx === 0 ? 0 : 1)} ${units[idx]}`;
}

export function formatSourceLabel(source: string): string {
  const map: Record<string, string> = {
    chatgpt: 'ChatGPT',
    claude: 'Claude',
    gemini: 'Gemini',
    html: 'HTML',
    csv: 'CSV',
    pdf: 'PDF',
    docx: 'DOCX',
    json: 'JSON',
    markdown: 'Markdown',
    text: 'Text',
    internal: 'Internal',
    merged: 'Merged',
  };
  return map[source] || source;
}

export function splitHighlightExcerpt(excerpt: string): Array<{ text: string; hit: boolean }> {
  const parts: Array<{ text: string; hit: boolean }> = [];
  const regex = /<<([\s\S]*?)>>/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(excerpt)) !== null) {
    if (match.index > lastIndex) {
      parts.push({ text: excerpt.slice(lastIndex, match.index), hit: false });
    }
    parts.push({ text: match[1], hit: true });
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < excerpt.length) {
    parts.push({ text: excerpt.slice(lastIndex), hit: false });
  }
  return parts;
}

export async function copyToClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}
