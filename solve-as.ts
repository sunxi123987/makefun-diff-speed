// solve-as.ts — AssemblyScript port of solve.js (diff-speed-01-run-20261126).
//
// Byte-level port: works on the raw cases.json bytes, never materializes JS
// strings. The semantics are makefun-diff 1.0.0's, exactly as solve.js
// implements them: lines cut after every "\n" (a "\r" is part of its line,
// a last line with no "\n" is a line too); common prefix kept, then common
// suffix; between them Myers's greedy search from the first lines, keeping
// on each diagonal the path reaching furthest into the old text, the
// deletion winning a tie, never past either text's end, pruning no edge
// diagonal, following every run of equal lines as far as it goes; the first
// path to reach both ends is the script. The patch format, hunks (3 kept
// lines around a change, runs at most 6 kept lines apart sharing a hunk),
// deletions before insertions, and the "%" line for a bare last line are all
// as in solve.js.
//
// The entry point is solveCases(inPtr, inLen): it parses the generated
// cases.json shape (the same strict checks as solve.js's runCases), diffs
// every case, and writes the whole answers.json bytes into the output
// buffer. It returns the output length, or -1 when the file is not exactly
// the generated shape — the JS side then falls back to the string path,
// which is correct by construction. All code here is written fresh in this
// session, a line-for-line port of the validated solve.js.

const KEEP: i32 = 0;
const DEL: i32 = 1;
const INS: i32 = 2;

/** Half-width of the diagonal band, as in solve.js. */
const BAND: i32 = 150;

// ---------------------------------------------------------------------------
// Growable byte buffer over raw memory (no GC object in the hot path).
// ---------------------------------------------------------------------------

class Buf {
  arr: Uint8Array = new Uint8Array(0);
  ptr: usize = 0;
  len: i32 = 0;
  cap: i32 = 0;

  reset(): void {
    this.len = 0;
  }

  ensure(add: i32): void {
    const need = this.len + add;
    if (need <= this.cap) return;
    let cap = this.cap == 0 ? 1024 : this.cap;
    while (cap < need) cap <<= 1;
    const nd = new Uint8Array(cap);
    if (this.len > 0) memory.copy(nd.dataStart, this.ptr, this.len);
    this.arr = nd;
    this.ptr = nd.dataStart;
    this.cap = cap;
  }

  u8(b: i32): void {
    this.ensure(1);
    store<u8>(this.ptr + changetype<usize>(this.len), <u8>b);
    this.len++;
  }

  bytes(src: usize, n: i32): void {
    if (n <= 0) return;
    this.ensure(n);
    memory.copy(this.ptr + changetype<usize>(this.len), src, n);
    this.len += n;
  }

  /** An ASCII literal (all code units < 128). */
  str(s: string): void {
    const n = s.length;
    this.ensure(n);
    for (let i = 0; i < n; i++) {
      store<u8>(this.ptr + changetype<usize>(this.len + i), <u8>s.charCodeAt(i));
    }
    this.len += n;
  }

  /** A non-negative decimal integer. */
  int(n: i32): void {
    if (n == 0) {
      this.u8(48);
      return;
    }
    let v = n;
    let digits = 0;
    let tmp = v;
    while (tmp > 0) {
      digits++;
      tmp = tmp / 10;
    }
    this.ensure(digits);
    let p = this.len + digits - 1;
    while (v > 0) {
      store<u8>(this.ptr + changetype<usize>(p), <u8>(48 + (v % 10)));
      v = v / 10;
      p--;
    }
    this.len += digits;
  }
}

/** The answers.json bytes being built. */
const outBuf = new Buf();
/** One case's patch text, before JSON escaping. */
const patchBuf = new Buf();

// ---------------------------------------------------------------------------
// Input access (raw bytes of cases.json, written there by the JS side).
// ---------------------------------------------------------------------------

let gInPtr: i32 = 0;
let gInLen: i32 = 0;

function inByte(i: i32): i32 {
  return load<u8>(gInPtr + i);
}

/** First byte equal to `b` in [from, end), or -1. Scans 8 bytes at a time. */
function findByte(from: i32, end: i32, b: i32): i32 {
  const rep: u64 = 0x0101010101010101 * <u64>b;
  let p = from;
  while (p + 8 <= end) {
    const w = load<u64>(gInPtr + p);
    const x = w ^ rep;
    if (((x - 0x0101010101010101) & ~x & 0x8080808080808080) != 0) break;
    p += 8;
  }
  while (p < end) {
    if (inByte(p) == b) return p;
    p++;
  }
  return -1;
}

/** First occurrence of the byte pattern `pat` at or after `from`, or -1. */
function findPat(from: i32, pat: Uint8Array): i32 {
  const plen = pat.length;
  const first = pat[0];
  let p = findByte(from, gInLen, first);
  while (p >= 0 && p + plen <= gInLen) {
    let ok = true;
    for (let j = 1; j < plen; j++) {
      if (inByte(p + j) != pat[j]) {
        ok = false;
        break;
      }
    }
    if (ok) return p;
    p = findByte(p + 1, gInLen, first);
  }
  return -1;
}

/** The strict span checks of solve.js's runCases: no quote, and a backslash
 *  only before 'n' or 'r' (a trailing lone backslash is not rejected, as
 *  the regex there does not match it either). */
function validateSpan(s: i32, e: i32): bool {
  if (findByte(s, e, 0x22) >= 0) return false; // '"'
  let p = findByte(s, e, 0x5c); // backslash
  while (p >= 0) {
    if (p + 1 < e) {
      const n = inByte(p + 1);
      if (n != 0x6e && n != 0x72) return false; // not 'n' or 'r'
    }
    p = findByte(p + 1, e, 0x5c);
  }
  return true;
}

const PAT_OLD = Uint8Array.wrap(String.UTF8.encode('"old":"'));
const PAT_NEW = Uint8Array.wrap(String.UTF8.encode('","new":"'));
const PAT_END = Uint8Array.wrap(String.UTF8.encode('"}'));
const PAT_OPEN = Uint8Array.wrap(String.UTF8.encode('[{"id":"'));

// ---------------------------------------------------------------------------
// Line splitting: a span's lines are (start, len) pairs in the input bytes,
// split on the two bytes backslash + 'n'. The last line is bare when the
// span does not end with that separator.
// ---------------------------------------------------------------------------

let lineStartA = new Int32Array(0);
let lineLenA = new Int32Array(0);
let lineStartB = new Int32Array(0);
let lineLenB = new Int32Array(0);
let lineCapA: i32 = 0;
let lineCapB: i32 = 0;
let splitBare: bool = false;

function lineEnsure(which: i32, n: i32): void {
  if (which == 0) {
    if (n <= lineCapA) return;
    let cap = lineCapA == 0 ? 4096 : lineCapA;
    while (cap < n) cap <<= 1;
    const ns = new Int32Array(cap);
    const nl = new Int32Array(cap);
    if (lineCapA > 0) {
      ns.set(lineStartA.subarray(0, lineCapA));
      nl.set(lineLenA.subarray(0, lineCapA));
    }
    lineStartA = ns;
    lineLenA = nl;
    lineCapA = cap;
  } else {
    if (n <= lineCapB) return;
    let cap = lineCapB == 0 ? 4096 : lineCapB;
    while (cap < n) cap <<= 1;
    const ns = new Int32Array(cap);
    const nl = new Int32Array(cap);
    if (lineCapB > 0) {
      ns.set(lineStartB.subarray(0, lineCapB));
      nl.set(lineLenB.subarray(0, lineCapB));
    }
    lineStartB = ns;
    lineLenB = nl;
    lineCapB = cap;
  }
}

/** Splits [start, end) into lines in buffer `which` (0 = old, 1 = new);
 *  returns the count, sets splitBare. */
function setLine(which: i32, idx: i32, start: i32, len: i32): void {
  if (which == 0) {
    lineStartA[idx] = start;
    lineLenA[idx] = len;
  } else {
    lineStartB[idx] = start;
    lineLenB[idx] = len;
  }
}

function splitInto(start: i32, end: i32, which: i32): i32 {
  let count = 0;
  let linePos = start;
  let scan = start;
  while (scan < end) {
    // Find the next backslash; a separator is backslash + 'n'.
    const bs = findByte(scan, end, 0x5c);
    if (bs < 0 || bs + 1 >= end) {
      // No separator left: the line runs to the end.
      lineEnsure(which, count + 1);
      setLine(which, count, linePos, end - linePos);
      count++;
      break;
    }
    if (inByte(bs + 1) == 0x6e) {
      lineEnsure(which, count + 1);
      setLine(which, count, linePos, bs - linePos);
      count++;
      linePos = bs + 2;
      scan = bs + 2;
    } else {
      // A "\r" escape (or any other backslash pair): part of the line,
      // skip it and keep looking; the line itself continues.
      scan = bs + 2;
    }
  }
  splitBare =
    count > 0 &&
    !(end - start >= 2 && inByte(end - 2) == 0x5c && inByte(end - 1) == 0x6e);
  return count;
}

// ---------------------------------------------------------------------------
// Line interning: equal lines (same bytes, same bare flag) share one id.
// One open-addressing table per case; the hash samples a line's first and
// last 8 bytes plus its length, and a memcmp settles every collision, so
// the sampling costs nothing in correctness.
// ---------------------------------------------------------------------------

function memcmp(a: i32, b: i32, len: i32): bool {
  let i = 0;
  while (i + 8 <= len) {
    if (load<u64>(gInPtr + a + i) != load<u64>(gInPtr + b + i)) return false;
    i += 8;
  }
  while (i < len) {
    if (inByte(a + i) != inByte(b + i)) return false;
    i++;
  }
  return true;
}

/** Up to 8 bytes at `ptr` into a u64, little-endian, zero-padded. */
function loadPartial(ptr: i32, n: i32): u64 {
  let v: u64 = 0;
  for (let i = 0; i < n; i++) {
    v |= <u64>load<u8>(gInPtr + ptr + i) << <u64>(i * 8);
  }
  return v;
}

function hashSpan(start: i32, len: i32): i32 {
  let h: u32 = <u32>len * 0x9e3779b1;
  const f = len >= 8 ? load<u64>(gInPtr + start) : loadPartial(start, len);
  h ^= <u32>f ^ <u32>(f >> 32);
  if (len > 8) {
    const l = load<u64>(gInPtr + start + len - 8);
    h ^= <u32>l ^ <u32>(l >> 32);
  }
  h ^= h >> 16;
  h = h * 0x7feb352d;
  h ^= h >> 15;
  h = h * 0x846ca68b;
  h ^= h >> 16;
  return <i32>h;
}

let tabTable = new Int32Array(0);
let tabHash = new Int32Array(0);
let tabStart = new Int32Array(0);
let tabLen = new Int32Array(0);
let tabBare = new Uint8Array(0);
let tabCap: i32 = 0;
let tabMask: i32 = 0;
let tabCount: i32 = 0;

/** One id's stored line (start, len) and whether it was bare. */
let idStart = new Int32Array(0);
let idLen = new Int32Array(0);
let idBare = new Uint8Array(0);
let idCap: i32 = 0;
let nextId: i32 = 0;

// Raw data pointers (typed-array indexing costs ~3x a raw load in the hot
// loops, per a micro-benchmark; the pointers are refreshed whenever the
// arrays are reallocated).
let tabTablePtr: usize = 0;
let tabHashPtr: usize = 0;
let tabStartPtr: usize = 0;
let tabLenPtr: usize = 0;
let tabBarePtr: usize = 0;
let idStartPtr: usize = 0;
let idLenPtr: usize = 0;
let idBarePtr: usize = 0;

function i32At(ptr: usize, idx: i32): i32 {
  return load<i32>(ptr + changetype<usize>(idx << 2));
}

function setI32(ptr: usize, idx: i32, v: i32): void {
  store<i32>(ptr + changetype<usize>(idx << 2), v);
}

function internInit(totalLines: i32): void {
  let cap = 16;
  while (cap < totalLines * 2) cap <<= 1;
  if (cap > tabCap) {
    tabTable = new Int32Array(cap);
    tabHash = new Int32Array(cap);
    tabStart = new Int32Array(cap);
    tabLen = new Int32Array(cap);
    tabBare = new Uint8Array(cap);
    tabCap = cap;
  } else {
    tabTable.fill(0);
  }
  tabTablePtr = tabTable.dataStart;
  tabHashPtr = tabHash.dataStart;
  tabStartPtr = tabStart.dataStart;
  tabLenPtr = tabLen.dataStart;
  tabBarePtr = tabBare.dataStart;
  tabMask = cap - 1;
  tabCount = 0;
  if (totalLines > idCap) {
    let c = idCap == 0 ? 1024 : idCap;
    while (c < totalLines) c <<= 1;
    idStart = new Int32Array(c);
    idLen = new Int32Array(c);
    idBare = new Uint8Array(c);
    idCap = c;
  }
  idStartPtr = idStart.dataStart;
  idLenPtr = idLen.dataStart;
  idBarePtr = idBare.dataStart;
  nextId = 0;
}

/** The id of the line (start, len), bare or not; new lines get fresh ids. */
function intern(start: i32, len: i32, bare: bool): i32 {
  const h = hashSpan(start, len);
  const bareByte = bare ? 1 : 0;
  let idx = h & tabMask;
  while (true) {
    const e = i32At(tabTablePtr, idx);
    if (e == 0) {
      const id = nextId++;
      setI32(tabTablePtr, idx, tabCount + 1);
      setI32(tabHashPtr, tabCount, h);
      setI32(tabStartPtr, tabCount, start);
      setI32(tabLenPtr, tabCount, len);
      store<u8>(tabBarePtr + changetype<usize>(tabCount), <u8>bareByte);
      tabCount++;
      setI32(idStartPtr, id, start);
      setI32(idLenPtr, id, len);
      store<u8>(idBarePtr + changetype<usize>(id), <u8>bareByte);
      return id;
    }
    const ei = e - 1;
    if (
      i32At(tabHashPtr, ei) == h &&
      i32At(tabLenPtr, ei) == len &&
      load<u8>(tabBarePtr + changetype<usize>(ei)) == bareByte &&
      memcmp(i32At(tabStartPtr, ei), start, len)
    ) {
      return ei;
    }
    idx = (idx + 1) & tabMask;
  }
}

// ---------------------------------------------------------------------------
// Myers's greedy search over the window, as integer ids. The banded search
// runs first; the exact search only when it finds no path in the band.
// ---------------------------------------------------------------------------

let A = new Int32Array(0);
let B = new Int32Array(0);
let aPtr: usize = 0;
let bPtr: usize = 0;

let vTab = new Int32Array(0);
let vCap: i32 = 0;
let vWidth: i32 = 0;
let vKLo: i32 = 0;
let vKHi: i32 = 0;
let vPtr: usize = 0;

let exactV = new Array<Int32Array>();

let gD: i32 = 0;
let gK: i32 = 0;

function vEnsure(d: i32): void {
  if (d < vCap) return;
  let ncap = vCap == 0 ? 256 : vCap;
  while (ncap <= d) ncap *= 2;
  const nv = new Int32Array(ncap * vWidth);
  if (vCap > 0) nv.set(vTab.subarray(0, vCap * vWidth));
  vTab = nv;
  vCap = ncap;
  vPtr = vTab.dataStart;
}

/** Banded search. True on success, setting gD/gK; false when no path lies in the band. */
function myersBanded(aBase: i32, n: i32, bBase: i32, m: i32, kLo: i32, kHi: i32): bool {
  const width = kHi - kLo + 1;
  vWidth = width;
  vKLo = kLo;
  vKHi = kHi;
  // The V table's rows are stored with stride `width`, which varies per
  // case (it is |kf| + 301); a table allocated for another width must not
  // be reused, or its rows would be written past the allocation. Start
  // each search with a fresh table.
  vCap = 0;
  vTab = new Int32Array(0);
  vPtr = 0;
  let x = 0;
  let y = 0;
  while (x < n && y < m && i32At(aPtr, aBase + x) == i32At(bPtr, bBase + y)) {
    x++;
    y++;
  }
  vEnsure(0);
  setI32(vPtr, 0 - kLo, x);
  if (x == n && y == m) {
    gD = 0;
    gK = 0;
    return true;
  }
  const maxD = n + m;
  for (let d = 1; d <= maxD; d++) {
    vEnsure(d);
    const base = d * width;
    const pbase = (d - 1) * width;
    let kStart = -d > kLo ? -d : kLo;
    if (((kStart - d) & 1) != 0) kStart++;
    const kEnd = d < kHi ? d : kHi;
    for (let k = kStart; k <= kEnd; k += 2) {
      let canDel = false;
      let canIns = false;
      let xDel = 0;
      let xIns = 0;
      if (k > -d && k - 1 >= kLo) {
        const xp = i32At(vPtr, pbase + (k - 1 - kLo));
        if (xp != -1 && xp < n) {
          canDel = true;
          xDel = xp + 1;
        }
      }
      if (k < d && k + 1 <= kHi) {
        const xp = i32At(vPtr, pbase + (k + 1 - kLo));
        if (xp != -1 && xp - k - 1 < m) {
          canIns = true;
          xIns = xp;
        }
      }
      if (!canDel && !canIns) {
        setI32(vPtr, base + (k - kLo), -1);
        continue;
      }
      // Furthest into the old text wins; the deletion wins a tie.
      let xx = canDel && (!canIns || xDel >= xIns) ? xDel : xIns;
      let yy = xx - k;
      while (xx < n && yy < m && i32At(aPtr, aBase + xx) == i32At(bPtr, bBase + yy)) {
        xx++;
        yy++;
      }
      setI32(vPtr, base + (k - kLo), xx);
      if (xx == n && yy == m) {
        gD = d;
        gK = k;
        return true;
      }
    }
  }
  return false;
}

/** The exact search (no band). True on success, setting gD/gK. */
function myersExact(aBase: i32, n: i32, bBase: i32, m: i32): bool {
  exactV = new Array<Int32Array>();
  let x = 0;
  let y = 0;
  while (x < n && y < m && i32At(aPtr, aBase + x) == i32At(bPtr, bBase + y)) {
    x++;
    y++;
  }
  const v0 = new Int32Array(1);
  v0[0] = x;
  exactV.push(v0);
  if (x == n && y == m) {
    gD = 0;
    gK = 0;
    return true;
  }
  const maxD = n + m;
  for (let d = 1; d <= maxD; d++) {
    const cur = new Int32Array(2 * d + 1);
    const curPtr = cur.dataStart;
    const prev = exactV[d - 1];
    const prevPtr = prev.dataStart;
    const base = d - 1;
    for (let k = -d; k <= d; k += 2) {
      let canDel = false;
      let canIns = false;
      let xDel = 0;
      let xIns = 0;
      if (k > -d) {
        const xp = i32At(prevPtr, (k - 1) + base);
        if (xp != -1 && xp < n) {
          canDel = true;
          xDel = xp + 1;
        }
      }
      if (k < d) {
        const xp = i32At(prevPtr, (k + 1) + base);
        if (xp != -1 && xp - k - 1 < m) {
          canIns = true;
          xIns = xp;
        }
      }
      if (!canDel && !canIns) {
        setI32(curPtr, k + d, -1);
        continue;
      }
      // Furthest into the old text wins; the deletion wins a tie.
      let xx = canDel && (!canIns || xDel >= xIns) ? xDel : xIns;
      let yy = xx - k;
      while (xx < n && yy < m && i32At(aPtr, aBase + xx) == i32At(bPtr, bBase + yy)) {
        xx++;
        yy++;
      }
      setI32(curPtr, k + d, xx);
      if (xx == n && yy == m) {
        exactV.push(cur);
        gD = d;
        gK = k;
        return true;
      }
    }
    exactV.push(cur);
  }
  return false;
}

// ---------------------------------------------------------------------------
// Backtrack: the edit script over the trimmed window, as ops in forward
// order, by walking the search back from (D, K) and re-deciding each step
// with the same rule the search used.
// ---------------------------------------------------------------------------

let opsBuf = new Int32Array(0);
let opsLen: i32 = 0;
let opsCap: i32 = 0;
let atMode: i32 = 0; // 0 = banded, 1 = exact

function opsPush(op: i32): void {
  if (opsLen >= opsCap) {
    let cap = opsCap == 0 ? 1024 : opsCap;
    while (cap <= opsLen) cap <<= 1;
    const nb = new Int32Array(cap);
    if (opsCap > 0) nb.set(opsBuf.subarray(0, opsLen));
    opsBuf = nb;
    opsCap = cap;
  }
  opsBuf[opsLen] = op;
  opsLen++;
}

function at(d: i32, k: i32): i32 {
  if (atMode == 0) {
    if (k < vKLo || k > vKHi || k < -d || k > d) return -1;
    return i32At(vPtr, d * vWidth + (k - vKLo));
  }
  if (k < -d || k > d) return -1;
  return exactV[d][k + d];
}

function backtrack(D: i32, K: i32, n: i32, m: i32): void {
  opsLen = 0;
  let x = at(D, K);
  let k = K;
  for (let d = D; d >= 1; d--) {
    let canDel = false;
    let canIns = false;
    let xpDel = 0;
    let xpIns = 0;
    let xDel = 0;
    let xIns = 0;
    if (k > -d) {
      const xp = at(d - 1, k - 1);
      if (xp != -1 && xp < n) {
        canDel = true;
        xpDel = xp;
        xDel = xp + 1;
      }
    }
    if (k < d) {
      const xp = at(d - 1, k + 1);
      if (xp != -1 && xp - k - 1 < m) {
        canIns = true;
        xpIns = xp;
        xIns = xp;
      }
    }
    if (canDel && (!canIns || xDel >= xIns)) {
      // Deletion at this step; the snake after it kept x - (xpDel + 1) lines.
      const keeps = x - (xpDel + 1);
      for (let i = 0; i < keeps; i++) opsPush(KEEP);
      opsPush(DEL);
      x = xpDel;
      k = k - 1;
    } else {
      // Insertion at this step; the snake after it kept x - xpIns lines.
      const keeps = x - xpIns;
      for (let i = 0; i < keeps; i++) opsPush(KEEP);
      opsPush(INS);
      x = xpIns;
      k = k + 1;
    }
  }
  // The step-0 snake, from (0, 0) to (at(0, 0), at(0, 0)).
  const keeps0 = at(0, 0);
  for (let i = 0; i < keeps0; i++) opsPush(KEEP);
  // Reverse in place.
  for (let i = 0, j = opsLen - 1; i < j; i++, j--) {
    const t = opsBuf[i];
    opsBuf[i] = opsBuf[j];
    opsBuf[j] = t;
  }
}

// ---------------------------------------------------------------------------
// One case: intern, trim, search, backtrack, runs, changes, hunks, patch.
// ---------------------------------------------------------------------------

function writeLine(op: i32, id: i32): void {
  patchBuf.u8(op);
  const s = i32At(idStartPtr, id);
  const len = i32At(idLenPtr, id);
  const e = s + len;
  // Fast path: no backslash in the line, copy it in one go.
  if (findByte(s, e, 0x5c) < 0) {
    patchBuf.ensure(len + 3);
    if (len > 0) memory.copy(patchBuf.ptr + changetype<usize>(patchBuf.len), changetype<usize>(gInPtr + s), len);
    patchBuf.len += len;
    patchBuf.u8(0x0a);
    if (load<u8>(idBarePtr + changetype<usize>(id)) != 0) {
      patchBuf.u8(0x25); // '%'
      patchBuf.u8(0x0a);
    }
    return;
  }
  patchBuf.ensure(len + 3);
  let p = s;
  while (p < e) {
    if (
      load<u8>(gInPtr + p) == 0x5c &&
      p + 1 < e &&
      load<u8>(gInPtr + p + 1) == 0x72
    ) {
      // A "\r" escape is written back as a real carriage return.
      store<u8>(patchBuf.ptr + changetype<usize>(patchBuf.len), 0x0d);
      patchBuf.len++;
      p += 2;
    } else {
      store<u8>(
        patchBuf.ptr + changetype<usize>(patchBuf.len),
        load<u8>(gInPtr + p)
      );
      patchBuf.len++;
      p++;
    }
  }
  patchBuf.u8(0x0a);
  if (load<u8>(idBarePtr + changetype<usize>(id)) != 0) {
    patchBuf.u8(0x25); // '%'
    patchBuf.u8(0x0a);
  }
}

/** Diffs one case into patchBuf. False only when no search finds a path. */
function diffCase(oS: i32, oE: i32, nS: i32, nE: i32): bool {
  const aCount = splitInto(oS, oE, 0);
  const aBare = splitBare;
  const bCount = splitInto(nS, nE, 1);
  const bBare = splitBare;
  internInit(aCount + bCount);
  A = new Int32Array(aCount);
  aPtr = A.dataStart;
  for (let i = 0; i < aCount; i++) {
    setI32(aPtr, i, intern(lineStartA[i], lineLenA[i], aBare && i == aCount - 1));
  }
  B = new Int32Array(bCount);
  bPtr = B.dataStart;
  for (let j = 0; j < bCount; j++) {
    setI32(bPtr, j, intern(lineStartB[j], lineLenB[j], bBare && j == bCount - 1));
  }

  // The common prefix, then the common suffix of what is left.
  const n = aCount;
  const m = bCount;
  let prefix = 0;
  while (prefix < n && prefix < m && i32At(aPtr, prefix) == i32At(bPtr, prefix)) prefix++;
  let suffix = 0;
  while (
    suffix < n - prefix &&
    suffix < m - prefix &&
    i32At(aPtr, n - 1 - suffix) == i32At(bPtr, m - 1 - suffix)
  )
    suffix++;
  const n2 = n - prefix - suffix;
  const m2 = m - prefix - suffix;

  // The edit script over the trimmed window: the banded search first, the
  // exact search only when it finds no path there.
  const kf = n2 - m2;
  const kLo = (kf < 0 ? kf : 0) - BAND;
  const kHi = (kf > 0 ? kf : 0) + BAND;
  atMode = 0;
  let found = myersBanded(prefix, n2, prefix, m2, kLo, kHi);
  if (!found) {
    atMode = 1;
    found = myersExact(prefix, n2, prefix, m2);
  }
  if (!found) return false;
  backtrack(gD, gK, n2, m2);

  // The edit script over the trimmed window, as merged runs.
  const runKind = new Array<i32>();
  const runCount = new Array<i32>();
  for (let i = 0; i < opsLen; ) {
    const kind = opsBuf[i];
    let j = i + 1;
    while (j < opsLen && opsBuf[j] == kind) j++;
    runKind.push(kind);
    runCount.push(j - i);
    i = j;
  }
  if (prefix > 0) {
    runKind.unshift(KEEP);
    runCount.unshift(prefix);
  }
  if (suffix > 0) {
    runKind.push(KEEP);
    runCount.push(suffix);
  }

  // The change runs: each a stretch of deletions and insertions between
  // two kept lines.
  const chO = new Array<i32>();
  const chP = new Array<i32>();
  const chDels = new Array<i32>();
  const chIns = new Array<i32>();
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (let r = 0; r < runKind.length; r++) {
    const kind = runKind[r];
    const cnt = runCount[r];
    if (kind == KEEP) {
      o += cnt;
      p += cnt;
      continue;
    }
    let ci = chO.length - 1;
    if (
      ci < 0 ||
      chO[ci] + chDels[ci] != o ||
      chP[ci] + chIns[ci] != p
    ) {
      chO.push(o);
      chP.push(p);
      chDels.push(0);
      chIns.push(0);
      ci = chO.length - 1;
    }
    if (kind == DEL) {
      chDels[ci] += cnt;
      o += cnt;
      deleted += cnt;
    } else {
      chIns[ci] += cnt;
      p += cnt;
      inserted += cnt;
    }
  }

  // The hunks: change runs at most 6 kept lines apart share one.
  const hFirst = new Array<i32>();
  const hLast = new Array<i32>();
  for (let c = 0; c < chO.length; c++) {
    if (hFirst.length > 0) {
      const prev = hLast[hLast.length - 1];
      if (chO[c] - (chO[prev] + chDels[prev]) <= 6) {
        hLast[hLast.length - 1] = c;
        continue;
      }
    }
    hFirst.push(c);
    hLast.push(c);
  }

  patchBuf.reset();
  patchBuf.str("makefun-diff/1 old=");
  patchBuf.int(n);
  patchBuf.str(" new=");
  patchBuf.int(m);
  patchBuf.str(" hunks=");
  patchBuf.int(hFirst.length);
  patchBuf.str(" deleted=");
  patchBuf.int(deleted);
  patchBuf.str(" inserted=");
  patchBuf.int(inserted);
  patchBuf.u8(0x0a);
  for (let hi = 0; hi < hFirst.length; hi++) {
    const first = hFirst[hi];
    const last = hLast[hi];
    const oldStart = chO[first] - 3 > 0 ? chO[first] - 3 : 0;
    const newStart = chP[first] - (chO[first] - oldStart);
    const after = aCount - (chO[last] + chDels[last]) < 3
      ? aCount - (chO[last] + chDels[last])
      : 3;
    const oldEnd = chO[last] + chDels[last] + after;
    const newEnd = chP[last] + chIns[last] + after;
    patchBuf.str("@ ");
    patchBuf.int(oldStart + 1);
    patchBuf.u8(0x20);
    patchBuf.int(oldEnd - oldStart);
    patchBuf.u8(0x20);
    patchBuf.int(newStart + 1);
    patchBuf.u8(0x20);
    patchBuf.int(newEnd - newStart);
    patchBuf.u8(0x0a);
    let atPos = oldStart;
    for (let c = first; c <= last; c++) {
      for (; atPos < chO[c]; atPos++) writeLine(0x3d, i32At(aPtr, atPos));
      for (let i = 0; i < chDels[c]; i++) writeLine(0x2d, i32At(aPtr, chO[c] + i));
      for (let i = 0; i < chIns[c]; i++) writeLine(0x2b, i32At(bPtr, chP[c] + i));
      atPos = chO[c] + chDels[c];
    }
    for (; atPos < oldEnd; atPos++) writeLine(0x3d, i32At(aPtr, atPos));
  }
  return true;
}

// ---------------------------------------------------------------------------
// JSON escaping: appends patchBuf to outBuf as one JSON string.
// ---------------------------------------------------------------------------

const HEX: string = "0123456789abcdef";

function appendJsonEscaped(): void {
  outBuf.u8(0x22); // '"'
  let i = 0;
  const n = patchBuf.len;
  while (i < n) {
    // Copy the run up to the next byte that needs escaping, in bulk.
    let j = i;
    while (j < n) {
      const b = load<u8>(patchBuf.ptr + changetype<usize>(j));
      if (b == 0x22 || b == 0x5c || b < 0x20) break;
      j++;
    }
    outBuf.bytes(patchBuf.ptr + changetype<usize>(i), j - i);
    if (j >= n) break;
    const b = load<u8>(patchBuf.ptr + changetype<usize>(j));
    if (b == 0x22) {
      outBuf.str('\\"');
    } else if (b == 0x5c) {
      outBuf.str("\\\\");
    } else if (b == 0x08) {
      outBuf.str("\\b");
    } else if (b == 0x09) {
      outBuf.str("\\t");
    } else if (b == 0x0a) {
      outBuf.str("\\n");
    } else if (b == 0x0c) {
      outBuf.str("\\f");
    } else if (b == 0x0d) {
      outBuf.str("\\r");
    } else {
      outBuf.str("\\u00");
      outBuf.u8(<i32>HEX.charCodeAt(b >> 4));
      outBuf.u8(<i32>HEX.charCodeAt(b & 15));
    }
    i = j + 1;
  }
  outBuf.u8(0x22); // '"'
}

// ---------------------------------------------------------------------------
// Entry point.
// ---------------------------------------------------------------------------

/** True when the file starts with the generated shape's opening. */
function startsWithPat(pat: Uint8Array): bool {
  if (gInLen < pat.length) return false;
  for (let i = 0; i < pat.length; i++) {
    if (inByte(i) != pat[i]) return false;
  }
  return true;
}

/**
 * Diffs every case in the raw cases.json bytes at [inPtr, inPtr + inLen).
 * Returns the length of the answers.json bytes in the output buffer, or -1
 * when the file is not exactly the generated shape (the JS side falls back
 * to the string path then). Read the bytes with outPtr()/outLen().
 */
export function solveCases(inPtr: i32, inLen: i32): i32 {
  gInPtr = inPtr;
  gInLen = inLen;
  if (!startsWithPat(PAT_OPEN)) return -1;
  outBuf.reset();
  outBuf.u8(0x5b); // '['
  let pos = 0;
  let first = true;
  let cases = 0;
  while (true) {
    const oldKey = findPat(pos, PAT_OLD);
    if (oldKey < 0) break;
    if (inByte(oldKey - 1) != 0x7b) return -1; // '{'
    const oS = oldKey + 7;
    const newKey = findPat(oS, PAT_NEW);
    if (newKey < 0) return -1;
    const oE = newKey;
    const nS = newKey + 9;
    const endKey = findPat(nS, PAT_END);
    if (endKey < 0) return -1;
    const nE = endKey;
    if (inByte(nE + 2) != 0x7d) return -1; // '}'
    const c3 = inByte(nE + 3);
    if (c3 != 0x2c && c3 != 0x5d) return -1; // ',' or ']'
    if (!validateSpan(oS, oE)) return -1;
    if (!validateSpan(nS, nE)) return -1;
    if (!first) outBuf.u8(0x2c); // ','
    first = false;
    if (!diffCase(oS, oE, nS, nE)) return -1;
    appendJsonEscaped();
    cases++;
    pos = nE + 4;
  }
  if (cases == 0) return -1;
  outBuf.u8(0x5d); // ']'
  return outBuf.len;
}

/** The output buffer's address (valid until the next solveCases call). */
export function outPtr(): i32 {
  return <i32>outBuf.ptr;
}

/** The output buffer's length in bytes. */
export function outLen(): i32 {
  return outBuf.len;
}

let inputBuf = new Uint8Array(0);

/** Allocates `n` bytes for the input and returns their address; the JS side
 *  writes the raw cases.json bytes there, then calls solveCases. */
export function alloc(n: i32): i32 {
  inputBuf = new Uint8Array(n);
  return <i32>inputBuf.dataStart;
}
