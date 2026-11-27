/**
 * ============================================================================
 *  public/js/signaling.js — browser WebSocket client for the signaling server
 * ============================================================================
 *
 *  WHAT THIS FILE DOES
 *  -------------------
 *    - Maintains ONE WebSocket connection to /ws
 *    - Exposes a tiny event emitter: on / off / once / emit
 *    - Provides typed helpers so callers never build JSON by hand:
 *        createMeeting(), joinMeeting(), sendOffer(), sendAnswer(),
 *        sendIceCandidate(), leave(), endMeeting()
 *    - Queues client→server messages during the *initial* connect and
 *      flushes them on 'open' (fixes the HELLO-race for real)
 *    - Handles HELLO → sets this.userId, resolves this.ready
 *    - Auto-reconnects on unexpected close with bounded exponential backoff
 *      + jitter. Emits 'reconnecting' and 'reconnected' so callers can
 *      re-run their JOIN_MEETING logic.
 *    - Does NOT auto-reconnect when close() is called deliberately.
 *
 *  WHAT THIS FILE DOES *NOT* DO
 *  ----------------------------
 *    - Media:      never calls getUserMedia or RTCPeerConnection
 *    - DOM:        never touches elements — zero DOM knowledge
 *    - Meeting:    knows nothing about who the host is, what a meeting is,
 *                  or the WebRTC negotiation order. Those are meeting.js's
 *                  responsibilities.
 *
 *  EVENT CONTRACT (what meeting.js / webrtc.js will listen to)
 *  -----------------------------------------------------------
 *    'open'           {}                      WS socket is open (pre-HELLO)
 *    'ready'          { userId }              HELLO received; safe to send
 *    'reconnecting'   { attempt }             unexpected close; backoff started
 *    'reconnected'    { userId }              HELLO after reconnect; rejoin
 *    'closed'         { code, reason, gaveUp? }  permanent close
 *    'socket-error'   event                   low-level WS error (rare)
 *
 *    'MEETING_CREATED'  { meetingId, hostId, ... }
 *    'MEETING_JOINED'   { role, meetingId, ... }
 *    'USER_JOINED'      { meetingId, userId, role }
 *    'USER_LEFT'        { meetingId, userId, role }
 *    'OFFER'            { sdp, from, meetingId }
 *    'ANSWER'           { sdp, from, meetingId }
 *    'ICE_CANDIDATE'    { candidate, from, meetingId }
 *    'MEETING_ENDED'    { reason, ... }
 *    'MEETING_EXPIRED'  { ... }
 *    'LEFT_MEETING'     { meetingId }
 *    'ERROR'            { code, message }
 * ============================================================================
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.Signaling = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  /* -------------------------------------------------------------------- */
  /* Types (kept in sync with server/websocket.js MSG constants)          */
  /* -------------------------------------------------------------------- */

  const T = Object.freeze({
    // Client -> server
    CREATE_MEETING: 'CREATE_MEETING',
    JOIN_MEETING: 'JOIN_MEETING',
    OFFER: 'OFFER',
    ANSWER: 'ANSWER',
    ICE_CANDIDATE: 'ICE_CANDIDATE',
    LEAVE_MEETING: 'LEAVE_MEETING',
    END_MEETING: 'END_MEETING',
    // Server -> client
    HELLO: 'HELLO',
    MEETING_CREATED: 'MEETING_CREATED',
    MEETING_JOINED: 'MEETING_JOINED',
    USER_JOINED: 'USER_JOINED',
    USER_LEFT: 'USER_LEFT',
    MEETING_ENDED: 'MEETING_ENDED',
    MEETING_EXPIRED: 'MEETING_EXPIRED',
    LEFT_MEETING: 'LEFT_MEETING',
    ERROR: 'ERROR',
  });

  /* -------------------------------------------------------------------- */
  /* Signaling                                                            */
  /* -------------------------------------------------------------------- */

  class Signaling {
    /**
     * @param {object}  [opts]
     * @param {string}  [opts.url]                  Explicit ws:// URL. Omit in
     *                                              browser to derive from location.
     * @param {number}  [opts.maxReconnectAttempts] Default 5.
     * @param {number}  [opts.reconnectBaseMs]      Default 500.
     * @param {number}  [opts.reconnectMaxMs]       Default 15000.
     * @param {number}  [opts.requestTimeoutMs]     Default 10000 (send-and-wait).
     */
    constructor(opts = {}) {
      this.url = opts.url || null;
      this.maxReconnectAttempts = opts.maxReconnectAttempts ?? 5;
      this.reconnectBaseMs = opts.reconnectBaseMs ?? 500;
      this.reconnectMaxMs = opts.reconnectMaxMs ?? 15000;
      this.requestTimeoutMs = opts.requestTimeoutMs ?? 10000;

      /** @type {WebSocket|null} */
      this.ws = null;
      /** @type {string|null} */
      this.userId = null;
      /** @type {'idle'|'connecting'|'open'|'reconnecting'|'closed'} */
      this.state = 'idle';

      this._listeners = new Map();
      this._sendQueue = [];
      this._reconnectAttempts = 0;
      this._reconnectTimer = null;
      this._deliberateClose = false;

      // Resolves the first time HELLO arrives. Never rejects; callers that
      // need a timeout can Promise.race() themselves.
      this._readyPromise = new Promise((resolve) => {
        this._resolveReady = resolve;
      });
      /** @type {Promise<string>} resolves with userId after HELLO. */
      this.ready = this._readyPromise;
    }

    /* ================================================================== */
    /* Public: connection lifecycle                                       */
    /* ================================================================== */

    connect() {
      if (this.state === 'open' || this.state === 'connecting') return;
      this._deliberateClose = false;
      this.state = 'connecting';
      this._openSocket();
    }

    /**
     * Permanent close. Disables auto-reconnect. Safe to call multiple times.
     */
    close(code = 1000, reason = 'client closed') {
      this._deliberateClose = true;
      this.state = 'closed';

      if (this._reconnectTimer) {
        clearTimeout(this._reconnectTimer);
        this._reconnectTimer = null;
      }

      if (this.ws) {
        try {
          this.ws.close(code, reason);
        } catch {
          /* ignore */
        }
      }
      this.ws = null;
      this._sendQueue = [];
    }

    /** Alias for close() — reads nicely in shutdown paths. */
    disconnect() {
      this.close();
    }

    /* ================================================================== */
    /* Public: events                                                     */
    /* ================================================================== */

    /**
     * Subscribe. Returns an unsubscribe function.
     * @param {string} type
     * @param {(data:any)=>void} fn
     * @returns {() => void}
     */
    on(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, new Set());
      this._listeners.get(type).add(fn);
      return () => this.off(type, fn);
    }

    off(type, fn) {
      this._listeners.get(type)?.delete(fn);
    }

    /**
     * Resolves the next time `type` fires. Returns an unsubscribe-capable
     * promise-shaped object via `.cancel()` for cleanup if needed.
     */
    once(type) {
      return new Promise((resolve) => {
        const unsub = this.on(type, (data) => {
          unsub();
          resolve(data);
        });
      });
    }

    /** @private */
    _emit(type, data) {
      const listeners = this._listeners.get(type);
      if (!listeners || listeners.size === 0) return;
      for (const fn of Array.from(listeners)) {
        try {
          fn(data);
        } catch (err) {
          console.error(`[signaling] "${type}" handler threw:`, err);
        }
      }
    }

    /* ================================================================== */
    /* Public: typed senders                                              */
    /* ================================================================== */

    /** Send any raw message. Returns false if the socket cannot accept it. */
    send(msg) {
      if (!msg || typeof msg.type !== 'string') {
        throw new Error('signaling.send() requires { type: string, ... }');
      }

      if (this.ws && this.ws.readyState === 1 /* OPEN */) {
        try {
          this.ws.send(JSON.stringify(msg));
          return true;
        } catch (err) {
          console.warn('[signaling] send failed:', err.message);
          return false;
        }
      }

      if (this.state === 'connecting') {
        // Queue during the initial handshake only. Do NOT queue during
        // 'reconnecting' — replaying stale JOIN_MEETING with a new userId
        // would be wrong; callers must rejoin explicitly on 'reconnected'.
        this._sendQueue.push(msg);
        return true;
      }

      console.warn(`[signaling] send() ignored — state=${this.state}`);
      return false;
    }

    /**
     * @param {number} durationMinutes
     * @returns {Promise<object>} MEETING_CREATED payload
     */
    createMeeting(durationMinutes) {
      return this._sendAndWait(
        { type: T.CREATE_MEETING, durationMinutes: Number(durationMinutes) },
        T.MEETING_CREATED
      );
    }

    /**
     * @param {{meetingId:string, role?:'host'|'guest', hostId?:string}} params
     * @returns {Promise<object>} MEETING_JOINED payload
     */
    joinMeeting({ meetingId, role = 'guest', hostId }) {
      const payload = { type: T.JOIN_MEETING, meetingId, role };
      if (hostId) payload.hostId = hostId;
      return this._sendAndWait(payload, T.MEETING_JOINED);
    }

    /** @param {RTCSessionDescriptionInit} sdp */
    sendOffer(sdp) {
      return this.send({ type: T.OFFER, sdp });
    }

    /** @param {RTCSessionDescriptionInit} sdp */
    sendAnswer(sdp) {
      return this.send({ type: T.ANSWER, sdp });
    }

    /** @param {RTCIceCandidateInit|null} candidate null = end-of-candidates */
    sendIceCandidate(candidate) {
      return this.send({ type: T.ICE_CANDIDATE, candidate });
    }

    /**
     * Guest leaves. Returns LEFT_MEETING ack; swallows timeouts because a
     * host-initiated end could race us and prevent the ack.
     */
    leave() {
      return this._sendAndWait({ type: T.LEAVE_MEETING }, T.LEFT_MEETING).catch(
        (err) => {
          console.warn('[signaling] leave ack:', err.message);
          return null;
        }
      );
    }

    /**
     * Host ends the meeting. Server broadcasts MEETING_ENDED to BOTH sockets
     * (including the caller), so no return value — the caller listens for
     * the 'MEETING_ENDED' event to react.
     */
    endMeeting() {
      return this.send({ type: T.END_MEETING });
    }

    /* ================================================================== */
    /* Internal: socket plumbing                                          */
    /* ================================================================== */

    _resolveUrl() {
      if (this.url) return this.url;
      if (typeof location !== 'undefined' && location.host) {
        const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
        return `${proto}//${location.host}/ws`;
      }
      return 'ws://localhost:3000/ws';
    }

    _openSocket() {
      let ws;
      try {
        ws = new WebSocket(this._resolveUrl());
      } catch (err) {
        // Rare: bad URL or WebSocket unavailable. Do not retry.
        this.state = 'closed';
        this._emit('socket-error', err);
        this._emit('closed', { code: 0, reason: err.message, gaveUp: true });
        return;
      }

      this.ws = ws;

      ws.onopen = () => this._onOpen();
      ws.onmessage = (evt) => this._onMessage(evt);
      ws.onclose = (evt) => this._onClose(evt);
      ws.onerror = (evt) => {
        // Browsers give us almost no info here. The follow-up 'close' event
        // is what matters — emit for observability and let _onClose decide.
        this._emit('socket-error', evt);
      };
    }

    _onOpen() {
      const wasReconnecting = this.state === 'reconnecting';
      this.state = 'open';
      this._reconnectAttempts = 0;
      this._emit('open', { wasReconnecting });
      this._flushQueue();
    }

    _onMessage(evt) {
      let msg;
      try {
        msg = JSON.parse(evt.data);
      } catch (err) {
        console.warn('[signaling] non-JSON message ignored');
        return;
      }
      if (!msg || typeof msg.type !== 'string') return;

      // HELLO is special: it binds userId and resolves `ready`.
      if (msg.type === T.HELLO) {
        const wasReady = this.userId !== null;
        this.userId = msg.userId;
        this._resolveReady(this.userId);
        if (!wasReady) {
          this._emit('ready', { userId: this.userId });
        } else {
          // A HELLO after reconnect — distinct event so meeting.js knows
          // to re-send JOIN_MEETING with the new userId.
          this._emit('reconnected', { userId: this.userId });
        }
        return;
      }

      // Route every other server message to its event type.
      this._emit(msg.type, msg);
    }

    _onClose(evt) {
      const ws = this.ws;
      this.ws = null;

      if (this._deliberateClose) {
        this.state = 'closed';
        this._emit('closed', { code: evt.code, reason: evt.reason });
        return;
      }

      // The socket dropped unexpectedly while we still had work to do.
      const exhausted = this._reconnectAttempts >= this.maxReconnectAttempts;
      if (exhausted) {
        this.state = 'closed';
        this._emit('closed', {
          code: evt.code,
          reason: evt.reason,
          gaveUp: true,
        });
        return;
      }

      this.state = 'reconnecting';
      this._sendQueue = []; // never replay stale client→server messages
      this._emit('reconnecting', { attempt: this._reconnectAttempts + 1 });
      this._scheduleReconnect();
    }

    _flushQueue() {
      while (this._sendQueue.length > 0) {
        const msg = this._sendQueue.shift();
        this.send(msg);
      }
    }

    /* ================================================================== */
    /* Internal: reconnect with exponential backoff + jitter              */
    /* ================================================================== */

    _scheduleReconnect() {
      const attempt = this._reconnectAttempts++;
      const exp = Math.min(
        this.reconnectMaxMs,
        this.reconnectBaseMs * Math.pow(2, attempt)
      );
      // 0–30% jitter to avoid thundering-herd retries after a server restart.
      const delay = exp + Math.floor(Math.random() * exp * 0.3);

      this._reconnectTimer = setTimeout(() => {
        this._reconnectTimer = null;
        this._openSocket();
      }, delay);
      if (typeof this._reconnectTimer.unref === 'function') {
        this._reconnectTimer.unref();
      }
    }

    /* ================================================================== */
    /* Internal: send-and-wait helper for request/response pairs          */
    /* ================================================================== */

    /**
     * Sends `payload` and waits for `expectedType` OR an ERROR from the server.
     * Rejects with a timeout after `this.requestTimeoutMs`.
     *
     * @param {object} payload
     * @param {string} expectedType
     * @returns {Promise<object>}
     */
    _sendAndWait(payload, expectedType) {
      return new Promise((resolve, reject) => {
        const unsubs = [];
        let settled = false;

        const done = (err, data) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          unsubs.forEach((u) => u());
          if (err) reject(err);
          else resolve(data);
        };

        const timer = setTimeout(
          () => done(new Error(`timeout waiting for ${expectedType}`)),
          this.requestTimeoutMs
        );

        unsubs.push(
          this.on(expectedType, (msg) => done(null, msg)),
          this.on(T.ERROR, (msg) =>
            done(new Error(msg.message || msg.code || 'server error'))
          )
        );

        const sent = this.send(payload);
        if (!sent) done(new Error('socket not connected'));
      });
    }

    /** Read-only snapshot for debugging from the console. */
    inspect() {
      return {
        state: this.state,
        userId: this.userId,
        readyState: this.ws ? this.ws.readyState : null,
        queued: this._sendQueue.length,
        reconnectAttempts: this._reconnectAttempts,
      };
    }
  }

  /* -------------------------------------------------------------------- */
  /* Static exports for callers that prefer to reference message names     */
  /* -------------------------------------------------------------------- */

  Signaling.TYPES = T;

  return Signaling;
});