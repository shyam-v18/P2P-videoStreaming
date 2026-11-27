'use strict';

const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');

const publicDir = path.resolve(__dirname, 'public');
const stubFiles = ['index.html', 'create.html', 'join.html', 'meeting.html'];
const createdStubs = [];

fs.mkdirSync(publicDir, { recursive: true });
for (const f of stubFiles) {
  const p = path.join(publicDir, f);
  if (!fs.existsSync(p)) {
    fs.writeFileSync(p, '<!doctype html><title>stub</title>');
    createdStubs.push(p);
  }
}

/* --- Queue-based reader: attaches the listener IMMEDIATELY to avoid the race -- */
function makeReader(ws) {
  const queue = [];
  const waiters = [];
  ws.on('message', (data) => {
    const msg = JSON.parse(data.toString());
    if (waiters.length > 0) waiters.shift()(msg);
    else queue.push(msg);
  });
  return {
    next(timeoutMs = 3000) {
      if (queue.length > 0) return Promise.resolve(queue.shift());
      return new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('timeout waiting for message')), timeoutMs);
        waiters.push((m) => { clearTimeout(t); resolve(m); });
      });
    },
    async expect(type) {
      const m = await this.next();
      if (m.type !== type) throw new Error(`expected ${type}, got ${m.type}: ${JSON.stringify(m)}`);
      return m;
    },
  };
}

const waitOpen = (ws) =>
  new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); });
const send = (ws, msg) => ws.send(JSON.stringify(msg));

async function run() {
  const { httpServer, signaling } = require('./server/server');
  const meetingManager = require('./server/meetingManager');

  await new Promise((resolve) => httpServer.listen(0, resolve));
  const port = httpServer.address().port;
  const base = `http://localhost:${port}`;
  console.log('server on', base);

  /* ---- HTTP: config ---- */
  let r = await fetch(`${base}/api/config`);
  const cfg = await r.json();
  console.log('config status   :', r.status);
  console.log('config ice      :', JSON.stringify(cfg.iceServers));
  console.log('config durations:', cfg.meeting.allowedDurations.join(', '));

  /* ---- HTTP: create ---- */
  r = await fetch(`${base}/api/meetings`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ durationMinutes: 5 }),
  });
  const created = await r.json();
  console.log('create status   :', r.status);
  console.log('created id      :', created.meetingId);
  console.log('hostId prefix   :', created.hostId.slice(0, 12) + '…');
  console.log('meetingUrl      :', created.meetingUrl);

  /* ---- HTTP: error cases ---- */
  r = await fetch(`${base}/api/meetings`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ durationMinutes: 999 }),
  });
  console.log('bad duration    :', r.status, (await r.json()).code);

  r = await fetch(`${base}/api/meetings`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  console.log('missing duration:', r.status, (await r.json()).code);

  r = await fetch(`${base}/api/meetings`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: '{not json',
  });
  console.log('invalid json    :', r.status, (await r.json()).code);

  r = await fetch(`${base}/api/meetings/${created.meetingId}`);
  const summary = await r.json();
  console.log('get meeting     :', r.status);
  console.log('  status        :', summary.status);
  console.log('  reveals hostId:', 'hostId' in summary);

  r = await fetch(`${base}/api/meetings/!!!`);
  console.log('malformed id    :', r.status, (await r.json()).code);

  r = await fetch(`${base}/api/meetings/AAAAAAAAAA`);
  console.log('not found       :', r.status, (await r.json()).code);

  r = await fetch(`${base}/health`);
  const health = await r.json();
  console.log('health          :', r.status, '|', health.status, '| meetings:', health.meetings);

  r = await fetch(`${base}/`);
  console.log('GET /           :', r.status);
  r = await fetch(`${base}/create`);
  console.log('GET /create     :', r.status);
  r = await fetch(`${base}/join`);
  console.log('GET /join       :', r.status);
  r = await fetch(`${base}/meeting/${created.meetingId}`);
  console.log('GET /meeting/:id:', r.status);

  r = await fetch(`${base}/api/nope`);
  console.log('GET /api/nope   :', r.status, (await r.json()).code);

  /* ---- WS: host connects, HELLO delivered (queue reader → no race) ---- */
  const hostWs = new WebSocket(`ws://localhost:${port}/ws`);
  const host = makeReader(hostWs);   // listener attached BEFORE open resolves
  await waitOpen(hostWs);
  const hello = await host.expect('HELLO');
  console.log('ws hello        :', hello.type, '| userId prefix', hello.userId.slice(0, 10) + '…');

  /* ---- WS: host joins with REST-issued hostId ---- */
  send(hostWs, {
    type: 'JOIN_MEETING',
    meetingId: created.meetingId,
    role: 'host',
    hostId: created.hostId,
  });
  const joined = await host.expect('MEETING_JOINED');
  console.log('ws host join    :', joined.type, '| role', joined.role);

  /* ---- WS: wrong hostId rejected ---- */
  const badWs = new WebSocket(`ws://localhost:${port}/ws`);
  const bad = makeReader(badWs);
  await waitOpen(badWs);
  await bad.expect('HELLO');
  send(badWs, {
    type: 'JOIN_MEETING',
    meetingId: created.meetingId,
    role: 'host',
    hostId: 'host_wrong',
  });
  const wrong = await bad.expect('ERROR');
  console.log('ws bad hostId   :', wrong.code);
  badWs.close();

  /* ---- WS: guest connects and joins → host sees USER_JOINED ---- */
  const guestWs = new WebSocket(`ws://localhost:${port}/ws`);
  const guest = makeReader(guestWs);
  await waitOpen(guestWs);
  await guest.expect('HELLO');
  send(guestWs, { type: 'JOIN_MEETING', meetingId: created.meetingId, role: 'guest' });
  await Promise.all([guest.expect('MEETING_JOINED'), host.expect('USER_JOINED')]);
  console.log('ws guest join   : ok');

  /* ---- WS: host ends → both notified ---- */
  send(hostWs, { type: 'END_MEETING' });
  await Promise.all([host.expect('MEETING_ENDED'), guest.expect('MEETING_ENDED')]);
  console.log('ws host end     : both notified');

  /* ---- Teardown ---- */
  hostWs.close();
  guestWs.close();
  await signaling.close();
  await new Promise((res) => httpServer.close(res));
  meetingManager.shutdown();

  console.log('\nPASS — HTTP + WS wiring verified.');
}

async function cleanup() {
  for (const p of createdStubs) {
    try { fs.unlinkSync(p); } catch { /* ignore */ }
  }
}

run()
  .then(cleanup)
  .catch(async (err) => {
    console.error('\nFAIL:', err);
    await cleanup();
    process.exit(1);
  });