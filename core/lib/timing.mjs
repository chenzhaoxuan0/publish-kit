// 06_tools/lib/timing.mjs — Per-stage & per-slot machine timing telemetry (§3.7)

import crypto from 'node:crypto';

export function createRunTimer({ runId = '', readyAt = null } = {}) {
  const startedAtMs = Date.now();
  const id = runId || `run_${startedAtMs}_${crypto.randomBytes(3).toString('hex')}`;
  const stagesMs = {};
  const slots = new Map();

  function ensureSlot(slot) {
    const key = String(slot || '');
    if (!slots.has(key)) {
      slots.set(key, {
        slot: key,
        started_ms: null,
        finished_ms: null,
        queued_ms: 0,
        upload_started_at: null,
        platform_done_at: null,
        readback_ms: 0,
        handoff_or_commit_at: null,
        persist_ms: 0,
        machine_ms: 0,
        bytes: 0,
        cache_hit: false,
        block_reason: '',
        outcome: '',
      });
    }
    return slots.get(key);
  }

  return {
    runId: id,
    startedAt: new Date(startedAtMs).toISOString(),
    readyAt: readyAt || new Date(startedAtMs).toISOString(),

    markStage(name, ms) {
      if (!name) return;
      stagesMs[name] = Math.max(0, Math.round(Number(ms) || 0));
    },

    async measureStage(name, fn) {
      const t0 = Date.now();
      try {
        return await fn();
      } finally {
        this.markStage(name, Date.now() - t0);
      }
    },

    startSlot(slot, extra = {}) {
      const rec = ensureSlot(slot);
      rec.started_ms = Date.now();
      rec.queued_ms = Math.max(0, rec.started_ms - startedAtMs);
      if (extra.bytes !== undefined) rec.bytes = Number(extra.bytes) || 0;
      if (extra.cache_hit !== undefined) rec.cache_hit = Boolean(extra.cache_hit);
      if (!rec.upload_started_at) rec.upload_started_at = new Date(rec.started_ms).toISOString();
      return rec;
    },

    markSlotEvent(slot, patch = {}) {
      const rec = ensureSlot(slot);
      Object.assign(rec, patch);
      return rec;
    },

    finishSlot(slot, { outcome = '', blockReason = '', bytes, cacheHit, persistMs } = {}) {
      const rec = ensureSlot(slot);
      const now = Date.now();
      rec.finished_ms = now;
      if (rec.started_ms !== null) {
        rec.machine_ms = Math.max(0, now - rec.started_ms);
      }
      if (!rec.handoff_or_commit_at) rec.handoff_or_commit_at = new Date(now).toISOString();
      if (outcome) rec.outcome = outcome;
      if (blockReason) rec.block_reason = blockReason;
      if (bytes !== undefined) rec.bytes = Number(bytes) || 0;
      if (cacheHit !== undefined) rec.cache_hit = Boolean(cacheHit);
      if (persistMs !== undefined) rec.persist_ms = Math.max(0, Math.round(Number(persistMs) || 0));
      return rec;
    },

    snapshot() {
      const now = Date.now();
      const perSlot = {};
      const finishDeltas = [];
      for (const [k, v] of slots.entries()) {
        perSlot[k] = {
          queued_ms: v.queued_ms,
          upload_started_at: v.upload_started_at,
          platform_done_at: v.platform_done_at,
          readback_ms: v.readback_ms,
          handoff_or_commit_at: v.handoff_or_commit_at,
          persist_ms: v.persist_ms,
          machine_ms: v.machine_ms,
          bytes: v.bytes,
          cache_hit: v.cache_hit,
          block_reason: v.block_reason,
          outcome: v.outcome,
        };
        if (v.finished_ms !== null) {
          finishDeltas.push(Math.max(0, v.finished_ms - startedAtMs));
        }
      }
      finishDeltas.sort((a, b) => a - b);
      return {
        run_id: id,
        ready_at: this.readyAt,
        accepted_at: this.startedAt,
        machine_e2e_ms: Math.max(0, now - startedAtMs),
        first_slot_ms: finishDeltas.length ? finishDeltas[0] : null,
        last_slot_ms: finishDeltas.length ? finishDeltas[finishDeltas.length - 1] : null,
        stages_ms: { ...stagesMs },
        per_slot: perSlot,
      };
    },
  };
}
