/**
 * 纯 JS 零依赖标准 QR Code 编码器（Byte 模式 + 纠错等级 L + Version 1–4）。
 *
 * 用于本地生成 gptgod 网页授权二维码（如 `https://gptgod.online/qr?c=XXXXXXXX`），
 * 不依赖任何第三方 npm 包，且可直接输出紧凑 SVG `<path>` 供客户端内联渲染，
 * 避免依赖外部图片或触发浏览器 CSP 限制。
 */

const VERSIONS_L = [
  { version: 1, size: 21, maxBytes: 17, dataCodewords: 19, ecCodewords: 7, remainderBits: 0, align: [] },
  { version: 2, size: 25, maxBytes: 32, dataCodewords: 34, ecCodewords: 10, remainderBits: 7, align: [6, 18] },
  { version: 3, size: 29, maxBytes: 53, dataCodewords: 55, ecCodewords: 15, remainderBits: 7, align: [6, 22] },
  { version: 4, size: 33, maxBytes: 78, dataCodewords: 80, ecCodewords: 20, remainderBits: 7, align: [6, 26] },
];

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
})();

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(ecLen) {
  let gen = [1];
  for (let i = 0; i < ecLen; i++) {
    const next = new Array(gen.length + 1).fill(0);
    const factor = GF_EXP[i];
    for (let j = 0; j < gen.length; j++) {
      next[j] ^= gen[j];
      next[j + 1] ^= gfMul(gen[j], factor);
    }
    gen = next;
  }
  return gen;
}

function rsEncode(data, ecLen) {
  const gen = rsGeneratorPoly(ecLen);
  const buf = new Uint8Array(data.length + ecLen);
  buf.set(data);
  for (let i = 0; i < data.length; i++) {
    const coef = buf[i];
    if (coef === 0) continue;
    for (let j = 1; j < gen.length; j++) {
      buf[i + j] ^= gfMul(gen[j], coef);
    }
  }
  return buf.slice(data.length);
}

function pushBits(bits, value, len) {
  for (let i = len - 1; i >= 0; i--) {
    bits.push((value >>> i) & 1);
  }
}

function buildBitStream(bytes, spec) {
  const bits = [];
  // Byte 模式指示符 0100 + 8 位字节长度（Version 1–9）
  pushBits(bits, 0b0100, 4);
  pushBits(bits, bytes.length, 8);
  for (const b of bytes) pushBits(bits, b, 8);

  const capacityBits = spec.dataCodewords * 8;
  const terminatorLen = Math.min(4, capacityBits - bits.length);
  pushBits(bits, 0, terminatorLen);
  while (bits.length % 8 !== 0) bits.push(0);

  const padBytes = [0xec, 0x11];
  let padIdx = 0;
  while (bits.length < capacityBits) {
    pushBits(bits, padBytes[padIdx & 1], 8);
    padIdx++;
  }

  const data = new Uint8Array(spec.dataCodewords);
  for (let i = 0; i < spec.dataCodewords; i++) {
    let val = 0;
    for (let b = 0; b < 8; b++) val = (val << 1) | bits[i * 8 + b];
    data[i] = val;
  }

  const ec = rsEncode(data, spec.ecCodewords);
  const allBits = [];
  for (const b of data) pushBits(allBits, b, 8);
  for (const b of ec) pushBits(allBits, b, 8);
  for (let i = 0; i < spec.remainderBits; i++) allBits.push(0);
  return allBits;
}

function createGrid(size, fill) {
  return Array.from({ length: size }, () => Array(size).fill(fill));
}

function placeFinder(grid, reserved, row, col) {
  const size = grid.length;
  for (let dr = -1; dr <= 7; dr++) {
    for (let dc = -1; dc <= 7; dc++) {
      const r = row + dr;
      const c = col + dc;
      if (r < 0 || r >= size || c < 0 || c >= size) continue;
      const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
      const onRing = inOuter && (dr === 0 || dr === 6 || dc === 0 || dc === 6);
      const inCenter = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
      grid[r][c] = onRing || inCenter;
      reserved[r][c] = true;
    }
  }
}

function placeAlignment(grid, reserved, centerR, centerC) {
  for (let dr = -2; dr <= 2; dr++) {
    for (let dc = -2; dc <= 2; dc++) {
      const r = centerR + dr;
      const c = centerC + dc;
      if (reserved[r][c]) return; // 与定位符重叠时跳过整块
    }
  }
  for (let dr = -2; dr <= 2; dr++) {
    for (let dc = -2; dc <= 2; dc++) {
      const r = centerR + dr;
      const c = centerC + dc;
      grid[r][c] = Math.abs(dr) === 2 || Math.abs(dc) === 2 || (dr === 0 && dc === 0);
      reserved[r][c] = true;
    }
  }
}

function placeTimingAndDark(grid, reserved, version) {
  const size = grid.length;
  for (let i = 8; i < size - 8; i++) {
    const dark = i % 2 === 0;
    if (!reserved[6][i]) {
      grid[6][i] = dark;
      reserved[6][i] = true;
    }
    if (!reserved[i][6]) {
      grid[i][6] = dark;
      reserved[i][6] = true;
    }
  }
  // 固定深色模块 (4 * V + 9, 8)
  grid[4 * version + 9][8] = true;
  reserved[4 * version + 9][8] = true;
}

function reserveFormatAreas(reserved) {
  const size = reserved.length;
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      reserved[8][i] = true;
      reserved[i][8] = true;
    }
  }
  for (let i = size - 8; i < size; i++) {
    reserved[8][i] = true;
  }
  for (let i = size - 7; i < size; i++) {
    reserved[i][8] = true;
  }
}

function computeFormatBits(maskPattern) {
  // 纠错等级 L 对应 2 位前缀 01
  const data5 = (0b01 << 3) | (maskPattern & 0x7);
  let v = data5 << 10;
  for (let bit = 14; bit >= 10; bit--) {
    if ((v >>> bit) & 1) v ^= 0x537 << (bit - 10);
  }
  return ((data5 << 10) | v) ^ 0x5412;
}

function writeFormatInfo(grid, maskPattern) {
  const size = grid.length;
  const fmt = computeFormatBits(maskPattern);
  const bit = (idx) => Boolean((fmt >>> idx) & 1);

  // 第一份：左上定位符外围
  const tlCols = [0, 1, 2, 3, 4, 5, 7, 8];
  for (let i = 0; i < 8; i++) grid[8][tlCols[i]] = bit(14 - i);
  const tlRows = [7, 5, 4, 3, 2, 1, 0];
  for (let i = 0; i < 7; i++) grid[tlRows[i]][8] = bit(6 - i);

  // 第二份：左下 + 右上定位符旁
  for (let i = 0; i < 7; i++) grid[size - 1 - i][8] = bit(14 - i);
  for (let i = 0; i < 8; i++) grid[8][size - 8 + i] = bit(7 - i);
}

const MASK_FNS = [
  (r, c) => (r + c) % 2 === 0,
  (r) => r % 2 === 0,
  (_r, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
];

function placeDataBits(grid, reserved, allBits) {
  const size = grid.length;
  let bitIdx = 0;
  let dir = -1;
  for (let rightCol = size - 1; rightCol > 0; rightCol -= 2) {
    if (rightCol === 6) rightCol--; // 跳过第 6 列垂直定位时序线
    for (let step = 0; step < size; step++) {
      const r = dir === -1 ? size - 1 - step : step;
      for (const c of [rightCol, rightCol - 1]) {
        if (reserved[r][c]) continue;
        grid[r][c] = bitIdx < allBits.length ? Boolean(allBits[bitIdx++]) : false;
      }
    }
    dir = -dir;
  }
}

function penaltyScore(grid) {
  const n = grid.length;
  let score = 0;

  // N1：同行或同列连续 >=5 个同色模块
  for (let r = 0; r < n; r++) {
    let runColor = grid[r][0];
    let runLen = 1;
    for (let c = 1; c < n; c++) {
      if (grid[r][c] === runColor) {
        runLen++;
      } else {
        if (runLen >= 5) score += 3 + (runLen - 5);
        runColor = grid[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) score += 3 + (runLen - 5);
  }
  for (let c = 0; c < n; c++) {
    let runColor = grid[0][c];
    let runLen = 1;
    for (let r = 1; r < n; r++) {
      if (grid[r][c] === runColor) {
        runLen++;
      } else {
        if (runLen >= 5) score += 3 + (runLen - 5);
        runColor = grid[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) score += 3 + (runLen - 5);
  }

  // N2：2x2 同色块
  for (let r = 0; r < n - 1; r++) {
    for (let c = 0; c < n - 1; c++) {
      const v = grid[r][c];
      if (grid[r][c + 1] === v && grid[r + 1][c] === v && grid[r + 1][c + 1] === v) {
        score += 3;
      }
    }
  }

  // N3：类似 Finder 的 1:1:3:1:1 + 4 白比例（10111010000 或 00001011101）
  const matchFinderLike = (arr, start, forward) => {
    const p = forward ? [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0] : [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1];
    for (let k = 0; k < 11; k++) {
      if ((arr[start + k] ? 1 : 0) !== p[k]) return false;
    }
    return true;
  };
  for (let r = 0; r < n; r++) {
    for (let c = 0; c <= n - 11; c++) {
      if (matchFinderLike(grid[r], c, true) || matchFinderLike(grid[r], c, false)) score += 40;
    }
  }
  const colBuf = new Array(n);
  for (let c = 0; c < n; c++) {
    for (let r = 0; r < n; r++) colBuf[r] = grid[r][c];
    for (let r = 0; r <= n - 11; r++) {
      if (matchFinderLike(colBuf, r, true) || matchFinderLike(colBuf, r, false)) score += 40;
    }
  }

  // N4：深色占比偏离 50%
  let dark = 0;
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) if (grid[r][c]) dark++;
  }
  const pct = (dark * 100) / (n * n);
  const k = Math.min(Math.floor(Math.abs(pct - 50) / 5), 10);
  score += k * 10;
  return score;
}

/**
 * 将 UTF-8 文本编码为标准 QR Code 矩阵（Byte 模式，纠错等级 L，Version 1–4）。
 * @param {string} text
 * @returns {boolean[][]}
 */
export function encodeQrMatrix(text) {
  const bytes = new TextEncoder().encode(String(text ?? ''));
  const spec = VERSIONS_L.find((entry) => bytes.length <= entry.maxBytes);
  if (!spec) {
    throw new RangeError(`QR text exceeds Version 4-L byte limit (${bytes.length} > 78 bytes)`);
  }

  const allBits = buildBitStream(bytes, spec);
  const baseGrid = createGrid(spec.size, false);
  const reserved = createGrid(spec.size, false);

  placeFinder(baseGrid, reserved, 0, 0);
  placeFinder(baseGrid, reserved, 0, spec.size - 7);
  placeFinder(baseGrid, reserved, spec.size - 7, 0);

  for (const r of spec.align) {
    for (const c of spec.align) {
      placeAlignment(baseGrid, reserved, r, c);
    }
  }
  placeTimingAndDark(baseGrid, reserved, spec.version);
  reserveFormatAreas(reserved);
  placeDataBits(baseGrid, reserved, allBits);

  let bestGrid = null;
  let bestScore = Infinity;
  for (let mask = 0; mask < MASK_FNS.length; mask++) {
    const fn = MASK_FNS[mask];
    const candidate = baseGrid.map((row, r) => row.map((val, c) => (reserved[r][c] ? val : (fn(r, c) ? !val : val))));
    writeFormatInfo(candidate, mask);
    const score = penaltyScore(candidate);
    if (score < bestScore) {
      bestScore = score;
      bestGrid = candidate;
    }
  }
  return bestGrid;
}

/**
 * 将 UTF-8 文本编码为含安静区边距的紧凑 SVG `<path>` 数据，供客户端内联渲染。
 * @param {string} text
 * @param {{ margin?: number }} [options]
 * @returns {{ size: number, modules: number, margin: number, path: string }}
 */
export function encodeQrSvg(text, { margin = 2 } = {}) {
  const matrix = encodeQrMatrix(text);
  const modules = matrix.length;
  const qz = Math.max(0, Math.floor(Number(margin) || 0));
  const size = modules + qz * 2;
  const cmds = [];

  // 按连续水平游程合并矩形，显著缩小 SVG path 体积
  for (let r = 0; r < modules; r++) {
    let c = 0;
    while (c < modules) {
      if (!matrix[r][c]) {
        c++;
        continue;
      }
      const start = c;
      while (c < modules && matrix[r][c]) c++;
      const run = c - start;
      cmds.push(`M${start + qz} ${r + qz}h${run}v1h-${run}z`);
    }
  }

  return { size, modules, margin: qz, path: cmds.join('') };
}
