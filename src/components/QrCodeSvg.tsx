import React, { useMemo } from "react";

interface QrBlockSpec {
  version: number;
  size: number;
  totalCodewords: number;
  dataCodewords: number;
  eccPerBlock: number;
  numBlocks: number;
  alignments: number[];
}

const QR_SPECS_L: QrBlockSpec[] = [
  { version: 1, size: 21, totalCodewords: 26, dataCodewords: 19, eccPerBlock: 7, numBlocks: 1, alignments: [] },
  { version: 2, size: 25, totalCodewords: 44, dataCodewords: 34, eccPerBlock: 10, numBlocks: 1, alignments: [6, 18] },
  { version: 3, size: 29, totalCodewords: 70, dataCodewords: 55, eccPerBlock: 15, numBlocks: 1, alignments: [6, 22] },
  { version: 4, size: 33, totalCodewords: 100, dataCodewords: 80, eccPerBlock: 20, numBlocks: 1, alignments: [6, 26] },
  { version: 5, size: 37, totalCodewords: 134, dataCodewords: 108, eccPerBlock: 26, numBlocks: 1, alignments: [6, 30] },
  { version: 6, size: 41, totalCodewords: 172, dataCodewords: 136, eccPerBlock: 18, numBlocks: 2, alignments: [6, 34] },
  { version: 7, size: 45, totalCodewords: 196, dataCodewords: 156, eccPerBlock: 20, numBlocks: 2, alignments: [6, 22, 38] },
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

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsComputeEcc(data: Uint8Array, eccCount: number): Uint8Array {
  let gen = [1];
  for (let i = 0; i < eccCount; i++) {
    const next = new Array<number>(gen.length + 1).fill(0);
    const factor = GF_EXP[i];
    for (let j = 0; j < gen.length; j++) {
      next[j] ^= gen[j];
      next[j + 1] ^= gfMul(gen[j], factor);
    }
    gen = next;
  }
  const res = new Uint8Array(eccCount);
  for (let i = 0; i < data.length; i++) {
    const coef = data[i] ^ res[0];
    for (let j = 0; j < eccCount - 1; j++) {
      res[j] = res[j + 1];
    }
    res[eccCount - 1] = 0;
    if (coef !== 0) {
      for (let j = 0; j < eccCount; j++) {
        res[j] ^= gfMul(gen[j + 1], coef);
      }
    }
  }
  return res;
}

function computeFormatBits(maskId: number): number {
  // ECC level L = 0b01
  const data = (0b01 << 3) | (maskId & 7);
  let rem = data << 10;
  const poly = 0x537;
  for (let i = 4; i >= 0; i--) {
    if ((rem >> (i + 10)) & 1) {
      rem ^= poly << i;
    }
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function computeVersionBits(version: number): number {
  let rem = version << 12;
  const poly = 0x1f25;
  for (let i = 5; i >= 0; i--) {
    if ((rem >> (i + 12)) & 1) {
      rem ^= poly << i;
    }
  }
  return (version << 12) | rem;
}

function buildQrMatrix(text: string): boolean[][] | null {
  const utf8 = new TextEncoder().encode(text);
  const spec = QR_SPECS_L.find((s) => s.dataCodewords - 2 >= utf8.length);
  if (!spec) return null;

  // Build bit stream: Byte mode (0100), 8-bit length, payload, terminator, pad bytes
  const bits: number[] = [];
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) {
      bits.push((val >> i) & 1);
    }
  };
  pushBits(0b0100, 4);
  pushBits(utf8.length, 8);
  for (const b of utf8) pushBits(b, 8);
  const maxDataBits = spec.dataCodewords * 8;
  for (let i = 0; i < 4 && bits.length < maxDataBits; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);
  let padByteIdx = 0;
  while (bits.length < maxDataBits) {
    pushBits(padByteIdx % 2 === 0 ? 0xec : 0x11, 8);
    padByteIdx++;
  }

  const dataBytes = new Uint8Array(spec.dataCodewords);
  for (let i = 0; i < spec.dataCodewords; i++) {
    let val = 0;
    for (let b = 0; b < 8; b++) {
      val = (val << 1) | bits[i * 8 + b];
    }
    dataBytes[i] = val;
  }

  // Split into RS blocks & interleave
  const blockSize = Math.floor(spec.dataCodewords / spec.numBlocks);
  const dataBlocks: Uint8Array[] = [];
  const eccBlocks: Uint8Array[] = [];
  for (let b = 0; b < spec.numBlocks; b++) {
    const chunk = dataBytes.slice(b * blockSize, (b + 1) * blockSize);
    dataBlocks.push(chunk);
    eccBlocks.push(rsComputeEcc(chunk, spec.eccPerBlock));
  }

  const codewords: number[] = [];
  for (let i = 0; i < blockSize; i++) {
    for (let b = 0; b < spec.numBlocks; b++) codewords.push(dataBlocks[b][i]);
  }
  for (let i = 0; i < spec.eccPerBlock; i++) {
    for (let b = 0; b < spec.numBlocks; b++) codewords.push(eccBlocks[b][i]);
  }

  const n = spec.size;
  const grid: boolean[][] = Array.from({ length: n }, () => new Array<boolean>(n).fill(false));
  const isFunction: boolean[][] = Array.from({ length: n }, () =>
    new Array<boolean>(n).fill(false)
  );

  const setFn = (r: number, c: number, dark: boolean) => {
    if (r < 0 || c < 0 || r >= n || c >= n) return;
    grid[r][c] = dark;
    isFunction[r][c] = true;
  };

  // Finder patterns + separators
  const drawFinder = (top: number, left: number) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = top + dr;
        const c = left + dc;
        if (r < 0 || c < 0 || r >= n || c >= n) continue;
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const dark =
          inOuter &&
          (dr === 0 ||
            dr === 6 ||
            dc === 0 ||
            dc === 6 ||
            (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
        setFn(r, c, dark);
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, n - 7);
  drawFinder(n - 7, 0);

  // Timing patterns
  for (let i = 8; i < n - 8; i++) {
    setFn(6, i, i % 2 === 0);
    setFn(i, 6, i % 2 === 0);
  }

  // Alignment patterns
  const centers = spec.alignments;
  for (let i = 0; i < centers.length; i++) {
    for (let j = 0; j < centers.length; j++) {
      if (
        (i === 0 && j === 0) ||
        (i === 0 && j === centers.length - 1) ||
        (i === centers.length - 1 && j === 0)
      ) {
        continue;
      }
      const cr = centers[i];
      const cc = centers[j];
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
          setFn(cr + dr, cc + dc, dark);
        }
      }
    }
  }

  // Dark module + reserve format areas
  setFn(n - 8, 8, true);
  for (let i = 0; i < 9; i++) {
    if (i !== 6) {
      isFunction[8][i] = true;
      isFunction[i][8] = true;
    }
  }
  for (let i = 0; i < 8; i++) {
    isFunction[8][n - 1 - i] = true;
    if (i < 7) isFunction[n - 1 - i][8] = true;
  }

  // Version 7+ info blocks
  if (spec.version >= 7) {
    const vBits = computeVersionBits(spec.version);
    for (let i = 0; i < 18; i++) {
      const bit = ((vBits >> i) & 1) === 1;
      const a = Math.floor(i / 3);
      const b = n - 11 + (i % 3);
      setFn(a, b, bit);
      setFn(b, a, bit);
    }
  }

  // Place data bits in zig-zag
  let bitIdx = 0;
  const totalBits = codewords.length * 8;
  for (let right = n - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < n; vert++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? n - 1 - vert : vert;
        if (!isFunction[y][x] && bitIdx < totalBits) {
          const cw = codewords[bitIdx >> 3];
          grid[y][x] = ((cw >> (7 - (bitIdx & 7))) & 1) === 1;
          bitIdx++;
        }
      }
    }
  }

  // Evaluate mask 0..7 and pick lowest penalty
  const applyMask = (mask: number, target: boolean[][]) => {
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) {
        if (isFunction[r][c]) continue;
        let flip = false;
        switch (mask) {
          case 0:
            flip = (r + c) % 2 === 0;
            break;
          case 1:
            flip = r % 2 === 0;
            break;
          case 2:
            flip = c % 3 === 0;
            break;
          case 3:
            flip = (r + c) % 3 === 0;
            break;
          case 4:
            flip = (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
            break;
          case 5:
            flip = ((r * c) % 2) + ((r * c) % 3) === 0;
            break;
          case 6:
            flip = (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
            break;
          case 7:
            flip = (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
            break;
        }
        if (flip) target[r][c] = !target[r][c];
      }
    }
    const fmt = computeFormatBits(mask);
    for (let i = 0; i <= 5; i++) setFn(8, i, ((fmt >> i) & 1) === 1);
    setFn(8, 7, ((fmt >> 6) & 1) === 1);
    setFn(8, 8, ((fmt >> 7) & 1) === 1);
    setFn(7, 8, ((fmt >> 8) & 1) === 1);
    for (let i = 9; i < 15; i++) setFn(14 - i, 8, ((fmt >> i) & 1) === 1);
    for (let i = 0; i < 8; i++) setFn(8, n - 1 - i, ((fmt >> i) & 1) === 1);
    for (let i = 8; i < 15; i++) setFn(n - 15 + i, 8, ((fmt >> i) & 1) === 1);
  };

  let bestPenalty = Infinity;
  let bestGrid = grid;
  for (let m = 0; m < 8; m++) {
    const candidate = grid.map((row) => [...row]);
    applyMask(m, candidate);
    let penalty = 0;
    for (let r = 0; r < n; r++) {
      let runLen = 1;
      for (let c = 1; c < n; c++) {
        if (candidate[r][c] === candidate[r][c - 1]) {
          runLen++;
          if (runLen === 5) penalty += 3;
          else if (runLen > 5) penalty += 1;
        } else {
          runLen = 1;
        }
      }
    }
    for (let c = 0; c < n; c++) {
      let runLen = 1;
      for (let r = 1; r < n; r++) {
        if (candidate[r][c] === candidate[r - 1][c]) {
          runLen++;
          if (runLen === 5) penalty += 3;
          else if (runLen > 5) penalty += 1;
        } else {
          runLen = 1;
        }
      }
    }
    if (penalty < bestPenalty) {
      bestPenalty = penalty;
      bestGrid = candidate;
    }
  }

  return bestGrid;
}

interface QrCodeSvgProps {
  value: string;
  sizePx?: number;
  className?: string;
}

export const QrCodeSvg: React.FC<QrCodeSvgProps> = ({
  value,
  sizePx = 152,
  className = "",
}) => {
  const matrix = useMemo(() => buildQrMatrix(value), [value]);

  if (!matrix) {
    return (
      <div className="flex h-36 w-36 items-center justify-center rounded-xl border border-white/15 bg-white/5 p-3 text-center text-[11px] text-zinc-400">
        Ссылка слишком длинная для QR
      </div>
    );
  }

  const quiet = 2;
  const dim = matrix.length + quiet * 2;
  const rects: string[] = [];
  for (let r = 0; r < matrix.length; r++) {
    for (let c = 0; c < matrix.length; c++) {
      if (matrix[r][c]) {
        rects.push(`M${c + quiet},${r + quiet}h1v1h-1z`);
      }
    }
  }

  return (
    <svg
      width={sizePx}
      height={sizePx}
      viewBox={`0 0 ${dim} ${dim}`}
      shapeRendering="crispEdges"
      role="img"
      aria-label="QR-код приглашения в комнату роя"
      className={`rounded-xl bg-white p-1.5 shadow-lg ${className}`}
    >
      <rect width={dim} height={dim} fill="#ffffff" />
      <path d={rects.join("")} fill="#09090b" />
    </svg>
  );
};
