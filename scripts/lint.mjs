#!/usr/bin/env node
// Zero-dependency static checks for the integrated playtester.
// Scans .ts/.tsx/.mjs sources under src, bin, tests, tools and scripts.

import { readdirSync, readFileSync } from 'node:fs';
import { extname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const ROOTS = ['src', 'bin', 'tests', 'tools', 'scripts'];
const SCANNED_EXTENSIONS = new Set(['.ts', '.tsx', '.mjs']);
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'coverage', '.playwright', 'test-results']);

// The project runs TypeScript natively in Node (allowImportingTsExtensions), so
// relative imports in src/ and bin/ must carry an explicit .ts/.tsx extension.
// This rule was narrowed from forbidding extensions: the entire tree uses them.
const EXPLICIT_EXTENSION_ROOTS = new Set(['src', 'bin']);
const CODE_EXTENSIONS = new Set(['.ts', '.tsx']);
const ASSET_EXTENSIONS = new Set([
  '.css', '.scss', '.sass', '.less', '.json', '.svg', '.png', '.jpg', '.jpeg',
  '.gif', '.webp', '.avif', '.ico', '.wasm', '.txt', '.html', '.htm', '.xml',
  '.yaml', '.yml', '.graphql', '.gql',
]);
const IMPORT_PATTERN = /(?:\bfrom\s*|\bimport\s*(?:\(\s*)?|\brequire\s*\(\s*)(['"])([^'"]+)\1/g;
// Escapes keep the marker words out of this script's own scan.
const UNRESOLVED_MARKER = /\b(?:T\u004FDO|F\u0049XME)\b/i;
const RESOLVED_MARKER = /\(resolved\)/i;

/** @type {{file: string, line: number, rule: string, message: string}[]} */
const violations = [];

function report(file, line, rule, message) {
  violations.push({ file, line, rule, message });
}

function collect(directory, found) {
  let entries;
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch {
    return; // A missing optional directory (for example scripts/) is not an error.
  }
  for (const entry of entries) {
    const fullPath = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) collect(fullPath, found);
    } else if (entry.isFile() && SCANNED_EXTENSIONS.has(extname(entry.name).toLowerCase())) {
      found.push(fullPath);
    }
  }
}

const files = [];
for (const root of ROOTS) collect(join(ROOT, root), files);
files.sort();

for (const file of files) {
  const name = relative(ROOT, file).split(sep).join('/');
  const checkExtensions = EXPLICIT_EXTENSION_ROOTS.has(name.split('/')[0]);
  const text = readFileSync(file, 'utf8');
  const lines = text.split(/\r?\n/);

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const lineNumber = index + 1;

    if (/[ \t]+$/.test(line)) report(name, lineNumber, 'trailing-whitespace', 'trailing whitespace');
    if (/^[ \t]*\t/.test(line)) report(name, lineNumber, 'tab-indentation', 'tab character in indentation');

    if (UNRESOLVED_MARKER.test(line) && !RESOLVED_MARKER.test(line)) {
      const kind = line.match(UNRESOLVED_MARKER)[0].toUpperCase();
      report(name, lineNumber, 'unresolved-marker', `unresolved ${kind} marker`);
    }

    if (!checkExtensions) continue;
    IMPORT_PATTERN.lastIndex = 0;
    for (let match = IMPORT_PATTERN.exec(line); match; match = IMPORT_PATTERN.exec(line)) {
      const specifier = match[2];
      if (!specifier.startsWith('./') && !specifier.startsWith('../')) continue;
      const pathOnly = specifier.split(/[?#]/, 1)[0];
      const extension = extname(pathOnly).toLowerCase();
      if (!CODE_EXTENSIONS.has(extension) && !ASSET_EXTENSIONS.has(extension)) {
        report(name, lineNumber, 'explicit-extension',
          `relative import "${specifier}" needs an explicit .ts/.tsx extension`);
      }
    }
  }
}

for (const violation of violations) {
  console.log(`${violation.file}:${violation.line}: ${violation.rule}: ${violation.message}`);
}
console.log(`Lint: checked ${files.length} file(s), found ${violations.length} violation(s).`);
if (violations.length > 0) process.exitCode = 1;
