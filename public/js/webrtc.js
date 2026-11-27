/**
 * ============================================================================
 *  public/js/webrtc.js — WebRTC core (PeerSession)
 * ============================================================================
 *
 *  WHAT THIS FILE DOES
 *  -------------------
 *    - getUserMedia  (with classified error reporting: camera / mic / both)
 *    - RTCPeerConnection lifecycle: tracks, ICE, offer/answer, connection states
 *    - Data channel for out-of-band media-state (camera on/off, mic on/off)
 *    - Explicit initiator handling:
 *        whichever side received USER_JOINED from the signaling server
 *        creates the offer.
 *    - Buffers early ICE candidates until remoteDescription is set
 *    - Buffers an early OFFER until start() has finished getting media
 *
 *  WHAT THIS FILE DOES *NOT* DO
 *  ----------------------------
 *    - DOM:           zero DOM knowledge, emits events
 *    - WebSocket:     uses the injected Signaling instance only
 *    - UI decisions:  "show error", "show ended", "flip mic icon" are in
 *                     meeting.js / ui.js
 *
 * ============================================================================
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.WebRTC = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  /* ===================================================================== */
  /* Tiny EventEmitter (browser + Node compatible, no deps)                */
  /* ===================================================================== */

  class Emitter {
    constructor() {
      this._listeners = new Map();
    }

    on(type, fn) {
      if (!this._listeners.has(type)) {
        this._listeners.set(type, new Set());
      }

      this._listeners.get(type).add(fn);
      return () => this.off(type, fn);
    }

    off(type, fn) {
      this._listeners.get(type)?.delete(fn);
    }

    once(type) {
      return new Promise((resolve) => {
        const unsub = this.on(type, (d) => {
          unsub();
          resolve(d);
        });
      });
    }

    emit(type, data) {
      const set = this._listeners.get(type);
      if (!set) return;

      for (const fn of Array.from(set)) {
        try {
          fn(data);
        } catch (err) {
          console.error(`[webrtc] "${type}" handler threw:`, err);
        }
      }
    }
  }

  /* ===================================================================== */
  /* Media error classification                                            */
  /* ===================================================================== */

  function classifyMediaError(err, kind) {
    const name = err && err.name ? err.name : 'Error';

    switch (name) {
      case 'NotAllowedError':
      case 'PermissionDeniedError':
        return {
          code: 'MEDIA_PERMISSION_DENIED',
          kind,
          message:
            kind === 'camera'
              ? 'Camera access was denied. Please allow camera access in your browser settings.'
              : kind === 'mic'
              ? 'Microphone access was denied.'
              : 'Camera and microphone access were denied. Please allow access in your browser settings.',
        };

      case 'NotFoundError':
      case 'DevicesNotFoundError':
        return {
          code: 'MEDIA_NOT_FOUND',
          kind,
          message:
            kind === 'camera'
              ? 'No camera was found on this device.'
              : kind === 'mic'
              ? 'No microphone was found on this device.'
              : 'No camera or microphone was found on this device.',
        };

      case 'NotReadableError':
      case 'TrackStartError':
        return {
          code: 'MEDIA_IN_USE',
          kind,
          message: 'Your camera or microphone is being used by another application.',
        };

      case 'OverconstrainedError':
      case 'ConstraintNotSatisfiedError':
        return {
          code: 'MEDIA_CONSTRAINTS',
          kind,
          message: 'Your camera or microphone does not support the requested settings.',
        };

      case 'SecurityError':
        return {
          code: 'MEDIA_INSECURE_CONTEXT',
          kind,
          message:
            'Camera and microphone require a secure context (https:// or http://localhost).',
        };

      default:
        return {
          code: 'MEDIA_UNKNOWN',
          kind,
          message:
            (err && err.message) ||
            'Failed to access camera or microphone.',
        };
    }
  }

  /**
   * Attempt combined getUserMedia. On failure with NotAllowed/NotFound,
   * retry each constraint individually to determine whether it's the camera
   * or the microphone that failed, and build a precise error.
   */
  async function acquireMedia(constraints) {
    const mediaDevices =
      typeof navigator !== 'undefined'
        ? navigator.mediaDevices
        : null;

    if (
      !mediaDevices ||
      typeof mediaDevices.getUserMedia !== 'function'
    ) {
      return {
        error: {
          code: 'MEDIA_UNSUPPORTED',
          kind: 'both',
          message:
            'This browser does not support camera or microphone access.',
        },
      };
    }

    try {
      const stream = await mediaDevices.getUserMedia(constraints);
      return { stream };
    } catch (err) {
      const wantsVideo = !!constraints.video;
      const wantsAudio = !!constraints.audio;

      // Best signal: the browser tells us which constraint failed.
      if (err && err.constraint === 'video' && wantsVideo) {
        return {
          error: classifyMediaError(err, 'camera'),
        };
      }

      if (err && err.constraint === 'audio' && wantsAudio) {
        return {
          error: classifyMediaError(err, 'mic'),
        };
      }

      // Fallback: retry each constraint separately.
      if (wantsAudio && wantsVideo) {
        const results = await Promise.allSettled([
          mediaDevices.getUserMedia({
            audio: true,
            video: false,
          }),
          mediaDevices.getUserMedia({
            audio: false,
            video: true,
          }),
        ]);

        const [audioRes, videoRes] = results;

        // Release any streams we managed to open.
        for (const res of results) {
          if (res.status === 'fulfilled') {
            res.value.getTracks().forEach((t) => t.stop());
          }
        }

        const micFailed = audioRes.status === 'rejected';
        const camFailed = videoRes.status === 'rejected';

        if (micFailed && camFailed) {
          return {
            error: classifyMediaError(err, 'both'),
          };
        }

        if (micFailed) {
          return {
            error: classifyMediaError(audioRes.reason, 'mic'),
          };
        }

        if (camFailed) {
          return {
            error: classifyMediaError(videoRes.reason, 'camera'),
          };
        }
      }

      // Single-constraint call failed, or disambiguation didn't fire.
      return {
        error: classifyMediaError(
          err,
          wantsVideo && !wantsAudio
            ? 'camera'
            : wantsAudio && !wantsVideo
            ? 'mic'
            : 'both'
        ),
      };
    }
  }

  /* ===================================================================== */
  /* PeerSession                                                           */
  /* ===================================================================== */

  class PeerSession extends Emitter {
    /**
     * @param {object} params
     * @param {object} params.signaling
     * @param {object[]} [params.iceServers]
     * @param {boolean} [params.isInitiator]
     * @param {object} [params.mediaConstraints]
     * @param {boolean} [params.useDataChannel]
     */
    constructor({
      signaling,
      iceServers = [],
      isInitiator = false,
      mediaConstraints = {
        audio: true,
        video: true,
      },
      useDataChannel = true,
    }) {
      super();

      if (!signaling) {
        throw new Error(
          'PeerSession requires a Signaling instance'
        );
      }

      this.signaling = signaling;
      this.iceServers = iceServers;
      this.isInitiator = isInitiator;
      this.mediaConstraints = mediaConstraints;
      this.useDataChannel = useDataChannel;

      this.localStream = null;
      this.remoteStream = null;
      this.pc = null;
      this.controlChannel = null;

      this.state = 'idle';

      /* Internal signalling listeners. */
      this._unsubs = [];

      /* Buffers for out-of-order signalling. */
      this._pendingRemoteIce = [];
      this._pendingOffer = null;

      /* Flags used to serialize initial work. */
      this._startPromise = null;
      this._hasRemoteDescription = false;

      /* Last media-state sent. */
      this._pendingMediaState = {
        audio: true,
        video: true,
      };

      /* Last-known remote media-state. */
      this.remoteMediaState = {
        audio: true,
        video: true,
      };
    }

    /* ================================================================== */
    /* Lifecycle                                                          */
    /* ================================================================== */

    /**
     * Acquire media, build the peer connection, wire signalling, and
     * create and send the offer if this side is the initiator.
     */
    start() {
      if (this._startPromise) {
        return this._startPromise;
      }

      this._startPromise = this._doStart();
      return this._startPromise;
    }

    async _doStart() {
      this.state = 'starting';

      // Wire signaling FIRST.
      this._wireSignaling();

      /* --- 1. Acquire local media ---------------------------------- */

      const mediaResult = await acquireMedia(
        this.mediaConstraints
      );

      if (mediaResult.error) {
        // Unwire signaling after failure.
        for (const unsub of this._unsubs) {
          try {
            unsub();
          } catch {
            /* ignore */
          }
        }

        this._unsubs = [];
        this.state = 'closed';

        this.emit('error', mediaResult.error);

        throw Object.assign(
          new Error(mediaResult.error.message),
          mediaResult.error
        );
      }

      this.localStream = mediaResult.stream;
      this.emit('local-stream', this.localStream);

      /* --- 2. Build RTCPeerConnection ------------------------------ */

      const pcConfig = {
        iceServers: this.iceServers,
      };

      this.pc = new RTCPeerConnection(pcConfig);
      this._wirePeerConnection();

      /* --- 3. Add local tracks ------------------------------------- */

      for (const track of this.localStream.getTracks()) {
        this.pc.addTrack(track, this.localStream);
      }

      /* --- 4. Data channel ----------------------------------------- */

      if (this.useDataChannel) {
        this._setupDataChannel();
      }

      /* --- 5. Offer / wait ----------------------------------------- */

      if (this.isInitiator) {
        await this._createAndSendOffer();
      } else if (this._pendingOffer) {
        const buffered = this._pendingOffer;
        this._pendingOffer = null;

        await this._handleOffer(buffered.sdp);
      }

      this.state = 'ready';
    }

    /* ================================================================== */
    /* PeerConnection event wiring                                        */
    /* ================================================================== */

    _wirePeerConnection() {
      const pc = this.pc;

      /* ICE candidates go out via signaling. */
      pc.onicecandidate = (event) => {
        if (!event.candidate) {
          this.signaling.sendIceCandidate(null);
          return;
        }

        this.signaling.sendIceCandidate(
          event.candidate.toJSON()
        );
      };

      /* Remote tracks. */
      pc.ontrack = (event) => {
        if (!this.remoteStream) {
          this.remoteStream = new MediaStream();
        }

        if (event.streams && event.streams.length > 0) {
          this.remoteStream = event.streams[0];
        } else {
          this.remoteStream.addTrack(event.track);
        }

        this.emit('remote-stream', this.remoteStream);
      };

      /* Connection state. */
      pc.onconnectionstatechange = () => {
        this.emit(
          'connection-state',
          pc.connectionState
        );
      };

      pc.oniceconnectionstatechange = () => {
        this.emit(
          'ice-state',
          pc.iceConnectionState
        );
      };

      pc.onicegatheringstatechange = () => {
        // Useful for debugging.
      };

      /* Data channel received by the non-initiator. */
      pc.ondatachannel = (event) => {
        this._attachDataChannel(event.channel);
      };
    }

    /* ================================================================== */
    /* Signaling wiring                                                   */
    /* ================================================================== */

    _wireSignaling() {
      const sig = this.signaling;

      this._unsubs.push(
        sig.on('OFFER', async (msg) => {
          if (this.state === 'closed') return;

          if (this.state !== 'ready') {
            this._pendingOffer = msg;
            return;
          }

          await this._handleOffer(msg.sdp);
        }),

        sig.on('ANSWER', async (msg) => {
          if (!this.pc || this.pc.signalingState === 'closed') {
            return;
          }

          try {
            await this.pc.setRemoteDescription(
              new RTCSessionDescription(msg.sdp)
            );

            this._hasRemoteDescription = true;
            this._flushPendingIce();
          } catch (err) {
            this.emit('error', {
              code: 'WEBRTC_ANSWER_FAILED',
              message: 'Failed to apply the remote answer.',
              detail: err.message,
            });
          }
        }),

        sig.on('ICE_CANDIDATE', async (msg) => {
          if (this.state === 'closed') return;
          if (!this.pc || this.pc.signalingState === 'closed') {
            return;
          }

          if (msg.candidate === null) return;

          if (!this._hasRemoteDescription) {
            this._pendingRemoteIce.push(msg.candidate);
            return;
          }

          try {
            await this.pc.addIceCandidate(
              new RTCIceCandidate(msg.candidate)
            );
          } catch (err) {
            console.warn(
              '[webrtc] addIceCandidate failed:',
              err.message
            );
          }
        })
      );
    }

    /* ================================================================== */
    /* Offer / Answer handling                                            */
    /* ================================================================== */

    async _handleOffer(sdp) {
      if (!this.pc || this.pc.signalingState === 'closed') {
        return;
      }

      try {
        await this.pc.setRemoteDescription(
          new RTCSessionDescription(sdp)
        );

        this._hasRemoteDescription = true;
        this._flushPendingIce();

        const answer = await this.pc.createAnswer();

        await this.pc.setLocalDescription(answer);

        this.signaling.sendAnswer(
          this.pc.localDescription
        );
      } catch (err) {
        this.emit('error', {
          code: 'WEBRTC_OFFER_FAILED',
          message: 'Failed to process the incoming offer.',
          detail: err.message,
        });
      }
    }

    async _createAndSendOffer() {
      try {
        const offer = await this.pc.createOffer();

        await this.pc.setLocalDescription(offer);

        this.signaling.sendOffer(
          this.pc.localDescription
        );
      } catch (err) {
        this.emit('error', {
          code: 'WEBRTC_OFFER_FAILED',
          message: 'Failed to create the outgoing offer.',
          detail: err.message,
        });
      }
    }

    /* ================================================================== */
    /* ICE candidate buffering                                            */
    /* ================================================================== */

    _flushPendingIce() {
      if (!this._pendingRemoteIce.length) return;

      const queued = this._pendingRemoteIce.splice(0);

      for (const candidate of queued) {
        this.pc
          .addIceCandidate(
            new RTCIceCandidate(candidate)
          )
          .catch((err) => {
            console.warn(
              '[webrtc] buffered addIceCandidate failed:',
              err.message
            );
          });
      }
    }

    /* ================================================================== */
    /* Data channel (media-state, P2P)                                    */
    /* ================================================================== */

    _setupDataChannel() {
      if (this.isInitiator) {
        // Only the initiator creates the channel.
        const ch = this.pc.createDataChannel(
          'media-state',
          { ordered: true }
        );

        this._attachDataChannel(ch);
      }

      // Non-initiator waits for ondatachannel.
    }

    _attachDataChannel(channel) {
      this.controlChannel = channel;

      channel.onopen = () => {
        // Flush any state changed before the channel opened.
        this._sendMediaState(
          'audio',
          this._pendingMediaState.audio
        );

        this._sendMediaState(
          'video',
          this._pendingMediaState.video
        );
      };

      channel.onmessage = (event) => {
        let msg;

        try {
          msg = JSON.parse(event.data);
        } catch {
          return;
        }

        if (!msg || msg.type !== 'media-state') {
          return;
        }

        const kind =
          msg.kind === 'video' ? 'video' : 'audio';

        const enabled = !!msg.enabled;

        this.remoteMediaState[kind] = enabled;

        this.emit('remote-media-state', {
          kind,
          enabled,
        });
      };

      channel.onclose = () => {
        // Channel closes with the peer connection.
      };

      channel.onerror = (err) => {
        console.warn(
          '[webrtc] data channel error:',
          err.message || err
        );
      };
    }

    _sendMediaState(kind, enabled) {
      if (
        !this.controlChannel ||
        this.controlChannel.readyState !== 'open'
      ) {
        this._pendingMediaState[kind] = enabled;
        return;
      }

      try {
        this.controlChannel.send(
          JSON.stringify({
            type: 'media-state',
            kind,
            enabled,
          })
        );
      } catch (err) {
        console.warn(
          '[webrtc] send media-state failed:',
          err.message
        );
      }
    }

    /* ================================================================== */
    /* Media toggles (local side)                                         */
    /* ================================================================== */

    /** @returns {boolean|null} new enabled state, or null if no audio track */
    toggleMic() {
      if (!this.localStream) return null;

      const track = this.localStream.getAudioTracks()[0];
      if (!track) return null;

      track.enabled = !track.enabled;

      this._pendingMediaState.audio = track.enabled;

      this._sendMediaState(
        'audio',
        track.enabled
      );

      this.emit('local-mic-state', {
        enabled: track.enabled,
      });

      return track.enabled;
    }

    /** @returns {boolean|null} new enabled state, or null if no video track */
    toggleCamera() {
      if (!this.localStream) return null;

      const track = this.localStream.getVideoTracks()[0];
      if (!track) return null;

      track.enabled = !track.enabled;

      this._pendingMediaState.video = track.enabled;

      this._sendMediaState(
        'video',
        track.enabled
      );

      this.emit('local-camera-state', {
        enabled: track.enabled,
      });

      return track.enabled;
    }

        /**
     * Trigger an outgoing offer on demand. Used when we deferred the
     * isInitiator decision at construction time — e.g. meeting.js waits for
     * USER_JOINED before deciding who offers.
     *
     * Safe to call multiple times: no-ops if a local offer already exists or
     * the PC isn't in a state that permits an offer.
     */
    async createAndSendOffer() {
      if (!this.pc) throw new Error('PeerSession not started');
      if (this.pc.signalingState === 'closed') throw new Error('PeerSession closed');
      if (this.pc.signalingState !== 'stable') {
        console.warn(
          `[webrtc] createAndSendOffer ignored — signalingState is "${this.pc.signalingState}"`
        );
        return;
      }
      await this._createAndSendOffer();
    }
    /* ================================================================== */
    /* Shutdown                                                           */
    /* ================================================================== */

    /**
     * Tear everything down.
     *
     * 1. Stop local tracks.
     * 2. Close data channel.
     * 3. Close peer connection.
     * 4. Unsubscribe signaling listeners.
     *
     * Does NOT send LEAVE_MEETING.
     */
    close() {
      if (this.state === 'closed') return;

      this.state = 'closed';

      if (this.localStream) {
        for (const track of this.localStream.getTracks()) {
          try {
            track.stop();
          } catch {
            /* ignore */
          }
        }

        this.localStream = null;
      }

      if (this.controlChannel) {
        try {
          this.controlChannel.close();
        } catch {
          /* ignore */
        }

        this.controlChannel = null;
      }

      if (this.pc) {
        try {
          this.pc.close();
        } catch {
          /* ignore */
        }

        this.pc = null;
      }

      for (const unsub of this._unsubs) {
        try {
          unsub();
        } catch {
          /* ignore */
        }
      }

      this._unsubs = [];

      this._pendingRemoteIce = [];
      this._pendingOffer = null;
      this._hasRemoteDescription = false;
    }

    /* ================================================================== */
    /* Debug                                                              */
    /* ================================================================== */

    inspect() {
      return {
        state: this.state,
        isInitiator: this.isInitiator,
        hasLocalStream: !!this.localStream,
        hasRemoteStream: !!this.remoteStream,
        pcState: this.pc
          ? this.pc.connectionState
          : null,
        iceState: this.pc
          ? this.pc.iceConnectionState
          : null,
        signalingState: this.pc
          ? this.pc.signalingState
          : null,
        pendingIce: this._pendingRemoteIce.length,
        hasPendingOffer: !!this._pendingOffer,
        dataChannelState: this.controlChannel
          ? this.controlChannel.readyState
          : null,
        remoteMediaState: {
          ...this.remoteMediaState,
        },
      };
    }
  }

  /* -------------------------------------------------------------------- */
  /* Exports                                                              */
  /* -------------------------------------------------------------------- */

  PeerSession.Emitter = Emitter;
  PeerSession.classifyMediaError = classifyMediaError;
  PeerSession.acquireMedia = acquireMedia;

  return PeerSession;
});