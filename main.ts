// main.ts — the program the harness runs: `node /bot/main.ts` (node22).
// It reads every case from /input/cases.json (a JSON array of {id, input}),
// answers each one alone with runCases() from solve.js, and writes
// /output/answers.json: a JSON array of the answers, one per case and in the
// cases' order. Outside a container MAKEFUN_INPUT_DIR and MAKEFUN_OUTPUT_DIR
// stand in for /input and /output.

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setFlagsFromString } from 'node:v8';

// V8's incremental marking off, set before solve.js is imported so all of its
// work runs under it (the house baseline runs with --no-incremental-marking,
// and an entry may tune V8's flags too).
setFlagsFromString('--no-incremental-marking');

/** solve.js, imported by its URL (a .js module carries no types) and typed by its contract. */
const { runCases } = (await import(new URL('./solve.js', import.meta.url).href)) as {
  runCases: (raw: string) => unknown[];
};

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

const raw = readFileSync(join(INPUT_DIR, 'cases.json'), 'utf8');
// The raw file string, not a parsed object: runCases() finds each case's
// old/new spans in it and cuts them into lines there, so the file is never
// JSON.parsed (the harness runs a fresh process per case, and the parse was
// a fifth of the cold time). runCases() falls back to JSON.parse if the file
// is not exactly the generated shape.
const answers = runCases(raw);
writeFileSync(join(OUTPUT_DIR, 'answers.json'), JSON.stringify(answers));
