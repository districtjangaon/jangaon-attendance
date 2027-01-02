'use strict';
/**
 * App orchestration: screens, login, marking flow, multi-user accounts.
 *
 * At ~190 of 695 AWCs the AWT and AWH share the centre's phone, so this app
 * holds SEVERAL logged-in accounts on one device:
 *   kv 'accounts'  = { userId: { token, user, config } }
 *   kv 'activeUid' = the account currently marking
 * Queue records embed the user id in their idempotency key, so the sync
 * engine always sends each record under its owner's token, whoever is active.
 *
 * Taps from open to marked: IN (1) -> CAPTURE (2). Two.
 */
const App = (() => {
  const $ = id => document.getElementById(id);
  const screens = ['screen-login', 'screen-home', 'screen-users', 'screen-camera',
    'screen-success', 'screen-history', 'screen-menu', 'screen-leave', 'screen-dash',
    'screen-report', 'screen-welcome'];

  let accounts = {};    // uid -> { token, user, config }
  let activeUid = null;
  let places = [];      // district gazetteer: every AWC's name + coords
  let loginSel = null;  // userId chosen in the who-am-I picker
  let geoPromise = null;
  let geoResult = null;
  let markType = null;
  let camMode = 'mark';   // 'mark' | 'rpt-child'|'rpt-preg'|'rpt-others'|'rpt-meal' | 'lvcert'
  let rptPhotos = { child: null, preg: null, others: null, meal: null, geo: null };
  let rptCamFail = {}; // kinds the camera could not photograph (broken/denied)
  let lvCertBlob = null; // photographed government medical certificate (SICK only)

  const active = () => (activeUid && accounts[activeUid]) || null;

  /** Busy state for slow actions: disables the button, swaps its label and
   *  shows a spinner — Apps Script calls can take several seconds cold. */
  function setBusy(id, on, label) {
    const b = $(id);
    if (on) {
      b.dataset.txt = b.textContent;
      if (label) b.textContent = label;
      b.classList.add('busy');
      b.disabled = true;
    } else {
      if (b.dataset.txt) b.textContent = b.dataset.txt;
      b.classList.remove('busy');
      b.disabled = false;
    }
  }

  const NAV_MAP = {
    'screen-home': 'nav-home', 'screen-report': 'nav-report',
    'screen-history': 'nav-history', 'screen-users': 'nav-users',
    'screen-dash': 'nav-dash', 'screen-menu': 'nav-menu'
  };

  function show(id) {
    screens.forEach(s => { $(s).hidden = (s !== id); });
    $('btn-menu').hidden = (id === 'screen-login');
    // The sticky nav goes static over the camera: a frozen header above the
    // capture flow caused real trouble in the field.
    document.body.classList.toggle('cam', id === 'screen-camera');
    // the notice gate stands over every screen but the camera and the success
    // card: marking attendance is the cure and is never blocked
    if (ntcGateOpen) $('ntc-gate').hidden = ['screen-camera', 'screen-success', 'screen-login'].indexOf(id) >= 0;
    // Bottom nav: hidden on login/welcome and during full-attention flows
    // (camera, success); Report is the Teacher's duty, Stats is admin-only.
    const acc = active();
    const nav = $('bottom-nav');
    nav.hidden = !acc ||
      ['screen-login', 'screen-welcome', 'screen-camera', 'screen-success'].indexOf(id) >= 0;
    if (!nav.hidden) {
      $('nav-report').hidden = ['AWT', 'AWH'].indexOf(acc.user.cadre) < 0;
      $('nav-dash').hidden = acc.user.role !== 'ADMIN' && acc.user.role !== 'SUPERVISOR';
      Object.keys(NAV_MAP).forEach(s => $(NAV_MAP[s]).classList.toggle('sel', s === id));
    }
  }

  function localIso() {
    const d = new Date(), p = n => String(n).padStart(2, '0');
    const off = -d.getTimezoneOffset(), sign = off >= 0 ? '+' : '-', a = Math.abs(off);
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) +
      'T' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds()) +
      sign + p(Math.floor(a / 60)) + ':' + p(a % 60);
  }
  const todayCompact = () => localIso().slice(0, 10).replace(/-/g, '');

  async function deviceId() {
    let id = await DB.kvGet('deviceId');
    if (!id) {
      id = (crypto.randomUUID && crypto.randomUUID()) ||
        'd-' + Date.now() + '-' + Math.random().toString(36).slice(2, 10);
      await DB.kvSet('deviceId', id);
    }
    return id;
  }

  async function saveAccounts() {
    await DB.kvSet('accounts', accounts);
    await DB.kvSet('activeUid', activeUid);
  }

  /**
   * District gazetteer (summary/places.json, published by the backend):
   * lets the photo stamp always carry a PLACE NAME, never raw coordinates.
   * Cached in IndexedDB for offline days; refreshed weekly.
   */
  async function loadPlaces() {
    const cached = await DB.kvGet('places');
    if (cached) places = cached.list || [];
    if (cached && Date.now() - cached.at < 7 * 86400000) return;
    try {
      const res = await fetch('../summary/places.json?t=' + Date.now());
      if (!res.ok) return;
      const j = await res.json();
      places = Object.keys(j.awcs || {}).map(id =>
        ({ name: j.awcs[id].n, lat: j.awcs[id].lat, lng: j.awcs[id].lng }));
      await DB.kvSet('places', { at: Date.now(), list: places });
    } catch (e) { /* offline: keep the cached copy */ }
  }

  const fmtDist = d => d >= 1000 ? (d / 1000).toFixed(1) + ' km' : Math.round(d) + ' m';

  /** Human place line for the stamp: own AWC, else nearest known centre. */
  function placeLine(g, cfg) {
    if (!g) return 'GPS UNAVAILABLE';
    let best = null, bestD = Infinity, isNear = false;
    for (const l of ((cfg && cfg.locations) || [])) {
      if (l.lat == null || l.lng == null) continue;
      const d = Geo.distM(g.lat, g.lng, l.lat, l.lng);
      if (d < bestD) { bestD = d; best = l; }
    }
    if (!best) {
      for (const p of places) {
        const d = Geo.distM(g.lat, g.lng, p.lat, p.lng);
        if (d < bestD) { bestD = d; best = p; }
      }
      isNear = true;
    }
    return best
      ? (isNear ? 'Near ' : '') + best.name.slice(0, 26) + ' · ' + fmtDist(bestD)
      : g.lat.toFixed(5) + ',' + g.lng.toFixed(5); // empty gazetteer: last resort
  }

  /**
   * The build this handset is actually running, read from the footer tag the
   * build stamps. Exposed globally so the sync worker records it against every
   * mark and report.
   */
  function readBuild() {
    const el = document.querySelector('.build-tag');
    const m = (el ? el.textContent : '').match(/v[\d.]+-\d{8}-\d{4}/);
    return m ? m[0] : '';
  }

  /** Build stamps compare as one integer: v5.20-20260825-1859 -> 202608251859. */
  function buildStamp(v) {
    const m = String(v || '').match(/(\d{8})-(\d{4})/);
    return m ? Number(m[1] + m[2]) : 0;
  }

  /**
   * The district requires a newer build than this one: throw away the cached
   * shell and reload, so the worker is on the current version before her next
   * mark.
   *
   * Caches and the service worker only. IndexedDB is never touched - it holds
   * queued marks that have not reached the server, and losing those to an
   * upgrade would be far worse than running an old build.
   */
  async function forceUpdate(required) {
    // One attempt per session. If the reload comes back still behind - the
    // required build is not published yet, or Pages has not caught up - say so
    // rather than reloading forever.
    if (sessionStorage.getItem('forcedUpdate')) {
      $('home-msg') && ($('home-msg').textContent =
        'This app needs updating to ' + required + ' but the update has not arrived yet. ' +
        'Marks are still being saved. Try again in a few minutes.');
      return;
    }
    sessionStorage.setItem('forcedUpdate', required);
    try {
      if (window.caches) {
        const keys = await caches.keys();
        await Promise.all(keys.map(k => caches.delete(k)));
      }
      if (navigator.serviceWorker) {
        const regs = await navigator.serviceWorker.getRegistrations();
        await Promise.all(regs.map(r => r.unregister()));
      }
    } catch (e) { /* fall through to the reload regardless */ }
    location.reload();
  }

  /** Compare our build against what the server requires. */
  function enforceVersion(cfg) {
    if (!cfg || !cfg.minAppBuild) return;
    const mine = buildStamp(window.APP_BUILD);
    const need = buildStamp(cfg.minAppBuild);
    if (!need || !mine || mine >= need) {
      sessionStorage.removeItem('forcedUpdate');
      return;
    }
    forceUpdate(cfg.minAppBuild);
  }

  /**
   * Never let a screen fail in silence.
   *
   * A button whose handler throws does nothing at all: no message, no busy
   * state, no error the worker can report. Between 29 Aug and 1 Sep 2026 a
   * single dangling function name in the report form did exactly that — she
   * filled the whole return, pressed SUBMIT, and the app sat there. Nobody
   * could describe the failure because there was nothing to describe, and
   * because the OUT mark is gated on the report, ~400 Teachers a day were
   * locked out of closing their day as well.
   *
   * So an unexpected error now SAYS SO, on the screen she is looking at, and
   * name the build so the district office can act on the report. This does
   * not make the app correct; it makes it honest about being wrong.
   */
  function installCrashSurface() {
    const say = (what) => {
      // SERVICE NOT FOUND is those three words and nothing else: with every
      // message box out of the layout, the fallback below would be an alert.
      if (document.body.classList.contains('svc-locked')) return;
      const box = ['rpt-msg', 'cam-msg', 'login-msg', 'home-msg']
        .map(id => $(id)).find(el => el && el.offsetParent !== null);
      const text = 'Something in the app failed (' + String(what).slice(0, 120) +
        '). Nothing you typed was lost. Tell the district office this build: ' +
        (window.APP_BUILD || '?') + '.';
      if (box) box.textContent = text; else alert(text);
    };
    window.addEventListener('unhandledrejection', e => {
      say((e.reason && e.reason.message) || e.reason);
    });
    window.addEventListener('error', e => { say(e.message); });
  }

  // ---------- service not found (district halt) ----------
  // The app is LOCKED unless the server has said the service is running.
  // index.html ships <body class="svc-locked">; under that class the
  // stylesheet renders three words - SERVICE NOT FOUND - and nothing else: no
  // sign-in screen, no menu, no footer. Every reply that carries `halted`
  // reaches here through Api.post. "Running" is remembered in kv (svcLive) so
  // that a running service still opens with no network, and so the service
  // worker - which reads the same store - raises no reminder without it.
  //
  // A halted answer also signs every account on this phone out (district
  // instruction 2027-01-02). The queue and the history are not touched: a
  // record that was never sent stays on the phone, and goes up after the next
  // sign-in if the service ever runs again (Sync skips an owner who is signed
  // out; it does not drop her records).
  let svcCheckedAt = 0;
  let svcHeard = false;      // the server has answered, one way or the other
  let bootSettled = false;   // init() has finished, cleanly or not
  let haltPending = false;   // a halted answer arrived before it had

  function svcLocked() { return document.body.classList.contains('svc-locked'); }

  function lockService(on) {
    if (on && !svcLocked()) Camera.stop(); // never leave the camera running under it
    document.body.classList.toggle('svc-locked', on);
  }

  async function haltSignOut() {
    // init() reads the accounts in several awaited steps; signing out between
    // two of them would leave it holding a half-read state. Wait for it.
    if (!bootSettled) { haltPending = true; return; }
    const stored = await DB.kvGet('accounts') || {};
    if (!Object.keys(stored).length && !Object.keys(accounts).length) return;
    accounts = {};
    activeUid = null;
    await saveAccounts();
    resetLogin();
    show('screen-login');
  }

  function onServiceState(halted) {
    svcHeard = true;
    lockService(halted);
    if (halted) {
      DB.kvDel('svcLive').catch(() => {});
      haltSignOut().catch(() => {});
    } else {
      DB.kvSet('svcLive', { at: Date.now() }).catch(() => {});
    }
  }

  function checkService() {
    // While locked, ask on every return to the app and every time the network
    // comes back; otherwise at most once in ten minutes. ping reads one script
    // property and touches no sheet.
    if (!svcLocked() && Date.now() - svcCheckedAt < 10 * 60 * 1000) return;
    svcCheckedAt = Date.now();
    Api.post({ action: 'ping' }).catch(() => {});
  }

  async function watchService() {
    if (window.APP_CONFIG.DEMO) { lockService(false); return; } // no server, so no halt
    window.addEventListener('svc-state', e => { onServiceState(!!(e.detail || {}).halted); });
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) checkService();
    });
    window.addEventListener('online', checkService);
    checkService();
    try {
      // the phone's own record opens a running service without the network;
      // once the server has spoken, its word stands and this is ignored
      const live = await DB.kvGet('svcLive');
      if (live && !svcHeard) lockService(false);
    } catch (e) { /* no store: stay locked until the server answers */ }
  }

  /** init() is over, cleanly or not: act on a halted answer that was held back. */
  function bootDone() {
    bootSettled = true;
    if (haltPending) haltSignOut().catch(() => {});
  }

  // ---------- init ----------
  async function init() {
    window.APP_BUILD = readBuild();
    installCrashSurface();
    watchService(); // district halt: locked on SERVICE NOT FOUND unless the server says running
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('sw.js').catch(() => {});
      // A new version activated: reload to run it — but never mid-capture,
      // and never while records are being sent.
      navigator.serviceWorker.addEventListener('message', e => {
        if (e.data && e.data.type === 'sw-updated' &&
            $('screen-camera').hidden && !Sync.isSyncing()) {
          location.reload();
        }
      });
    }
    Sync.init();
    // Ask Android to protect our storage (queue, logins) from the storage
    // cleaners common on government devices. Retried every boot: the grant
    // often only comes once the app is installed and used a few times.
    if (navigator.storage && navigator.storage.persist) {
      navigator.storage.persisted()
        .then(p => { if (!p) return navigator.storage.persist(); })
        .catch(() => {});
    }
    window.addEventListener('online', renderStatus);
    window.addEventListener('offline', renderStatus);
    buildStockTable();
    bindEvents();
    setInterval(() => { if (!$('screen-home').hidden) updateClock(); }, 20000);
    // Nudge the service worker NOW, on every return to the foreground, and
    // every 15 minutes while the app stays open. reminderCheck's own 2-hour
    // throttle decides whether anything actually fires.
    //
    // On open matters most. Background reminders ride on Periodic Background
    // Sync, which exists only for an installed PWA in Chrome — 415 of 1,082
    // devices. For the other 659 the app being opened is the ONLY moment a
    // reminder can be raised at all, and the old code waited 15 minutes for
    // its first nudge, by which time she had marked and closed the app.
    nudgeReminders();
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) nudgeReminders();
    });
    setInterval(nudgeReminders, 15 * 60 * 1000);

    accounts = await DB.kvGet('accounts') || {};
    if ('Notification' in window && Notification.permission === 'granted') {
      registerPeriodicReminder();
    }
    activeUid = await DB.kvGet('activeUid') || null;
    loadPlaces(); // async; stamp falls back gracefully until it arrives
    if (activeUid && !accounts[activeUid]) activeUid = Object.keys(accounts)[0] || null;
    if (active()) {
      await goHome();
      Sync.schedule('startup');
      pingAppMode(); // fire-and-forget daily installed-vs-browser telemetry
      sendSeenPing(); // one per person per day; never attendance, never blocking
    } else {
      resetLogin();
      show('screen-login');
    }
  }

  /** Sunlight / Larger text switches on the Menu. The <html> attribute is
   *  what the stylesheet reads; the head script applies the saved choice
   *  before first paint so the preference never flashes. */
  function bindPrefs() {
    ['sun', 'big'].forEach(k => {
      const el = $('pref-' + k);
      const root = document.documentElement;
      el.setAttribute('aria-checked', root.getAttribute('data-' + k) === '1' ? 'true' : 'false');
      const flip = () => {
        const on = el.getAttribute('aria-checked') !== 'true';
        el.setAttribute('aria-checked', on ? 'true' : 'false');
        root.setAttribute('data-' + k, on ? '1' : '0');
        let p = {};
        try { p = JSON.parse(localStorage.getItem('prefs') || '{}'); } catch (e) { /* fresh */ }
        p[k] = on;
        try { localStorage.setItem('prefs', JSON.stringify(p)); } catch (e) { /* lasts this session only */ }
      };
      el.onclick = flip;
      el.onkeydown = e => { if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); flip(); } };
    });
  }

  function bindEvents() {
    $('days-card').addEventListener('click', e => {
      const b = e.target.closest('.d');
      if (!b || !b.dataset.say) return;
      $('days-card').querySelectorAll('.d.sel').forEach(x => x.classList.remove('sel'));
      b.classList.add('sel');
      $('days-card').querySelector('.say').innerHTML = '<b>' + escH(b.dataset.say.split(': ')[0]) + '</b>: ' + escH(b.dataset.say.split(': ').slice(1).join(': '));
    });
    bindPrefs();
    $('btn-login').onclick = doLogin;
    ['in-phone', 'in-pin', 'in-newpin2'].forEach(id => {
      $(id).addEventListener('keydown', e => { if (e.key === 'Enter') doLogin(); });
    });
    $('btn-mark').onclick = () => startMark();
    $('btn-ntc-mark').onclick = () => { $('ntc-gate').hidden = true; startMark(); };
    $('btn-capture').onclick = doCapture;
    $('btn-cam-cancel').onclick = () => {
      Camera.stop();
      Geo.stop();   // a live watch left running drains the battery all day
      if (camMode === 'mark') goHome();
      else if (camMode === 'lvcert') show('screen-leave');
      else openReport();
    };
    $('btn-cam-flip').onclick = async () => {
      try {
        await Camera.flip($('cam-video'));
        $('cam-video').classList.toggle('rear', Camera.facing() !== 'user');
      } catch (e) {
        $('cam-msg').textContent = 'Could not switch camera on this phone.';
      }
    };
    $('btn-syncnow').onclick = () => { Sync.schedule('manual'); };
    $('btn-history').onclick = showHistory;
    $('btn-history-back').onclick = goHome;
    $('btn-users').onclick = showUsers;
    $('btn-users-back').onclick = goHome;
    $('btn-adduser').onclick = () => {
      resetLogin();
      // Offer the centre's own roster before asking for a number at all.
      loadCentreUsers(active());
      show('screen-login');
    };
    $('btn-menu').onclick = showMenu;
    $('btn-menu-back').onclick = goHome;
    $('btn-logout').onclick = doLogout;
    $('btn-demo-reset').onclick = demoReset;
    $('btn-leave').onclick = showLeave;
    $('btn-leave-back').onclick = goHome;
    $('btn-leave-submit').onclick = submitLeave;
    $('lv-type').onchange = () => {
      const t = $('lv-type').value;
      $('lv-dates').hidden = t === 'OPTIONAL';
      $('lv-opt-block').hidden = t !== 'OPTIONAL';
      $('lv-med-block').hidden = t !== 'SICK';
    };
    $('btn-lv-cert-photo').onclick = () => {
      camMode = 'lvcert';
      // A certificate is a document on a table, not a selfie — rear camera.
      openCamera('Medical certificate — photograph the whole page', 'environment');
    };
    $('btn-test-reset').onclick = testReset;
    $('btn-refresh-app').onclick = refreshApp;
    $('btn-notif').onclick = enableReminders;
    $('btn-dash').onclick = () => { show('screen-dash'); renderDash(); };
    $('btn-dash-refresh').onclick = renderDash;
    $('btn-dash-back').onclick = goHome;
    $('report-chip').onclick = openReport;
    $('btn-rp-back').onclick = goHome;
    $('nav-home').onclick = goHome;
    $('nav-report').onclick = openReport;
    $('nav-history').onclick = showHistory;
    $('nav-users').onclick = showUsers;
    $('nav-dash').onclick = () => { show('screen-dash'); renderDash(); };
    $('nav-menu').onclick = showMenu;
    $('btn-install').onclick = async () => {
      if (!installPrompt) return;
      installPrompt.prompt();
      await installPrompt.userChoice;
      installPrompt = null;
      $('btn-install').hidden = true;
    };
    $('btn-rp-photo-child').onclick = () => openRptCamera('child');
    $('btn-rp-photo-preg').onclick = () => openRptCamera('preg');
    $('btn-rp-photo-others').onclick = () => openRptCamera('others');
    $('btn-rp-photo-meal').onclick = () => openRptCamera('meal');
    $('btn-rp-submit').onclick = submitReport;
    $('btn-devreq').onclick = requestDeviceApproval;
    // Typing a number is an explicit choice of the other path.
    $('in-phone').addEventListener('input', () => {
      if (!centreSel) return;
      centreSel = null;
      $('login-msg').textContent = '';
      loadCentreUsers(active());
    });
  }

  /** Header ↻: check for a new version and reload — works on every screen. */
  async function refreshApp() {
    $('btn-refresh-app').classList.add('spinning');
    try {
      if ('serviceWorker' in navigator) {
        const reg = await navigator.serviceWorker.getRegistration();
        if (reg) await reg.update(); // if a new version installs, sw-updated
      }                              // will reload us; otherwise reload below
    } catch (e) { /* offline: plain reload still shows cached app */ }
    setTimeout(() => location.reload(), 800);
  }

  /** ADMIN only: wipe own marks for today (server + this phone) to re-test. */
  async function testReset() {
    const acc = active();
    if (!acc || acc.user.role !== 'ADMIN') return;
    if (!confirm('Delete YOUR OWN marks for today (server + this phone) so you can mark again? ' +
      'Only works for admin accounts.')) return;
    try {
      const res = await Api.post({ action: 'testReset', token: acc.token });
      if (!res.ok) { alert('Failed: ' + res.code); return; }
      const t = todayCompact();
      for (const store of ['queue', 'history']) {
        for (const type of ['IN', 'OUT']) {
          await DB.del(store, activeUid + '_' + t + '_' + type);
        }
      }
      alert('Cleared ' + res.removed + ' server record(s). You can mark IN again.');
      await goHome();
    } catch (e) {
      alert('Needs internet.');
    }
  }

  /**
   * The seen ping: one row per person per working day, sent when the app is
   * opened. It is NEVER attendance and the console never draws it as such —
   * it exists so an unmarked person's pin can say "app opened here at 09:14
   * today" instead of showing a fix from last week. Fire-and-forget: it must
   * never delay, block or fail a mark.
   */
  async function sendSeenPing() {
    const acc = active();
    if (!acc || !navigator.onLine || window.APP_CONFIG.DEMO) return;
    const today = localIso().slice(0, 10);
    const key = 'seenPing_' + acc.user.id;
    try { if (localStorage.getItem(key) === today) return; } catch (e) { /* private mode */ }
    const fix = await Geo.once(12000);
    if (!fix) return;                      // no fix, no ping — nothing invented
    try {
      const res = await Api.post({ action: 'seenPing', token: acc.token,
        lat: Number(fix.lat.toFixed(6)), lng: Number(fix.lng.toFixed(6)),
        acc: Math.round(fix.accuracy), at: localIso() });
      if (res && res.ok) {
        try { localStorage.setItem(key, today); } catch (e) { /* private mode */ }
      }
    } catch (e) { /* offline or slow: tomorrow's ping is just as good */ }
  }

  // ---------- leave ----------
  // The four leave types the district recognises (order matches the picker).
  const LEAVE_LABELS = { CASUAL: 'Casual', EARNED: 'Earned',
    OPTIONAL: 'Optional', SICK: 'Medical' };
  const leaveLabel = t => LEAVE_LABELS[t] || t;

  async function showLeave() {
    if (!navigator.onLine && !window.APP_CONFIG.DEMO) {
      alert('Leave application needs internet. Marks work offline, leave requests do not.');
      return;
    }
    $('leave-msg').textContent = '';
    // Fresh form every time: a certificate photographed for an abandoned
    // application must never attach itself to the next one.
    lvCertBlob = null;
    $('lv-type').value = 'CASUAL';
    $('lv-type').onchange();
    $('lv-med-inst').value = '';
    $('lv-med-cert').value = '';
    updateCertButton();
    show('screen-leave');
    await renderMyLeaves();
  }

  /** Capture handler for camMode 'lvcert' — the government medical certificate. */
  async function captureLeaveCert(acc) {
    setBusy('btn-capture', true, 'Saving…');
    try {
      const video = $('cam-video');
      if (video.srcObject && video.srcObject.active && video.videoWidth > 0) {
        const stamp = [
          localIso().slice(0, 16).replace('T', ' '),
          'MEDICAL CERTIFICATE — ' + acc.user.name.slice(0, 28)
        ];
        lvCertBlob = await Camera.captureDoc(video, stamp,
          (acc.config && acc.config.docMaxKB) || 120);
      }
      Camera.stop();
      show('screen-leave');
      updateCertButton();
      $('leave-msg').textContent = lvCertBlob
        ? '' : 'Camera not available — medical leave cannot be submitted without the certificate photo.';
    } finally {
      setBusy('btn-capture', false);
    }
  }

  function updateCertButton() {
    const b = $('btn-lv-cert-photo');
    b.textContent = lvCertBlob
      ? '✓ Certificate photographed — tap to retake'
      : '📷 Photograph the medical certificate';
    b.classList.toggle('taken', !!lvCertBlob);
  }

  function blobToB64(blob) {
    return new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(String(fr.result).split(',')[1]);
      fr.onerror = () => reject(fr.error);
      fr.readAsDataURL(blob);
    });
  }

  async function renderMyLeaves() {
    const list = $('leave-list');
    try {
      const res = await Api.post({ action: 'myLeaves', token: active().token });
      if (!res.ok) { list.innerHTML = '<li>Could not load (' + res.code + ').</li>'; return; }
      renderLeaveBal(res.balances);
      fillOptDays(res.optionalDays);
      if (!res.leaves.length) { list.innerHTML = '<li>No leave applications yet.</li>'; return; }
      list.innerHTML = '';
      res.leaves.forEach(l => {
        const li = document.createElement('li');
        // Who decided it. Applications settled before the approver was
        // recorded say nothing rather than naming whoever holds the post now.
        const by = l.status === 'PENDING' ? ''
          : l.by === 'AUTO' ? ' · auto'
            : l.byName ? ' · by ' + l.byName : '';
        li.innerHTML = '<span class="tag">' + leaveLabel(l.type) + '</span><span>' +
          l.from + (l.to !== l.from ? ' → ' + l.to : '') +
          (l.mp ? ' 📄' : '') + '</span>' +
          '<span class="' + (l.status === 'APPROVED' ? 'sync' : l.status === 'REJECTED' ? 'pend' : '') + '">' +
          (l.status === 'SUPERSEDED' ? 'DUPLICATE — IGNORED' : l.status) + by + '</span>';
        list.appendChild(li);
      });
    } catch (e) {
      list.innerHTML = '<li>No connection.</li>';
    }
  }

  /** Balance chips above the form: CL, EL, optional left + medical used. */
  function renderLeaveBal(b) {
    const box = $('lv-bal');
    if (!b) { box.hidden = true; return; }
    box.hidden = false;
    box.innerHTML =
      '<span class="bal-chip">Casual <b>' + b.casual.left + '</b> of ' + b.casual.ent + ' left</span>' +
      '<span class="bal-chip">Earned <b>' + b.earned.left + '</b> of ' + b.earned.ent + ' left</span>' +
      (b.optional ? '<span class="bal-chip">Optional <b>' + b.optional.left + '</b> of ' +
        b.optional.ent + ' left</span>' : '') +
      '<span class="bal-chip">Medical <b>' + b.medical.used + '</b> used (no yearly limit)</span>';
  }

  /** Optional-holiday picker: only listed dates, recent past ≤31 d + future. */
  function fillOptDays(days) {
    const sel = $('lv-opt');
    const cutoff = new Date(Date.now() - 31 * 86400000).toISOString().slice(0, 10);
    const opts = (days || []).filter(o => o.d >= cutoff);
    sel.innerHTML = '<option value="">— choose the occasion —</option>' +
      opts.map(o => '<option value="' + o.d + '">' +
        o.d.slice(8, 10) + '-' + o.d.slice(5, 7) + ' · ' + o.n + '</option>').join('');
  }

  // Idempotency key for the application being filled in. It survives a failed
  // send, so a retry after a lost response is recognised as the SAME
  // application instead of becoming a second one; it is dropped as soon as the
  // server has answered, because the next application is a different one.
  let lvKey = '';

  async function submitLeave() {
    const msg = $('leave-msg');
    msg.textContent = '';
    const type = $('lv-type').value;
    let from, to;
    if (type === 'OPTIONAL') {
      from = to = $('lv-opt').value;
      if (!from) { msg.textContent = 'Choose the occasion from the list.'; return; }
    } else {
      from = $('lv-from').value;
      to = $('lv-to').value || $('lv-from').value;
      if (!from) { msg.textContent = 'Pick the from-date.'; return; }
    }
    // The reason is compulsory. Checked here as well as on the server so a
    // worker on a weak network is not made to wait for a round trip to be
    // told about an empty box.
    const reason = $('lv-reason').value.trim();
    if (reason.length < 3) {
      msg.textContent = 'Write the reason for the leave - it cannot be left blank.';
      $('lv-reason').focus();
      return;
    }
    // Medical leave has no yearly ceiling but is capped at 15 days in one
    // application. Checked here as well as on the server so a long spell is
    // not typed out and sent before the worker is told to split it.
    const spanDays = Math.round((new Date(to) - new Date(from)) / 86400000) + 1;
    if (type === 'SICK' && spanDays > 15) {
      msg.textContent = 'Medical leave cannot be more than 15 days in one application. ' +
        'Apply again for the remaining days.';
      return;
    }
    // Medical leave: the government certificate is part of the application,
    // so all three pieces are checked here before a round trip is spent.
    if (!lvKey) {
      lvKey = (crypto.randomUUID && crypto.randomUUID()) ||
        'lv-' + Date.now() + '-' + Math.random().toString(36).slice(2, 10);
    }
    const payload = {
      action: 'leaveApply', token: active().token,
      from: from, to: to, type: type, reason: reason, clientKey: lvKey
    };
    if (type === 'SICK') {
      const inst = $('lv-med-inst').value.trim();
      const cert = $('lv-med-cert').value.trim();
      if (!inst) { msg.textContent = 'Enter the Government hospital / PHC / CHC that issued the certificate.'; return; }
      if (!cert) { msg.textContent = 'Enter the certificate number.'; return; }
      if (!lvCertBlob) { msg.textContent = 'Photograph the medical certificate — medical leave is not accepted without it.'; return; }
      payload.medInstitution = inst;
      payload.medCertNo = cert;
      payload.medPhotoB64 = await blobToB64(lvCertBlob);
    }
    $('btn-leave-submit').disabled = true;
    try {
      const res = await Api.post(payload);
      // Answered either way, so the next application starts a new key. Only a
      // send that never got an answer keeps the old one.
      lvKey = '';
      if (res.ok) {
        msg.textContent = res.duplicate
          ? 'This leave was already sent — it has not been submitted twice.'
          : res.status === 'APPROVED'
            ? 'Leave recorded and approved.'
            : 'Sent to the Collector for approval — you will see the decision here.';
        $('lv-from').value = ''; $('lv-to').value = ''; $('lv-reason').value = '';
        $('lv-med-inst').value = ''; $('lv-med-cert').value = '';
        lvCertBlob = null;
        updateCertButton();
        renderLeaveBal(res.balances);
        await renderMyLeaves();
      } else {
        msg.textContent = res.code === 'NO_BALANCE'
          ? 'Not enough ' + (res.type === 'CASUAL' ? 'casual leave'
              : res.type === 'OPTIONAL' ? 'optional holiday' : 'earned leave') +
            ' balance — only ' + res.left + ' day(s) left this year.'
          : {
            FROM_AFTER_TO: 'From-date is after to-date.',
            TOO_LONG: res.type === 'SICK'
              ? 'Medical leave cannot be more than ' + (res.maxDays || 15) +
                ' days in one application. Apply again for the remaining days.'
              : 'Maximum ' + (res.maxDays || 31) + ' days in one application.',
            TOO_OLD: 'That period is too far in the past (limit ' +
              (res.maxBackDays || 31) + ' days).',
            OVERLAPS_EXISTING: 'You already have a leave covering those dates.',
            OPT_SINGLE_DAY: 'Optional holiday is one single day.',
            BAD_OPT_DATE: 'That date is not on the optional-holiday list.',
            BAD_TYPE: 'Choose one of the four leave types.',
            REASON_REQUIRED: 'Write the reason for the leave - it cannot be left blank.',
            MED_INSTITUTION_REQUIRED: 'Enter the Government institution that issued the certificate.',
            MED_CERT_NO_REQUIRED: 'Enter the certificate number.',
            MED_PHOTO_REQUIRED: 'Photograph the medical certificate before submitting.',
            MED_UPLOAD_FAILED: 'The certificate photo could not be uploaded — try again on a better network.',
            BAD_DATE: 'Pick valid dates.'
          }[res.code] || ('Failed (' + res.code + ').');
      }
    } catch (e) {
      msg.textContent = 'No connection — try again with internet.';
    } finally {
      $('btn-leave-submit').disabled = false;
    }
  }

  /** DEMO only: wipe everything on this device and start over. */
  async function demoReset() {
    if (!window.APP_CONFIG.DEMO) return;
    if (!confirm('Delete ALL demo data on this device (accounts, marks, queue) and start fresh?')) return;
    accounts = {};
    activeUid = null;
    await Promise.all([
      DB.kvDel('accounts'), DB.kvDel('activeUid'), DB.kvDel('lastSync')
    ]);
    const wipe = store => DB.all(store).then(rows =>
      Promise.all(rows.map(r => DB.del(store, r.key))));
    await Promise.all([wipe('queue'), wipe('history')]);
    location.reload();
  }

  // ---------- login ----------
  function resetLogin() {
    centreSel = null;
    if ($('centre-block')) $('centre-block').hidden = true;
    devReqCtx = null;
    if ($('btn-devreq')) $('btn-devreq').hidden = true;
    loginSel = null;
    $('whoami-block').hidden = true;
    $('whoami-list').innerHTML = '';
    $('newpin-block').hidden = true;
    $('pin-block').hidden = true; // shown only when the server asks for a PIN
    $('in-pin').value = '';
    $('in-newpin').value = '';
    $('in-newpin2').value = '';
    $('login-msg').textContent = '';
  }

  /**
   * The colleague chosen from the centre picker, and the session used to
   * vouch for her. Held only until she signs in or leaves the screen.
   */
  let centreSel = null;

  /**
   * Ask the server who else works at this centre. Names and cadre only; the
   * server never returns a colleague's phone number, and scopes the answer to
   * the signed-in worker's own centre.
   */
  async function loadCentreUsers(acc) {
    const block = $('centre-block');
    if (!block) return;
    block.hidden = true;
    if (!acc) return;
    try {
      const res = await Api.post({ action: 'centreUsers', token: acc.token });
      if (!res || !res.ok || !res.users || !res.users.length) return;
      const list = $('centre-list');
      list.innerHTML = '';
      res.users.forEach(u => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'whoami-btn';
        b.innerHTML = '<b>' + u.name + '</b><span>' +
          (u.cadre === 'AWT' ? 'Teacher (AWT)' : u.cadre === 'AWH' ? 'Helper (AWH)' : u.cadre) +
          (u.registered ? '' : ' \u00b7 first time \u2014 she chooses her PIN now') + '</span>';
        b.onclick = () => pickCentreUser(acc, u);
        list.appendChild(b);
      });
      block.hidden = false;
    } catch (e) { /* offline: the number path below still works */ }
  }

  function pickCentreUser(acc, u) {
    centreSel = { vouch: acc, user: u };
    $('centre-block').hidden = true;
    $('whoami-block').hidden = true;
    $('login-msg').textContent = u.name + ' \u2014 ' +
      (u.registered ? 'enter her 4-digit PIN.' : 'first login: she chooses her PIN below.');
    $('pin-block').hidden = !u.registered;
    $('newpin-block').hidden = u.registered;
    $('in-pin').value = '';
    $('in-newpin').value = '';
    $('in-newpin2').value = '';
    (u.registered ? $('in-pin') : $('in-newpin')).focus();
  }

  /**
   * Sign the chosen colleague in without a phone number. Vouched for by the
   * session already on this handset; her own PIN is still required, and the
   * server applies the same lockout and the same device rules as any login.
   */
  async function doCentreLogin() {
    const msg = $('login-msg');
    const u = centreSel.user;
    const body = { action: 'centreLogin', token: centreSel.vouch.token,
      userId: u.id, deviceId: await deviceId() };
    if (!$('newpin-block').hidden) {
      const p1 = $('in-newpin').value.trim(), p2 = $('in-newpin2').value.trim();
      if (!/^\d{4}$/.test(p1)) { msg.textContent = 'PIN must be exactly 4 digits.'; return; }
      if (p1 !== p2) { msg.textContent = 'The two PINs do not match.'; return; }
      body.newPin = p1;
    } else {
      const pin = $('in-pin').value.trim();
      if (!/^\d{4}$/.test(pin)) { msg.textContent = 'Enter her 4-digit PIN.'; return; }
      body.pin = pin;
    }
    setBusy('btn-login', true, 'Checking\u2026 please wait');
    try {
      const res = await Api.post(body);
      if (res.ok) {
        const uid = res.config.user.id;
        accounts[uid] = { token: res.token, user: res.config.user, config: res.config };
        activeUid = uid;
        enforceVersion(res.config);
        await saveAccounts();
        resetLogin();
        await primePermissions();
        showWelcome(res.config.user);
        Sync.schedule('login');
        sendSeenPing();
        return;
      }
      if (res.code === 'SET_PIN_REQUIRED') {
        $('newpin-block').hidden = false;
        $('pin-block').hidden = true;
        msg.textContent = 'First login: she chooses her PIN below.';
        return;
      }
      // A device refusal here is appealable exactly as on the number path.
      const askable = { DEVICE_MISMATCH: 1, DEVICE_FULL: 1, DEVICE_CADRE: 1 };
      if (askable[res.code]) {
        $('btn-devreq').hidden = true;   // the appeal route needs her number
        msg.textContent = res.code === 'DEVICE_MISMATCH'
          ? u.name + ' is signed in on another phone. Sign in with her own mobile number below and press the approval button.'
          : 'This phone already has its two users. Ask the district office.';
        return;
      }
      msg.textContent = res.code === 'WRONG_PIN'
        ? 'Wrong PIN.' + (res.left ? ' Attempts left: ' + res.left : '')
        : res.code === 'LOCKED' ? 'Too many wrong attempts. Try again after 15 minutes.'
        : 'Could not sign in (' + res.code + ').';
    } catch (e) {
      msg.textContent = 'No connection. Adding a user needs internet.';
    } finally {
      setBusy('btn-login', false);
    }
  }

  function renderWhoami(users) {
    const list = $('whoami-list');
    list.innerHTML = '';
    users.forEach(u => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'whoami-btn' + (loginSel === u.id ? ' sel' : '');
      b.innerHTML = '<b>' + u.name + '</b><span>' +
        (u.cadre === 'AWT' ? 'Teacher (AWT)' : u.cadre === 'AWH' ? 'Helper (AWH)' : u.cadre) + '</span>';
      b.onclick = () => {
        loginSel = u.id;
        renderWhoami(users);
        // Re-selecting a name resets the PIN blocks: the server will say on
        // the next LOGIN tap whether this person enters or sets a PIN.
        $('newpin-block').hidden = true;
        $('pin-block').hidden = true;
        $('login-msg').textContent = '';
      };
      list.appendChild(b);
    });
    $('whoami-block').hidden = false;
  }

  async function doLogin() {
    if (centreSel) return doCentreLogin();
    const phone = $('in-phone').value.trim();
    const pin = $('in-pin').value.trim();
    const newPinShown = !$('newpin-block').hidden;
    const msg = $('login-msg');
    msg.textContent = '';

    if (!/^\d{10}$/.test(phone)) { msg.textContent = 'Enter your 10-digit mobile number.'; return; }

    const body = { action: 'login', phone: phone, deviceId: await deviceId() };
    if (loginSel) body.userId = loginSel;
    if (newPinShown) {
      const p1 = $('in-newpin').value.trim(), p2 = $('in-newpin2').value.trim();
      if (!/^\d{4}$/.test(p1)) { msg.textContent = 'PIN must be exactly 4 digits.'; return; }
      if (p1 !== p2) { msg.textContent = 'The two PINs do not match.'; return; }
      body.newPin = p1;
    } else if (pin) {
      if (!/^\d{4}$/.test(pin)) { msg.textContent = 'PIN must be exactly 4 digits.'; return; }
      body.pin = pin;
    }
    // No PIN typed? Submit anyway — only the server knows whether this account
    // is on first login (SET_PIN_REQUIRED), shared (CHOOSE_USER) or needs its
    // PIN (PIN_REQUIRED). Demanding a PIN first deadlocks brand-new users.

    setBusy('btn-login', true, 'Checking… please wait');
    try {
      const res = await Api.post(body);
      if (res.ok) {
        // The one-AWT-plus-one-AWH-per-phone policy is enforced SERVER-side
        // (DEVICE_FULL / DEVICE_CADRE below), before any device binding — a
        // client-side refusal here would come after the server had already
        // bound the account to this phone, stranding it.
        const uid = res.config.user.id;
        accounts[uid] = { token: res.token, user: res.config.user, config: res.config };
        activeUid = uid;
        // Checked here because config arrives here: a handset behind the
        // required build replaces itself now, not at some later sync.
        enforceVersion(res.config);
        await saveAccounts();
        resetLogin();
        await primePermissions();
        showWelcome(res.config.user);
        Sync.schedule('login');
        sendSeenPing();
        return;
      }
      // Which refusals a request can actually fix. A wrong PIN or a
      // deactivated account is not one of them, and offering the button there
      // would send the office work it cannot do anything with.
      const askable = { DEVICE_MISMATCH: 1, DEVICE_FULL: 1, DEVICE_CADRE: 1 };
      $('btn-devreq').hidden = !askable[res.code];
      devReqCtx = askable[res.code]
        ? { phone: phone, pin: body.pin || '', userId: loginSel || '', reason: res.code }
        : null;

      const texts = {
        NO_USER: 'This number is not registered. Contact the district office.',
        INACTIVE: 'This account is deactivated. Contact the district office.',
        PIN_REQUIRED: 'Enter your 4-digit PIN.',
        WRONG_PIN: 'Wrong PIN.' + (res.left ? ' Attempts left: ' + res.left : ''),
        LOCKED: 'Too many wrong attempts. Try again after 15 minutes.',
        DEVICE_MISMATCH: 'This account is already in use on another phone. Your PIN is correct — press the button below and the district office will approve this phone.',
        DEVICE_FULL: 'This phone already has its two users (one Teacher and one Helper). Press the button below and the district office will sort it out.',
        DEVICE_CADRE: 'Another ' + (res.cadre === 'AWH' ? 'Helper' : 'Teacher') + ' is already using this phone. Press the button below and the district office will sort it out.',
        RATE_LIMIT: 'Too many attempts. Please wait an hour.',
        BAD_PIN_FORMAT: 'PIN must be exactly 4 digits.'
      };
      if (res.code === 'CHOOSE_USER') {
        renderWhoami(res.users || []);
        msg.textContent = 'Tap your name above, then press LOGIN.';
      } else if (res.code === 'SET_PIN_REQUIRED') {
        if (res.userId) loginSel = res.userId;
        $('newpin-block').hidden = false;
        $('pin-block').hidden = true;
        msg.textContent = 'First login: choose your PIN below.';
      } else {
        if (['PIN_REQUIRED', 'WRONG_PIN', 'LOCKED'].indexOf(res.code) >= 0) {
          $('pin-block').hidden = false;
          $('newpin-block').hidden = true;
          $('in-pin').focus();
        }
        msg.textContent = texts[res.code] || ('Login failed (' + res.code + ').');
      }
    } catch (e) {
      msg.textContent = 'No connection. Login needs internet the first time.';
    } finally {
      setBusy('btn-login', false);
    }
  }

  /**
   * The context of the refusal that is being appealed, held only until the
   * next login attempt. It carries the PIN she just proved, because the
   * request route re-checks it server-side - there is no token to send.
   */
  let devReqCtx = null;

  async function requestDeviceApproval() {
    const msg = $('login-msg');
    if (!devReqCtx) return;
    setBusy('btn-devreq', true, 'Sending…');
    try {
      const res = await Api.post({
        action: 'deviceRequest', phone: devReqCtx.phone, pin: devReqCtx.pin,
        userId: devReqCtx.userId, reason: devReqCtx.reason, deviceId: await deviceId()
      });
      if (res && res.ok) {
        $('btn-devreq').hidden = true;
        devReqCtx = null;
        msg.textContent = 'Request sent to the district office. You will be able to ' +
          'login on this phone once they approve it — try again later today. ' +
          'Asking again will not make it faster.';
      } else if (res && res.code === 'WRONG_PIN') {
        msg.textContent = 'Type your PIN again, press LOGIN, then press this button.';
      } else {
        msg.textContent = 'Could not send the request (' + ((res && res.code) || 'ERR') +
          '). Please call the district office.';
      }
    } catch (e) {
      msg.textContent = 'No connection. The request needs internet — try again in a moment.';
    } finally {
      setBusy('btn-devreq', false);
    }
  }

  // One-tap install: after a QR scan opens this page, Chrome fires
  // beforeinstallprompt when installable — we surface a big Install button
  // instead of making the user hunt the ⋮ menu. (A silent install from a QR
  // scan is not possible on Android; one confirmation tap is the minimum.)
  let installPrompt = null;
  window.addEventListener('beforeinstallprompt', e => {
    e.preventDefault();
    installPrompt = e;
    $('btn-install').hidden = false;
  });
  window.addEventListener('appinstalled', () => { $('btn-install').hidden = true; });

  /** 10-second landing after login (photo + one line); tap skips straight home. */
  let welcomeTimer = null;
  function showWelcome(user) {
    $('welcome-greet').textContent = 'Welcome, ' + (String(user.name || '').split(/\s+/)[0] || 'friend');
    show('screen-welcome');
    clearTimeout(welcomeTimer);
    const done = () => { clearTimeout(welcomeTimer); goHome(); };
    welcomeTimer = setTimeout(done, 10000);
    $('screen-welcome').onclick = done;
  }

  /**
   * Ask for camera + location up front, right after the first login on this
   * device, so the first real attendance mark is never interrupted by
   * permission popups. One-time; denial never blocks anything — the marking
   * flow already degrades gracefully (NO_PHOTO / GPS UNVERIFIED).
   */
  /** 'APP' when running installed (WebAPK/TWA standalone), 'BROWSER' in a tab. */
  function displayMode() {
    const standalone = (window.matchMedia &&
      matchMedia('(display-mode: standalone)').matches) || window.navigator.standalone;
    return standalone ? 'APP' : 'BROWSER';
  }

  /** Once a day, tell the server how this device runs the app. */
  async function pingAppMode() {
    try {
      const today = new Date().toISOString().slice(0, 10);
      if (!navigator.onLine || !active()) return;
      if (await DB.kvGet('modePing') === today) return;
      const build = ((document.querySelector('.build-tag') || {}).textContent || '')
        .replace('BUILD:', '').trim();
      const r = await Api.post({ action: 'appMode', token: active().token,
        dm: displayMode(), v: build });
      if (r.ok) await DB.kvSet('modePing', today);
    } catch (e) { /* telemetry only — retry tomorrow */ }
  }

  async function primePermissions() {
    if (await DB.kvGet('permsPrimed')) return;
    await DB.kvSet('permsPrimed', 1);
    try {
      const s = await navigator.mediaDevices.getUserMedia({ video: true });
      s.getTracks().forEach(t => t.stop());
    } catch (e) { /* denied or no camera: fine */ }
    try {
      await new Promise(res => navigator.geolocation.getCurrentPosition(
        () => res(), () => res(), { timeout: 8000, maximumAge: 60000 }));
    } catch (e) { /* no geolocation API: fine */ }
    // Reminders are on by default: ask right after camera/location so the
    // whole permission set arrives in one first-login flow. The banner
    // button remains as the retry path if this gets dismissed.
    try {
      if ('Notification' in window && Notification.permission === 'default') {
        const perm = await Notification.requestPermission();
        if (perm === 'granted') await registerPeriodicReminder();
      }
    } catch (e) { /* older browser: banner still reminds */ }
  }

  async function doLogout() {
    const acc = active();
    if (!acc) return;
    const mine = (await DB.all('queue')).filter(r => String(r.key).split('_')[0] === activeUid);
    if (mine.length > 0 &&
      !confirm(mine.length + ' record(s) of ' + acc.user.name +
        ' not yet sent. They stay saved on this phone. Logout anyway?')) return;
    try { await Api.post({ action: 'logout', token: acc.token }); } catch (e) { /* offline logout ok */ }
    delete accounts[activeUid];
    activeUid = Object.keys(accounts)[0] || null;
    await saveAccounts();
    if (active()) await goHome();
    else { resetLogin(); show('screen-login'); }
  }

  /**
   * A token stopped working for ONE account. Other accounts on this phone and
   * everything in the queue stay untouched — their marks sync as usual.
   */
  async function onAuthLost(uid, code) {
    const wasActive = activeUid === uid;
    delete accounts[uid];
    if (wasActive) activeUid = Object.keys(accounts)[0] || null;
    await saveAccounts();
    if (!wasActive) { renderStatus(); return; } // background account: never yank the UI
    Camera.stop(); // may have been mid-capture; don't leave the stream running
    if (active()) { await goHome(); return; }
    resetLogin();
    $('login-msg').textContent = code === 'DEVICE_MISMATCH'
      ? 'This account moved to another phone. Ask the district office if this is wrong.'
      : 'Session expired — please login again. Your saved records are safe.';
    show('screen-login');
  }

  // ---------- home ----------
  async function goHome() {
    const acc = active();
    show('screen-home');
    $('home-name').textContent = acc.user.name +
      (acc.user.cadre === 'AWT' ? ' — Teacher' : acc.user.cadre === 'AWH' ? ' — Helper' : '');
    $('home-awc').textContent = acc.user.awcName || '';
    $('home-date').textContent = new Date().toDateString();
    $('btn-users').hidden = false;
    const dashRole = acc.user.role === 'ADMIN' || acc.user.role === 'SUPERVISOR';
    $('btn-dash').hidden = !dashRole;
    $('btn-dash').textContent = acc.user.role === 'SUPERVISOR' ? 'My sector' : 'District dashboard';
    // One store scan feeds both the chip and the reminder banner.
    // AWH also sees the real report state: when the Teacher is absent she may
    // file the centre report herself (server keys reports by AWC, so hers
    // satisfies the AWT OUT-gate and flags identically). Her own OUT stays
    // ungated and she is never nagged about it.
    const rptDone = ['AWT', 'AWH'].indexOf(acc.user.cadre) >= 0 ? await reportDoneToday() : true;
    const chip = $('report-chip');
    if (acc.user.cadre === 'AWT') { // the daily report is the Teacher's duty
      chip.hidden = false;
      chip.classList.toggle('done', rptDone);
      $('report-chip-text').textContent = rptDone
        ? '✓ Daily report submitted' : 'Daily report — fill before OUT';
    } else if (acc.user.cadre === 'AWH') {
      // Fallback duty: surfaces only while the centre report is missing.
      chip.hidden = rptDone;
      chip.classList.remove('done');
      $('report-chip-text').textContent = 'Teacher absent? Fill the centre report';
    } else {
      chip.hidden = true;
    }
    const next = await nextAction();
    // The card's colour is the day's state and nothing else: indigo while IN
    // is owed, amber while the day is open, green once both marks are held.
    $('punch-card').className = 'tcard ' + (next === 'IN' ? 'due' : next === 'OUT' ? 'open' : 'done');
    if (next) {
      $('btn-mark').hidden = false;
      $('mark-done').hidden = true;
      $('btn-mark').textContent = next;
      $('btn-mark').classList.toggle('out', next === 'OUT');
      // Start hunting satellites NOW, while she reads this screen and walks to
      // the camera. A cold GPS needs 20-40 s outdoors; that used to be spent
      // standing at the shutter with the button saying "Saving...". Only when
      // a mark is actually outstanding - warming after the day is done would
      // hold the radio open for nothing.
      Geo.warm();
    } else {
      $('btn-mark').hidden = true;
      $('mark-done').hidden = false;
    }
    await renderHomeExtras(acc, rptDone);
    await renderAdvisory(acc);
    await renderNotices(acc);
    refreshDays(false);
    refreshWeather();
    refreshAdvisory();
    refreshNotices();
    renderMyIssues(acc); // fire-and-forget: renders when the server answers
    renderStatus();
  }

  /**
   * Issues the supervisor raised ABOUT this worker: shown on home until
   * closed. The worker resolves with a mandatory remark (what was done);
   * the supervisor then confirms the close — full trail kept server-side.
   */
  async function renderMyIssues(acc) {
    const card = $('issues-card');
    if (acc.user.role !== 'FIELD') { card.hidden = true; return; }
    let data = await DB.kvGet('myIssues_' + acc.user.id) || { at: 0, issues: [] };
    if (navigator.onLine) {
      try {
        const res = await Api.post({ action: 'myIssues', token: acc.token });
        if (res.ok) {
          data = { at: Date.now(), issues: res.issues || [] };
          await DB.kvSet('myIssues_' + acc.user.id, data);
        }
      } catch (e) { /* offline: show cached */ }
    }
    if (activeUid !== acc.user.id) return; // user switched while fetching
    // A response (or a cached entry) without the array must not take the whole
    // home screen down with it - the issue card is the least important thing
    // on it.
    const all = (data && data.issues) || [];
    const open = all.filter(i => i.status === 'OPEN');
    const resolved = all.filter(i => i.status === 'RESOLVED');
    if (!open.length && !resolved.length) { card.hidden = true; return; }
    card.hidden = false;
    card.innerHTML = '<div class="dash-h">⚠ Issues raised by your supervisor</div>' +
      open.map(i => '<div class="drow"><span class="dr-name">' + escH(CAT_LABEL[i.cat] || i.cat) +
        (i.text ? '<small class="dr-sub">' + escH(i.text) + '</small>' : '') + '</span>' +
        '<button class="resolve-btn" data-id="' + escH(i.id) + '">Mark resolved</button></div>').join('') +
      resolved.map(i => '<div class="drow"><span class="dr-name">' + escH(CAT_LABEL[i.cat] || i.cat) +
        '<small class="dr-sub">Resolved — waiting for your supervisor to confirm</small></span>' +
        '<span class="dr-pct ok">resolved</span></div>').join('');
    card.querySelectorAll('.resolve-btn').forEach(b => {
      b.onclick = async () => {
        const remark = prompt('What did you do to resolve it? (required)');
        if (remark === null) return;
        if (!remark.trim()) { alert('A remark is required.'); return; }
        b.disabled = true;
        try {
          const res = await Api.post({ action: 'resolveIssue', token: acc.token,
            issueId: b.dataset.id, remark: remark.trim() });
          if (res.ok) { alert('Sent to your supervisor for confirmation.'); renderMyIssues(acc); }
          else alert('Could not send (' + res.code + ').');
        } catch (e) {
          alert('Needs internet — try again on network.');
        }
        b.disabled = false;
      };
    });
  }

  // ---------- home extras: clock, today's times, stats, 7-day trend ----------
  function fmtDate(d) {
    const p = n => String(n).padStart(2, '0');
    return '' + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate());
  }

  /** date(yyyymmdd) -> {IN:'HH:MM', OUT:'HH:MM'} for the active user, local stores only. */
  async function myMarkMap() {
    const map = {};
    (await DB.all('queue')).concat(await DB.all('history')).forEach(r => {
      const p = String(r.key).split('_');
      if (p[0] !== activeUid) return;
      (map[p[1]] = map[p[1]] || {})[p[2]] = String(r.clientTs || '').slice(11, 16);
    });
    return map;
  }

  // ---------- her own last fortnight (action myDays) ----------
  // The district reads every day and the phone overlays the two things it
  // knows better: a mark still queued here ("held on this phone", never "not
  // marked") and today, which is running and is never painted as a miss.
  const DAY_LETTER = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];
  const dayIso = d => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  const dayWhen = d => d.toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short' });
  let daysTimer = null;

  async function daysState(acc) {
    const st = await DB.kvGet('days_' + acc.user.id);
    return st && Array.isArray(st.days) && st.today === dayIso(new Date()) ? st : null;
  }

  async function refreshDays(force) {
    const acc = active();
    if (!acc || !navigator.onLine || window.APP_CONFIG.DEMO) return;
    const st = await daysState(acc);
    if (!force && st && Date.now() - (st.at || 0) < 10 * 60000) return;
    // Not while marks are still queued: the record is about to change, and
    // onSynced asks for it fresh the moment they are acknowledged.
    if (!force && (await DB.count('queue')) > 0) return;
    // A random 1–20 s pause so 300 phones opening at 09:00 do not read the
    // register in the same second; the mark itself is never delayed by this.
    clearTimeout(daysTimer);
    daysTimer = setTimeout(async () => {
      try {
        const r = await Api.post({ action: 'myDays', token: acc.token, fresh: force ? '1' : undefined });
        if (!r || !r.ok || !Array.isArray(r.days)) return;
        await DB.kvSet('days_' + acc.user.id, { at: Date.now(), today: r.today, cutoff: r.cutoff || '',
          days: r.days, totals: r.totals || {} });
        if (!$('screen-home').hidden && active() === acc) await renderDays(acc);
      } catch (e) { /* offline, or a backend without the module: the phone's own record stands */ }
    }, force ? 300 : 1000 + Math.floor(Math.random() * 19000));
  }

  /** Called by Sync once a batch is acknowledged: the card is the first place she looks to see that it was. */
  function onSynced() {
    if (!$('screen-home').hidden) refreshDays(true);
    flushAdvQueue();
    flushNtcQueue();
  }

  // ---------- the notice ladder (action notices / noticeAck) ----------
  // Off unless the district has switched it on; a backend without it answers
  // NO_ACTION and the phone shows nothing. A reminder is a card and no more.
  // A SERVED notice puts up the gate: everything waits except marking
  // attendance, which is the cure. The acknowledgement is written on the
  // phone first and travels when the signal returns, exactly as a mark does.
  async function ntcState(acc) {
    const st = await DB.kvGet('ntc_' + acc.user.id);
    return st && typeof st === 'object' ? st : null;
  }
  async function refreshNotices() {
    const acc = active();
    if (!acc || !navigator.onLine || window.APP_CONFIG.DEMO) return;
    const st = await ntcState(acc);
    if (st && Date.now() - (st.at || 0) < 5 * 60000) return;
    try {
      const r = await Api.post({ action: 'notices', token: acc.token });
      if (!r || !r.ok) return;
      await DB.kvSet('ntc_' + acc.user.id, { reminders: r.reminders || [], notices: r.notices || [], at: Date.now() });
      if (!$('screen-home').hidden && active() === acc) await renderNotices(acc);
      flushNtcQueue();
    } catch (e) { /* offline, or a backend without the module */ }
  }
  async function pendingNotices(acc) {
    const st = await ntcState(acc);
    const done = (await DB.kvGet('ntcDone_' + acc.user.id)) || {};
    return ((st && st.notices) || []).filter(n => n.status === 'SERVED' && !done[n.id]);
  }
  async function renderNotices(acc) {
    const card = $('ntc-card');
    const st = await ntcState(acc);
    const rem = st && st.reminders && st.reminders[0];
    const recent = rem && (Date.now() - new Date(rem.date + 'T12:00:00+05:30').getTime()) < 7 * 86400000;
    if (recent) {
      card.innerHTML = '<div class="k">Reminder</div><div class="t">Attendance was not marked on ' + escH(rem.date.split('-').reverse().join('.')) + '</div>' +
        '<div class="s">This is a reminder, not a notice. Attendance is due every working day from the centre, with your photograph. Please see that it is marked.</div>';
      card.hidden = false;
    } else card.hidden = true;
    const pend = await pendingNotices(acc);
    ntcGateOpen = pend.length > 0;
    if (ntcGateOpen) renderNtcGate(acc, pend);
    $('ntc-gate').hidden = !ntcGateOpen || $('screen-camera').hidden === false || $('screen-success').hidden === false;
  }
  let ntcGateOpen = false;
  function renderNtcGate(acc, list) {
    $('ntc-gate-sub').textContent = (list.length === 1 ? 'One notice stands' : list.length + ' notices stand') +
      ' against unmarked attendance. The app stays locked until each is acknowledged below. Acknowledgement records receipt; your explanation travels with it to the district.';
    $('ntc-gate-list').innerHTML = list.map(n =>
      '<div class="scn"><div class="no">' + escH(n.no || n.id) + ' \u00b7 for ' + escH(n.date.split('-').reverse().join('.')) + '</div>' +
      '<pre>' + escH(n.text || '') + '</pre>' +
      '<textarea id="ntc-note-' + escH(n.id) + '" placeholder="Your explanation (optional here; it travels to the district with the acknowledgement)"></textarea>' +
      '<button type="button" class="btn gold" data-ntc-ack="' + escH(n.id) + '">I acknowledge receipt of this notice</button></div>').join('');
    $('ntc-gate-list').querySelectorAll('button[data-ntc-ack]').forEach(b => {
      b.onclick = () => { b.disabled = true; const ta = $('ntc-note-' + b.dataset.ntcAck); ackNotice(acc, b.dataset.ntcAck, ta ? ta.value : ''); };
    });
  }
  async function ackNotice(acc, id, note) {
    const at = new Date().toISOString();
    const done = (await DB.kvGet('ntcDone_' + acc.user.id)) || {};
    done[id] = at;
    await DB.kvSet('ntcDone_' + acc.user.id, done);
    const q = (await DB.kvGet('ntcQ_' + acc.user.id)) || [];
    if (!q.some(x => x.id === id)) q.push({ id: id, at: at, note: String(note || '').slice(0, 1000) });
    await DB.kvSet('ntcQ_' + acc.user.id, q);
    await renderNotices(acc);
    flushNtcQueue();
  }
  /** Acknowledgements not yet received by the district go up whenever there is signal; a re-send is the same receipt. */
  async function flushNtcQueue() {
    const acc = active();
    if (!acc || !navigator.onLine || window.APP_CONFIG.DEMO) return;
    const q = (await DB.kvGet('ntcQ_' + acc.user.id)) || [];
    if (!q.length) return;
    try {
      const r = await Api.post({ action: 'noticeAck', token: acc.token, acks: q });
      if (r && r.ok) {
        const st = await ntcState(acc);
        if (st) { st.notices = (st.notices || []).map(n => q.some(x => x.id === n.id) ? Object.assign({}, n, { status: 'ACK' }) : n); await DB.kvSet('ntc_' + acc.user.id, st); }
        await DB.kvSet('ntcQ_' + acc.user.id, []);
      }
    } catch (e) { /* next time */ }
  }

  // ---------- advisories (action advisory / advAck) ----------
  // A circular from the district is pinned on the home screen until she
  // presses "I have read this". THE PHONE'S RECEIPT STANDS: it is written here
  // before the wire is tried, so a dropped signal never makes the circular
  // come back the next morning; the receipt goes up by itself later.
  async function advState(acc) {
    const st = await DB.kvGet('adv_' + acc.user.id);
    return st && typeof st === 'object' ? st : null;
  }
  async function refreshAdvisory() {
    const acc = active();
    if (!acc || !navigator.onLine || window.APP_CONFIG.DEMO) return;
    try {
      const r = await Api.post({ action: 'advisory', token: acc.token });
      if (!r || !r.ok) return;
      const done = (await DB.kvGet('advDone_' + acc.user.id)) || {};
      const id = (r.advisory && r.advisory.id) || '';
      await DB.kvSet('adv_' + acc.user.id, { advisory: r.advisory || null,
        acknowledged: !!r.acknowledged || !!done[id], ackAt: r.ackAt || done[id] || '',
        recent: r.recent || [], at: Date.now() });
      if (!$('screen-home').hidden && active() === acc) await renderAdvisory(acc);
      flushAdvQueue();
    } catch (e) { /* offline, or a backend without the module */ }
  }
  async function renderAdvisory(acc) {
    const card = $('adv-card');
    const st = await advState(acc);
    const a = st && st.advisory;
    if (!a || !a.id || st.acknowledged) { card.hidden = true; return; }
    const when = a.publishedAt ? String(a.publishedAt).slice(0, 10).split('-').reverse().join('.') : '';
    card.innerHTML = '<div class="k">Advisory from the district</div><div class="t">' + escH(a.title) + '</div>' +
      '<div class="m">' + escH(a.message) + '</div>' +
      (when ? '<div class="s">Issued ' + escH(when) + (a.publishedBy ? ' · ' + escH(a.publishedBy) : '') + '</div>' : '') +
      (a.url ? '<a class="btn quiet" href="' + escH(a.url) + '" target="_blank" rel="noopener">Open the circular</a>' : '') +
      '<button type="button" class="btn gold" id="btn-adv-ack">I have read this</button>' +
      '<div class="nt">Pressing it tells the district you have seen the advisory. It is a receipt, not a report that the work is done.</div>';
    card.hidden = false;
    $('btn-adv-ack').onclick = () => ackAdvisory(acc, a.id);
  }
  async function ackAdvisory(acc, id) {
    const at = new Date().toISOString();
    const done = (await DB.kvGet('advDone_' + acc.user.id)) || {};
    done[id] = at;
    await DB.kvSet('advDone_' + acc.user.id, done);
    const st = (await advState(acc)) || {};
    await DB.kvSet('adv_' + acc.user.id, Object.assign({}, st, { acknowledged: true, ackAt: at }));
    $('adv-card').hidden = true;
    const q = (await DB.kvGet('advQ_' + acc.user.id)) || [];
    if (q.indexOf(id) < 0) q.push(id);
    await DB.kvSet('advQ_' + acc.user.id, q);
    flushAdvQueue();
  }
  /** Receipts not yet received by the district go up whenever there is signal; a second send is harmless (the server keeps one). */
  async function flushAdvQueue() {
    const acc = active();
    if (!acc || !navigator.onLine || window.APP_CONFIG.DEMO) return;
    const q = (await DB.kvGet('advQ_' + acc.user.id)) || [];
    if (!q.length) return;
    const done = (await DB.kvGet('advDone_' + acc.user.id)) || {};
    const left = [];
    for (const id of q) {
      try {
        const r = await Api.post({ action: 'advAck', token: acc.token, id: id, at: done[id] || '' });
        if (!r || r.ok === false) left.push(id);
      } catch (e) { left.push(id); }
    }
    await DB.kvSet('advQ_' + acc.user.id, left);
  }
  /** Every circular she was addressed by, under the menu, so a message is not something she can only see once. */
  async function renderAdvList(acc) {
    const st = await advState(acc);
    const done = (await DB.kvGet('advDone_' + acc.user.id)) || {};
    const list = (st && st.recent) || [];
    $('adv-group').hidden = !list.length;
    if (!list.length) return;
    $('adv-list').innerHTML = list.map(a => {
      const read = a.acknowledged || !!done[a.id];
      const when = a.publishedAt ? String(a.publishedAt).slice(0, 10).split('-').reverse().join('.') : '';
      return '<div class="row"><b>' + escH(a.title) + (a.standing ? ' <span class="tag">standing</span>' : '') + '</b>' +
        '<span>' + escH(a.message) + '</span>' +
        '<small>' + (when ? 'Issued ' + escH(when) : '') + (read ? ' · read ✓' : ' · not yet acknowledged') +
        (a.url ? ' · <a href="' + escH(a.url) + '" target="_blank" rel="noopener">open the circular</a>' : '') + '</small></div>';
    }).join('');
  }

  const tile = (cls, letter, num, say, now) =>
    '<button type="button" class="d ' + cls + (now ? ' now' : '') + '" data-say="' + escH(say) + '" aria-label="' + escH(say) + '">' +
    (letter ? '<i>' + letter + '</i>' : '') + '<b>' + num + '</b></button>';

  async function renderDays(acc, map) {
    const card = $('days-card');
    if (!map) map = await myMarkMap();
    const held = {};
    (await DB.all('queue')).forEach(r => {
      const p = String(r.key).split('_');
      if (p[0] === acc.user.id && p[2] === 'IN') held[p[1]] = true;
    });
    const st = await daysState(acc);
    const by = {};
    if (st) st.days.forEach(d => { by[d.date] = d; });
    const lateAfter = (st && st.cutoff) || (acc.config && acc.config.schedule && acc.config.schedule.late_after) || '';
    const now = new Date(), today = dayIso(now);
    let marked = 0, late = 0, heldN = 0, fixed = 0, leaveN = 0, notMarked = 0;
    const cells = [];
    for (let i = 13; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
      const iso = dayIso(d), key = fmtDate(d), sd = by[iso], loc = map[key] || {};
      const when = dayWhen(d), isToday = iso === today;
      let cls, word;
      if (sd && sd.leave) { cls = 'lv'; word = 'on sanctioned leave (' + sd.leave + ')'; leaveN++; }
      else if (sd && sd.in) {
        cls = sd.late ? 'late' : 'ok'; marked++; if (sd.late) late++;
        word = (sd.late ? 'IN at ' + sd.in + ', after ' + lateAfter : 'IN at ' + sd.in) + (sd.out ? ', OUT at ' + sd.out : ', no OUT');
      }
      else if (loc.IN && held[key]) { cls = 'held'; heldN++; if (sd && !sd.off && !isToday) fixed++; word = 'IN at ' + loc.IN + ', held on this phone, not yet received by the district'; }
      else if (loc.IN) {
        const isLate = !!(lateAfter && loc.IN > lateAfter);
        cls = isLate ? 'late' : 'ok'; marked++; if (isLate) late++; if (sd && !sd.off && !isToday) fixed++;
        word = 'IN at ' + loc.IN + (isLate ? ', after ' + lateAfter : '') + (loc.OUT ? ', OUT at ' + loc.OUT : ', no OUT');
      }
      else if (sd && sd.off) { cls = 'off'; word = sd.off; }
      else if (!sd && d.getDay() === 0) { cls = 'off'; word = 'Sunday'; }
      else if (isToday) { cls = 'today'; word = 'today, not marked yet'; }
      else if (sd) { cls = 'miss'; word = 'not marked'; notMarked++; }
      else { cls = 'none'; word = 'no record on this phone'; }
      cells.push(tile(cls, DAY_LETTER[d.getDay()], d.getDate(), when + ': ' + word, isToday));
    }
    let head, sub;
    if (st) {
      const T = st.totals || {}, working = T.working || 0;
      head = marked + ' of ' + working + ' working day' + (working === 1 ? '' : 's') + ' marked';
      const bits = [];
      if (late) bits.push(late + ' late');
      if (leaveN) bits.push(leaveN + ' on leave');
      if (heldN) bits.push(heldN + ' held on this phone');
      if (notMarked) bits.push(notMarked + ' not marked');
      sub = bits.join(' · ');
    } else {
      head = marked + ' day' + (marked === 1 ? '' : 's') + ' marked on this phone';
      sub = heldN ? heldN + ' held on this phone · the district\'s record arrives when online' : 'The district\'s record arrives when online';
    }
    card.innerHTML = '<div class="k">Attendance · last 14 days</div><div class="t">' + escH(head) + '</div>' +
      (sub ? '<div class="s">' + escH(sub) + '</div>' : '') +
      '<div class="grid" role="list">' + cells.join('') + '</div>' +
      (await tempRow(acc, now)) +
      '<div class="say" aria-live="polite">Tap a day to read it.</div>';
    card.hidden = false;
  }

  /** The day's highest temperature over her sector, under the fortnight, off the weather read. */
  async function tempRow(acc, now) {
    const wx = await DB.kvGet('wx_' + acc.user.id);
    const days = (wx && wx.mine && wx.mine.days) || [];
    if (!days.length) return '';
    const by = {}; days.forEach(x => { if (x && x.date) by[x.date] = x; });
    const today = dayIso(now);
    const cells = [];
    let any = false;
    for (let i = 13; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
      const iso = dayIso(d), w = by[iso], when = dayWhen(d), isToday = iso === today;
      if (!w || w.tmax == null) { cells.push(tile('sm pn', '', '·', when + ': no reading', isToday)); continue; }
      any = true;
      const t = Math.round(w.tmax);
      const cls = t < 25 ? 't0' : t < 30 ? 't1' : t < 34 ? 't2' : t < 38 ? 't3' : 't4';
      const say = when + ': max ' + t + '°' + (w.tmin != null ? ', min ' + Math.round(w.tmin) + '°' : '') + (w.rain >= 1 ? ', ' + Math.round(w.rain) + ' mm rain' : '');
      cells.push(tile('sm ' + cls, '', String(t), say, isToday));
    }
    if (!any) return '';
    return '<div class="k2">Temperature · max °C' + (wx.mine.name ? ' · ' + escH(wx.mine.name) : '') + '</div><div class="grid sm" role="list">' + cells.join('') + '</div>';
  }

  // ---------- the sky over her sector (action weather) ----------
  const IMD_BAND = { 'light rain': '2.5 to 15.5 mm', 'moderate rain': '15.6 to 64.4 mm', 'heavy rain': '64.5 to 115.5 mm',
    'very heavy rain': '115.6 to 204.4 mm', 'extremely heavy rain': 'above 204.4 mm' };

  async function refreshWeather() {
    const acc = active();
    if (!acc || !navigator.onLine || window.APP_CONFIG.DEMO) return;
    const wx = await DB.kvGet('wx_' + acc.user.id);
    if (wx && Date.now() - (wx.at || 0) < 30 * 60000) return;
    try {
      const r = await Api.post({ action: 'weather', token: acc.token });
      if (!r || !r.ok || !r.mine) return;
      await DB.kvSet('wx_' + acc.user.id, { at: Date.now(), readAt: r.at, mine: r.mine, level: r.level || 'CALM', source: r.source || '' });
      if (!$('screen-home').hidden && active() === acc) { await renderWeather(acc); await renderDays(acc); }
    } catch (e) { /* offline, or a backend without the module */ }
  }

  async function renderWeather(acc) {
    const card = $('wx-card');
    const st = await DB.kvGet('wx_' + acc.user.id);
    const w = st && st.mine;
    if (!w) { card.hidden = true; return; }
    const lvl = w.level || 'CALM';
    const head = lvl === 'SEVERE' ? 'Severe weather expected' : lvl === 'WATCH' ? 'Watch the weather today' : (w.today || 'Weather today');
    const sub = [escH(w.name || 'Your sector') + ' · forecast'];
    if (w.now && lvl !== 'CALM') sub.push(escH(w.today || w.now));
    if (st.readAt) sub.push('read at ' + escH(String(st.readAt).slice(11, 16)));
    const rc = String(w.rainClass || '').toLowerCase();
    const band = IMD_BAND[rc] || '';
    const wet = w.rain != null && w.rain >= 2.5;
    const fig = '<div class="fig">' +
      '<div>Max<b>' + (w.tmax != null ? Math.round(w.tmax) + '°' : '–') + '</b>today</div>' +
      '<div class="' + (wet ? 'wet' : '') + '">Rain<b>' + (w.rain != null ? Math.round(w.rain) + ' mm' : '–') + '</b>' +
      (w.rainChance != null ? Math.round(w.rainChance) + '% chance' : 'today') + '</div>' +
      '<div>Wind<b>' + (w.wind != null ? Math.round(w.wind) : '–') + '</b>km/h</div></div>';
    const imd = (rc && band) ? '<div class="imd"><b class="' + (lvl === 'SEVERE' ? 's' : lvl === 'WATCH' ? 'w' : '') + '">' +
      escH(rc.charAt(0).toUpperCase() + rc.slice(1)) + '</b> by the IMD scale (' + band + ')</div>' : '';
    card.innerHTML = '<div class="now"><span class="deg">' + (w.temp != null ? Math.round(w.temp) + '°' : '') + '</span><div><b>' +
      escH(head) + '</b><span>' + sub.join(' · ') + '</span></div></div>' + fig + imd;
    card.hidden = false;
  }

  function updateClock() {
    const d = new Date(), p = n => String(n).padStart(2, '0');
    $('home-clock').textContent = p(d.getHours()) + ':' + p(d.getMinutes());
  }

  async function renderHomeExtras(acc, rptDone) {
    updateClock();
    const name = acc.user.name || '';
    $('home-avatar').textContent =
      name.split(/\s+/).slice(0, 2).map(w => w[0]).join('').toUpperCase() || '–';
    const h = new Date().getHours();
    $('home-greet').textContent = h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening';

    const map = await myMarkMap();
    const today = map[todayCompact()] || {};
    $('tt-in').textContent = today.IN || '–';
    $('tt-out').textContent = today.OUT || '–';
    let hrs = '–';
    if (today.IN && today.OUT) {
      const m = (Number(today.OUT.slice(0, 2)) * 60 + Number(today.OUT.slice(3))) -
        (Number(today.IN.slice(0, 2)) * 60 + Number(today.IN.slice(3)));
      if (m > 0) hrs = Math.floor(m / 60) + 'h ' + (m % 60) + 'm';
    }
    $('tt-hrs').textContent = hrs;

    // Her own last fortnight and the sky over her sector, drawn off what the
    // phone holds now; the district's answers arrive through refreshDays /
    // refreshWeather and redraw.
    const now = new Date();
    await renderDays(acc, map);
    await renderWeather(acc);

    const monthPrefix = todayCompact().slice(0, 6);
    $('stat-month').textContent =
      Object.keys(map).filter(k => k.startsWith(monthPrefix) && map[k].IN).length;

    let streak = 0;
    for (let i = 0; i < 60; i++) {
      const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
      if (d.getDay() === 0) continue;              // Sundays never break a streak
      const m = map[fmtDate(d)];
      if (m && m.IN) streak++;
      else if (i === 0) continue;                  // today may simply not be marked yet
      else break;
    }
    $('stat-streak').textContent = streak;

    const ins = [];
    for (let i = 0; i < 7; i++) {
      const m = map[fmtDate(new Date(now.getFullYear(), now.getMonth(), now.getDate() - i))];
      if (m && m.IN) ins.push(Number(m.IN.slice(0, 2)) * 60 + Number(m.IN.slice(3)));
    }
    if (ins.length) {
      const avg = Math.round(ins.reduce((a, b) => a + b, 0) / ins.length);
      const p = n => String(n).padStart(2, '0');
      $('stat-avgin').textContent = p(Math.floor(avg / 60)) + ':' + p(avg % 60);
    } else {
      $('stat-avgin').textContent = '–';
    }

    if (rptDone == null) rptDone = acc.user.cadre === 'AWT' ? await reportDoneToday() : true;
    renderReminder(acc, today, rptDone);
  }

  /** In-app reminder banner (IN / daily report / OUT, most urgent first)
   *  + one-tap opt-in to background notifications. */
  function renderReminder(acc, today, rptDone) {
    const txt = $('remind-text'), btn = $('btn-notif');
    const sch = (acc.config && acc.config.schedule) || {};
    const d = new Date(), p = n => String(n).padStart(2, '0');
    const nowHM = p(d.getHours()) + ':' + p(d.getMinutes());
    let msg = '';
    if (d.getDay() !== 0) {
      if (!today.IN && nowHM >= (sch.late_after || '09:30')) {
        msg = '⏰ You have not marked IN yet today.';
      } else if (acc.user.cadre === 'AWT' && today.IN && !rptDone && nowHM >= '10:30') {
        msg = '📝 Today\'s centre report is pending — fill it now; it is needed before OUT.';
      } else if (today.IN && !today.OUT && nowHM >= '16:30') {
        msg = '⏰ Remember to mark OUT before leaving.';
      }
    }
    const canAsk = ('Notification' in window) && Notification.permission === 'default';
    btn.hidden = !canAsk;
    txt.textContent = msg || (canAsk ? 'Get a reminder if you forget to mark IN or OUT.' : '');
    $('remind-banner').hidden = !txt.textContent;
  }

  async function enableReminders() {
    try {
      const perm = await Notification.requestPermission();
      if (perm === 'granted') await registerPeriodicReminder();
    } catch (e) { /* older browser: the in-app banner still reminds */ }
    const acc = active();
    if (acc) await renderHomeExtras(acc);
  }

  // ---------- admin mobile dashboard ----------
  // Reads the same pre-computed summary JSON the console uses (never the raw
  // sheet): today.json + meta.json each open, org.json names cached 7 days.
  // Published data is pseudonymous (codes, no names/phones), and the button
  // only shows for ADMIN accounts.
  const escH = s => String(s == null ? '' : s).replace(/[&<>"]/g,
    c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  function dashRow(label, m, e, pc) {
    const cls = pc >= 85 ? 'ok' : pc >= 70 ? 'warn' : 'err';
    return '<div class="drow"><span class="dr-name">' + escH(label) + '</span>' +
      '<span class="dr-nums">' + m + '/' + e + '</span>' +
      '<span class="dr-pct ' + cls + '">' + pc + '%</span></div>';
  }

  function dashStale(stale, meta, today) {
    const dataMin = Math.round((Date.now() - new Date(today.generatedAt).getTime()) / 60000);
    const aliveMin = (meta && meta.checkedAt)
      ? Math.round((Date.now() - new Date(meta.checkedAt).getTime()) / 60000) : dataMin;
    stale.className = 'dash-stale ' + (aliveMin <= 40 ? 'ok' : aliveMin <= 90 ? 'warn' : 'err');
    stale.textContent = (aliveMin <= 40 ? '✓ SYSTEM LIVE' : aliveMin <= 90 ? '⚠ UPDATES DELAYED' : '✖ NOT UPDATING') +
      ' · DATA ' + (dataMin < 1 ? 'JUST NOW' : dataMin + ' MIN AGO');
  }

  const dashTile = (v, k, cls) =>
    '<div class="dtile ' + (cls || '') + '"><b>' + v + '</b><span>' + k + '</span></div>';

  // Issue categories a supervisor files against a worker (district list).
  const ISSUE_CATLIST = [
    ['NO_REPORT', 'No report'],
    ['INCOMPLETE_REPORT', 'Incomplete report'],
    ['QTY_ANOMALY', 'Quantity anomaly (stock)'],
    ['NOT_PRESENT', 'Not present'],
    ['LATE', 'Not logged on time'],
    ['OTHER', 'Other issue…']
  ];
  const CAT_LABEL = {};
  ISSUE_CATLIST.forEach(c => { CAT_LABEL[c[0]] = c[1]; });

  /** Bottom sheet: pick a category, optional detail (required for Other). */
  function openIssueSheet(acc, uid, name, onDone) {
    const bd = document.createElement('div');
    bd.className = 'sheet-backdrop';
    bd.innerHTML = '<div class="issue-sheet"><h3>🚩 Flag issue — ' + escH(name) + '</h3>' +
      ISSUE_CATLIST.map(c =>
        '<button class="btn btn-plain cat-btn" data-cat="' + c[0] + '">' + c[1] + '</button>').join('') +
      '<button class="btn btn-plain cat-cancel">Cancel</button></div>';
    document.body.appendChild(bd);
    bd.querySelector('.cat-cancel').onclick = () => bd.remove();
    bd.onclick = e => { if (e.target === bd) bd.remove(); };
    bd.querySelectorAll('.cat-btn').forEach(cb => {
      cb.onclick = async () => {
        const cat = cb.dataset.cat;
        const text = prompt(cat === 'OTHER'
          ? 'Describe the issue (required):' : 'Add details (optional):');
        if (text === null) return;                      // cancelled
        if (cat === 'OTHER' && !text.trim()) return;
        bd.remove();
        try {
          const res = await Api.post({ action: 'raiseIssue', token: acc.token,
            aboutUid: uid, category: cat, text: text.trim() });
          alert(res.ok
            ? 'Issue flagged — it stays open until you close it with a remark.'
            : 'Could not flag (' + res.code + ').');
          if (res.ok && onDone) onDone();
        } catch (e) {
          alert('Needs internet — try again on network.');
        }
      };
    });
  }

  /**
   * Supervisor's in-app sector view (district decision 2026-08-18: supervisors
   * have NO console — this is their whole window): people-status counts for
   * their sector(s), a 🚩 to flag a categorised issue about any worker, and
   * the open-issues register with close-with-remark.
   */
  async function renderSectorDash(acc) {
    const el = $('dash-content'), stale = $('dash-stale');
    $('dash-title').textContent = 'My Sector';
    el.innerHTML = '<p class="info">Loading your sector&hellip;</p>';
    stale.textContent = '';
    stale.className = 'dash-stale';

    let meta = null, today = null;
    try {
      const t = Date.now();
      [meta, today] = await Promise.all([
        fetch('../summary/meta.json?t=' + t).then(r => r.ok ? r.json() : null),
        fetch('../summary/today.json?t=' + t).then(r => r.ok ? r.json() : null)
      ]);
    } catch (e) { /* offline */ }
    if (!today || !today.users) {
      el.innerHTML = '<p class="info">Could not load — the sector view needs internet.</p>';
      return;
    }

    let nm = await DB.kvGet('nm_' + acc.user.id);
    if (!nm || Date.now() - nm.at > 6 * 3600000) {
      try {
        const res = await Api.post({ action: 'nameMap', token: acc.token });
        if (res.ok) {
          nm = { at: Date.now(), users: res.users, awcs: res.awcs };
          await DB.kvSet('nm_' + acc.user.id, nm);
        }
      } catch (e) { /* keep cached copy if any */ }
    }
    if (!nm) {
      el.innerHTML = '<p class="info">Could not load names — needs internet once.</p>';
      return;
    }
    dashStale(stale, meta, today);

    let issues = [];
    try {
      const ir = await Api.post({ action: 'listIssues', token: acc.token });
      if (ir.ok) issues = ir.issues;
    } catch (e) { /* offline: counts still render */ }

    const stMap = {};
    (today.users || []).forEach(e => { stMap[e.id] = e; });
    const people = Object.keys(nm.users)
      .filter(id => nm.users[id].r === 'FIELD' && nm.users[id].s === 'ACTIVE')
      .map(id => ({
        id: id, n: nm.users[id].n,
        awc: (nm.awcs[nm.users[id].a] || {}).n || nm.users[id].a || '',
        e: stMap[id] || { st: 'NOT_MARKED', in: null, gf: null }
      }))
      .sort((a, b) => a.awc.localeCompare(b.awc));

    const c = { P: 0, L: 0, N: 0, V: 0 };
    people.forEach(p => {
      if (p.e.st === 'PRESENT') c.P++;
      else if (p.e.st === 'LATE') c.L++;
      else if (p.e.st === 'ON_LEAVE') c.V++;
      else c.N++;
    });

    let html = '<div class="dash-grid">' +
      dashTile(people.length, 'Expected', '') + dashTile(c.P, 'On time', 'ok') +
      dashTile(c.L, 'Late', 'warn') + dashTile(c.N, 'Not marked', 'err') +
      '</div><div class="dash-grid">' +
      dashTile(c.V, 'On leave', '') +
      dashTile(people.filter(p => p.e.gf === 'OUTSIDE').length, 'Outside', 'warn') +
      dashTile(people.filter(p => p.e.gf === 'UNVERIFIED').length, 'Unverif.', '') +
      dashTile(people.filter(p => p.e.in).length, 'Marked', 'ok') +
      '</div>';

    html += '<div class="dash-h">Your people · tap 🚩 to flag an issue</div>';
    html += people.map(p => {
      const cls = p.e.st === 'PRESENT' || p.e.st === 'ON_LEAVE' ? 'ok'
        : p.e.st === 'LATE' ? 'warn' : 'err';
      return '<div class="drow"><span class="dr-name">' + escH(p.n) +
        '<small class="dr-sub">' + escH(p.awc) + '</small></span>' +
        '<span class="dr-nums">' + escH(p.e.in || '–') + '</span>' +
        '<span class="dr-pct ' + cls + '">' +
        escH((p.e.st || 'NOT_MARKED').replace('_', ' ').toLowerCase()) + '</span>' +
        '<button class="flag-btn" data-uid="' + p.id + '" data-name="' + escH(p.n) + '">🚩</button></div>';
    }).join('');

    const nOpen = issues.filter(i => i.status !== 'RESOLVED').length;
    const nRes = issues.length - nOpen;
    html += '<div class="dash-h">Issues · open ' + nOpen + ' · resolved by worker ' + nRes + '</div>';
    html += issues.length ? issues.map(i => {
      const who = (nm.users[i.about] || {}).n || i.about;
      const res = i.status === 'RESOLVED';
      return '<div class="drow"><span class="dr-name">' + (res ? '✔ ' : '') +
        escH(CAT_LABEL[i.cat] || i.cat) +
        '<small class="dr-sub">' + escH(who) + (i.text ? ' — ' + escH(i.text) : '') +
        (res && i.resolvedRemark ? '<br>Worker: “' + escH(i.resolvedRemark) + '”' : '') +
        '</small></span>' +
        '<span class="dr-pct ' + (res ? 'ok' : 'warn') + '">' + (res ? 'resolved' : 'open') + '</span>' +
        '<button class="close-btn" data-id="' + escH(i.id) + '">' + (res ? 'Confirm' : 'Close') + '</button></div>';
    }).join('') : '<p class="info">No open issues — flagged items appear here until closed.</p>';

    el.innerHTML = html;

    el.querySelectorAll('.flag-btn').forEach(b => {
      b.onclick = () => openIssueSheet(acc, b.dataset.uid, b.dataset.name,
        () => renderSectorDash(acc));
    });
    el.querySelectorAll('.close-btn').forEach(b => {
      b.onclick = async () => {
        const remark = prompt('Resolution remark (required) — how was it resolved?');
        if (remark === null) return;
        if (!remark.trim()) { alert('A remark is required to close an issue.'); return; }
        b.disabled = true;
        try {
          const res = await Api.post({ action: 'closeIssue', token: acc.token,
            issueId: b.dataset.id, remark: remark.trim() });
          if (res.ok) { alert('Issue closed.'); renderSectorDash(acc); }
          else alert('Could not close (' + res.code + ').');
        } catch (e) {
          alert('Needs internet — try again on network.');
        }
        b.disabled = false;
      };
    });
  }

  async function renderDash() {
    const accNow = active();
    if (accNow && accNow.user.role === 'SUPERVISOR') return renderSectorDash(accNow);
    $('dash-title').textContent = 'District Dashboard';
    const el = $('dash-content'), stale = $('dash-stale');
    el.innerHTML = '<p class="info">Loading district data&hellip;</p>';
    stale.textContent = '';
    stale.className = 'dash-stale';

    let meta = null, today = null;
    try {
      const t = Date.now();
      [meta, today] = await Promise.all([
        fetch('../summary/meta.json?t=' + t).then(r => r.ok ? r.json() : null),
        fetch('../summary/today.json?t=' + t).then(r => r.ok ? r.json() : null)
      ]);
    } catch (e) { /* offline */ }
    if (!today || !today.district) {
      el.innerHTML = '<p class="info">Could not load district data — the dashboard needs internet.</p>';
      return;
    }

    let org = await DB.kvGet('org');
    if (!org || Date.now() - org.at > 7 * 86400000) {
      try {
        const j = await (await fetch('../summary/org.json?t=' + Date.now())).json();
        org = { at: Date.now(), sectors: j.sectors || [], projects: j.projects || [] };
        await DB.kvSet('org', org);
      } catch (e) { org = org || { sectors: [], projects: [] }; }
    }
    const secName = c => { const s = (org.sectors || []).find(x => x.code === c); return s ? s.name : c; };
    const projName = c => { const p = (org.projects || []).find(x => x.code === c); return p ? p.name : c; };

    const dataMin = Math.round((Date.now() - new Date(today.generatedAt).getTime()) / 60000);
    const aliveMin = (meta && meta.checkedAt)
      ? Math.round((Date.now() - new Date(meta.checkedAt).getTime()) / 60000) : dataMin;
    stale.className = 'dash-stale ' + (aliveMin <= 40 ? 'ok' : aliveMin <= 90 ? 'warn' : 'err');
    stale.textContent = (aliveMin <= 40 ? '✓ SYSTEM LIVE' : aliveMin <= 90 ? '⚠ UPDATES DELAYED' : '✖ NOT UPDATING') +
      ' · DATA ' + (dataMin < 1 ? 'JUST NOW' : dataMin + ' MIN AGO');

    const d = today.district;
    const marked = d.in + d.late;
    const pct = d.expected ? Math.round(100 * marked / d.expected) : 0;
    const tile = (v, k, cls) =>
      '<div class="dtile ' + (cls || '') + '"><b>' + v + '</b><span>' + k + '</span></div>';

    let html = '';
    if (today.holiday) html += '<div class="dash-holiday">' + escH(today.holiday) + ' — holiday today</div>';
    html += '<div class="dash-bar-wrap"><div class="dash-bar"><i style="width:' + pct + '%"></i></div>' +
      '<div class="dash-bar-label"><b>' + marked + '</b> of <b>' + d.expected +
      '</b> marked IN · <b>' + pct + '%</b></div></div>';
    html += '<div class="dash-grid">' +
      tile(d.in, 'On time', 'ok') + tile(d.late, 'Late', 'warn') +
      tile(d.notMarked, 'Not marked', 'err') + tile(d.onLeave, 'On leave', '') +
      tile(d.out, 'Marked out', '') + tile((today.exceptions || []).length, 'Flagged', 'warn') +
      tile(d.outside, 'Outside fence', 'warn') + tile(d.unverified, 'GPS unverif.', '') +
      '</div>';

    if (today.rpt) {
      const stk = today.rpt.stock;
      html += '<div class="dash-h">AWC daily reports · ' + today.rpt.awcs + ' centres reported</div>' +
        '<div class="dash-grid">' +
        tile(today.rpt.children, 'Children', 'ok') + tile(today.rpt.pregnant, 'Pregnant', '') +
        tile(today.rpt.others, 'Others', '') + tile(today.rpt.meals, 'Meals', 'ok') +
        '</div>' +
        '<div class="dash-h">Closing stock at centres</div>' +
        (stk
          ? '<div class="dash-grid">' +
            tile(stk.eggs.cb, 'Eggs', '') + tile(stk.rice.cb + 'kg', 'Rice', '') +
            tile(stk.pulses.cb + 'kg', 'Pulses', '') + tile(stk.milk.cb + 'L', 'Milk', '') +
            '</div><div class="dash-grid">' +
            tile(stk.bal.cb + 'ml', 'Balamrutham', '') + tile(stk.balp.cb + 'ml', 'Balam. +', '') +
            tile(stk.eggs.used, 'Eggs used', 'warn') + tile(today.rpt.awcs, 'Reported', 'ok') +
            '</div>'
          : '<div class="dash-grid">' +
            tile(today.rpt.eggs || 0, 'Eggs', '') + tile((today.rpt.riceKg || 0) + 'kg', 'Rice', '') +
            tile((today.rpt.pulsesKg || 0) + 'kg', 'Pulses', '') + tile(today.rpt.awcs, 'Reported', 'ok') +
            '</div>');
    }

    html += '<div class="dash-h">Projects</div>' + (today.projects || []).map(p => {
      const m = p.in + p.late, pc2 = p.expected ? Math.round(100 * m / p.expected) : 0;
      return dashRow(projName(p.code), m, p.expected, pc2);
    }).join('');

    const secs = (today.sectors || []).filter(s => s.code && s.code !== '?' && s.expected > 0)
      .map(s => ({ name: secName(s.code), m: s.in + s.late, e: s.expected,
        pc: Math.round(100 * (s.in + s.late) / s.expected) }))
      .sort((a, b) => b.pc - a.pc);
    html += '<div class="dash-h">Best sectors</div>' +
      secs.slice(0, 5).map(s => dashRow(s.name, s.m, s.e, s.pc)).join('');
    html += '<div class="dash-h">Needs attention</div>' +
      secs.slice(-5).reverse().map(s => dashRow(s.name, s.m, s.e, s.pc)).join('');

    el.innerHTML = html;
  }

  /**
   * Background reminders use Periodic Background Sync (Chrome, installed PWA).
   * The browser decides actual firing times — best-effort by design; the
   * in-app banner is the guaranteed path. No push service involved (₹0).
   */
  function nudgeReminders() {
    const sw = navigator.serviceWorker;
    if (!sw) return;
    // controller is null on the very first load, before the worker has taken
    // control — fall back to the registration's active worker, so a newly
    // installed app's first session is not the one session with no reminder.
    if (sw.controller) {
      sw.controller.postMessage({ type: 'reminder-check' });
      return;
    }
    sw.ready.then(reg => {
      if (reg.active) reg.active.postMessage({ type: 'reminder-check' });
    }).catch(() => { /* no worker: the in-app banner still reminds */ });
  }

  async function registerPeriodicReminder() {
    try {
      const reg = await navigator.serviceWorker.ready;
      if ('periodicSync' in reg) {
        await reg.periodicSync.register('attendance-reminder', { minInterval: 60 * 60 * 1000 });
      }
    } catch (e) { /* unsupported browser: fine */ }
  }

  async function nextAction() {
    const t = todayCompact();
    const have = { IN: false, OUT: false };
    (await DB.all('queue')).concat(await DB.all('history')).forEach(r => {
      const p = String(r.key).split('_');
      if (p[0] === activeUid && p[1] === t) have[p[2]] = true;
    });
    if (!have.IN) return 'IN';
    if (!have.OUT) return 'OUT';
    return null;
  }

  async function renderStatus() {
    if (!active()) return;
    $('offline-banner').hidden = navigator.onLine;
    $('st-net').innerHTML = navigator.onLine ? '<b>Online</b>connection' : '<b>Offline</b>saved on phone';
    const pending = await DB.count('queue');
    const p = $('st-pending');
    p.innerHTML = '<b>' + pending + '</b>' + (Sync.isSyncing() ? 'sending…' : 'waiting to send');
    p.classList.toggle('warn', pending > 0);
    const last = await DB.kvGet('lastSync');
    $('st-lastsync').innerHTML = '<b>' + (last ? timeAgo(last) : '–') + '</b>last sync';
  }

  function timeAgo(ms) {
    const m = Math.floor((Date.now() - ms) / 60000);
    if (m < 1) return 'now';
    if (m < 60) return m + 'm ago';
    const h = Math.floor(m / 60);
    return h < 24 ? h + 'h ago' : Math.floor(h / 24) + 'd ago';
  }

  // ---------- switch user ----------
  async function showUsers() {
    const list = $('users-list');
    list.innerHTML = '';
    const queue = await DB.all('queue'); // add-user stays visible: the server
    // enforces the AWT+AWH pair limit and admins are legitimately unrestricted
    Object.keys(accounts).forEach(uid => {
      const u = accounts[uid].user;
      const pend = queue.filter(r => String(r.key).split('_')[0] === uid).length;
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'whoami-btn' + (uid === activeUid ? ' sel' : '');
      b.innerHTML = '<b>' + u.name + '</b><span>' +
        (u.cadre === 'AWT' ? 'Teacher (AWT)' : u.cadre === 'AWH' ? 'Helper (AWH)' : u.cadre) +
        (pend ? ' — ' + pend + ' waiting' : '') + '</span>';
      b.onclick = async () => {
        activeUid = uid;
        await saveAccounts();
        await goHome();
      };
      list.appendChild(b);
    });
    show('screen-users');
  }

  // ---------- marking ----------
  /** (Re)start GPS acquisition for the capture screen; retried on demand. */
  /**
   * Two fields the district could not previously answer the Committee with.
   * platformTag is OS major + browser major and nothing else: enough to tell
   * a fleet of old WebViews from a fleet of current ones, never the full
   * user-agent string of an identifiable employee.
   */
  function platformTag() {
    const ua = navigator.userAgent || '';
    const and = (ua.match(/Android\s+([\d.]+)/) || [])[1];
    const ios = (ua.match(/OS (\d+)[_\d]* like Mac/) || [])[1];
    const os = and ? 'Android ' + and : ios ? 'iOS ' + ios : 'Other';
    const cr = (ua.match(/Chrome\/(\d+)/) || [])[1];
    const sf = (ua.match(/Version\/(\d+)[\d.]* Mobile.*Safari/) || [])[1];
    // "; wv)" is how an Android WebView identifies itself - an app-embedded
    // browser that updates on a different schedule from Chrome.
    const wv = /;\s*wv\)/.test(ua) ? ' WebView' : '';
    const br = cr ? 'Chrome ' + cr + wv : sf ? 'Safari ' + sf : 'Other';
    return (os + ' / ' + br).slice(0, 40);
  }

  function onGeo(fix, err) { geoResult = fix; paintGps(fix, err); }

  function paintGps(fix, err) {
    const gpsLine = $('cam-gps');
    if (!gpsLine) return;
    if (fix) {
      gpsLine.textContent = fix.lat.toFixed(5) + ', ' + fix.lng.toFixed(5) +
        ' · ±' + Math.round(fix.accuracy) + ' m' +
        (fix.coarse ? ' (approximate — still improving)' : '');
      gpsLine.className = 'gps-line ' + (fix.coarse ? '' : 'ok');
      return;
    }
    if (err == null) {
      gpsLine.textContent = 'Getting GPS…';
      gpsLine.className = 'gps-line';
      return;
    }
    gpsLine.className = 'gps-line bad';
    gpsLine.textContent = err === 'INSECURE'
      ? 'This page is not on a secure (https) address, so the phone will not give its location. Open the app from the official link.'
      : err === 'DENIED'
        ? 'Location permission is blocked for this app. Allow it in the browser site settings, then try again.'
        : 'GPS not found — location is required. Move under open sky.';
  }

  function startGeoWatch(force) {
    // A hunt started on the home screen is usually already running and may
    // already hold a fix. Restarting it would discard that and make her wait
    // from zero again - which is what the retry path used to do.
    if (!force && Geo.running()) {
      geoResult = Geo.attach(onGeo);
      if (!geoResult) paintGps(null, null);
      geoPromise = Geo.settle(15000).then(g => { geoResult = g; return g; });
      return;
    }
    geoResult = null;
    paintGps(null, null);
    // The fix keeps improving while she takes the photo — every better
    // reading redraws this line, so what she sees is what will be filed.
    Geo.start(onGeo);
    geoPromise = Geo.settle(15000).then(g => { geoResult = g; return g; });
  }

  async function openCamera(title, face) {
    $('cam-title').textContent = title;
    $('cam-msg').textContent = '';
    show('screen-camera');

    startGeoWatch();

    try {
      await Camera.start($('cam-video'), face);
      $('cam-video').classList.toggle('rear', Camera.facing() !== 'user');
    } catch (e) {
      $('cam-msg').textContent = camMode === 'mark'
        ? 'Camera is required to mark attendance. Allow camera permission for this app, then try again.'
        : 'Camera not available — you can still save without a photo.';
    }
  }

  async function startMark() {
    if (!active()) { resetLogin(); show('screen-login'); return; }
    markType = await nextAction();
    if (!markType) return;
    // District rule 2026-08-20: OUT opens at 16:00 — no early day-close.
    if (markType === 'OUT') {
      const d = new Date();
      const hm = String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
      if (hm < '16:00') {
        alert('OUT attendance opens at 4:00 PM.');
        return;
      }
    }
    // District rule: OUT requires today's centre report to exist — AWT
    // (Teacher) only; the AWH is exempt. The report can be filled any time
    // of day; OUT is NOT chained after it — the worker marks OUT whenever
    // she actually leaves.
    if (markType === 'OUT' && active().user.cadre === 'AWT' && !(await reportDoneToday())) {
      openReport();
      $('rpt-msg').textContent = 'Complete today\'s report first — then mark OUT anytime.';
      return;
    }
    camMode = 'mark';
    openCamera(markType === 'IN' ? 'IN — take your photo' : 'OUT — take your photo', 'user');
  }

  async function doCapture() {
    const acc = active();
    if (!acc) { Camera.stop(); resetLogin(); show('screen-login'); return; }
    if (camMode === 'lvcert') { await captureLeaveCert(acc); return; }
    if (camMode !== 'mark') { await captureRptPhoto(acc); return; }
    setBusy('btn-capture', true, 'Saving…');
    try {
      const clientTs = localIso();
      // District order 2026-08-19: photo AND a GPS fix are mandatory for an
      // attendance mark. Geofence miss or poor accuracy still saves (flagged)
      // — only the complete ABSENCE of a fix or photo blocks, with retry.
      //
      // Committee point 3, 2026-08-30 - "delay in marking through photo
      // capture". This await is the delay: up to 15 s, behind a button that
      // said "Saving..." and no other explanation, so a working app looked
      // like a hung one. The wait itself cannot always be removed - a cold
      // receiver under a roof takes as long as it takes - but being kept in
      // the dark about it can be, and the seconds are now recorded so the
      // district can see the real distribution instead of anecdotes.
      const waitFrom = Date.now();
      let g = Geo.best();
      if (!g) {
        const tick = setInterval(() => {
          $('cam-msg').textContent = 'Waiting for the location — ' +
            Math.round((Date.now() - waitFrom) / 1000) + 's. Step outside or ' +
            'near a window; the photo saves by itself as soon as it arrives.';
        }, 1000);
        try { g = await geoPromise; } finally { clearInterval(tick); }
      }
      const gpsWaitSec = Math.round((Date.now() - waitFrom) / 1000);
      if (!g) {
        $('cam-msg').textContent = 'Location is required to mark attendance. ' +
          'Move near a window or open sky — GPS is retrying, then tap capture again.';
        startGeoWatch();
        return;
      }
      let photoBlob = null;
      const video = $('cam-video');
      if (video.srcObject && video.srcObject.active && video.videoWidth > 0) {
        // Burnt-in stamp reads like a register entry: place name (own AWC,
        // else nearest known centre) and the person's name — never raw
        // coordinates. Coordinates still travel inside the record.
        const stamp = [
          clientTs.slice(0, 16).replace('T', ' '),
          placeLine(g, acc.config),
          acc.user.name.slice(0, 28) + ' — ' + markType
        ];
        photoBlob = await Camera.capture(video, stamp, (acc.config && acc.config.photoMaxKB) || 60);
      }
      if (!photoBlob) {
        $('cam-msg').textContent = 'Photo is required to mark attendance. ' +
          'If the picture is black, tap the flip button or close and reopen the app.';
        return;
      }
      Camera.stop();
      Geo.stop();

      const record = {
        key: acc.user.id + '_' + todayCompact() + '_' + markType,
        type: markType,
        clientTs: clientTs,
        lat: g ? Number(g.lat.toFixed(6)) : '',
        lng: g ? Number(g.lng.toFixed(6)) : '',
        accuracy: g ? Math.round(g.accuracy) : '',
        netState: navigator.onLine ? 'ONLINE' : 'OFFLINE',
        tz: Geo.tz(),
        photoBlob: photoBlob,
        // Read here, not at sync time: a property set on a Blob is dropped by
        // IndexedDB's structured clone, so it has to become a plain field
        // before the record is queued.
        photoFp: (photoBlob && photoBlob.fp) || null,
        gpsWaitSec: gpsWaitSec,
        platform: platformTag()
      };
      await Sync.enqueue(record);

      $('success-text').textContent = markType + ' attendance saved';
      $('success-sub').textContent = navigator.onLine
        ? 'Sending to server…'
        : 'You are offline — it will be sent automatically when network returns.';
      show('screen-success');
      setTimeout(goHome, 2500);
    } finally {
      setBusy('btn-capture', false);
    }
  }

  // ---------- daily report (children / pregnant / others / meals) ----------
  /**
   * Done when any account on this phone has today's RPT record for this AWC
   * (queued or synced). A centre phone is shared by its AWT+AWH pair, so a
   * device-local check covers the real sharing case; the server additionally
   * dedupes per AWC when aggregating.
   */
  async function reportDoneToday() {
    const acc = active();
    const t = todayCompact();
    const myAwc = String(acc.user.awcId || '');
    const rows = (await DB.all('queue')).concat(await DB.all('history'));
    return rows.some(r => {
      const p = String(r.key).split('_');
      if (p[1] !== t || p[2] !== 'RPT') return false;
      return !r.awcId || !myAwc || String(r.awcId) === myAwc;
    });
  }

  function openReport() {
    $('rpt-msg').textContent = '';
    updateRptPhotoButtons();
    loadStockCarry();   // fire-and-forget: fills in when the answer lands
    show('screen-report');
  }

  // ---------- stock register: 6 items, Opening/Used/Received editable,
  // Closing auto-calculated (Opening + Received − Used) ----------
  // max = plausibility cap per AWC per day — values above it are almost
  // certainly typing errors (7,100 kg rice was really entered once).
  const STOCK_ITEMS = [
    { k: 'eggs', label: 'Eggs', unit: 'count', dec: false, max: 1000 },
    { k: 'rice', label: 'Rice', unit: 'KG', dec: true, max: 500 },
    { k: 'pulses', label: 'Pulses', unit: 'KG', dec: true, max: 100 },
    { k: 'bal', label: 'Balamrutham', unit: 'ml', dec: false, max: 25000 },
    { k: 'balp', label: 'Balamrutham +', unit: 'ml', dec: false, max: 25000 },
    { k: 'milk', label: 'Milk', unit: 'litres', dec: true, max: 100 }
  ];
  // Closing is entered, not derived. A computed closing can never contradict
  // the other three, which is precisely what the ledger check exists to find.
  const ST_COLS = ['ob', 'used', 'recd', 'cb'];

  function buildStockTable() {
    const t = $('stock-table');
    STOCK_ITEMS.forEach(it => {
      const tr = document.createElement('tr');
      tr.innerHTML = '<td class="item">' + it.label + '<small>' + it.unit + '</small></td>' +
        ST_COLS.map(c => '<td><input id="st-' + it.k + '-' + c +
          '" type="number" inputmode="' + (it.dec ? 'decimal' : 'numeric') +
          '" min="0" max="' + it.max + '"' + (it.dec ? ' step="0.5"' : '') +
          ' placeholder="0">' +
          (c === 'cb' ? '<span class="st-hint" id="st-' + it.k + '-hint"></span>' : '') +
          '</td>').join('');
      t.appendChild(tr);
      ST_COLS.forEach(c => $('st-' + it.k + '-' + c)
        .addEventListener('input', () => updateStockCb(it)));
    });
  }

  const stockVal = (it, c) => {
    const v = $('st-' + it.k + '-' + c).value.trim();
    return v === '' || isNaN(Number(v)) ? null : Number(v);
  };

  /** Opening + Received - Used. Shown beside the closing box as a hint only. */
  function stockExpected(it) {
    const ob = stockVal(it, 'ob'), used = stockVal(it, 'used'), recd = stockVal(it, 'recd');
    if (ob == null || used == null || recd == null) return null;
    return Math.round((ob + recd - used) * 10) / 10;
  }

  /**
   * Show the arithmetic next to what the worker typed, and mark a difference.
   * It is never corrected for her: a real difference is the finding, and
   * overwriting it would erase the only signal the ledger check has.
   */
  function updateStockCb(it) {
    const want = stockExpected(it);
    const got = stockVal(it, 'cb');
    const hint = $('st-' + it.k + '-hint');
    if (!hint) return;
    if (want == null) { hint.textContent = ''; hint.className = 'st-hint'; return; }
    hint.textContent = '= ' + want;
    const off = got != null && Math.abs(got - want) > 0.05;
    hint.className = 'st-hint' + (off ? ' off' : '') + (want < 0 ? ' neg' : '');
    hint.title = off
      ? 'Your count differs from Opening + Received - Used by ' +
        (Math.round((got - want) * 10) / 10) + '. That is recorded as entered.'
      : 'Opening + Received - Used';
  }

  /**
   * Committee point 2, 2026-08-30: "the closing balance of stock is not
   * automatically carried forward as the opening balance for the following
   * day." It was not - nothing read the last report, so six opening figures
   * were retyped from memory every morning and the ledger could never be
   * reconciled against itself.
   *
   * The server is the source of truth, because it survives a reinstalled app
   * and a changed handset. The last answer is kept on the phone as well and
   * used when there is no signal, which at report time is common. A locally
   * closed report writes its own closing straight into that cache, so a
   * centre offline for a week still opens each morning where it closed.
   *
   * Offered, never imposed: the figures land in editable boxes, and a worker
   * who counts something different types what she counted. That disagreement
   * is filed as CARRY_OFF for her supervisor - it is the finding, not an error.
   */
  let stockCarry = null;

  function carryKey(acc) { return 'carry_' + String(acc.user.awcId || ''); }

  async function loadStockCarry() {
    const acc = active();
    if (!acc) return;
    stockCarry = (await DB.kvGet(carryKey(acc))) || null;
    applyStockCarry();
    try {
      const res = await Api.post({ action: 'stockCarry', token: acc.token,
        awcId: acc.user.awcId });
      if (res && res.ok && res.carry) {
        // A local cache written by a report that has not synced yet can be
        // NEWER than the server's. Take the later of the two, never the
        // last one to arrive.
        if (!stockCarry || String(res.carry.date) >= String(stockCarry.date)) {
          stockCarry = res.carry;
          await DB.kvSet(carryKey(acc), stockCarry);
          applyStockCarry();
        }
      }
    } catch (e) { /* offline: the cached carry above already went in */ }
  }

  function applyStockCarry() {
    const note = $('st-carry-note');
    if (!stockCarry || !stockCarry.cb) { if (note) note.hidden = true; return; }
    let filled = 0;
    STOCK_ITEMS.forEach(it => {
      const v = stockCarry.cb[it.k];
      if (v == null) return;
      const box = $('st-' + it.k + '-ob');
      // Never overwrite something she has already typed.
      if (!box || box.value.trim() !== '') return;
      box.value = v;
      filled++;
      updateStockCb(it);
    });
    if (note) {
      const d = String(stockCarry.date || '');
      const shown = d.length === 8 ? d.slice(6, 8) + '-' + d.slice(4, 6) + '-' + d.slice(0, 4) : d;
      note.hidden = !filled;
      note.textContent = 'Opening carried forward from your closing balance of ' +
        shown + '. Correct any figure that does not match the store.';
    }
  }

  const RPT_KINDS = {
    child:  { btn: 'btn-rp-photo-child',  label: 'children photo',            stamp: 'CHILDREN PRESENT',    title: 'Children present — take photo' },
    preg:   { btn: 'btn-rp-photo-preg',   label: 'pregnant women photo',      stamp: 'PREGNANT WOMEN',      title: 'Pregnant women — take photo' },
    others: { btn: 'btn-rp-photo-others', label: 'other beneficiaries photo', stamp: 'OTHER BENEFICIARIES', title: 'Other beneficiaries — take photo' },
    meal:   { btn: 'btn-rp-photo-meal',   label: 'meal photo',                stamp: 'MEAL PREPARED',       title: 'Meal prepared — take photo' }
  };

  function updateRptPhotoButtons() {
    Object.keys(RPT_KINDS).forEach(k => {
      const d = RPT_KINDS[k], b = $(d.btn);
      b.textContent = rptPhotos[k]
        ? '✓ ' + d.label.charAt(0).toUpperCase() + d.label.slice(1) + ' taken — tap to retake'
        : rptCamFail[k]
          ? '⚠ Camera unavailable — ' + d.label + ' will be flagged'
          : '📷 Take ' + d.label + ' (live, geo-tagged)';
      b.classList.toggle('taken', !!rptPhotos[k]);
    });
  }

  function openRptCamera(kind) {
    camMode = 'rpt-' + kind;
    // Report photos shoot the room/food, not a selfie: default to the rear camera.
    openCamera(RPT_KINDS[kind].title, 'environment');
  }

  async function captureRptPhoto(acc) {
    setBusy('btn-capture', true, 'Saving…');
    try {
      const clientTs = localIso();
      const g = Geo.best() ||
        (await Promise.race([geoPromise, new Promise(r => setTimeout(() => r(null), 1500))]));
      const kind = camMode.slice(4); // 'rpt-child' -> 'child'
      const video = $('cam-video');
      if (video.srcObject && video.srcObject.active && video.videoWidth > 0) {
        const stamp = [
          clientTs.slice(0, 16).replace('T', ' '),
          placeLine(g, acc.config),
          RPT_KINDS[kind].stamp + ' — ' + acc.user.name.slice(0, 20)
        ];
        rptPhotos[kind] = await Camera.capture(video, stamp,
          (acc.config && acc.config.photoMaxKB) || 60);
        delete rptCamFail[kind];
        if (g) rptPhotos.geo = g;
      } else {
        // Camera broken/denied: never-block escape — the report may be
        // submitted without this photo and the server flags NO_PHOTO_*.
        rptCamFail[kind] = true;
      }
      Camera.stop();
      openReport();
      if (rptCamFail[kind]) {
        $('rpt-msg').textContent = 'No camera available — the report can be submitted; the missing photo will be flagged.';
      }
    } finally {
      setBusy('btn-capture', false);
    }
  }

  async function submitReport() {
    const acc = active();
    if (!acc) { resetLogin(); show('screen-login'); return; }
    const msg = $('rpt-msg');
    msg.textContent = '';
    if (await reportDoneToday()) {
      msg.textContent = 'Today\'s report is already submitted for this centre.';
      return;
    }
    const num = id => Math.min(999, Math.max(0, Math.round(Number($(id).value) || 0)));
    // District rule: EVERY field and ALL FOUR photos are compulsory. A value
    // of 0 is fine, but it must be typed — blank, negative or non-numeric
    // does not pass. Photos are excused only when the camera itself is
    // broken/denied (never-block): those sync flagged NO_PHOTO_*.
    const FIELD_LABELS = {
      'rp-children': 'children count', 'rp-pregnant': 'pregnant women count',
      'rp-others': 'other beneficiaries count', 'rp-meals': 'meals count'
    };
    const badValue = v => v.trim() === '' || isNaN(Number(v)) || Number(v) < 0;
    const missing = Object.keys(FIELD_LABELS)
      .filter(id => badValue($(id).value)).map(id => FIELD_LABELS[id])
      .concat(Object.keys(RPT_KINDS)
        .filter(k => !rptPhotos[k] && !rptCamFail[k]).map(k => RPT_KINDS[k].label));
    STOCK_ITEMS.forEach(it => {
      ST_COLS.forEach(c => {
        if (badValue($('st-' + it.k + '-' + c).value)) {
          missing.push(it.label + ' ' +
            { ob: 'opening', used: 'used', recd: 'received', cb: 'closing' }[c]);
        }
      });
    });
    if (missing.length) {
      msg.textContent = 'Required (0 allowed, blank/negative not): ' + missing.join(', ') + '.';
      return;
    }
    // stockExpected, NOT stockCb. The rename in v5.23 left this call pointing
    // at a function that no longer existed, and because it sits before the
    // try/catch below the ReferenceError escaped as an unhandled rejection:
    // the button did not even change to "Saving...". Between 29 Aug and
    // 1 Sep that silently cost the district ~600 daily returns and, through
    // the OUT gate, every Teacher's OUT mark. See the guard in initEvents.
    const shortItem = STOCK_ITEMS.find(it => (stockExpected(it) || 0) < 0);
    if (shortItem) {
      msg.textContent = shortItem.label + ': used is more than opening + received. Please correct.';
      return;
    }
    // Plausibility caps — a centre cannot hold 7,100 kg of rice; values above
    // the per-item maximum are typing mistakes and must be corrected.
    const COUNT_MAX = { 'rp-children': 150, 'rp-pregnant': 50, 'rp-others': 100, 'rp-meals': 300 };
    const overs = [];
    Object.keys(COUNT_MAX).forEach(id => {
      if (Number($(id).value) > COUNT_MAX[id]) {
        overs.push(FIELD_LABELS[id] + ' ' + $(id).value + ' (max ' + COUNT_MAX[id] + ')');
      }
    });
    STOCK_ITEMS.forEach(it => {
      ST_COLS.forEach(c => {
        const v = Number($('st-' + it.k + '-' + c).value);
        if (v > it.max) {
          overs.push(it.label + ' ' + (c === 'ob' ? 'opening' : c === 'used' ? 'used' : 'received') +
            ' ' + v + ' (max ' + it.max + ' ' + it.unit + ')');
        }
      });
    });
    if (overs.length) {
      msg.textContent = 'These values look wrong — please check and correct: ' + overs.join('; ') + '.';
      return;
    }
    const round1 = (v, dec) => dec ? Math.round(v * 10) / 10 : Math.round(v);
    const stock = {};
    STOCK_ITEMS.forEach(it => {
      stock[it.k] = {
        ob: Math.min(it.max, round1(stockVal(it, 'ob'), it.dec)),
        used: Math.min(it.max, round1(stockVal(it, 'used'), it.dec)),
        recd: Math.min(it.max, round1(stockVal(it, 'recd'), it.dec)),
        // Entered, not derived. Clamping this to the per-item cap while the
        // other three were free is what used to manufacture ledger drift.
        cb: Math.min(it.max, round1(stockVal(it, 'cb'), it.dec))
      };
    });
    setBusy('btn-rp-submit', true, 'Saving report…');
    try {
      const g = rptPhotos.geo || Geo.best() || (await Geo.once(5000));
      const record = {
        key: acc.user.id + '_' + todayCompact() + '_RPT',
        type: 'RPT',
        clientTs: localIso(),
        lat: g ? Number(g.lat.toFixed(6)) : '',
        lng: g ? Number(g.lng.toFixed(6)) : '',
        accuracy: g ? Math.round(g.accuracy) : '',
        netState: navigator.onLine ? 'ONLINE' : 'OFFLINE',
        awcId: String(acc.user.awcId || ''),
        children: num('rp-children'), pregnant: num('rp-pregnant'),
        others: num('rp-others'), meals: num('rp-meals'),
        // legacy single-value stock columns keep older consumers working:
        // they now carry the CLOSING balances
        eggs: stock.eggs.cb, riceKg: stock.rice.cb, pulsesKg: stock.pulses.cb,
        stock: stock,
        photoBlob: rptPhotos.child, photoBlob2: rptPhotos.meal,
        photoBlob3: rptPhotos.preg, photoBlob4: rptPhotos.others,
        photoFp: (rptPhotos.child && rptPhotos.child.fp) || null,
        photoFp2: (rptPhotos.meal && rptPhotos.meal.fp) || null,
        photoFp3: (rptPhotos.preg && rptPhotos.preg.fp) || null,
        photoFp4: (rptPhotos.others && rptPhotos.others.fp) || null
      };
      await Sync.enqueue(record);
      // Written before the record has reached the server: tomorrow's opening
      // must not depend on tonight's signal.
      stockCarry = { date: todayCompact(),
        cb: STOCK_ITEMS.reduce((o, it) => { o[it.k] = stock[it.k].cb; return o; }, {}) };
      await DB.kvSet(carryKey(acc), stockCarry);
      ['rp-children', 'rp-pregnant', 'rp-others', 'rp-meals'].forEach(id => { $(id).value = ''; });
      STOCK_ITEMS.forEach(it => {
        ST_COLS.forEach(c => { $('st-' + it.k + '-' + c).value = ''; });
        updateStockCb(it);
      });
      rptPhotos = { child: null, preg: null, others: null, meal: null, geo: null };
      rptCamFail = {};

      $('success-text').textContent = 'Daily report saved';
      $('success-sub').textContent = navigator.onLine
        ? 'Sending to server…'
        : 'You are offline — it will be sent automatically when network returns.';
      show('screen-success');
      setTimeout(goHome, 1800);
    } finally {
      setBusy('btn-rp-submit', false);
    }
  }

  // ---------- history & menu ----------
  async function showHistory() {
    const list = $('history-list');
    list.innerHTML = '';
    const mine = r => String(r.key).split('_')[0] === activeUid;
    const items = (await DB.all('history')).filter(mine).map(r => ({ r: r, synced: true }))
      .concat((await DB.all('queue')).filter(mine).map(r => ({ r: r, synced: false })))
      .sort((a, b) => a.r.key < b.r.key ? 1 : -1)
      .slice(0, 70);
    if (!items.length) list.innerHTML = '<li>No records on this phone yet.</li>';
    items.forEach(it => {
      const p = it.r.key.split('_');
      const li = document.createElement('li');
      li.innerHTML = '<span class="tag">' + p[2] + '</span>' +
        '<span>' + p[1].slice(6) + '-' + p[1].slice(4, 6) + '-' + p[1].slice(0, 4) +
        ' ' + String(it.r.clientTs || '').slice(11, 16) + '</span>' +
        (it.synced ? '<span class="sync">sent ✓</span>' : '<span class="pend">waiting…</span>');
      list.appendChild(li);
    });
    show('screen-history');
  }

  function showMenu() {
    const acc = active();
    $('menu-user').textContent = acc.user.name + ' (' + acc.user.id + ') — ' +
      acc.user.cadre + ', ' + (acc.user.awcName || acc.user.sector);
    $('menu-version').textContent = 'App version ' + window.APP_CONFIG.VERSION +
      (window.APP_CONFIG.DEMO ? ' — DEMO MODE (no server)' : '');
    $('btn-demo-reset').hidden = !window.APP_CONFIG.DEMO;
    $('btn-test-reset').hidden = acc.user.role !== 'ADMIN';
    show('screen-menu');
    renderAdvList(acc);
  }

  // bootDone runs whether init() finished or failed; a failure is passed on
  // untouched, so it still reaches the crash surface as it always did.
  document.addEventListener('DOMContentLoaded', () => {
    init().then(bootDone, e => { bootDone(); throw e; });
  });

  return {
    renderStatus: renderStatus,
    onAuthLost: onAuthLost,
    onSynced: onSynced,
    get accounts() { return accounts; },
    get activeConfig() { const a = active(); return a ? a.config : null; }
  };
})();
