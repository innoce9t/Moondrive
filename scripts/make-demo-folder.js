#!/usr/bin/env node
'use strict';

/**
 * Creates a deliberately messy folder for demonstrating AI Organize:
 * invoices, screenshots, holiday photos, recordings, installers, archives,
 * notes and a couple of duplicates, all loose in one folder with realistic
 * names and dates spread over the last two years.
 *
 *   node scripts/make-demo-folder.js ["C:\\path\\to\\Messy Downloads"]
 *
 * Default target: <Documents>/Moondrive Demo/Messy Downloads
 * Re-running recreates the folder from scratch (only if it holds the
 * .moondrive-demo marker, so it never wipes a real folder).
 *
 * Documents, images, audio and archives are real, openable files. Videos and
 * installers are placeholder bytes (they give the graph realistic sizes but
 * won't play or run).
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');

const target = path.resolve(process.argv[2] || path.join(os.homedir(), 'Documents', 'Moondrive Demo', 'Messy Downloads'));
const MARKER = '.moondrive-demo';

// ---------------------------------------------------------------------------
// Tiny file-format writers
// ---------------------------------------------------------------------------
const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** PNG with a vertical two-colour gradient (and some noise so sizes vary). */
function png(w, h, [r1, g1, b1], [r2, g2, b2], noise = 0) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    const t = y / (h - 1 || 1);
    raw[y * (w * 3 + 1)] = 0;
    for (let x = 0; x < w; x++) {
      const o = y * (w * 3 + 1) + 1 + x * 3;
      const n = noise ? Math.floor(Math.random() * noise) : 0;
      raw[o] = Math.min(255, r1 + (r2 - r1) * t + n);
      raw[o + 1] = Math.min(255, g1 + (g2 - g1) * t + n);
      raw[o + 2] = Math.min(255, b1 + (b2 - b1) * t + n);
    }
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** Mono 16-bit WAV: a few notes. */
function wav(seconds, notes) {
  const rate = 22050;
  const n = Math.floor(rate * seconds);
  const data = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) {
    const f = notes[Math.floor((i / n) * notes.length)];
    const env = Math.min(1, (i % (n / notes.length)) / 800);
    data.writeInt16LE(Math.round(Math.sin((2 * Math.PI * f * i) / rate) * 9000 * env), i * 2);
  }
  const h = Buffer.alloc(44);
  h.write('RIFF', 0);
  h.writeUInt32LE(36 + data.length, 4);
  h.write('WAVEfmt ', 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36);
  h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

/** Single-page PDF with a title and lines of text. */
function pdf(title, lines) {
  const esc = (s) => s.replace(/[\\()]/g, (c) => '\\' + c);
  let y = 760;
  const text = [`BT /F1 20 Tf 60 ${y} Td (${esc(title)}) Tj ET`]
    .concat(lines.map((l) => `BT /F1 12 Tf 60 ${(y -= 22) - 20} Td (${esc(l)}) Tj ET`))
    .join('\n');
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${Buffer.byteLength(text)} >>\nstream\n${text}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let out = '%PDF-1.4\n';
  const offs = [];
  objs.forEach((o, i) => {
    offs.push(Buffer.byteLength(out));
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out);
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  out += offs.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('');
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out);
}

/** ZIP (stored, no compression) of { name: Buffer|string }. */
function zip(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content);
    const nm = Buffer.from(name);
    const crc = crc32(data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(data.length, 18);
    lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(nm.length, 26);
    locals.push(lh, nm, data);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(data.length, 20);
    ch.writeUInt32LE(data.length, 24);
    ch.writeUInt16LE(nm.length, 28);
    ch.writeUInt32LE(offset, 42);
    centrals.push(ch, nm);
    offset += 30 + nm.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

const rtf = (title, body) => `{\\rtf1\\ansi{\\fonttbl{\\f0 Calibri;}}\\f0\\fs32\\b ${title}\\b0\\par\\fs22 ${body.join('\\par ')}\\par}`;
const filler = (mb, seed) => {
  const b = Buffer.alloc(Math.round(mb * 1024 * 1024));
  for (let i = 0; i < b.length; i += 4096) b[i] = (i * seed) & 0xff;
  return b;
};

// ---------------------------------------------------------------------------
// The mess
// ---------------------------------------------------------------------------
const DAY = 86400000;
const now = Date.now();
const ago = (days) => now - days * DAY;

const beach = png(1200, 800, [255, 196, 120], [40, 140, 200], 40);
const files = [
  // Money & admin
  ['Invoice_INV-2026-0314.pdf', pdf('Invoice INV-2026-0314', ['Northwind Web Hosting', 'Annual plan: $119.00', 'Paid by card, 14 March 2026']), 270],
  ['invoice (1).pdf', pdf('Invoice #88412', ['Contoso Electronics', 'USB-C dock: $89.99', 'Order date: 2 Feb 2026']), 310],
  ['Electricity bill Oct 2026.pdf', pdf('Electricity bill', ['Account 4410-22', 'Period: October 2026', 'Amount due: $74.20']), 40],
  ['bank-statement-2026-09.csv', 'Date,Description,Amount\n2026-09-01,Salary,3200.00\n2026-09-03,Groceries,-82.15\n2026-09-10,Rent,-1200.00\n2026-09-18,Coffee,-4.50\n', 70],
  ['tax_return_2025_FINAL.pdf', pdf('Tax return 2025', ['Summary prepared for filing', 'Refund expected: $412.00']), 230],
  ['Lease agreement - signed.pdf', pdf('Residential lease agreement', ['Term: 12 months from 1 Jan 2026', 'Signed by both parties']), 340],
  ['budget 2026.csv', 'Category,Monthly\nRent,1200\nFood,400\nTransport,120\nSavings,500\n', 300],
  // Work & study
  ['Resume_final_v3.rtf', rtf('Alex Morgan', ['Product designer', 'Experience: 6 years', 'Skills: Figma, research, prototyping']), 120],
  ['Resume_final_v3 (copy).rtf', rtf('Alex Morgan', ['Product designer', 'Experience: 6 years', 'Skills: Figma, research, prototyping']), 118],
  ['Q3 report draft.rtf', rtf('Q3 report (draft)', ['Revenue grew 12% quarter on quarter.', 'Churn is down to 2.1%.']), 75],
  ['meeting notes 12-nov.txt', 'Meeting notes - 12 Nov\n- Launch moved to January\n- Sam to send the design files\n- Follow up with legal\n', 27],
  ['project-plan.md', '# Website redesign\n\n1. Audit current pages\n2. Wireframes\n3. Build\n4. Launch\n', 55],
  ['lecture-slides-week4.pdf', pdf('Week 4: Data structures', ['Arrays and linked lists', 'Hash maps', 'Trees']), 410],
  ['todo.txt', 'buy milk\nrenew passport\ncall mum\nbook dentist\n', 3],
  ['recipe - banana bread.txt', 'Banana bread\n3 ripe bananas, 75g butter, 150g sugar, 1 egg, 190g flour, 1 tsp baking soda.\nBake 60 min at 175C.\n', 500],
  // Photos & screenshots
  ['IMG_20260714_183022.png', beach, 148],
  ['IMG_20260714_183025.png', png(1200, 800, [255, 180, 110], [30, 120, 190], 40), 148],
  ['IMG_20260715_091410.png', png(1000, 1000, [120, 200, 120], [20, 90, 40], 30), 147],
  ['IMG_20260714_183022 (1).png', beach, 140],
  ['Screenshot 2026-11-02 104512.png', png(1280, 720, [245, 245, 250], [210, 215, 230], 6), 37],
  ['Screenshot 2026-11-28 220301.png', png(1280, 720, [30, 32, 40], [60, 64, 80], 6), 11],
  ['Screenshot 2026-12-05 081955.png', png(1280, 720, [240, 248, 255], [200, 220, 240], 6), 4],
  ['wallpaper-mountains.png', png(1920, 1080, [70, 90, 160], [230, 200, 220], 20), 600],
  ['profile-pic.png', png(400, 400, [200, 150, 255], [90, 60, 160], 10), 650],
  ['logo_draft_v2.png', png(512, 512, [255, 255, 255], [61, 123, 255]), 90],
  // Audio
  ['voice memo 2026-10-03.wav', wav(4, [220, 247, 262, 247]), 67],
  ['ringtone.wav', wav(3, [523, 659, 784, 1047]), 420],
  ['podcast-intro.wav', wav(5, [196, 262, 330, 392, 330]), 210],
  // Video (placeholder bytes)
  ['VID_20260716_142233.mp4', filler(6.5, 7), 146],
  ['screen-recording-demo.mp4', filler(3.2, 11), 25],
  ['birthday party.mov', filler(8.4, 13), 380],
  // Archives & installers
  ['photos-backup-2025.zip', zip({ 'readme.txt': 'Photos from 2025', 'IMG_0001.png': png(320, 240, [200, 120, 80], [40, 60, 120], 20) }), 330],
  ['project-files.zip', zip({ 'index.html': '<h1>Hello</h1>', 'style.css': 'h1{color:navy}' }), 60],
  ['fonts-pack.zip', zip({ 'LICENSE.txt': 'Open Font License', 'fonts.txt': 'Inter, Fira Code' }), 450],
  ['VSCodeUserSetup-x64-1.95.exe', filler(4.2, 17), 35],
  ['ChromeSetup.exe', filler(1.3, 19), 520],
  ['driver_installer_v2.msi', filler(2.6, 23), 200],
  // Misc
  ['flight-booking-confirmation.pdf', pdf('Booking confirmation', ['Flight AB 1234', 'Depart 14 Jul 2026, 07:40', 'Seat 17C']), 160],
  ['wedding-invite.ics', 'BEGIN:VCALENDAR\nVERSION:2.0\nBEGIN:VEVENT\nSUMMARY:Jamie & Pat wedding\nDTSTART:20270515T140000Z\nEND:VEVENT\nEND:VCALENDAR\n', 90],
  ['settings-export.json', JSON.stringify({ theme: 'dark', language: 'en', notifications: true }, null, 2), 15],
  ['New Text Document.txt', '', 8],
  ['untitled.txt', 'remember to sort this folder...', 2],
];

function main() {
  if (fs.existsSync(target)) {
    if (!fs.existsSync(path.join(target, MARKER))) {
      console.error(`"${target}" already exists and isn't a Moondrive demo folder. Pick another path.`);
      process.exit(1);
    }
    fs.rmSync(target, { recursive: true, force: true });
  }
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(path.join(target, MARKER), 'Created by scripts/make-demo-folder.js. Safe to delete.\n');
  if (process.platform === 'win32') {
    try {
      require('child_process').execFileSync('attrib', ['+h', path.join(target, MARKER)]);
    } catch (e) {
      /* hiding is cosmetic */
    }
  }
  let bytes = 0;
  for (const [name, content, days] of files) {
    const p = path.join(target, name);
    fs.writeFileSync(p, content);
    const t = new Date(ago(days) + Math.floor(Math.random() * DAY * 0.8));
    fs.utimesSync(p, t, t);
    bytes += Buffer.byteLength(content);
  }
  console.log(`Created ${files.length} files (${(bytes / 1048576).toFixed(1)} MB) in:\n  ${target}`);
}

main();
