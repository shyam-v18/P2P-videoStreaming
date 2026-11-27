'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');

const pub = path.resolve(__dirname, 'public');

async function main() {
  const htmlPath = path.join(pub, 'meeting.html');
  const cssPath  = path.join(pub, 'css/meeting.css');

  /* ---- 1. Files exist ---- */
  for (const [label, p] of [['meeting.html', htmlPath], ['meeting.css', cssPath]]) {
    if (!fs.existsSync(p)) throw new Error(`missing public/${label}`);
    console.log(`✔ public/${label.padEnd(12)} ${fs.statSync(p).size} bytes`);
  }

  /* ---- 2. All structural IDs exist (the contract Part 9 depends on) ---- */
  const html = fs.readFileSync(htmlPath, 'utf8');
  const requiredIds = [
    // room shell
    'room', 'meeting-id', 'timer', 'timer-value', 'stage',
    // remote
    'remote-video', 'remote-placeholder', 'remote-placeholder-text', 'remote-avatar',
    // status
    'status-pill', 'status-text',
    // local
    'local-wrap', 'local-video', 'local-avatar',
    // controls
    'btn-mic', 'btn-camera', 'btn-leave', 'btn-leave-label',
    // overlay
    'overlay', 'overlay-icon', 'overlay-title', 'overlay-message', 'overlay-actions',
  ];
  console.log('');
  for (const id of requiredIds) {
    const ok = html.includes(`id="${id}"`);
    console.log(`${ok ? '✔' : '✘'} #${id}`);
    if (!ok) throw new Error(`missing id="${id}"`);
  }

  /* ---- 3. Critical attributes for accessibility and Part 9 hooks ---- */
  const requiredAttrs = [
    'aria-pressed="true"',          // mic + camera initial state
    'aria-modal="true"',            // overlay dialog
    'aria-live="polite"',           // status + timer
    'data-label-on=',               // label swap hooks for mic/cam
    'data-label-off=',
    'data-aria-on=',
    'data-aria-off=',
    'autoplay playsinline',         // needs to be on local; check partial
    'muted',                        // local video
  ];
  console.log('');
  for (const attr of requiredAttrs) {
    const ok = html.includes(attr);
    console.log(`${ok ? '✔' : '✘'} ${attr}`);
    if (!ok) throw new Error(`missing attribute ${attr}`);
  }

  /* ---- 4. CSS structure ---- */
  const css = fs.readFileSync(cssPath, 'utf8');
  const requiredSelectors = [
    '.room', '.room-header', '.meeting-id', '.timer', '.timer-value',
    '.timer.timer-urgent', '.timer.timer-critical',
    '.stage', '.remote-video', '.remote-placeholder', '.remote-avatar',
    '.status-pill', '.status-dot', '.local-wrap', '.local-video', '.local-avatar',
    '.local-wrap.is-camera-off',
    '.controls-bar', '.ctrl', '.ctrl[aria-pressed="false"]', '.ctrl-danger',
    '.overlay', '.overlay-card', '.overlay-title', '.overlay-message',
    '.overlay[data-tone="error"]', '.overlay[data-tone="warning"]', '.overlay[data-tone="success"]',
    '.spinner',
  ];
  console.log('');
  for (const sel of requiredSelectors) {
    const ok = css.includes(sel);
    console.log(`${ok ? '✔' : '✘'} ${sel}`);
    if (!ok) throw new Error(`missing CSS selector ${sel}`);
  }

  /* ---- 5. Status pill has all 5 spec states styled ---- */
  const pillStates = ['connecting', 'waiting', 'connected', 'reconnecting', 'disconnected'];
  console.log('');
  for (const state of pillStates) {
    const ok = css.includes(`data-state="${state}"`);
    console.log(`${ok ? '✔' : '✘'} [data-state="${state}"]`);
    if (!ok) throw new Error(`missing pill state ${state}`);
  }

  /* ---- 6. Serve it and confirm HTML + CSS are delivered ---- */
  const { httpServer, signaling } = require('./server/server');
  await new Promise((r) => httpServer.listen(0, r));
  const port = httpServer.address().port;
  const base = `http://localhost:${port}`;

  console.log('');
  const htmlRes = await fetch(`${base}/meeting/ABCDEFGHIJ`);
  const htmlBody = await htmlRes.text();
  console.log(`${htmlRes.ok ? '✔' : '✘'} GET /meeting/ABCDEFGHIJ      ${htmlRes.status}`);
  console.log(`  contains .room      : ${htmlBody.includes('class="room"')}`);
  console.log(`  contains #overlay   : ${htmlBody.includes('id="overlay"')}`);
  console.log(`  contains #btn-mic   : ${htmlBody.includes('id="btn-mic"')}`);

  const cssRes = await fetch(`${base}/css/meeting.css`);
  console.log(`${cssRes.ok ? '✔' : '✘'} GET /css/meeting.css          ${cssRes.status} ${cssRes.headers.get('content-type')}`);

  /* ---- Teardown ---- */
  await signaling.close();
  await new Promise((r) => httpServer.close(r));
  require('./server/meetingManager').shutdown();

  console.log('\nPASS — meeting room markup & styles verified.');
}

main().catch((err) => {
  console.error('\nFAIL:', err);
  process.exit(1);
});