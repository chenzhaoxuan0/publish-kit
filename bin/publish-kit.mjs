#!/usr/bin/env node
// bin/publish-kit.mjs — Standalone publish-kit ESM CLI
//
// Commands:
//   init     --targets <csv> [--out <file>] [--json]
//   validate <publish.json|dir> [--targets a,b] [--mode review|draft|auto] [--browser ego-lite|chrome] [--chrome-profile <abs>] [--no-stateless] [--json]
//   submit   <publish.json|dir> [--targets a,b] [--mode review|draft|auto] [--browser ego-lite|chrome] [--chrome-profile <abs>] [--dry-run] [--check-only] [--no-stateless] [--json]
//   schema   list [--json]
//   schema   show <target_id> [--json]
//   matrix   [--check] [--json]
//   scaffold-target <platform>.<format> [--slot <s>] [--url <u>] [--out-dir <d>] [--dry-run] [--force] [--json]
//   doctor   [publish.json|dir] [--targets a,b] [--mode review|draft|auto] [--browser ego-lite|chrome] [--chrome-profile <abs>] [--probe-api [youtube|x]] [--json]
//   install-skill [--agent claude|codex|cursor|agents|all] [--target <name>] [--dir <path>] [--dry-run] [--json]
//   --version | -v [--json]
//   --help    | -h
//
// Defaults:
//   `submit` enables `--stateless` by default (zero config.yaml required, zero ledger writes,
//   no implicit AI declaration fallback). Pass `--no-stateless` only for managed mode.

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { inspectTargets } from '../core/lib/target-doctor.mjs';
import { submitBundle, validateBundlePlan } from '../core/lib/publish-engine.mjs';
import { listTargets, getTargetSpec } from '../core/lib/schema-loader.mjs';
import { writeMinimalV2PublishJson } from '../core/lib/init-publish.mjs';
import { defaultUserDataDir, envFilePath as cfgEnvFilePath, loadOutOfRepoEnvFile, paths as cfgPaths } from '../lib/config.mjs';
import { probeYoutubeCredentials } from '../platforms/youtube-video.mjs';
import { probeXCredentials } from '../platforms/x-post.mjs';
import { runInstallSkill } from './install-skill.mjs';

const BIN_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(BIN_DIR, '..');
const PKG = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'));

const HELP = `publish-kit v${PKG.version} — Single-file publish.json v2 multi-platform form-filler & API publisher (stops before Publish)

Usage:
  publish-kit <command> [options]

Commands:
  init --targets <csv> Generate a v2 starter and list required files (--out <file>)
  validate <path>      Check target requirements and routes offline (--targets csv, --mode review|draft|auto, --no-stateless)
  submit <path>        Use --dry-run for an offline preview or --check-only for preflight. Real review may upload or save drafts.
  schema list          List all 22 SSOT target schemas (19 auto + 3 manual)
  schema show <id>     Print full JSON schema for a target id
  matrix [--check]     Generate or drift-check docs/capability-matrix.md
  scaffold-target <id> Generate target scaffold (schema + driver + test)
  doctor [path] [--targets csv] Check local prerequisites for the selected routes
  doctor --probe-api [csv] Optional online API auth probe (youtube,x)
  install-skill        Install bundled Agent Skill into local skills directory

Global options:
  --browser ego-lite|chrome  Browser routes only (default ego-lite). Chrome fills forms for human review only.
  --chrome-profile <path>    Dedicated absolute path under the user's local publish-kit directory.
  --mode review              Explicitly required for Chrome browser targets (draft is blocked; API drafts stay separate). No publishing or scheduling.
  --json               Print structured JSON output
  -v, --version        Show version
  -h, --help           Show this help

Chrome offline preflight example (PowerShell):
  $dir = Join-Path $env:LOCALAPPDATA 'publish-kit/chrome-test-profile'
  publish-kit validate browser-demo.json --browser chrome --chrome-profile "$dir" --mode review --json
  An authorized submit without --dry-run may upload media and leaves the page for manual review.
  Relative path: argument error (2). Invalid absolute profile in a bundle: preflight error (11); standalone doctor: (10).
  Missing optional playwright-core reports CHROME_DEPENDENCY_MISSING; run npm ci --include=optional --ignore-scripts.`;

const INIT_HELP = `publish-kit init — Write a v2 JSON starter only. Media files are never created.

Usage:
  publish-kit init --targets <csv> [--out <file>] [--json]

Options:
  --targets <csv>      Text-only preview without credentials: toutiao.post,x.post
  --out <file>         Output file path (default: publish.json)
  --json               Print structured JSON output
  -h, --help           Show this help

For youtube.video supply media/clip.mp4. For weibo.post supply media/img-01.png.
Paths are relative to the generated JSON file. Check required_files before validate.`;

function parseFlags(argv, command) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') {
      flags.help = true;
    } else if (a === '-v' || a === '--version') {
      flags.version = true;
    } else if (a === '--json' || a === '--dry-run' || a === '--check-only' || a === '--check' || a === '--stateless' || a === '--no-stateless') {
      flags[a.slice(2)] = true;
    } else if (a === '--probe-api') {
      const next = argv[i + 1];
      if (next && !next.startsWith('-')) {
        flags['probe-api'] = next;
        i++;
      } else {
        flags['probe-api'] = 'youtube,x';
      }
    } else if (['--targets', '--mode', '--out', '--browser', '--chrome-profile'].includes(a)) {
      const v = argv[++i];
      if (!v || v.startsWith('--')) {
        if (a === '--mode') return { error: 'Missing --mode value. Chrome browser targets require --mode review.' };
        if (a === '--chrome-profile') return { error: '--chrome-profile requires a dedicated absolute path.' };
        return { error: `Missing value for ${a}` };
      }
      if (a === '--targets' && v.split(',').some((s) => !s.trim())) return { error: 'Invalid --targets' };
      if (a === '--browser' && !['ego-lite', 'chrome'].includes(v)) return { error: 'Invalid --browser' };
      flags[a.slice(2)] = v;
    } else if (a.startsWith('--')) {
      return { error: `Unknown flag: ${a}` };
    } else {
      pos.push(a);
    }
  }
  const chrome = (flags.browser ?? process.env.PUBLISH_KIT_BROWSER) === 'chrome';
  if (flags['chrome-profile'] && !chrome) return { error: '--chrome-profile requires --browser chrome.' };
  if (flags['chrome-profile'] && !path.isAbsolute(flags['chrome-profile'])) {
    return { error: '--chrome-profile requires a dedicated absolute path. Relative paths are invalid.' };
  }
  if (chrome && ['doctor', 'validate', 'submit'].includes(command) && pos.length > 1 && !flags['chrome-profile']) {
    return { error: 'Pass the dedicated absolute path with --chrome-profile <path> and specify --mode review.' };
  }
  return { pos, flags };
}

function out(jsonMode, payload, text) {
  if (jsonMode) console.log(JSON.stringify(payload));
  else console.log(text);
}

function planText(res) {
  const lines = [res.code || 'FAILED'];
  if (res.code === 'PARTIAL_PLAN_BLOCKED') lines.push('预演部分阻断（11），未执行任何目标。');
  if (res.code === 'PARTIAL_BLOCKED_AND_COMPLETED') lines.push('部分目标已执行（20），请逐项核对回执，勿重跑已触达目标。');
  if (res.error || res.diagnosis) lines.push(res.error || res.diagnosis);
  for (const [id, t] of Object.entries(res.targets || {})) {
    const result = res.results?.find((r) => r.slot === t.slot);
    lines.push([id, result?.outcome || t.status, t.transport, t.endpoint, t.side_effect, t.reason].filter(Boolean).join(' · '));
    for (const item of t.warnings) lines.push('  ' + item.field_path + ' — ' + item.fix_hint);
    if (result?.error) lines.push('  ' + result.error);
  }
  return lines.join('\n');
}

async function main() {
  const argv = process.argv.slice(2);
  if (!argv.length || argv[0] === '-h' || argv[0] === '--help' ||
      (['doctor', 'validate', 'submit'].includes(argv[0]) && argv.some(a => a === '-h' || a === '--help'))) {
    out(argv.includes('--json'), { ok: true, exitCode: 0, help: HELP }, HELP);
    process.exit(0);
  }
  if (argv[0] === '-v' || argv[0] === '--version' || argv[0] === 'version') {
    const jsonMode = argv.includes('--json');
    out(jsonMode, { ok: true, name: PKG.name, version: PKG.version }, `${PKG.name} v${PKG.version}`);
    process.exit(0);
  }

  const cmd = argv[0];
  const rest = argv.slice(1);

  if (cmd === 'install-skill') {
    process.exit(runInstallSkill(rest));
  }

  if (cmd === 'init') {
    const { flags, error } = parseFlags(rest);
    if (error) {
      out(rest.includes('--json'), { ok: false, exitCode: 2, error }, `ERROR: ${error}`);
      process.exit(2);
    }
    if (flags.help) {
      out(Boolean(flags.json), { ok: true, help: INIT_HELP }, INIT_HELP);
      process.exit(0);
    }
    if (!flags.targets) {
      const msg = 'Missing required --targets <csv>';
      out(Boolean(flags.json), { ok: false, exitCode: 2, error: msg }, `ERROR: ${msg}\n\n${INIT_HELP}`);
      process.exit(2);
    }
    try {
      const res = writeMinimalV2PublishJson({ targets: flags.targets, outPath: flags.out || 'publish.json' });
      const missing = res.required_files.some(f => !f.present);
      const hint = missing
        ? '仅生成 JSON。请按相对路径提供真实素材或修改 assets，路径相对 JSON 所在目录，然后运行 validate。'
        : '仅生成 JSON，未校验或发布。请运行 validate 和 submit --dry-run。';
      out(
        Boolean(flags.json),
        { ok: true, exitCode: 0, outPath: res.outPath, targets: res.targets, required_files: res.required_files,
          next_action: missing ? 'PROVIDE_MEDIA' : 'VALIDATE', hint },
        ['INIT_OK ' + res.outPath, hint, ...res.required_files.map((f) =>
          f.field_path + ' → ' + f.file + (f.present ? '' : ' (请提供文件)'))].join('\n')
      );
      process.exit(0);
    } catch (e) {
      out(Boolean(flags.json), { ok: false, exitCode: 2, error: e.message }, `ERROR: ${e.message}`);
      process.exit(2);
    }
  }

  if (cmd === 'scaffold-target') {
    const scaffoldScript = path.join(ROOT_DIR, 'core', 'scaffold-target.mjs');
    const r = spawnSync(process.execPath, [scaffoldScript, ...rest], {
      cwd: ROOT_DIR,
      stdio: 'inherit',
      windowsHide: true,
    });
    process.exit(r.status ?? 1);
  }

  if (cmd === 'matrix') {
    const { flags, error } = parseFlags(rest);
    if (error) {
      out(rest.includes('--json'), { ok: false, exitCode: 2, error }, `ERROR: ${error}`);
      process.exit(2);
    }
    const genScript = path.join(ROOT_DIR, 'core', 'gen-capability-matrix.mjs');
    const args = flags.check ? [genScript, '--check'] : [genScript];
    const r = spawnSync(process.execPath, args, { cwd: ROOT_DIR, encoding: 'utf8', windowsHide: true });
    const msg = (r.stdout || r.stderr || '').trim();
    out(Boolean(flags.json), { ok: r.status === 0, exitCode: r.status ?? 1, output: msg }, msg);
    process.exit(r.status ?? 1);
  }

  if (cmd === 'doctor') {
    const { flags, pos, error } = parseFlags(rest, cmd);
    if (error) {
      out(rest.includes('--json'), { ok: false, exitCode: 2, error }, `ERROR: ${error}`);
      process.exit(2);
    }
    const targets = listTargets();
    const userDir = defaultUserDataDir();
    const cfgPath = cfgPaths.CONFIG_PATH;
    const envPath = cfgEnvFilePath();
    loadOutOfRepoEnvFile({ envDir: userDir });
    const report = {
      ok: true,
      name: PKG.name,
      version: PKG.version,
      node: process.version,
      platform: process.platform,
      targetCount: targets.length,
      autoTargetCount: targets.filter((t) => t.automation === 'auto').length,
      manualTargetCount: targets.filter((t) => t.automation !== 'auto').length,
      userDataDir: userDir,
      configPath: cfgPath,
      configPresent: fs.existsSync(cfgPath),
      envFilePath: envPath,
      envFilePresent: fs.existsSync(envPath),
      statelessReady: true,
    };
    const probeSpec = flags['probe-api'];
    let exitCode = 0;
    let probeLines = '';
    if (pos.length || flags.targets || flags.browser || flags['chrome-profile'] || (!probeSpec && process.env.PUBLISH_KIT_BROWSER)) {
      if (probeSpec || pos.length > 1) {
        const msg = 'Use doctor [publish.json] [--targets csv] separately from --probe-api.';
        out(Boolean(flags.json), { ok: false, exitCode: 2, error: msg }, msg);
        process.exit(2);
      }
      const ids = flags.targets?.split(',').map((s) => s.trim()) || [];
      const browserOptions = { browser: flags.browser, chromeProfile: flags['chrome-profile'], mode: flags.mode };
      const plan = pos[0] ? await validateBundlePlan({
        bundlePath: path.resolve(pos[0]), targets: ids,
        stateless: !flags['no-stateless'], ...browserOptions,
      }) : null;
      const checks = inspectTargets({ ids, plan, ...browserOptions });
      const failed = checks.find((c) => !c.ok);
      report.checks = checks;
      if (plan && !plan.ok) {
        report.issues = plan.issues;
        report.error = plan.error || plan.diagnosis;
      }
      report.ok = !failed && (!plan || plan.ok);
      report.code = failed?.code || (plan?.error && plan.code) || (report.ok ? 'LOCAL_CHECKS_OK' : 'PLAN_BLOCKED');
      exitCode = report.ok ? 0 : plan?.exit_code || (failed?.code === 'UNKNOWN_TARGET' ? 2 : 10);
      probeLines = '\n' + [report.error, ...checks.map((c) =>
        [c.target, c.transport, c.code, c.hint, c.note].filter(Boolean).join(' · '))].filter(Boolean).join('\n');
    }
    if (probeSpec) {
      const wanted = String(probeSpec)
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
      const invalid = wanted.filter((p) => p !== 'youtube' && p !== 'x');
      if (!wanted.length || invalid.length) {
        const msg = `Invalid --probe-api target(s): ${invalid.join(', ') || '(empty)'} (expected: youtube, x, or youtube,x)`;
        out(Boolean(flags.json), { ok: false, exitCode: 2, error: msg }, `ERROR: ${msg}`);
        process.exit(2);
      }
      const apiProbes = {};
      for (const p of wanted) {
        apiProbes[p] = p === 'youtube' ? await probeYoutubeCredentials() : await probeXCredentials();
      }
      report.apiProbes = apiProbes;
      const allOk = Object.values(apiProbes).every((r) => r.ok);
      if (!allOk) {
        report.ok = false;
        exitCode = 10;
      }
      probeLines =
        '\n  API Probes:\n' +
        Object.entries(apiProbes)
          .map(([k, v]) => `    ${k}: ${v.code}${v.ok ? ` (mode=${v.authMode})` : ` — ${v.error}`}`)
          .join('\n');
    }
    const text =
      `publish-kit v${PKG.version} doctor\n` +
      `  Node: ${report.node} (${report.platform})\n` +
      `  Targets: ${report.targetCount} (${report.autoTargetCount} auto, ${report.manualTargetCount} manual)\n` +
      `  UserDataDir: ${report.userDataDir}\n` +
      `  Config: ${report.configPath} (${report.configPresent ? 'present' : 'absent; OK in --stateless default'})\n` +
      `  EnvFile: ${report.envFilePath} (${report.envFilePresent ? 'present' : 'absent'})` +
      probeLines;
    out(Boolean(flags.json), { ...report, exitCode }, text);
    process.exit(exitCode);
  }

  if (cmd === 'schema') {
    const { pos, flags, error } = parseFlags(rest);
    if (error) {
      out(rest.includes('--json'), { ok: false, exitCode: 2, error }, `ERROR: ${error}`);
      process.exit(2);
    }
    const sub = pos[0] || 'list';
    if (sub === 'list') {
      const targets = listTargets();
      const summary = targets.map((item) => {
        const t = getTargetSpec(item.target) || item;
        return {
          target: t.target,
          platform: t.platform,
          format: t.format,
          automation: t.automation,
          script: t.script || null,
          controls: Array.isArray(t.page_controls) ? t.page_controls.length : 0,
        };
      });
      const text = summary.map((s) => `${s.target.padEnd(24)} ${s.automation.padEnd(8)} ${s.script || '(manual)'}`).join('\n');
      out(Boolean(flags.json), { ok: true, count: summary.length, targets: summary }, text);
      process.exit(0);
    }
    if (sub === 'show' || sub === 'get') {
      const id = pos[1];
      if (!id) {
        out(Boolean(flags.json), { ok: false, exitCode: 2, error: 'Missing target id' }, 'ERROR: Usage: publish-kit schema show <target_id>');
        process.exit(2);
      }
      const spec = getTargetSpec(id);
      if (!spec) {
        out(Boolean(flags.json), { ok: false, exitCode: 2, error: `Unknown target: ${id}` }, `ERROR: Unknown target: ${id}`);
        process.exit(2);
      }
      console.log(JSON.stringify(spec, null, 2));
      process.exit(0);
    }
    out(Boolean(flags.json), { ok: false, exitCode: 2, error: `Unknown schema subcommand: ${sub}` }, `ERROR: Unknown schema subcommand: ${sub}`);
    process.exit(2);
  }

  if (cmd === 'validate' || cmd === 'submit') {
    const { pos, flags, error } = parseFlags(rest, cmd);
    if (error || pos.length !== 1) {
      const msg = error || 'Expected one publish.json path';
      out(rest.includes('--json'), { ok: false, exitCode: 2, error: msg }, 'ERROR: ' + msg);
      process.exit(2);
    }
    const inspectOrSubmit = cmd === 'validate' ? validateBundlePlan : submitBundle;
    const res = await inspectOrSubmit({
      bundlePath: path.resolve(pos[0]),
      targets: flags.targets?.split(',').map((s) => s.trim()) || null,
      mode: flags.mode,
      browser: flags.browser,
      chromeProfile: flags['chrome-profile'],
      dryRun: Boolean(flags['dry-run']),
      checkOnly: Boolean(flags['check-only']),
      stateless: !flags['no-stateless'],
    });
    const exitCode = res.exit_code ?? (res.ok ? 0 : 11);
    out(Boolean(flags.json), { ...res, exitCode }, planText(res));
    process.exit(exitCode);
  }

  out(argv.includes('--json'), { ok: false, exitCode: 2, error: `Unknown command: ${cmd}` }, `ERROR: Unknown command: ${cmd}\n\n${HELP}`);
  process.exit(2);
}

main().catch((err) => {
  console.error(err?.stack || String(err));
  process.exit(1);
});
