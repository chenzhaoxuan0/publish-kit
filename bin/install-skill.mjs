#!/usr/bin/env node
// bin/install-skill.mjs — Install publish-kit Agent Skill to local skills directories (ESM)
//
// Usage:
//   node bin/install-skill.mjs [--agent agents|claude|codex|cursor|all] [--dir <path>] [--dry-run] [--json]
//   npx publish-kit install-skill [--agent claude] [--dry-run] [--json]
//   (--target is accepted as an alias for --agent)

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BIN_DIR = path.dirname(fileURLToPath(import.meta.url));
const SOURCE_DIR = path.resolve(BIN_DIR, '..', 'skills', 'publish-kit');

const TARGET_PRESETS = {
  agents: () => path.join(os.homedir(), '.agents', 'skills', 'publish-kit'),
  claude: () => path.join(os.homedir(), '.claude', 'skills', 'publish-kit'),
  codex: () => path.join(os.homedir(), '.codex', 'skills', 'publish-kit'),
  cursor: () => path.join(os.homedir(), '.cursor', 'skills', 'publish-kit'),
};

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('-')) {
      out._.push(a);
      continue;
    }
    if (a === '-h' || a === '--help') {
      out.help = true;
      continue;
    }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 2) {
        out[a.slice(2, eq)] = a.slice(eq + 1);
        continue;
      }
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('-')) {
        out[key] = true;
      } else {
        out[key] = next;
        i++;
      }
    }
  }
  return out;
}

function copyDirRecursive(src, dest) {
  const copied = [];
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copied.push(...copyDirRecursive(s, d));
    } else if (entry.isFile()) {
      fs.copyFileSync(s, d);
      copied.push(d);
    }
  }
  return copied;
}

const HELP = `publish-kit install-skill — Install Agent Skill into local skills directories

Usage:
  node bin/install-skill.mjs [options]
  npx publish-kit install-skill [options]

Options:
  --agent <name>    claude (~/.claude/skills/publish-kit)
                    codex  (~/.codex/skills/publish-kit)
                    cursor (~/.cursor/skills/publish-kit)
                    agents (default ~/.agents/skills/publish-kit)
                    all    (all four presets)
  --target <name>   Alias for --agent
  --dir <path>      Explicit destination directory (overrides --agent/--target)
  --dry-run         Preview source and destination paths without writing
  --json            Print structured JSON and exit
  -h, --help        Show this help`;

export function runInstallSkill(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const jsonMode = Boolean(args.json);
  const dryRun = Boolean(args['dry-run']);

  const emit = (exitCode, payload) => {
    if (jsonMode) {
      console.log(
        JSON.stringify({
          ok: exitCode === 0,
          exitCode,
          nextAction: exitCode === 0 ? 'REPORT_AND_STOP' : exitCode === 2 ? 'FIX_ARGUMENTS' : 'INSPECT_ERROR',
          ...payload,
        })
      );
    }
    return exitCode;
  };

  if (args.help) {
    if (jsonMode) return emit(0, { help: HELP });
    console.log(HELP);
    return 0;
  }

  if (!fs.existsSync(SOURCE_DIR)) {
    const msg = `Skill source directory not found: ${SOURCE_DIR}`;
    if (!jsonMode) console.error(`ERROR: ${msg}`);
    return emit(1, { error: msg, source: SOURCE_DIR });
  }

  let targets = [];
  if (args.dir && args.dir !== true) {
    targets = [path.resolve(String(args.dir))];
  } else {
    const rawTarget = String(args.agent || args.target || 'agents').trim().toLowerCase();
    if (rawTarget === 'all') {
      targets = Object.values(TARGET_PRESETS).map((fn) => fn());
    } else if (TARGET_PRESETS[rawTarget]) {
      targets = [TARGET_PRESETS[rawTarget]()];
    } else {
      const msg = `Unknown --agent/--target: ${rawTarget} (expected: agents | claude | codex | cursor | all)`;
      if (!jsonMode) console.error(`ERROR: ${msg}`);
      return emit(2, { error: msg });
    }
  }

  const installed = [];
  for (const dest of targets) {
    if (dryRun) {
      installed.push({ target: dest, files: [] });
      if (!jsonMode) console.log(`[dry-run] ${SOURCE_DIR} -> ${dest}`);
    } else {
      const files = copyDirRecursive(SOURCE_DIR, dest);
      installed.push({ target: dest, fileCount: files.length });
      if (!jsonMode) console.log(`Installed skill (${files.length} files): ${dest}`);
    }
  }

  return emit(0, { source: SOURCE_DIR, targets, installed, dryRun });
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  const a = path.resolve(process.argv[1]);
  const b = path.resolve(fileURLToPath(import.meta.url));
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
})();

if (isMain) {
  process.exit(runInstallSkill(process.argv.slice(2)));
}
