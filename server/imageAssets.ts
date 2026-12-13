import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import * as cheerio from 'cheerio';
import type { MessageAttachment } from '../src/types/archive.ts';

export interface ImageInspectionResult {
  isImage: boolean;
  mimeType: string;
  canonicalExtension: string;
  formatLabel: string;
  previewSupported: boolean;
  width?: number;
  height?: number;
  detectedBy: 'magic' | 'svg_xml' | 'extension' | 'fallback';
}

export interface StoredAssetEntry {
  key: string;
  normalizedPath: string;
  filename: string;
  stem: string;
  dirSegments: string[];
  conversationIdHint: string | null;
  messageIdHint: string | null;
  fileIds: string[];
  data: Buffer;
  sha256: string;
  size: number;
  mimeType: string;
  canonicalExtension: string;
  formatLabel: string;
  isImage: boolean;
  previewSupported: boolean;
  width?: number;
  height?: number;
}

export interface AssetIndex {
  entries: StoredAssetEntry[];
  byNormalizedPath: Map<string, StoredAssetEntry>;
  byBasenameLower: Map<string, StoredAssetEntry[]>;
  byFileId: Map<string, StoredAssetEntry[]>;
  byConversationId: Map<string, StoredAssetEntry[]>;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FILE_ID_TOKEN_RE = /(?:file-[a-zA-Z0-9_-]{6,}|file_[0-9a-fA-F]{12,})/g;

const IMAGE_EXT_META: Record<
  string,
  { mimeType: string; formatLabel: string; previewSupported: boolean }
> = {
  '.png': { mimeType: 'image/png', formatLabel: 'PNG', previewSupported: true },
  '.jpg': { mimeType: 'image/jpeg', formatLabel: 'JPEG', previewSupported: true },
  '.jpeg': { mimeType: 'image/jpeg', formatLabel: 'JPEG', previewSupported: true },
  '.gif': { mimeType: 'image/gif', formatLabel: 'GIF', previewSupported: true },
  '.webp': { mimeType: 'image/webp', formatLabel: 'WebP', previewSupported: true },
  '.bmp': { mimeType: 'image/bmp', formatLabel: 'BMP', previewSupported: true },
  '.svg': { mimeType: 'image/svg+xml', formatLabel: 'SVG', previewSupported: true },
  '.avif': { mimeType: 'image/avif', formatLabel: 'AVIF', previewSupported: true },
  '.heic': { mimeType: 'image/heic', formatLabel: 'HEIC', previewSupported: false },
  '.heif': { mimeType: 'image/heif', formatLabel: 'HEIF', previewSupported: false },
  '.tif': { mimeType: 'image/tiff', formatLabel: 'TIFF', previewSupported: false },
  '.tiff': { mimeType: 'image/tiff', formatLabel: 'TIFF', previewSupported: false },
  '.ico': { mimeType: 'image/x-icon', formatLabel: 'ICO', previewSupported: true },
};

const NON_IMAGE_MIME_BY_EXT: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.json': 'application/json',
  '.csv': 'text/csv',
  '.py': 'text/x-python',
  '.js': 'application/javascript',
  '.ts': 'application/typescript',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
};

export function isPreviewSupportedMime(mimeType: string | undefined | null): boolean {
  if (!mimeType) return false;
  const lc = mimeType.toLowerCase().split(';')[0].trim();
  return (
    lc === 'image/png' ||
    lc === 'image/jpeg' ||
    lc === 'image/jpg' ||
    lc === 'image/gif' ||
    lc === 'image/webp' ||
    lc === 'image/bmp' ||
    lc === 'image/svg+xml' ||
    lc === 'image/avif' ||
    lc === 'image/x-icon' ||
    lc === 'image/vnd.microsoft.icon'
  );
}

export function stripAssetPointerScheme(raw: string | undefined | null): string {
  if (!raw) return '';
  return String(raw)
    .trim()
    .replace(/^(file-service:\/\/|sediment:\/\/)/i, '')
    .split('?')[0]
    .split('#')[0]
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/^\/+/, '');
}

export function extractFileIdTokens(input: string | undefined | null): string[] {
  if (!input) return [];
  const cleaned = stripAssetPointerScheme(input);
  const out = new Set<string>();
  const matches = cleaned.match(FILE_ID_TOKEN_RE) || [];
  for (const m of matches) {
    out.add(m);
    // ChatGPT filenames often join file_id-sanitizedName.ext; keep both full match and pure ID prefix if present
    const prefixSplit = m.match(/^(file-[a-zA-Z0-9]+|file_[0-9a-fA-F]+)/);
    if (prefixSplit && prefixSplit[1].length >= 10) {
      out.add(prefixSplit[1]);
    }
  }
  return Array.from(out);
}

function readPngDimensions(buf: Buffer): { width?: number; height?: number } {
  if (buf.length < 24) return {};
  if (buf.toString('ascii', 12, 16) === 'IHDR') {
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    if (width > 0 && height > 0 && width < 100000 && height < 100000) {
      return { width, height };
    }
  }
  return {};
}

function readGifDimensions(buf: Buffer): { width?: number; height?: number } {
  if (buf.length < 10) return {};
  const width = buf.readUInt16LE(6);
  const height = buf.readUInt16LE(8);
  if (width > 0 && height > 0) return { width, height };
  return {};
}

function readBmpDimensions(buf: Buffer): { width?: number; height?: number } {
  if (buf.length < 26) return {};
  const dibSize = buf.readUInt32LE(14);
  if (dibSize === 12 && buf.length >= 22) {
    return { width: buf.readUInt16LE(18), height: buf.readUInt16LE(20) };
  }
  if (dibSize >= 40) {
    const width = Math.abs(buf.readInt32LE(18));
    const height = Math.abs(buf.readInt32LE(22));
    if (width > 0 && height > 0 && width < 100000 && height < 100000) {
      return { width, height };
    }
  }
  return {};
}

function readJpegDimensions(buf: Buffer): { width?: number; height?: number } {
  let offset = 2;
  while (offset + 4 < buf.length) {
    if (buf[offset] !== 0xff) break;
    const marker = buf[offset + 1];
    // Standalone markers without length
    if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      offset += 2;
      continue;
    }
    const segLen = buf.readUInt16BE(offset + 2);
    if (segLen < 2 || offset + 2 + segLen > buf.length) break;
    // SOF0..SOF3, SOF5..SOF7, SOF9..SOF11, SOF13..SOF15
    if (
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf)
    ) {
      if (offset + 9 <= buf.length) {
        const height = buf.readUInt16BE(offset + 5);
        const width = buf.readUInt16BE(offset + 7);
        if (width > 0 && height > 0) return { width, height };
      }
      break;
    }
    offset += 2 + segLen;
  }
  return {};
}

function readWebpDimensions(buf: Buffer): { width?: number; height?: number } {
  if (buf.length < 30) return {};
  const chunk = buf.toString('ascii', 12, 16);
  if (chunk === 'VP8X' && buf.length >= 30) {
    const width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
    const height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
    return { width, height };
  }
  if (chunk === 'VP8 ' && buf.length >= 30 && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
    const width = buf.readUInt16LE(26) & 0x3fff;
    const height = buf.readUInt16LE(28) & 0x3fff;
    return { width, height };
  }
  if (chunk === 'VP8L' && buf.length >= 25 && buf[20] === 0x2f) {
    const bits = buf.readUInt32LE(21);
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >> 14) & 0x3fff) + 1;
    return { width, height };
  }
  return {};
}

function looksLikeStandaloneSvg(buf: Buffer): boolean {
  const sampleLen = Math.min(buf.length, 8192);
  if (sampleLen < 10) return false;
  const head = buf.subarray(0, sampleLen);
  // Reject binary payloads containing NUL bytes
  if (head.includes(0)) return false;

  let text = head.toString('utf8').replace(/^\uFEFF/, '').trimStart();
  // Strip leading XML prologs, comments, and DOCTYPE headers cleanly
  let guard = 0;
  while (guard < 10) {
    guard++;
    if (text.startsWith('<?')) {
      const end = text.indexOf('?>');
      if (end < 0) return false;
      text = text.slice(end + 2).trimStart();
      continue;
    }
    if (text.startsWith('<!--')) {
      const end = text.indexOf('-->');
      if (end < 0) return false;
      text = text.slice(end + 3).trimStart();
      continue;
    }
    if (/^<!doctype\b/i.test(text)) {
      const end = text.indexOf('>');
      if (end < 0) return false;
      text = text.slice(end + 1).trimStart();
      continue;
    }
    break;
  }

  return /^<svg(?:\s|>|\/)/i.test(text);
}

function inspectIsoBmffImage(buf: Buffer): ImageInspectionResult | null {
  if (buf.length < 16) return null;
  if (buf.toString('ascii', 4, 8) !== 'ftyp') return null;

  const boxSize = Math.min(buf.length, buf.readUInt32BE(0));
  if (boxSize < 12) return null;

  const majorBrand = buf.toString('ascii', 8, 12).toLowerCase();
  const brands = new Set<string>([majorBrand]);
  for (let off = 16; off + 4 <= boxSize; off += 4) {
    brands.add(buf.toString('ascii', off, off + 4).toLowerCase());
  }

  if (majorBrand === 'avif' || majorBrand === 'avis' || brands.has('avif') || brands.has('avis')) {
    return {
      isImage: true,
      mimeType: 'image/avif',
      canonicalExtension: '.avif',
      formatLabel: 'AVIF',
      previewSupported: true,
      detectedBy: 'magic',
    };
  }

  const heicBrands = ['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs'];
  if (heicBrands.some((b) => brands.has(b))) {
    return {
      isImage: true,
      mimeType: 'image/heic',
      canonicalExtension: '.heic',
      formatLabel: 'HEIC',
      previewSupported: false,
      detectedBy: 'magic',
    };
  }

  if (brands.has('mif1') || brands.has('msf1') || brands.has('heif')) {
    return {
      isImage: true,
      mimeType: 'image/heif',
      canonicalExtension: '.heif',
      formatLabel: 'HEIF',
      previewSupported: false,
      detectedBy: 'magic',
    };
  }

  return null;
}

export function inspectImageBuffer(
  buf: Buffer,
  filenameHint = '',
  declaredMime?: string | null
): ImageInspectionResult {
  if (buf.length >= 8) {
    // PNG: 89 50 4E 47 0D 0A 1A 0A
    if (
      buf[0] === 0x89 &&
      buf[1] === 0x50 &&
      buf[2] === 0x4e &&
      buf[3] === 0x47 &&
      buf[4] === 0x0d &&
      buf[5] === 0x0a &&
      buf[6] === 0x1a &&
      buf[7] === 0x0a
    ) {
      return {
        isImage: true,
        mimeType: 'image/png',
        canonicalExtension: '.png',
        formatLabel: 'PNG',
        previewSupported: true,
        ...readPngDimensions(buf),
        detectedBy: 'magic',
      };
    }

    // GIF87a / GIF89a
    const gifHead = buf.toString('ascii', 0, 6);
    if (gifHead === 'GIF87a' || gifHead === 'GIF89a') {
      return {
        isImage: true,
        mimeType: 'image/gif',
        canonicalExtension: '.gif',
        formatLabel: 'GIF',
        previewSupported: true,
        ...readGifDimensions(buf),
        detectedBy: 'magic',
      };
    }

    // WebP: RIFF....WEBP
    if (
      buf.length >= 12 &&
      buf.toString('ascii', 0, 4) === 'RIFF' &&
      buf.toString('ascii', 8, 12) === 'WEBP'
    ) {
      return {
        isImage: true,
        mimeType: 'image/webp',
        canonicalExtension: '.webp',
        formatLabel: 'WebP',
        previewSupported: true,
        ...readWebpDimensions(buf),
        detectedBy: 'magic',
      };
    }

    // ISOBMFF: AVIF / HEIC / HEIF
    const iso = inspectIsoBmffImage(buf);
    if (iso) return iso;
  }

  // JPEG: FF D8 FF
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return {
      isImage: true,
      mimeType: 'image/jpeg',
      canonicalExtension: '.jpg',
      formatLabel: 'JPEG',
      previewSupported: true,
      ...readJpegDimensions(buf),
      detectedBy: 'magic',
    };
  }

  // TIFF: II*\0 (little-endian) or MM\0* (big-endian)
  if (
    buf.length >= 8 &&
    ((buf[0] === 0x49 && buf[1] === 0x49 && buf[2] === 0x2a && buf[3] === 0x00) ||
      (buf[0] === 0x4d && buf[1] === 0x4d && buf[2] === 0x00 && buf[3] === 0x2a))
  ) {
    return {
      isImage: true,
      mimeType: 'image/tiff',
      canonicalExtension: '.tiff',
      formatLabel: 'TIFF',
      previewSupported: false,
      detectedBy: 'magic',
    };
  }

  // BMP: 'BM' + valid DIB header size
  if (buf.length >= 26 && buf[0] === 0x42 && buf[1] === 0x4d) {
    const dibSize = buf.readUInt32LE(14);
    if (
      dibSize === 12 ||
      dibSize === 40 ||
      dibSize === 52 ||
      dibSize === 56 ||
      dibSize === 108 ||
      dibSize === 124
    ) {
      return {
        isImage: true,
        mimeType: 'image/bmp',
        canonicalExtension: '.bmp',
        formatLabel: 'BMP',
        previewSupported: true,
        ...readBmpDimensions(buf),
        detectedBy: 'magic',
      };
    }
  }

  // ICO / CUR: 00 00 01 00 or 00 00 02 00 + image count > 0
  if (
    buf.length >= 22 &&
    buf[0] === 0x00 &&
    buf[1] === 0x00 &&
    (buf[2] === 0x01 || buf[2] === 0x02) &&
    buf[3] === 0x00 &&
    buf.readUInt16LE(4) > 0 &&
    buf.readUInt16LE(4) < 256
  ) {
    return {
      isImage: true,
      mimeType: 'image/x-icon',
      canonicalExtension: '.ico',
      formatLabel: 'ICO',
      previewSupported: true,
      width: buf[6] === 0 ? 256 : buf[6],
      height: buf[7] === 0 ? 256 : buf[7],
      detectedBy: 'magic',
    };
  }

  // SVG XML root inspection
  if (looksLikeStandaloneSvg(buf)) {
    return {
      isImage: true,
      mimeType: 'image/svg+xml',
      canonicalExtension: '.svg',
      formatLabel: 'SVG',
      previewSupported: true,
      detectedBy: 'svg_xml',
    };
  }

  // Fallback by extension if binary wasn't recognized (e.g. empty or non-image asset)
  const ext = path.extname(filenameHint).toLowerCase();
  if (ext && IMAGE_EXT_META[ext]) {
    const meta = IMAGE_EXT_META[ext];
    return {
      isImage: true,
      mimeType: meta.mimeType,
      canonicalExtension: ext,
      formatLabel: meta.formatLabel,
      previewSupported: meta.previewSupported,
      detectedBy: 'extension',
    };
  }

  const cleanDeclared = declaredMime ? declaredMime.toLowerCase().split(';')[0].trim() : '';
  if (cleanDeclared.startsWith('image/')) {
    const fallbackExt =
      Object.entries(IMAGE_EXT_META).find(([, v]) => v.mimeType === cleanDeclared)?.[0] || '';
    return {
      isImage: true,
      mimeType: cleanDeclared,
      canonicalExtension: fallbackExt || ext || '.img',
      formatLabel: cleanDeclared.replace('image/', '').toUpperCase(),
      previewSupported: isPreviewSupportedMime(cleanDeclared),
      detectedBy: 'fallback',
    };
  }

  return {
    isImage: false,
    mimeType: cleanDeclared || NON_IMAGE_MIME_BY_EXT[ext] || 'application/octet-stream',
    canonicalExtension: ext,
    formatLabel: ext ? ext.replace(/^\./, '').toUpperCase() : 'FILE',
    previewSupported: false,
    detectedBy: 'fallback',
  };
}

function isDangerousCss(css: string): string {
  return css
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/@import[^;]*;?/gi, '')
    .replace(/expression\s*\([^)]*\)/gi, '')
    .replace(/behavior\s*:[^;"]*;?/gi, '')
    .replace(/url\s*\(\s*(['"]?)\s*(?!#)[\s\S]*?\1\s*\)/gi, 'none')
    .replace(/(?:javascript|vbscript)\s*:/gi, '');
}

function isSafeSvgHref(val: string): boolean {
  const trimmed = val.trim();
  if (!trimmed) return true;
  if (trimmed.startsWith('#')) return true;
  if (/^data:image\/(?:png|jpeg|jpg|gif|webp);base64,[a-zA-Z0-9+/=\s]+$/i.test(trimmed)) {
    return true;
  }
  return false;
}

/**
 * Removes executable scripts, inline event handlers, foreignObject/iframe/object/embed tags,
 * DOCTYPE/XXE declarations, and unsafe URIs from SVG buffers before storage or serving.
 */
export function sanitizeSvgBuffer(buf: Buffer): Buffer {
  const rawText = buf.toString('utf8').replace(/^\uFEFF/, '');
  const strippedPreamble = rawText
    .replace(/<\?xml-stylesheet[\s\S]*?\?>/gi, '')
    .replace(/<!DOCTYPE[\s\S]*?(?:\[[\s\S]*?\])?\s*>/gi, '');

  const $ = cheerio.load(strippedPreamble, { xml: true });

  // Remove executable / active container elements
  $('script, foreignObject, foreignobject, iframe, object, embed, applet, base, meta, link').remove();

  // Block SMIL animation targeting href/xlink:href or on* attributes
  $('animate, set, animateTransform, animatetransform, animateMotion, animatemotion').each((_, el) => {
    const attrName = String($(el).attr('attributeName') || $(el).attr('attributename') || '')
      .trim()
      .toLowerCase();
    if (!attrName || attrName.startsWith('on') || attrName === 'href' || attrName === 'xlink:href' || attrName === 'src') {
      $(el).remove();
    }
  });

  // Clean style tag contents
  $('style').each((_, el) => {
    const css = $(el).text();
    $(el).text(isDangerousCss(css));
  });

  // Strip event handlers and unsafe href/src/style attributes on all elements
  $('*').each((_, el) => {
    const attribs = (el as unknown as { attribs?: Record<string, string> }).attribs;
    if (!attribs) return;
    const $el = $(el);
    for (const [key, value] of Object.entries(attribs)) {
      const lk = key.toLowerCase();
      if (lk.startsWith('on')) {
        $el.removeAttr(key);
        continue;
      }
      if (lk === 'href' || lk === 'xlink:href' || lk === 'src' || lk === 'action' || lk === 'formaction') {
        if (!isSafeSvgHref(value)) {
          $el.removeAttr(key);
        }
        continue;
      }
      if (lk === 'style') {
        $el.attr(key, isDangerousCss(value));
      }
    }
  });

  const serialized = $.xml();
  return Buffer.from(serialized, 'utf8');
}

export function createAssetIndex(): AssetIndex {
  return {
    entries: [],
    byNormalizedPath: new Map(),
    byBasenameLower: new Map(),
    byFileId: new Map(),
    byConversationId: new Map(),
  };
}

export function addAssetToIndex(
  index: AssetIndex,
  entryPath: string,
  rawBuffer: Buffer,
  declaredMime?: string | null
): StoredAssetEntry {
  const normalizedPath = entryPath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
  const filename = path.basename(normalizedPath) || 'attachment';
  const ext = path.extname(filename);
  const stem = ext ? filename.slice(0, -ext.length) : filename;
  const dirSegments = normalizedPath.includes('/')
    ? normalizedPath.split('/').slice(0, -1).filter(Boolean)
    : [];

  let conversationIdHint: string | null = null;
  let messageIdHint: string | null = null;
  for (let i = 0; i < dirSegments.length; i++) {
    const seg = dirSegments[i];
    if (UUID_RE.test(seg)) {
      if (!conversationIdHint) conversationIdHint = seg.toLowerCase();
      else if (!messageIdHint) messageIdHint = seg.toLowerCase();
    } else if (/^conv[-_][a-zA-Z0-9_-]{6,}$/.test(seg) && !conversationIdHint) {
      conversationIdHint = seg.toLowerCase();
    } else if (/^msg[-_][a-zA-Z0-9_-]{6,}$/.test(seg) && !messageIdHint) {
      messageIdHint = seg.toLowerCase();
    }
  }

  const inspection = inspectImageBuffer(rawBuffer, filename, declaredMime);
  const finalData =
    inspection.isImage && inspection.mimeType === 'image/svg+xml'
      ? sanitizeSvgBuffer(rawBuffer)
      : rawBuffer;

  const fileIds = extractFileIdTokens(normalizedPath);
  const digest = crypto.createHash('sha256').update(finalData).digest('hex');

  const entry: StoredAssetEntry = {
    key: normalizedPath || filename,
    normalizedPath: normalizedPath || filename,
    filename,
    stem,
    dirSegments,
    conversationIdHint,
    messageIdHint,
    fileIds,
    data: finalData,
    sha256: digest,
    size: finalData.length,
    mimeType: inspection.mimeType,
    canonicalExtension: inspection.canonicalExtension,
    formatLabel: inspection.formatLabel,
    isImage: inspection.isImage,
    previewSupported: inspection.previewSupported,
    width: inspection.width,
    height: inspection.height,
  };

  index.entries.push(entry);
  if (entry.normalizedPath) {
    index.byNormalizedPath.set(entry.normalizedPath, entry);
    index.byNormalizedPath.set(entry.normalizedPath.toLowerCase(), entry);
  }

  const baseLower = entry.filename.toLowerCase();
  const baseArr = index.byBasenameLower.get(baseLower) || [];
  baseArr.push(entry);
  index.byBasenameLower.set(baseLower, baseArr);

  for (const fid of entry.fileIds) {
    const fidArr = index.byFileId.get(fid) || [];
    fidArr.push(entry);
    index.byFileId.set(fid, fidArr);
    const fidLower = fid.toLowerCase();
    if (fidLower !== fid) {
      const fidLowArr = index.byFileId.get(fidLower) || [];
      fidLowArr.push(entry);
      index.byFileId.set(fidLower, fidLowArr);
    }
  }

  if (entry.conversationIdHint) {
    const convArr = index.byConversationId.get(entry.conversationIdHint) || [];
    convArr.push(entry);
    index.byConversationId.set(entry.conversationIdHint, convArr);
  }

  return entry;
}

export interface AssetResolutionResult {
  entry: StoredAssetEntry | null;
  ambiguous: boolean;
  reason?: string;
}

function dedupeEntriesByContent(entries: StoredAssetEntry[]): StoredAssetEntry[] {
  const seen = new Set<string>();
  const out: StoredAssetEntry[] = [];
  for (const e of entries) {
    // Same content hash in different dirs is identical bytes; pick first cleanly
    if (!seen.has(e.sha256)) {
      seen.add(e.sha256);
      out.push(e);
    }
  }
  return out;
}

function pickUniqueOrDisambiguated(
  candidates: StoredAssetEntry[],
  att: MessageAttachment,
  context?: { conversationExternalId?: string | null; messageExternalId?: string | null }
): AssetResolutionResult {
  if (candidates.length === 0) return { entry: null, ambiguous: false };

  let pool = candidates;

  // 1. Scope by conversationExternalId if present
  const convIdLower = context?.conversationExternalId?.trim().toLowerCase() || '';
  if (convIdLower) {
    const convScoped = pool.filter(
      (e) => e.conversationIdHint === convIdLower || e.normalizedPath.toLowerCase().includes(`${convIdLower}/`)
    );
    if (convScoped.length > 0) {
      pool = convScoped;
    }
  }

  // 2. Scope by messageExternalId if present
  const msgIdLower = context?.messageExternalId?.trim().toLowerCase() || '';
  if (msgIdLower && pool.length > 1) {
    const msgScoped = pool.filter(
      (e) => e.messageIdHint === msgIdLower || e.normalizedPath.toLowerCase().includes(`${msgIdLower}/`)
    );
    if (msgScoped.length > 0) {
      pool = msgScoped;
    }
  }

  // 3. Disambiguate by exact byte size if provided
  if (pool.length > 1 && typeof att.size === 'number' && att.size > 0) {
    const sizeMatches = pool.filter((e) => e.size === att.size);
    if (sizeMatches.length > 0) {
      pool = sizeMatches;
    }
  }

  // 4. Disambiguate by MIME type if provided
  if (pool.length > 1 && att.mime_type) {
    const targetMime = att.mime_type.toLowerCase().split(';')[0].trim();
    const mimeMatches = pool.filter((e) => e.mimeType.toLowerCase() === targetMime);
    if (mimeMatches.length > 0) {
      pool = mimeMatches;
    }
  }

  const distinct = dedupeEntriesByContent(pool);
  if (distinct.length === 1) {
    return { entry: distinct[0], ambiguous: false };
  }

  return {
    entry: null,
    ambiguous: true,
    reason: `Multiple distinct asset files (${distinct.length}) matched attachment "${att.name}" without a unique path or file ID.`,
  };
}

export function resolveAssetInIndex(
  index: AssetIndex,
  att: MessageAttachment,
  context?: { conversationExternalId?: string | null; messageExternalId?: string | null }
): AssetResolutionResult {
  if (!index || index.entries.length === 0) {
    return { entry: null, ambiguous: false };
  }

  const rawPtr = stripAssetPointerScheme(att.asset_pointer);
  let decodedPtr = rawPtr;
  try {
    decodedPtr = rawPtr ? decodeURIComponent(rawPtr) : '';
  } catch {
    // ignore malformed URI sequence
  }
  const pointerBase = decodedPtr ? path.basename(decodedPtr) : '';

  const exactPathCandidates = [att.original_path, decodedPtr, rawPtr]
    .map((p) => (p ? stripAssetPointerScheme(p) : ''))
    .filter((p) => Boolean(p && p.includes('/')));

  // Tier 1: Exact relative archive path match (e.g. "conv-1/images/pic.png" or "dalle-generations/file-xyz.webp")
  for (const p of exactPathCandidates) {
    const direct = index.byNormalizedPath.get(p) || index.byNormalizedPath.get(p.toLowerCase());
    if (direct) {
      return { entry: direct, ambiguous: false };
    }
  }

  // Tier 2: Conversation-scoped path / basename / ID match
  const convIdLower = context?.conversationExternalId?.trim().toLowerCase() || '';
  const convEntries = convIdLower
    ? index.entries.filter(
        (e) => e.conversationIdHint === convIdLower || e.normalizedPath.toLowerCase().includes(`${convIdLower}/`)
      )
    : [];

  // Extract all candidate file IDs from pointer, attachment ID, and name
  const candidateFileIds = Array.from(
    new Set([
      ...extractFileIdTokens(att.asset_pointer),
      ...extractFileIdTokens(att.id),
      ...extractFileIdTokens(att.name),
    ])
  );

  // Tier 3: Match by ChatGPT File ID (`file-...` / `file_...`), even for .dat or extensionless files
  if (candidateFileIds.length > 0) {
    const idMatches: StoredAssetEntry[] = [];
    for (const fid of candidateFileIds) {
      const hits = index.byFileId.get(fid) || index.byFileId.get(fid.toLowerCase()) || [];
      for (const h of hits) idMatches.push(h);
    }
    if (idMatches.length > 0) {
      const res = pickUniqueOrDisambiguated(idMatches, att, context);
      if (res.entry || res.ambiguous) return res;
    }
  }

  // Tier 4: Match by stem === att.id or decodedPtr (for extensionless / custom IDs like "img_01.dat" matched by "img_01")
  const rawTokens = Array.from(
    new Set(
      [decodedPtr, rawPtr, pointerBase, att.id, att.name]
        .filter((s): s is string => typeof s === 'string' && s.trim().length >= 4)
        .map((s) => s.trim().toLowerCase())
    )
  );

  // Check scoped conversation entries first by filename or stem
  if (convEntries.length > 0) {
    const scopedMatches = convEntries.filter((e) => {
      const fLower = e.filename.toLowerCase();
      const sLower = e.stem.toLowerCase();
      return rawTokens.some(
        (tok) =>
          fLower === tok ||
          sLower === tok ||
          (tok.length >= 4 && fLower.endsWith(`-${tok}`)) ||
          (tok.length >= 4 && fLower.endsWith(`_${tok}`))
      );
    });
    if (scopedMatches.length > 0) {
      const res = pickUniqueOrDisambiguated(scopedMatches, att, context);
      if (res.entry || res.ambiguous) return res;
    }
  }

  // Tier 5: Exact basename match across archive (only when unambiguous!)
  const basenameCandidates = Array.from(
    new Set(
      [pointerBase, att.name]
        .filter((s): s is string => typeof s === 'string' && s.trim().length > 0 && !s.startsWith('data:'))
        .map((s) => path.basename(s).toLowerCase())
    )
  );
  for (const base of basenameCandidates) {
    const hits = index.byBasenameLower.get(base) || [];
    if (hits.length > 0) {
      const res = pickUniqueOrDisambiguated(hits, att, context);
      if (res.entry || res.ambiguous) return res;
    }
  }

  // Tier 6: Stem match (e.g. pointer "file_abc" matches "file_abc.dat" or "file_abc" matches "file_abc.png")
  for (const tok of rawTokens) {
    const tokStem = path.extname(tok) ? tok.slice(0, -path.extname(tok).length) : tok;
    if (tokStem.length < 6) continue;
    const stemHits = index.entries.filter((e) => {
      const eStem = e.stem.toLowerCase();
      return (
        eStem === tokStem ||
        e.filename.toLowerCase() === tokStem ||
        e.filename.toLowerCase().endsWith(`-${tok}`) ||
        e.filename.toLowerCase().endsWith(`_${tok}`)
      );
    });
    if (stemHits.length > 0) {
      const res = pickUniqueOrDisambiguated(stemHits, att, context);
      if (res.entry || res.ambiguous) return res;
    }
  }

  return { entry: null, ambiguous: false };
}

export function saveAssetToConversationDir(params: {
  attachmentsDir: string;
  conversationId: string;
  entry: StoredAssetEntry;
}): { filePath: string; publicUrl: string; savedFileName: string } {
  const rootResolved = path.resolve(params.attachmentsDir);
  const convDir = path.resolve(rootResolved, params.conversationId);
  if (!convDir.startsWith(rootResolved + path.sep)) {
    throw new Error('Invalid conversation attachment directory path.');
  }
  if (!fs.existsSync(convDir)) {
    fs.mkdirSync(convDir, { recursive: true });
  }

  const rawSafe = params.entry.filename.replace(/[^a-zA-Z0-9._-]/g, '_') || 'attachment';
  const parsedName = path.parse(rawSafe);
  const ext = parsedName.ext || params.entry.canonicalExtension || '';
  const baseStem = parsedName.name || 'attachment';
  let candidateName = `${baseStem}${ext}`;
  let diskPath = path.resolve(convDir, candidateName);

  // If a different file already exists at candidateName, disambiguate with short sha256 without overwriting
  if (fs.existsSync(diskPath)) {
    try {
      const existingBuf = fs.readFileSync(diskPath);
      const existingHash = crypto.createHash('sha256').update(existingBuf).digest('hex');
      if (existingHash !== params.entry.sha256) {
        candidateName = `${baseStem}-${params.entry.sha256.slice(0, 8)}${ext}`;
        diskPath = path.resolve(convDir, candidateName);
      }
    } catch {
      candidateName = `${baseStem}-${params.entry.sha256.slice(0, 8)}${ext}`;
      diskPath = path.resolve(convDir, candidateName);
    }
  }

  if (!diskPath.startsWith(convDir + path.sep)) {
    throw new Error('Invalid attachment target path.');
  }

  if (!fs.existsSync(diskPath)) {
    fs.writeFileSync(diskPath, params.entry.data);
  }

  const relFilePath = `${params.conversationId}/${candidateName}`;
  return {
    filePath: relFilePath,
    publicUrl: `/api/attachments/${relFilePath}`,
    savedFileName: candidateName,
  };
}
