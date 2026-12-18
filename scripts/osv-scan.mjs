#!/usr/bin/env node
// Repeatable OSV.dev scan over the three npm lockfiles and the vendored browser
// libraries. Exit codes: 0 clean, 1 advisories found, 2 scan error.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  VENDORED_LIBRARIES,
  collectPackages,
  formatText,
  packagesFromLockfile,
  scanPackages,
} from './lib/osv-scan.mjs';

export const DEFAULT_LOCKFILES = ['package-lock.json', 'app/package-lock.json', 'server/package-lock.json'];

const USAGE = `Usage: node scripts/osv-scan.mjs [options]

Queries OSV.dev for every package@version in the npm lockfiles (and vendored
browser libraries). Exits 1 when any advisory is found.

Options:
  --lockfile <path>   scan only this lockfile (repeatable)
  --no-vendor         skip the vendored browser libraries
  --json              print machine-readable JSON
  --help              show this help
`;

export function parseArgs(argv) {
  const opts = { json: false, lockfiles: [], vendor: true, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') opts.json = true;
    else if (arg === '--no-vendor') opts.vendor = false;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--lockfile') {
      const next = argv[i + 1];
      if (!next) throw new Error('--lockfile needs a path');
      opts.lockfiles.push(next);
      i += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  const out = deps.stdout || process.stdout;
  const err = deps.stderr || process.stderr;
  const root = deps.root || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    err.write(`${e.message}\n`);
    return 2;
  }
  if (opts.help) {
    out.write(USAGE);
    return 0;
  }

  try {
    const files = opts.lockfiles.length
      ? opts.lockfiles.map(file => path.resolve(file))
      : DEFAULT_LOCKFILES.map(file => path.join(root, file));
    const entries = files.map(file => {
      const lock = JSON.parse(fs.readFileSync(file, 'utf8'));
      return {
        source: path.relative(root, file).split(path.sep).join('/') || path.basename(file),
        packages: packagesFromLockfile(lock),
      };
    });
    if (opts.vendor) {
      for (const lib of VENDORED_LIBRARIES) {
        entries.push({ source: lib.file, packages: [{ name: lib.name, version: lib.version }] });
      }
    }
    const packages = collectPackages(entries);
    const result = await scanPackages(packages, { fetchImpl: deps.fetchImpl });
    const payload = {
      ...result,
      scannedFiles: entries.map(e => e.source),
    };
    out.write(opts.json ? `${JSON.stringify(payload, null, 2)}\n` : `${formatText(result)}\n`);
    return result.summary.affectedPackages > 0 ? 1 : 0;
  } catch (e) {
    err.write(`OSV scan failed: ${e.message}\n`);
    return 2;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main();
}
