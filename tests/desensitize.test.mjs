// tests/desensitize.test.mjs — Hard desensitization & full-tree scan gate

import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanText, checkForbiddenPath, scanDirectory } from '../core/lib/secret-scanner.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('desensitize: detects dynamically constructed PII, secrets, IPs, and internal refs', () => {
  const brand = [String.fromCharCode(0x5b50, 0x9c7c, 0x5c18), 'AI'].join('');
  const user = ['chen', 'ziyu'].join('');
  const appId = 'wx' + 'a1b2c3d4e5f60718';
  const secretVal = ['app_secret', ': ', 'realSecret12345'].join('');
  const tokenVal = 'https://example.invalid/?' + ['token', '123456789'].join('=');
  const sphId = ['spheD', 'GxB3V', '9EpjG'].join('');
  const pubIp = ['198.18', '2.3'].join('.');
  const winPath = ['C:', 'Users', user, 'file.txt'].join('\\');
  const upstream = ['AAA', 'demo'].join('');
  const delivDir = ['01', 'deliveries'].join('_');
  const ledgerDir = ['03', 'ledger'].join('_');
  const researchDir = ['docs', 'research', ''].join('/');
  const evalPrefix = ['egolite', 'upload', 'test', ''].join('-');

  const pairs = [
    [brand, 'brand_name'],
    [user, 'local_username'],
    [appId, 'wechat_appid'],
    [secretVal, 'app_secret_value'],
    [tokenVal, 'session_token'],
    [sphId, 'shipinhao_account_id'],
    [pubIp, 'public_ipv4'],
    [winPath, 'windows_user_path'],
    [upstream, 'upstream_project'],
    [`path ${delivDir}/x`, 'internal_deliveries_ref'],
    [`path ${ledgerDir}/y`, 'internal_ledger_ref'],
    [`path ${researchDir}z`, 'internal_research_ref'],
    [`path ${evalPrefix}1`, 'internal_eval_ref'],
  ];

  for (const [sample, rule] of pairs) {
    const hits = scanText(sample);
    assert.ok(hits.some((h) => h.rule === rule), `expected ${rule} for ${sample}, got ${JSON.stringify(hits)}`);
  }

  for (const p of ['config.yaml', 'wechat-ip.json', 'logs/a.log', 'screenshots/b.png', `${delivDir}/x`, `${ledgerDir}/y`]) {
    assert.ok(checkForbiddenPath(p)?.rule === 'forbidden_path', `expected forbidden_path for ${p}`);
  }
});

test('desensitize: zero false positives on UA version strings, local/doc IPs, and placeholders', () => {
  const clean = [
    'Mozilla/5.0 Chrome/136.0.0.0 Safari/537.36',
    'version 0.6.0.22 vs 0.6.0.20',
    '127.0.0.1 10.0.0.1 172.16.0.1 192.168.1.1 192.0.2.1 198.51.100.1 203.0.113.10',
    'app_secret: <YOUR_SECRET>',
    'app_secret: ""',
    'app_secret: YOUR_SECRET_HERE',
  ];
  for (const s of clean) {
    assert.deepEqual(scanText(s), [], `unexpected hit for ${s}`);
  }
});

test('desensitize: full publish-kit tree scan returns 0 hits', () => {
  const res = scanDirectory(ROOT);
  assert.equal(res.ok, true, `expected 0 hits across repo, got: ${JSON.stringify(res.hits.slice(0, 20))}`);
  assert.equal(res.hits.length, 0);
});
