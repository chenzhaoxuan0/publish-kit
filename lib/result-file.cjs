// lib/result-file.cjs — 结构化结果文件的原子写入与读取
//
// 为什么需要：
//   1) ego lite 撞上「空间归用户」时会掐断脚本 stdout，但进程仍可能退出 0；
//      结果文件是编排层判断填单成败、是否 sent_unconfirmed / hardStop 的唯一可靠信道。
//   2) 每次尝试写独立结果文件，避免自动重试冲掉首轮失败现场。
//
// 约定：
//   - 通过 `--result-file <path>` 或 `globalThis.__KIT_ARGS__.resultFileAttempt / resultFile` 指定路径
//   - writeResultFile: 原子写 JSON（同目录 tmp + rename）
//   - readResultFile: 安全读 JSON（不存在或损坏返回 null）
//   - emitResult: 如有 result-file 则写盘，并打印一行 `KIT_RESULT: <json>`

const fs = require('fs');
const path = require('path');

function resolveFromArgv(argv = process.argv.slice(2)) {
  for (let i = 0; i < argv.length; i++) {
    const a = String(argv[i] || '');
    if (a === '--result-file' && argv[i + 1]) return argv[i + 1];
    if (a.startsWith('--result-file=')) return a.slice('--result-file='.length);
  }
  return '';
}

function resolveResultFilePath(explicitPath = '') {
  if (explicitPath) return String(explicitPath);
  try {
    const a = globalThis.__KIT_ARGS__;
    if (a && typeof a === 'object') {
      if (typeof a.resultFileAttempt === 'string' && a.resultFileAttempt) return a.resultFileAttempt;
      if (typeof a.resultFile === 'string' && a.resultFile) return a.resultFile;
      if (typeof a['result-file'] === 'string' && a['result-file']) return a['result-file'];
    }
  } catch {
    /* ignore */
  }
  return resolveFromArgv();
}

function normalizeJsonPath(filePath) {
  if (!filePath) return '';
  const abs = path.resolve(String(filePath));
  return /\.log$/i.test(abs) ? abs.replace(/\.log$/i, '.json') : abs;
}

/**
 * 原子写结果 JSON 文件。
 * 支持 writeResultFile(filePath, payload) 或 writeResultFile(payload)（从参数自动解析路径）。
 */
function writeResultFile(filePath, payload) {
  let target = filePath;
  let data = payload;
  if (filePath && typeof filePath === 'object' && payload === undefined) {
    data = filePath;
    target = resolveResultFilePath();
  }
  const jsonPath = normalizeJsonPath(target);
  if (!jsonPath) return null;

  const doc = {
    at: new Date().toISOString(),
    ...(data && typeof data === 'object' ? data : { value: data }),
  };
  const dir = path.dirname(jsonPath);
  const base = path.basename(jsonPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${base}.tmp.${process.pid}.${Date.now()}`);
  try {
    fs.writeFileSync(tmp, JSON.stringify(doc, null, 2), 'utf8');
    fs.renameSync(tmp, jsonPath);
  } catch (e) {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch {
      /* ignore cleanup error */
    }
    throw e;
  }
  return jsonPath;
}

/**
 * 安全读取结果 JSON 文件；不存在或解析失败返回 null。
 */
function readResultFile(filePath) {
  const jsonPath = normalizeJsonPath(filePath || resolveResultFilePath());
  if (!jsonPath || !fs.existsSync(jsonPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * 写结果文件（如已配置 `--result-file`）并输出 `KIT_RESULT: <json>`。
 */
function emitResult(payload = {}, opts = {}) {
  const doc = {
    at: new Date().toISOString(),
    ...(payload && typeof payload === 'object' ? payload : { value: payload }),
  };
  const target = resolveResultFilePath(opts.resultFile || '');
  if (target) {
    try {
      writeResultFile(target, doc);
    } catch {
      /* 结果文件写入失败不影响主流程 */
    }
  }
  if (!opts.silent) {
    console.log(`KIT_RESULT: ${JSON.stringify(doc)}`);
  }
  return doc;
}

module.exports = {
  writeResultFile,
  readResultFile,
  emitResult,
  resolveResultFilePath,
  normalizeJsonPath,
};
