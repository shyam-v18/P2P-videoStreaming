'use strict';

/* ---- Mock WebRTC globals before requiring the module ---- */

class MockTrack {
  constructor(kind) { this.kind = kind; this.enabled = true; this.readyState = 'live'; }
  stop() { this.readyState = 'ended'; }
}

class MockStream {
  constructor(tracks = []) { this._tracks = tracks; }
  getTracks() { return [...this._tracks]; }
  getAudioTracks() { return this._tracks.filter((t) => t.kind === 'audio'); }
  getVideoTracks() { return this._tracks.filter((t) => t.kind === 'video'); }
  addTrack(t) { this._tracks.push(t); }
}

class MockDataChannel {
  constructor(label) { this.label = label; this.readyState = 'connecting'; this._sent = []; this.onopen = null; this.onmessage = null; this.onclose = null; this.onerror = null; }
  send(data) { this._sent.push(data); }
  close() { this.readyState = 'closed'; if (this.onclose) this.onclose(); }
  // Test helper: simulate the channel opening
  _simulateOpen() { this.readyState = 'open'; if (this.onopen) this.onopen(); }
  // Test helper: simulate receiving a message
  _simulateMessage(data) { if (this.onmessage) this.onmessage({ data }); }
}

class MockPeerConnection {
  constructor(config) {
    this.config = config;
    this.signalingState = 'stable';
    this.iceConnectionState = 'new';
    this.connectionState = 'new';
    this.localDescription = null;
    this.remoteDescription = null;
    this._senders = [];
    this._dataChannels = [];
    this.onicecandidate = null;
    this.ontrack = null;
    this.onconnectionstatechange = null;
    this.oniceconnectionstatechange = null;
    this.onicegatheringstatechange = null;
    this.ondatachannel = null;
    MockPeerConnection.instances.push(this);
  }
  addTrack(track, stream) { this._senders.push({ track, stream }); }
  createDataChannel(label) {
    const ch = new MockDataChannel(label);
    this._dataChannels.push(ch);
    return ch;
  }
  async createOffer() {
    this.signalingState = 'have-local-offer';
    return { type: 'offer', sdp: 'mock-offer-sdp' };
  }
  async createAnswer() {
    return { type: 'answer', sdp: 'mock-answer-sdp' };
  }
  async setLocalDescription(desc) {
    this.localDescription = desc;
    if (desc.type === 'answer') this.signalingState = 'stable';
  }
  async setRemoteDescription(desc) {
    this.remoteDescription = desc;
    if (desc.type === 'offer') this.signalingState = 'have-remote-offer';
    else if (desc.type === 'answer') this.signalingState = 'stable';
  }
  async addIceCandidate(c) { this._addIceCandidateCalls = (this._addIceCandidateCalls || 0) + 1; }
  close() { this.signalingState = 'closed'; this.connectionState = 'closed'; }
}
MockPeerConnection.instances = [];

global.RTCPeerConnection = MockPeerConnection;
global.RTCSessionDescription = class { constructor(d) { Object.assign(this, d); } };
global.RTCIceCandidate = class { constructor(d) { Object.assign(this, d); } };
global.MediaStream = MockStream;

/* ---- Mock Signaling (matches Part 7's public API) ---- */

class MockSignaling {
  constructor() { this._listeners = new Map(); this.sent = []; }
  on(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, new Set());
    this._listeners.get(type).add(fn);
    return () => this._listeners.get(type).delete(fn);
  }
  emit(type, data) {
    const set = this._listeners.get(type);
    if (!set) return;
    for (const fn of Array.from(set)) fn(data);
  }
  sendOffer(sdp) { this.sent.push({ type: 'OFFER', sdp }); }
  sendAnswer(sdp) { this.sent.push({ type: 'ANSWER', sdp }); }
  sendIceCandidate(c) { this.sent.push({ type: 'ICE_CANDIDATE', candidate: c }); }
}

/* ---- Mock navigator.mediaDevices ---- */

function installGetUserMedia(impl) {
  // Node 22 exposes `navigator` as a getter-only global — we can't reassign it.
  // But we CAN attach our own property to it (or fall back to defineProperty
  // if the property already exists and is read-only).
  try {
    // Fast path: navigator exists and doesn't have a mediaDevices yet.
    if (typeof globalThis.navigator === 'undefined' ||
        !globalThis.navigator.mediaDevices) {
      Object.defineProperty(globalThis.navigator || (globalThis.navigator = {}),
        'mediaDevices', {
          value: { getUserMedia: impl },
          configurable: true,
          writable: true,
        });
    } else {
      globalThis.navigator.mediaDevices.getUserMedia = impl;
    }
  } catch {
    // Last resort: fully redefine navigator (works because configurable).
    Object.defineProperty(globalThis, 'navigator', {
      value: { mediaDevices: { getUserMedia: impl } },
      configurable: true,
      writable: true,
    });
  }
}
const PeerSession = require('./public/js/webrtc.js');

/* ---- Test helpers ---- */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const deny = (name, extra = {}) =>
  Object.assign(new DOMException('denied', name), extra);

let passed = 0;
let failed = 0;
function check(label, cond, detail = '') {
  if (cond) { console.log(`✔ ${label}${detail ? ' — ' + detail : ''}`); passed++; }
  else      { console.log(`✘ ${label}${detail ? ' — ' + detail : ''}`); failed++; }
}

async function main() {
  /* ================================================================= */
  /* 1. Module loads                                                    */
  /* ================================================================= */
  check('module exports class', typeof PeerSession === 'function');
  check('has Emitter', typeof PeerSession.Emitter === 'function');
  check('has classifyMediaError', typeof PeerSession.classifyMediaError === 'function');
  check('has acquireMedia', typeof PeerSession.acquireMedia === 'function');

  /* ================================================================= */
  /* 2. Error classification                                            */
  /* ================================================================= */
  {
    const e = PeerSession.classifyMediaError(deny('NotAllowedError'), 'camera');
    check('camera denied message', e.kind === 'camera' && /Camera access was denied/.test(e.message));
    check('camera denied code', e.code === 'MEDIA_PERMISSION_DENIED');
  }
  {
    const e = PeerSession.classifyMediaError(deny('NotAllowedError'), 'mic');
    check('mic denied message', e.kind === 'mic' && /Microphone access was denied/.test(e.message));
  }
  {
    const e = PeerSession.classifyMediaError(deny('NotFoundError'), 'camera');
    check('no camera found', e.code === 'MEDIA_NOT_FOUND');
  }
  {
    const e = PeerSession.classifyMediaError(deny('SecurityError'), 'both');
    check('insecure context', e.code === 'MEDIA_INSECURE_CONTEXT');
  }

  /* ================================================================= */
  /* 3. acquireMedia — happy path                                       */
  /* ================================================================= */
  {
    const stream = new MockStream([new MockTrack('audio'), new MockTrack('video')]);
    installGetUserMedia(async () => stream);
    const r = await PeerSession.acquireMedia({ audio: true, video: true });
    check('acquireMedia returns stream', r.stream === stream);
  }

  /* ================================================================= */
  /* 4. acquireMedia — camera-only denial (via err.constraint)          */
  /* ================================================================= */
  {
    installGetUserMedia(async () => { throw deny('NotAllowedError', { constraint: 'video' }); });
    const r = await PeerSession.acquireMedia({ audio: true, video: true });
    check('classifies camera denial', r.error && r.error.kind === 'camera');
  }

  /* ================================================================= */
  /* 5. acquireMedia — disambiguates by re-trying individually          */
  /* ================================================================= */
  {
    let callCount = 0;
    installGetUserMedia(async (constraints) => {
      callCount++;
      if (constraints.video && constraints.audio) throw deny('NotAllowedError');
      if (constraints.video) throw deny('NotAllowedError');
      return new MockStream([new MockTrack('audio')]);
    });
    const r = await PeerSession.acquireMedia({ audio: true, video: true });
    check('disambiguated to camera', r.error && r.error.kind === 'camera');
    check('retried each constraint once', callCount === 3, `(calls=${callCount})`);
  }

  /* ================================================================= */
  /* 6. Full offer/answer flow (initiator)                              */
  /* ================================================================= */
  MockPeerConnection.instances.length = 0;
  {
    const stream = new MockStream([new MockTrack('audio'), new MockTrack('video')]);
    installGetUserMedia(async () => stream);

    const sig = new MockSignaling();
    const ps = new PeerSession({
      signaling: sig,
      iceServers: [{ urls: 'stun:stun.test' }],
      isInitiator: true,
    });

    const localStreamP = ps.once('local-stream');
    await ps.start();
    const localStream = await localStreamP;

    check('local-stream event fired', localStream === stream);
    check('pc created', !!ps.pc);
    check('iceServers passed', ps.pc.config.iceServers[0].urls === 'stun:stun.test');
    check('2 tracks added', ps.pc._senders.length === 2);
    check('offer sent', sig.sent.some((m) => m.type === 'OFFER'));
    check('data channel created', !!ps.controlChannel);
    check('data channel label', ps.controlChannel.label === 'media-state');
  }

  /* ================================================================= */
  /* 7. Non-initiator waits for offer                                   */
  /* ================================================================= */
  MockPeerConnection.instances.length = 0;
  {
    const stream = new MockStream([new MockTrack('audio'), new MockTrack('video')]);
    installGetUserMedia(async () => stream);

    const sig = new MockSignaling();
    const ps = new PeerSession({
      signaling: sig,
      isInitiator: false,
    });
    await ps.start();
    check('no offer sent by non-initiator', !sig.sent.some((m) => m.type === 'OFFER'));

    // Simulate incoming offer
    sig.emit('OFFER', { sdp: { type: 'offer', sdp: 'remote-offer' } });
    await sleep(20); // let async handler run

    check('answer sent after offer', sig.sent.some((m) => m.type === 'ANSWER'));
    check('remoteDescription set', ps.pc.remoteDescription && ps.pc.remoteDescription.type === 'offer');
  }

  /* ================================================================= */
  /* 8. ICE buffering: candidates arrive before remote description      */
  /* ================================================================= */
  MockPeerConnection.instances.length = 0;
  {
    const stream = new MockStream([new MockTrack('audio'), new MockTrack('video')]);
    installGetUserMedia(async () => stream);

    const sig = new MockSignaling();
    const ps = new PeerSession({ signaling: sig, isInitiator: false });
    await ps.start();

    // Two ICE candidates BEFORE we ever get an offer.
    sig.emit('ICE_CANDIDATE', { candidate: { candidate: 'cand-1' } });
    sig.emit('ICE_CANDIDATE', { candidate: { candidate: 'cand-2' } });
    await sleep(10);

    check('ICE buffered when no remoteDescription', ps._pendingRemoteIce.length === 2);
    check('no addIceCandidate yet', !ps.pc._addIceCandidateCalls);

    // Now the offer arrives.
    sig.emit('OFFER', { sdp: { type: 'offer', sdp: 'remote-offer' } });
    await sleep(30);

    check('buffered ICE flushed', ps.pc._addIceCandidateCalls === 2);
    check('buffer cleared', ps._pendingRemoteIce.length === 0);
  }

  /* ================================================================= */
  /* 9. Early OFFER is buffered until start() resolves                  */
  /* ================================================================= */
  MockPeerConnection.instances.length = 0;
  {
    // Delay getUserMedia to force the race
    let releaseMedia;
    const mediaGate = new Promise((r) => { releaseMedia = r; });
    installGetUserMedia(async () => {
      await mediaGate;
      return new MockStream([new MockTrack('audio'), new MockTrack('video')]);
    });

    const sig = new MockSignaling();
    const ps = new PeerSession({ signaling: sig, isInitiator: false });

    const startP = ps.start();          // starts acquiring media (blocked)
    sig.emit('OFFER', { sdp: { type: 'offer', sdp: 'early-offer' } });
    await sleep(10);

    check('early offer buffered', ps._pendingOffer !== null);
    check('no answer yet', !sig.sent.some((m) => m.type === 'ANSWER'));

    releaseMedia();
    await startP;
    await sleep(30);

    check('buffered offer processed', sig.sent.some((m) => m.type === 'ANSWER'));
    check('pendingOffer cleared', ps._pendingOffer === null);
  }

  /* ================================================================= */
  /* 10. Media toggles emit + send over data channel                    */
  /* ================================================================= */
  MockPeerConnection.instances.length = 0;
  {
    const stream = new MockStream([new MockTrack('audio'), new MockTrack('video')]);
    installGetUserMedia(async () => stream);

    const sig = new MockSignaling();
    const ps = new PeerSession({ signaling: sig, isInitiator: true });
    await ps.start();

    // Open the data channel
    ps.controlChannel._simulateOpen();
    await sleep(5);

    // Register listeners
    const micStates = [];
    const camStates = [];
    ps.on('local-mic-state', (d) => micStates.push(d.enabled));
    ps.on('local-camera-state', (d) => camStates.push(d.enabled));

    // Toggle mic twice
    const micAfterToggle = ps.toggleMic();
    const micAfterSecondToggle = ps.toggleMic();
    check('mic off after toggle', micAfterToggle === false);
    check('mic on after second toggle', micAfterSecondToggle === true);
    check('local-mic-state emitted', micStates.join(',') === 'false,true');

    // Toggle camera once
    const camState = ps.toggleCamera();
    check('camera off after toggle', camState === false);
    check('local-camera-state emitted', camStates.join(',') === 'false');

    // Verify media-state messages went out
    const msgs = ps.controlChannel._sent
      .map((raw) => JSON.parse(raw))
      .filter((m) => m.type === 'media-state');
    check('media-state messages sent', msgs.length >= 3);
    check('sent camera-off', msgs.some((m) => m.kind === 'video' && m.enabled === false));
  }

  /* ================================================================= */
  /* 11. Remote media state received                                    */
  /* ================================================================= */
  {
    const stream = new MockStream([new MockTrack('audio'), new MockTrack('video')]);
    installGetUserMedia(async () => stream);

    const sig = new MockSignaling();
    const ps = new PeerSession({ signaling: sig, isInitiator: true });
    await ps.start();
    ps.controlChannel._simulateOpen();

    const events = [];
    ps.on('remote-media-state', (d) => events.push(d));

    ps.controlChannel._simulateMessage(
      JSON.stringify({ type: 'media-state', kind: 'video', enabled: false })
    );
    ps.controlChannel._simulateMessage(
      JSON.stringify({ type: 'media-state', kind: 'audio', enabled: false })
    );

    check('remote video off event', events[0].kind === 'video' && events[0].enabled === false);
    check('remote audio off event', events[1].kind === 'audio' && events[1].enabled === false);
    check('remoteMediaState tracked', ps.remoteMediaState.video === false && ps.remoteMediaState.audio === false);
  }

  /* ================================================================= */
  /* 12. close() stops everything                                       */
  /* ================================================================= */
  {
    const stream = new MockStream([new MockTrack('audio'), new MockTrack('video')]);
    installGetUserMedia(async () => stream);

    const sig = new MockSignaling();
    const ps = new PeerSession({ signaling: sig, isInitiator: true });
    await ps.start();

    const tracks = ps.localStream.getTracks();
    ps.close();

    check('local tracks stopped', tracks.every((t) => t.readyState === 'ended'));
    check('localStream nulled', ps.localStream === null);
    check('pc closed', ps.pc === null);
    check('state closed', ps.state === 'closed');
    check('signaling unsubscribed', sig._listeners.get('OFFER').size === 0);
  }

  /* ================================================================= */
  /* Summary                                                            */
  /* ================================================================= */
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
  console.log('PASS — webrtc.js verified (with mocked WebRTC APIs).');
}

main().catch((err) => {
  console.error('\nFAIL:', err);
  process.exit(1);
});