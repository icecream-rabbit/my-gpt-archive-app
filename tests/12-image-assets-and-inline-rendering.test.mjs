import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import JSZip from 'jszip';

const sandboxDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'my-gpt-images-'));
process.env.MY_GPT_ARCHIVE_DATA_DIR = sandboxDataDir;

const { closeDb, getCurrentAttachmentsDir, getDb } = await import('../server/db.ts');
const { initializeProfilesAndMigrateIfNeeded } = await import('../server/profiles.ts');
const { createApiRouter } = await import('../server/routes.ts');
const { inspectImageBuffer, sanitizeSvgBuffer } = await import('../server/imageAssets.ts');

async function startTestApiServer() {
  initializeProfilesAndMigrateIfNeeded();
  const app = express();
  app.use(express.json({ limit: '25mb' }));
  app.use('/api', createApiRouter());
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return { server, baseUrl };
}

// Synthetic binary image headers for all supported formats
function makePngBytes(width = 16, height = 12, extraByte = 0x01) {
  const buf = Buffer.alloc(32);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  buf[24] = 8;
  buf[25] = 6;
  buf[31] = extraByte;
  return buf;
}

function makeJpegBytes(width = 640, height = 480) {
  return Buffer.from([
    0xff, 0xd8,
    0xff, 0xc0, 0x00, 0x11, 0x08,
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
    0xff, 0xd9,
  ]);
}

function makeGifBytes(width = 32, height = 24) {
  const buf = Buffer.alloc(14);
  buf.write('GIF89a', 0, 'ascii');
  buf.writeUInt16LE(width, 6);
  buf.writeUInt16LE(height, 8);
  buf[13] = 0x3b;
  return buf;
}

function makeWebpBytes(width = 120, height = 80) {
  const buf = Buffer.alloc(34);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(26, 4);
  buf.write('WEBP', 8, 'ascii');
  buf.write('VP8 ', 12, 'ascii');
  buf.writeUInt32LE(14, 16);
  buf[23] = 0x9d;
  buf[24] = 0x01;
  buf[25] = 0x2a;
  buf.writeUInt16LE(width, 26);
  buf.writeUInt16LE(height, 28);
  return buf;
}

function makeBmpBytes(width = 48, height = 24) {
  const buf = Buffer.alloc(54);
  buf.write('BM', 0, 'ascii');
  buf.writeUInt32LE(54, 2);
  buf.writeUInt32LE(54, 10);
  buf.writeUInt32LE(40, 14);
  buf.writeInt32LE(width, 18);
  buf.writeInt32LE(height, 22);
  buf.writeUInt16LE(1, 26);
  buf.writeUInt16LE(24, 28);
  return buf;
}

function makeIsoBmffBytes(brand) {
  const buf = Buffer.alloc(24);
  buf.writeUInt32BE(24, 0);
  buf.write('ftyp', 4, 'ascii');
  buf.write(brand, 8, 'ascii');
  buf.writeUInt32BE(0, 12);
  buf.write(brand, 16, 'ascii');
  buf.write('mif1', 20, 'ascii');
  return buf;
}

function makeTiffBytes(littleEndian = true) {
  const buf = Buffer.alloc(16);
  if (littleEndian) {
    buf[0] = 0x49; buf[1] = 0x49; buf[2] = 0x2a; buf[3] = 0x00;
  } else {
    buf[0] = 0x4d; buf[1] = 0x4d; buf[2] = 0x00; buf[3] = 0x2a;
  }
  return buf;
}

function makeIcoBytes(w = 32, h = 32) {
  const buf = Buffer.alloc(24);
  buf[2] = 0x01;
  buf.writeUInt16LE(1, 4);
  buf[6] = w;
  buf[7] = h;
  return buf;
}

test('Magic-byte signature detection handles PNG, JPEG, GIF, WebP, BMP, SVG, AVIF, HEIC, HEIF, TIFF, ICO including .dat and extensionless files', () => {
  const cases = [
    { name: 'asset.dat', buf: makePngBytes(123, 45), mime: 'image/png', preview: true, w: 123, h: 45 },
    { name: 'no_extension', buf: makeJpegBytes(800, 600), mime: 'image/jpeg', preview: true, w: 800, h: 600 },
    { name: 'anim.dat', buf: makeGifBytes(64, 32), mime: 'image/gif', preview: true, w: 64, h: 32 },
    { name: 'frame.dat', buf: makeWebpBytes(320, 180), mime: 'image/webp', preview: true, w: 320, h: 180 },
    { name: 'bitmap', buf: makeBmpBytes(40, 20), mime: 'image/bmp', preview: true, w: 40, h: 20 },
    {
      name: 'vector.dat',
      buf: Buffer.from('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><circle cx="5" cy="5" r="4"/></svg>', 'utf8'),
      mime: 'image/svg+xml',
      preview: true,
    },
    { name: 'modern.dat', buf: makeIsoBmffBytes('avif'), mime: 'image/avif', preview: true },
    { name: 'iphone_photo.dat', buf: makeIsoBmffBytes('heic'), mime: 'image/heic', preview: false },
    { name: 'hdr.dat', buf: makeIsoBmffBytes('mif1'), mime: 'image/heif', preview: false },
    { name: 'scan_le.dat', buf: makeTiffBytes(true), mime: 'image/tiff', preview: false },
    { name: 'scan_be', buf: makeTiffBytes(false), mime: 'image/tiff', preview: false },
    { name: 'favicon', buf: makeIcoBytes(48, 48), mime: 'image/x-icon', preview: true, w: 48, h: 48 },
  ];

  for (const c of cases) {
    const res = inspectImageBuffer(c.buf, c.name);
    assert.equal(res.isImage, true, `Expected ${c.name} to be detected as image`);
    assert.equal(res.mimeType, c.mime, `MIME mismatch for ${c.name}`);
    assert.equal(res.previewSupported, c.preview, `previewSupported mismatch for ${c.name}`);
    if (c.w) assert.equal(res.width, c.w);
    if (c.h) assert.equal(res.height, c.h);
  }
});

test('SVG sanitizer strips scripts, event handlers, foreignObject, DOCTYPE, and unsafe CSS/URIs while preserving valid vector geometry', () => {
  const malicious = Buffer.from(
    `<?xml version="1.0"?>
    <!DOCTYPE svg [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" onload="alert(1)">
      <style>rect { fill: blue; background: url(https://evil.example/track.png); }</style>
      <script>alert('xss')</script>
      <foreignObject width="100" height="100"><div>bad</div></foreignObject>
      <a href="javascript:alert(2)"><rect x="10" y="10" width="80" height="80" onclick="alert(3)" /></a>
      <animate attributeName="href" to="javascript:alert(4)" />
    </svg>`,
    'utf8'
  );

  const sanitized = sanitizeSvgBuffer(malicious).toString('utf8');
  assert.doesNotMatch(sanitized, /<script/i);
  assert.doesNotMatch(sanitized, /foreignObject/i);
  assert.doesNotMatch(sanitized, /<!DOCTYPE/i);
  assert.doesNotMatch(sanitized, /onload=/i);
  assert.doesNotMatch(sanitized, /onclick=/i);
  assert.doesNotMatch(sanitized, /javascript:/i);
  assert.doesNotMatch(sanitized, /evil\.example/i);
  assert.match(sanitized, /<rect\b/i);
});

test('End-to-end multi-conversation ZIP import preserves inline order, deduplicates attachments, handles .dat/HEIC/SVG safely, and avoids cross-conversation collisions', async (t) => {
  const { server, baseUrl } = await startTestApiServer();
  t.after(() => {
    closeDb();
    server.close();
  });

  const pngAlpha = makePngBytes(64, 64, 0x11);
  const pngSharedA = makePngBytes(100, 100, 0x22);
  const pngSharedB = makePngBytes(200, 200, 0x33);
  const webpDat = makeWebpBytes(300, 200);
  const dalleAvif = makeIsoBmffBytes('avif');
  const iphoneHeic = makeIsoBmffBytes('heic');
  const dirtySvg = Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(9)"><script>alert(1)</script><circle cx="20" cy="20" r="15"/></svg>',
    'utf8'
  );

  const conversationsJson = [
    {
      id: 'conv-alpha-11111111-1111-1111-1111-111111111111',
      title: 'Alpha Multi-Image Conversation',
      create_time: 1735000000,
      update_time: 1735000200,
      current_node: 'm2',
      mapping: {
        root: { id: 'root', parent: null, children: ['m1'], message: null },
        m1: {
          id: 'm1',
          parent: 'root',
          children: ['m2'],
          message: {
            id: 'm1',
            author: { role: 'user' },
            create_time: 1735000010,
            content: {
              content_type: 'multimodal_text',
              parts: [
                'First text paragraph.',
                {
                  content_type: 'image_asset_pointer',
                  asset_pointer: 'file-aaa1111111',
                  width: 64,
                  height: 64,
                },
                'Middle explanation.',
                {
                  content_type: 'image_asset_pointer',
                  asset_pointer: 'sediment://file_bbbb22223333',
                },
                'Final text.',
              ],
            },
            metadata: {
              attachments: [
                { id: 'file-aaa1111111', name: 'architecture-diagram.png', mimeType: 'image/png', size: pngAlpha.length },
                { id: 'file_bbbb22223333', name: 'raw-capture.dat', size: webpDat.length },
              ],
            },
          },
        },
        m2: {
          id: 'm2',
          parent: 'm1',
          children: [],
          message: {
            id: 'm2',
            author: { role: 'assistant' },
            create_time: 1735000020,
            content: {
              content_type: 'multimodal_text',
              parts: [
                'Here is the generated illustration, iPhone HEIC photo, SVG icon, scoped screenshot, and missing file:',
                {
                  content_type: 'image_asset_pointer',
                  asset_pointer: 'file-dalle999999',
                  metadata: { dalle: { prompt: 'Sunset over snowy mountains' } },
                },
                {
                  content_type: 'image_asset_pointer',
                  asset_pointer: 'file-heic777777',
                },
                {
                  content_type: 'image_asset_pointer',
                  asset_pointer: 'file-svg555555',
                },
                {
                  content_type: 'image_asset_pointer',
                  asset_pointer: 'file-service://screenshot.png',
                },
                {
                  content_type: 'image_asset_pointer',
                  asset_pointer: 'file-missing000000',
                },
              ],
            },
            metadata: {},
          },
        },
      },
    },
    {
      id: 'conv-beta-22222222-2222-2222-2222-222222222222',
      title: 'Beta Scoped Screenshot Conversation',
      create_time: 1735000300,
      update_time: 1735000400,
      current_node: 'b1',
      mapping: {
        root: { id: 'root', parent: null, children: ['b1'], message: null },
        b1: {
          id: 'b1',
          parent: 'root',
          children: [],
          message: {
            id: 'b1',
            author: { role: 'user' },
            create_time: 1735000310,
            content: {
              content_type: 'multimodal_text',
              parts: [{ content_type: 'image_asset_pointer', asset_pointer: 'screenshot.png' }],
            },
            metadata: {},
          },
        },
      },
    },
    {
      id: 'conv-gamma-33333333-3333-3333-3333-333333333333',
      title: 'Gamma Ambiguous Filename Collision',
      create_time: 1735000500,
      update_time: 1735000600,
      current_node: 'g1',
      mapping: {
        root: { id: 'root', parent: null, children: ['g1'], message: null },
        g1: {
          id: 'g1',
          parent: 'root',
          children: [],
          message: {
            id: 'g1',
            author: { role: 'user' },
            create_time: 1735000510,
            content: {
              content_type: 'multimodal_text',
              parts: [{ content_type: 'image_asset_pointer', asset_pointer: 'screenshot.png' }],
            },
            metadata: {},
          },
        },
      },
    },
  ];

  const zip = new JSZip();
  zip.file('conversations.json', JSON.stringify(conversationsJson));
  zip.file('file-aaa1111111-architecture-diagram.png', pngAlpha);
  zip.file('images/file_bbbb22223333.dat', webpDat);
  zip.file('dalle-generations/file-dalle999999', dalleAvif);
  zip.file('file-heic777777.heic', iphoneHeic);
  zip.file('file-svg555555.svg', dirtySvg);
  zip.file('conv-alpha-11111111-1111-1111-1111-111111111111/screenshot.png', pngSharedA);
  zip.file('conv-beta-22222222-2222-2222-2222-222222222222/screenshot.png', pngSharedB);

  const zipBuffer = await zip.generateAsync({ type: 'nodebuffer' });

  const fd = new FormData();
  fd.append('files', new Blob([zipBuffer], { type: 'application/zip' }), 'chatgpt-export.zip');

  const inspectRes = await fetch(`${baseUrl}/api/import/inspect-batch`, { method: 'POST', body: fd });
  assert.equal(inspectRes.status, 200);
  const inspected = await inspectRes.json();
  assert.equal(inspected.total_conversations, 3);

  const commitRes = await fetch(`${baseUrl}/api/import/commit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      session_id: inspected.session_id,
      decisions: inspected.items.map((item) => ({ temp_id: item.temp_id, action: 'import' })),
    }),
  });
  assert.equal(commitRes.status, 200);
  const committed = await commitRes.json();
  assert.equal(committed.imported, 3);

  const [alphaId, betaId, gammaId] = committed.conversation_ids;

  // Verify Alpha messages, deduplication, inline order, .dat WebP MIME, AVIF, HEIC, sanitized SVG, and missing attachment
  const alphaData = await (await fetch(`${baseUrl}/api/conversations/${alphaId}`)).json();
  assert.equal(alphaData.messages.length, 2);

  const m1 = alphaData.messages[0];
  assert.equal(m1.attachments.length, 2, 'image_asset_pointer + metadata.attachments must deduplicate to 2 entries');
  assert.equal(m1.attachments[0].name, 'architecture-diagram.png');
  assert.equal(m1.attachments[0].mime_type, 'image/png');
  assert.equal(m1.attachments[0].status, 'available');
  assert.equal(m1.attachments[1].mime_type, 'image/webp');
  assert.equal(m1.attachments[1].status, 'available');

  // Verify inline sequence ordering in content: text -> img1 -> text -> img2 -> text
  const idxFirst = m1.content.indexOf('First text paragraph.');
  const idxImg1 = m1.content.indexOf(m1.attachments[0].file_path);
  const idxMid = m1.content.indexOf('Middle explanation.');
  const idxImg2 = m1.content.indexOf(m1.attachments[1].file_path);
  const idxLast = m1.content.indexOf('Final text.');
  assert.ok(idxFirst >= 0 && idxFirst < idxImg1 && idxImg1 < idxMid && idxMid < idxImg2 && idxImg2 < idxLast);

  // Verify HTTP serving of .dat WebP asset preserves exact MIME and nosniff
  const datFetch = await fetch(`${baseUrl}/api/attachments/${m1.attachments[1].file_path}`);
  assert.equal(datFetch.status, 200);
  assert.equal(datFetch.headers.get('content-type'), 'image/webp');
  assert.equal(datFetch.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(Buffer.from(await datFetch.arrayBuffer()), webpDat);

  const m2 = alphaData.messages[1];
  assert.equal(m2.attachments.length, 5);
  const avifAtt = m2.attachments.find((a) => a.id.includes('dalle999999'));
  assert.equal(avifAtt.mime_type, 'image/avif');
  assert.equal(avifAtt.preview_supported, true);
  assert.equal(avifAtt.dalle_prompt, 'Sunset over snowy mountains');

  const heicAtt = m2.attachments.find((a) => a.id.includes('heic777777'));
  assert.equal(heicAtt.mime_type, 'image/heic');
  assert.equal(heicAtt.preview_supported, false);

  const svgAtt = m2.attachments.find((a) => a.id.includes('svg555555'));
  assert.equal(svgAtt.mime_type, 'image/svg+xml');
  const svgRes = await fetch(`${baseUrl}/api/attachments/${svgAtt.file_path}`);
  assert.equal(svgRes.status, 200);
  assert.match(svgRes.headers.get('content-type') || '', /^image\/svg\+xml/);
  assert.match(svgRes.headers.get('content-security-policy') || '', /sandbox/i);
  assert.equal(svgRes.headers.get('x-content-type-options'), 'nosniff');
  const servedSvgText = await svgRes.text();
  assert.doesNotMatch(servedSvgText, /<script/i);
  assert.doesNotMatch(servedSvgText, /onload=/i);
  assert.match(servedSvgText, /<circle/i);

  const screenshotAlphaAtt = m2.attachments.find((a) => a.name.includes('screenshot'));
  assert.equal(screenshotAlphaAtt.status, 'available');
  const fetchedAlphaScreen = Buffer.from(
    await (await fetch(`${baseUrl}/api/attachments/${screenshotAlphaAtt.file_path}`)).arrayBuffer()
  );
  assert.deepEqual(fetchedAlphaScreen, pngSharedA);

  const missingAtt = m2.attachments.find((a) => a.id.includes('missing000000'));
  assert.equal(missingAtt.status, 'missing');
  assert.ok(m2.content.includes('__missing_attachment__/file-missing000000'));

  // Verify Beta got Beta's screenshot
  const betaData = await (await fetch(`${baseUrl}/api/conversations/${betaId}`)).json();
  const screenshotBetaAtt = betaData.messages[0].attachments[0];
  assert.equal(screenshotBetaAtt.status, 'available');
  const fetchedBetaScreen = Buffer.from(
    await (await fetch(`${baseUrl}/api/attachments/${screenshotBetaAtt.file_path}`)).arrayBuffer()
  );
  assert.deepEqual(fetchedBetaScreen, pngSharedB);

  // Verify Gamma did NOT randomly grab Alpha or Beta's duplicate filename
  const gammaData = await (await fetch(`${baseUrl}/api/conversations/${gammaId}`)).json();
  assert.equal(gammaData.messages[0].attachments[0].status, 'missing');
  assert.equal(gammaData.messages[0].attachments[0].file_path, undefined);

  // Verify path traversal is blocked
  const traversalRes = await fetch(`${baseUrl}/api/attachments/..%2F..%2Fpackage.json`);
  assert.equal(traversalRes.status, 404);
});

test('Restore / relink images for already-imported legacy conversations preserves IDs, organization, notes, tags, and edit versions', async (t) => {
  const { server, baseUrl } = await startTestApiServer();
  t.after(() => {
    closeDb();
    server.close();
  });

  const db = getDb();
  const now = Date.now();
  const legacyConvId = 'legacy-conv-id-001';
  const legacyMsgId = 'legacy-msg-id-001';
  const localConvId = 'local-conv-id-002';
  const localMsgId = 'local-msg-id-002';

  // Create a project, tag, and two pre-existing imported conversations simulating older archive records
  db.prepare(`INSERT INTO projects (id, name, description, color, is_favorite, created_at, updated_at) VALUES (?, ?, '', '#2563eb', 0, ?, ?)`).run(
    'proj-keep-01',
    'Preserved Project',
    now,
    now
  );
  db.prepare(`INSERT INTO tags (id, name, created_at) VALUES (?, ?, ?)`).run('tag-keep-01', 'important-legacy', now);

  db.prepare(
    `INSERT INTO conversations (id, external_id, import_hash, title, source, is_external, project_id, is_favorite, is_archived, is_trashed, message_count, created_at, updated_at, imported_at, raw_json)
     VALUES (?, ?, ?, ?, 'chatgpt', 1, ?, 1, 0, 0, 1, ?, ?, ?, ?)`
  ).run(
    legacyConvId,
    'ext-legacy-chat-1',
    'hash-legacy-1',
    'Legacy Chat Needing Image Restore',
    'proj-keep-01',
    now,
    now,
    now,
    JSON.stringify({
      id: 'ext-legacy-chat-1',
      mapping: {
        n1: {
          id: 'n1',
          message: {
            id: 'ext-msg-1',
            author: { role: 'assistant' },
            content: {
              content_type: 'multimodal_text',
              parts: [
                'Look at this diagram:',
                { content_type: 'image_asset_pointer', asset_pointer: 'file-legacy777' },
              ],
            },
          },
        },
      },
    })
  );

  db.prepare(`INSERT INTO conversation_tags (conversation_id, tag_id) VALUES (?, ?)`).run(legacyConvId, 'tag-keep-01');
  db.prepare(
    `INSERT INTO notes (id, title, content, conversation_id, note_type, created_at, updated_at) VALUES (?, ?, ?, ?, 'user_note', ?, ?)`
  ).run('note-keep-01', 'Keep Note', 'Important research note', legacyConvId, now, now);

  db.prepare(
    `INSERT INTO messages (id, conversation_id, external_message_id, branch_index, is_active_branch, role, author_name, content, content_type, attachments_json, metadata_json, sequence_order, created_at, updated_at, is_edited)
     VALUES (?, ?, ?, 0, 1, 'assistant', 'ChatGPT', ?, 'multimodal_text', '[]', '{}', 0, ?, ?, 1)`
  ).run(
    legacyMsgId,
    legacyConvId,
    'ext-msg-1',
    'Look at this diagram:\n\n[Image Attachment: file-legacy777]\n\nEnd note.',
    now,
    now
  );

  // Second conversation with asset file already sitting on disk inside attachments/<localConvId>/
  db.prepare(
    `INSERT INTO conversations (id, external_id, import_hash, title, source, is_external, is_favorite, is_archived, is_trashed, message_count, created_at, updated_at, imported_at)
     VALUES (?, ?, ?, ?, 'chatgpt', 1, 0, 0, 0, 1, ?, ?, ?)`
  ).run(localConvId, 'ext-local-chat-2', 'hash-local-2', 'Local Reindex Chat', now, now, now);

  db.prepare(
    `INSERT INTO messages (id, conversation_id, external_message_id, branch_index, is_active_branch, role, author_name, content, content_type, attachments_json, metadata_json, sequence_order, created_at, updated_at, is_edited)
     VALUES (?, ?, ?, 0, 1, 'user', 'User', ?, 'multimodal_text', ?, '{}', 0, ?, ?, 0)`
  ).run(
    localMsgId,
    localConvId,
    'ext-msg-2',
    '![Local Chart](__asset__/file-local888)',
    JSON.stringify([{ id: 'file-local888', name: 'local-chart', asset_pointer: 'file-local888' }]),
    now,
    now
  );

  const localAttDir = path.join(getCurrentAttachmentsDir(), localConvId);
  fs.mkdirSync(localAttDir, { recursive: true });
  fs.writeFileSync(path.join(localAttDir, 'file-local888.png'), makePngBytes(72, 72, 0x55));

  // Scan before relink
  const preScanRes = await fetch(`${baseUrl}/api/attachments/scan`);
  assert.equal(preScanRes.status, 200);
  const preScan = await preScanRes.json();
  assert.ok(preScan.missing_attachments >= 2);
  assert.ok(preScan.legacy_placeholder_messages >= 2);

  // Upload replacement image for legacy conversation (extensionless AVIF!) + trigger local scan
  const fd = new FormData();
  fd.append('files', new Blob([makeIsoBmffBytes('avif')]), 'file-legacy777');

  const relinkRes = await fetch(`${baseUrl}/api/attachments/relink`, { method: 'POST', body: fd });
  assert.equal(relinkRes.status, 200);
  const relinkBody = await relinkRes.json();
  assert.equal(relinkBody.conversations_updated, 2);
  assert.equal(relinkBody.attachments_restored, 2);

  // Verify legacy conversation metadata, project, notes, tags, edited version backup, and inline link!
  const restoredLegacy = await (await fetch(`${baseUrl}/api/conversations/${legacyConvId}`)).json();
  assert.equal(restoredLegacy.conversation.id, legacyConvId);
  assert.equal(restoredLegacy.conversation.project_id, 'proj-keep-01');
  assert.equal(restoredLegacy.conversation.tags.length, 1);
  assert.equal(restoredLegacy.notes.length, 1);

  const restoredMsg = restoredLegacy.messages[0];
  assert.doesNotMatch(restoredMsg.content, /\[Image Attachment:/);
  assert.match(restoredMsg.content, /!\[.*?\]\(\/api\/attachments\/legacy-conv-id-001\//);
  assert.equal(restoredMsg.attachments[0].status, 'available');
  assert.equal(restoredMsg.attachments[0].mime_type, 'image/avif');

  const versionsRes = await (await fetch(`${baseUrl}/api/messages/${legacyMsgId}/versions`)).json();
  assert.equal(versionsRes.versions.length, 1);
  assert.match(versionsRes.versions[0].content, /\[Image Attachment: file-legacy777\]/);

  // Verify local conversation also resolved
  const restoredLocal = await (await fetch(`${baseUrl}/api/conversations/${localConvId}`)).json();
  assert.equal(restoredLocal.messages[0].attachments[0].status, 'available');
  assert.equal(restoredLocal.messages[0].attachments[0].mime_type, 'image/png');
  assert.match(restoredLocal.messages[0].content, /\/api\/attachments\/local-conv-id-002\//);

  // Post-scan should show 0 missing attachments and 0 legacy placeholders for both restored conversations
  const postScanLegacy = await (await fetch(`${baseUrl}/api/attachments/scan?conversationId=${legacyConvId}`)).json();
  assert.equal(postScanLegacy.missing_attachments, 0);
  assert.equal(postScanLegacy.legacy_placeholder_messages, 0);
  const postScanLocal = await (await fetch(`${baseUrl}/api/attachments/scan?conversationId=${localConvId}`)).json();
  assert.equal(postScanLocal.missing_attachments, 0);
  assert.equal(postScanLocal.legacy_placeholder_messages, 0);

  // Simulate app restart & verify persistence
  closeDb();
  const afterRestart = await (await fetch(`${baseUrl}/api/conversations/${legacyConvId}`)).json();
  assert.equal(afterRestart.messages[0].attachments[0].status, 'available');
});
