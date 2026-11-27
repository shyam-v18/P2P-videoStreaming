'use strict';

/**
 * ============================================================================
 *  server/server.js — Express + HTTP server entry point
 * ============================================================================
 *
 *  RESPONSIBILITIES
 *  ----------------
 *  - Serve the static frontend from /public
 *  - Expose the small REST surface (create/inspect meetings, config)
 *  - Attach the WebSocket signaling server (Part 3) to the same HTTP server
 *  - Run the meeting-expiry sweeper on a fixed interval
 *  - Handle graceful shutdown (SIGINT/SIGTERM) cleanly
 *
 *  NOT RESPONSIBILITIES
 *  --------------------
 *  - Signaling message handling           -> websocket.js
 *  - Meeting lifecycle / capacity rules   -> meetingManager.js
 *  - Any audio/video handling             -> browsers (WebRTC, strictly P2P)
 *
 *  This file ties three independent modules together. It contains no
 *  business logic of its own; every decision lives in meetingManager,
 *  websocket, or config.
 * ============================================================================
 */

const http = require('http');
const path = require('path');
const crypto = require('crypto');
const express = require('express');

const config = require('./config');
const meetingManager = require('./meetingManager');
const SignalingServer = require('./websocket');

/* -------------------------------------------------------------------------- */
/* App + HTTP server                                                           */
/* -------------------------------------------------------------------------- */

const app = express();
const httpServer = http.createServer(app);

/* -------------------------------------------------------------------------- */
/* Middleware                                                                  */
/* -------------------------------------------------------------------------- */

app.disable('x-powered-by');

// JSON body parsing with a hard size cap.
app.use(express.json({ limit: '16kb' }));

// Minimal, predictable security headers.
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'same-origin');
  next();
});

// Dev-only request logger.
if (!config.isProduction) {
  app.use((req, res, next) => {
    const start = Date.now();
    res.on('finish', () => {
      console.log(
        `[http] ${req.method} ${req.originalUrl} ${res.statusCode} ${Date.now() - start}ms`
      );
    });
    next();
  });
}

/* -------------------------------------------------------------------------- */
/* Static assets                                                               */
/* -------------------------------------------------------------------------- */
//
// Serve /public but don't auto-index directories — HTML pages are handled
// by explicit routes below so URLs stay clean (/create, not /create.html).
//
app.use(
  express.static(config.paths.publicDir, {
    index: false,
    setHeaders(res, filePath) {
      if (filePath.endsWith('.html')) {
        res.setHeader('Cache-Control', 'no-store');
      } else {
        res.setHeader('Cache-Control', 'public, max-age=300');
      }
    },
  })
);

/* -------------------------------------------------------------------------- */
/* Helpers                                                                     */
/* -------------------------------------------------------------------------- */

/** Match a meeting ID against the configured alphabet + length. */
function isValidMeetingIdFormat(id) {
  if (typeof id !== 'string' || id.length !== config.meeting.idLength) return false;
  const alphabet = config.meeting.idAlphabet;
  for (let i = 0; i < id.length; i++) {
    if (alphabet.indexOf(id[i]) === -1) return false;
  }
  return true;
}

/** Uniform JSON error shape used by every API endpoint. */
function apiError(res, status, code, message) {
  return res.status(status).json({ code, message });
}

/* -------------------------------------------------------------------------- */
/* HTML routes                                                                 */
/* -------------------------------------------------------------------------- */

const page = (name) => path.join(config.paths.publicDir, name);

app.get('/', (req, res) => res.sendFile(page('index.html')));
app.get('/create', (req, res) => res.sendFile(page('create.html')));
app.get('/join', (req, res) => res.sendFile(page('join.html')));

// /meeting/:id is served regardless of ID validity; the client verifies the
// meeting via GET /api/meetings/:id and renders the appropriate error state.
// This keeps the client as the single source of truth for meeting-existence UI.
app.get('/meeting/:meetingId', (req, res) => res.sendFile(page('meeting.html')));

/* -------------------------------------------------------------------------- */
/* API: config                                                                 */
/* -------------------------------------------------------------------------- */

app.get('/api/config', (req, res) => {
  res.json(config.clientConfig());
});

/* -------------------------------------------------------------------------- */
/* API: meetings                                                               */
/* -------------------------------------------------------------------------- */

/**
 * POST /api/meetings
 * Body: { durationMinutes: number }
 * Response 201:
 *   { meetingId, hostId, createdAt, expiresAt,
 *     durationMinutes, status, meetingUrl }
 *
 * `hostId` is a server-generated credential the host must retain to
 * authenticate their WebSocket join with role="host". It is returned here
 * exactly once and never exposed through publicSummary.
 */
app.post('/api/meetings', (req, res) => {
  const { durationMinutes } = req.body || {};

  if (durationMinutes === undefined || durationMinutes === null) {
    return apiError(res, 400, 'INVALID_PAYLOAD', 'durationMinutes is required.');
  }

  const hostId = `host_${crypto.randomBytes(16).toString('hex')}`;

  let meeting;
  try {
    meeting = meetingManager.createMeeting({ hostId, durationMinutes });
  } catch (err) {
    if (err.code === 'INVALID_DURATION') {
      return apiError(res, 400, 'INVALID_DURATION', err.message);
    }
    console.error('[api] createMeeting failed:', err);
    return apiError(res, 500, 'INTERNAL_ERROR', 'Failed to create meeting.');
  }

  const info = meetingManager.publicInfo(meeting);

  res.status(201).json({
    meetingId: meeting.meetingId,
    hostId,
    createdAt: meeting.createdAt,
    expiresAt: meeting.expiresAt,
    durationMinutes: meeting.durationMinutes,
    status: meeting.status,
    meetingUrl: info.meetingUrl,
  });
});

/**
 * GET /api/meetings/:meetingId
 * Returns the pre-join summary (no user IDs, safe to expose to anyone with
 * the link). 404 for unknown or malformed IDs.
 */
app.get('/api/meetings/:meetingId', (req, res) => {
  const { meetingId } = req.params;

  if (!isValidMeetingIdFormat(meetingId)) {
    return apiError(res, 404, 'NOT_FOUND', 'Meeting not found.');
  }

  const meeting = meetingManager.getMeeting(meetingId);
  if (!meeting) {
    return apiError(res, 404, 'NOT_FOUND', 'Meeting not found.');
  }

  res.json(meetingManager.publicSummary(meeting));
});

/* -------------------------------------------------------------------------- */
/* Health check                                                                */
/* -------------------------------------------------------------------------- */

app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    uptime: Math.floor(process.uptime()),
    meetings: meetingManager.size,
  });
});

/* -------------------------------------------------------------------------- */
/* API 404 (before the generic 404 and error handler)                          */
/* -------------------------------------------------------------------------- */

app.use('/api', (req, res) => {
  apiError(res, 404, 'NOT_FOUND', 'API endpoint not found.');
});

/* -------------------------------------------------------------------------- */
/* Generic 404                                                                 */
/* -------------------------------------------------------------------------- */

app.use((req, res) => {
  res.status(404).type('text/plain').send('Not found');
});

/* -------------------------------------------------------------------------- */
/* Error handler                                                               */
/* -------------------------------------------------------------------------- */

// Express error handlers must have 4 args to be recognized.
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
    return apiError(res, 400, 'INVALID_JSON', 'Request body must be valid JSON.');
  }
  if (err.type === 'entity.too.large') {
    return apiError(res, 413, 'PAYLOAD_TOO_LARGE', 'Request body too large.');
  }
  console.error('[http] unhandled error:', err);
  return apiError(res, 500, 'INTERNAL_ERROR', 'Internal server error.');
});

/* -------------------------------------------------------------------------- */
/* WebSocket signaling                                                         */
/* -------------------------------------------------------------------------- */
//
// The SignalingServer attaches itself to the HTTP server via the 'upgrade'
// event. It uses the same meetingManager singleton, so REST-created meetings
// are immediately visible to WebSocket joins.
//
const signaling = new SignalingServer({ server: httpServer });

/* -------------------------------------------------------------------------- */
/* Startup                                                                     */
/* -------------------------------------------------------------------------- */

let sweeperTimer = null;
let isShuttingDown = false;

function start() {
  // Expiry sweeper — a safety net for any per-meeting setTimeout tick that
  // was missed (e.g. system suspend) and deterministic expiry during tests.
  sweeperTimer = setInterval(() => {
    const expiredIds = meetingManager.sweepExpired();
    if (expiredIds.length > 0) {
      console.log(`[sweeper] expired ${expiredIds.length} meeting(s):`, expiredIds.join(', '));
    }
  }, config.meeting.expirySweepIntervalMs);
  if (typeof sweeperTimer.unref === 'function') sweeperTimer.unref();

  httpServer.on('error', (err) => {
    console.error('[server] HTTP server error:', err.message);
    process.exit(1);
  });

  httpServer.listen(config.port, "0.0.0.0", () => {
    const line = '─'.repeat(64);
    console.log(line);
    console.log('  P2P Video Meeting — signaling server');
    console.log(line);
    console.log(`  Env          : ${config.env}`);
    console.log(`  Listening    : ${config.publicBaseUrl}`);
    console.log(`  WebSocket    : ws://localhost:${config.port}/ws`);
    console.log(`  Durations    : ${config.meeting.allowedDurations.join(', ')} min`);
    console.log(
      `  ICE servers  : ${config.webrtc.iceServers.map((s) => s.urls).join(', ') || '(none)'}`
    );
    console.log(`  Sweep every  : ${config.meeting.expirySweepIntervalMs} ms`);
    console.log(line);
  });

  process.on('SIGINT', () => shutdown('SIGINT', 0));
  process.on('SIGTERM', () => shutdown('SIGTERM', 0));

  process.on('uncaughtException', (err) => {
    console.error('[server] uncaught exception:', err);
    shutdown('uncaughtException', 1);
  });
  process.on('unhandledRejection', (reason) => {
    console.error('[server] unhandled rejection:', reason);
  });
}

async function shutdown(signal, exitCode = 0) {
  if (isShuttingDown) return;
  isShuttingDown = true;

  console.log(`\n[server] ${signal} received — shutting down...`);

  if (sweeperTimer) {
    clearInterval(sweeperTimer);
    sweeperTimer = null;
  }

  // 1. Close signaling WebSockets (sends a proper close frame to peers).
  try {
    await signaling.close();
    console.log('[server] signaling closed');
  } catch (err) {
    console.error('[server] signaling close error:', err.message);
  }

  // 2. Close HTTP server. Allow keep-alive drains for a short grace window,
  //    then force-close anything still lingering.
  await new Promise((resolve) => {
    let forced = false;
    const forceTimer = setTimeout(() => {
      forced = true;
      if (typeof httpServer.closeAllConnections === 'function') {
        httpServer.closeAllConnections();
      }
    }, 2000);
    if (typeof forceTimer.unref === 'function') forceTimer.unref();

    httpServer.close(() => {
      clearTimeout(forceTimer);
      console.log(`[server] HTTP closed${forced ? ' (forced)' : ''}`);
      resolve();
    });
  });

  // 3. Cancel remaining meeting timers and drop the store.
  meetingManager.shutdown();

  console.log('[server] shutdown complete');
  process.exit(exitCode);
}

/* -------------------------------------------------------------------------- */
/* Auto-start when run directly; export when required by tests                 */
/* -------------------------------------------------------------------------- */

if (require.main === module) {
  start();
}

module.exports = { app, httpServer, signaling, start };