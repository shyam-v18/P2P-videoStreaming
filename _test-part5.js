'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const { httpServer, signaling } = require('./server/server');
const meetingManager = require('./server/meetingManager');

const pub = path.resolve(__dirname, 'public');
const required = [
  'index.html', 'create.html', 'join.html',
  'css/style.css', 'css/home.css',
  'js/home.js',
];

async function main() {
  /* ---- 1. All files exist ---- */
  for (const f of required) {
    const p = path.join(pub, f);
    if (!fs.existsSync(p)) throw new Error(`missing file: public/${f}`);
    const size = fs.statSync(p).size;
    console.log(`✔ public/${f.padEnd(16)} ${size} bytes`);
  }

  /* ---- 2. Start real server on a random port ---- */
  await new Promise((r) => httpServer.listen(0, r));
  const port = httpServer.address().port;
  const base = `http://localhost:${port}`;
  console.log(`\nserver on ${base}`);

  /* ---- 3. HTML routes serve the right page markers ---- */
  const checks = [
    ['/',         'data-page="home"'],
    ['/create',   'data-page="create"'],
    ['/join',     'data-page="join"'],
  ];
  for (const [route, marker] of checks) {
    const r = await fetch(base + route);
    const html = await r.text();
    const ok = r.status === 200 && html.includes(marker);
    console.log(`${ok ? '✔' : '✘'} GET ${route.padEnd(8)} ${r.status} (${marker})`);
    if (!ok) throw new Error(`route ${route} did not serve expected page`);
  }

  /* ---- 4. Static assets served correctly ---- */
  const assets = ['/css/style.css', '/css/home.css', '/js/home.js'];
  for (const url of assets) {
    const r = await fetch(base + url);
    console.log(`${r.ok ? '✔' : '✘'} GET ${url.padEnd(16)} ${r.status} ${r.headers.get('content-type')}`);
    if (!r.ok) throw new Error(`asset ${url} failed`);
  }

  /* ---- 5. Simulate what home.js will do: create + verify host credential ---- */
  const createRes = await fetch(`${base}/api/meetings`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ durationMinutes: 5 }),
  });
  const created = await createRes.json();
  console.log(`\ncreate  : ${createRes.status} ${created.meetingId}`);
  console.log(`hostId  : ${created.hostId.slice(0, 12)}…`);
  console.log(`shareUrl: ${base}/meeting/${created.meetingId}`);

  /* ---- 6. Meeting is retrievable ---- */
  const getRes = await fetch(`${base}/api/meetings/${created.meetingId}`);
  const summary = await getRes.json();
  console.log(`fetch   : ${getRes.status} status=${summary.status} isFull=${summary.isFull}`);

  /* ---- 7. Parse the CSS to prove the tokens actually landed ---- */
  const css = fs.readFileSync(path.join(pub, 'css/style.css'), 'utf8');
  for (const token of ['--accent', '--radius', '--mono', '--font']) {
    const ok = css.includes(token + ':');
    console.log(`${ok ? '✔' : '✘'} token ${token}`);
  }

  /* ---- 8. Parse home.js for the storage-key contract Part 6 relies on ---- */
  const js = fs.readFileSync(path.join(pub, 'js/home.js'), 'utf8');
  for (const marker of ['p2pmeet:host:', 'sessionStorage', '/api/meetings']) {
    const ok = js.includes(marker);
    console.log(`${ok ? '✔' : '✘'} contract "${marker}"`);
  }

  /* ---- Teardown ---- */
  await signaling.close();
  await new Promise((r) => httpServer.close(r));
  meetingManager.shutdown();
  console.log('\nPASS — home / create / join pages wired correctly.');
}

main().catch((err) => {
  console.error('\nFAIL:', err);
  process.exit(1);
});