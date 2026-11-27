'use strict';

/**
 * ============================================================================
 *  public/js/home.js — home / create / join page logic
 * ============================================================================
 *
 *  One file, three pages. Each page declares itself with
 *  <body data-page="home|create|join"> and we dispatch on that.
 *
 *  Shared responsibilities:
 *    - Fetch /api/config once (with a fallback for offline)
 *    - Save host credentials into sessionStorage on meeting creation
 *      (Part 6's meeting.js reads the same key to join as host)
 *    - Copy-to-clipboard with an http://localhost fallback
 *
 *  Per-page responsibilities:
 *    home   -> "Create Meeting" navigation + inline "Join by ID" form
 *    create -> render duration presets, POST /api/meetings, show share link
 *    join   -> "Join by ID" form (used when /join is opened directly)
 * ============================================================================
 */

(() => {
  const page = document.body.dataset.page;

  /* ---------------------------------------------------------------------- */
  /* Shared helpers                                                          */
  /* ---------------------------------------------------------------------- */

  const CONFIG_FALLBACK = {
    meeting: {
      allowedDurations: [5, 10, 30, 60],
      defaultDurationMinutes: 30,
      minDurationMinutes: 1,
      maxDurationMinutes: 240,
    },
  };

  let _configPromise = null;
  function getConfig() {
    if (!_configPromise) {
      _configPromise = fetch('/api/config')
        .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`config ${r.status}`))))
        .catch((err) => {
          console.warn('[home] config fetch failed, using fallback:', err.message);
          return CONFIG_FALLBACK;
        });
    }
    return _configPromise;
  }

  async function copyToClipboard(text) {
    // Modern path: needs a secure context (https:// or http://localhost).
    if (navigator.clipboard && window.isSecureContext) {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch {
        /* fall through */
      }
    }
    // Legacy fallback for http:// non-localhost origins.
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    ta.style.top = '0';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch { /* ignore */ }
    document.body.removeChild(ta);
    return ok;
  }

  /**
   * sessionStorage is deliberately chosen over localStorage:
   *  - tab-scoped, so opening the shared link in a new tab joins as guest
   *  - cleared when the host tab closes (no stale credentials)
   * The host credential is the ONLY thing tying a browser tab to a host role.
   */
  const HOST_KEY = (id) => `p2pmeet:host:${id}`;
  function saveHostCredential(meetingId, hostId) {
    try {
      sessionStorage.setItem(HOST_KEY(meetingId), hostId);
    } catch (err) {
      console.warn('[home] could not save host credential:', err.message);
    }
  }

  function setError(el, message) {
    if (el) el.textContent = message || '';
  }

  function setBusy(btn, busy, busyLabel) {
    if (!btn) return;
    if (busy) {
      btn.dataset.originalLabel = btn.textContent;
      btn.disabled = true;
      btn.textContent = busyLabel || 'Please wait…';
    } else {
      btn.disabled = false;
      if (btn.dataset.originalLabel) btn.textContent = btn.dataset.originalLabel;
    }
  }

  function normalizeMeetingId(raw) {
    return String(raw || '')
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, '')
      .slice(0, 10);
  }

  // Must match the server alphabet in config.js
  // (excludes 0/O/1/I, but we accept them on input to be user-friendly —
  // they simply won't match any existing meeting and the room shows "not found").
  const MEETING_ID_REGEX = /^[A-Z0-9]{10}$/;

  /* ---------------------------------------------------------------------- */
  /* Shared: join-by-ID form                                                */
  /* ---------------------------------------------------------------------- */

  function wireJoinForm({ input, button, errorEl }) {
    if (!input || !button) return;

    input.addEventListener('input', (e) => {
      e.target.value = normalizeMeetingId(e.target.value);
      setError(errorEl, '');
    });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        attempt();
      }
    });
    button.addEventListener('click', attempt);

    function attempt() {
      const id = normalizeMeetingId(input.value);
      if (!MEETING_ID_REGEX.test(id)) {
        setError(errorEl, 'Meeting ID should be 10 letters or numbers.');
        input.focus();
        return;
      }
      // Meeting page performs the real validation (not found / expired / full)
      // *before* asking for camera and microphone permissions.
      location.href = `/meeting/${id}`;
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Home page                                                              */
  /* ---------------------------------------------------------------------- */

  function initHome() {
    const btnCreate = document.querySelector('[data-action="create"]');
    if (btnCreate) {
      btnCreate.addEventListener('click', () => {
        location.href = '/create';
      });
    }

    wireJoinForm({
      input: document.getElementById('input-meeting-id'),
      button: document.getElementById('btn-join'),
      errorEl: document.getElementById('error-text'),
    });
  }

  /* ---------------------------------------------------------------------- */
  /* Create page                                                            */
  /* ---------------------------------------------------------------------- */

  async function initCreate() {
    const formView       = document.getElementById('view-form');
    const successView    = document.getElementById('view-success');
    const durationList   = document.getElementById('duration-options');
    const customWrap     = document.getElementById('custom-duration');
    const customInput    = document.getElementById('custom-minutes');
    const btnCreate      = document.getElementById('btn-create');
    const btnCopy        = document.getElementById('btn-copy');
    const btnEnter       = document.getElementById('btn-enter');
    const errorEl        = document.getElementById('error-text');
    const shareUrlInput  = document.getElementById('share-url');
    const meetingMeta    = document.getElementById('meeting-meta');

    const config = await getConfig();
    const {
      allowedDurations,
      defaultDurationMinutes,
      minDurationMinutes,
      maxDurationMinutes,
    } = config.meeting;

    /* Render preset duration radios + a Custom option ------------------- */
    durationList.innerHTML = '';

    for (const minutes of allowedDurations) {
      const label = document.createElement('label');
      label.className = 'duration-option';

      const radio = document.createElement('input');
      radio.type = 'radio';
      radio.name = 'duration';
      radio.value = String(minutes);
      radio.checked = minutes === defaultDurationMinutes;

      const caption = document.createElement('span');
      caption.className = 'duration-option-label';
      caption.textContent = `${minutes} min`;

      label.appendChild(radio);
      label.appendChild(caption);
      durationList.appendChild(label);
    }

    // Custom option (reveals a number input)
    const customLabel = document.createElement('label');
    customLabel.className = 'duration-option';
    const customRadio = document.createElement('input');
    customRadio.type = 'radio';
    customRadio.name = 'duration';
    customRadio.value = 'custom';
    customRadio.id = 'duration-custom';
    const customCaption = document.createElement('span');
    customCaption.className = 'duration-option-label';
    customCaption.textContent = 'Custom';
    customLabel.appendChild(customRadio);
    customLabel.appendChild(customCaption);
    durationList.appendChild(customLabel);

    customInput.min = String(minDurationMinutes);
    customInput.max = String(maxDurationMinutes);
    customInput.value = String(defaultDurationMinutes);

    durationList.addEventListener('change', () => {
      customWrap.hidden = !customRadio.checked;
      if (customRadio.checked) {
        customInput.focus();
        customInput.select();
      }
      setError(errorEl, '');
    });

    /* Create handler ---------------------------------------------------- */
    btnCreate.addEventListener('click', async () => {
      setError(errorEl, '');

      const selected = durationList.querySelector('input[name="duration"]:checked');
      if (!selected) {
        setError(errorEl, 'Please choose a meeting duration.');
        return;
      }

      let durationMinutes;
      if (selected.value === 'custom') {
        durationMinutes = Number.parseInt(customInput.value, 10);
        if (
          !Number.isInteger(durationMinutes) ||
          durationMinutes < minDurationMinutes ||
          durationMinutes > maxDurationMinutes
        ) {
          setError(
            errorEl,
            `Duration must be between ${minDurationMinutes} and ${maxDurationMinutes} minutes.`
          );
          customInput.focus();
          return;
        }
      } else {
        durationMinutes = Number.parseInt(selected.value, 10);
      }

      setBusy(btnCreate, true, 'Creating meeting…');

      try {
        const res = await fetch('/api/meetings', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ durationMinutes }),
        });
        const data = await res.json();

        if (!res.ok) {
          throw new Error(data.message || `Server responded ${res.status}`);
        }

        saveHostCredential(data.meetingId, data.hostId);
        showSuccess(data);
      } catch (err) {
        setError(errorEl, err.message || 'Failed to create meeting.');
        setBusy(btnCreate, false);
      }
    });

    /* Copy link --------------------------------------------------------- */
    btnCopy.addEventListener('click', async () => {
      const ok = await copyToClipboard(shareUrlInput.value);
      const original = btnCopy.textContent;
      btnCopy.textContent = ok ? 'Copied!' : 'Copy failed';
      btnCopy.disabled = true;
      setTimeout(() => {
        btnCopy.textContent = original;
        btnCopy.disabled = false;
      }, 1500);
    });

    /* Enter meeting (host navigates to room) ---------------------------- */
    btnEnter.addEventListener('click', () => {
      const match = shareUrlInput.value.match(/\/meeting\/([A-Z0-9]+)/);
      const id = match ? match[1] : shareUrlInput.value.split('/').pop();
      location.href = `/meeting/${id}`;
    });

    /* Success render ---------------------------------------------------- */
    function showSuccess(data) {
      formView.hidden = true;
      successView.hidden = false;

      // Build the share URL from window.location.origin so the link works
      // regardless of what PUBLIC_BASE_URL is configured as (dev uses
      // localhost:3000 by default, but the actual port may differ).
      shareUrlInput.value = `${window.location.origin}/meeting/${data.meetingId}`;

      const endsAt = new Date(data.expiresAt);
      const timeLabel = endsAt.toLocaleTimeString([], {
        hour: '2-digit',
        minute: '2-digit',
      });
      meetingMeta.textContent =
        `ID ${data.meetingId} · ends at ${timeLabel} · ${data.durationMinutes} min`;

      // Auto-select the link on focus for one-click copy UX
      shareUrlInput.addEventListener('focus', () => shareUrlInput.select());

      // Move focus to the copy button so keyboard users land on the primary action
      btnCopy.focus();
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Join page                                                              */
  /* ---------------------------------------------------------------------- */

  function initJoin() {
    wireJoinForm({
      input: document.getElementById('input-meeting-id'),
      button: document.getElementById('btn-join'),
      errorEl: document.getElementById('error-text'),
    });
  }

  /* ---------------------------------------------------------------------- */
  /* Dispatch                                                               */
  /* ---------------------------------------------------------------------- */

  const routes = { home: initHome, create: initCreate, join: initJoin };
  const init = routes[page];
  if (!init) return;

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();