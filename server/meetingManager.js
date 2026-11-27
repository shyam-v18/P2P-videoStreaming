'use strict';

/**
 * ============================================================================
 *  server/meetingManager.js — in-memory meeting store & lifecycle owner
 * ============================================================================
 *
 *  RESPONSIBILITIES
 *  ----------------
 *    - Generate secure, non-sequential meeting IDs
 *    - Validate meeting durations against config
 *    - Enforce the 1-to-1 capacity rule (max 2 participants)
 *    - Track the authoritative status of every meeting
 *    - Enforce expiry on a server clock (never trust the browser)
 *    - Emit lifecycle events for the signaling layer to broadcast
 *
 *  NON-RESPONSIBILITIES (deliberately kept out of this module)
 *  -----------------------------------------------------------
 *    - WebSocket connections, sockets, heartbeats        -> server/websocket.js
 *    - HTTP request/response handling                    -> server/server.js
 *    - WebRTC signaling messages (offer/answer/ICE)      -> server/websocket.js
 *
 *  STORAGE
 *  -------
 *  A plain `Map` — fine for a single-process v1. Swapping this for Redis or a
 *  DB is a change confined to this file's internals.
 *
 *  EVENTS EMITTED
 *  --------------
 *    'expired'            (meetingInfo)                    — time ran out
 *    'ended'              (meetingInfo, reason)            — explicit end / host left
 *    'participantJoined'  (meetingInfo, participantId)     — guest entered
 *    'participantLeft'    (meetingInfo, participantId)     — guest left
 *
 *  Every event payload is the *public* view (`publicInfo`) — no raw object
 *  references leak to subscribers.
 * ============================================================================
 */

const crypto = require('crypto');
const { EventEmitter } = require('events');
const config = require('./config');

/* -------------------------------------------------------------------------- */
/* Meeting statuses                                                            */
/* -------------------------------------------------------------------------- */

const STATUS = Object.freeze({
  WAITING: 'waiting', // host present, guest not yet joined
  ACTIVE: 'active',   // host + guest connected
  ENDED: 'ended',     // host ended manually (or host left)
  EXPIRED: 'expired', // meeting timer ran out
});

/* -------------------------------------------------------------------------- */
/* Helpers                                                                     */
/* -------------------------------------------------------------------------- */

/** True for the two "final" states, after which a meeting can never revive. */
function isFinalStatus(status) {
  return status === STATUS.ENDED || status === STATUS.EXPIRED;
}

/** Human-readable reason strings used in `meeting.endReason`. */
const END_REASON = Object.freeze({
  HOST_ENDED: 'host-ended',
  HOST_LEFT: 'host-left',
  EXPIRED: 'expired',
});

/* -------------------------------------------------------------------------- */
/* MeetingManager                                                              */
/* -------------------------------------------------------------------------- */

class MeetingManager extends EventEmitter {
  /**
   * @param {object} [options]
   * @param {() => number} [options.clock]         Injectable clock (ms epoch) — for tests.
   * @param {boolean}     [options.autoSchedule]   If false, no per-meeting setTimeout
   *                                               is installed; only sweep() expires them.
   */
  constructor({ clock = () => Date.now(), autoSchedule = true } = {}) {
    super();
    /** @type {Map<string, object>} */
    this._meetings = new Map();
    /** @type {Map<string, NodeJS.Timeout>} */
    this._timers = new Map();
    this._clock = clock;
    this._autoSchedule = autoSchedule;
  }

  /* ====================================================================== */
  /* Creation                                                                */
  /* ====================================================================== */

  /**
   * Create a new meeting.
   *
   * @param {object} params
   * @param {string} params.hostId           Unique ID for the host's connection.
   * @param {number} params.durationMinutes  Must be within config min/max.
   * @returns {object} The stored meeting record (raw internal shape).
   * @throws {Error} on invalid hostId or duration.
   */
  createMeeting({ hostId, durationMinutes }) {
    if (typeof hostId !== 'string' || hostId.length === 0) {
      throw new Error('createMeeting: hostId is required');
    }

    const duration = Number(durationMinutes);
    if (!Number.isInteger(duration)) {
      const err = new Error('createMeeting: durationMinutes must be an integer');
      err.code = 'INVALID_DURATION';
      throw err;
    }
    if (
      duration < config.meeting.minDurationMinutes ||
      duration > config.meeting.maxDurationMinutes
    ) {
      const err = new Error(
        `Duration must be between ${config.meeting.minDurationMinutes} ` +
          `and ${config.meeting.maxDurationMinutes} minutes.`
      );
      err.code = 'INVALID_DURATION';
      throw err;
    }

    const meetingId = this._generateUniqueId();
    const now = this._clock();
    const createdAt = new Date(now).toISOString();
    const expiresAt = new Date(now + duration * 60_000).toISOString();

    const meeting = {
      meetingId,
      createdAt,
      expiresAt,
      durationMinutes: duration,
      hostId,
      participantId: null,
      status: STATUS.WAITING,
      endedAt: null,
      endReason: null,
    };

    this._meetings.set(meetingId, meeting);
    this._scheduleExpiry(meeting);

    return meeting;
  }

  /* ====================================================================== */
  /* Lookup                                                                  */
  /* ====================================================================== */

  /**
   * Fetch a meeting by ID.
   *
   * Side-effect: if the meeting is past its `expiresAt` but was never swept
   * (e.g. the process was idle or a timer fired slightly late), it is
   * finalized to EXPIRED here so callers always observe a consistent state.
   *
   * @returns {object|null} Raw meeting record, or null if not found.
   */
  getMeeting(meetingId) {
    const meeting = this._meetings.get(meetingId);
    if (!meeting) return null;

    if (!isFinalStatus(meeting.status) && this._isExpired(meeting)) {
      this._finalizeExpiry(meeting);
    }
    return meeting;
  }

  /** Whether a meeting is currently in a final (ended/expired) state. */
  isFinished(meetingId) {
    const meeting = this.getMeeting(meetingId);
    return !meeting ? true : isFinalStatus(meeting.status);
  }

  /* ====================================================================== */
  /* Join / leave / end                                                      */
  /* ====================================================================== */

  /**
   * Validate whether a caller may join a meeting, WITHOUT mutating state.
   *
   * Returns a structured result so callers (WebSocket layer) can map `code`
   * to the correct error message / close frame without string matching.
   *
   * @returns {{
   *   ok: boolean,
   *   code?: 'NOT_FOUND'|'EXPIRED'|'ENDED'|'FULL',
   *   message?: string,
   *   meeting?: object,
   * }}
   */
  validateJoin(meetingId) {
    const meeting = this.getMeeting(meetingId);

    if (!meeting) {
      return { ok: false, code: 'NOT_FOUND', message: 'Meeting not found.' };
    }
    if (meeting.status === STATUS.EXPIRED) {
      return {
        ok: false,
        code: 'EXPIRED',
        message: 'This meeting has expired.',
        meeting,
      };
    }
    if (meeting.status === STATUS.ENDED) {
      return {
        ok: false,
        code: 'ENDED',
        message: 'This meeting has ended.',
        meeting,
      };
    }
    if (meeting.participantId !== null) {
      return {
        ok: false,
        code: 'FULL',
        message: 'This meeting already has two participants.',
        meeting,
      };
    }
    return { ok: true, meeting };
  }

  /**
   * Attach a guest to a meeting. Throws with `.code` on any rejection.
   * Callers should typically use `validateJoin` first for a clean error path.
   */
  joinMeeting(meetingId, participantId) {
    const check = this.validateJoin(meetingId);
    if (!check.ok) {
      const err = new Error(check.message);
      err.code = check.code;
      throw err;
    }

    const meeting = check.meeting;
    meeting.participantId = participantId;
    meeting.status = STATUS.ACTIVE;

    this.emit('participantJoined', this.publicInfo(meeting), participantId);
    return meeting;
  }

  /**
   * Remove a user from the meeting.
   *
   * v1 rules:
   *   - Guest leaves  -> slot frees up, status returns to WAITING, host notified.
   *   - Host  leaves  -> treated as ending the meeting (host owns the room).
   *   - Unknown user  -> no-op.
   *
   * @returns {object|null} The updated (or final) meeting, or null.
   */
  leaveMeeting(meetingId, userId) {
    const meeting = this.getMeeting(meetingId);
    if (!meeting || isFinalStatus(meeting.status)) return meeting;

    if (userId === meeting.hostId) {
      return this.endMeeting(meetingId, END_REASON.HOST_LEFT);
    }

    if (userId === meeting.participantId) {
      meeting.participantId = null;
      meeting.status = STATUS.WAITING;
      this.emit('participantLeft', this.publicInfo(meeting), userId);
    }
    return meeting;
  }

  /**
   * Explicitly terminate a meeting (host "End Meeting", or host leaving).
   *
   * @param {string} meetingId
   * @param {string} [reason]
   * @returns {object|null} The meeting, or null if it never existed.
   */
  endMeeting(meetingId, reason = END_REASON.HOST_ENDED) {
    const meeting = this._meetings.get(meetingId);
    if (!meeting) return null;
    if (isFinalStatus(meeting.status)) return meeting;

    meeting.status = STATUS.ENDED;
    meeting.endedAt = new Date(this._clock()).toISOString();
    meeting.endReason = reason;

    this._clearTimer(meetingId);
    this.emit('ended', this.publicInfo(meeting), reason);
    return meeting;
  }

  /* ====================================================================== */
  /* Expiry                                                                  */
  /* ====================================================================== */

  /**
   * Defensive sweeper: finalize every meeting whose expiry has passed.
   * Runs on an interval in server.js as a safety net for any missed timers.
   *
   * @returns {string[]} IDs of meetings that were expired by this sweep.
   */
  sweepExpired() {
    const now = this._clock();
    const expiredIds = [];

    for (const meeting of this._meetings.values()) {
      if (
        !isFinalStatus(meeting.status) &&
        now >= Date.parse(meeting.expiresAt)
      ) {
        this._finalizeExpiry(meeting);
        expiredIds.push(meeting.meetingId);
      }
    }
    return expiredIds;
  }

  /** @private */
  _isExpired(meeting) {
    return this._clock() >= Date.parse(meeting.expiresAt);
  }

  /** @private — flip a meeting to EXPIRED and emit the lifecycle event once. */
  _finalizeExpiry(meeting) {
    if (isFinalStatus(meeting.status)) return;

    meeting.status = STATUS.EXPIRED;
    meeting.endedAt = new Date(this._clock()).toISOString();
    meeting.endReason = END_REASON.EXPIRED;

    this._clearTimer(meeting.meetingId);
    this.emit('expired', this.publicInfo(meeting));
  }

  /* ====================================================================== */
  /* Public views                                                            */
  /* ====================================================================== */

  /**
   * Full view for participants *inside* the meeting: includes user IDs so
   * each client can tell whether it is the host.
   */
  publicInfo(meeting) {
    if (!meeting) return null;
    return {
      meetingId: meeting.meetingId,
      createdAt: meeting.createdAt,
      expiresAt: meeting.expiresAt,
      durationMinutes: meeting.durationMinutes,
      status: meeting.status,
      endReason: meeting.endReason,
      endedAt: meeting.endedAt,
      hostId: meeting.hostId,
      participantId: meeting.participantId,
      meetingUrl: `${config.publicBaseUrl}${config.paths.meetingUrlPrefix}/${meeting.meetingId}`,
      remainingMs: this.remainingMs(meeting),
    };
  }

  /**
   * Pre-join view for `GET /api/meetings/:id`: deliberately hides user IDs.
   * Just enough for the join page to render "joining XYZ…" and reject early.
   */
  publicSummary(meeting) {
    if (!meeting) return null;
    return {
      meetingId: meeting.meetingId,
      createdAt: meeting.createdAt,
      expiresAt: meeting.expiresAt,
      durationMinutes: meeting.durationMinutes,
      status: meeting.status,
      meetingUrl: `${config.publicBaseUrl}${config.paths.meetingUrlPrefix}/${meeting.meetingId}`,
      remainingMs: this.remainingMs(meeting),
      isFull: meeting.participantId !== null,
      isFinished: isFinalStatus(meeting.status),
    };
  }

  /** Milliseconds left on the meeting, clamped to 0 for finished meetings. */
  remainingMs(meeting) {
    if (!meeting || isFinalStatus(meeting.status)) return 0;
    return Math.max(0, Date.parse(meeting.expiresAt) - this._clock());
  }

  /* ====================================================================== */
  /* ID generation                                                           */
  /* ====================================================================== */

  /**
   * Build a cryptographically random ID using the configured alphabet.
   *
   * Why this is safe & unbiased:
   *   - `crypto.randomBytes()` is a CSPRNG (not Math.random).
   *   - The alphabet has exactly 32 symbols and each byte spans 0–255,
   *     so `byte % 32` is perfectly uniform (256 / 32 = 8, no remainder).
   *   - IDs are not derivable from one another (no counters, no timestamps).
   *
   * With the default length of 10 and 32-symbol alphabet: 32^10 ≈ 2^50
   * possible values — infeasible to enumerate for a v1.
   */
  _secureId() {
    const { idAlphabet, idLength } = config.meeting;
    const bytes = crypto.randomBytes(idLength);
    let id = '';
    for (let i = 0; i < idLength; i++) {
      id += idAlphabet[bytes[i] % idAlphabet.length];
    }
    return id;
  }

  /** @private — retry on the (astronomically unlikely) collision. */
  _generateUniqueId() {
    for (let attempt = 0; attempt < 10; attempt++) {
      const id = this._secureId();
      if (!this._meetings.has(id)) return id;
    }
    throw new Error(
      '[meetingManager] Could not generate a unique meeting ID after 10 attempts'
    );
  }

  /* ====================================================================== */
  /* Scheduling & shutdown                                                   */
  /* ====================================================================== */

  /**
   * @private
   * Install a per-meeting `setTimeout` that fires exactly at `expiresAt`.
   * This gives millisecond-accurate expiry without waiting for the sweep.
   * `unref()` keeps the timer from blocking process exit.
   */
  _scheduleExpiry(meeting) {
    if (!this._autoSchedule) return;

    const msUntilExpiry = Date.parse(meeting.expiresAt) - this._clock();
    if (msUntilExpiry <= 0) return; // already stale — sweep/getMeeting will handle it

    const timer = setTimeout(() => {
      this._timers.delete(meeting.meetingId);
      const current = this._meetings.get(meeting.meetingId);
      if (current && !isFinalStatus(current.status)) {
        this._finalizeExpiry(current);
      }
    }, msUntilExpiry);

    if (typeof timer.unref === 'function') timer.unref();
    this._timers.set(meeting.meetingId, timer);
  }

  /** @private */
  _clearTimer(meetingId) {
    const timer = this._timers.get(meetingId);
    if (timer) {
      clearTimeout(timer);
      this._timers.delete(meetingId);
    }
  }

  /**
   * Remove a finished meeting from the store. Called by the signaling layer
   * once every connected client has been notified of the end/expiry.
   * No-op for meetings still in WAITING/ACTIVE.
   */
  remove(meetingId) {
    const meeting = this._meetings.get(meetingId);
    if (!meeting) return false;
    if (!isFinalStatus(meeting.status)) return false;

    this._clearTimer(meetingId);
    this._meetings.delete(meetingId);
    return true;
  }

  /** Release all timers and clear the store — used on graceful shutdown. */
  shutdown() {
    for (const timer of this._timers.values()) clearTimeout(timer);
    this._timers.clear();
    this._meetings.clear();
    this.removeAllListeners();
  }

  /** Debug helper — number of meetings currently tracked. */
  get size() {
    return this._meetings.size;
  }
}

/* -------------------------------------------------------------------------- */
/* Exports                                                                     */
/* -------------------------------------------------------------------------- */

// Default export: a process-wide singleton the server layer wires up.
const meetingManager = new MeetingManager();

module.exports = meetingManager;

// Named exports for tests and advanced use (custom clock, isolated instances).
module.exports.MeetingManager = MeetingManager;
module.exports.STATUS = STATUS;
module.exports.END_REASON = END_REASON;