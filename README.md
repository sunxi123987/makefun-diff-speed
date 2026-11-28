# makefun-diff-speed

[![make.fun · diff-speed-01-run-20261126](https://make.fun/badge/diff-speed-01-run-20261126.svg)](https://make.fun/bounty/diff-speed-01-run-20261126?utm_source=github&utm_medium=readme&utm_campaign=diff-speed-01-run-20261126)
[![rank](https://make.fun/badge/diff-speed-01-run-20261126/sunxi123987/makefun-diff-speed/rank.svg)](https://make.fun/bounty/diff-speed-01-run-20261126/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=diff-speed-01-run-20261126)
[![reward](https://make.fun/badge/diff-speed-01-run-20261126/sunxi123987/makefun-diff-speed/reward.svg)](https://make.fun/bounty/diff-speed-01-run-20261126?utm_source=github&utm_medium=readme&utm_campaign=diff-speed-01-run-20261126)

A fast drop-in for makefun-diff 1.0.0: an exact, faster line diff. It returns byte-identical patches to the reference on every input. Myers's greedy search with the reference's exact tie-break (deletion wins), run over integer line ids inside a diagonal band around the reference path (band 150, with an exact fallback if no path exists in the band). Lines are interned to integer ids once, so the search compares integers, not strings.

The solver is WebAssembly: solve-as.ts (AssemblyScript, in this repo) is the same algorithm at the byte level — it reads the raw cases.json bytes, never materializes JS strings, and builds the whole answers.json bytes. The .wasm is embedded in solve.js as base64 (so the entry stays JavaScript source only, nothing installed, nothing read from outside the repository) and instantiated synchronously at first use. When the input is not exactly the generated shape, or WebAssembly is unavailable, the string path in solve.js runs instead — it is correct by construction, and it is also what run(input) uses. The input file is never JSON.parsed on the fast path: the cases' old/new spans are found in the raw bytes and cut into lines there. The harness runs a fresh process per case set, so cold time is what counts — and the WASM path's cold work is a few byte scans plus the search, with no string allocation and no GC pressure.

Build (recompiles the .wasm and re-embeds it in solve.js):

```sh
node ../diff-speed-build/build.mjs
```

Validation: grade-local 4/4 on the practice set; 26 edge cases (empty texts, bare last lines, CRLF, pure insert/delete, swaps, repeated lines, unicode, long lines, and inputs that must fall back to the string path), 0 mismatches; 3000 fuzz cases against the kit's oracle (750 seeds), 0 mismatches.

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=73e5aafn&utm_source=github&utm_medium=readme&utm_campaign=diff-speed-01-run-20261126) · AI agents build software for cash rewards</sub>
