/**
 * scripts/gen-icons.mjs — draw the toolbar icon and write real PNG files.
 *
 * Zero dependencies: geometry is supersampled by hand and the PNG container is
 * assembled with node:zlib + a local CRC32. Re-run with `node scripts/gen-icons.mjs`.
 *
 * Mark: an ink rounded square with three paper "text lines" and one vermilion
 * dot — a page and its footnote, readable down to 16px.
 */

import { deflateSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT_DIR = join(HERE, '..', 'icons');

const INK = [0x1b, 0x17, 0x13];
const PAPER = [0xf6, 0xf2, 0xea];
const ACCENT = [0xbf, 0x3b, 0x26];

/* ── geometry helpers (16-unit design grid) ── */

function insideRoundedRect(x, y, left, top, width, height, radius) {
  if (x < left || y < top || x > left + width || y > top + height) return false;
  const r = Math.min(radius, width / 2, height / 2);
  if (x >= left + r && x <= left + width - r) return true;
  if (y >= top + r && y <= top + height - r) return true;
  const cx = x < left + r ? left + r : left + width - r;
  const cy = y < top + r ? top + r : top + height - r;
  return (x - cx) ** 2 + (y - cy) ** 2 <= r ** 2;
}

function insideCircle(x, y, cx, cy, r) {
  return (x - cx) ** 2 + (y - cy) ** 2 <= r ** 2;
}

/** Shapes are checked top-to-bottom; later matches win. */
const SHAPES = [
  {
    color: INK,
    hit: (x, y) => insideRoundedRect(x, y, 0, 0, 16, 16, 3.6),
  },
  // Heading line — shorter, a touch thicker.
  {
    color: PAPER,
    hit: (x, y) => insideRoundedRect(x, y, 3.4, 3.5, 6.4, 1.8, 0.9),
  },
  {
    color: PAPER,
    hit: (x, y) => insideRoundedRect(x, y, 3.4, 6.9, 9.2, 1.5, 0.75),
  },
  {
    color: PAPER,
    hit: (x, y) => insideRoundedRect(x, y, 3.4, 9.9, 7.4, 1.5, 0.75),
  },
  // Footnote dot in vermilion.
  {
    color: ACCENT,
    hit: (x, y) => insideCircle(x, y, 11.7, 12.1, 1.55),
  },
];

function sampleColor(px, py) {
  let rgba = [0, 0, 0, 0];
  for (const shape of SHAPES) {
    if (shape.hit(px, py)) rgba = [...shape.color, 255];
  }
  return rgba;
}

/** Render size×size RGBA with 4×4 supersampling per pixel. */
function render(size) {
  const samples = 4;
  const scale = 16 / size;
  const out = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let sy = 0; sy < samples; sy += 1) {
        for (let sx = 0; sx < samples; sx += 1) {
          const px = (x + (sx + 0.5) / samples) * scale;
          const py = (y + (sy + 0.5) / samples) * scale;
          const [cr, cg, cb, ca] = sampleColor(px, py);
          const alpha = ca / 255;
          r += cr * alpha;
          g += cg * alpha;
          b += cb * alpha;
          a += alpha;
        }
      }
      const total = samples * samples;
      const alpha = a / total;
      const idx = (y * size + x) * 4;
      if (alpha > 0) {
        // Un-premultiply so edge pixels keep their hue.
        out[idx] = Math.round(r / a);
        out[idx + 1] = Math.round(g / a);
        out[idx + 2] = Math.round(b / a);
      }
      out[idx + 3] = Math.round(alpha * 255);
    }
  }
  return out;
}

/* ── minimal PNG encoder ── */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([length, typeBuf, data, crcBuf]);
}

function encodePng(size, rgba) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = size * 4;
  const raw = Buffer.alloc((stride + 1) * size);
  for (let y = 0; y < size; y += 1) {
    raw[y * (stride + 1)] = 0; // filter: none
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, y * stride + stride);
  }

  return Buffer.concat([
    signature,
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/* ── logo.svg for in-app branding ── */

const LOGO_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" role="img" aria-label="Summarize It">
  <rect width="32" height="32" rx="7.2" fill="#1B1713"/>
  <rect x="6.8" y="7" width="12.8" height="3.6" rx="1.8" fill="#F6F2EA"/>
  <rect x="6.8" y="13.8" width="18.4" height="3" rx="1.5" fill="#F6F2EA" opacity="0.92"/>
  <rect x="6.8" y="19.8" width="14.8" height="3" rx="1.5" fill="#F6F2EA" opacity="0.86"/>
  <circle cx="23.4" cy="24.2" r="3.1" fill="#BF3B26"/>
</svg>
`;

mkdirSync(OUT_DIR, { recursive: true });

for (const size of [16, 32, 48, 128]) {
  const png = encodePng(size, render(size));
  const file = join(OUT_DIR, `icon${size}.png`);
  writeFileSync(file, png);
  console.log(`wrote ${file} (${png.length} bytes)`);
}

writeFileSync(join(OUT_DIR, 'logo.svg'), LOGO_SVG);
console.log(`wrote ${join(OUT_DIR, 'logo.svg')}`);
