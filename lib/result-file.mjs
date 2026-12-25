// lib/result-file.mjs - the ONLY reliable channel for the fill script log.
//
// WHY this exists (2026-10-27, measured):
//   1) When ego hits "this task space is with the user" it STOPS forwarding
//      the script stdout, while the process still exits 0. An orchestrator
//      that only looks at stdout/exit code calls that a SUCCESS -> the ledger
//      says filled while the form is empty. That is the false-success hole.
//   2) The ego sandbox FREEZES console (Object.isFrozen(console) === true),
//      so hijacking console.log throws and takes the whole script down.
//      -> the only way is an explicit write from this module.
//
// The path comes from args.resultFile, set by publish-all.mjs.

import fs from 'node:fs';
import path from 'node:path';

export const RESULT_FILE = (() => {
  try {
    const a = globalThis.__OP_ARGS__;
    // ⚠️ `resultFileAttempt` 是编排层给的**当次尝试**专属路径（2026-10-30 新增）。
    //    为什么需要它：编排层自动重试时，两次尝试原本写同一个文件，
    //    后一次会把前一次的**失败现场冲掉** → 事后查不到首轮为什么失败。
    //    现在每次尝试写自己的文件，首轮失败日志永久留档。
    const p =
      a && typeof a.resultFileAttempt === 'string' && a.resultFileAttempt
        ? a.resultFileAttempt
        : a && typeof a.resultFile === 'string'
          ? a.resultFile
          : '';
    return p || '';
  } catch {
    return '';
  }
})();

export function appendResult(line) {
  if (!RESULT_FILE) return;
  try {
    fs.mkdirSync(path.dirname(RESULT_FILE), { recursive: true });
    fs.appendFileSync(RESULT_FILE, line + '\n', 'utf8');
  } catch {
    /* write failure must never break the fill */
  }
}
