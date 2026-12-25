'use strict';

(() => {
  // QR Model 2, byte mode, error correction M. Versions 1–6 have equal-sized
  // blocks and need at most one alignment pattern. The largest fits 106 bytes.
  const versions = [
    { data: 16, blocks: 1, parity: 10 },
    { data: 28, blocks: 1, parity: 16 },
    { data: 44, blocks: 1, parity: 26 },
    { data: 64, blocks: 2, parity: 18 },
    { data: 86, blocks: 2, parity: 24 },
    { data: 108, blocks: 4, parity: 16 },
  ];

  // Multiplication in the QR Reed–Solomon field GF(256).
  function multiply(a, b) {
    let product = 0;
    while (b) {
      if (b & 1) product ^= a;
      a = (a << 1) ^ (a & 0x80 ? 0x11d : 0);
      b >>= 1;
    }
    return product;
  }

  function generatorPolynomial(degree) {
    const coefficients = [1];
    let root = 1;
    for (let i = 0; i < degree; i++) {
      coefficients.push(0);
      for (let j = i + 1; j > 0; j--) {
        coefficients[j] ^= multiply(coefficients[j - 1], root);
      }
      root = multiply(root, 2);
    }
    return coefficients;
  }

  function encode(bytes, { data, blocks, parity }) {
    // Four mode bits and eight length bits shift the payload by half a byte.
    // The last four zero bits terminate it, followed by alternating pad bytes.
    const payload = new Uint8Array(data);
    payload[0] = 0x40 | (bytes.length >> 4);
    payload[1] = bytes.length << 4;
    bytes.forEach((byte, i) => {
      payload[i + 1] |= byte >> 4;
      payload[i + 2] = byte << 4;
    });
    for (let i = bytes.length + 2; i < data; i++) {
      payload[i] = (i - bytes.length) % 2 ? 0x11 : 0xec;
    }

    const generator = generatorPolynomial(parity);
    const blockSize = data / blocks;
    const words = new Uint8Array(data + blocks * parity);
    for (let block = 0; block < blocks; block++) {
      const chunk = payload.subarray(block * blockSize, (block + 1) * blockSize);
      const remainder = new Uint8Array(blockSize + parity);
      remainder.set(chunk);
      // Interleave the original bytes, then the remainder of each division.
      for (let i = 0; i < blockSize; i++) {
        words[i * blocks + block] = chunk[i];
        const factor = remainder[i];
        for (let j = 0; j <= parity; j++) {
          remainder[i + j] ^= multiply(factor, generator[j]);
        }
      }
      for (let i = 0; i < parity; i++) {
        words[data + i * blocks + block] = remainder[blockSize + i];
      }
    }
    return words;
  }

  // Each mask is paired with its 15-bit format information for level M.
  const masks = [
    [0x5412, (x, y) => (x + y) % 2 === 0],
    [0x5125, (x, y) => y % 2 === 0],
    [0x5e7c, (x) => x % 3 === 0],
    [0x5b4b, (x, y) => (x + y) % 3 === 0],
    [0x45f9, (x, y) => (Math.floor(y / 2) + Math.floor(x / 3)) % 2 === 0],
    [0x40ce, (x, y) => (x * y) % 2 + (x * y) % 3 === 0],
    [0x4f97, (x, y) => ((x * y) % 2 + (x * y) % 3) % 2 === 0],
    [0x4aa0, (x, y) => ((x + y) % 2 + (x * y) % 3) % 2 === 0],
  ];

  function makeMatrix(version, words, [format, mask]) {
    const size = 17 + 4 * version;
    const matrix = Array.from({ length: size }, () => Array(size).fill(null));
    function drawRings(cx, cy, colors) {
      const radius = colors.length - 1;
      for (let y = Math.max(cy - radius, 0); y <= Math.min(cy + radius, size - 1); y++) {
        for (let x = Math.max(cx - radius, 0); x <= Math.min(cx + radius, size - 1); x++) {
          matrix[y][x] = colors[Math.max(Math.abs(x - cx), Math.abs(y - cy))];
        }
      }
    }
    const finder = [1, 1, 0, 1, 0];
    drawRings(3, 3, finder);
    drawRings(3, size - 4, finder);
    drawRings(size - 4, 3, finder);
    if (version > 1) drawRings(size - 7, size - 7, [1, 0, 1]);
    for (let i = 8; i < size - 8; i++) {
      matrix[i][6] = matrix[6][i] = 1 - i % 2;
    }

    // Two copies of the format bits wrap around the three finder patterns.
    const bit = (i) => (format >> i) & 1;
    for (let i = 0; i < 6; i++) matrix[i][8] = bit(i);
    matrix[7][8] = bit(6);
    matrix[8][8] = bit(7);
    matrix[8][7] = bit(8);
    for (let i = 9; i < 15; i++) matrix[8][14 - i] = bit(i);
    for (let i = 0; i < 8; i++) matrix[8][size - 1 - i] = bit(i);
    for (let i = 8; i < 15; i++) matrix[size - 15 + i][8] = bit(i);
    matrix[size - 8][8] = 1;

    // Fill unreserved cells in pairs of columns, skipping the timing column.
    let index = 0;
    let upwards = true;
    for (let right = size - 1; right > 0; right -= 2) {
      if (right === 6) right--;
      for (let row = 0; row < size; row++) {
        const y = upwards ? size - row - 1 : row;
        for (let x = right; x >= right - 1; x--) {
          if (matrix[y][x] !== null) continue;
          const word = words[index >> 3] ?? 0;
          const value = (word >> (7 - index % 8)) & 1;
          matrix[y][x] = value ^ mask(x, y);
          index++;
        }
      }
      upwards = !upwards;
    }
    return matrix;
  }

  function linePenalty(line) {
    let score = 0;
    for (const run of line.matchAll(/0{5,}|1{5,}/g)) score += run[0].length - 2;
    // Avoid runs that look like a finder pattern next to empty space.
    const patterns = line.match(/(?=00001011101|10111010000)/g);
    return score + 40 * (patterns?.length ?? 0);
  }

  function penalty(matrix) {
    let score = 0;
    let dark = 0;
    const size = matrix.length;
    for (let y = 0; y < size; y++) {
      score += linePenalty(matrix[y].join(''));
      score += linePenalty(matrix.map((row) => row[y]).join(''));
      for (let x = 0; x < size; x++) {
        const value = matrix[y][x];
        dark += value;
        if (x && y && value === matrix[y][x - 1] && value === matrix[y - 1][x]
            && value === matrix[y - 1][x - 1]) score += 3;
      }
    }
    const percent = 100 * dark / (size * size);
    return score + 10 * Math.floor(Math.abs(percent - 50) / 5);
  }

  window.renderInviteQR = function renderInviteQR(canvas, url) {
    const context = canvas?.getContext('2d');
    if (!context) return false;
    const bytes = new TextEncoder().encode(url);
    const index = versions.findIndex(({ data }) => bytes.length + 2 <= data);
    if (!bytes.length || index === -1) {
      context.clearRect(0, 0, canvas.width, canvas.height);
      return false;
    }

    const words = encode(bytes, versions[index]);
    let best;
    let lowest = Infinity;
    for (const mask of masks) {
      const matrix = makeMatrix(index + 1, words, mask);
      const score = penalty(matrix);
      if (score < lowest) {
        best = matrix;
        lowest = score;
      }
    }

    // Keep module edges on integer pixels, including the four-module quiet zone.
    const width = best.length + 8;
    const scale = Math.ceil(512 / width);
    canvas.width = canvas.height = scale * width;
    context.fillStyle = '#fff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.fillStyle = '#142039';
    best.forEach((row, y) => row.forEach((value, x) => {
      if (value) context.fillRect((x + 4) * scale, (y + 4) * scale, scale, scale);
    }));
    return true;
  };
})();
