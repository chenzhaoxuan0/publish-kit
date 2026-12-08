// lib/exit-codes.cjs — 语义化退出码与机器可读下一步建议

const EXIT = Object.freeze({
  OK: 0,
  USAGE: 2,
  PREFLIGHT: 10,
  LOGIN: 11,
  BLOCKED: 12,
  CHANNEL: 20,
  RUNTIME: 30,
});

function exitCodeForVerdict(verdict) {
  const v = String(verdict || '').trim().toLowerCase();
  if (!v || v === 'ok' || v === 'cosmetic' || v === 'degraded') return EXIT.OK;
  if (v === 'usage' || v === 'invalid_args') return EXIT.USAGE;
  if (v === 'content-rejected' || v === 'preflight' || v === 'content_rejected') return EXIT.PREFLIGHT;
  if (v === 'login-required' || v === 'login_required') return EXIT.LOGIN;
  if (v === 'blocked' || v === 'quota-exceeded' || v === 'quota_exceeded' || v === 'ledger_blocked') {
    return EXIT.BLOCKED;
  }
  if (v === 'channel-dead' || v === 'channel_dead' || v === 'channel_down' || v === 'fail') {
    return EXIT.CHANNEL;
  }
  return EXIT.RUNTIME;
}

function nextActionFor(codeOrVerdict) {
  const code = typeof codeOrVerdict === 'number' ? codeOrVerdict : exitCodeForVerdict(codeOrVerdict);
  switch (code) {
    case EXIT.OK:
      return 'REPORT_AND_STOP';
    case EXIT.USAGE:
      return 'FIX_ARGUMENTS';
    case EXIT.PREFLIGHT:
      return 'FIX_CONTENT_OR_MANIFEST';
    case EXIT.LOGIN:
      return 'ASK_USER_LOGIN';
    case EXIT.BLOCKED:
      return 'SKIP_OR_CONFIRM_REPEAT';
    case EXIT.CHANNEL:
      return 'REPAIR_CHANNEL';
    case EXIT.RUNTIME:
    default:
      return 'INSPECT_LOGS_AND_RETRY';
  }
}

/**
 * 根据编排结果汇总得出最高优先级的语义退出码。
 */
function exitCodeForResults(results = [], probe = null) {
  const failed = (results || []).filter((r) => r && !r.ok);
  if (!failed.length) return EXIT.OK;
  if (probe && probe.ok === false) return EXIT.CHANNEL;
  const verdicts = failed.map((r) => r.diagnosis && r.diagnosis.verdict).filter(Boolean);
  if (verdicts.includes('channel-dead')) return EXIT.CHANNEL;
  if (verdicts.includes('login-required')) return EXIT.LOGIN;
  if (verdicts.includes('content-rejected')) return EXIT.PREFLIGHT;
  return EXIT.RUNTIME;
}

module.exports = {
  EXIT,
  exitCodeForVerdict,
  nextActionFor,
  exitCodeForResults,
};
