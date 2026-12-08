'use strict';

/**
 * Zhihu image/pin upload gate helpers.
 * Evaluates current DOM upload progress and detects stalled uploads.
 */

function decideUploadAction(st, count) {
  const target = Math.max(0, Number(count) || 0);
  if (!st || typeof st !== 'object') {
    return { action: 'wait', reason: 'no_state', done: 0 };
  }
  const uploaded = Math.max(0, Number(st.uploaded ?? st.done ?? 0) || 0);
  const counter = Math.max(0, Number(st.counter ?? uploaded) || 0);
  const blobs = Math.max(0, Number(st.blobs ?? 0) || 0);

  if (target > 0 && blobs > target * 2) {
    return {
      action: 'abort',
      reason: `blob count (${blobs}) exceeds 2x target (${target})`,
      done: uploaded,
    };
  }

  if (target === 0 || (uploaded >= target && counter >= target)) {
    return {
      action: 'ready',
      reason: `uploaded=${uploaded}, counter=${counter}, target=${target}`,
      done: uploaded,
    };
  }

  if (st.stalled === true) {
    return {
      action: 'retry',
      reason: `stalled at uploaded=${uploaded}, counter=${counter}, target=${target}`,
      done: uploaded,
    };
  }

  if (st.uploading === true || blobs > 0 || st.progress === true) {
    return {
      action: 'wait',
      reason: `in progress: uploaded=${uploaded}, counter=${counter}, blobs=${blobs}, target=${target}`,
      done: uploaded,
    };
  }

  return {
    action: 'retry',
    reason: `incomplete without active blobs: uploaded=${uploaded}, counter=${counter}, target=${target}`,
    done: uploaded,
  };
}

function isStalled(history, stallPolls = 6) {
  if (!Array.isArray(history) || stallPolls <= 1 || history.length < stallPolls) {
    return false;
  }
  const tail = history.slice(-stallPolls);
  const sig = (item) => {
    if (!item || typeof item !== 'object') return 'none';
    const u = Number(item.uploaded ?? item.done ?? 0) || 0;
    const c = Number(item.counter ?? u) || 0;
    const b = Number(item.blobs ?? 0) || 0;
    return `${u}:${c}:${b}`;
  };
  const first = sig(tail[0]);
  return tail.every((entry) => sig(entry) === first);
}

module.exports = {
  decideUploadAction,
  isStalled,
};
