'use strict';

// Item 147: the item-142 manual OSV scan (which found 67 advisories that
// npm audit missed) is now a checked-in, repeatable command. These tests cover
// lockfile parsing, batching/dedupe, retries, withdrawn advisories, the CLI
// exit contract and the vendored-library version manifest — all offline.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '../..');

let lib;
let cli;
beforeAll(async () => {
  lib = await import('../../scripts/lib/osv-scan.mjs');
  cli = await import('../../scripts/osv-scan.mjs');
});

function jsonResponse(body, { status = 200, headers = {} } = {}) {
  const normalized = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: name => normalized[name.toLowerCase()] ?? null },
    json: async () => body,
  };
}

function collect() {
  let text = '';
  return { write(chunk) { text += chunk; }, get text() { return text; } };
}

describe('lockfile parsing', () => {
  test('v3 lockfile: skips root and links, derives scoped/nested names, honours entry.name', () => {
    const lock = {
      lockfileVersion: 3,
      packages: {
        '': { name: 'root', version: '1.0.0' },
        'node_modules/a': { version: '1.0.0' },
        'node_modules/@scope/b': { version: '2.0.0' },
        'node_modules/c/node_modules/d': { version: '3.0.0' },
        'node_modules/alias': { name: 'real-pkg', version: '4.0.0' },
        'node_modules/linked': { version: '5.0.0', link: true },
        'node_modules/no-version': {},
      },
    };
    expect(lib.packagesFromLockfile(lock)).toEqual([
      { name: 'a', version: '1.0.0' },
      { name: '@scope/b', version: '2.0.0' },
      { name: 'd', version: '3.0.0' },
      { name: 'real-pkg', version: '4.0.0' },
    ]);
  });

  test('v1 lockfile dependencies are walked recursively', () => {
    const lock = {
      dependencies: {
        a: { version: '1.0.0', dependencies: { b: { version: '2.0.0' } } },
        c: { version: '3.0.0' },
      },
    };
    expect(lib.packagesFromLockfile(lock)).toEqual([
      { name: 'a', version: '1.0.0' },
      { name: 'b', version: '2.0.0' },
      { name: 'c', version: '3.0.0' },
    ]);
  });

  test('collectPackages dedupes name@version and keeps every source', () => {
    const packages = lib.collectPackages([
      { source: 'a-lock', packages: [{ name: 'x', version: '1.0.0' }, { name: 'y', version: '2.0.0' }] },
      { source: 'b-lock', packages: [{ name: 'x', version: '1.0.0' }] },
    ]);
    expect(packages).toEqual([
      { name: 'x', version: '1.0.0', sources: ['a-lock', 'b-lock'] },
      { name: 'y', version: '2.0.0', sources: ['a-lock'] },
    ]);
  });

  test('chunk splits evenly and rejects a bad size', () => {
    expect(lib.chunk([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
    expect(() => lib.chunk([1], 0)).toThrow(/positive integer/);
  });

  test('the repo lockfiles parse to real packages', () => {
    for (const file of cli.DEFAULT_LOCKFILES) {
      const lock = JSON.parse(fs.readFileSync(path.join(ROOT, file), 'utf8'));
      expect(lib.packagesFromLockfile(lock).length).toBeGreaterThan(10);
    }
  });
});

describe('severity classification', () => {
  test('reads database_specific, normalises medium to moderate, falls back to ecosystem', () => {
    expect(lib.severityOf({ database_specific: { severity: 'CRITICAL' } })).toBe('critical');
    expect(lib.severityOf({ database_specific: { severity: 'MEDIUM' } })).toBe('moderate');
    expect(lib.severityOf({ affected: [{ ecosystem_specific: { severity: 'HIGH' } }] })).toBe('high');
    expect(lib.severityOf({})).toBe('unknown');
  });
});

describe('scanPackages', () => {
  test('batches queries by 100, dedupes detail lookups, drops withdrawn advisories', async () => {
    const packages = Array.from({ length: 205 }, (_, i) => ({
      name: i === 0 ? 'vuln-a' : `p${i}`,
      version: '1.0.0',
      sources: ['lock'],
    }));
    const batchSizes = [];
    const detailIds = [];
    const fetchImpl = async (url, opts) => {
      if (url === lib.OSV_BATCH_URL) {
        const queries = JSON.parse(opts.body).queries;
        batchSizes.push(queries.length);
        return jsonResponse({
          results: queries.map(q => (q.package.name === 'vuln-a'
            ? { vulns: [{ id: 'GHSA-aaa' }, { id: 'GHSA-bbb' }] }
            : {})),
        });
      }
      const id = decodeURIComponent(url.slice(lib.OSV_VULN_URL.length));
      detailIds.push(id);
      if (id === 'GHSA-aaa') {
        return jsonResponse({
          id,
          summary: 'Critical issue',
          aliases: ['CVE-1'],
          database_specific: { severity: 'CRITICAL' },
        });
      }
      return jsonResponse({ id, withdrawn: '2026-01-01T00:00:00Z', database_specific: { severity: 'LOW' } });
    };

    const result = await lib.scanPackages(packages, { fetchImpl });
    expect(batchSizes).toEqual([100, 100, 5]);
    expect(detailIds.sort()).toEqual(['GHSA-aaa', 'GHSA-bbb']);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0].advisories).toEqual([
      { id: 'GHSA-aaa', severity: 'critical', aliases: ['CVE-1'], summary: 'Critical issue' },
    ]);
    expect(result.summary).toEqual({
      queriedPackages: 205,
      affectedPackages: 1,
      advisoryMatches: 1,
      distinctAdvisories: 1,
      bySeverity: { critical: 1, high: 0, moderate: 0, low: 0, unknown: 0 },
    });
  });

  test('same advisory on two packages is fetched once and counted as two matches, one distinct', async () => {
    const packages = [
      { name: 'a', version: '1.0.0', sources: ['lock'] },
      { name: 'b', version: '2.0.0', sources: ['lock'] },
    ];
    let detailCalls = 0;
    const fetchImpl = async (url) => {
      if (url === lib.OSV_BATCH_URL) {
        return jsonResponse({ results: [{ vulns: [{ id: 'GHSA-shared' }] }, { vulns: [{ id: 'GHSA-shared' }] }] });
      }
      detailCalls += 1;
      return jsonResponse({ id: 'GHSA-shared', database_specific: { severity: 'HIGH' } });
    };
    const result = await lib.scanPackages(packages, { fetchImpl });
    expect(detailCalls).toBe(1);
    expect(result.summary.advisoryMatches).toBe(2);
    expect(result.summary.distinctAdvisories).toBe(1);
    expect(result.summary.affectedPackages).toBe(2);
    expect(result.summary.bySeverity.high).toBe(1);
  });

  test('retries 429 with Retry-After, then succeeds', async () => {
    const waits = [];
    let calls = 0;
    const fetchImpl = async () => {
      calls += 1;
      if (calls === 1) return jsonResponse({}, { status: 429, headers: { 'Retry-After': '2' } });
      return jsonResponse({ results: [{}] });
    };
    const result = await lib.scanPackages(
      [{ name: 'a', version: '1.0.0', sources: ['lock'] }],
      { fetchImpl, sleep: async ms => waits.push(ms) },
    );
    expect(calls).toBe(2);
    expect(waits).toEqual([2000]);
    expect(result.summary.affectedPackages).toBe(0);
  });

  test('rejects a mismatched batch response and a non-retryable 404', async () => {
    await expect(lib.scanPackages(
      [{ name: 'a', version: '1.0.0', sources: ['lock'] }, { name: 'b', version: '1.0.0', sources: ['lock'] }],
      { fetchImpl: async () => jsonResponse({ results: [{}] }) },
    )).rejects.toThrow(/returned 1 results for 2 queries/);

    let calls = 0;
    await expect(lib.scanPackages(
      [{ name: 'a', version: '1.0.0', sources: ['lock'] }],
      { fetchImpl: async () => { calls += 1; return jsonResponse({}, { status: 404 }); } },
    )).rejects.toThrow(/HTTP 404/);
    expect(calls).toBe(1);
  });
});

describe('formatText', () => {
  test('prints a clean summary and a readable findings list', () => {
    const clean = lib.formatText({
      findings: [],
      summary: { queriedPackages: 3, affectedPackages: 0, advisoryMatches: 0, distinctAdvisories: 0, bySeverity: { critical: 0, high: 0, moderate: 0, low: 0, unknown: 0 } },
    });
    expect(clean).toContain('3 packages queried');
    expect(clean).toContain('No known advisories found.');

    const found = lib.formatText({
      findings: [{
        name: 'vite', version: '5.4.21', sources: ['app/package-lock.json'],
        advisories: [{ id: 'GHSA-1', severity: 'critical', aliases: ['CVE-9'], summary: 'Bad' }],
      }],
      summary: { queriedPackages: 3, affectedPackages: 1, advisoryMatches: 1, distinctAdvisories: 1, bySeverity: { critical: 1, high: 0, moderate: 0, low: 0, unknown: 0 } },
    });
    expect(found).toContain('CRITICAL GHSA-1 [CVE-9] — Bad');
    expect(found).toContain('vite@5.4.21 (app/package-lock.json)');
  });
});

describe('CLI', () => {
  let tmpDir;
  let lockfile;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'osv-scan-test-'));
    lockfile = path.join(tmpDir, 'package-lock.json');
    fs.writeFileSync(lockfile, JSON.stringify({
      lockfileVersion: 3,
      packages: { '': { name: 't', version: '1.0.0' }, 'node_modules/a': { version: '1.0.0' } },
    }));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const cleanFetch = async (url) => {
    if (url === lib.OSV_BATCH_URL) return jsonResponse({ results: [{}] });
    throw new Error(`unexpected ${url}`);
  };

  test('exits 0 on a clean scan', async () => {
    const stdout = collect();
    const stderr = collect();
    const code = await cli.main(['--lockfile', lockfile, '--no-vendor'], {
      root: tmpDir, fetchImpl: cleanFetch, stdout, stderr,
    });
    expect(code).toBe(0);
    expect(stdout.text).toContain('0 advisory matches');
    expect(stderr.text).toBe('');
  });

  test('exits 1 on findings and supports --json', async () => {
    const fetchImpl = async (url) => {
      if (url === lib.OSV_BATCH_URL) return jsonResponse({ results: [{ vulns: [{ id: 'GHSA-x' }] }] });
      return jsonResponse({ id: 'GHSA-x', summary: 'Problem', database_specific: { severity: 'HIGH' } });
    };
    const stdout = collect();
    const code = await cli.main(['--lockfile', lockfile, '--no-vendor', '--json'], {
      root: tmpDir, fetchImpl, stdout, stderr: collect(),
    });
    expect(code).toBe(1);
    const payload = JSON.parse(stdout.text);
    expect(payload.summary.affectedPackages).toBe(1);
    expect(payload.findings[0].advisories[0]).toMatchObject({ id: 'GHSA-x', severity: 'high' });
    expect(payload.scannedFiles).toEqual(['package-lock.json']);
  });

  test('exits 2 on missing lockfile, bad arguments, and prints help on --help', async () => {
    const missingErr = collect();
    expect(await cli.main(['--lockfile', path.join(tmpDir, 'missing.json'), '--no-vendor'], {
      root: tmpDir, fetchImpl: cleanFetch, stdout: collect(), stderr: missingErr,
    })).toBe(2);
    expect(missingErr.text).toContain('OSV scan failed');

    const badErr = collect();
    expect(await cli.main(['--nope'], {
      root: tmpDir, fetchImpl: cleanFetch, stdout: collect(), stderr: badErr,
    })).toBe(2);
    expect(badErr.text).toContain('Unknown argument: --nope');

    const helpOut = collect();
    expect(await cli.main(['--help'], {
      root: tmpDir, fetchImpl: cleanFetch, stdout: helpOut, stderr: collect(),
    })).toBe(0);
    expect(helpOut.text).toContain('Queries OSV.dev');
  });
});

describe('vendored browser libraries', () => {
  test('every manifest entry matches the version banner in its shipped file', () => {
    for (const entry of lib.VENDORED_LIBRARIES) {
      const banner = fs.readFileSync(path.join(ROOT, entry.file), 'utf8').slice(0, 800);
      expect(banner).toContain(entry.version);
    }
  });
});
