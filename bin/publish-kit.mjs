#!/usr/bin/env node
// bin/publish-kit.mjs — Standalone publish-kit v2.2.0 ESM CLI
//
// Commands:
//   init     --targets <csv> [--out <file>] [--json]
//   validate <publish.json|dir> [--targets a,b] [--stateless] [--json]
//   submit   <publish.json|dir> [--targets a,b] [--mode review|draft|auto] [--dry-run] [--check-only] [--no-stateless] [--json]
//   schema   list [--json]
//   schema   show <target_id> [--json]
//   matrix   [--check] [--json]
//   scaffold-target <platform>.<format> [--slot <s>] [--url <u>] [--out-dir <d>] [--dry-run] [--force] [--json]
//   doctor   [--json]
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
import { validateBundle } from '../core/lib/bundle-validator.mjs';
import { submitBundle } from '../core/lib/publish-engine.mjs';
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
  init --targets <csv> Generate minimal valid v2 publish.json (--out <file>)
  validate <path>      Validate publish.json v2 (or directory containing publish.json)
  submit <path>        Submit publish.json (--stateless default ON; stops before Publish)
  schema list          List all 22 SSOT target schemas (19 auto + 3 manual)
  schema show <id>     Print full JSON schema for a target id
  matrix [--check]     Generate or drift-check docs/capability-matrix.md
  scaffold-target <id> Generate target scaffold (schema + driver + test)
  doctor [--probe-api [csv]] Check Node, schemas, user data dir; optional read-only API auth probe (youtube,x)
  install-skill        Install bundled Agent Skill into local skills directory

Global options:
  --json               Print structured JSON output
  -v, --version        Show version
  -h, --help           Show this help`;

const INIT_HELP = `publish-kit init — Generate minimal valid v2 single-file publish.json

Usage:
  publish-kit init --targets <csv> [--out <file>] [--json]

Options:
  --targets <csv>      Comma-separated target IDs (e.g. toutiao.post,youtube.video,x.post)
  --out <file>         Output file path (default: publish.json)
  --json               Print structured JSON output
  -h, --help           Show this help`;

function parseFlags(argv) {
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
    } else if (a === '--targets' || a === '--mode' || a === '--out') {
      const v = argv[++i];
      if (!v || v.startsWith('--')) return { error: `Missing value for ${a}` };
      flags[a.slice(2)] = v;
    } else if (a.startsWith('--')) {
      return { error: `Unknown flag: ${a}` };
    } else {
      pos.push(a);
    }
  }
  return { pos, flags };
}

function out(jsonMode, payload, text) {
  if (jsonMode) console.log(JSON.stringify(payload));
  else console.log(text);
}

async function main() {
  const argv = process.argv.slice(2);
  if (!argv.length || argv[0] === '-h' || argv[0] === '--help') {
    console.log(HELP);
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
      out(
        Boolean(flags.json),
        { ok: true, exitCode: 0, outPath: res.outPath, targets: res.targets },
        `INIT_OK (${res.outPath}: ${res.targets.join(', ')})`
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
    const { flags, error } = parseFlags(rest);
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

  if (cmd === 'validate') {
    const { pos, flags, error } = parseFlags(rest);
    if (error || !pos[0]) {
      const msg = error || 'Missing publish.json path';
      out(rest.includes('--json'), { ok: false, exitCode: 2, error: msg }, `ERROR: ${msg}`);
      process.exit(2);
    }
    const targetsFilter = flags.targets ? String(flags.targets).split(',').map((s) => s.trim()).filter(Boolean) : null;
    const stateless = !flags['no-stateless'];
    const res = validateBundle(path.resolve(pos[0]), { targetsFilter, stateless });
    const exitCode = res.ok ? 0 : 11;
    out(
      Boolean(flags.json),
      { ...res, exitCode },
      res.ok ? `VALIDATE_OK (${pos[0]})` : `VALIDATE_FAILED (${res.issues?.length || 0} issue(s))`
    );
    process.exit(exitCode);
  }

  if (cmd === 'submit') {
    const { pos, flags, error } = parseFlags(rest);
    if (error || !pos[0]) {
      const msg = error || 'Missing publish.json path';
      out(rest.includes('--json'), { ok: false, exitCode: 2, error: msg }, `ERROR: ${msg}`);
      process.exit(2);
    }
    const targets = flags.targets ? String(flags.targets).split(',').map((s) => s.trim()).filter(Boolean) : null;
    const stateless = !flags['no-stateless'];
    const res = await submitBundle({
      bundlePath: path.resolve(pos[0]),
      targets,
      mode: flags.mode || 'review',
      dryRun: Boolean(flags['dry-run']),
      checkOnly: Boolean(flags['check-only']),
      stateless,
    });
    const exitCode = res.exit_code ?? (res.ok ? 0 : 11);
    out(
      Boolean(flags.json),
      { ...res, exitCode },
      `${res.code || (res.ok ? 'OK' : 'FAILED')} (${pos[0]})`
    );
    process.exit(exitCode);
  }

  out(argv.includes('--json'), { ok: false, exitCode: 2, error: `Unknown command: ${cmd}` }, `ERROR: Unknown command: ${cmd}\n\n${HELP}`);
  process.exit(2);
}

main().catch((err) => {
  console.error(err?.stack || String(err));
  process.exit(1);
});
