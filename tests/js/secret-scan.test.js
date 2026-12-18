'use strict';

// Continuous security guard: no tracked file may contain a private key, cloud/API token
// or a hard-coded credential literal. The audit cadence (item 079) found the tree clean,
// but without a test a future commit could add a live token and CI would stay green.
//
// Files are enumerated with `git ls-files`, so untracked local secrets (`.dev.vars`,
// `.secrets/`) are irrelevant while anything committed is covered. Generated lockfiles,
// vendored third-party bundles and binary/HTML artifacts are skipped; the test file
// itself is skipped so its rule patterns do not match their own source.

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const REPO = path.resolve(__dirname, '../..');
const SELF = 'tests/js/secret-scan.test.js';

const RULES = [
    ['private-key', /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/],
    ['aws-access-key-id', /\b(?:AKIA|ASIA|AGPA|AIDA|AROA|AIPA|ANPA|ANVA)[0-9A-Z]{16}\b/],
    ['github-token', /\b(?:gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{20,})\b/],
    ['slack-token', /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/],
    ['api-key', /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}\b/],
    ['jwt', /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/],
    ['assigned-secret', /\b(?:api[_-]?key|secret|password|token)\s*[:=]\s*["'][^"'\s]{16,}["']/i],
    // Dotenv / wrangler vars / YAML credentials are commonly unquoted; the quoted rule above
    // misses them. Values need 12+ chars so short flags (--token=dev) don't match, and
    // quotes/angle brackets/braces/brackets are excluded so placeholders and template
    // interpolations are ignored.
    ['unquoted-secret-assignment', /(?:^|\n)[ \t]*(?:export[ \t]+)?["']?(?:[A-Za-z_][A-Za-z0-9_-]*?)?(?:secret|token|password|passwd|api[_-]?key|private[_-]?key|access[_-]?key)[A-Za-z0-9_-]*["']?[ \t]*[:=][ \t]*([^\s"'`<>{}\[\]]{12,})/i],
    // Provider tokens with fixed prefixes/lengths that the generic assignment rules miss
    // when pasted bare into code, docs, logs or config (item 194).
    ['google-api-key', /\bAIza[0-9A-Za-z_-]{35}\b/],
    ['gitlab-token', /\bglpat-[A-Za-z0-9_-]{20,}\b/],
    ['npm-token', /\bnpm_[A-Za-z0-9]{36}\b/],
    ['stripe-key', /\b[sr]k_(?:live|test)_[A-Za-z0-9]{20,}\b/],
    ['sendgrid-key', /\bSG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}\b/],
    ['digitalocean-token', /\bdop_v1_[a-f0-9]{64}\b/],
    ['huggingface-token', /\bhf_[A-Za-z0-9]{34}\b/],
    ['twilio-key', /\bSK[0-9a-f]{32}\b/],
    // Credentials embedded in a URL userinfo segment, e.g. https://user:pass@host.
    ['basic-auth-url', /\b[a-z][a-z0-9+.-]*:\/\/[^\/\s:@]+:[^\/\s@]{8,}@/i],
    ['bearer-token', /\bBearer\s+[A-Za-z0-9._~+\/-]{24,}={0,2}\b/],
];

function scanText(text) {
    const hits = [];
    for (const [rule, re] of RULES) {
        const match = text.match(re);
        if (match) hits.push({ rule, sample: match[0].slice(0, 40) });
    }
    return hits;
}

function skipFile(file) {
    if (file === SELF) return true;
    if (/(^|\/)(package-lock\.json)$/.test(file)) return true;
    if (/^(vendor|app\/dist-bundle)\//.test(file)) return true;
    return false;
}

function trackedFiles() {
    return execFileSync('git', ['ls-files', '-z'], { cwd: REPO, maxBuffer: 16 * 1024 * 1024 })
        .toString('utf8')
        .split('\0')
        .filter(Boolean);
}

describe('scanText', () => {
    test.each([
        ['private key block', '-----BEGIN ' + 'RSA PRIVATE KEY-----\nMIIE...'],
        ['AWS key id', 'AKIA' + 'ABCDEFGHIJKLMNOP'],
        ['GitHub token', 'ghp_' + 'a'.repeat(36)],
        ['Slack token', 'xoxb-' + '1234567890-abcdef'],
        ['API key', 'sk-' + 'ant-' + 'a'.repeat(24)],
        ['JWT', 'eyJ' + 'a'.repeat(20) + '.' + 'b'.repeat(20) + '.' + 'c'.repeat(20)],
        ['assigned secret', 'const apiKey = "' + 's'.repeat(20) + '";'],
        ['unquoted dotenv token', 'GITEA_TOKEN=' + 'a'.repeat(24)],
        ['unquoted YAML api key', 'api_key: ' + 'k'.repeat(24)],
        ['exported dotenv secret', 'export CLIENT_SECRET=' + 's'.repeat(20)],
        ['JSON-style unquoted token', '"access_token": ' + 't'.repeat(20)],
        ['Google API key', 'AIza' + 'Sy' + 'a'.repeat(33)],
        ['GitLab token', 'glpat-' + 'a'.repeat(24)],
        ['npm token', 'npm_' + 'a'.repeat(36)],
        ['Stripe live key', 'sk_live_' + 'a'.repeat(24)],
        ['SendGrid key', 'SG.' + 'a'.repeat(22) + '.' + 'b'.repeat(43)],
        ['DigitalOcean token', 'dop_v1_' + 'a'.repeat(64)],
        ['HuggingFace token', 'hf_' + 'a'.repeat(34)],
        ['Twilio key', 'SK' + '0123456789abcdef'.repeat(2)],
        ['basic-auth URL', 'postgres://admin:' + 'p'.repeat(12) + '@db.example.com/app'],
        ['Bearer header token', 'Authorization: Bearer ' + 'a'.repeat(32)],
    ])('flags a %s', (_label, text) => {
        expect(scanText(text).length).toBeGreaterThan(0);
    });

    test.each([
        ['short test password', "await upload({ password: 'hunter2' });"],
        ['git SHA', 'commit ba8b0771c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7'],
        ['ordinary URL', 'https://tracedeck.example.com/v/abc123'],
        ['redacted placeholder', 'const apiKey = "<your-key>";'],
        ['short dotenv flag', 'API_TOKEN=dev'],
        ['placeholder env value', 'GITEA_TOKEN=<your-token>'],
        ['template interpolation', 'CLIENT_SECRET=${env.CLIENT_SECRET}'],
        ['non-secret env var', 'RATE_LIMIT_PER_MIN=20'],
        ['localhost port URL', 'const url = "http://localhost:8788/api";'],
        ['undefined bearer value', 'Authorization: Bearer ${accessToken}'],
        ['short bearer placeholder', 'Bearer dev-token'],
        ['short Google key placeholder', 'AIza' + 'x'.repeat(10)],
        ['short GitLab placeholder', 'glpat-short'],
    ])('allows %s', (_label, text) => {
        expect(scanText(text)).toEqual([]);
    });
});

describe('repository has no committed secrets', () => {
    test('every tracked text file passes the secret scan', () => {
        const files = trackedFiles();
        expect(files.length).toBeGreaterThan(100);

        const findings = [];
        for (const file of files) {
            if (skipFile(file)) continue;
            let text;
            try {
                text = fs.readFileSync(path.join(REPO, file), 'utf8');
            } catch {
                continue; // deleted in worktree
            }
            if (text.includes('\0')) continue; // binary
            for (const hit of scanText(text)) findings.push(`${file}: ${hit.rule}`);
        }
        expect(findings).toEqual([]);
    });

    test('local secret files are git-ignored', () => {
        const ignored = execFileSync('git', ['check-ignore', '--no-index', '.dev.vars', '.env', '.secrets/token'], {
            cwd: REPO,
        }).toString('utf8');
        expect(ignored.split('\n').filter(Boolean)).toHaveLength(3);
    });
});
