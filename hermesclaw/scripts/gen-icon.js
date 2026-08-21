const fs = require('fs');
const path = require('path');

const SIZES = [16, 24, 32, 48, 64, 128, 256];

function clamp01(v) {
  return Math.max(0, Math.min(1, v));
}

function mix(a, b, t) {
  return a + (b - a) * t;
}

function roundedRectSDF(x, y, half, r) {
  const qx = Math.abs(x) - (half - r);
  const qy = Math.abs(y) - (half - r);
  return Math.min(Math.max(qx, qy), 0) + Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) - r;
}

function segDist(px, py, ax, ay, bx, by) {
  const abx = bx - ax;
  const aby = by - ay;
  const t = clamp01(((px - ax) * abx + (py - ay) * aby) / (abx * abx + aby * aby));
  return Math.hypot(px - (ax + abx * t), py - (ay + aby * t));
}

function sample(u, v) {
  const x = u * 2 - 1;
  const y = v * 2 - 1;
  const tile = 1 - clamp01(-roundedRectSDF(x, y, 1, 0.42) / 0.045);
  if (tile <= 0) return [0, 0, 0, 0];
  const bgT = clamp01((v - 0.1) / 0.8);
  let r = mix(11, 20, bgT);
  let g = mix(16, 30, bgT);
  let b = mix(28, 52, bgT);
  const ringR = 0.66;
  const ringDist = Math.abs(Math.hypot(x, y) - ringR);
  const ring = 1 - clamp01((ringDist - 0.028) / 0.05);
  const grad = clamp01((x + y + 2) / 4);
  if (ring > 0) {
    const ar = Math.round(mix(96, 167, grad));
    const ag = Math.round(mix(211, 139, grad));
    const ab = Math.round(mix(238, 250, grad));
    r = mix(r, ar, ring);
    g = mix(g, ag, ring);
    b = mix(b, ab, ring);
  }
  const slashes = [
    [-0.42, 0.34, 0.06, -0.34],
    [-0.12, 0.4, 0.36, -0.28],
    [0.18, 0.34, 0.6, -0.34],
  ];
  for (const s of slashes) {
    const d = segDist(x, y, s[0], s[1], s[2], s[3]);
    const line = 1 - clamp01((d - 0.035) / 0.05);
    if (line > 0) {
      r = mix(r, 240, line);
      g = mix(g, 249, line);
      b = mix(b, 255, line);
    }
  }
  return [Math.round(r), Math.round(g), Math.round(b), Math.round(tile * 255)];
}

function render(size) {
  const buf = Buffer.alloc(size * size * 4);
  const ss = 2;
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const [cr, cg, cb, ca] = sample((px + (sx + 0.5) / ss) / size, (py + (sy + 0.5) / ss) / size);
          r += cr * ca;
          g += cg * ca;
          b += cb * ca;
          a += ca;
        }
      }
      const o = (py * size + px) * 4;
      if (a > 0) {
        buf[o] = Math.round(r / a);
        buf[o + 1] = Math.round(g / a);
        buf[o + 2] = Math.round(b / a);
        buf[o + 3] = Math.round(a / (ss * ss));
      }
    }
  }
  return buf;
}

function buildIco() {
  const images = new Map();
  for (const size of SIZES) images.set(size, render(size));

  const headerSize = 6 + 16 * SIZES.length;
  let offset = headerSize;
  const entries = [];
  const blobs = [];
  for (const size of SIZES) {
    const px = images.get(size);
    const maskRow = ((size + 31) >> 5) << 2;
    const maskSize = maskRow * size;
    const bmp = Buffer.alloc(40 + px.length + maskSize);
    bmp.writeUInt32LE(40, 0);
    bmp.writeInt32LE(size, 4);
    bmp.writeInt32LE(size * 2, 8);
    bmp.writeUInt16LE(1, 12);
    bmp.writeUInt16LE(32, 14);
    bmp.writeUInt32LE(px.length + maskSize, 20);
    for (let y = 0; y < size; y++) {
      const srcRow = (size - 1 - y) * size * 4;
      const dstRow = 40 + y * size * 4;
      for (let x = 0; x < size; x++) {
        bmp[dstRow + x * 4] = px[srcRow + x * 4 + 2];
        bmp[dstRow + x * 4 + 1] = px[srcRow + x * 4 + 1];
        bmp[dstRow + x * 4 + 2] = px[srcRow + x * 4];
        bmp[dstRow + x * 4 + 3] = px[srcRow + x * 4 + 3];
      }
    }
    entries.push({ size, bytes: bmp.length, offset });
    blobs.push(bmp);
    offset += bmp.length;
  }

  const out = Buffer.alloc(offset);
  out.writeUInt16LE(0, 0);
  out.writeUInt16LE(1, 2);
  out.writeUInt16LE(SIZES.length, 4);
  entries.forEach((e, i) => {
    const o = 6 + i * 16;
    out[o] = e.size === 256 ? 0 : e.size;
    out[o + 1] = e.size === 256 ? 0 : e.size;
    out.writeUInt16LE(1, o + 4);
    out.writeUInt16LE(32, o + 6);
    out.writeUInt32LE(e.bytes, o + 8);
    out.writeUInt32LE(e.offset, o + 12);
  });
  let pos = headerSize;
  for (const blob of blobs) {
    blob.copy(out, pos);
    pos += blob.length;
  }
  return out;
}

const dest = path.join(__dirname, '..', 'build', 'icon.ico');
fs.mkdirSync(path.dirname(dest), { recursive: true });
fs.writeFileSync(dest, buildIco());
console.log(`Wrote ${dest} (${fs.statSync(dest).size} bytes)`);
