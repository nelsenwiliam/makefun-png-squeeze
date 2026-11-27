// PNG Squeeze — lossless PNG re-encoder that writes 1280x720 screenshots as small as it can.
//
// Strategy (written from the PNG spec, no third-party code):
//   1. Decode the input PNG to RGBA.
//   2. Reduce the colour form: palette (<=256 colours, transparent entries first so tRNS stays
//      short), grey / grey+alpha when every pixel is grey, RGB when opaque, RGBA otherwise, and a
//      tRNS key when the only non-opaque pixels share one fully transparent value.
//   3. Filter choice, one pass per form: every row is filtered all five ways; each row's filter
//      is then picked per candidate — fixed 0/1/2/3/4, minimum-sum, fewest-distinct-pairs, and
//      brute force (each filter deflated at level 4 against the 32 KiB written before the row).
//   4. Candidates are screened at zlib level 6; the best of each form is written at level 9
//      (memLevel 9) and the smallest total file (zlib stream + PLTE/tRNS chunks) wins.
// Deterministic: no clock, no randomness, no environment reads beyond the input/output dirs.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';

// ---------------------------------------------------------------- CRC32
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const typeBytes = Uint8Array.from([...type].map((c) => c.charCodeAt(0)));
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  out.set(typeBytes, 4);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}
function pngOf(chunks) {
  const sig = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
  let total = sig.length;
  for (const c of chunks) total += c.length;
  const out = new Uint8Array(total);
  let p = 0;
  out.set(sig, p); p += sig.length;
  for (const c of chunks) { out.set(c, p); p += c.length; }
  return out;
}
function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const dv = new DataView(d.buffer);
  dv.setUint32(0, width);
  dv.setUint32(4, height);
  d[8] = 8; // bit depth
  d[9] = colourType;
  d[10] = 0; // compression
  d[11] = 0; // filter
  d[12] = 0; // interlace
  return d;
}

// ---------------------------------------------------------------- PNG decode to RGBA
function paeth(left, above, upLeft) {
  const p = left + above - upLeft;
  const pa = Math.abs(p - left);
  const pb = Math.abs(p - above);
  const pc = Math.abs(p - upLeft);
  if (pa <= pb && pa <= pc) return left;
  if (pb <= pc) return above;
  return upLeft;
}

function decodePng(bytes) {
  if (bytes.length < 8 || bytes[0] !== 137 || bytes[1] !== 80) throw new Error('not a PNG');
  let pos = 8;
  let width = 0, height = 0, bitDepth = 0, colourType = 0, interlace = 0;
  let plte = null, trns = null;
  const idat = [];
  while (pos + 8 <= bytes.length) {
    const len = (bytes[pos] << 24) | (bytes[pos + 1] << 16) | (bytes[pos + 2] << 8) | bytes[pos + 3];
    const type = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]);
    const data = bytes.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = (data[0] << 24) | (data[1] << 16) | (data[2] << 8) | data[3];
      height = (data[4] << 24) | (data[5] << 16) | (data[6] << 8) | data[7];
      bitDepth = data[8]; colourType = data[9]; interlace = data[12];
    } else if (type === 'PLTE') plte = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    pos += 12 + len;
  }
  if (bitDepth !== 8 || interlace !== 0) throw new Error('unsupported PNG (bit depth / interlace)');
  const ch = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colourType];
  if (!ch) throw new Error('unsupported colour type ' + colourType);
  const stride = width * ch;
  const raw = inflateSync(Buffer.concat(idat.map((d) => Buffer.from(d))));
  const rgba = new Uint8Array(width * height * 4);
  const prev = new Uint8Array(stride);
  let rp = 0;
  for (let y = 0; y < height; y++) {
    const f = raw[rp++];
    const row = raw.subarray(rp, rp + stride);
    rp += stride;
    const cur = new Uint8Array(stride);
    for (let x = 0; x < stride; x++) {
      const a = x >= ch ? cur[x - ch] : 0;
      const b = prev[x];
      const c = x >= ch ? prev[x - ch] : 0;
      const v = row[x];
      if (f === 0) cur[x] = v;
      else if (f === 1) cur[x] = (v + a) & 0xff;
      else if (f === 2) cur[x] = (v + b) & 0xff;
      else if (f === 3) cur[x] = (v + ((a + b) >> 1)) & 0xff;
      else if (f === 4) cur[x] = (v + paeth(a, b, c)) & 0xff;
      else throw new Error('bad filter ' + f);
    }
    prev.set(cur);
    const o = y * width * 4;
    if (colourType === 6) { rgba.set(cur, o); continue; }
    for (let i = 0, s = 0; i < width; i++, s += ch) {
      const d = o + i * 4;
      if (colourType === 0) {
        const g = cur[s];
        rgba[d] = g; rgba[d + 1] = g; rgba[d + 2] = g;
        rgba[d + 3] = trns && g === trns[1] ? 0 : 255;
      } else if (colourType === 2) {
        rgba[d] = cur[s]; rgba[d + 1] = cur[s + 1]; rgba[d + 2] = cur[s + 2];
        rgba[d + 3] = trns && cur[s] === trns[1] && cur[s + 1] === trns[3] && cur[s + 2] === trns[5] ? 0 : 255;
      } else if (colourType === 3) {
        const idx = cur[s];
        rgba[d] = plte[idx * 3]; rgba[d + 1] = plte[idx * 3 + 1]; rgba[d + 2] = plte[idx * 3 + 2];
        rgba[d + 3] = trns && idx < trns.length ? trns[idx] : 255;
      } else { // 4
        const g = cur[s];
        rgba[d] = g; rgba[d + 1] = g; rgba[d + 2] = g; rgba[d + 3] = cur[s + 1];
      }
    }
  }
  return { rgba, width, height };
}

// ---------------------------------------------------------------- image analysis
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true, grey = true, many = false;
  const counts = new Map();
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  let colours = null;
  if (!many) {
    colours = [...counts.keys()].map((c) => {
      const b = new Uint8Array(Uint32Array.of(c).buffer);
      return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
    });
  }
  return { opaque, grey, colours };
}

function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}

function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const entries = [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    forms.push(paletteForm(rgba, colours, 'count'));
    forms.push(paletteForm(rgba, colours, 'luminance'));
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct, trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns });
  return forms;
}

// ---------------------------------------------------------------- filtering
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) { out.set(cur); return; }
  if (type === 1) {
    for (let x = 0; x < n; x++) out[x] = (cur[x] - (x >= bpp ? cur[x - bpp] : 0)) & 0xff;
    return;
  }
  if (type === 2) {
    for (let x = 0; x < n; x++) out[x] = (cur[x] - (prev ? prev[x] : 0)) & 0xff;
    return;
  }
  if (type === 3) {
    for (let x = 0; x < n; x++) {
      const a = x >= bpp ? cur[x - bpp] : 0;
      const b = prev ? prev[x] : 0;
      out[x] = (cur[x] - ((a + b) >> 1)) & 0xff;
    }
    return;
  }
  for (let x = 0; x < n; x++) {
    const a = x >= bpp ? cur[x - bpp] : 0;
    const b = prev ? prev[x] : 0;
    const c = x >= bpp && prev ? prev[x - bpp] : 0;
    out[x] = (cur[x] - paeth(a, b, c)) & 0xff;
  }
}

function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) { const b = row[i]; s += b < 128 ? b : 256 - b; }
  return s;
}

const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 6;
const SCREEN = Object.freeze({ level: 6, memLevel: 8 });

/**
 * One pass over the image's samples: every row filtered all five ways, then the seven
 * candidates assembled — fixed 0..4, minimum-sum, fewest-distinct-pairs, brute force.
 * Returns [{ name, data }].
 */
function candidates(samples, width, height, bpp) {
  const stride = width * bpp;
  const size = height * (stride + 1);
  const fixed = Array.from({ length: 5 }, () => new Uint8Array(size));
  const minsum = new Uint8Array(size);
  const pairs = new Uint8Array(size);
  const brute = new Uint8Array(size);
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  const rowBuf = new Uint8Array(stride + 1);
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    let bestSum = 0, bestSumCost = Infinity;
    let bestPairs = 0, bestPairsCost = Infinity;
    let bestBrute = 0, bestBruteCost = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t]);
      fixed[t][at] = t;
      fixed[t].set(trial[t], at + 1);
      const sc = signedSum(trial[t]);
      if (sc < bestSumCost) { bestSumCost = sc; bestSum = t; }
      // fewest distinct neighbouring byte pairs
      let pc = 0;
      const st = ++stamp;
      for (let i = 1; i < stride; i++) {
        const pair = (trial[t][i - 1] << 8) | trial[t][i];
        if (seen[pair] !== st) { seen[pair] = st; pc++; }
      }
      if (pc < bestPairsCost) { bestPairsCost = pc; bestPairs = t; }
      // brute force: deflate this row against the 32 KiB before it
      const before = brute.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
      rowBuf[0] = t;
      rowBuf.set(trial[t], 1);
      const bc = before.length === 0
        ? deflateSync(rowBuf, { level: BRUTE_LEVEL, memLevel: 9 }).length
        : deflateSync(rowBuf, { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      if (bc < bestBruteCost) { bestBruteCost = bc; bestBrute = t; }
    }
    minsum[at] = bestSum; minsum.set(trial[bestSum], at + 1);
    pairs[at] = bestPairs; pairs.set(trial[bestPairs], at + 1);
    brute[at] = bestBrute; brute.set(trial[bestBrute], at + 1);
  }
  return [
    { name: 'f0', data: fixed[0] },
    { name: 'f1', data: fixed[1] },
    { name: 'f2', data: fixed[2] },
    { name: 'f3', data: fixed[3] },
    { name: 'f4', data: fixed[4] },
    { name: 'minsum', data: minsum },
    { name: 'pairs', data: pairs },
    { name: 'brute', data: brute },
  ];
}

function chunkBytes(form) {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}

function pngOfForm(width, height, form, idat) {
  const chunks = [chunk('IHDR', ihdrOf(width, height, form.colourType))];
  if (form.plte !== null) chunks.push(chunk('PLTE', form.plte));
  if (form.trns !== null) chunks.push(chunk('tRNS', form.trns));
  chunks.push(chunk('IDAT', idat));
  chunks.push(chunk('IEND', new Uint8Array(0)));
  return pngOf(chunks);
}

function encode(rgba, width, height) {
  let best = null;
  for (const form of formsOf(rgba)) {
    const overhead = chunkBytes(form);
    const cands = candidates(form.samples, width, height, form.bpp);
    // screen at level 6, keep the best two, write the winner at level 9
    // screen at level 6, keep the best two, write each at levels 6 and 9 (default and
    // filtered strategies): level 9 is occasionally worse than level 6 on this data
    const screened = cands.map((c) => {
      const z = deflateSync(c.data, SCREEN);
      return { c, level6: z };
    }).sort((a, b) => a.level6.length - b.level6.length);
    for (const s of screened.slice(0, 3)) {
      const variants = [
        s.level6,
        deflateSync(s.c.data, { level: 9, memLevel: 9, strategy: 0 }),
        deflateSync(s.c.data, { level: 9, memLevel: 9, strategy: 1 }),
        deflateSync(s.c.data, { level: 6, memLevel: 9, strategy: 1 }),
      ];
      for (const z of variants) {
        const bytes = z.length + overhead;
        if (best === null || bytes < best.bytes) best = { form, zlib: z, bytes };
      }
    }
  }
  return pngOfForm(width, height, best.form, best.zlib);
}

// ---------------------------------------------------------------- main
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const { rgba, width, height } = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), encode(rgba, width, height));
}
