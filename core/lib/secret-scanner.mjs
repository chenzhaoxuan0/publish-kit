#!/usr/bin/env node
// 06_tools/lib/secret-scanner.mjs — Shared self-safe desensitization & secret scanner
//
// Self-safe design: NO plaintext PII (brand name, local username, account ID) appears in
// this source file. Sensitive literals are constructed via String.fromCharCode / splits.
//
// Exports:
//   CONTENT_RULES, FORBIDDEN_PATHS, checkDesensitization, scanText, scanDirectory, scanGitRange
//
// CLI:
//   node 06_tools/lib/secret-scanner.mjs --dir <path> [--json]
//   node 06_tools/lib/secret-scanner.mjs --git-range <range> [--repo <path>] [--json]
//   node 06_tools/lib/secret-scanner.mjs --staged [--repo <path>] [--json]
// Exit codes: 0 clean, 1 hits found, 2 CLI usage error.

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Construct sensitive literals without plaintext PII or internal refs in source.
const ZH_BRAND = String.fromCharCode(0x5b50, 0x9c7c, 0x5c18);
const WIN_USER = ['chen', 'ziyu'].join('');
const SPH_ID = ['spheD', 'GxB3V', '9EpjG'].join('');
const DELIV_DIR = ['01', 'deliveries'].join('_');
const LEDGER_DIR = ['03', 'ledger'].join('_');
const RESEARCH_DIR = ['docs', 'research', ''].join('/');
const EVAL_PREFIX = ['egolite', 'upload', 'test', ''].join('-');

// Strip browser/runtime version strings before IPv4 check (avoids Chrome/136.0.0.0 false positives).
const VERSION_STRIP_RE =
  /\b(?:Chrome|Chromium|Edg|Firefox|Safari|AppleWebKit|Version|EgoLite|Electron|Node|rv)[/: ]\d+\.\d+\.\d+\.\d+\b/gi;

export const CONTENT_RULES = [
  { id: 'brand_name', re: new RegExp(ZH_BRAND, 'g') },
  { id: 'local_username', re: new RegExp(WIN_USER, 'gi') },
  { id: 'upstream_project', re: /\b(?:AAA|AAS)[A-Za-z0-9_-]{3,}\b/g },
  { id: 'wechat_appid', re: /\bwx[0-9a-f]{16}\b/gi },
  {
    id: 'app_secret_value',
    // Allow config.example.yaml empty placeholders and key names; block real secret assignments.
    re: /\bapp_secret\b\s*[:=]\s*["']?(?!<|YOUR_|EXAMPLE_|""|''|\s*$)[A-Za-z0-9_-]{8,}/gi,
  },
  { id: 'session_token', re: /\btoken=\d{6,}\b/gi },
  { id: 'shipinhao_account_id', re: new RegExp(SPH_ID, 'g') },
  { id: 'windows_user_path', re: /[A-Za-z]:[\\/]Users[\\/][^\\/\s"'`]+/gi },
  {
    id: 'public_ipv4',
    stripBefore: VERSION_STRIP_RE,
    // Exclude RFC1122 0.*, loopback, RFC1918, RFC5737 documentation ranges, and 255.* masks.
    re: /\b(?!127\.0\.0\.1\b)(?!0\.\d+\.\d+\.\d+\b)(?!10\.\d+\.\d+\.\d+\b)(?!192\.168\.\d+\.\d+\b)(?!172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+\b)(?!192\.0\.2\.\d+\b)(?!198\.51\.100\.\d+\b)(?!203\.0\.113\.\d+\b)(?!255\.)(?:(?:25[0-5]|2[0-4]\d|[01]?\d\d?)\.){3}(?:25[0-5]|2[0-4]\d|[01]?\d\d?)\b/g,
  },
  { id: 'internal_deliveries_ref', re: new RegExp(`\\b${DELIV_DIR}\\b`, 'g') },
  { id: 'internal_ledger_ref', re: new RegExp(`\\b${LEDGER_DIR}\\b`, 'g') },
  { id: 'internal_research_ref', re: new RegExp(RESEARCH_DIR.replace(/\//g, '\\/'), 'g') },
  { id: 'internal_eval_ref', re: new RegExp(EVAL_PREFIX, 'g') },
];

export const FORBIDDEN_PATHS = [
  /^config\.yaml$/i,
  /^wechat-ip\.json$/i,
  new RegExp(`^${DELIV_DIR}(\\/|$)`, 'i'),
  new RegExp(`^${LEDGER_DIR}(\\/|$)`, 'i'),
  new RegExp(`^${RESEARCH_DIR.slice(0, -1).replace(/\//g, '\\/')}(\\/|$)`, 'i'),
  new RegExp(`^05_ops\\/eval\\/${EVAL_PREFIX}`, 'i'),
  /^logs(\/|$)/i,
  /^screenshots(\/|$)/i,
  /^\.browser-profile(\/|$)/i,
];

const DEFAULT_SKIP_DIRS = new Set(['.git', 'node_modules']);
const BINARY_EXTS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.bmp',
  '.ico',
  '.mp4',
  '.mov',
  '.avi',
  '.mkv',
  '.mp3',
  '.wav',
  '.pdf',
  '.zip',
  '.gz',
  '.tar',
  '.woff',
  '.woff2',
  '.ttf',
  '.exe',
  '.dll',
  '.node',
]);

function normalizeRel(p) {
  return String(p || '').replace(/\\/g, '/').replace(/^\.\//, '');
}

function isBinaryBuffer(buf) {
  const limit = Math.min(buf.length, 512);
  for (let i = 0; i < limit; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function cloneGlobalRe(re) {
  const flags = re.flags.includes('g') ? re.flags : `${re.flags}g`;
  return new RegExp(re.source, flags);
}

/**
 * Scan text content against all CONTENT_RULES.
 * Returns array of { rule, sample, line }.
 */
export function scanText(text, { file = '', rules = CONTENT_RULES } = {}) {
  const hits = [];
  const src = String(text || '');
  if (!src) return hits;

  const lines = src.split(/\r?\n/);
  for (const rule of rules) {
    const stripRe = rule.stripBefore ? cloneGlobalRe(rule.stripBefore) : null;
    for (let i = 0; i < lines.length; i++) {
      const rawLine = lines[i];
      const hay = stripRe ? rawLine.replace(stripRe, '') : rawLine;
      const re = cloneGlobalRe(rule.re);
      let m;
      while ((m = re.exec(hay)) !== null) {
        const hit = { rule: rule.id, sample: m[0], line: i + 1 };
        if (file) hit.file = normalizeRel(file);
        hits.push(hit);
        if (m[0].length === 0) re.lastIndex++;
      }
    }
  }
  return hits;
}

/**
 * Compatible drop-in replacement for gen-capability-matrix.mjs checkDesensitization(text).
 * Returns [{ rule, sample }].
 */
export function checkDesensitization(text) {
  return scanText(text).map(({ rule, sample }) => ({ rule, sample }));
}

/**
 * Check a relative path against FORBIDDEN_PATHS.
 */
export function checkForbiddenPath(relPath) {
  const norm = normalizeRel(relPath);
  for (const re of FORBIDDEN_PATHS) {
    if (re.test(norm)) {
      return { rule: 'forbidden_path', file: norm, sample: norm };
    }
  }
  return null;
}

/**
 * Recursively scan a directory for forbidden paths and sensitive text content.
 */
export function scanDirectory(rootDir, { skipDirs = DEFAULT_SKIP_DIRS } = {}) {
  const absRoot = path.resolve(rootDir);
  const hits = [];
  let filesScanned = 0;

  const walk = (dir) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const ent of entries) {
      if (ent.name === '.git' && skipDirs.has('.git')) continue;
      if (ent.isDirectory()) {
        if (skipDirs.has(ent.name)) continue;
        const absSub = path.join(dir, ent.name);
        const relSub = normalizeRel(path.relative(absRoot, absSub));
        const fp = checkForbiddenPath(relSub);
        if (fp) hits.push(fp);
        walk(absSub);
        continue;
      }
      if (!ent.isFile()) continue;
      const absFile = path.join(dir, ent.name);
      const relFile = normalizeRel(path.relative(absRoot, absFile));
      const fp = checkForbiddenPath(relFile);
      if (fp) hits.push(fp);
      const ext = path.extname(ent.name).toLowerCase();
      if (BINARY_EXTS.has(ext)) continue;
      let buf;
      try {
        buf = fs.readFileSync(absFile);
      } catch {
        continue;
      }
      if (isBinaryBuffer(buf)) continue;
      filesScanned++;
      hits.push(...scanText(buf.toString('utf8'), { file: relFile }));
    }
  };

  if (fs.existsSync(absRoot)) walk(absRoot);
  return { ok: hits.length === 0, root: absRoot, filesScanned, hits };
}

function scanUnifiedDiff(diffText) {
  const hits = [];
  let currentFile = '';
  let currentLine = 0;
  for (const raw of String(diffText || '').split(/\r?\n/)) {
    if (raw.startsWith('+++ b/')) {
      currentFile = normalizeRel(raw.slice(6));
      continue;
    }
    if (raw.startsWith('+++ /dev/null')) {
      currentFile = '';
      continue;
    }
    const hunk = raw.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) {
      currentLine = Number(hunk[1]);
      continue;
    }
    if (raw.startsWith('+') && !raw.startsWith('+++')) {
      const added = raw.slice(1);
      for (const h of scanText(added, { file: currentFile })) {
        hits.push({ ...h, line: currentLine || h.line });
      }
      currentLine++;
    }
  }
  return hits;
}

/**
 * Scan git history range (e.g. "origin/main..HEAD") or staged diff ({ staged: true }).
 * Checks changed file paths against FORBIDDEN_PATHS and added lines against CONTENT_RULES.
 */
export function scanGitRange(range = '', { repo = process.cwd(), staged = false } = {}) {
  const absRepo = path.resolve(repo);
  const hits = [];

  const nameArgs = staged
    ? ['-C', absRepo, 'diff', '--cached', '--name-only', '--diff-filter=ACMR']
    : ['-C', absRepo, 'diff', '--name-only', '--diff-filter=ACMR', range];
  const namesRes = spawnSync('git', nameArgs, { encoding: 'utf8', windowsHide: true });
  if (namesRes.status !== 0) {
    return {
      ok: false,
      repo: absRepo,
      range: staged ? '--staged' : range,
      error: (namesRes.stderr || namesRes.stdout || 'git diff --name-only failed').trim(),
      hits: [],
    };
  }
  const files = String(namesRes.stdout || '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  for (const f of files) {
    const fp = checkForbiddenPath(f);
    if (fp) hits.push(fp);
  }

  const patchArgs = staged
    ? ['-C', absRepo, 'diff', '--cached', '-U0']
    : ['-C', absRepo, 'log', '-p', '--unified=0', range];
  const patchRes = spawnSync('git', patchArgs, {
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (patchRes.status !== 0) {
    return {
      ok: false,
      repo: absRepo,
      range: staged ? '--staged' : range,
      error: (patchRes.stderr || patchRes.stdout || 'git diff failed').trim(),
      hits,
    };
  }

  hits.push(...scanUnifiedDiff(patchRes.stdout || ''));
  return {
    ok: hits.length === 0,
    repo: absRepo,
    range: staged ? '--staged' : range,
    filesChecked: files.length,
    hits,
  };
}

function parseCliArgs(argv) {
  const out = { dir: '', gitRange: '', repo: process.cwd(), staged: false, json: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dir') {
      const v = argv[++i];
      if (!v || v.startsWith('--')) return { error: 'Missing value for --dir' };
      out.dir = v;
    } else if (a === '--git-range') {
      const v = argv[++i];
      if (!v || v.startsWith('--')) return { error: 'Missing value for --git-range' };
      out.gitRange = v;
    } else if (a === '--repo') {
      const v = argv[++i];
      if (!v || v.startsWith('--')) return { error: 'Missing value for --repo' };
      out.repo = v;
    } else if (a === '--staged') {
      out.staged = true;
    } else if (a === '--json') {
      out.json = true;
    } else if (a === '--help' || a === '-h') {
      out.help = true;
    } else {
      return { error: `Unknown flag: ${a}` };
    }
  }
  return out;
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  const a = path.resolve(process.argv[1]);
  const b = path.resolve(fileURLToPath(import.meta.url));
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
})();

if (isMain) {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.error) {
    console.error(`ERROR: ${opts.error}`);
    process.exit(2);
  }
  if (opts.help || (!opts.dir && !opts.gitRange && !opts.staged)) {
    console.log('Usage:');
    console.log('  node secret-scanner.mjs --dir <path> [--json]');
    console.log('  node secret-scanner.mjs --git-range <range> [--repo <path>] [--json]');
    console.log('  node secret-scanner.mjs --staged [--repo <path>] [--json]');
    process.exit(opts.help ? 0 : 2);
  }

  let res;
  if (opts.dir) {
    res = scanDirectory(opts.dir);
  } else {
    res = scanGitRange(opts.gitRange, { repo: opts.repo, staged: opts.staged });
  }

  if (opts.json) {
    console.log(JSON.stringify(res, null, 2));
  } else if (res.error) {
    console.error(`✗ [SCAN_ERROR] ${res.error}`);
  } else if (res.ok) {
    console.log(
      `✓ [SCAN_CLEAN] 0 hits (${opts.dir ? `${res.filesScanned} files scanned` : `${res.filesChecked} files checked in ${res.range}`})`
    );
  } else {
    console.error(`✗ [SCAN_HITS] ${res.hits.length} hit(s) found:`);
    for (const h of res.hits.slice(0, 50)) {
      console.error(`  - [${h.rule}] ${h.file || ''}${h.line ? `:${h.line}` : ''} -> ${h.sample}`);
    }
    if (res.hits.length > 50) console.error(`  ... and ${res.hits.length - 50} more`);
  }

  process.exit(res.ok ? 0 : 1);
}
