/**
 * ============================================================================
 *  public/js/ui.js — DOM mutations for the meeting room
 * ============================================================================
 *
 *  Exposes `window.ui` with a small, declarative API. Every DOM id lives
 *  here and nowhere else. If Part 6's HTML ever changes, this is the only
 *  file to update.
 *
 *  Conventions:
 *    - showOverlay({...}) renders a full-card state (loading / terminal).
 *    - setXxx() methods are idempotent; safe to call as often as you like.
 *    - Actions accept either an `href` (rendered as <a>) or an `onClick`.
 * ============================================================================
 */
(function (root) {
  'use strict';

  const ICONS = {
    spinner: '<div class="spinner" aria-hidden="true"></div>',
    warning:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>',
    error:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/></svg>',
    success:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><polyline points="22 4 12 14.01 9 11.01"/></svg>',
    clock:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>',
  };

  let els = null;

  function init() {
    els = {
      meetingId:        document.getElementById('meeting-id'),
      timer:            document.getElementById('timer'),
      timerValue:       document.getElementById('timer-value'),
      statusPill:       document.getElementById('status-pill'),
      statusText:       document.getElementById('status-text'),
      remoteVideo:      document.getElementById('remote-video'),
      remotePlaceholder:document.getElementById('remote-placeholder'),
      remoteAvatar:     document.getElementById('remote-avatar'),
      localWrap:        document.getElementById('local-wrap'),
      localVideo:       document.getElementById('local-video'),
      btnMic:           document.getElementById('btn-mic'),
      btnCamera:        document.getElementById('btn-camera'),
      btnLeave:         document.getElementById('btn-leave'),
      btnLeaveLabel:    document.getElementById('btn-leave-label'),
      overlay:          document.getElementById('overlay'),
      overlayIcon:      document.getElementById('overlay-icon'),
      overlayTitle:     document.getElementById('overlay-title'),
      overlayMessage:   document.getElementById('overlay-message'),
      overlayActions:   document.getElementById('overlay-actions'),
    };
    return els;
  }

  /* ---- Overlay ------------------------------------------------------- */

  function showOverlay({ tone = 'info', icon = 'spinner', title = '', message = '', actions = [] } = {}) {
    // tone
    if (tone) els.overlay.dataset.tone = tone;
    else delete els.overlay.dataset.tone;

    // icon
    els.overlayIcon.innerHTML = ICONS[icon] || '';

    // text
    els.overlayTitle.textContent = title;
    els.overlayMessage.textContent = message || '';

    // actions
    els.overlayActions.innerHTML = '';
    for (const action of actions) {
      const { label, onClick, href, variant = 'primary' } = action;
      const el = document.createElement(href ? 'a' : 'button');
      el.className = `btn btn-${variant}`;
      el.textContent = label;
      if (href) {
        el.href = href;
      } else {
        el.type = 'button';
        if (onClick) el.addEventListener('click', onClick);
      }
      els.overlayActions.appendChild(el);
    }

    els.overlay.hidden = false;
  }

  function hideOverlay() {
    els.overlay.hidden = true;
  }

  /* ---- Status pill --------------------------------------------------- */

  function setStatus(state, text) {
    els.statusPill.dataset.state = state;
    els.statusText.textContent = text;
  }

  /* ---- Header -------------------------------------------------------- */

  function setMeetingId(id) {
    els.meetingId.textContent = id || '—';
  }

  /* ---- Timer --------------------------------------------------------- */

  function setTimer(display, { warning = false, critical = false } = {}) {
    els.timerValue.textContent = display;
    els.timer.classList.toggle('timer-urgent', !!warning);
    els.timer.classList.toggle('timer-critical', !!critical);
  }

  /* ---- Buttons ------------------------------------------------------- */

  function _applyToggle(btn, enabled) {
    btn.setAttribute('aria-pressed', String(!!enabled));
    const labelOn = btn.dataset.labelOn;
    const labelOff = btn.dataset.labelOff;
    const ariaOn = btn.dataset.ariaOn;
    const ariaOff = btn.dataset.ariaOff;
    btn.querySelector('.ctrl-label').textContent = enabled ? labelOn : labelOff;
    btn.setAttribute('aria-label', enabled ? ariaOn : ariaOff);
  }

  function setMic(enabled) {
    _applyToggle(els.btnMic, enabled);
  }

  function setCamera(enabled) {
    _applyToggle(els.btnCamera, enabled);
    els.localWrap.classList.toggle('is-camera-off', !enabled);
  }

  function setLeaveLabel(label, ariaLabel) {
    els.btnLeaveLabel.textContent = label;
    els.btnLeave.setAttribute('aria-label', ariaLabel || label);
  }

  /* ---- Video --------------------------------------------------------- */

  function setLocalStream(stream) {
    els.localVideo.srcObject = stream;
  }

  function setRemoteStream(stream) {
    els.remoteVideo.srcObject = stream;
    if (stream) {
      // A peer has arrived — hide the "waiting" placeholder. If their camera
      // is off, setRemoteState('camera-off') will show the avatar on top.
      els.remotePlaceholder.hidden = true;
    }
  }

  /**
   * @param {'waiting'|'connected'|'camera-off'} state
   */
  function setRemoteState(state) {
    els.remotePlaceholder.hidden = state !== 'waiting';
    els.remoteAvatar.hidden = state !== 'camera-off';
  }

  root.ui = {
    init,
    showOverlay,
    hideOverlay,
    setStatus,
    setMeetingId,
    setTimer,
    setMic,
    setCamera,
    setLeaveLabel,
    setLocalStream,
    setRemoteStream,
    setRemoteState,
    ICONS,
  };
})(window);