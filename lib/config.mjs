// lib/config.mjs — 配置层
//
// 核心契约：**没配置就跳过 + 告警，永远不填猜的值。**
//
// 理由：这些脚本的终点**默认**是「停在发布按钮前」（开了 auto_publish 的线例外）。
// 猜错的分区会静默落到发布页上，
// 用户可能发布前都没发现。留空时的告警是一次明确提醒，成本远低于发错。
//
// （这条契约继承自 ../content/07_tools/publish-kit/lib/config.cjs，语义一致，
//   但实现换成 ESM + ego lite 运行时。）
//
// ⚠️ 布尔字段一律用 bool()，不能用 hint()——hint() 会把 false 转成字符串
//    'false'，那是真值，会把「关」读成「开」。

import fs from 'node:fs';
import os from 'node:os';
import { appendResult } from './result-file.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';

const SKILL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_CONFIG_PATH = path.join(defaultUserDataDir(), 'config.yaml');
const EXAMPLE_PATH = path.join(SKILL_DIR, 'config.example.yaml');

/**
 * Out-of-repo user data directory (PUBLISH_KIT_HOME -> %LOCALAPPDATA%\publish-kit / $XDG_CONFIG_HOME/publish-kit).
 * Credentials (.env / config.yaml) strictly live here, never inside any git repository cwd.
 */
export function defaultUserDataDir() {
  if (process.env.PUBLISH_KIT_HOME && process.env.PUBLISH_KIT_HOME.trim()) {
    return path.resolve(process.env.PUBLISH_KIT_HOME.trim());
  }
  if (process.platform === 'win32') {
    const base = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(base, 'publish-kit');
  }
  const xdg = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(xdg, 'publish-kit');
}

export function envFilePath() {
  return path.join(defaultUserDataDir(), '.env');
}

/**
 * Parse KEY=VALUE .env text cleanly (supports # comments, blank lines, optional `export `, single/double quotes).
 */
export function parseDotEnvText(text) {
  const out = {};
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (/^export\s+/.test(line)) line = line.slice(line.indexOf(' ') + 1).trim();
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let val = line.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1);
    } else {
      const hashIdx = val.search(/\s+#/);
      if (hashIdx >= 0) val = val.slice(0, hashIdx).trim();
    }
    out[key] = val;
  }
  return out;
}

/**
 * Load out-of-repo `<PUBLISH_KIT_HOME>/.env` into targetEnv WITHOUT overriding existing keys.
 * Strictly refuses loading any `.env` inside cwd or a git repo root.
 */
export function loadOutOfRepoEnvFile({
  envDir = defaultUserDataDir(),
  targetEnv = process.env,
  cwd = process.cwd(),
} = {}) {
  const resolvedDir = path.resolve(envDir);
  const candidate = path.join(resolvedDir, '.env');
  const norm = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);

  // Refuse any repo-cwd / repo-root .env
  const resolvedCwd = path.resolve(cwd);
  if (
    norm(resolvedDir) === norm(resolvedCwd) ||
    norm(candidate) === norm(path.join(resolvedCwd, '.env')) ||
    fs.existsSync(path.join(resolvedDir, '.git'))
  ) {
    return {
      loaded: false,
      envFilePath: candidate,
      loadedKeys: [],
      skippedExisting: [],
      refused: 'refused_repo_or_cwd_env_file',
    };
  }

  if (!fs.existsSync(candidate)) {
    return { loaded: false, envFilePath: candidate, loadedKeys: [], skippedExisting: [] };
  }

  let parsed = {};
  try {
    parsed = parseDotEnvText(fs.readFileSync(candidate, 'utf8'));
  } catch (e) {
    return {
      loaded: false,
      envFilePath: candidate,
      loadedKeys: [],
      skippedExisting: [],
      error: String(e?.message || e),
    };
  }

  const loadedKeys = [];
  const skippedExisting = [];
  for (const [k, v] of Object.entries(parsed)) {
    if (targetEnv[k] !== undefined) {
      skippedExisting.push(k);
    } else {
      targetEnv[k] = v;
      loadedKeys.push(k);
    }
  }
  return { loaded: true, envFilePath: candidate, loadedKeys, skippedExisting };
}

// Auto-load out-of-repo `<PUBLISH_KIT_HOME>/.env` when present (no-op if absent; never creates dirs)
// The isolated browser worker receives its settings explicitly and never needs API credentials.
if (!globalThis.__OP_CHROME__) loadOutOfRepoEnvFile();

// R17-D1（2026-12-26）：EgoLite Node 运行时不继承宿主 process.env，唯一可靠传参通道是
// runEgoScript 注入的 globalThis.__OP_ARGS__。全部运行时开关均按「__OP_ARGS__ 优先 → process.env → 默认」动态解析。
function opArgs() {
  return typeof globalThis !== 'undefined' && globalThis.__OP_ARGS__ && typeof globalThis.__OP_ARGS__ === 'object'
    ? globalThis.__OP_ARGS__
    : {};
}

function resolveConfigPath() {
  const fromArgs = opArgs().configPath;
  if (typeof fromArgs === 'string' && fromArgs.trim()) return path.resolve(fromArgs.trim());
  const fromEnv = process.env.PUBLISH_KIT_CONFIG || process.env.OP_CONFIG_PATH;
  if (typeof fromEnv === 'string' && fromEnv.trim()) return path.resolve(fromEnv.trim());
  return path.join(defaultUserDataDir(), 'config.yaml');
}

/**
 * 显式指定了 config 来源（__OP_ARGS__.configPath / OP_CONFIG_PATH / PUBLISH_KIT_CONFIG）时，
 * 该份 config 即为唯一权威 —— hint() 不再做用户目录凭据兜底
 * （评测镜像/CI/单测的隔离前提：显式 config = 不许碰本机凭据）。
 */
function explicitConfigSource() {
  const fromArgs = opArgs().configPath;
  if (typeof fromArgs === 'string' && fromArgs.trim()) return true;
  return Boolean(String(process.env.OP_CONFIG_PATH || '').trim() || String(process.env.PUBLISH_KIT_CONFIG || '').trim());
}

/**
 * 2026-12-30（001-birthday-V2 youtube CREDENTIALS_REQUIRED 根因修复）：
 * config.yaml 被 gitignore（凭据绝不进 git 仓），镜像/新克隆的 SKILL_DIR 下常常没有；
 * 凭据的正式存放地是 out-of-repo 用户目录（PUBLISH_KIT_HOME / %LOCALAPPDATA%\publish-kit）。
 * 仓内不存在且用户目录存在 → 回退用户目录；两处都缺 → 维持仓内路径（load() 报错文案指路）。
 */
export function pickDefaultConfigPath({ repoPath = DEFAULT_CONFIG_PATH, userPath, exists = (p) => fs.existsSync(p) } = {}) {
  const user = userPath || path.join(defaultUserDataDir(), 'config.yaml');
  if (!exists(repoPath) && exists(user)) return user;
  return repoPath;
}

export function resolveDefaultConfigPath() {
  return pickDefaultConfigPath();
}

let _doc = null;
let _docPath = '';
const _warned = new Set();

/** 凭据类字段：绝不进 git 仓，仓内 config 缺该值时允许从 out-of-repo 用户目录 config.yaml 兜底 */
const CREDENTIAL_FIELDS = new Set([
  'app_id',
  'app_secret',
  'access_token',
  'client_id',
  'client_secret',
  'refresh_token',
  'api_key',
  'api_secret',
  'oauth_token',
  'oauth_token_secret',
  'user_open_id',
]);

let _userDoc = null;
let _userDocTried = false;

/** 用户目录 config.yaml 懒加载（只读、只取值、绝不打印/回写；仅凭据字段兜底用） */
function userCredentialValue(platform, field) {
  if (!CREDENTIAL_FIELDS.has(String(field || '').trim())) return undefined;
  const p = path.join(defaultUserDataDir(), 'config.yaml');
  if (!fs.existsSync(p)) return undefined;
  if (!_userDocTried) {
    _userDocTried = true;
    try {
      _userDoc = YAML.parse(fs.readFileSync(p, 'utf8')) || {};
    } catch {
      _userDoc = null;
    }
  }
  const v = _userDoc?.platforms?.[platform]?.[field];
  return typeof v === 'string' && v.trim() ? v : undefined;
}

/** 是否处于无状态单文件模式（__OP_ARGS__.stateless 或 OP_STATELESS=1）：缺失 config.yaml 优雅降级空默认，禁用隐式 AI 勾选 */
export function isStateless() {
  const fromArgs = opArgs().stateless;
  if (typeof fromArgs === 'boolean') return fromArgs;
  return process.env.OP_STATELESS === '1';
}

function load() {
  const configPath = resolveConfigPath();
  if (_doc && _docPath === configPath) return _doc;
  if (!fs.existsSync(configPath)) {
    if (isStateless()) {
      // Stateless single-file mode: do not throw when config.yaml is absent; do not cache {}
      // so unsetting OP_STATELESS restores normal strict loading.
      return {};
    }
    throw new Error(
      `找不到 config.yaml：${configPath}\n` +
        `  先复制模板：copy "${EXAMPLE_PATH}" "${configPath}"\n` +
        `  或设 OP_CONFIG_PATH 环境变量 / 经 __OP_ARGS__.configPath 指向主仓 config.yaml（eval 镜像走这条，凭据不进镜像目录）。\n` +
        `  然后按注释填写。留空的字段是**有意留空**的（脚本会跳过并告警），不是缺失。`
    );
  }
  try {
    _doc = YAML.parse(fs.readFileSync(configPath, 'utf8')) || {};
    _docPath = configPath;
  } catch (e) {
    throw new Error(`config.yaml 解析失败（${configPath} 第 ${e.linePos?.[0]?.line ?? '?'} 行附近）：${e.message}`);
  }
  return _doc;
}

export function reload() {
  _doc = null;
  _docPath = '';
  _warned.clear();
  _userDoc = null;
  _userDocTried = false;
  return load();
}

/** 处于无状态单文件模式时，允许从本机 config.yaml 读取的运行配置与凭据字段（其余均为业务字段，一律隔离） */
const STATELESS_ALLOWED_PLATFORM_KEYS = new Set([
  'enabled',
  'app_id',
  'app_secret',
  'max_images',
  'access_token',
  'client_id',
  'client_secret',
  'refresh_token',
  'api_key',
  'api_secret',
  'oauth_token',
  'oauth_token_secret',
  'user_open_id',
]);

function isStatelessBusinessBlocked(platform, field) {
  if (!isStateless()) return false;
  return !STATELESS_ALLOWED_PLATFORM_KEYS.has(String(field || '').trim());
}

function platformSection(key) {
  const doc = load();
  return doc.platforms?.[key] || {};
}

/** 取字符串值；未配置返回 ''；无状态模式下隔离本机业务配置字段 */
export function hint(platform, field) {
  if (isStatelessBusinessBlocked(platform, field)) return '';
  const v = platformSection(platform)[field];
  // 2026-12-30：激活 config 里没有该**凭据字段**时，回退 out-of-repo 用户目录 config.yaml。
  // 两道闸门：stateless 隔离模式禁用（评测/单文件只看显式 configPath 那份）；
  // 显式指定 config 来源时禁用（该份 config 即唯一权威，绝不偷读本机凭据）。
  if ((v === undefined || v === null || v === '') && !isStateless() && !explicitConfigSource()) {
    const uv = userCredentialValue(platform, field);
    if (uv !== undefined) return uv;
  }
  return typeof v === 'string' ? v : v === undefined || v === null ? '' : String(v);
}

/** 取布尔值。布尔字段一律用这个；无状态模式下隔离本机业务配置字段 */
export function bool(platform, field) {
  if (isStatelessBusinessBlocked(platform, field)) return false;
  const v = platformSection(platform)[field];
  if (typeof v === 'boolean') return v;
  if (v === undefined || v === null || v === '') return false;
  return String(v).toLowerCase() === 'true';
}

/** 必填项：空值直接抛错并给补法 */
export function hintOrFail(platform, field, label) {
  const v = hint(platform, field);
  if (!v) {
    throw new Error(
      `[config] 缺少必填项 platforms.${platform}.${field}${label ? '（' + label + '）' : ''}。\n` +
        `  补在 ${resolveConfigPath()}，或用环境变量覆盖（见 SKILL.md「配置」节）。`
    );
  }
  return v;
}

/** 跳过某字段时的统一告警，自动去重 */
export function warnSkipped(platform, field, reason = '') {
  const k = `${platform}.${field}`;
  if (_warned.has(k)) return;
  _warned.add(k);
  const line =
    `⚠ [config] platforms.${k} 未配置 —— 本次**不碰**这个字段，发布前请人工确认` +
    (reason ? `（${reason}）` : '');
  // NOTE: also write it to the result file. console output is cut off when ego
  //   hits the hard stop, and this warning is a REAL gap the user must see.
  appendResult(line);
  console.log(line);
}

/**
 * R11 选择性执行（results/loop-r10/selective-execution-plan.md P1-A）：
 * config 兜底开关。默认 **关闭** —— publish.json / 命令行没显式给值的字段不再回退
 * config 默认执行（「未启用 = 不执行」的契约恢复）；设环境变量 OP_CONFIG_FALLBACK=1
 * 可临时回到旧行为（迁移期用，owner 把要保留的默认值显式写进 sources.yaml 后即可关）。
 */
export function legacyFallbackEnabled() {
  if (isStateless()) return false;
  const fromArgs = opArgs().configFallback;
  if (typeof fromArgs === 'string' && fromArgs.length > 0) return fromArgs === '1';
  return process.env.OP_CONFIG_FALLBACK === '1';
}

/**
 * config 里有默认值、但本次按「显式才动」口径不再自动执行时的统一告警（自动去重）。
 * 与 warnSkipped 的区别：这里 config **有**值，只是契约收敛后不再代填 —— 文案必须说清。
 */
export function warnFallbackDisabled(platform, field, value, label = '') {
  const k = `${platform}.${field}`;
  if (_warned.has(k)) return;
  _warned.add(k);
  const line =
    `⚠ [config] platforms.${k} = ${JSON.stringify(String(value || '').slice(0, 40))} 在 config 里配了默认值，` +
    `但本次 publish.json/命令行未显式给值 → 按选择性执行口径**不自动执行**` +
    (label ? `（${label}）` : '') +
    `。要启用请显式传值或在 sources.yaml 配置；设 OP_CONFIG_FALLBACK=1 可临时恢复旧兜底。`;
  appendResult(line);
  console.log(line);
}

/** 平台是否启用 */
export function enabled(platform) {
  return bool(platform, 'enabled');
}

/** 内容领域（无状态模式下隔离本机业务配置） */
export function domain() {
  if (isStateless()) return '';
  return load().content?.domain || '';
}

/** 界面语言。注意：各平台选择器按中文界面写，切成 en 跑不通 */
export function language() {
  return load().content?.language || 'zh';
}

/** 「含 AI 生成内容」声明。常规模式默认开；OP_STATELESS=1 时禁用隐式默认（返回 false，未填不勾） */
export function declareAi() {
  if (isStateless()) return false;
  const v = load().publish?.declare_ai;
  return v === undefined ? true : Boolean(v);
}

/**
 * Screenshot output directory precedence (never throws when config.yaml is absent):
 *   1. globalThis.__OP_ARGS__?.screenshot_dir (non-empty string, bridged from host into EgoLite IPC)
 *   2. OP_SCREENSHOT_DIR env var (non-empty string)
 *   3. Explicit publish.screenshot_dir in config.yaml (only when config file exists; never throws on missing config)
 *   4. globalThis.__OP_ARGS__?.publish_kit_home (non-empty string) -> <publish_kit_home>/screenshots
 *   5. OP_STATELESS === '1' or non-empty PUBLISH_KIT_HOME env var -> defaultUserDataDir()/screenshots
 *   6. Repo-relative 05_ops/screenshots anchored at WORKSPACE_DIR (managed operation default)
 */
export function screenshotDir({ stateless } = {}) {
  const args = opArgs();
  const fromArgs = typeof args.screenshot_dir === 'string' ? args.screenshot_dir.trim() : '';
  if (fromArgs) return path.resolve(fromArgs);

  const fromEnv = typeof process.env.OP_SCREENSHOT_DIR === 'string' ? process.env.OP_SCREENSHOT_DIR.trim() : '';
  if (fromEnv) return path.resolve(fromEnv);

  const argsHome = typeof args.publish_kit_home === 'string' ? args.publish_kit_home.trim() : '';
  const envHome = typeof process.env.PUBLISH_KIT_HOME === 'string' ? process.env.PUBLISH_KIT_HOME.trim() : '';
  const effStateless = typeof stateless === 'boolean' ? stateless : isStateless();
  const useUserDir = effStateless || Boolean(argsHome) || Boolean(envHome);

  const configPath = resolveConfigPath();
  if (fs.existsSync(configPath)) {
    let explicit;
    try {
      explicit = load().publish?.screenshot_dir;
    } catch {
      explicit = undefined;
    }
    if (typeof explicit === 'string' && explicit.trim()) {
      const d = explicit.trim();
      const base = argsHome ? path.resolve(argsHome) : useUserDir ? defaultUserDataDir() : WORKSPACE_DIR;
      return path.isAbsolute(d) ? d : path.resolve(base, d);
    }
  }

  if (argsHome) {
    return path.join(path.resolve(argsHome), 'screenshots');
  }
  if (useUserDir) {
    return path.join(defaultUserDataDir(), 'screenshots');
  }
  return path.resolve(WORKSPACE_DIR, '05_ops/screenshots');
}

/** 工作区根目录 */
export const WORKSPACE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** ego lite 任务空间命名前缀（一个用户目标 = 一个空间）
 *  ⚠️ 必须是 'op'：ego lite 的 TaskSpace 是**ego 应用全局**的，
 *     前缀撞车会让两个工作区互相接管对方的表单页。 */
export function spacePrefix() {
  return load().runtime?.space_prefix || 'op';
}

/** 导出路径（供诊断用）。configPath() 动态解析（OP_CONFIG_PATH 优先） */
export const paths = { get CONFIG_PATH() { return resolveConfigPath(); }, DEFAULT_CONFIG_PATH, EXAMPLE_PATH, SKILL_DIR };
