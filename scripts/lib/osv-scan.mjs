// OSV.dev advisory lookup for locked npm dependencies and vendored browser bundles.
// Pure helpers + a thin injected-fetch scanner so tests can run offline.

export const OSV_BATCH_URL = 'https://api.osv.dev/v1/querybatch';
export const OSV_VULN_URL = 'https://api.osv.dev/v1/vulns/';
export const BATCH_SIZE = 100;

// Versions are read from the vendor banners; osv-scan.test.js pins them so an
// upgrade of a vendored file without updating this list fails the test suite.
export const VENDORED_LIBRARIES = [
  { file: 'vendor/chart.umd.min.js', name: 'chart.js', version: '4.4.1' },
  { file: 'vendor/chartjs-plugin-annotation.min.js', name: 'chartjs-plugin-annotation', version: '3.0.1' },
  { file: 'vendor/chartjs-plugin-zoom.min.js', name: 'chartjs-plugin-zoom', version: '2.0.1' },
  { file: 'vendor/hammer.min.js', name: 'hammerjs', version: '2.0.7' },
  { file: 'vendor/papaparse.min.js', name: 'papaparse', version: '5.4.1' },
];

export function packageNameFromPath(key) {
  const marker = 'node_modules/';
  const idx = key.lastIndexOf(marker);
  if (idx === -1) return null;
  const rest = key.slice(idx + marker.length);
  return rest || null;
}

export function packagesFromLockfile(lock) {
  if (!lock || typeof lock !== 'object') throw new Error('not a lockfile object');
  const out = [];
  if (lock.packages && typeof lock.packages === 'object') {
    for (const [key, entry] of Object.entries(lock.packages)) {
      if (!key || !entry || !entry.version || entry.link) continue;
      const name = entry.name || packageNameFromPath(key);
      if (name) out.push({ name, version: String(entry.version) });
    }
    return out;
  }
  if (lock.dependencies && typeof lock.dependencies === 'object') {
    const visit = deps => {
      for (const [name, entry] of Object.entries(deps || {})) {
        if (!entry || !entry.version) continue;
        out.push({ name, version: String(entry.version) });
        if (entry.dependencies) visit(entry.dependencies);
      }
    };
    visit(lock.dependencies);
  }
  return out;
}

export function collectPackages(entries) {
  const byKey = new Map();
  for (const { source, packages } of entries) {
    for (const pkg of packages) {
      const key = `${pkg.name}@${pkg.version}`;
      if (!byKey.has(key)) byKey.set(key, { name: pkg.name, version: pkg.version, sources: new Set() });
      byKey.get(key).sources.add(source);
    }
  }
  return [...byKey.values()]
    .map(entry => ({
      name: entry.name,
      version: entry.version,
      sources: [...entry.sources].sort(),
    }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
}

export function chunk(items, size) {
  if (!Number.isInteger(size) || size < 1) throw new Error('chunk size must be a positive integer');
  const out = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export function severityOf(vuln) {
  const raw = vuln?.database_specific?.severity
    || vuln?.affected?.[0]?.ecosystem_specific?.severity
    || '';
  const value = String(raw).toLowerCase();
  if (value === 'medium') return 'moderate';
  if (['critical', 'high', 'moderate', 'low'].includes(value)) return value;
  return 'unknown';
}

const defaultSleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function fetchJson(fetchImpl, url, options = {}, { retries = 3, sleep = defaultSleep, timeoutMs = 20000 } = {}) {
  for (let attempt = 0; ; attempt += 1) {
    let res;
    let err;
    try {
      const signal = typeof AbortSignal !== 'undefined' && AbortSignal.timeout
        ? AbortSignal.timeout(timeoutMs)
        : undefined;
      res = await fetchImpl(url, { ...options, signal });
    } catch (e) {
      err = e;
    }
    if (!err && res.ok) return res.json();
    const status = res?.status;
    const retryable = Boolean(err) || status === 429 || status >= 500;
    if (!retryable || attempt >= retries) {
      if (err) throw new Error(`OSV request failed: ${err.message}`);
      throw new Error(`OSV ${url} returned HTTP ${status}`);
    }
    const retryAfter = Number(res?.headers?.get?.('retry-after'));
    const waitMs = Number.isFinite(retryAfter) && retryAfter > 0
      ? Math.min(retryAfter * 1000, 10000)
      : 500 * (2 ** attempt);
    await sleep(waitMs);
  }
}

async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const idx = next;
      next += 1;
      results[idx] = await worker(items[idx], idx);
    }
  });
  await Promise.all(runners);
  return results;
}

export async function scanPackages(packages, options = {}) {
  const {
    fetchImpl = globalThis.fetch,
    batchSize = BATCH_SIZE,
    concurrency = 6,
    retries = 3,
    sleep = defaultSleep,
  } = options;
  if (typeof fetchImpl !== 'function') throw new Error('no fetch implementation available');
  const httpOpts = { retries, sleep };

  const hits = [];
  for (const group of chunk(packages, batchSize)) {
    const queries = group.map(p => ({ package: { name: p.name, ecosystem: 'npm' }, version: p.version }));
    const body = await fetchJson(fetchImpl, OSV_BATCH_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ queries }),
    }, httpOpts);
    const results = body?.results;
    if (!Array.isArray(results) || results.length !== group.length) {
      throw new Error(`OSV querybatch returned ${Array.isArray(results) ? results.length : 'no'} results for ${group.length} queries`);
    }
    group.forEach((pkg, idx) => {
      const ids = (results[idx]?.vulns || []).map(v => v?.id).filter(Boolean);
      if (ids.length) hits.push({ ...pkg, ids: [...new Set(ids)].sort() });
    });
  }

  const ids = [...new Set(hits.flatMap(h => h.ids))].sort();
  const details = await mapLimit(ids, concurrency, async id => {
    const vuln = await fetchJson(fetchImpl, OSV_VULN_URL + encodeURIComponent(id), {}, httpOpts);
    return [id, vuln];
  });
  const byId = new Map(details);

  const findings = hits.map(hit => {
    const advisories = [];
    for (const id of hit.ids) {
      const vuln = byId.get(id);
      if (!vuln || vuln.withdrawn) continue;
      advisories.push({
        id,
        severity: severityOf(vuln),
        aliases: Array.isArray(vuln.aliases) ? vuln.aliases : [],
        summary: vuln.summary || '',
      });
    }
    advisories.sort((a, b) => a.id.localeCompare(b.id));
    return { ...hit, advisories };
  }).filter(finding => finding.advisories.length > 0);

  const distinct = new Map();
  const bySeverity = { critical: 0, high: 0, moderate: 0, low: 0, unknown: 0 };
  for (const finding of findings) {
    for (const advisory of finding.advisories) {
      if (!distinct.has(advisory.id)) distinct.set(advisory.id, advisory.severity);
    }
  }
  for (const severity of distinct.values()) bySeverity[severity] += 1;

  return {
    findings,
    summary: {
      queriedPackages: packages.length,
      affectedPackages: findings.length,
      advisoryMatches: findings.reduce((n, f) => n + f.advisories.length, 0),
      distinctAdvisories: distinct.size,
      bySeverity,
    },
  };
}

export function formatText(result) {
  const s = result.summary;
  const lines = [
    `OSV scan: ${s.queriedPackages} package${s.queriedPackages === 1 ? '' : 's'} queried — `
    + `${s.advisoryMatches} advisory matches, ${s.distinctAdvisories} distinct advisories across `
    + `${s.affectedPackages} package instance${s.affectedPackages === 1 ? '' : 's'}`,
  ];
  if (!s.affectedPackages) {
    lines.push('No known advisories found.');
    return lines.join('\n');
  }
  const severity = Object.entries(s.bySeverity)
    .filter(([, n]) => n > 0)
    .map(([name, n]) => `${n} ${name}`)
    .join(', ');
  lines.push(`Severity (distinct advisories): ${severity || 'unknown'}`);
  for (const finding of result.findings) {
    lines.push(`- ${finding.name}@${finding.version} (${finding.sources.join(', ')})`);
    for (const advisory of finding.advisories) {
      const aliases = advisory.aliases?.length ? ` [${advisory.aliases.join(', ')}]` : '';
      const summary = advisory.summary ? ` — ${advisory.summary}` : '';
      lines.push(`    ${advisory.severity.toUpperCase()} ${advisory.id}${aliases}${summary}`);
    }
  }
  return lines.join('\n');
}
