import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodePng(width, height, rgba) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.writeUInt8(8, 8);
  ihdr.writeUInt8(6, 9);
  ihdr.writeUInt8(0, 10);
  ihdr.writeUInt8(0, 11);
  ihdr.writeUInt8(0, 12);

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0;
    rgba.copy(raw, rowStart + 1, y * stride, (y + 1) * stride);
  }

  const compressed = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function blendPixel(buf, width, height, x, y, r, g, b, a) {
  if (x < 0 || x >= width || y < 0 || y >= height || a <= 0) return;
  const idx = (y * width + x) * 4;
  const srcA = a / 255;
  const dstA = buf[idx + 3] / 255;
  const outA = srcA + dstA * (1 - srcA);
  if (outA <= 0) return;
  buf[idx] = Math.round((r * srcA + buf[idx] * dstA * (1 - srcA)) / outA);
  buf[idx + 1] = Math.round((g * srcA + buf[idx + 1] * dstA * (1 - srcA)) / outA);
  buf[idx + 2] = Math.round((b * srcA + buf[idx + 2] * dstA * (1 - srcA)) / outA);
  buf[idx + 3] = Math.round(outA * 255);
}

function roundedRectDist(px, py, cx, cy, halfW, halfH, radius) {
  const dx = Math.abs(px - cx) - (halfW - radius);
  const dy = Math.abs(py - cy) - (halfH - radius);
  const qx = Math.max(dx, 0);
  const qy = Math.max(dy, 0);
  return Math.hypot(qx, qy) + Math.min(Math.max(dx, dy), 0) - radius;
}

function lerpColor(stops, t) {
  const clamped = Math.max(0, Math.min(1, t));
  for (let i = 0; i < stops.length - 1; i++) {
    const [t0, c0] = stops[i];
    const [t1, c1] = stops[i + 1];
    if (clamped >= t0 && clamped <= t1) {
      const f = t1 === t0 ? 0 : (clamped - t0) / (t1 - t0);
      return [
        Math.round(c0[0] + (c1[0] - c0[0]) * f),
        Math.round(c0[1] + (c1[1] - c0[1]) * f),
        Math.round(c0[2] + (c1[2] - c0[2]) * f),
      ];
    }
  }
  return stops[stops.length - 1][1];
}

function evalCubicBezier(p0, p1, p2, p3, t) {
  const u = 1 - t;
  const tt = t * t;
  const uu = u * u;
  const uuu = uu * u;
  const ttt = tt * t;
  return [
    uuu * p0[0] + 3 * uu * t * p1[0] + 3 * u * tt * p2[0] + ttt * p3[0],
    uuu * p0[1] + 3 * uu * t * p1[1] + 3 * u * tt * p2[1] + ttt * p3[1],
  ];
}

function buildRibbonSamples(p0, p1, p2, p3, size, count = 48) {
  const pts = [];
  for (let i = 0; i <= count; i++) {
    const t = i / count;
    const [nx, ny] = evalCubicBezier(p0, p1, p2, p3, t);
    pts.push({ x: nx * size, y: ny * size, t });
  }
  return pts;
}

function minCurveDist(px, py, pts) {
  let bestDist = Infinity;
  let bestT = 0;
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    const vx = b.x - a.x;
    const vy = b.y - a.y;
    const lenSq = vx * vx + vy * vy;
    const u = lenSq === 0 ? 0 : Math.max(0, Math.min(1, ((px - a.x) * vx + (py - a.y) * vy) / lenSq));
    const d = Math.hypot(px - (a.x + u * vx), py - (a.y + u * vy));
    if (d < bestDist) {
      bestDist = d;
      bestT = a.t + u * (b.t - a.t);
    }
  }
  return { dist: bestDist, t: bestT };
}

function renderAgyIcon(size) {
  const buf = Buffer.alloc(size * size * 4);
  const cx = size / 2;
  const cy = size / 2;
  const half = size * 0.46;
  const radius = size * 0.22;

  // #2 Levitating Ribbon control points (normalized to 64x64 viewBox)
  const leftCurve = buildRibbonSamples(
    [18.8 / 64, 50.6 / 64],
    [22.4 / 64, 37.5 / 64],
    [28.2 / 64, 21.5 / 64],
    [34.6 / 64, 14.0 / 64],
    size
  );
  const rightCurve = buildRibbonSamples(
    [30.2 / 64, 23.2 / 64],
    [35.8 / 64, 30.8 / 64],
    [41.4 / 64, 41.0 / 64],
    [45.0 / 64, 50.2 / 64],
    size
  );

  const leftStops = [
    [0, [59, 130, 246]],   // #3B82F6
    [0.55, [34, 211, 238]], // #22D3EE
    [1, [52, 211, 153]],   // #34D399
  ];
  const rightStops = [
    [0, [168, 85, 247]],   // #A855F7
    [0.55, [236, 72, 153]], // #EC4899
    [1, [245, 158, 11]],   // #F59E0B
  ];

  const dotX = (32 / 64) * size;
  const dotY = (40.5 / 64) * size;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const px = x + 0.5;
      const py = y + 0.5;
      const dBg = roundedRectDist(px, py, cx, cy, half, half, radius);
      if (dBg < 1.0) {
        const alpha = Math.max(0, Math.min(1, 0.5 - dBg));
        const g = (px + py) / (2 * size);
        // Pitch OLED dark slate squircle (#0A0B0D -> #141824)
        const r = Math.round(10 + g * 10);
        const gr = Math.round(11 + g * 13);
        const b = Math.round(13 + g * 23);
        blendPixel(buf, size, size, x, y, r, gr, b, Math.round(alpha * 255));
      }

      // Subtle outer rim highlight
      const rimDist = Math.abs(dBg + size * 0.012);
      if (rimDist < size * 0.012) {
        const rimAlpha = Math.max(0, 1 - rimDist / (size * 0.012));
        blendPixel(buf, size, size, x, y, 148, 163, 184, Math.round(rimAlpha * 48));
      }

      // Left levitating ribbon (#3B82F6 -> #22D3EE -> #34D399)
      const leftHit = minCurveDist(px, py, leftCurve);
      const leftHalfW = size * (0.056 - 0.006 * Math.abs(leftHit.t - 0.45));
      const dLeft = leftHit.dist - leftHalfW;
      if (dLeft < 1.0) {
        const a = Math.max(0, Math.min(1, 0.5 - dLeft));
        const [r, g, b] = lerpColor(leftStops, leftHit.t);
        blendPixel(buf, size, size, x, y, r, g, b, Math.round(a * 255));
      }

      // Right levitating ribbon (#A855F7 -> #EC4899 -> #F59E0B)
      const rightHit = minCurveDist(px, py, rightCurve);
      const rightHalfW = size * (0.052 - 0.005 * Math.abs(rightHit.t - 0.5));
      const dRight = rightHit.dist - rightHalfW;
      if (dRight < 1.0) {
        const a = Math.max(0, Math.min(1, 0.5 - dRight));
        const [r, g, b] = lerpColor(rightStops, rightHit.t);
        blendPixel(buf, size, size, x, y, r, g, b, Math.round(a * 240));
      }

      // Floating luminous core dot + subtle aura
      const distDot = Math.hypot(px - dotX, py - dotY);
      if (distDot < size * 0.14) {
        const glow = Math.max(0, 1 - distDot / (size * 0.14));
        blendPixel(buf, size, size, x, y, 56, 189, 248, Math.round(glow * glow * 55));
      }
      const dOuterDot = distDot - size * 0.0625;
      if (dOuterDot < 1.0) {
        const a = Math.max(0, Math.min(1, 0.5 - dOuterDot));
        blendPixel(buf, size, size, x, y, 248, 250, 252, Math.round(a * 255));
      }
      const dInnerDot = distDot - size * 0.0345;
      if (dInnerDot < 1.0) {
        const a = Math.max(0, Math.min(1, 0.5 - dInnerDot));
        blendPixel(buf, size, size, x, y, 56, 189, 248, Math.round(a * 255));
      }
    }
  }

  return encodePng(size, size, buf);
}

const targets = [
  { out: 'extension/assets/logo.png', size: 128 },
  { out: 'web/public/icon-192.png', size: 192 },
  { out: 'web/public/icon-512.png', size: 512 },
  { out: 'web/public/apple-touch-icon.png', size: 180 },
];

for (const { out, size } of targets) {
  const fullPath = path.join(rootDir, out);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, renderAgyIcon(size));
  console.log(`Generated ${out} (${size}x${size})`);
}
