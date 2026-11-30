#!/usr/bin/env node
// @ts-check
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const htmlPath = path.join(ROOT, 'Insight faktagigiV2.html');
const html = fs.readFileSync(htmlPath, 'utf8');

// 1. Extract inline script from Insight faktagigiV2.html and verify JS syntax + TS compiler check
const m = html.match(/<script>([\s\S]*?)<\/script>/);
if (!m) {
  console.error('FAIL: inline <script> not found in Insight faktagigiV2.html');
  process.exit(1);
}
const inlineJs = m[1];
new vm.Script(inlineJs, {filename: 'Insight faktagigiV2.html'});
console.log('PASS: Inline HTML script syntax OK');

// Write temp .js file for TypeScript typecheck on inline browser script (DOM lib)
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fktgg-tc-'));
const tmpScript = path.join(tmpDir, 'inline-dashboard.js');
fs.writeFileSync(tmpScript, inlineJs, 'utf8');

const tscBin = path.join(ROOT, 'node_modules', '.bin', 'tsc');
try {
  // 2. Typecheck backend API + server + scripts via tsconfig.json
  execFileSync(tscBin, ['-p', path.join(ROOT, 'tsconfig.json')], {stdio: 'inherit'});
  console.log('PASS: Backend & scripts TypeScript checkJs OK');

  // 3. Typecheck extracted HTML browser script with DOM + ES2022 libs
  execFileSync(
    tscBin,
    [
      '--ignoreConfig',
      '--noEmit',
      '--allowJs',
      '--checkJs',
      '--strict', 'false',
      '--target', 'ES2022',
      '--lib', 'ES2022,DOM,DOM.Iterable',
      '--skipLibCheck',
      tmpScript,
    ],
    {stdio: 'inherit'},
  );
  console.log('PASS: Frontend inline script TypeScript checkJs OK');
} finally {
  fs.rmSync(tmpDir, {recursive: true, force: true});
}
