// Generates src-tauri/icons/app-icon.png — 512x512 RGBA source icon for `pnpm tauri icon`.
// Indigo rounded badge with a subtle white book/V emblem. No external deps.
import { deflateSync } from 'node:zlib';
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const SIZE = 512;
const SS = 3; // supersampling factor per axis

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);

function sdRoundedBox(px, py, hx, hy, r) {
  const qx = Math.abs(px) - hx + r;
  const qy = Math.abs(py) - hy + r;
  const ox = Math.max(qx, 0);
  const oy = Math.max(qy, 0);
  return Math.hypot(ox, oy) + Math.min(Math.max(qx, qy), 0) - r;
}

function sdSegment(px, py, ax, ay, bx, by, r) {
  const pax = px - ax;
  const pay = py - ay;
  const bax = bx - ax;
  const bay = by - ay;
  const h = clamp((pax * bax + pay * bay) / (bax * bax + bay * bay), 0, 1);
  return Math.hypot(pax - bax * h, pay - bay * h) - r;
}

// Analytic coverage: 1 inside, 0 outside, 1px falloff.
const cov = (d) => clamp(0.5 - d, 0, 1);

// Geometry (emblem space: origin at badge centre, y down)
const BADGE_HALF = 232;
const BADGE_RADIUS = 104;

const ARM_R = 17;
const V_LEFT = [-116, -78];
const V_MID = [0, 62];
const V_RIGHT = [116, -78];

const BASE_R = 6;
const BASE_Y = 116;
const BASE_HALF = 78;

// Indigo gradient stops
const C_TOP = [0x63, 0x66, 0xf1]; // indigo-500
const C_BOT = [0x43, 0x38, 0xca]; // indigo-700
const EMBLEM = [0xf8, 0xfa, 0xfc]; // slate-50

function sampleAt(px, py) {
  // px, py in [-SIZE/2, SIZE/2], y down. Returns [r,g,b,a] in 0..255.
  let r = 0;
  let g = 0;
  let b = 0;
  let a = 0;

  const dBadge = sdRoundedBox(px, py, BADGE_HALF, BADGE_HALF, BADGE_RADIUS);
  const cBadge = cov(dBadge);
  if (cBadge > 0) {
    // diagonal gradient
    const t = clamp(
      ((px + BADGE_HALF) / (2 * BADGE_HALF)) * 0.5 + ((py + BADGE_HALF) / (2 * BADGE_HALF)) * 0.5,
      0,
      1
    );
    let br = C_TOP[0] + (C_BOT[0] - C_TOP[0]) * t;
    let bg = C_TOP[1] + (C_BOT[1] - C_TOP[1]) * t;
    let bb = C_TOP[2] + (C_BOT[2] - C_TOP[2]) * t;

    // subtle top-edge sheen for depth
    const sheen = clamp((-py - 40) / 200, 0, 1) * 0.1;
    br = br + (255 - br) * sheen;
    bg = bg + (255 - bg) * sheen;
    bb = bb + (255 - bb) * sheen;

    r = br * cBadge;
    g = bg * cBadge;
    b = bb * cBadge;
    a = cBadge;

    // emblem: V arms
    const dv = Math.min(
      sdSegment(px, py, V_LEFT[0], V_LEFT[1], V_MID[0], V_MID[1], ARM_R),
      sdSegment(px, py, V_MID[0], V_MID[1], V_RIGHT[0], V_RIGHT[1], ARM_R)
    );
    const cV = cov(dv);
    // emblem: book base bar
    const db = sdSegment(px, py, -BASE_HALF, BASE_Y, BASE_HALF, BASE_Y, BASE_R);
    const cB = cov(db);

    const cE = Math.max(cV, cB * 0.92);
    if (cE > 0) {
      r = r + (EMBLEM[0] - r) * cE;
      g = g + (EMBLEM[1] - g) * cE;
      b = b + (EMBLEM[2] - b) * cE;
    }
  }

  return [r, g, b, a * 255];
}

// ---- render with supersampling ----
const raw = Buffer.alloc(SIZE * SIZE * 4);
const step = 1 / SS;
for (let y = 0; y < SIZE; y++) {
  for (let x = 0; x < SIZE; x++) {
    let ar = 0;
    let ag = 0;
    let ab = 0;
    let aa = 0;
    for (let sy = 0; sy < SS; sy++) {
      for (let sx = 0; sx < SS; sx++) {
        const px = x - SIZE / 2 + (sx + 0.5) * step;
        const py = y - SIZE / 2 + (sy + 0.5) * step;
        const [r, g, b, a] = sampleAt(px, py);
        const an = a / 255;
        ar += r * an;
        ag += g * an;
        ab += b * an;
        aa += an;
      }
    }
    const n = SS * SS;
    const outA = aa / n;
    const o = (y * SIZE + x) * 4;
    if (outA > 0) {
      raw[o] = Math.round(clamp(ar / aa, 0, 255));
      raw[o + 1] = Math.round(clamp(ag / aa, 0, 255));
      raw[o + 2] = Math.round(clamp(ab / aa, 0, 255));
      raw[o + 3] = Math.round(clamp(outA * 255, 0, 255));
    }
  }
}

// ---- PNG encode (RGBA8) ----
const crcTable = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(SIZE, 0);
ihdr.writeUInt32BE(SIZE, 4);
ihdr[8] = 8; // bit depth
ihdr[9] = 6; // RGBA
ihdr[10] = 0;
ihdr[11] = 0;
ihdr[12] = 0;

const stride = SIZE * 4;
const filtered = Buffer.alloc((stride + 1) * SIZE);
for (let y = 0; y < SIZE; y++) {
  filtered[y * (stride + 1)] = 0; // filter: none
  raw.copy(filtered, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
}

const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk('IHDR', ihdr),
  chunk('IDAT', deflateSync(filtered, { level: 9 })),
  chunk('IEND', Buffer.alloc(0)),
]);

const out = resolve('src-tauri/icons/app-icon.png');
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, png);
console.log(`wrote ${out} (${SIZE}x${SIZE} RGBA, ${png.length} bytes)`);
