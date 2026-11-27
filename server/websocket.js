'use strict';

/**
 * ============================================================================
 *  server/websocket.js — WebSocket signaling server
 * ============================================================================
 *
 *  WHAT THIS FILE DOES
 *  -------------------
 *  - Accepts WebSocket connections on /ws
 *  - Gives every connection a session { userId, meetingId, role }
 *  - Routes the eight spec §5 message types (plus a few acks)
 *  - Relays OFFER / ANSWER / ICE_CANDIDATE between the two peers
 *  - Bridges meetingManager events (expired/ended/participantJoined/...)
 *    to the correct sockets so clients always see lifecycle changes
 *  - Runs a heartbeat to evict dead sockets
 *
 *  WHAT THIS FILE DOES *NOT* DO
 *  ----------------------------
 *  - It never carries audio or video. WebRTC media is strictly P2P.
 *  - It never inspects SDP bodies. It is a dumb relay for OFFER/ANSWER/ICE.
 *  - It never manages the HTTP request/response cycle. That is server.js.
 *
 *  MESSAGE PROTOCOL  (JSON on the wire)
 *  ------------------------------------
 *  Client -> Server
 *    CREATE_MEETING   { durationMinutes }                       (host)
 *    JOIN_MEETING     { meetingId, role: 'host'|'guest',
 *                       hostId? }                              (host via REST flow needs hostId)
 *    OFFER            { sdp: { type:'offer', sdp:'…' } }
 *    ANSWER           { sdp: { type:'answer', sdp:'…' } }
 *    ICE_CANDIDATE    { candidate: RTCIceCandidateInit | null }
 *    LEAVE_MEETING    {}              (guest leaves; host leaving = ending)
 *    END_MEETING      {}              (host only)
 *
 *  Server -> Client
 *    MEETING_CREATED  { …publicInfo }                          ack for CREATE_MEETING
 *    MEETING_JOINED   { …publicInfo, role }                    ack for JOIN_MEETING
 *    USER_JOINED      { meetingId, userId, role }              the peer arrived
 *    USER_LEFT        { meetingId, userId, role }              the peer left
 *    MEETING_ENDED    { meetingId, reason, …publicInfo }        host ended / host left
 *    MEETING_EXPIRED  { meetingId, …publicInfo }                time ran out
 *    LEFT_MEETING     { meetingId }                            ack for LEAVE_MEETING
 *    ERROR            { code, message }                        structured error
 *
 *  WHO INITIATES THE OFFER  (client-side rule, documented here so both
 *  sides agree)
 *  -----------------------------------------------------------------
 *  The peer that is ALREADY in the meeting when the other arrives receives
 *  USER_JOINED and is responsible for calling pc.createOffer().
 *
 *    Case A: guest joins second   -> host receives USER_JOINED -> host offers
 *    Case B: host joins second    -> guest receives USER_JOINED -> guest offers
 *                                (REST create flow; host connects later)
 *
 *  ============================================================================
 */

const { WebSocketServer, WebSocket } = require('ws');
const crypto = require('crypto');
const config = require('./config');
const meetingManager = require('./meetingManager');
const { STATUS } = meetingManager;

/* -------------------------------------------------------------------------- */
/* Message & error constants                                                   */
/* -------------------------------------------------------------------------- */

const MSG = Object.freeze({
  // Client -> Server
  CREATE_MEETING: 'CREATE_MEETING',
  JOIN_MEETING: 'JOIN_MEETING',
  OFFER: 'OFFER',
  ANSWER: 'ANSWER',
  ICE_CANDIDATE: 'ICE_CANDIDATE',
  LEAVE_MEETING: 'LEAVE_MEETING',
  END_MEETING: 'END_MEETING',

  // Server -> Client
  MEETING_CREATED: 'MEETING_CREATED',
  MEETING_JOINED: 'MEETING_JOINED',
  USER_JOINED: 'USER_JOINED',
  USER_LEFT: 'USER_LEFT',
  MEETING_ENDED: 'MEETING_ENDED',
  MEETING_EXPIRED: 'MEETING_EXPIRED',
  LEFT_MEETING: 'LEFT_MEETING',
  ERROR: 'ERROR',
});

const ERR = Object.freeze({
  INVALID_JSON: 'INVALID_JSON',
  INVALID_PAYLOAD: 'INVALID_PAYLOAD',
  UNKNOWN_TYPE: 'UNKNOWN_TYPE',
  MESSAGE_TOO_LARGE: 'MESSAGE_TOO_LARGE',
  ALREADY_IN_MEETING: 'ALREADY_IN_MEETING',
  NOT_IN_MEETING: 'NOT_IN_MEETING',
  NOT_FOUND: 'NOT_FOUND',
  EXPIRED: 'EXPIRED',
  ENDED: 'ENDED',
  FULL: 'FULL',
  FORBIDDEN: 'FORBIDDEN',
  PEER_NOT_CONNECTED: 'PEER_NOT_CONNECTED',
  INVALID_DURATION: 'INVALID_DURATION',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
});

/**
 * Reject any single WS message above this size. Real SDP bodies are a few KB;
 * 64 KB gives plenty of headroom while stopping memory-exhaustion attempts.
 */
const MAX_MESSAGE_BYTES = 64 * 1024;

/* -------------------------------------------------------------------------- */
/* SignalingServer                                                             */
/* -------------------------------------------------------------------------- */

class SignalingServer {
  /**
   * @param {object}              opts
   * @param {import('http').Server} opts.server        HTTP server to attach to.
   * @param {object}              [opts.manager]       MeetingManager instance (defaults to singleton).
   * @param {string}              [opts.path]          WebSocket route path. Default '/ws'.
   * @param {object}              [opts.wssOptions]    Extra options for WebSocketServer.
   */
  constructor({ server, manager = meetingManager, path = '/ws', wssOptions = {} } = {}) {
    if (!server) throw new Error('SignalingServer requires an http server instance');

    this.manager = manager;
    /** @type {Map<WebSocket, Session>} */
    this.sessions = new Map();
    /** @type {Map<string, { hostWs: WebSocket|null, guestWs: WebSocket|null }>} */
    this.meetings = new Map();
    this._heartbeatTimer = null;

    const finalPath = wssOptions.path || path;
    this.wss = new WebSocketServer({ ...wssOptions, path: finalPath, server });

    this._wireManager();
    this._wireServer();
    this._startHeartbeat();
  }

  /* ====================================================================== */
  /* Wiring                                                                  */
  /* ====================================================================== */

  /** Bridge manager lifecycle events to socket notifications. */
  _wireManager() {
    this._onParticipantJoined = (info, userId) => this._notifyUserJoined(info, userId);
    this._onParticipantLeft = (info, userId) => this._notifyUserLeft(info, userId);
    this._onEnded = (info, reason) => this._notifyMeetingEnded(info, reason);
    this._onExpired = (info) => this._notifyMeetingExpired(info);

    this.manager.on('participantJoined', this._onParticipantJoined);
    this.manager.on('participantLeft', this._onParticipantLeft);
    this.manager.on('ended', this._onEnded);
    this.manager.on('expired', this._onExpired);
  }

  _wireServer() {
    this.wss.on('connection', (ws, req) => this._onConnection(ws, req));
    this.wss.on('error', (err) => console.error('[ws] server error:', err.message));
  }

  _startHeartbeat() {
    const interval = config.signaling.heartbeatIntervalMs;
    this._heartbeatTimer = setInterval(() => {
      for (const [ws, session] of this.sessions) {
        if (session.isAlive === false) {
          try { ws.terminate(); } catch (_) { /* ignore */ }
          continue;
        }
        session.isAlive = false;
        try { ws.ping(); } catch (_) { /* socket may be closing */ }
      }
    }, interval);
    if (typeof this._heartbeatTimer.unref === 'function') this._heartbeatTimer.unref();
  }

  /* ====================================================================== */
  /* Connection lifecycle                                                    */
  /* ====================================================================== */

  _onConnection(ws, req) {
    const session = {
      ws,
      userId: `user_${crypto.randomBytes(8).toString('hex')}`,
      meetingId: null,
      role: null, // 'host' | 'guest'
      isAlive: true,
      remoteAddress: req.socket.remoteAddress,
    };
    this.sessions.set(ws, session);

    ws.on('message', (raw) => this._onRawMessage(session, raw));
    ws.on('pong', () => { session.isAlive = true; });
    ws.on('close', () => this._onDisconnect(session));
    ws.on('error', (err) => {
      // Do not close here: 'close' will follow and perform cleanup.
      console.warn('[ws] socket error:', err.message);
    });

    // Let the client immediately know its assigned userId. Clients store this
    // and use it to tag outgoing OFFER/ANSWER/ICE (server also adds 'from').
    this._send(session, { type: 'HELLO', userId: session.userId });
  }

  _onRawMessage(session, raw) {
    const byteLength = Buffer.isBuffer(raw) ? raw.length : Buffer.byteLength(raw);
    if (byteLength > MAX_MESSAGE_BYTES) {
      return this._sendError(session, ERR.MESSAGE_TOO_LARGE, 'Message too large.');
    }

    let msg;
    try {
      msg = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8'));
    } catch {
      return this._sendError(session, ERR.INVALID_JSON, 'Message must be valid JSON.');
    }
    if (!msg || typeof msg.type !== 'string') {
      return this._sendError(session, ERR.INVALID_PAYLOAD, 'Message must include a "type" field.');
    }

    switch (msg.type) {
      case MSG.CREATE_MEETING: return this._handleCreateMeeting(session, msg);
      case MSG.JOIN_MEETING:   return this._handleJoinMeeting(session, msg);
      case MSG.OFFER:
      case MSG.ANSWER:
      case MSG.ICE_CANDIDATE:  return this._handleRelay(session, msg);
      case MSG.LEAVE_MEETING:  return this._handleLeaveMeeting(session);
      case MSG.END_MEETING:    return this._handleEndMeeting(session);
      default:
        return this._sendError(session, ERR.UNKNOWN_TYPE, `Unknown message type: ${msg.type}`);
    }
  }

  _onDisconnect(session) {
    this.sessions.delete(session.ws);
    const { meetingId, role, userId } = session;
    if (!meetingId) return;

    const meeting = this.manager.getMeeting(meetingId);
    if (!meeting || meeting.status === STATUS.ENDED || meeting.status === STATUS.EXPIRED) {
      this._detachSocketFromPair(meetingId, role);
      return;
    }

    // Trigger the manager so the remaining participant gets notified. The
    // manager event handlers do the rest (broadcast + cleanup).
    try {
      if (role === 'host') {
        this.manager.endMeeting(meetingId, 'host-left');
      } else {
        this.manager.leaveMeeting(meetingId, userId);
      }
    } catch (err) {
      console.warn('[ws] disconnect cleanup error:', err.message);
    }
  }

  /* ====================================================================== */
  /* Handlers                                                                */
  /* ====================================================================== */

  _handleCreateMeeting(session, msg) {
    if (session.meetingId) {
      return this._sendError(session, ERR.ALREADY_IN_MEETING, 'You are already in a meeting.');
    }

    let meeting;
    try {
      meeting = this.manager.createMeeting({
        hostId: session.userId,
        durationMinutes: Number(msg.durationMinutes),
      });
    } catch (err) {
      return this._sendError(session, err.code || ERR.INTERNAL_ERROR, err.message);
    }

    this._bind(session, meeting.meetingId, 'host');
    this._send(session, {
      type: MSG.MEETING_CREATED,
      ...this.manager.publicInfo(meeting),
    });
  }

  _handleJoinMeeting(session, msg) {
    if (session.meetingId) {
      return this._sendError(session, ERR.ALREADY_IN_MEETING, 'You are already in a meeting.');
    }

    const { meetingId, role = 'guest', hostId } = msg;
    if (typeof meetingId !== 'string' || !meetingId) {
      return this._sendError(session, ERR.INVALID_PAYLOAD, 'meetingId is required.');
    }
    if (role !== 'host' && role !== 'guest') {
      return this._sendError(session, ERR.INVALID_PAYLOAD, 'role must be "host" or "guest".');
    }

    const meeting = this.manager.getMeeting(meetingId);
    if (!meeting) {
      return this._sendError(session, ERR.NOT_FOUND, 'Meeting not found.');
    }
    if (meeting.status === STATUS.EXPIRED) {
      return this._sendError(session, ERR.EXPIRED, 'This meeting has expired.');
    }
    if (meeting.status === STATUS.ENDED) {
      return this._sendError(session, ERR.ENDED, 'This meeting has ended.');
    }

    /* ----- Host path (REST create flow) ----------------------------------
     * The host created the meeting via POST /api/meetings, received a
     * hostId (== meeting.hostId), and now attaches their socket. Hosts do
     * NOT call joinMeeting() — the manager reserves that method for guests,
     * so a host's userId never becomes participantId.
     */
    if (role === 'host') {
      if (hostId !== meeting.hostId) {
        return this._sendError(session, ERR.FORBIDDEN, 'Invalid host credentials.');
      }

      this._bind(session, meetingId, 'host');
      this._send(session, {
        type: MSG.MEETING_JOINED,
        role: 'host',
        ...this.manager.publicInfo(meeting),
      });

      // If a guest is already waiting, tell them the host has arrived.
      // (The manager event only fires when a guest joins, not when a host does.)
      const pair = this.meetings.get(meetingId);
      if (pair && pair.guestWs && pair.guestWs.readyState === WebSocket.OPEN) {
        this._sendRaw(pair.guestWs, {
          type: MSG.USER_JOINED,
          meetingId,
          userId: session.userId,
          role: 'host',
        });
      }
      return;
    }

    /* ----- Guest path ---------------------------------------------------- */
    const check = this.manager.validateJoin(meetingId);
    if (!check.ok) {
      return this._sendError(session, check.code, check.message);
    }

    this._bind(session, meetingId, 'guest');
    try {
      this.manager.joinMeeting(meetingId, session.userId);
    } catch (err) {
      this._detachSession(session);
      return this._sendError(session, err.code || ERR.INTERNAL_ERROR, err.message);
    }

    this._send(session, {
      type: MSG.MEETING_JOINED,
      role: 'guest',
      ...this.manager.publicInfo(this.manager.getMeeting(meetingId)),
    });
    // Host is notified via the manager 'participantJoined' event.
  }

  _handleRelay(session, msg) {
    if (!session.meetingId) {
      return this._sendError(session, ERR.NOT_IN_MEETING, 'You are not in a meeting.');
    }
    const pair = this.meetings.get(session.meetingId);
    if (!pair) {
      return this._sendError(session, ERR.NOT_FOUND, 'Meeting no longer exists.');
    }
    const peerWs = session.role === 'host' ? pair.guestWs : pair.hostWs;
    if (!peerWs || peerWs.readyState !== WebSocket.OPEN) {
      return this._sendError(session, ERR.PEER_NOT_CONNECTED, 'The other participant is not connected.');
    }

    // Relay-only. We forward the payload verbatim under 'sdp' or 'candidate'
    // and add 'from' so the receiver knows who sent it.
    const forwarded = {
      type: msg.type,
      meetingId: session.meetingId,
      from: session.userId,
    };

    if (msg.type === MSG.ICE_CANDIDATE) {
      if (msg.candidate === undefined) {
        return this._sendError(session, ERR.INVALID_PAYLOAD, 'candidate is required (may be null).');
      }
      forwarded.candidate = msg.candidate;
    } else {
      if (!msg.sdp || typeof msg.sdp !== 'object') {
        return this._sendError(session, ERR.INVALID_PAYLOAD, 'sdp is required.');
      }
      forwarded.sdp = msg.sdp;
    }

    this._sendRaw(peerWs, forwarded);
  }

  _handleLeaveMeeting(session) {
    if (!session.meetingId) {
      return this._sendError(session, ERR.NOT_IN_MEETING, 'You are not in a meeting.');
    }

    const { meetingId, role, userId } = session;

    if (role === 'host') {
      // Host leaving == meeting ending. Do not detach first: we want the
      // manager's 'ended' event to reach both sockets (host gets a
      // MEETING_ENDED ack, guest gets the notification).
      try {
        this.manager.endMeeting(meetingId, 'host-left');
      } catch (err) {
        console.warn('[ws] host leave error:', err.message);
      }
      return;
    }

    // Guest leaving: detach the guest socket first so 'participantLeft'
    // broadcasts only to the host, then ack the leaving guest.
    this._detachSocketFromPair(meetingId, 'guest');
    session.meetingId = null;
    session.role = null;

    try {
      this.manager.leaveMeeting(meetingId, userId);
    } catch (err) {
      console.warn('[ws] guest leave error:', err.message);
    }

    this._send(session, { type: MSG.LEFT_MEETING, meetingId });
  }

  _handleEndMeeting(session) {
    if (!session.meetingId) {
      return this._sendError(session, ERR.NOT_IN_MEETING, 'You are not in a meeting.');
    }
    if (session.role !== 'host') {
      return this._sendError(session, ERR.FORBIDDEN, 'Only the host can end the meeting.');
    }

    try {
      // Notify both participants via the manager event.
      this.manager.endMeeting(session.meetingId, 'host-ended');
    } catch (err) {
      console.warn('[ws] end error:', err.message);
      return this._sendError(session, ERR.INTERNAL_ERROR, 'Failed to end meeting.');
    }
  }

  /* ====================================================================== */
  /* Manager -> socket notifications                                         */
  /* ====================================================================== */

  _notifyUserJoined(info, userId) {
    const pair = this.meetings.get(info.meetingId);
    if (!pair || !pair.hostWs || pair.hostWs.readyState !== WebSocket.OPEN) return;
    this._sendRaw(pair.hostWs, {
      type: MSG.USER_JOINED,
      meetingId: info.meetingId,
      userId,
      role: 'guest',
    });
  }

  _notifyUserLeft(info, userId) {
    const pair = this.meetings.get(info.meetingId);
    if (!pair || !pair.hostWs || pair.hostWs.readyState !== WebSocket.OPEN) return;
    this._sendRaw(pair.hostWs, {
      type: MSG.USER_LEFT,
      meetingId: info.meetingId,
      userId,
      role: 'guest',
    });
  }

  _notifyMeetingEnded(info, reason) {
    this._broadcastToPair(info.meetingId, {
      type: MSG.MEETING_ENDED,
      reason,
      ...info,
    });
    this._cleanupMeeting(info.meetingId);
  }

  _notifyMeetingExpired(info) {
    this._broadcastToPair(info.meetingId, {
      type: MSG.MEETING_EXPIRED,
      ...info,
    });
    this._cleanupMeeting(info.meetingId);
  }

  /* ====================================================================== */
  /* Pair bookkeeping                                                        */
  /* ====================================================================== */

  _bind(session, meetingId, role) {
    let pair = this.meetings.get(meetingId);
    if (!pair) {
      pair = { hostWs: null, guestWs: null };
      this.meetings.set(meetingId, pair);
    }
    if (role === 'host') pair.hostWs = session.ws;
    else if (role === 'guest') pair.guestWs = session.ws;

    session.meetingId = meetingId;
    session.role = role;
  }

  _detachSocketFromPair(meetingId, role) {
    const pair = this.meetings.get(meetingId);
    if (!pair) return;
    if (role === 'host') pair.hostWs = null;
    else if (role === 'guest') pair.guestWs = null;
    if (!pair.hostWs && !pair.guestWs) this.meetings.delete(meetingId);
  }

  _detachSession(session) {
    if (!session.meetingId || !session.role) return;
    this._detachSocketFromPair(session.meetingId, session.role);
    session.meetingId = null;
    session.role = null;
  }

  _broadcastToPair(meetingId, payload) {
    const pair = this.meetings.get(meetingId);
    if (!pair) return;
    if (pair.hostWs && pair.hostWs.readyState === WebSocket.OPEN) {
      this._sendRaw(pair.hostWs, payload);
    }
    if (pair.guestWs && pair.guestWs.readyState === WebSocket.OPEN) {
      this._sendRaw(pair.guestWs, payload);
    }
  }

  _cleanupMeeting(meetingId) {
    this.meetings.delete(meetingId);
    for (const session of this.sessions.values()) {
      if (session.meetingId === meetingId) {
        session.meetingId = null;
        session.role = null;
      }
    }
    this.manager.remove(meetingId);
  }

  /* ====================================================================== */
  /* Outbound helpers                                                        */
  /* ====================================================================== */

  _send(session, payload) {
    return this._sendRaw(session.ws, payload);
  }

  _sendRaw(ws, payload) {
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    try {
      ws.send(JSON.stringify(payload));
      return true;
    } catch (err) {
      console.warn('[ws] send error:', err.message);
      return false;
    }
  }

  _sendError(session, code, message) {
    return this._send(session, { type: MSG.ERROR, code, message });
  }

  /* ====================================================================== */
  /* Shutdown                                                                */
  /* ====================================================================== */

  close() {
    return new Promise((resolve) => {
      if (this._heartbeatTimer) {
        clearInterval(this._heartbeatTimer);
        this._heartbeatTimer = null;
      }

      this.manager.off('participantJoined', this._onParticipantJoined);
      this.manager.off('participantLeft', this._onParticipantLeft);
      this.manager.off('ended', this._onEnded);
      this.manager.off('expired', this._onExpired);

      for (const ws of this.sessions.keys()) {
        try { ws.close(1001, 'Server shutting down'); } catch (_) { /* ignore */ }
      }
      this.sessions.clear();
      this.meetings.clear();

      this.wss.close(() => resolve());
    });
  }
}

/* -------------------------------------------------------------------------- */
/* Exports                                                                     */
/* -------------------------------------------------------------------------- */

module.exports = SignalingServer;
module.exports.MSG = MSG;
module.exports.ERR = ERR;
module.exports.MAX_MESSAGE_BYTES = MAX_MESSAGE_BYTES;