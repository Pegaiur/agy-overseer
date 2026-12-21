// 纯 Node 22 ESM RGBA PNG 渲染器（零外部依赖，仅使用 node:zlib）

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import { computeLayout } from './layout.mjs';

const FONT_5X7 = {
  A: ['.###.', '#...#', '#...#', '#####', '#...#', '#...#', '#...#'],
  B: ['####.', '#...#', '#...#', '####.', '#...#', '#...#', '####.'],
  C: ['.####', '#....', '#....', '#....', '#....', '#....', '.####'],
  D: ['####.', '#...#', '#...#', '#...#', '#...#', '#...#', '####.'],
  E: ['#####', '#....', '#....', '####.', '#....', '#....', '#####'],
  F: ['#####', '#....', '#....', '####.', '#....', '#....', '#....'],
  G: ['.####', '#....', '#....', '#..##', '#...#', '#...#', '.####'],
  H: ['#...#', '#...#', '#...#', '#####', '#...#', '#...#', '#...#'],
  I: ['.###.', '..#..', '..#..', '..#..', '..#..', '..#..', '.###.'],
  J: ['..###', '...#.', '...#.', '...#.', '#..#.', '#..#.', '.##..'],
  K: ['#...#', '#..#.', '#.#..', '##...', '#.#..', '#..#.', '#...#'],
  L: ['#....', '#....', '#....', '#....', '#....', '#....', '#####'],
  M: ['#...#', '##.##', '#.#.#', '#.#.#', '#...#', '#...#', '#...#'],
  N: ['#...#', '##..#', '#.#.#', '#..##', '#...#', '#...#', '#...#'],
  O: ['.###.', '#...#', '#...#', '#...#', '#...#', '#...#', '.###.'],
  P: ['####.', '#...#', '#...#', '####.', '#....', '#....', '#....'],
  Q: ['.###.', '#...#', '#...#', '#...#', '#.#.#', '#..#.', '.##.#'],
  R: ['####.', '#...#', '#...#', '####.', '#.#..', '#..#.', '#...#'],
  S: ['.####', '#....', '#....', '.###.', '....#', '....#', '####.'],
  T: ['#####', '..#..', '..#..', '..#..', '..#..', '..#..', '..#..'],
  U: ['#...#', '#...#', '#...#', '#...#', '#...#', '#...#', '.###.'],
  V: ['#...#', '#...#', '#...#', '#...#', '#...#', '.#.#.', '..#..'],
  W: ['#...#', '#...#', '#...#', '#.#.#', '#.#.#', '##.##', '#...#'],
  X: ['#...#', '#...#', '.#.#.', '..#..', '.#.#.', '#...#', '#...#'],
  Y: ['#...#', '#...#', '.#.#.', '..#..', '..#..', '..#..', '..#..'],
  Z: ['#####', '....#', '...#.', '..#..', '.#...', '#....', '#####'],
  '0': ['.###.', '#..##', '#.#.#', '#.#.#', '##..#', '#...#', '.###.'],
  '1': ['..#..', '.##..', '..#..', '..#..', '..#..', '..#..', '.###.'],
  '2': ['.###.', '#...#', '....#', '..##.', '.#...', '#....', '#####'],
  '3': ['####.', '....#', '....#', '.###.', '....#', '....#', '####.'],
  '4': ['#...#', '#...#', '#...#', '#####', '....#', '....#', '....#'],
  '5': ['#####', '#....', '#....', '####.', '....#', '....#', '####.'],
  '6': ['.###.', '#....', '#....', '####.', '#...#', '#...#', '.###.'],
  '7': ['#####', '....#', '...#.', '..#..', '.#...', '.#...', '.#...'],
  '8': ['.###.', '#...#', '#...#', '.###.', '#...#', '#...#', '.###.'],
  '9': ['.###.', '#...#', '#...#', '.####', '....#', '....#', '.###.'],
  '.': ['.....', '.....', '.....', '.....', '.....', '..#..', '..#..'],
  '/': ['....#', '....#', '...#.', '..#..', '.#...', '#....', '#....'],
  ':': ['.....', '..#..', '..#..', '.....', '..#..', '..#..', '.....'],
  '-': ['.....', '.....', '.....', '#####', '.....', '.....', '.....'],
  ' ': ['.....', '.....', '.....', '.....', '.....', '.....', '.....'],
};

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type, data) {
  const typeBytes = Buffer.from(type, 'ascii');
  const len = data.length;
  const chunk = Buffer.allocUnsafe(12 + len);
  chunk.writeUInt32BE(len, 0);
  typeBytes.copy(chunk, 4);
  data.copy(chunk, 8);
  const crc = crc32(chunk.subarray(4, 8 + len));
  chunk.writeUInt32BE(crc, 8 + len);
  return chunk;
}

function encodeRgbaPng(width, height, pixels) {
  const stride = width * 4;
  const raw = Buffer.allocUnsafe((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0;
    Buffer.from(pixels.buffer, pixels.byteOffset + y * stride, stride).copy(raw, rowStart + 1);
  }

  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // 位深 8
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const compressed = deflateSync(raw, { level: 6 });
  return Buffer.concat([
    signature,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', compressed),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

function parseHexRgba(hex, alpha = 255) {
  const normalized = hex.startsWith('#') ? hex.slice(1) : hex;
  const r = Number.parseInt(normalized.slice(0, 2), 16);
  const g = Number.parseInt(normalized.slice(2, 4), 16);
  const b = Number.parseInt(normalized.slice(4, 6), 16);
  return [r, g, b, alpha];
}

function fillRect(pixels, width, height, x, y, rw, rh, rgba) {
  const x0 = Math.max(0, Math.floor(x));
  const y0 = Math.max(0, Math.floor(y));
  const x1 = Math.min(width, Math.floor(x + rw));
  const y1 = Math.min(height, Math.floor(y + rh));
  const [r, g, b, a] = rgba;

  for (let py = y0; py < y1; py += 1) {
    let offset = (py * width + x0) * 4;
    for (let px = x0; px < x1; px += 1) {
      pixels[offset] = r;
      pixels[offset + 1] = g;
      pixels[offset + 2] = b;
      pixels[offset + 3] = a;
      offset += 4;
    }
  }
}

function strokeRect(pixels, width, height, x, y, rw, rh, thickness, rgba) {
  fillRect(pixels, width, height, x, y, rw, thickness, rgba);
  fillRect(pixels, width, height, x, y + rh - thickness, rw, thickness, rgba);
  fillRect(pixels, width, height, x, y, thickness, rh, rgba);
  fillRect(pixels, width, height, x + rw - thickness, y, thickness, rh, rgba);
}

function drawText(pixels, width, height, text, x, y, scale, rgba) {
  const upper = text.toUpperCase();
  let cursorX = Math.floor(x);
  const step = 6 * scale;

  for (const ch of upper) {
    const glyph = FONT_5X7[ch] ?? FONT_5X7[' '];
    for (let row = 0; row < 7; row += 1) {
      const pattern = glyph[row];
      for (let col = 0; col < 5; col += 1) {
        if (pattern[col] === '#') {
          fillRect(
            pixels,
            width,
            height,
            cursorX + col * scale,
            y + row * scale,
            scale,
            scale,
            rgba,
          );
        }
      }
    }
    cursorX += step;
  }
}

function measureTextWidth(text, scale) {
  if (text.length === 0) return 0;
  return text.length * 6 * scale - scale;
}

function loadThemeFromDisk() {
  const themePath = new URL('./theme.json', import.meta.url);
  return JSON.parse(readFileSync(themePath, 'utf8'));
}

/**
 * 按当前布局与主题配置在内存中渲染 640×320 RGBA PNG 缓冲。
 */
export function renderPanelPngBuffer(state = 'nominal') {
  const theme = loadThemeFromDisk();
  const layout = computeLayout(state, theme);
  const { width, height } = layout.viewport;
  const pixels = new Uint8Array(width * height * 4);

  // 背景底色
  fillRect(pixels, width, height, 0, 0, width, height, parseHexRgba(layout.background));

  // 顶部状态栏
  const { header } = layout;
  fillRect(pixels, width, height, header.x, header.y, header.width, header.height, parseHexRgba(header.background));
  fillRect(pixels, width, height, header.x, header.height - 2, header.width, 2, parseHexRgba(header.borderBottom));
  drawText(
    pixels,
    width,
    height,
    header.title.text,
    header.title.x,
    header.title.y,
    2,
    parseHexRgba(header.title.color),
  );

  // 右上角状态胶囊
  const { pill } = header;
  fillRect(pixels, width, height, pill.x, pill.y, pill.width, pill.height, parseHexRgba(pill.color));
  strokeRect(pixels, width, height, pill.x, pill.y, pill.width, pill.height, 1, [255, 255, 255, 255]);
  const pillTextWidth = measureTextWidth(pill.text, 2);
  const pillTextX = pill.x + Math.floor((pill.width - pillTextWidth) / 2);
  const pillTextY = pill.y + Math.floor((pill.height - 14) / 2);
  drawText(pixels, width, height, pill.text, pillTextX, pillTextY, 2, parseHexRgba(pill.textColor));

  // 双指标卡片
  for (const card of layout.cards) {
    // 外描边保证相邻或重叠边界清晰可辨
    strokeRect(pixels, width, height, card.x - 2, card.y - 2, card.width + 4, card.height + 4, 2, parseHexRgba(card.outline));
    fillRect(pixels, width, height, card.x, card.y, card.width, card.height, parseHexRgba(card.fill));
    strokeRect(pixels, width, height, card.x, card.y, card.width, card.height, 2, parseHexRgba(card.border));
    fillRect(pixels, width, height, card.x + 2, card.y + 2, card.width - 4, 8, parseHexRgba(card.accentColor));

    drawText(pixels, width, height, card.title, card.x + 20, card.y + 28, 2, parseHexRgba(card.titleColor));
    drawText(pixels, width, height, card.value, card.x + 20, card.y + 68, 4, parseHexRgba(card.valueColor));

    // 遥测进度条与子标签
    const barX = card.x + 20;
    const barY = card.y + 128;
    const barWidth = card.width - 40;
    fillRect(pixels, width, height, barX, barY, barWidth, 12, parseHexRgba(layout.background));
    const ratio = card.id === 'power' ? 0.78 : 0.64;
    fillRect(pixels, width, height, barX, barY, Math.floor(barWidth * ratio), 12, parseHexRgba(card.accentColor));
    drawText(pixels, width, height, card.unitLabel, card.x + 20, card.y + 162, 2, parseHexRgba(card.accentColor));
  }

  return encodeRgbaPng(width, height, pixels);
}

function parseCliArgs(argv) {
  let outPath = null;
  let state = 'nominal';

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--out') {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) {
        throw new Error('参数 --out 缺少输出文件路径');
      }
      outPath = value;
      i += 1;
    } else if (arg === '--state') {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) {
        throw new Error('参数 --state 缺少状态名称');
      }
      state = value;
      i += 1;
    } else {
      throw new Error(`未知参数: ${arg}`);
    }
  }

  return { outPath, state };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const { outPath, state } = parseCliArgs(process.argv.slice(2));
  const defaultOut = path.join(path.dirname(fileURLToPath(import.meta.url)), 'preview.png');
  const resolvedOut = path.resolve(outPath ?? defaultOut);
  const pngBuffer = renderPanelPngBuffer(state);
  mkdirSync(path.dirname(resolvedOut), { recursive: true });
  writeFileSync(resolvedOut, pngBuffer);
  console.log(`已输出 PNG (${pngBuffer.length} bytes): ${resolvedOut}`);
}
