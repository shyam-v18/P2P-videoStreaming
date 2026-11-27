/**
 * ============================================================================
 *  public/js/timer.js — server-synced countdown
 * ============================================================================
 *
 *  The server gives us `remainingMs` at JOIN time. We convert that to a local
 *  Date.now() deadline ONCE and count down locally. That way:
 *    - No per-tick server roundtrip
 *    - Local clock drift is measured from a single trusted anchor
 *    - The `onExpire` callback fires exactly when the server's clock would
 *      say the meeting is over (clamped to at most one tick late)
 *
 *  Three visual thresholds (defined here so the UI doesn't hardcode numbers):
 *    normal    → > warningMs      (default: > 60s)
 *    warning   → ≤ warningMs      (yellow)
 *    critical  → ≤ criticalMs     (red + pulse)
 * ============================================================================
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.Timer = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  function format(ms) {
    const totalSec = Math.max(0, Math.ceil(ms / 1000));
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const s = totalSec % 60;
    const pad = (n) => String(n).padStart(2, '0');
    return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
  }

  class Timer {
    /**
     * @param {object}   opts
     * @param {(t:{remainingMs:number,display:string,warning:boolean,critical:boolean})=>void} [opts.onTick]
     * @param {()=>void} [opts.onExpire]
     * @param {number}   [opts.warningMs]   default 60000 (60s)
     * @param {number}   [opts.criticalMs]  default 15000 (15s)
     */
    constructor({ onTick, onExpire, warningMs = 60000, criticalMs = 15000 } = {}) {
      this._onTick = onTick || (() => {});
      this._onExpire = onExpire || (() => {});
      this._warningMs = warningMs;
      this._criticalMs = criticalMs;
      this._expiryAt = null;
      this._interval = null;
      this._fired = false;
    }

    /**
     * @param {number} localExpiryAt  Date.now() + remainingMs at join time
     */
    start(localExpiryAt) {
      this.stop();
      this._expiryAt = localExpiryAt;
      this._fired = false;
      this._tick();
      if (!this._fired) {
        this._interval = setInterval(() => this._tick(), 1000);
      }
    }

    stop() {
      if (this._interval) {
        clearInterval(this._interval);
        this._interval = null;
      }
    }

    get remainingMs() {
      if (this._expiryAt === null) return 0;
      return Math.max(0, this._expiryAt - Date.now());
    }

    _tick() {
      if (this._expiryAt === null) return;
      const remaining = this._expiryAt - Date.now();

      if (remaining <= 0) {
        if (this._fired) return;
        this._fired = true;
        this.stop();
        this._onTick({ remainingMs: 0, display: '00:00', warning: true, critical: true });
        this._onExpire();
        return;
      }

      this._onTick({
        remainingMs: remaining,
        display: format(remaining),
        warning: remaining <= this._warningMs,
        critical: remaining <= this._criticalMs,
      });
    }
  }

  Timer.format = format;
  return Timer;
});