/**
 * ============================================================================
 *  public/js/meeting.js — orchestrator
 * ============================================================================
 *
 *  Responsibilities (and nothing else):
 *    - Parse meetingId from URL
 *    - Decide role from sessionStorage (host credential)
 *    - Fetch /api/config and pre-check GET /api/meetings/:id
 *    - Connect Signaling, create PeerSession, join
 *    - React to every signaling + WebRTC event and drive ui.js
 *    - Handle leave / end / expire / peer-left / connection-lost flows
 *
 *  Does NOT contain WebRTC logic (in webrtc.js), signaling details (in
 *  signaling.js), timer math (in timer.js), or DOM manipulation (in ui.js).
 * ============================================================================
 */
(function () {
  'use strict';

  /* -------------------------------------------------------------------- */
  /* Shared state                                                          */
  /* -------------------------------------------------------------------- */

  const S = {
    meetingId: null,
    role: null,          // 'host' | 'guest'
    hostId: null,        // sessionStorage credential if host
    sig: null,
    peer: null,
    timer: null,
    joinedInfo: null,
    isShuttingDown: false, // guard against double-handling terminal events
  };

  /* -------------------------------------------------------------------- */
  /* Utilities                                                             */
  /* -------------------------------------------------------------------- */

  function parseMeetingId() {
    const m = location.pathname.match(/\/meeting\/([A-Za-z0-9]+)\/?$/);
    return m ? m[1].toUpperCase() : null;
  }

  function withTimeout(promise, ms, label) {
    return Promise.race([
      promise,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error(label || 'Timed out')), ms)
      ),
    ]);
  }

  function stopEverything() {
    if (S.isShuttingDown) return;
    S.isShuttingDown = true;

    if (S.timer) { S.timer.stop(); S.timer = null; }
    if (S.peer) { try { S.peer.close(); } catch {} S.peer = null; }
    if (S.sig) { try { S.sig.close(); } catch {} S.sig = null; }
  }

  /* -------------------------------------------------------------------- */
  /* Overlay variants                                                      */
  /* -------------------------------------------------------------------- */

  function showNotFound(message) {
    ui.showOverlay({
      tone: 'warning',
      icon: 'warning',
      title: 'Meeting not found',
      message: message || 'This meeting does not exist or has been removed.',
      actions: [{ label: 'Back to Home', href: '/', variant: 'primary' }],
    });
  }

  function showExpired() {
    ui.showOverlay({
      tone: 'warning',
      icon: 'clock',
      title: 'Meeting Expired',
      message: 'The meeting time has expired.',
      actions: [{ label: 'Back to Home', href: '/', variant: 'primary' }],
    });
  }

  function showEnded(message) {
    ui.showOverlay({
      tone: 'info',
      icon: 'clock',
      title: 'Meeting Ended',
      message: message || 'The meeting has ended.',
      actions: [{ label: 'Back to Home', href: '/', variant: 'primary' }],
    });
  }

  function showFull() {
    ui.showOverlay({
      tone: 'warning',
      icon: 'warning',
      title: 'Meeting is Full',
      message: 'This meeting already has two participants.',
      actions: [{ label: 'Back to Home', href: '/', variant: 'primary' }],
    });
  }

  function showPeerLeft() {
    ui.showOverlay({
      tone: 'warning',
      icon: 'warning',
      title: 'Participant disconnected',
      message: 'The other participant has left the meeting.',
      actions: [{ label: 'Back to Home', href: '/', variant: 'primary' }],
    });
  }

  function showConnectionLost(data) {
    ui.showOverlay({
      tone: 'error',
      icon: 'error',
      title: 'Connection lost',
      message: data && data.reason
        ? `The connection to the meeting server was lost (${data.reason}).`
        : 'The connection to the meeting server was lost.',
      actions: [{ label: 'Back to Home', href: '/', variant: 'primary' }],
    });
  }

  function showGenericError(title, message) {
    ui.showOverlay({
      tone: 'error',
      icon: 'error',
      title: title,
      message: message,
      actions: [{ label: 'Back to Home', href: '/', variant: 'primary' }],
    });
  }

  function showMediaError(err) {
    const code = err.code || 'MEDIA_UNKNOWN';
    const kind = err.kind || 'both';

    let title = 'Camera and microphone error';
    let message = err.message || 'Failed to access camera or microphone.';

    if (code === 'MEDIA_PERMISSION_DENIED') {
      title =
        kind === 'camera' ? 'Camera access denied'
        : kind === 'mic'  ? 'Microphone access denied'
        :                   'Camera and microphone access denied';
    } else if (code === 'MEDIA_NOT_FOUND') {
      title = 'No device found';
    } else if (code === 'MEDIA_IN_USE') {
      title = 'Device in use';
    } else if (code === 'MEDIA_INSECURE_CONTEXT') {
      title = 'Secure connection required';
      message = 'Camera and microphone require HTTPS or http://localhost.';
    }

    ui.showOverlay({
      tone: 'error',
      icon: 'error',
      title,
      message,
      actions: [{ label: 'Back to Home', href: '/', variant: 'primary' }],
    });
  }

  function showJoinError(err) {
    const code = err.code || err.message;
    if (code === 'NOT_FOUND') return showNotFound();
    if (code === 'EXPIRED')   return showExpired();
    if (code === 'ENDED')     return showEnded('This meeting has ended.');
    if (code === 'FULL')      return showFull();
    if (code === 'FORBIDDEN') {
      return showGenericError(
        'Cannot join as host',
        'Your host credential is missing or invalid. Try opening the original meeting link.'
      );
    }
    return showGenericError(
      'Could not join meeting',
      err.message || 'Something went wrong while joining.'
    );
  }

  /* -------------------------------------------------------------------- */
  /* Button wiring                                                         */
  /* -------------------------------------------------------------------- */

  function wireButtons() {
    const btnMic = document.getElementById('btn-mic');
    const btnCamera = document.getElementById('btn-camera');
    const btnLeave = document.getElementById('btn-leave');

    btnMic.addEventListener('click', () => {
      if (S.peer) S.peer.toggleMic();
    });
    btnCamera.addEventListener('click', () => {
      if (S.peer) S.peer.toggleCamera();
    });
    btnLeave.addEventListener('click', handleLeaveClick);
  }

  function handleLeaveClick() {
    if (S.isShuttingDown) return;

    if (S.role === 'host') {
      if (!confirm('End this meeting for both participants?')) return;
      if (S.sig) S.sig.endMeeting();
      stopEverything();
      showEnded('You ended the meeting.');
    } else {
      if (S.sig) S.sig.leave().catch(() => {});
      stopEverything();
      showEnded('You left the meeting.');
    }
  }

  /* -------------------------------------------------------------------- */
  /* Peer events                                                           */
  /* -------------------------------------------------------------------- */

  function wirePeerEvents(peer) {
    peer.on('local-stream', (stream) => {
      ui.setLocalStream(stream);
      ui.setMic(true);
      ui.setCamera(true);
    });

    peer.on('remote-stream', (stream) => {
      ui.setRemoteStream(stream);
      ui.setRemoteState('connected');
    });

    peer.on('local-mic-state', ({ enabled }) => ui.setMic(enabled));
    peer.on('local-camera-state', ({ enabled }) => ui.setCamera(enabled));

    peer.on('remote-media-state', ({ kind, enabled }) => {
      if (kind === 'video') ui.setRemoteState(enabled ? 'connected' : 'camera-off');
    });

    peer.on('connection-state', (pcState) => {
      switch (pcState) {
        case 'connecting':   ui.setStatus('connecting', 'Connecting…'); break;
        case 'connected':    ui.setStatus('connected', 'Connected');    break;
        case 'disconnected': ui.setStatus('reconnecting', 'Reconnecting…'); break;
        case 'failed':
          ui.setStatus('disconnected', 'Connection failed');
          if (!S.isShuttingDown) {
            stopEverything();
            showGenericError(
              'Connection failed',
              'Unable to establish a peer-to-peer connection. Please try again.'
            );
          }
          break;
        case 'closed':       ui.setStatus('disconnected', 'Disconnected'); break;
      }
    });

    peer.on('error', (err) => {
      // Media errors surface through start() rejection; here we log the
      // rest (offer/answer failures) and let connection-state drive UI.
      console.error('[meeting] peer error:', err);
    });
  }

  /* -------------------------------------------------------------------- */
  /* Signaling events (post-join)                                          */
  /* -------------------------------------------------------------------- */

  function wireSignalingEvents(sig) {
    sig.on('MEETING_ENDED', (data) => {
      if (S.isShuttingDown) return;
      stopEverything();
      if (data.reason === 'host-left') showEnded('The host has left the meeting.');
      else                             showEnded('The host ended this meeting.');
    });

    sig.on('MEETING_EXPIRED', () => {
      if (S.isShuttingDown) return;
      stopEverything();
      showExpired();
    });

    sig.on('USER_LEFT', () => {
      if (S.isShuttingDown) return;
      stopEverything();
      showPeerLeft();
    });

    sig.on('reconnecting', ({ attempt }) => {
      ui.setStatus('reconnecting', `Reconnecting… (${attempt})`);
    });

    sig.on('closed', (data) => {
      if (S.isShuttingDown) return;
      stopEverything();
      showConnectionLost(data);
    });
  }

  /* -------------------------------------------------------------------- */
  /* Expiry (from client timer)                                            */
  /* -------------------------------------------------------------------- */

  function handleTimerExpired() {
    if (S.isShuttingDown) return;
    stopEverything();
    showExpired();
  }

  /* -------------------------------------------------------------------- */
  /* Bootstrap                                                             */
  /* -------------------------------------------------------------------- */

  async function bootstrap() {
    ui.init();

    const meetingId = parseMeetingId();
    if (!meetingId) {
      ui.setMeetingId('—');
      showNotFound('Invalid meeting link.');
      return;
    }
    S.meetingId = meetingId;
    ui.setMeetingId(meetingId);

    /* ----- Role decision ------------------------------------------- */
    const hostId = sessionStorage.getItem(`p2pmeet:host:${meetingId}`);
    S.role = hostId ? 'host' : 'guest';
    S.hostId = hostId || null;
    document.body.dataset.role = S.role;
    if (S.role === 'host') {
      ui.setLeaveLabel('End meeting', 'End meeting for both participants');
    } else {
      ui.setLeaveLabel('Leave', 'Leave meeting');
    }

    /* ----- Show initial "Joining…" overlay ------------------------- */
    ui.showOverlay({
      tone: 'info',
      icon: 'spinner',
      title: 'Joining meeting…',
      message: 'Connecting to the meeting and requesting camera and microphone access.',
    });

    /* ----- Feature detection -------------------------------------- */
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
      return showGenericError(
        'Unsupported browser',
        'Your browser does not support camera or microphone access.'
      );
    }
    if (typeof window.RTCPeerConnection !== 'function') {
      return showGenericError(
        'Unsupported browser',
        'Your browser does not support WebRTC.'
      );
    }

    /* ----- Load config -------------------------------------------- */
    let config;
    try {
      const res = await fetch('/api/config');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      config = await res.json();
    } catch (err) {
      return showGenericError(
        'Server unavailable',
        'Could not load configuration. Please refresh the page.'
      );
    }

    /* ----- Pre-join check ----------------------------------------- */
    try {
      const res = await fetch(`/api/meetings/${encodeURIComponent(meetingId)}`);
      if (res.status === 404) return showNotFound();
      if (!res.ok) return showGenericError('Server error', 'Could not check the meeting.');
      const info = await res.json();
      if (info.status === 'expired') return showExpired();
      if (info.status === 'ended') return showEnded('This meeting has ended.');
      if (S.role === 'guest' && info.isFull) return showFull();
    } catch (err) {
      return showGenericError('Server error', 'Could not check the meeting.');
    }

    /* ----- Wire buttons now (visible once overlay hides) ---------- */
    wireButtons();

    /* ----- Signaling ---------------------------------------------- */
    S.sig = new Signaling({ maxReconnectAttempts: 0 });

    wireSignalingEvents(S.sig);

    S.sig.connect();
    try {
      await withTimeout(S.sig.ready, 10000, 'Signaling server did not respond');
    } catch (err) {
      return showGenericError(
        'Could not connect',
        'The signaling server did not respond. Please refresh and try again.'
      );
    }

    /* ----- Peer session ------------------------------------------- */
    S.peer = new WebRTC({
      signaling: S.sig,
      iceServers: config.iceServers || [],
      isInitiator: false, // deferred; decided on USER_JOINED
    });
    wirePeerEvents(S.peer);

    // Start media acquisition immediately. Wiring of signaling happens
    // synchronously inside start() (Part 8), so any OFFER we receive after
    // JOIN_MEETING is buffered until media resolves.
    const startPromise = S.peer.start().catch((err) => {
      // Defer error UI to the outer catch after join. We resolve here so the
      // outer flow still gets a chance to send LEAVE_MEETING if we joined.
      throw err;
    });

    // USER_JOINED means the OTHER peer arrived after us → we are the initiator.
    S.sig.on('USER_JOINED', async () => {
      try {
        await startPromise;
        await S.peer.createAndSendOffer();
      } catch (err) {
        console.error('[meeting] offer failed:', err);
      }
    });

    /* ----- Join ---------------------------------------------------- */
    let joined;
    try {
      joined = await S.sig.joinMeeting({
        meetingId: S.meetingId,
        role: S.role,
        hostId: S.hostId || undefined,
      });
    } catch (err) {
      try { S.peer.close(); } catch {}
      // If startPromise rejects after we've failed joining, swallow it.
      startPromise.catch(() => {});
      return showJoinError(err);
    }
    S.joinedInfo = joined;

    /* ----- Wait for media ----------------------------------------- */
    try {
      await startPromise;
    } catch (err) {
      // Media failed after we already joined. Best-effort cleanup:
      S.sig.leave().catch(() => {});
      stopEverything();
      return showMediaError(err);
    }

    /* ----- Success ------------------------------------------------- */
    ui.hideOverlay();
    ui.setStatus('connecting', 'Connecting…');
    ui.setRemoteState('waiting');

    // Server-synced timer
    const localExpiryAt = Date.now() + (joined.remainingMs || 0);
    S.timer = new Timer({
      onTick: ({ display, warning, critical }) => {
        ui.setTimer(display, { warning, critical });
      },
      onExpire: () => handleTimerExpired(),
    });
    S.timer.start(localExpiryAt);

    // If the peer was already present at join time (we're the second joiner),
    // the OFFER is en route or already buffered by PeerSession. Nothing to
    // do here — peer.start() will process it.
  }

  /* -------------------------------------------------------------------- */
  /* Entry                                                                 */
  /* -------------------------------------------------------------------- */

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bootstrap, { once: true });
  } else {
    bootstrap();
  }
})();