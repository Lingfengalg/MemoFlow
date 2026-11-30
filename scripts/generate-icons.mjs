import { deflateSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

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
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

/**
 * Generates a crisp MemoFlow emerald-grid square RGBA PNG (32x32 / 128x128) using node:zlib.
 */
function createMemoFlowPng(size) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  const pad = Math.floor(size * 0.1);
  const radius = Math.floor(size * 0.18);

  for (let y = 0; y < size; y++) {
    const rowStart = y * (size * 4 + 1);
    raw[rowStart] = 0; // filter type None
    for (let x = 0; x < size; x++) {
      const px = rowStart + 1 + x * 4;
      const inBox = x >= pad && x < size - pad && y >= pad && y < size - pad;
      if (!inBox) {
        raw[px] = 0;
        raw[px + 1] = 0;
        raw[px + 2] = 0;
        raw[px + 3] = 0;
        continue;
      }
      // Rounded corners check
      const lx = x - pad;
      const ly = y - pad;
      const bw = size - pad * 2;
      let outside = false;
      if (lx < radius && ly < radius) outside = (radius - lx) ** 2 + (radius - ly) ** 2 > radius ** 2;
      else if (lx >= bw - radius && ly < radius) outside = (lx - (bw - radius - 1)) ** 2 + (radius - ly) ** 2 > radius ** 2;
      else if (lx < radius && ly >= bw - radius) outside = (radius - lx) ** 2 + (ly - (bw - radius - 1)) ** 2 > radius ** 2;
      else if (lx >= bw - radius && ly >= bw - radius) outside = (lx - (bw - radius - 1)) ** 2 + (ly - (bw - radius - 1)) ** 2 > radius ** 2;

      if (outside) {
        raw[px] = 0;
        raw[px + 1] = 0;
        raw[px + 2] = 0;
        raw[px + 3] = 0;
        continue;
      }

      // 2x2 Luogu-green heatmap squares inside dark slate badge
      const relX = lx / bw;
      const relY = ly / bw;
      let r = 15, g = 23, b = 42, a = 255; // slate-900 background
      if (relX > 0.16 && relX < 0.45 && relY > 0.16 && relY < 0.45) {
        r = 155; g = 233; b = 168; // L1 light emerald
      } else if (relX > 0.55 && relX < 0.84 && relY > 0.16 && relY < 0.45) {
        r = 64; g = 196; b = 99; // L2 mid emerald
      } else if (relX > 0.16 && relX < 0.45 && relY > 0.55 && relY < 0.84) {
        r = 48; g = 161; b = 78; // L3 deep emerald
      } else if (relX > 0.55 && relX < 0.84 && relY > 0.55 && relY < 0.84) {
        r = 33; g = 110; b = 57; // L4 rich emerald
      }
      raw[px] = r;
      raw[px + 1] = g;
      raw[px + 2] = b;
      raw[px + 3] = a;
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const idat = deflateSync(raw, { level: 9 });
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
}

/**
 * Wraps PNG images in a standard Windows ICO container (Vista+ PNG-in-ICO format).
 */
function createIcoFromPngs(entries) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2); // ICO type
  header.writeUInt16LE(entries.length, 4);

  let offset = 6 + entries.length * 16;
  const dirBuffers = [];
  const dataBuffers = [];

  for (const { size, png } of entries) {
    const dir = Buffer.alloc(16);
    dir[0] = size >= 256 ? 0 : size;
    dir[1] = size >= 256 ? 0 : size;
    dir[2] = 0;
    dir[3] = 0;
    dir.writeUInt16LE(1, 4); // planes
    dir.writeUInt16LE(32, 6); // bpp
    dir.writeUInt32LE(png.length, 8);
    dir.writeUInt32LE(offset, 12);
    dirBuffers.push(dir);
    dataBuffers.push(png);
    offset += png.length;
  }
  return Buffer.concat([header, ...dirBuffers, ...dataBuffers]);
}

const here = dirname(fileURLToPath(import.meta.url));
const iconsDir = resolve(here, '..', 'apps', 'desktop', 'src-tauri', 'icons');
mkdirSync(iconsDir, { recursive: true });

const png32 = createMemoFlowPng(32);
const png128 = createMemoFlowPng(128);
const ico = createIcoFromPngs([
  { size: 32, png: png32 },
  { size: 128, png: png128 },
]);

writeFileSync(resolve(iconsDir, '32x32.png'), png32);
writeFileSync(resolve(iconsDir, '128x128.png'), png128);
writeFileSync(resolve(iconsDir, 'icon.ico'), ico);
console.log(`Generated MemoFlow Tauri icons in ${iconsDir}`);
