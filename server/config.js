'use strict';

/**
 * ============================================================================
 *  server/config.js — single source of truth for all runtime configuration
 * ============================================================================
 *
 *  WHY THIS FILE EXISTS
 *  --------------------
 *  The same values are needed in three different places:
 *
 *    1. The HTTP server      -> port, public base URL, static dir
 *    2. The WebSocket layer  -> heartbeat interval, allowed meeting durations
 *    3. The BROWSER client   -> iceServers (STUN/TURN), allowed durations
 *
 *  The browser cannot read .env, and per the spec we must not scatter
 *  architecture-specific values (STUN URLs, durations, limits) through the
 *  codebase. So every value is parsed and validated exactly once here, and
 *  the frontend receives a safe subset via `config.clientConfig()`
 *  (exposed later as GET /api/config).
 *
 *  Nothing in this file touches the network or the filesystem beyond loading
 *  .env, so it is safe to require from any module.
 * ============================================================================
 */

const path = require('path');
const dotenv = require('dotenv');

// Load .env from the project root, independent of the cwd the process was
// started from (e.g. `node server/server.js` vs `cd server && node server.js`).
dotenv.config({ path: path.resolve(__dirname, '..', '.env') });

/* -------------------------------------------------------------------------- */
/* Small typed readers — fail fast on bad config instead of silently defaulting */
/* -------------------------------------------------------------------------- */

function readInt(name, fallback, { min = -Infinity, max = Infinity } = {}) {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;

  const value = Number.parseInt(raw, 10);
  if (!Number.isFinite(value)) {
    throw new Error(`[config] ${name} must be an integer, received "${raw}"`);
  }
  if (value < min || value > max) {
    throw new Error(`[config] ${name} must be between ${min} and ${max}, received ${value}`);
  }
  return value;
}

function readList(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback.slice();
  return raw
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function readString(name, fallback) {
  const raw = process.env[name];
  return raw === undefined || raw.trim() === '' ? fallback : raw.trim();
}

/** Recursively freeze an object so downstream modules cannot mutate config. */
function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return value;
}

/* -------------------------------------------------------------------------- */
/* Runtime                                                                     */
/* -------------------------------------------------------------------------- */

const NODE_ENV = readString('NODE_ENV', 'development');
const isProduction = NODE_ENV === 'production';

const port = readInt('PORT', 3000, { min: 1, max: 65535 });

// Trailing slashes removed so `${publicBaseUrl}/meeting/ID` never double-slashes.
const publicBaseUrl = readString('PUBLIC_BASE_URL', `http://localhost:${port}`).replace(/\/+$/, '');

/* -------------------------------------------------------------------------- */
/* WebRTC ICE servers                                                          */
/* -------------------------------------------------------------------------- */

/**
 * Build the `iceServers` array handed to `new RTCPeerConnection(...)`.
 *
 * - STUN lets each browser discover its own public IP/port so the two peers
 *   can attempt a direct (P2P) connection.
 * - TURN is only needed as a relay fallback when a direct path is blocked
 *   (symmetric NAT / strict firewall). Version 1 leaves it empty: media must
 *   stay peer-to-peer.
 *
 * Note: STUN/TURN URLs and credentials are, by design, visible to the browser.
 * For production TURN, issue short-lived credentials server-side later.
 */
function buildIceServers() {
  const servers = [];

  const stunUrls = readList('STUN_URLS', ['stun:stun.l.google.com:19302']);
  if (stunUrls.length > 0) {
    servers.push({ urls: stunUrls.length === 1 ? stunUrls[0] : stunUrls });
  }

  const turnUrl = readString('TURN_URL', '');
  if (turnUrl) {
    const turnUrls = turnUrl.split(',').map((u) => u.trim()).filter(Boolean);
    const turn = { urls: turnUrls.length === 1 ? turnUrls[0] : turnUrls };

    const username = readString('TURN_USERNAME', '');
    const credential = readString('TURN_CREDENTIAL', '');
    if (username) turn.username = username;
    if (credential) turn.credential = credential;

    servers.push(turn);
  }

  return servers;
}

const iceServers = buildIceServers();

if (isProduction && !readString('TURN_URL', '')) {
  console.warn(
    '[config] WARNING: no TURN_URL configured. Peers behind symmetric NAT will ' +
      'not be able to connect. STUN-only is acceptable for development.'
  );
}

/* -------------------------------------------------------------------------- */
/* Meeting rules                                                               */
/* -------------------------------------------------------------------------- */

const minDurationMinutes = readInt('MEETING_MIN_DURATION', 1, { min: 1 });
const maxDurationMinutes = readInt('MEETING_MAX_DURATION', 240, { min: minDurationMinutes });

// Parse, validate, de-duplicate and sort the duration presets shown in the UI.
const allowedDurations = [
  ...new Set(
    readList('MEETING_ALLOWED_DURATIONS', ['5', '10', '30', '60']).map((item) => {
      const minutes = Number.parseInt(item, 10);
      if (!Number.isFinite(minutes)) {
        throw new Error(`[config] MEETING_ALLOWED_DURATIONS contains a non-integer: "${item}"`);
      }
      if (minutes < minDurationMinutes || minutes > maxDurationMinutes) {
        throw new Error(
          `[config] allowed duration ${minutes}min is outside the ` +
            `${minDurationMinutes}-${maxDurationMinutes}min range`
        );
      }
      return minutes;
    })
  ),
].sort((a, b) => a - b);

if (allowedDurations.length === 0) {
  throw new Error('[config] MEETING_ALLOWED_DURATIONS must contain at least one value');
}

let defaultDurationMinutes = readInt('MEETING_DEFAULT_DURATION', 30, {
  min: minDurationMinutes,
  max: maxDurationMinutes,
});

if (!allowedDurations.includes(defaultDurationMinutes)) {
  // Forgiving behaviour: keep the value usable instead of crashing a dev server.
  console.warn(
    `[config] MEETING_DEFAULT_DURATION=${defaultDurationMinutes} is not in the ` +
      `allowed list; adding it automatically.`
  );
  allowedDurations.push(defaultDurationMinutes);
  allowedDurations.sort((a, b) => a - b);
}

const meeting = {
  /** Duration presets offered in the create-meeting UI (minutes). */
  allowedDurations,
  defaultDurationMinutes,
  minDurationMinutes,
  maxDurationMinutes,

  /** Hard product rule for v1: exactly two participants (host + guest). */
  maxParticipants: 2,

  /**
   * Secure random meeting ID settings.
   * Alphabet excludes 0/O/1/I so IDs survive being read aloud or typed by hand.
   * 10 chars from a 32-symbol alphabet ≈ 2^50 combinations — not sequential,
   * not guessable.
   */
  idLength: 10,
  idAlphabet: 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789',

  /** How often the backend sweeps for expired meetings (ms). */
  expirySweepIntervalMs: readInt('MEETING_EXPIRY_SWEEP_MS', 15000, { min: 1000 }),
};

/* -------------------------------------------------------------------------- */
/* WebSocket signaling                                                         */
/* -------------------------------------------------------------------------- */

const signaling = {
  /** Ping interval for dead-socket detection (ms). */
  heartbeatIntervalMs: readInt('WS_HEARTBEAT_MS', 30000, { min: 1000 }),
};

/* -------------------------------------------------------------------------- */
/* Filesystem paths & route prefixes                                           */
/* -------------------------------------------------------------------------- */

const paths = {
  root: path.resolve(__dirname, '..'),
  publicDir: path.resolve(__dirname, '..', 'public'),
  /** Shareable room URL prefix, e.g. /meeting/ABC123DEF4 */
  meetingUrlPrefix: '/meeting',
};

/* -------------------------------------------------------------------------- */
/* Public (browser-safe) config                                                */
/* -------------------------------------------------------------------------- */

/**
 * Everything returned here is intentionally visible to the browser.
 * Server-only values (paths, sweep intervals, heartbeat) are NOT included.
 */
function clientConfig() {
  return {
    iceServers,
    meeting: {
      allowedDurations: meeting.allowedDurations,
      defaultDurationMinutes: meeting.defaultDurationMinutes,
      minDurationMinutes: meeting.minDurationMinutes,
      maxDurationMinutes: meeting.maxDurationMinutes,
      maxParticipants: meeting.maxParticipants,
    },
  };
}

/* -------------------------------------------------------------------------- */
/* Export                                                                      */
/* -------------------------------------------------------------------------- */

const config = deepFreeze({
  env: NODE_ENV,
  isProduction,
  port,
  publicBaseUrl,
  paths,
  webrtc: { iceServers },
  meeting,
  signaling,
  clientConfig,
});

module.exports = config;