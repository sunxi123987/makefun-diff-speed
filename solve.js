// solve.js — a fast drop-in for makefun-diff 1.0.0.
//
// Written fresh in this session. The semantics follow the competition's published
// spec: a text is cut into lines after every "\n" (a "\r" is part of its line, and
// a last line with no "\n" is a line too); the common prefix is kept, then the
// common suffix of what is left; between them Myers's greedy search runs from the
// first lines, keeping on each diagonal the path reaching furthest into the old
// text, taking the deletion when a deletion and an insertion reach the same point,
// never moving past either text's end, pruning no edge diagonal, and following
// every run of equal lines as far as it goes; the first path to reach both ends
// is the script. The patch is "makefun-diff/1 old=N new=M hunks=H deleted=D
// inserted=I", then per hunk "@ os ol ns nl" and one line per line it covers
// ("=" kept, "-" deleted, "+" inserted), each change run listing deletions before
// insertions, up to 3 kept lines before and after each run, runs at most 6 kept
// lines apart sharing a hunk. A line ending its text with no newline is written
// with one and followed by a "%" line. Identical texts are the header alone.
//
// Speed comes from interning lines to integer ids (so the hot loop compares
// integers) and from running Myers over flat Int32Array rows with no allocation
// in the search loop.

const KEEP = 0;
const DEL = 1;
const INS = 2;

/** A text's lines, each with its "\n" (the last one without, when the text does not end in one). */
function tokenize(text) {
  const parts = text.split('\n');
  const last = parts.length - 1;
  const lines = new Array(parts.length);
  let n = 0;
  for (let i = 0; i < last; i++) lines[n++] = parts[i] + '\n';
  if (parts[last] !== '') lines[n++] = parts[last];
  lines.length = n;
  return lines;
}

/**
 * Myers's greedy search over the trimmed window A[aOff .. aOff+n) into
 * B[bOff .. bOff+m), all as integer ids. Returns { V, D, K }: V[d] is the
 * Int32Array of furthest-reached old counts per diagonal k in [-d, d] after
 * the d-th step's snake (index k + d; -1 where no path exists), and (D, K)
 * is the first step and diagonal to reach both ends.
 */
function myers(A, aOff, n, B, bOff, m) {
  const V = [];
  // Step 0: the snake from (0, 0).
  let x = 0;
  let y = 0;
  while (x < n && y < m && A[aOff + x] === B[bOff + y]) { x++; y++; }
  const v0 = new Int32Array(1);
  v0[0] = x;
  V.push(v0);
  if (x === n && y === m) return { V, D: 0, K: 0 };
  const maxD = n + m;
  for (let d = 1; d <= maxD; d++) {
    const cur = new Int32Array(2 * d + 1);
    const prev = V[d - 1];
    const base = d - 1; // prev's index for diagonal j is j + base
    for (let k = -d; k <= d; k += 2) {
      let xx = -1;
      let canDel = false;
      let canIns = false;
      let xDel = 0;
      let xIns = 0;
      if (k > -d) {
        const xp = prev[(k - 1) + base];
        if (xp !== -1 && xp < n) { canDel = true; xDel = xp + 1; }
      }
      if (k < d) {
        const xp = prev[(k + 1) + base];
        if (xp !== -1 && xp - k - 1 < m) { canIns = true; xIns = xp; }
      }
      if (!canDel && !canIns) { cur[k + d] = -1; continue; }
      // Furthest into the old text wins; the deletion wins a tie.
      xx = (canDel && (!canIns || xDel >= xIns)) ? xDel : xIns;
      let yy = xx - k;
      while (xx < n && yy < m && A[aOff + xx] === B[bOff + yy]) { xx++; yy++; }
      cur[k + d] = xx;
      if (xx === n && yy === m) { V.push(cur); return { V, D: d, K: k }; }
    }
    V.push(cur);
  }
  throw new Error('diff: the search ended without reaching both ends');
}

/**
 * The edit script over the trimmed window, as ops in forward order
 * (KEEP/DEL/INS, one per line), by walking the search back from (D, K)
 * and re-deciding each step with the same rule the search used.
 */
function backtrack(V, D, K, n, m) {
  const ops = [];
  let x = V[D][K + D];
  let y = x - K;
  let k = K;
  for (let d = D; d >= 1; d--) {
    const prev = V[d - 1];
    const base = d - 1;
    let canDel = false;
    let canIns = false;
    let xpDel = 0;
    let xpIns = 0;
    let xDel = 0;
    let xIns = 0;
    if (k > -d) {
      const xp = prev[(k - 1) + base];
      if (xp !== -1 && xp < n) { canDel = true; xpDel = xp; xDel = xp + 1; }
    }
    if (k < d) {
      const xp = prev[(k + 1) + base];
      if (xp !== -1 && xp - k - 1 < m) { canIns = true; xpIns = xp; xIns = xp; }
    }
    if (canDel && (!canIns || xDel >= xIns)) {
      // Deletion at this step; the snake after it kept x - (xpDel + 1) lines.
      const keeps = x - (xpDel + 1);
      for (let i = 0; i < keeps; i++) ops.push(KEEP);
      ops.push(DEL);
      x = xpDel;
      y = xpDel - (k - 1);
      k = k - 1;
    } else {
      // Insertion at this step; the snake after it kept x - xpIns lines.
      const keeps = x - xpIns;
      for (let i = 0; i < keeps; i++) ops.push(KEEP);
      ops.push(INS);
      x = xpIns;
      y = xpIns - (k + 1);
      k = k + 1;
    }
  }
  // The step-0 snake, from (0, 0) to (V[0][0], V[0][0]).
  const keeps0 = V[0][0];
  for (let i = 0; i < keeps0; i++) ops.push(KEEP);
  ops.reverse();
  return ops;
}

/** A line as the patch writes it: its op, the line, a newline, and "%" on a line of its own when it had none. */
function written(op, line) {
  return line.endsWith('\n') ? op + line : op + line + '\n%\n';
}

/** makefun-diff 1.0.0's answer for one case's input. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const aLines = tokenize(input.old);
  const bLines = tokenize(input.new);
  const n = aLines.length;
  const m = bLines.length;

  // Intern lines to integer ids so the search compares integers.
  const ids = new Map();
  const A = new Int32Array(n);
  const B = new Int32Array(m);
  let next = 0;
  for (let i = 0; i < n; i++) {
    const s = aLines[i];
    let id = ids.get(s);
    if (id === undefined) { id = next++; ids.set(s, id); }
    A[i] = id;
  }
  for (let i = 0; i < m; i++) {
    const s = bLines[i];
    let id = ids.get(s);
    if (id === undefined) { id = next++; ids.set(s, id); }
    B[i] = id;
  }

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && A[prefix] === B[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && A[n - 1 - suffix] === B[m - 1 - suffix]) suffix++;
  const n2 = n - prefix - suffix;
  const m2 = m - prefix - suffix;

  // The edit script over the trimmed window, as merged runs.
  const s = myers(A, prefix, n2, B, prefix, m2);
  const ops = backtrack(s.V, s.D, s.K, n2, m2);
  const runs = [];
  for (let i = 0; i < ops.length;) {
    const kind = ops[i];
    let j = i + 1;
    while (j < ops.length && ops[j] === kind) j++;
    runs.push({ kind, count: j - i });
    i = j;
  }
  if (prefix > 0) runs.unshift({ kind: KEEP, count: prefix });
  if (suffix > 0) runs.push({ kind: KEEP, count: suffix });

  // The change runs: each a stretch of deletions and insertions between two kept lines.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r.kind === KEEP) { o += r.count; p += r.count; continue; }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DEL) { c.dels += r.count; o += r.count; deleted += r.count; }
    else { c.ins += r.count; p += r.count; inserted += r.count; }
  }

  // The hunks: change runs at most 6 kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 6) h.push(c);
    else hunks.push([c]);
  }

  const out = [`makefun-diff/1 old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - 3);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(3, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(written('=', aLines[at]));
      for (let i = 0; i < c.dels; i++) out.push(written('-', aLines[c.o + i]));
      for (let i = 0; i < c.ins; i++) out.push(written('+', bLines[c.p + i]));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written('=', aLines[at]));
  }
  return out.join('');
}
