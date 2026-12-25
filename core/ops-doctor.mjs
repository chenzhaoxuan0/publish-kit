#!/usr/bin/env node
// 06_tools/ops-doctor.mjs — Unified operation workspace & channel health check
//
// Usage:
//   node 06_tools/ops-doctor.mjs [--login] [--offline] [--json]

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { readSources } from '../lib/ledger-paths.mjs';
import { paths as cfgPaths } from '../lib/config.mjs';
import { loadCredential, ipPreflight, tokenHolder } from '../lib/wechat-api.mjs';
import { readLedger } from './lib/ledger-core.mjs';
import { resolveEgoExe, runEgoScript } from './lib/ego-direct.mjs';
import { scanReadySources } from './dispatch-ready.mjs';
import { resolveDouyinCliBin } from './douyin-cli-links.mjs';

const TOOLS_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_WORKSPACE = path.resolve(TOOLS_DIR, '..');

export function parseArgs(argv = process.argv.slice(2)) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = String(argv[i] || '');
    if (!a.startsWith('--')) continue;
    const eq = a.indexOf('=');
    if (eq > 2) {
      out[a.slice(2, eq)] = a.slice(eq + 1);
      continue;
    }
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next === undefined || String(next).startsWith('--')) out[key] = true;
    else {
      out[key] = next;
      i++;
    }
  }
  return out;
}

function checkEgoWindowPresence() {
  if (process.platform !== 'win32') {
    return { running: false, pids: [], checked: false };
  }
  try {
    const r = spawnSync('tasklist', ['/FI', 'IMAGENAME eq ego.exe', '/FO', 'CSV', '/NH'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 3000,
    });
    const out = String(r.stdout || '').trim();
    if (!out || /INFO:|No tasks/i.test(out)) {
      return { running: false, pids: [], checked: true };
    }
    const pids = out
      .split(/\r?\n/)
      .map((line) => line.match(/^"[^"]+","(\d+)"/)?.[1])
      .filter(Boolean);
    return { running: pids.length > 0, pids, checked: true };
  } catch (e) {
    return { running: false, pids: [], checked: false, error: e.message };
  }
}

function checkDouyinOpenCli() {
  const bin = resolveDouyinCliBin();
  const hasExplicitBin = path.isAbsolute(bin) && fs.existsSync(bin);
  if (path.isAbsolute(bin) && !hasExplicitBin) {
    return { ok: false, skipped: true, status: 'missing', detail: `douyin-open-cli not found at ${bin}` };
  }
  try {
    const cmd = /\.(mjs|cjs|js)$/i.test(bin) ? process.execPath : bin;
    const args = /\.(mjs|cjs|js)$/i.test(bin) ? [bin, 'auth', 'status'] : ['auth', 'status'];
    const r = spawnSync(cmd, args, {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000,
    });
    const out = `${r.stdout || ''}${r.stderr || ''}`.trim();
    if (r.error) {
      return { ok: false, skipped: true, status: 'unavailable', detail: r.error.message };
    }
    if (r.status === 0) {
      return { ok: true, status: 'authenticated', detail: out.slice(0, 200) };
    }
    return { ok: false, status: 'unauthenticated', detail: out.slice(0, 200) || `exit ${r.status}` };
  } catch (e) {
    return { ok: false, status: 'error', detail: e.message };
  }
}

/**
 * Run unified workspace & channel health checks.
 */
export async function runDoctor({
  login = false,
  offline = false,
  workspace = DEFAULT_WORKSPACE,
  sourcesPath,
  ledgersDir,
  accountsPath,
} = {}) {
  const ws = path.resolve(workspace || DEFAULT_WORKSPACE);
  const srcPath = sourcesPath || path.join(ws, 'ledger', 'sources.yaml');
  const warnings = [];
  const errors = [];

  // 1. Active sources & strict ledger integrity
  const sourcesDoc = readSources(srcPath);
  const allSources = Array.isArray(sourcesDoc.sources) ? sourcesDoc.sources : [];
  const activeSources = allSources.filter((s) => s && s.status === 'active');

  const ledgerChecks = [];
  let totalDeliveries = 0;
  let totalSlots = 0;
  for (const s of activeSources) {
    try {
      const doc = readLedger(s.id, { ledgersDir });
      const dCount = (doc.deliveries || []).length;
      const sCount = (doc.deliveries || []).reduce((acc, d) => acc + (d.platforms || []).length, 0);
      totalDeliveries += dCount;
      totalSlots += sCount;
      ledgerChecks.push({ id: s.id, ok: true, deliveries: dCount, slots: sCount });
    } catch (e) {
      errors.push(`台账损坏 [${s.id}]：${e.message}`);
      ledgerChecks.push({ id: s.id, ok: false, error: e.message });
    }
  }

  // 2. Ego executable & window presence
  let egoExe = null;
  let egoExeError = '';
  try {
    egoExe = resolveEgoExe();
  } catch (e) {
    egoExeError = e.message;
  }
  if (!egoExe) {
    warnings.push(egoExeError || '未找到 ego-browser.exe（仅影响浏览器通道，API 通道不受影响）');
  }
  const egoWindow = offline ? { running: false, pids: [], checked: false } : checkEgoWindowPresence();

  // 3. Upstream unconsumed ready items
  //    （日配额已取消：一天排多条定时发布是正常用法，不再统计、不再告警）
  const readyScan = scanReadySources({
    sourcesPath: srcPath,
    ledgerRoot: ledgersDir,
  });
  if (readyScan.summary.unconsumed > 0) {
    warnings.push(`上游有 ${readyScan.summary.unconsumed} 期就绪未投递`);
  }

  // 5. Online checks (unless --offline)
  let wechatApi = { skipped: true, reason: 'offline' };
  let douyinCli = { skipped: true, reason: 'offline' };
  let browserProbe = null;

  if (!offline) {
    const hasEnvWechat = Boolean(process.env.WECHAT_APP_ID && process.env.WECHAT_APP_SECRET);
    const hasCfg = fs.existsSync(cfgPaths.CONFIG_PATH);
    if (!hasEnvWechat && !hasCfg) {
      wechatApi = {
        ok: false,
        skipped: true,
        reason: 'config.yaml 缺失且未配置 WECHAT_APP_ID/WECHAT_APP_SECRET，跳过公众号 API 探测',
      };
      warnings.push(wechatApi.reason);
    } else {
      try {
        const cred = loadCredential();
        const ip = await ipPreflight({ log: () => {}, warn: () => {} });
        const token = await tokenHolder(cred).get();
        wechatApi = {
          ok: Boolean(token),
          skipped: false,
          source: cred.source,
          ip: ip?.ip || '',
          ipChanged: Boolean(ip?.changed),
        };
        if (ip?.changed) {
          warnings.push(`公网出口 IP 已变更（${ip.ip}），请确认公众号 IP 白名单`);
        }
      } catch (e) {
        wechatApi = { ok: false, skipped: false, error: e.message };
        warnings.push(`公众号 API 检查失败：${e.message}`);
      }
    }

    douyinCli = checkDouyinOpenCli();
    if (!douyinCli.ok && !douyinCli.skipped) {
      warnings.push(`douyin-open-cli 状态异常：${douyinCli.detail}`);
    }

    if (login) {
      if (!egoExe) {
        browserProbe = { ok: false, skipped: true, reason: 'ego-browser executable not found' };
      } else {
        try {
          const pr = await runEgoScript({
            scriptPath: path.join(TOOLS_DIR, 'channel-probe.mjs'),
            args: { json: true },
            timeoutMs: 30_000,
          });
          let parsed = null;
          try {
            const line = String(pr.stdout || '').trim().split(/\r?\n/).reverse().find((l) => l.startsWith('{'));
            if (line) parsed = JSON.parse(line);
          } catch {
            /* ignore */
          }
          browserProbe = parsed || { ok: pr.code === 0, code: pr.code, out: pr.out.slice(0, 300) };
          if (!browserProbe.ok) {
            warnings.push(`ego 浏览器探针异常：${browserProbe.verdict || browserProbe.out || 'failed'}`);
          }
        } catch (e) {
          browserProbe = { ok: false, error: e.message };
          warnings.push(`ego 浏览器探针异常：${e.message}`);
        }
      }
    }
  }

  const ok = errors.length === 0;
  return {
    ok,
    code: ok ? (warnings.length ? 'DOCTOR_WARNINGS' : 'DOCTOR_OK') : 'DOCTOR_ERROR',
    exit_code: ok ? 0 : 11,
    checked_at: new Date().toISOString(),
    offline: Boolean(offline),
    login_checked: Boolean(login && !offline),
    sources: {
      active_count: activeSources.length,
      active_ids: activeSources.map((s) => s.id),
    },
    ledger: {
      ok: ledgerChecks.every((x) => x.ok),
      total_deliveries: totalDeliveries,
      total_slots: totalSlots,
      per_source: ledgerChecks,
    },
    ego: {
      executable: egoExe || '',
      executable_found: Boolean(egoExe),
      window_running: egoWindow.running,
      window_pids: egoWindow.pids,
    },
    upstream: {
      ready_total: readyScan.summary.readyTotal,
      unconsumed: readyScan.summary.unconsumed,
      pending: readyScan.summary.pending,
      consumed: readyScan.summary.consumed,
      unconsumed_items: readyScan.unconsumed.slice(0, 5).map((it) => ({
        source: it.sourceId,
        project: it.projectId,
        date: it.date,
        line: it.effectiveLine || '',
      })),
    },
    online: {
      wechat_api: wechatApi,
      douyin_open_cli: douyinCli,
      browser_probe: browserProbe,
    },
    warnings,
    errors,
  };
}

function printHumanSummary(res) {
  console.log('');
  console.log('════════════════════════════════════════════════════');
  console.log(` 运营体检（${res.offline ? '离线模式' : '在线模式'}）`);
  console.log('════════════════════════════════════════════════════');
  console.log(`  活跃源     : ${res.sources.active_count} 个（${res.sources.active_ids.join(', ')}）`);
  console.log(`  台账完整性 : ${res.ledger.ok ? '✓ 正常' : '✗ 异常'}（${res.ledger.total_deliveries} 期 / ${res.ledger.total_slots} 槽位）`);
  console.log(`  ego 可执行 : ${res.ego.executable_found ? `✓ ${res.ego.executable}` : '✗ 未找到'}`);
  if (!res.offline) {
    console.log(`  ego 窗口   : ${res.ego.window_running ? `运行中 (pid=${res.ego.window_pids.join(',')})` : '未检测到运行中窗口'}`);
  }
  console.log(
    `  上游就绪   : 未消费 ${res.upstream.unconsumed} | 待处理 ${res.upstream.pending} | 已完成 ${res.upstream.consumed}`
  );
  if (!res.offline) {
    console.log(`  公众号 API : ${res.online.wechat_api.ok ? '✓ 可用' : res.online.wechat_api.reason || res.online.wechat_api.error || '未通过'}`);
    console.log(`  抖音 CLI   : ${res.online.douyin_open_cli.ok ? '✓ 已授权' : res.online.douyin_open_cli.detail || '未就绪'}`);
  }
  if (res.warnings.length) {
    console.log('');
    console.log('  告警：');
    for (const w of res.warnings) console.log(`    ⚠ ${w}`);
  }
  if (res.errors.length) {
    console.log('');
    console.log('  错误：');
    for (const e of res.errors) console.log(`    ✗ ${e}`);
  }
  console.log('');
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  const a = path.resolve(process.argv[1]);
  const b = path.resolve(fileURLToPath(import.meta.url));
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
})();

if (isMain) {
  const args = parseArgs();
  const res = await runDoctor({
    login: Boolean(args.login),
    offline: Boolean(args.offline),
  });
  if (args.json) {
    process.stdout.write(JSON.stringify(res) + '\n');
  } else {
    printHumanSummary(res);
  }
  process.exit(res.exit_code);
}
