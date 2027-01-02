'use strict';
/**
 * Monitoring console. Reads pre-computed summary JSON (never the raw Marks
 * sheet); names and phones come only from the authenticated nameMap call, so
 * the public JSON stays pseudonymous. Server enforces scope — this UI only
 * decides what to draw.
 */
const App = (() => {
  const $ = id => document.getElementById(id);
  const esc = s => String(s == null ? '' : s).replace(/[&<>"]/g,
    c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  let token = sessionStorage.getItem('cons_token') || null;
  let me = JSON.parse(sessionStorage.getItem('cons_me') || 'null');
  let names = null;        // nameMap result: users, awcs, projects, sectors
  let today = null, meta = null, nightlyExc = [];
  let orgData = null;      // org.json (sector/project names, schedules)
  let drill = { level: 'district', code: null };
  let monthData = null;
  let loginSel = null;
  let reportRows = null, reportHead = null;
  let refreshTimer = null;

  // ---------------- login ----------------
  function resetLogin() {
    loginSel = null;
    $('whoami-block').hidden = true;
    $('newpin-block').hidden = true;
    $('pin-block').hidden = false;
    $('login-msg').textContent = '';
  }

  function renderWhoami(users) {
    const list = $('whoami-list');
    list.innerHTML = '';
    users.forEach(u => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = loginSel === u.id ? 'sel' : '';
      b.textContent = u.name + ' (' + u.cadre + ')';
      b.onclick = () => { loginSel = u.id; renderWhoami(users); };
      list.appendChild(b);
    });
    $('whoami-block').hidden = false;
  }

  async function doLogin() {
    const phone = $('in-phone').value.trim();
    const msg = $('login-msg');
    msg.textContent = '';
    if (!/^\d{10}$/.test(phone)) { msg.textContent = 'Enter the 10-digit mobile number.'; return; }

    const body = { action: 'login', phone: phone, deviceId: 'console-' + phone };
    if (loginSel) body.userId = loginSel;
    if (!$('newpin-block').hidden) {
      const p1 = $('in-newpin').value.trim(), p2 = $('in-newpin2').value.trim();
      if (!/^\d{4}$/.test(p1)) { msg.textContent = 'PIN must be exactly 4 digits.'; return; }
      if (p1 !== p2) { msg.textContent = 'The two PINs do not match.'; return; }
      body.newPin = p1;
    } else {
      const pin = $('in-pin').value.trim();
      if (pin && !/^\d{4}$/.test(pin)) { msg.textContent = 'PIN must be exactly 4 digits.'; return; }
      if (pin) body.pin = pin;
      // Empty PIN still submits: the server decides between CHOOSE_USER,
      // SET_PIN_REQUIRED (first login) and PIN_REQUIRED.
    }

    $('btn-login').disabled = true;
    try {
      const res = await Api.post(body);
      if (res.ok) {
        if (res.config.user.role === 'FIELD') {
          msg.textContent = 'This console is for supervisors and admin. Please use the attendance app.';
          return;
        }
        token = res.token;
        me = res.config.user;
        sessionStorage.setItem('cons_token', token);
        sessionStorage.setItem('cons_me', JSON.stringify(me));
        resetLogin();
        await boot();
        return;
      }
      if (res.code === 'CHOOSE_USER') {
        renderWhoami(res.users || []);
        msg.textContent = 'Choose your account above, then sign in.';
      } else if (res.code === 'SET_PIN_REQUIRED') {
        if (res.userId) loginSel = res.userId;
        $('newpin-block').hidden = false;
        $('pin-block').hidden = true;
        msg.textContent = 'First login: set your PIN.';
      } else {
        msg.textContent = {
          NO_USER: 'Number not registered.', PIN_REQUIRED: 'Enter your 4-digit PIN.',
          WRONG_PIN: 'Wrong PIN.' + (res.left ? ' Attempts left: ' + res.left : ''),
          LOCKED: 'Locked after failed attempts. Try again in 15 minutes.',
          RATE_LIMIT: 'Too many attempts, wait an hour.', INACTIVE: 'Account deactivated.',
          DEVICE_MISMATCH: 'Account bound to another device — ask admin to unbind.'
        }[res.code] || ('Login failed (' + res.code + ').');
      }
    } catch (e) {
      msg.textContent = 'Cannot reach the server. Check connection.';
    } finally {
      $('btn-login').disabled = false;
    }
  }

  function doLogout() {
    if (token) Api.post({ action: 'logout', token: token }).catch(() => {});
    token = null; me = null; names = null;
    sessionStorage.removeItem('cons_token');
    sessionStorage.removeItem('cons_me');
    $('main').hidden = true;
    $('btn-logout').hidden = true;
    $('head-user').textContent = '';
    $('screen-login').hidden = false;
  }

  function authLost() {
    doLogout();
    $('login-msg').textContent = 'Session expired — sign in again.';
  }

  // ---------------- boot & data ----------------
  async function boot() {
    // District decision 2026-08-18: supervisors work ONLY in the mobile app
    // (sector counts + issue flagging live there). The console is for the
    // district admin team and CDPOs.
    if (me && me.role === 'SUPERVISOR') {
      doLogout();
      $('login-msg').textContent =
        'Supervisors use the mobile app — your sector view and issue flagging are on your phone.';
      return;
    }
    const nm = await Api.post({ action: 'nameMap', token: token });
    if (!nm.ok) { authLost(); return; }
    names = nm;
    $('screen-login').hidden = true;
    $('main').hidden = false;
    $('btn-logout').hidden = false;
    $('head-user').textContent = me.name + ' (' + me.role + ')';
    $('tab-admin').hidden = false; // server scopes what each role can actually do
    // Performance tab: ADMIN only. This used to be gated on one hardcoded
    // mobile number — which console/js/app.js serves to every visitor of the
    // public Pages site, so the number was readable by anyone who opened the
    // file. Role is the right gate anyway now that the district has more than
    // one admin, and the server scopes what the tab can actually read.
    $('tab-perf').hidden = !(me.role === 'ADMIN' || window.CONSOLE_CONFIG.DEMO);
    $('tab-health').hidden = me.role !== 'ADMIN';
    $('tab-mockloc').hidden = me.role !== 'ADMIN';
    $('tab-notices').hidden = !(me.role === 'ADMIN' || me.role === 'CDPO');
    $('tab-advisory').hidden = !(me.role === 'ADMIN' || me.role === 'CDPO');
    fillMonthControls();
    fillReportControls();
    fillRegisterControls();
    fillRptControls();
    fillVerifyControls();
    initNewUserForm();
    initPostings();
    initScrollHints();
    fillAnalyticsControls();
    fillAwcPicker();
    await refreshAll();
    // The published data regenerates every ~5 min; the screen re-reads it
    // every 30 s so nobody ever presses Refresh.
    clearInterval(refreshTimer);
    refreshTimer = setInterval(() => {
      if (!document.hidden && token) refreshAll();
    }, 30000);
  }

  async function refreshAll() {
    [meta, today, orgData] = await Promise.all([
      Api.fetchJson('summary/meta.json'),
      Api.fetchJson('summary/today.json'),
      orgData ? Promise.resolve(orgData) : Api.fetchJson('summary/org.json')
    ]);
    const exc = await Api.fetchJson('summary/exceptions.json');
    nightlyExc = (exc && exc.open) || [];
    renderStale();
    renderToday();
    renderExceptions();
    // Daily reports render on first open of their tab — the archive is up to
    // six month files and nobody should pay for it just by logging in.
  }

  function renderStale() {
    const b = $('stale-banner');
    if (!today || !today.generatedAt) {
      b.hidden = false;
      b.className = 'banner err';
      b.textContent = 'No summary data published yet — check the Apps Script triggers and GitHub token.';
      return;
    }
    // Liveness (checkedAt heartbeat) and data age (generatedAt) are
    // different things: idle-but-healthy must not look like a failure.
    const dataTime = new Date(today.generatedAt);
    const checked = (meta && meta.checkedAt) ? new Date(meta.checkedAt) : dataTime;
    const aliveMin = Math.round((Date.now() - checked.getTime()) / 60000);
    const hhmm = d => d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    b.hidden = false;
    const dataMin = Math.round((Date.now() - dataTime.getTime()) / 60000);
    if (aliveMin <= 40) {
      b.className = 'banner ok';
      b.textContent = '✓ System live. Attendance as of ' + hhmm(dataTime) +
        ' (' + (dataMin < 1 ? 'just now' : dataMin + ' min ago') +
        ') — nothing new since then; updates land within ~5 minutes of any mark.';
    } else if (aliveMin <= 90) {
      b.className = 'banner warn';
      b.textContent = 'Updates delayed — last server check ' + aliveMin +
        ' min ago (data as of ' + hhmm(dataTime) + ').';
    } else {
      b.className = 'banner err';
      b.textContent = 'Not updating — last server check ' + aliveMin + ' min ago. ' +
        'Check the Apps Script triggers and GitHub token. Data shown is from ' + hhmm(dataTime) + '.';
    }
  }

  // ---------------- helpers ----------------
  const userName = uid => (names.users[uid] && names.users[uid].n) || uid;
  const awcName = a => (names.awcs[a] && names.awcs[a].n) ||
    (window._org && window._org.awcs[a] && window._org.awcs[a].n) || a || '';
  const sectorName = sc => {
    const s = (names.sectors || []).find(x => x.code === sc);
    return s ? s.name : sc;
  };
  /** Multi-sector charge lists render compactly, never as a wall of codes. */
  const sectorDisplay = sc => {
    const parts = String(sc || '').split(',').map(x => x.trim()).filter(Boolean);
    if (parts.length <= 1) return sectorName(sc);
    if (parts.length >= 27) return 'All sectors (27)';
    return sectorName(parts[0]) + ' +' + (parts.length - 1) + ' more';
  };
  const projectName = pc => {
    const p = (names.projects || []).find(x => x.code === pc);
    return p ? p.name : pc;
  };
  const inScopeUid = uid => !!names.users[uid];

  function statusTag(st) { return '<span class="tag ' + esc(st) + '">' + esc(st.replace('_', ' ')) + '</span>'; }
  function gfTag(gf) { return gf ? '<span class="tag ' + esc(gf) + '">' + esc(gf) + '</span>' : ''; }
  function ratePill(pct) {
    return '<span class="pill-rate ' +
      (pct >= 85 ? 'pr-good' : pct >= 70 ? 'pr-mid' : 'pr-bad') + '">' + pct + '%</span>';
  }

  function downloadCsv(name, rows) {
    const csv = rows.map(r => r.map(c => {
      const s = String(c == null ? '' : c);
      return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    }).join(',')).join('\r\n');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob(['﻿' + csv], { type: 'text/csv' }));
    a.download = name;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  // ---------------- Today / Dashboard ----------------

  function bigcard(cls, k, v, sub) {
    return '<div class="bigcard ' + cls + '"><div class="k">' + esc(k) + '</div>' +
      '<div class="v">' + esc(v) + '</div>' + (sub ? '<div class="sub">' + esc(sub) + '</div>' : '') + '</div>';
  }

  /**
   * Arrival/departure time bands are an ORDERED scale, not a set of identities:
   * "before 9:00" and "after 11:00" are the two ends of one axis. A donut in
   * five unrelated hues said they were five separate things and hid the shape.
   * Columns on a single-hue ramp show the distribution at a glance.
   */
  function bandsChart(buckets, emptyMsg) {
    if (!buckets.some(b => b.value > 0)) return Charts.empty(emptyMsg);
    return Charts.bar(buckets.map((b, i) => ({
      label: b.label, value: b.value,
      title: (b.full || b.label) + ': ' + b.value,
      color: Charts.ORD[Math.min(i, Charts.ORD.length - 1)]
    })));
  }

  function trendSVG(inTimes, opts) {
    opts = opts || {};
    const word = opts.word || 'IN';
    const col = opts.color || Charts.PAL[0];
    if (!inTimes.length) return '<p class="info">No ' + word + ' marks yet today.</p>';
    const mins = inTimes.map(t => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5))).sort((a, b) => a - b);
    const start = (opts.startH || 6) * 60, end = (opts.endH || 18) * 60, W = 340, H = 130, PB = 22, PL = 30;
    const x = m => PL + Math.min(1, Math.max(0, (m - start) / (end - start))) * (W - PL - 8);
    const y = c => (H - PB) - (c / mins.length) * (H - PB - 12);
    // A cumulative curve needs a run to be a curve. With one or two marks the
    // line would sweep up from the window's start hour, implying arrivals that
    // never happened — so start the path at the first actual mark.
    let path = 'M' + x(mins[0]).toFixed(1) + ',' + (H - PB);
    mins.forEach((m, i) => { path += ' L' + x(m).toFixed(1) + ',' + y(i + 1).toFixed(1); });
    const area = path + ' L' + x(mins[mins.length - 1]).toFixed(1) + ',' + (H - PB) + ' Z';
    const cumLabel = mins.length + ' marked ' + word;
    let labels = '';
    for (let h = start / 60; h <= end / 60; h += 3) {
      const tx = x(h * 60);
      // The last tick would otherwise be clipped by the viewBox edge.
      const anchor = tx > W - 24 ? 'end' : (tx < PL + 12 ? 'start' : 'middle');
      labels += '<text class="c-tick" x="' + tx.toFixed(0) + '" y="' + (H - 6) +
        '" text-anchor="' + anchor + '">' + h + ':00</text>';
    }
    // Single-hue wash under the curve, fading to nothing at the baseline —
    // decoration that cannot imply a value the data does not hold.
    const gid = 'tg' + (trendSeq++);
    const lastX = x(mins[mins.length - 1]), lastY = y(mins.length);
    return '<svg class="c-line" viewBox="0 0 ' + W + ' ' + H + '" role="img">' +
      '<defs><linearGradient id="' + gid + '" x1="0" y1="0" x2="0" y2="1">' +
        '<stop offset="0%" style="stop-color:' + col + ';stop-opacity:.34"/>' +
        '<stop offset="100%" style="stop-color:' + col + ';stop-opacity:0"/></linearGradient></defs>' +
      '<line class="c-grid" x1="' + PL + '" y1="' + (H - PB) + '" x2="' + (W - 6) +
        '" y2="' + (H - PB) + '"/>' +
      '<path d="' + area + '" fill="url(#' + gid + ')"/>' +
      '<path d="' + path + '" fill="none" style="stroke:' + col +
        '" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>' +
      '<circle class="c-enddot" cx="' + lastX.toFixed(1) + '" cy="' + lastY.toFixed(1) +
        '" r="4.5" style="fill:' + col + '"/>' +
      '<text class="c-endlab" x="' + Math.min(W - 8, lastX + 10).toFixed(1) + '" y="' +
        // Above the dot normally; below it when the curve has run to the top,
        // where the label would otherwise sit outside the viewBox.
        (lastY - 10 < 14 ? lastY + 16 : lastY - 10).toFixed(1) +
        '" text-anchor="' + (lastX > W - 90 ? 'end' : 'start') + '">' +
        esc(cumLabel) + '</text>' +
      labels + '</svg>';
  }
  let trendSeq = 0;

  function renderCharts(rows) {
    const inTimes = rows.map(e => e.in).filter(Boolean);
    // Short axis labels, full range in the tooltip: five long labels across one
    // card overlap each other into an unreadable smear.
    const buckets = [
      { label: '<9:00', full: 'Before 9:00', value: 0 },
      { label: '9–9:30', full: '9:00–9:30', value: 0 },
      { label: '9:30–10', full: '9:30–10:00', value: 0 },
      { label: '10–11', full: '10:00–11:00', value: 0 },
      { label: '>11:00', full: 'After 11:00', value: 0 }
    ];
    inTimes.forEach(t => {
      const m = Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
      buckets[m < 540 ? 0 : m < 570 ? 1 : m < 600 ? 2 : m < 660 ? 3 : 4].value++;
    });
    $('chart-intime').innerHTML = bandsChart(buckets, 'No IN marks yet today.');
    $('chart-trend').innerHTML = trendSVG(inTimes);

    // OUT mirrors of the two charts above; buckets follow the OUT window
    // (out_start 15:30 · out_end 17:30 in the default schedule).
    const outTimes = rows.map(e => e.out).filter(Boolean);
    const outBuckets = [
      { label: '<15:30', full: 'Before 15:30', value: 0 },
      { label: '15:30–16:30', full: '15:30–16:30', value: 0 },
      { label: '16:30–17:30', full: '16:30–17:30', value: 0 },
      { label: '>17:30', full: 'After 17:30', value: 0 }
    ];
    outTimes.forEach(t => {
      const m = Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
      outBuckets[m < 930 ? 0 : m < 990 ? 1 : m < 1050 ? 2 : 3].value++;
    });
    $('chart-outtime').innerHTML = bandsChart(outBuckets, 'No OUT marks yet today.');
    $('chart-outtrend').innerHTML = trendSVG(outTimes,
      { word: 'OUT', startH: 12, endH: 21, color: Charts.PAL[1] });

    // Sector Top-10 (horizontal — sector names stay readable) and project
    // bars, per the district's BI sample. The '?' bucket (users with no
    // sector — a master-data error) never charts.
    const secBars = today.sectors.filter(s => s.code && s.code !== '?').map(s => ({
      label: sectorName(s.code),
      title: sectorName(s.code) + ': ' + (s.in + s.late) + '/' + s.expected + ' marked',
      value: s.expected ? Math.round(100 * (s.in + s.late) / s.expected) : 0
    })).sort((a, b) => b.value - a.value).slice(0, 10);
    // One series, one colour. Giving each bar its own hue would encode length
    // twice and spend the only free channel saying nothing new.
    $('chart-sector').innerHTML = secBars.some(b => b.value > 0)
      ? Charts.hbar(secBars, { pct: true, color: Charts.PAL[0] })
      : Charts.empty('No sector has marks yet today.');

    const projBars = today.projects.filter(p => p.code && p.code !== '?').map(p => ({
      label: projectName(p.code),
      title: projectName(p.code) + ': ' + (p.in + p.late) + ' of ' + p.expected + ' marked IN',
      value: p.in + p.late
    }));
    $('chart-project').innerHTML = projBars.some(b => b.value > 0)
      ? Charts.hbar(projBars, { color: Charts.PAL[1] })
      : Charts.empty('No marks yet today.');

    // Geofence verification and status donuts fill the remaining grid cells.
    const gf = { INSIDE: 0, OUTSIDE: 0, UNVERIFIED: 0 };
    rows.forEach(e => { if (e.gf && gf[e.gf] != null) gf[e.gf]++; });
    $('chart-verify').innerHTML = Charts.stack([
      { label: 'Inside fence', value: gf.INSIDE, color: Charts.STATUS.ok },
      { label: 'Outside fence', value: gf.OUTSIDE, color: Charts.STATUS.warn },
      { label: 'GPS unverified', value: gf.UNVERIFIED, color: Charts.STATUS.idle }
    ], { center: gf.INSIDE + gf.OUTSIDE + gf.UNVERIFIED, centerLabel: 'marked',
      emptyMsg: 'No marks yet today.' });

    const st = { PRESENT: 0, LATE: 0, ON_LEAVE: 0, NOT_MARKED: 0 };
    rows.forEach(e => { if (!e.x && st[e.st] != null) st[e.st]++; });
    // Part-to-whole across the whole roll: one bar reads the split faster than
    // a ring, and the four shares stay comparable when three of them are small.
    $('chart-status').innerHTML = Charts.stack([
      { label: 'On time', value: st.PRESENT, color: Charts.STATUS.ok },
      { label: 'Late', value: st.LATE, color: Charts.STATUS.warn },
      { label: 'On leave', value: st.ON_LEAVE, color: Charts.STATUS.idle },
      { label: 'Not marked', value: st.NOT_MARKED, color: Charts.STATUS.bad }
    ], { center: st.PRESENT + st.LATE + st.ON_LEAVE + st.NOT_MARKED,
      centerLabel: 'on the rolls', emptyMsg: 'No staff in view.' });

    // ---- second-row fillers: reports, beneficiaries, stock, OUT, adoption,
    // bottom sectors — all from today.json, no extra requests.
    const rpt = today.rpt || {};
    const totalAwcs = names && names.awcs ? Object.keys(names.awcs).length : 0;
    // A two-slice ring is a stat tile in a costume — show the ratio itself.
    $('chart-rptprog').innerHTML = totalAwcs
      ? Charts.meter(rpt.awcs || 0, totalAwcs, { color: Charts.STATUS.ok, unit: 'centres',
          foot: Math.max(0, totalAwcs - (rpt.awcs || 0)) + ' centres still to report today' })
      : Charts.empty('No AWC list loaded.');

    $('chart-benef').innerHTML = (rpt.awcs || 0)
      ? Charts.bar([
          { label: 'Children', value: rpt.children || 0 },
          { label: 'Pregnant', value: rpt.pregnant || 0 },
          { label: 'Others', value: rpt.others || 0 },
          { label: 'Meals', value: rpt.meals || 0 }
        ], { color: Charts.PAL[0] })
      : Charts.empty('No reports yet today.');

    const stk = rpt.stock || {};
    const stkDef = [['eggs', 'Eggs', ''], ['rice', 'Rice', ' kg'], ['pulses', 'Pulses', ' kg'],
      ['bal', 'Balamrutham', ' ml'], ['balp', 'Balamrutham+', ' ml'], ['milk', 'Milk', ' L']];
    $('chart-stockused').innerHTML = stkDef.some(d => stk[d[0]] && stk[d[0]].used)
      ? Charts.bar(stkDef.map(d => ({
          label: d[1].slice(0, 6), value: (stk[d[0]] && stk[d[0]].used) || 0,
          title: d[1] + ' used: ' + ((stk[d[0]] && stk[d[0]].used) || 0) + d[2]
        })), { color: Charts.PAL[1] })
      : Charts.empty('No stock usage reported yet.');

    const outDone = rows.filter(e => e.out).length;
    const stillIn = rows.filter(e => (e.st === 'PRESENT' || e.st === 'LATE') && !e.out).length;
    $('chart-outdone').innerHTML = (outDone + stillIn)
      ? Charts.meter(outDone, outDone + stillIn, { color: Charts.PAL[0], unit: 'staff',
          foot: stillIn + ' still to mark OUT' })
      : Charts.empty('Nobody has marked yet.');

    $('chart-adopt').innerHTML = (today.adopt && today.adopt.staff)
      ? Charts.stack([
          { label: 'Installed app', value: today.adopt.app || 0, color: Charts.STATUS.ok },
          { label: 'Chrome only', value: today.adopt.chrome || 0, color: Charts.STATUS.warn },
          { label: 'Never logged in',
            value: Math.max(0, today.adopt.staff - today.adopt.onboarded), color: Charts.STATUS.bad }
        ], { center: today.adopt.staff, centerLabel: 'staff', emptyMsg: 'No adoption data yet.' })
      : Charts.empty('No adoption data yet.');

    const lowBars = today.sectors.filter(s => s.code && s.code !== '?' && s.expected > 0).map(s => ({
      label: sectorName(s.code),
      title: sectorName(s.code) + ': ' + (s.in + s.late) + '/' + s.expected + ' marked',
      value: s.expected ? Math.round(100 * (s.in + s.late) / s.expected) : 0
    })).sort((a, b) => a.value - b.value).slice(0, 10);
    // Red is a status colour here and means it: these are the sectors to chase.
    $('chart-sector-low').innerHTML = lowBars.length
      ? Charts.hbar(lowBars, { pct: true, color: Charts.STATUS.bad })
      : Charts.empty('No sectors to show.');
  }

  function renderToday() {
    if (!today) { $('today-table').innerHTML = '<p class="info">No data.</p>'; return; }

    // Supervisors land on their own sector; CDPOs on their project.
    if (drill.level === 'district' && me.role === 'SUPERVISOR') drill = { level: 'sector', code: me.sector };
    if (drill.level === 'district' && me.role === 'CDPO') drill = { level: 'project', code: me.project };

    let agg = today.district;
    if (drill.level === 'project') {
      agg = (today.projects.find(p => p.code === drill.code)) || agg;
    } else if (drill.level === 'sector') {
      agg = (today.sectors.find(s => s.code === drill.code)) || agg;
    }

    const scopeRows = today.users.filter(e => inScopeUid(e.id));
    const staffCount = Object.keys(names.users).filter(id => names.users[id].r === 'FIELD').length;
    const awcCount = Object.keys(names.awcs || {}).length;
    const onLeave = agg.onLeave || 0;
    const note = $('holiday-note');
    if (today.holiday) {
      note.hidden = false;
      note.textContent = '🎉 Today is ' + today.holiday + ' — a holiday. Attendance is not expected; ' +
        'marks below are voluntary duty.';
      $('today-cards').innerHTML =
        bigcard('bc-teal', 'Voluntary marks today', agg.in + agg.late, 'IN marks on this holiday') +
        bigcard('bc-blue', 'On approved leave', onLeave, '') +
        bigcard('bc-maroon', 'Registered employees', staffCount, 'AWT + AWH on the rolls') +
        bigcard('bc-grey', 'Registered AWCs', awcCount, 'centres in scope');
    } else {
      note.hidden = true;
      $('today-cards').innerHTML =
        bigcard('bc-teal', 'Present today', agg.in + agg.late, 'on time ' + agg.in + ' · late ' + agg.late) +
        bigcard('bc-red', 'Not marked', agg.notMarked, 'of ' + agg.expected + ' expected') +
        bigcard('bc-blue', 'On leave', onLeave, 'approved applications') +
        bigcard('bc-olive', 'Marked OUT', agg.out, 'day complete') +
        bigcard('bc-maroon', 'Registered employees', staffCount, 'AWT + AWH on the rolls') +
        bigcard('bc-grey', 'Flagged marks', agg.outside + agg.unverified,
          'outside fence ' + agg.outside + ' · GPS unverified ' + agg.unverified);
    }
    // Launch adoption: staff who completed first login + device-bound phones.
    if (today.adopt && drill.level === 'district') {
      $('today-cards').innerHTML +=
        bigcard('bc-blue', 'App adoption — logged in', today.adopt.onboarded,
          'field staff & supervisors with first login done · ' + today.adopt.devices + ' devices bound' +
          (today.adopt.app != null
            ? ' · installed app ' + today.adopt.app + ' · Chrome only ' + today.adopt.chrome : ''));
    }
    // AWC daily reports (children / pregnant / others / meals) — district-wide
    // totals from today.json; present only after the reporting backend ships.
    if (today.rpt && drill.level === 'district') {
      $('today-cards').innerHTML +=
        bigcard('bc-teal', 'Children present', today.rpt.children,
          'reported by ' + today.rpt.awcs + ' of ' + awcCount + ' AWCs') +
        bigcard('bc-maroon', 'Pregnant women', today.rpt.pregnant,
          'other beneficiaries ' + today.rpt.others) +
        bigcard('bc-olive', 'Meals prepared', today.rpt.meals, 'as reported by centres') +
        bigcard('bc-blue', 'Eggs in stock', today.rpt.eggs || 0,
          'rice ' + (today.rpt.riceKg || 0) + ' kg · pulses ' + (today.rpt.pulsesKg || 0) + ' kg');
    }
    renderCharts(scopeRows);

    const crumb = [];
    if (me.role === 'ADMIN' || me.role === 'CDPO') {
      crumb.push(drill.level === 'district' ? 'District'
        : '<a data-lvl="district">District</a>');
    }
    if (drill.level !== 'district') {
      const pc = drill.level === 'project' ? drill.code
        : ((today.sectors.find(s => s.code === drill.code) || {}).project || '');
      if (drill.level === 'sector' && me.role !== 'SUPERVISOR') {
        crumb.push('<a data-lvl="project" data-code="' + esc(pc) + '">' + esc(projectName(pc)) + '</a>');
      } else if (drill.level === 'project') {
        crumb.push(esc(projectName(drill.code)));
      }
      if (drill.level === 'sector') crumb.push(esc(sectorName(drill.code)));
    }
    $('today-crumb').innerHTML = crumb.join(' › ');
    $('today-crumb').querySelectorAll('a').forEach(a => {
      a.onclick = () => {
        drill = { level: a.dataset.lvl, code: a.dataset.code || null };
        renderToday();
      };
    });

    const q = $('today-search').value.trim().toLowerCase();
    const stF = $('today-filter').value;

    let html;
    if (!q && drill.level === 'district') {
      html = '<table><tr><th>Project</th><th>Expected</th><th>Attendance</th><th>Marked IN</th><th>Late</th>' +
        '<th>Not marked</th><th>Outside</th><th>Unverified</th></tr>' +
        today.projects.map(p =>
          '<tr class="click" data-code="' + esc(p.code) + '"><td>' + esc(projectName(p.code)) + '</td><td>' +
          p.expected + '</td><td>' + ratePill(p.expected ? Math.round(100 * (p.in + p.late) / p.expected) : 0) +
          '</td><td>' + (p.in + p.late) + '</td><td>' + p.late + '</td><td>' +
          p.notMarked + '</td><td>' + p.outside + '</td><td>' + p.unverified + '</td></tr>').join('') +
        '</table>';
      // Admin/office test marks: visible with photos, never in the counts.
      const office = today.users.filter(e => e.x && inScopeUid(e.id));
      if (office.length) {
        html += '<h3>Office / test marks today (not counted)</h3>' +
          '<table><tr><th>Name</th><th>IN</th><th>OUT</th><th>Geofence</th><th>Flags</th><th>Photo</th></tr>' +
          office.map(e =>
            '<tr><td>' + esc(userName(e.id)) + '</td><td>' + esc(e.in || '–') + '</td><td>' +
            esc(e.out || '–') + '</td><td>' + gfTag(e.gf) + '</td><td class="flags">' + esc(e.fl || '') +
            '</td><td>' + (e.ph ? '<button class="btn btn-plain btn-inline" data-ph="' +
              esc(e.ph) + '">view</button>' : '') + '</td></tr>').join('') + '</table>';
      }
      $('today-table').innerHTML = html;
      bindPhotoButtons($('today-table'));
      $('today-table').querySelectorAll('tr.click').forEach(tr => {
        tr.onclick = () => { drill = { level: 'project', code: tr.dataset.code }; renderToday(); };
      });
      return;
    }
    if (!q && drill.level === 'project') {
      const secs = today.sectors.filter(s => s.project === drill.code);
      html = '<table><tr><th>Sector</th><th>Expected</th><th>Attendance</th><th>Marked IN</th><th>Late</th>' +
        '<th>Not marked</th><th>Outside</th><th>Unverified</th></tr>' +
        secs.map(s =>
          '<tr class="click" data-code="' + esc(s.code) + '"><td>' + esc(sectorName(s.code)) + '</td><td>' +
          s.expected + '</td><td>' + ratePill(s.expected ? Math.round(100 * (s.in + s.late) / s.expected) : 0) +
          '</td><td>' + (s.in + s.late) + '</td><td>' + s.late + '</td><td>' +
          s.notMarked + '</td><td>' + s.outside + '</td><td>' + s.unverified + '</td></tr>').join('') +
        '</table>';
      $('today-table').innerHTML = html;
      $('today-table').querySelectorAll('tr.click').forEach(tr => {
        tr.onclick = () => { drill = { level: 'sector', code: tr.dataset.code }; renderToday(); };
      });
      return;
    }

    // user-level rows: one sector, or a name/AWC search across the whole scope
    let rows = today.users.filter(e => inScopeUid(e.id));
    if (!q) rows = rows.filter(e => e.s === drill.code);
    if (q) rows = rows.filter(e =>
      userName(e.id).toLowerCase().includes(q) || awcName(e.a).toLowerCase().includes(q));
    if (stF === 'NO_OUT') {
      rows = rows.filter(e => (e.st === 'PRESENT' || e.st === 'LATE') && !e.out);
    } else if (stF) {
      rows = rows.filter(e => e.st === stF || e.gf === stF);
    }
    rows.sort((a, b) => userName(a.id) < userName(b.id) ? -1 : 1);

    html = '<table><tr><th>Name</th><th>Cadre</th><th>AWC</th><th>Status</th><th>IN</th>' +
      '<th>OUT</th><th>Geofence</th><th>Flags</th><th>Photo</th></tr>' +
      rows.map(e => {
        const u = names.users[e.id] || {};
        return '<tr><td>' + esc(userName(e.id)) + '</td><td>' + esc(u.c || '') + '</td><td>' +
          esc(awcName(e.a)) + '</td><td>' + statusTag(e.st) + '</td><td>' + esc(e.in || '–') +
          '</td><td>' + esc(e.out || '–') + '</td><td>' + gfTag(e.gf) + '</td>' +
          '<td class="flags">' + esc(e.fl || '') + '</td><td>' +
          (e.ph ? '<button class="btn btn-plain btn-inline" data-ph="' + esc(e.ph) + '">view</button>' : '') +
          '</td></tr>';
      }).join('') + '</table>';
    $('today-table').innerHTML = rows.length ? html : '<p class="info">No matching users.</p>';
    bindPhotoButtons($('today-table'));
  }

  function todayCsv() {
    const rows = [['User ID', 'Name', 'Cadre', 'Sector', 'AWC', 'Status', 'IN', 'OUT', 'Geofence', 'Flags']];
    today.users.filter(e => inScopeUid(e.id)).forEach(e => {
      const u = names.users[e.id] || {};
      rows.push([e.id, userName(e.id), u.c || '', sectorName(e.s), awcName(e.a),
        e.st, e.in || '', e.out || '', e.gf || '', e.fl || '']);
    });
    downloadCsv('attendance-today-' + (today.date || '') + '.csv', rows);
  }

  // ---------------- Exceptions ----------------
  let lastExc = []; // last rendered flagged list, so the tab click can mark it seen

  const rptKey = r => ((today && today.date) || '') + '_' + r.u + '_' + r.at;
  function rptSeenMap() {
    try { return JSON.parse(localStorage.getItem('rptSeen') || '{}'); } catch (e) { return {}; }
  }
  function markRptsSeen() {
    const seen = rptSeenMap();
    const pref = (today && today.date) || '';
    Object.keys(seen).forEach(k => { if (pref && k.indexOf(pref) !== 0) delete seen[k]; }); // prune old days
    ((today && today.rpts) || []).forEach(r => { seen[rptKey(r)] = 1; });
    localStorage.setItem('rptSeen', JSON.stringify(seen));
    $('rpts-count').hidden = true;
  }

  function excSeenMap() {
    try { return JSON.parse(localStorage.getItem('excSeen') || '{}'); } catch (e) { return {}; }
  }

  /** Badge counts only UNSEEN flagged marks; opening the tab clears it. */
  function markExcSeen() {
    const seen = excSeenMap();
    lastExc.forEach(e => { seen[e.key] = Date.now(); });
    const cut = Date.now() - 30 * 86400000; // keep the map bounded
    Object.keys(seen).forEach(k => { if (seen[k] < cut) delete seen[k]; });
    localStorage.setItem('excSeen', JSON.stringify(seen));
    $('exc-count').hidden = true;
  }

  // Plain-language remark for each flagged mark; raw codes stay in the tooltip.
  const FLAG_TEXT = {
    NO_PHOTO: 'no photo captured',
    NO_GPS: 'no GPS captured',
    LATE_SYNC: 'synced more than a day late',
    CLOCK_SKEW: 'phone clock wrong by 5+ minutes',
    PERFECT_ACCURACY: 'GPS accuracy suspiciously perfect',
    AT_CENTER_EXACT: 'exactly on the stored centre point',
    REPEAT_COORDS: 'same coordinates as the previous mark',
    REPEAT_COORDS_5D: 'identical coordinates 5 days in a row',
    IMPOSSIBLE_VELOCITY: 'impossible travel speed between marks',
    FAKE_GPS_SUSPECT: 'possible fake-GPS app',
    OFFLINE_SYNC: 'marked offline, sent later'
  };

  function excRemark(e) {
    const parts = [];
    if (e.gf === 'OUTSIDE') parts.push('marked outside the centre geofence');
    else if (e.gf === 'UNVERIFIED') parts.push('location could not be verified');
    else if (e.gf === 'STATIC_COORDS') parts.push('coordinates never change');
    String(e.fl || '').split(',').forEach(f => {
      f = f.trim();
      if (f) parts.push(FLAG_TEXT[f] || f.toLowerCase().replace(/_/g, ' '));
    });
    if (!parts.length) return '—';
    const s = parts.join('; ');
    return s.charAt(0).toUpperCase() + s.slice(1);
  }

  function renderExceptions() {
    const merged = [];
    const seen = {};
    ((today && today.exceptions) || []).concat(nightlyExc).forEach(e => {
      if (!inScopeUid(e.u) || seen[e.key]) return;
      seen[e.key] = 1;
      merged.push(e);
    });
    lastExc = merged;

    const seenMap = excSeenMap();
    const unseen = merged.filter(e => !seenMap[e.key]).length;
    // Viewing the tab right now? Then everything on screen counts as seen.
    if (unseen && !$('view-exceptions').hidden) markExcSeen();
    else {
      $('exc-count').hidden = !unseen;
      $('exc-count').textContent = unseen;
    }

    // Pending-leave badge from the published summary — an application must
    // never sit invisible until someone happens to open the Leaves tab.
    const pl = (today && today.pendingLeaves) || 0;
    $('leaves-count').hidden = !pl;
    $('leaves-count').textContent = pl;

    // New-reports badge: reports that arrived since this browser last opened
    // the Daily Reports tab (same seen-map pattern as Flagged).
    const rSeen = rptSeenMap();
    const rUnseen = ((today && today.rpts) || []).filter(r => !rSeen[rptKey(r)]).length;
    if (rUnseen && !$('view-rpts').hidden) markRptsSeen();
    else {
      $('rpts-count').hidden = !rUnseen;
      $('rpts-count').textContent = rUnseen;
    }

    if (!merged.length) {
      $('exc-list').innerHTML = '<p class="info">Nothing to review. All marks inside geofence, no flags.</p>';
      return;
    }
    $('exc-list').innerHTML = '<table><tr><th>Name</th><th>Sector</th><th>Date</th><th>Type</th>' +
      '<th>Time</th><th>Geofence</th><th>Remark</th><th>Photo</th></tr>' +
      merged.map(e =>
        '<tr><td>' + esc(userName(e.u)) + '</td><td>' + esc(sectorName(e.s)) + '</td><td>' +
        esc(e.d || (today && today.date) || '') + '</td><td>' + esc(e.t) + '</td><td>' + esc(e.at || '–') +
        '</td><td>' + gfTag(e.gf) + '</td><td class="remark" title="' + esc(e.fl || '') + '">' +
        esc(excRemark(e)) + '</td><td>' +
        (e.ph ? '<button class="btn btn-plain btn-inline" data-ph="' + esc(e.ph) + '">view</button>' : '') +
        '</td></tr>').join('') + '</table>';

    bindPhotoButtons($('exc-list'));
  }

  // ---------------- Daily Reports (AWC diary: children / pregnant / others / meals) ----------------
  // ---------------- Daily reports: today, plus six months of history --------
  // The archive files (summary/reports/<ym>.json) are district-wide static
  // JSON, so scope is enforced the same way every other summary file does it:
  // the viewer's name map only contains their own centres, and anything not in
  // it is dropped before a single number is counted.
  const RPT_ITEMS = [
    { k: 'eggs', n: 'Eggs', u: '' }, { k: 'rice', n: 'Rice', u: 'kg' },
    { k: 'pulses', n: 'Pulses', u: 'kg' }, { k: 'bal', n: 'Balamrutham', u: 'ml' },
    { k: 'balp', n: 'Balamrutham+', u: 'ml' }, { k: 'milk', n: 'Milk', u: 'L' }
  ];
  const rptArchive = {};   // ym -> parsed file (cached for the session)
  let rptDays = [];        // [{ ym, dd, iso }] oldest -> newest, across the range
  let rptLoadedFor = null; // the range currently in memory
  let rptRangeMonths = [];  // the months THIS range covers, not everything cached

  const r1 = v => Math.round(v * 10) / 10;
  const isoDay = (ym, dd) => ym + '-' + dd;
  const prettyDay = iso => iso.slice(8, 10) + '.' + iso.slice(5, 7) + '.' + iso.slice(0, 4);
  const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December'];
  const monthName = ym => MONTH_NAMES[Number(ym.slice(5, 7)) - 1] + ' ' + ym.slice(0, 4);

  function rptMonthsBack(n) {
    const out = [];
    const now = new Date();
    for (let i = 0; i < n; i++) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      out.push(d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0'));
    }
    return out.reverse();   // oldest first, so the slider runs left to right
  }

  async function loadRpts() {
    // "Today" is range 0, and `Number(v) || 1` would quietly turn it into 1 —
    // the option would look selected and do nothing.
    const raw = $('rpts-range').value;
    const months = raw === '' ? 1 : Number(raw);
    // Today still needs the current month's file; it is then filtered to one day.
    const want = rptMonthsBack(Math.max(1, months));
    // The raw value is part of the key: Today and This month share a file but
    // are different views, so the cache must not short-circuit the switch.
    const key = raw + '|' + want.join(',');
    if (rptLoadedFor === key) { renderRpts(); return; }
    $('rpts-loading').textContent = months === 0 ? 'Loading today…'
      : 'Loading ' + months + ' month' + (months > 1 ? 's' : '') + '…';
    const missing = want.filter(ym => !rptArchive[ym]);
    const got = await Promise.all(missing.map(ym => Api.fetchJson('summary/reports/' + ym + '.json')));
    missing.forEach((ym, i) => {
      // A month with no archive yet is cached as empty so we do not re-fetch a
      // 404 on every redraw; the nightly job fills it in.
      rptArchive[ym] = got[i] || { ym: ym, days: {}, awcs: {}, missing: true };
    });
    rptRangeMonths = want;
    rptMergeToday();
    rptDays = [];
    want.forEach(ym => {
      Object.keys(rptArchive[ym].days || {}).sort()
        .forEach(dd => rptDays.push({ ym: ym, dd: dd, iso: isoDay(ym, dd) }));
    });
    // "Today" is a one-day range, not a month.
    if (months === 0) rptDays = rptDays.filter(d => d.iso === (today && today.date));
    rptLoadedFor = key;
    $('rpts-loading').textContent = '';
    const slider = $('rpts-day');
    slider.max = String(Math.max(0, rptDays.length - 1));
    slider.value = String(Math.max(0, rptDays.length - 1));
    renderRpts();
  }

  /**
   * Fold today's live reports into the current month's archive.
   *
   * The archive is built by the nightly job, so until 22:00 it has no entry
   * for today at all. today.json carries the same numbers within about five
   * minutes of a centre submitting, so today is grafted on from there — and
   * re-grafted on every load, because the figures move during the day.
   */
  function rptMergeToday() {
    if (!today || !today.date) return;
    const ym = today.date.slice(0, 7), dd = today.date.slice(8, 10);
    const file = rptArchive[ym];
    if (!file) return;
    const rows = today.rpts || [];
    if (!rows.length) return;
    const blank = () => { const o = {}; RPT_ITEMS.forEach(it => { o[it.k] = [0, 0, 0, 0]; }); return o; };
    const day = { awcs: 0, c: 0, p: 0, o: 0, m: 0, st: blank() };
    file.awcs = file.awcs || {};
    // today.json is authoritative for today, so clear the day first. Without
    // this, a centre present in an archive built last night but absent from
    // today's live list would keep counting as having filed today.
    Object.keys(file.awcs).forEach(aid => { delete file.awcs[aid].d[dd]; });
    rows.forEach(r => {
      const aid = r.a;
      if (!aid) return;
      const a = file.awcs[aid] || (file.awcs[aid] = { s: r.s, d: {}, st: blank() });
      // r.st is [[ob, used, recd, cb], ...] in RPT_ITEMS order; older clients
      // sent no stock block at all, hence the zero fallback.
      const used = RPT_ITEMS.map((it, i) => (r.st && r.st[i] ? Number(r.st[i][1]) || 0 : 0));
      a.d[dd] = [r.c || 0, r.p || 0, r.o || 0, r.m || 0].concat(used);
      RPT_ITEMS.forEach((it, i) => {
        if (!r.st || !r.st[i]) return;
        const v = r.st[i];
        a.st[it.k] = [Number(v[0]) || 0, Number(v[1]) || 0, Number(v[2]) || 0, Number(v[3]) || 0];
      });
      day.awcs++;
      day.c += r.c || 0; day.p += r.p || 0; day.o += r.o || 0; day.m += r.m || 0;
    });
    file.days = file.days || {};
    file.days[dd] = day;
  }

  // ---- today's filed reports: which centre, who, and what ------------------
  function rptTodayRows() {
    const q = ($('rpts-today-search').value || '').trim().toLowerCase();
    return ((today && today.rpts) || []).filter(r => {
      if (!names.awcs[r.a] && !inScopeUid(r.u)) return false;
      if (!q) return true;
      return (awcName(r.a) + ' ' + sectorName(r.s) + ' ' + userName(r.u)).toLowerCase().indexOf(q) >= 0;
    });
  }

  function renderRptToday() {
    const wrap = $('rpts-today-table'), info = $('rpts-today-sum');
    const agg = today && today.rpt;
    const awcTotal = Object.keys(names.awcs || {}).length;
    if (!agg) {
      info.textContent = '';
      wrap.innerHTML = Charts.empty('No report data published yet today.');
      return;
    }
    const stk = agg.stock;
    info.innerHTML = '<b>' + agg.awcs + '</b> of ' + awcTotal + ' centres reported today &middot; ' +
      'children <b>' + agg.children + '</b> &middot; pregnant <b>' + agg.pregnant + '</b> &middot; ' +
      'others <b>' + agg.others + '</b> &middot; meals <b>' + agg.meals + '</b>' +
      (stk ? ' &middot; closing stock: eggs <b>' + stk.eggs.cb + '</b>, rice <b>' + stk.rice.cb +
        ' kg</b>, pulses <b>' + stk.pulses.cb + ' kg</b>, Balamrutham <b>' + stk.bal.cb +
        ' ml</b>, Balamrutham+ <b>' + stk.balp.cb + ' ml</b>, milk <b>' + stk.milk.cb + ' L</b>' : '');

    const rows = rptTodayRows();
    if (!rows.length) {
      wrap.innerHTML = Charts.empty(agg.awcs ? 'No report matches the search.'
        : 'No centre has submitted today\'s report yet.');
      return;
    }
    const phBtn = (id, label) => id
      ? '<button class="btn btn-plain btn-inline" data-ph="' + esc(id) + '">' + label + '</button> ' : '';
    // Stock cells show the CLOSING balance; hover gives opening/used/received.
    const stCell = v => '<td title="opening ' + v[0] + ' · used ' + v[1] +
      ' · received ' + v[2] + '"><b>' + v[3] + '</b></td>';
    const stCells = r => r.st ? r.st.map(stCell).join('')
      : '<td>' + (r.eg || 0) + '</td><td>' + (r.rk || 0) + '</td><td>' + (r.pk || 0) +
        '</td><td>–</td><td>–</td><td>–</td>';
    wrap.innerHTML = '<table><tr><th>Sector</th><th>AWC</th><th>Reported by</th><th>Time</th>' +
      '<th>Children</th><th>Pregnant</th><th>Others</th><th>Meals</th>' +
      '<th>Eggs</th><th>Rice kg</th><th>Pulses kg</th><th>Balam. ml</th><th>Balam+ ml</th><th>Milk L</th>' +
      '<th>Flags</th><th>Photos</th></tr>' +
      rows.map(r =>
        '<tr><td>' + esc(sectorName(r.s)) + '</td><td>' + esc(awcName(r.a)) + '</td><td>' +
        esc(userName(r.u)) + '</td><td>' + esc(r.at || '–') + '</td><td><b>' + r.c + '</b></td><td>' +
        r.p + '</td><td>' + r.o + '</td><td><b>' + r.m + '</b></td>' + stCells(r) +
        '<td class="flags">' + esc(r.f || '') + '</td><td>' +
        phBtn(r.ph1, 'children') + phBtn(r.ph3, 'pregnant') +
        phBtn(r.ph4, 'others') + phBtn(r.ph2, 'meal') +
        '</td></tr>').join('') + '</table>';
    bindPhotoButtons(wrap);
  }

  function rptsTodayCsv() {
    const SK = ['eggs', 'rice', 'pulses', 'balamrutham', 'balamrutham_plus', 'milk'];
    const head = ['sector', 'awc', 'reported_by', 'time', 'children', 'pregnant', 'others', 'meals'];
    SK.forEach(k => head.push(k + '_open', k + '_used', k + '_received', k + '_closing'));
    head.push('flags');
    const rows = [head];
    rptTodayRows().forEach(r => {
      const base = [sectorName(r.s), awcName(r.a), userName(r.u), r.at || '', r.c, r.p, r.o, r.m];
      (r.st || SK.map(() => ['', '', '', ''])).forEach(v => base.push(v[0], v[1], v[2], v[3]));
      base.push(r.f || '');
      rows.push(base);
    });
    downloadCsv('daily-reports-today-' + ((today && today.date) || '') + '.csv', rows);
  }

  /** The centres this viewer may see, optionally narrowed to one sector. */
  function rptScopeAwcs() {
    const sc = $('rpts-scope').value;
    return Object.keys(names.awcs || {}).filter(a => sc === 'ALL' || names.awcs[a].sc === sc);
  }

  /** Days currently selected: the whole range, or the one the slider points at. */
  function rptSelectedDays() {
    if ($('rpts-allday').checked || !rptDays.length) return rptDays;
    const i = Math.min(rptDays.length - 1, Math.max(0, Number($('rpts-day').value) || 0));
    return [rptDays[i]];
  }

  /**
   * Roll the selected days up per centre and per day. One pass produces both
   * tables, the cards and the charts, so they can never disagree.
   */
  function rptAggregate() {
    const inScope = {};
    rptScopeAwcs().forEach(a => { inScope[a] = 1; });
    const days = rptSelectedDays();
    const perAwc = {};    // aid -> { days, c, p, o, m, used{}, st{} }
    const perDay = [];    // [{ iso, awcs, c, p, o, m, used{} }]
    const blankUsed = () => { const u = {}; RPT_ITEMS.forEach(it => { u[it.k] = 0; }); return u; };
    const tot = { awcs: 0, days: days.length, c: 0, p: 0, o: 0, m: 0, used: blankUsed() };

    days.forEach(d => {
      const file = rptArchive[d.ym];
      const dayRow = { iso: d.iso, awcs: 0, c: 0, p: 0, o: 0, m: 0, used: blankUsed() };
      Object.keys(file.awcs || {}).forEach(aid => {
        if (!inScope[aid]) return;
        const row = file.awcs[aid].d[d.dd];
        if (!row) return;
        const a = perAwc[aid] || (perAwc[aid] = { days: 0, c: 0, p: 0, o: 0, m: 0,
          used: blankUsed(), st: null, last: null });
        a.days++;
        if (!a.last || d.iso > a.last) a.last = d.iso;
        a.c += row[0]; a.p += row[1]; a.o += row[2]; a.m += row[3];
        dayRow.awcs++; dayRow.c += row[0]; dayRow.p += row[1]; dayRow.o += row[2]; dayRow.m += row[3];
        RPT_ITEMS.forEach((it, i) => {
          const v = row[4 + i] || 0;
          a.used[it.k] = r1(a.used[it.k] + v);
          dayRow.used[it.k] = r1(dayRow.used[it.k] + v);
        });
      });
      tot.c += dayRow.c; tot.p += dayRow.p; tot.o += dayRow.o; tot.m += dayRow.m;
      RPT_ITEMS.forEach(it => { tot.used[it.k] = r1(tot.used[it.k] + dayRow.used[it.k]); });
      perDay.push(dayRow);
    });
    tot.awcs = Object.keys(perAwc).length;

    // Stock balances are month-level in the archive: opening from the first
    // month in view, closing from the last. Summing openings across months
    // would count the same sack of rice six times.
    const months = [...new Set(days.map(d => d.ym))].sort();
    const stock = {};
    RPT_ITEMS.forEach(it => { stock[it.k] = { ob: 0, used: 0, recd: 0, cb: 0 }; });
    if (months.length) {
      const first = rptArchive[months[0]], last = rptArchive[months[months.length - 1]];
      Object.keys(first.awcs || {}).forEach(aid => {
        if (!inScope[aid]) return;
        RPT_ITEMS.forEach(it => {
          const v = (first.awcs[aid].st || {})[it.k];
          if (v) stock[it.k].ob = r1(stock[it.k].ob + v[0]);
        });
      });
      Object.keys(last.awcs || {}).forEach(aid => {
        if (!inScope[aid]) return;
        RPT_ITEMS.forEach(it => {
          const v = (last.awcs[aid].st || {})[it.k];
          if (v) stock[it.k].cb = r1(stock[it.k].cb + v[3]);
        });
      });
      months.forEach(ym => {
        Object.keys(rptArchive[ym].awcs || {}).forEach(aid => {
          if (!inScope[aid]) return;
          RPT_ITEMS.forEach(it => {
            const v = (rptArchive[ym].awcs[aid].st || {})[it.k];
            if (!v) return;
            stock[it.k].used = r1(stock[it.k].used + v[1]);
            stock[it.k].recd = r1(stock[it.k].recd + v[2]);
          });
        });
      });
    }
    return { tot: tot, perAwc: perAwc, perDay: perDay, stock: stock, days: days };
  }

  function renderRpts() {
    renderRptToday();
    if (!rptLoadedFor) { loadRpts(); return; }
    const A = rptAggregate();
    const single = !$('rpts-allday').checked && rptDays.length;
    const label = !rptDays.length ? 'no reported days yet'
      : single ? prettyDay(A.days[0].iso)
        : prettyDay(rptDays[0].iso) + ' – ' + prettyDay(rptDays[rptDays.length - 1].iso);
    $('rpts-rangelabel').textContent = label;
    $('rpts-dl-range').textContent = rptDays.length ? label : 'no reported days yet';
    $('rpts-daylabel').textContent = rptDays.length
      ? prettyDay(rptDays[Math.min(rptDays.length - 1, Number($('rpts-day').value) || 0)].iso) : '—';

    const totalAwcs = rptScopeAwcs().length;
    // A month with no archive is almost always a month before this system was
    // running, not a job that has yet to build. Saying "no archive yet" for
    // five months that never had reports reads as a fault; naming the first
    // month that HAS reports says the same thing truthfully.
    const missing = rptRangeMonths.filter(ym => rptArchive[ym] && rptArchive[ym].missing);
    const firstWithData = rptDays.length ? rptDays[0].ym : null;
    const gap = (missing.length && firstWithData)
      ? ' &middot; no daily reports on file before ' + esc(monthName(firstWithData)) : '';
    $('rpts-summary').innerHTML = !rptDays.length
      ? 'No daily reports on file for this range. Centres file them from the app; ' +
        'the archive is rebuilt each night.'
      : '<b>' + A.tot.awcs + '</b> of ' + totalAwcs + ' centres reported over <b>' +
        A.tot.days + '</b> reported day' + (A.tot.days === 1 ? '' : 's') + ' (' + esc(label) + ')' + gap;

    // Same count row as the Dashboard: every headline number on the daily
    // report gets its own tile, beneficiaries and resources alike, so the tab
    // answers "how much of what" without anyone reading a table first.
    const covered = totalAwcs * A.tot.days;
    const filed = Object.keys(A.perAwc).reduce((s, a) => s + A.perAwc[a].days, 0);
    const when = single ? 'on this day' : 'across the range';
    const notFiled = Math.max(0, covered - filed);
    const CARD_COLS = ['bc-blue', 'bc-teal', 'bc-olive', 'bc-grey', 'bc-maroon', 'bc-blue'];
    $('rpts-cards').innerHTML =
      bigcard('bc-teal', 'Centre-days filed', filed,
        covered ? Math.round(100 * filed / covered) + '% of ' + covered + ' expected' : '') +
      bigcard('bc-red', 'Centre-days missed', notFiled,
        covered ? Math.round(100 * notFiled / covered) + '% of ' + covered + ' expected' : '') +
      bigcard('bc-blue', 'Children present', A.tot.c, when) +
      bigcard('bc-grey', 'Pregnant women', A.tot.p, when) +
      bigcard('bc-maroon', 'Other beneficiaries', A.tot.o, when) +
      bigcard('bc-olive', 'Meals prepared', A.tot.m, when) +
      // The unit rides in the label, not the value: "244.2 kg" at 34px wraps
      // onto two lines and breaks the tile grid.
      RPT_ITEMS.map((it, i) => bigcard(CARD_COLS[i % CARD_COLS.length],
        it.n + ' used' + (it.u ? ' (' + it.u + ')' : ''),
        A.tot.used[it.k] || 0, when)).join('');

    // The trend always spans the whole range — a one-day chart is a dot — but
    // 150 daily points in one card is a zigzag nobody can read, so long ranges
    // are bucketed and the heading says so rather than quietly implying days.
    const all = rptAggregateAllDays();
    const b = rptBucket(all);
    const word = (b.size === 1 ? 'per day' : b.size === 7 ? 'per week' : 'per ' + b.size + ' days') +
      (b.partial ? ' (part-finished ' + (b.size === 7 ? 'week' : 'period') + ' not plotted)' : '');
    $('rpts-trend-h').textContent = 'Beneficiaries reported ' + word;
    $('rpts-meals-h').textContent = 'Meals served ' + word;
    // One day is a dot, not a trend — say so instead of drawing a lone point
    // that reads as a broken chart.
    if (b.rows.length < 2) {
      const msg = rptDays.length ? 'Pick a longer range to see a trend.'
        : 'No reported days in this range.';
      $('rpts-trend').innerHTML = Charts.empty(msg);
      $('rpts-meals').innerHTML = Charts.empty(msg);
      renderRptStock(A);
      return;
    }
    $('rpts-trend').innerHTML = b.rows.length
      ? Charts.line(b.labels, [
          { name: 'Children', color: Charts.PAL[0], area: true, values: b.rows.map(d => d.c) },
          { name: 'Pregnant', color: Charts.PAL[1], values: b.rows.map(d => d.p) },
          { name: 'Others', color: Charts.PAL[5], values: b.rows.map(d => d.o) }
        ])
      : Charts.empty('No reported days in this range.');
    $('rpts-meals').innerHTML = b.rows.length
      ? Charts.line(b.labels, [{ name: 'Meals', color: Charts.PAL[1], area: true,
          values: b.rows.map(d => d.m) }])
      : Charts.empty('No reported days in this range.');

    renderRptStock(A);
  }

  /**
   * Collapse a long daily series into readable buckets. Whole weeks once the
   * range passes six weeks, so the x-axis stays a date the reader recognises.
   */
  function rptBucket(rows) {
    if (rows.length <= 45) {
      return { size: 1, rows: rows, labels: rows.map(d => prettyDay(d.iso).slice(0, 5)) };
    }
    const size = rows.length <= 220 ? 7 : 14;
    const out = [], labels = [];
    let partial = false;
    for (let i = 0; i < rows.length; i += size) {
      const chunk = rows.slice(i, i + size);
      // A part-finished final bucket plots as a cliff and reads as a collapse
      // in service when it is only a short week. Leave it out and say so; the
      // days are still in every table and export.
      if (chunk.length < size) { partial = true; break; }
      out.push(chunk.reduce((a, d) => ({ c: a.c + d.c, p: a.p + d.p, o: a.o + d.o, m: a.m + d.m }),
        { c: 0, p: 0, o: 0, m: 0 }));
      labels.push(prettyDay(chunk[0].iso).slice(0, 5));
    }
    return { size: size, rows: out, labels: labels, partial: partial };
  }

  /** The per-day series for the charts: the whole range regardless of the slider. */
  function rptAggregateAllDays() {
    const inScope = {};
    rptScopeAwcs().forEach(a => { inScope[a] = 1; });
    return rptDays.map(d => {
      const file = rptArchive[d.ym];
      const row = { iso: d.iso, c: 0, p: 0, o: 0, m: 0 };
      Object.keys(file.awcs || {}).forEach(aid => {
        if (!inScope[aid]) return;
        const r = file.awcs[aid].d[d.dd];
        if (!r) return;
        row.c += r[0]; row.p += r[1]; row.o += r[2]; row.m += r[3];
      });
      return row;
    });
  }

  /** The resource register: what came in, what went out, what is left. */
  function renderRptStock(A) {
    if (!rptDays.length) { $('rpts-stock').innerHTML = ''; return; }
    const rows = RPT_ITEMS.map(it => {
      const s = A.stock[it.k];
      const expected = r1(s.ob + s.recd - s.used);
      const drift = r1(s.cb - expected);
      return '<tr><td>' + esc(it.n) + (it.u ? ' <span class="reg-sub">' + esc(it.u) + '</span>' : '') +
        '</td><td>' + s.ob + '</td><td>' + s.recd + '</td><td>' + s.used + '</td><td><b>' + s.cb +
        '</b></td><td>' + expected + '</td><td' + (Math.abs(drift) > 0.05 ? ' class="reg-zero"' : '') +
        ' title="closing minus (opening + received − used)">' + (drift > 0 ? '+' : '') + drift +
        '</td><td>' + (A.tot.used[it.k] || 0) + '</td></tr>';
    }).join('');
    $('rpts-stock').innerHTML = '<table><tr><th>Item</th><th>Opening</th><th>Received</th>' +
      '<th>Used</th><th>Closing</th><th>Expected closing</th><th>Difference</th>' +
      '<th>Used in view</th></tr>' + rows + '</table>' +
      '<p class="info">Opening is the first balance in the range and closing the last, so a ' +
      'multi-month view is not double counted. <b>Difference</b> is closing minus ' +
      '(opening + received − used): anything other than zero is a register that does not ' +
      'balance, and is worth a call to the sector.</p>';
  }

  // ---- exports -------------------------------------------------------------
  function rptRangeTag() {
    if (!rptDays.length) return 'empty';
    return rptDays[0].iso + '_to_' + rptDays[rptDays.length - 1].iso;
  }

  /** One row per centre — the summary table, as filed. */
  function rptsCsv() {
    const A = rptAggregate();
    const head = ['sector_code', 'sector', 'awc_id', 'awc', 'days_filed', 'days_missed',
      'children_total', 'children_avg', 'pregnant_total', 'others_total',
      'meals_total', 'meals_avg'];
    RPT_ITEMS.forEach(it => head.push(it.k + '_used' + (it.u ? '_' + it.u : '')));
    const rows = [head];
    rptScopeAwcs().forEach(aid => {
      const a = A.perAwc[aid];
      const d = a ? a.days : 0;
      const line = [names.awcs[aid].sc, sectorName(names.awcs[aid].sc), aid, awcName(aid),
        d, Math.max(0, A.tot.days - d),
        a ? a.c : 0, d ? Math.round(a.c / d) : 0, a ? a.p : 0, a ? a.o : 0,
        a ? a.m : 0, d ? Math.round(a.m / d) : 0];
      RPT_ITEMS.forEach(it => line.push(a ? (a.used[it.k] || 0) : 0));
      rows.push(line);
    });
    downloadCsv('daily-reports-summary-' + rptRangeTag() + '.csv', rows);
  }

  /** One row per day — the district (or sector) totals, for the date-wise view. */
  function rptsDayCsv() {
    const inScope = {};
    rptScopeAwcs().forEach(a => { inScope[a] = 1; });
    const head = ['date', 'centres_reported', 'children', 'pregnant', 'others', 'meals'];
    RPT_ITEMS.forEach(it => head.push(it.k + '_used' + (it.u ? '_' + it.u : '')));
    const rows = [head];
    rptDays.forEach(d => {
      const file = rptArchive[d.ym];
      const line = [d.iso, 0, 0, 0, 0, 0];
      const used = RPT_ITEMS.map(() => 0);
      Object.keys(file.awcs || {}).forEach(aid => {
        if (!inScope[aid]) return;
        const r = file.awcs[aid].d[d.dd];
        if (!r) return;
        line[1]++; line[2] += r[0]; line[3] += r[1]; line[4] += r[2]; line[5] += r[3];
        RPT_ITEMS.forEach((it, i) => { used[i] = r1(used[i] + (r[4 + i] || 0)); });
      });
      rows.push(line.concat(used));
    });
    downloadCsv('daily-reports-daywise-' + rptRangeTag() + '.csv', rows);
  }

  /** Every filed report in the range, one row each — the full record. */
  function rptsDetailCsv() {
    const inScope = {};
    rptScopeAwcs().forEach(a => { inScope[a] = 1; });
    const head = ['date', 'sector_code', 'sector', 'awc_id', 'awc',
      'children', 'pregnant', 'others', 'meals'];
    RPT_ITEMS.forEach(it => head.push(it.k + '_used' + (it.u ? '_' + it.u : '')));
    const rows = [head];
    rptDays.forEach(d => {
      const file = rptArchive[d.ym];
      Object.keys(file.awcs || {}).sort().forEach(aid => {
        if (!inScope[aid]) return;
        const r = file.awcs[aid].d[d.dd];
        if (!r) return;
        rows.push([d.iso, names.awcs[aid].sc, sectorName(names.awcs[aid].sc), aid, awcName(aid),
          r[0], r[1], r[2], r[3]].concat(RPT_ITEMS.map((it, i) => r[4 + i] || 0)));
      });
    });
    downloadCsv('daily-reports-detail-' + rptRangeTag() + '.csv', rows);
  }

  /** Centres that filed nothing on the selected day (or nothing at all in the range). */
  function rptsMissingCsv() {
    const A = rptAggregate();
    const rows = [['awc_id', 'awc_name', 'sector', 'days_filed', 'days_missed']];
    rptScopeAwcs().forEach(aid => {
      const d = A.perAwc[aid] ? A.perAwc[aid].days : 0;
      if (d >= A.tot.days && A.tot.days > 0) return;
      rows.push([aid, awcName(aid), sectorName(names.awcs[aid].sc), d,
        Math.max(0, A.tot.days - d)]);
    });
    downloadCsv('awcs-not-reported-' + rptRangeTag() + '.csv', rows);
  }

  function fillRptControls() {
    $('rpts-scope').innerHTML = '<option value="ALL">All centres in my scope</option>' +
      (names.sectors || []).map(sc =>
        '<option value="' + esc(sc.code) + '">' + esc(sc.name) + ' (' + esc(sc.code) + ')</option>').join('');
  }

  function bindPhotoButtons(root) {
    root.querySelectorAll('button[data-ph]').forEach(b => {
      b.onclick = async () => {
        b.disabled = true;
        try {
          const res = await Api.photo(b.dataset.ph, token);
          if (res.ok) {
            $('lightbox-img').src = 'data:' + (res.mime || 'image/jpeg') + ';base64,' + res.b64;
            $('lightbox').hidden = false;
          } else alert('Photo unavailable: ' + res.code);
        } catch (e) { alert('Photo fetch failed.'); }
        b.disabled = false;
      };
    });
  }

  // ---------------- Monthly ----------------
  function fillMonthControls() {
    const sel = $('month-sector');
    sel.innerHTML = (names.sectors || []).map(s =>
      '<option value="' + esc(s.code) + '">' + esc(s.name) + ' (' + esc(s.code) + ')</option>').join('');
    $('month-ym').value = new Date().toISOString().slice(0, 7);
  }

  async function loadMonth() {
    const sc = $('month-sector').value;
    const ym = $('month-ym').value;
    if (!sc || !ym) return;
    const cur = (meta && meta.month) || new Date().toISOString().slice(0, 7);
    const path = ym === cur ? 'summary/month/' + sc + '.json' : 'summary/archive/' + ym + '/' + sc + '.json';
    monthData = await Api.fetchJson(path);
    if (!monthData) {
      $('month-table').innerHTML = '<p class="info">No data published for ' + esc(sectorName(sc)) +
        ' in ' + esc(ym) + '. Current-month files appear after the first nightly run.</p>';
      return;
    }
    const dim = new Date(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)), 0).getDate();
    // Holidays from the summary (server list incl. Sundays); Sundays computed
    // locally as a fallback for files published before the holiday feature.
    const hols = {};
    for (let d = 1; d <= dim; d++) {
      const dd = String(d).padStart(2, '0');
      const h = (monthData.holidays && monthData.holidays[dd]) ||
        (new Date(ym + '-' + dd + 'T12:00:00').getDay() === 0 ? 'Sunday' : '');
      if (h) hols[dd] = h;
    }
    const uids = Object.keys(monthData.users).sort((a, b) => userName(a) < userName(b) ? -1 : 1);
    let html = '<table class="mgrid"><tr><th class="name-col">Name</th>';
    for (let d = 1; d <= dim; d++) {
      const dd = String(d).padStart(2, '0');
      html += hols[dd] ? '<th class="hol" title="' + esc(hols[dd]) + '">' + d + '</th>' : '<th>' + d + '</th>';
    }
    html += '</tr>';
    for (const uid of uids) {
      html += '<tr><td class="name-col">' + esc(userName(uid)) + '</td>';
      for (let d = 1; d <= dim; d++) {
        const dd = String(d).padStart(2, '0');
        const cell = monthData.users[uid][dd];
        if (!cell || (!cell.IN && !cell.OUT)) {
          const lv = monthData.leaves && monthData.leaves[uid] && monthData.leaves[uid][dd];
          html += lv ? '<td class="d-leave" title="' + esc(lv) + ' leave">L</td>'
            : hols[dd] ? '<td class="d-hol" title="' + esc(hols[dd]) + '"></td>' : '<td></td>';
          continue;
        }
        const inC = cell.IN, outC = cell.OUT;
        const rej = (inC && inC.x === 'REJ') || (outC && outC.x === 'REJ');
        const bad = (inC && inC.gf === 'OUTSIDE') || (outC && outC.gf === 'OUTSIDE');
        const cor = (inC && inC.x) || (outC && outC.x);
        const cls = rej ? 'd-err' : bad ? 'd-warn' : 'd-ok';
        html += '<td class="' + cls + (cor ? ' d-cor' : '') + '" title="' +
          esc('IN ' + (inC ? inC.t || 'manual' : '–') + '  OUT ' + (outC ? outC.t || 'manual' : '–') +
            (cor ? '  [' + cor + ']' : '')) + '">' +
          (inC ? (inC.t || 'M').slice(0, 5) : '–') + '<br>' + (outC ? (outC.t || 'M').slice(0, 5) : '–') + '</td>';
      }
      html += '</tr>';
    }
    html += '</table><p class="info">Cell: IN time over OUT time. Green = inside fence, orange = outside, ' +
      'red = rejected, blue L = approved leave. Grey columns = Sundays and holidays ' +
      '(hover for the occasion) — attendance not expected.</p>';
    $('month-table').innerHTML = html;
  }

  function monthCsv() {
    if (!monthData) { alert('Load a month first.'); return; }
    const ym = monthData.ym;
    const dim = new Date(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)), 0).getDate();
    const head = ['User ID', 'Name'];
    for (let d = 1; d <= dim; d++) head.push(ym + '-' + String(d).padStart(2, '0') + ' IN', ym + '-' + String(d).padStart(2, '0') + ' OUT');
    const rows = [head];
    Object.keys(monthData.users).forEach(uid => {
      const r = [uid, userName(uid)];
      for (let d = 1; d <= dim; d++) {
        const cell = monthData.users[uid][String(d).padStart(2, '0')] || {};
        r.push(cell.IN ? (cell.IN.t || 'MANUAL') + (cell.IN.x ? ' [' + cell.IN.x + ']' : '') : '');
        r.push(cell.OUT ? (cell.OUT.t || 'MANUAL') + (cell.OUT.x ? ' [' + cell.OUT.x + ']' : '') : '');
      }
      rows.push(r);
    });
    downloadCsv('attendance-' + monthData.sector + '-' + ym + '.csv', rows);
  }

  // ---------------- Leaves ----------------
  // The four types the district recognises. Older rows may still carry a
  // retired type (MATERNITY/OTHER) — those fall through to the raw code
  // rather than being hidden, because the register must show what was filed.
  const LEAVE_LABEL = { OPTIONAL: 'Optional Holiday', CASUAL: 'Casual Leave',
    EARNED: 'Earned Leave', SICK: 'Medical Leave' };
  const LEAVE_ORDER = ['OPTIONAL', 'CASUAL', 'EARNED', 'SICK'];

  /**
   * Who sanctioned it. Applications decided before this was recorded carry no
   * name and say so plainly — they are NOT relabelled with whoever holds the
   * post today. 'AUTO' is the old auto-approval policy, not a person.
   */
  function decidedBy(l) {
    if (l.status === 'PENDING') return '<span class="tag WARN">awaiting decision</span>';
    if (!l.by) return '<span title="decided before the approver was recorded">not recorded</span>';
    if (l.by === 'AUTO') return 'auto-approved (old policy)';
    return esc(l.byName || l.by) +
      (l.byAt ? '<br><span class="reg-sub">' + esc(String(l.byAt).slice(0, 10)) + '</span>' : '');
  }

  /** Certificate cell: medical leave carries a Government certificate; every
   *  other type does not need one, so it reads '—' rather than looking wrong. */
  function certCell(l) {
    if (l.type !== 'SICK') return '—';
    if (!l.mp) return '<span class="tag ERR">missing</span>';
    return esc(l.mi || '') + (l.mc ? ' · ' + esc(l.mc) : '') +
      ' <button class="btn btn-plain btn-inline" data-ph="' + esc(l.mp) + '">View</button>';
  }

  /**
   * The same application recorded more than once. Until 2026-08-25 the sheet
   * held the dates as Dates, so the server's overlap guard never matched and
   * a second tap on SUBMIT added a second row - each copy holding days
   * against the worker's balance. The cause is fixed; this surfaces whatever
   * is already there so the Collector can clear it in one action.
   */
  function lvDupeGroups(rows) {
    const seen = {}, dupes = [];
    rows.forEach(l => {
      if (l.status === 'REJECTED' || l.status === 'SUPERSEDED') return;
      const k = [l.u, l.from, l.to, l.type].join('|');
      if (seen[k]) dupes.push(l); else seen[k] = true;
    });
    return dupes;
  }

  function lvShowDupes(rows, canDecide) {
    const dupes = lvDupeGroups(rows);
    const bar = $('leaves-dupes');
    bar.hidden = !(canDecide && dupes.length);
    if (bar.hidden) return;
    const workers = Object.keys(dupes.reduce((m, l) => { m[l.u] = 1; return m; }, {})).length;
    $('lv-dupe-text').textContent = dupes.length + ' duplicate application' +
      (dupes.length === 1 ? '' : 's') + ' from ' + workers + ' worker' +
      (workers === 1 ? '' : 's') + ' — the same leave recorded more than once.';
  }

  async function lvDedupe() {
    const btn = $('btn-lv-dedupe');
    btn.disabled = true;
    try {
      // The count in the confirmation is the SERVER's, not the table's: it is
      // the number that will actually be changed.
      const pre = await Api.post({ action: 'leaveDedupe', token: token });
      if (!pre.ok) { alert('Failed: ' + pre.code); return; }
      if (!pre.duplicates) { alert('No duplicate applications found.'); renderLeaves(); return; }
      const names = pre.sample.map(s => s.name + ' (' + s.from + ')').join('\n');
      if (!confirm('Collapse ' + pre.duplicates + ' duplicate application(s) from ' +
        pre.workers + ' worker(s)?\n\n' + names +
        (pre.duplicates > pre.sample.length ? '\n…and ' + (pre.duplicates - pre.sample.length) + ' more' : '') +
        '\n\nThe earliest application of each is kept and stays pending. ' +
        'The extra copies are marked DUPLICATE and their days are returned to the balance. ' +
        'Nothing is deleted and every change is audit-logged.')) return;
      const r = await Api.post({ action: 'leaveDedupe', token: token, commit: true });
      if (!r.ok) { alert('Failed: ' + r.code); return; }
      alert(r.committed + ' duplicate application(s) collapsed.');
      renderLeaves();
    } finally {
      btn.disabled = false;
    }
  }

  /**
   * Download the coordinates behind out-of-fence marks, for the district
   * report's case maps. It is written to the officer's own machine and never
   * to the published summary, which anyone can read.
   */
  async function downloadCaseGeo() {
    const btn = $('btn-case-geo');
    btn.disabled = true;
    try {
      const r = await Api.post({ action: 'caseGeo', token: token, fromDay: 22 });
      if (!r.ok) { alert('Failed: ' + r.code); return; }
      const blob = new Blob([JSON.stringify(r)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'case-geo.json';
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(a.href);
      alert(r.marks.length + ' marks exported to case-geo.json.');
    } finally {
      btn.disabled = false;
    }
  }

  // The rows currently drawn in the leave tab. The bulk bar decides on the
  // same objects the table drew, so a stale selection cannot outlive a reload.
  let lvRows = [];

  async function renderLeaves() {
    const res = await Api.post({ action: 'leaveList', token: token });
    if (!res.ok) {
      if (['AUTH', 'EXPIRED', 'REVOKED'].indexOf(res.code) >= 0) { authLost(); return; }
      $('leaves-table').innerHTML = '<p class="info">Could not load leaves (' + esc(res.code) + ').</p>';
      $('leaves-bulk').hidden = true;
      return;
    }
    const rows = (res.leaves || []).slice()
      .sort((a, b) => (a.status === 'PENDING' ? 0 : 1) - (b.status === 'PENDING' ? 0 : 1));
    // Live badge refresh: the summary-based count can lag decisions by ~5 min.
    const pending = rows.filter(l => l.status === 'PENDING').length;
    $('leaves-count').hidden = !pending;
    $('leaves-count').textContent = pending;
    if (!rows.length) {
      $('leaves-table').innerHTML = '<p class="info">No leave applications yet. Workers apply from the app menu.</p>';
      $('leaves-bulk').hidden = true;
      $('leaves-dupes').hidden = true;
      return;
    }
    // Only Collector / District Admin decide, and only while they still hold
    // the right. `!== false` keeps an already-open session working: the server
    // is the authority either way, this only decides whether to draw buttons.
    const canDecide = me.role === 'ADMIN' && me.canApproveLeave !== false;
    const actionsFor = (l, i) => {
      if (!canDecide) return '—';
      const btn = (dec, label) =>
        '<button class="btn btn-plain btn-inline" data-dec="' + dec + '" data-i="' + i + '">' + label + '</button>';
      if (l.status === 'PENDING') return btn('APPROVED', 'Approve') + ' ' + btn('REJECTED', 'Reject');
      if (l.status === 'APPROVED') return btn('REJECTED', 'Reject');
      return btn('APPROVED', 'Approve');
    };
    const dayCount = l => Math.round((new Date(l.to) - new Date(l.from)) / 86400000) + 1;
    // Only PENDING rows are tickable. Re-deciding something already decided is
    // a deliberate, one-at-a-time act, not something to sweep up in a select-all.
    lvRows = rows;
    const pickCell = (l, i) => !canDecide ? ''
      : (l.status === 'PENDING'
          ? '<td class="lv-pick"><input type="checkbox" class="lv-pick-box" data-i="' + i + '"></td>'
          : '<td class="lv-pick"></td>');
    $('leaves-table').innerHTML = '<table><tr>' + (canDecide ? '<th class="lv-pick"></th>' : '') +
      '<th>Name</th><th>From</th><th>To</th><th>Days</th>' +
      '<th>Type</th><th>Reason</th><th>Govt. certificate</th><th>Status</th><th>Applied</th>' +
      '<th>Decided by</th><th>Action</th></tr>' +
      rows.map((l, i) =>
        '<tr>' + pickCell(l, i) + '<td>' + esc(userName(l.u)) + '</td><td>' + esc(l.from) + '</td><td>' + esc(l.to) +
        '</td><td>' + dayCount(l) + '</td><td>' + esc(LEAVE_LABEL[l.type] || l.type) +
        '</td><td class="remark">' + esc(l.reason || '') + '</td><td>' + certCell(l) +
        '</td><td><span class="tag ' + (l.status === 'APPROVED' ? 'OK'
          : l.status === 'REJECTED' ? 'ERR' : l.status === 'SUPERSEDED' ? '' : 'WARN') +
        '">' + esc(l.status === 'SUPERSEDED' ? 'DUPLICATE' : l.status) +
        '</span></td><td>' + esc(String(l.at).slice(0, 10)) + '</td><td>' +
        decidedBy(l) + '</td><td>' + actionsFor(l, i) + '</td></tr>').join('') + '</table>';
    bindPhotoButtons($('leaves-table'));
    lvShowDupes(rows, canDecide);
    $('leaves-bulk').hidden = !(canDecide && pending);
    $('lv-chk-all').checked = false;
    $('leaves-table').querySelectorAll('.lv-pick-box').forEach(c => { c.onchange = lvSyncBar; });
    lvSyncBar();
    $('leaves-table').querySelectorAll('button[data-dec]').forEach(b => {
      b.onclick = async () => {
        const l = rows[Number(b.dataset.i)];
        if (!confirm((b.dataset.dec === 'REJECTED' ? 'Reject' : 'Approve') + ' leave of ' +
          userName(l.u) + ' (' + l.from + ' → ' + l.to + ')?')) return;
        const r = await Api.post({ action: 'leaveDecide', token: token, leaveId: l.id, decision: b.dataset.dec });
        if (r.ok) renderLeaves(); else alert('Failed: ' + r.code);
      };
    });
  }

  /** The phone queue as the table last drew it — what the tick boxes mean. */
  let drRows = [];

  /** The leaves ticked right now, in the order the table drew them. */
  function lvPicked() {
    return Array.from($('leaves-table').querySelectorAll('.lv-pick-box'))
      .filter(c => c.checked)
      .map(c => lvRows[Number(c.dataset.i)])
      .filter(Boolean);
  }

  /** Keep the count and the buttons honest about what is actually ticked. */
  function lvSyncBar() {
    const boxes = $('leaves-table').querySelectorAll('.lv-pick-box');
    const n = lvPicked().length;
    $('lv-sel-count').textContent = n
      ? n + ' of ' + boxes.length + ' pending selected'
      : 'Nothing selected';
    $('btn-lv-bulk-ok').disabled = !n;
    $('btn-lv-bulk-no').disabled = !n;
    $('lv-chk-all').checked = !!boxes.length && n === boxes.length;
  }

  function lvToggleAll() {
    const on = $('lv-chk-all').checked;
    $('leaves-table').querySelectorAll('.lv-pick-box').forEach(c => { c.checked = on; });
    lvSyncBar();
  }

  /**
   * Decide a whole selection in one call. The server re-checks scope and the
   * approval right for every leave in the list, so this is a convenience for
   * the officer, not a shortcut around authorisation.
   */
  async function lvBulkDecide(decision) {
    const picked = lvPicked();
    if (!picked.length) return;
    const verb = decision === 'APPROVED' ? 'Approve' : 'Reject';
    const names = picked.slice(0, 5).map(l => userName(l.u)).join(', ') +
      (picked.length > 5 ? ' and ' + (picked.length - 5) + ' more' : '');
    if (!confirm(verb + ' ' + picked.length + ' leave application' +
      (picked.length === 1 ? '' : 's') + '?\n\n' + names +
      '\n\nYour name is recorded against every one of them.')) return;
    // A bulk rejection is a decision against people, so it carries a reason.
    let note = '';
    if (decision === 'REJECTED') {
      note = (prompt('Why are these being rejected? (recorded against your name)', '') || '').trim();
      if (!note) return;
    }
    const ok = $('btn-lv-bulk-ok'), no = $('btn-lv-bulk-no');
    ok.disabled = no.disabled = true;
    $('lv-sel-count').textContent =
      (decision === 'APPROVED' ? 'Approving ' : 'Rejecting ') + picked.length + '\u2026';
    try {
      const r = await Api.post({ action: 'leaveDecideBulk', token: token,
        leaveIds: picked.map(l => l.id).join(','), decision: decision, reason: note });
      if (!r.ok) {
        if (['AUTH', 'EXPIRED', 'REVOKED'].indexOf(r.code) >= 0) { authLost(); return; }
        alert('Failed: ' + r.code);
        return;
      }
      const missed = (r.skipped || []).length;
      if (missed) {
        alert(r.changed + ' decided. ' + missed + ' were left alone \u2014 already in that ' +
          'state, or outside your sector.');
      }
      await renderLeaves();
    } catch (e) {
      alert('Could not reach the server \u2014 nothing was decided.');
    } finally {
      ok.disabled = no.disabled = false;
      lvSyncBar();
    }
  }

  // ---------------- Verification queue --------------------------------------
  // 695 centres a day cannot be checked by eye. The arithmetic in Verify.gs
  // narrows that to the reports that contradict themselves, and this tab is
  // where a person looks at the photograph and says what they saw. Nothing
  // here decides anything: a verdict is a record of what an officer concluded.
  let vfyData = null;
  let vfyReviews = {};
  let vfyLoadedYm = null;

  const VFY_VERDICT = {
    MATCHES: { label: 'Photo matches', cls: 'OK' },
    MISMATCH: { label: 'Does not match', cls: 'ERR' },
    EXPLAINED: { label: 'Explained', cls: 'WARN' }
  };

  function fillVerifyControls() {
    const now = new Date();
    const opts = [];
    for (let i = 0; i < 6; i++) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      const ym = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
      opts.push('<option value="' + ym + '">' + monthName(ym) + '</option>');
    }
    $('vfy-month').innerHTML = opts.join('');
    $('vfy-scope').innerHTML = '<option value="ALL">All centres in my scope</option>' +
      (names.sectors || []).map(sc =>
        '<option value="' + esc(sc.code) + '">' + esc(sc.name) + ' (' + esc(sc.code) + ')</option>').join('');
  }

  async function loadVerify() {
    const ym = $('vfy-month').value;
    $('vfy-loading').textContent = 'Loading…';
    const [file, rev] = await Promise.all([
      Api.fetchJson('summary/verify/' + ym + '.json'),
      Api.post({ action: 'reviewList', token: token, ym: ym })
    ]);
    $('vfy-loading').textContent = '';
    if (rev && !rev.ok && ['AUTH', 'EXPIRED', 'REVOKED'].indexOf(rev.code) >= 0) { authLost(); return; }
    vfyData = file;
    vfyReviews = (rev && rev.ok && rev.reviews) || {};
    vfyLoadedYm = ym;
    // After vfyLoadedYm: the day labels are formatted through vfyIso, which
    // reads it, and would otherwise render as ".28.null".
    vfyFillDays();
    renderVerify();
  }

  const vfyIso = dd => vfyLoadedYm + '-' + dd;

  /** Findings in the caller's scope, filtered and ranked. */
  /**
   * Fill the day filter from the days this month's run actually produced, so
   * it never offers a date with nothing behind it. Rebuilt whenever a new
   * month loads; the current choice is kept if that day still exists.
   */
  function vfyFillDays() {
    const sel = $('vfy-day');
    if (!sel) return;
    const keep = sel.value;
    const days = Array.from(new Set((vfyData && vfyData.findings || []).map(f => f.d)))
      .sort((a, b) => Number(b) - Number(a));
    sel.innerHTML = '<option value="ALL">Every day this month</option>' +
      days.map(d => '<option value="' + esc(d) + '">' +
        esc(prettyDay(vfyIso(d))) + '</option>').join('');
    if (keep && days.indexOf(keep) >= 0) sel.value = keep;
  }

  function vfyRows() {
    if (!vfyData) return [];
    const sc = $('vfy-scope').value;
    const show = $('vfy-filter').value;
    const day = ($('vfy-day') || {}).value || 'ALL';
    const q = ($('vfy-search').value || '').trim().toLowerCase();
    return (vfyData.findings || []).filter(f => {
      if (!names.awcs[f.a]) return false;            // outside this viewer's scope
      if (sc !== 'ALL' && names.awcs[f.a].sc !== sc) return false;
      if (day !== 'ALL' && String(f.d) !== day) return false;
      const r = vfyReviews[f.a + '|' + vfyIso(f.d)];
      if (show === 'open' && r) return false;
      if (show === 'mismatch' && (!r || r.v !== 'MISMATCH')) return false;
      if (q && (awcName(f.a) + ' ' + sectorName(f.s)).toLowerCase().indexOf(q) < 0) return false;
      return true;
    });
  }

  /**
   * What the district's own fitted model expects this centre to have used,
   * given the beneficiaries it entered. b is [per child, per pregnant woman,
   * per other]; null when the month had too little data to fit that item.
   */
  function vfyExpected(day, item, n) {
    const md = (vfyData.medians || {})[day];
    const f = md && md[item];
    if (!f || !f.b) return null;
    return f.b[0] * n.c + f.b[1] * n.p + f.b[2] * n.o;
  }

  /**
   * One measure as a bar against its expectation.
   *
   * Direction is never carried by colour alone: every bar takes a glyph and a
   * word as well, which is also what lets the two status hues sit in one list.
   * The scale is shared between the bar and the expectation tick, so the two
   * are comparable by eye - that is the whole point of drawing it.
   */
  function vfyBar(label, got, want, unit, basis) {
    // The question is polarity - short or over, and by how much - not
    // magnitude, so the bar diverges from the reference rather than growing
    // from zero. The midpoint IS the expectation; distance from it is the
    // finding. Capped at +/-100% so one wild centre cannot flatten the rest.
    const pct = want > 0 ? ((got - want) / want) * 100 : 0;
    const shown = Math.max(-100, Math.min(100, pct));
    const near = Math.abs(pct) < 20;
    const cls = near ? 'near' : pct > 0 ? 'over' : 'under';
    const word = near ? 'as expected' : pct > 0 ? 'over' : 'short';
    const glyph = near ? '\u2022' : pct > 0 ? '\u25b2' : '\u25bc';
    const round = v => Math.abs(v) >= 100 ? Math.round(v) : Math.round(v * 10) / 10;
    const half = Math.abs(shown) / 2;             // half the track is each side
    const style = pct > 0
      ? 'left:50%;width:' + half.toFixed(1) + '%'
      : 'right:50%;width:' + half.toFixed(1) + '%';
    const capped = Math.abs(pct) > 100 ? ' vb-capped' : '';
    return '<div class="vb" data-item="' + esc(String(unit).toLowerCase()) +
      '" title="' + esc(label) + ': ' + round(got) + ' ' + esc(unit) +
      ' used against ' + round(want) + ' ' + esc(basis) + '">' +
      '<span class="vb-l"><i class="vb-dot"></i>' + esc(label) + '</span>' +
      '<span class="vb-track">' +
        '<span class="vb-zero"></span>' +
        '<span class="vb-fill ' + cls + capped + '" style="' + style + '"></span>' +
      '</span>' +
      '<span class="vb-v">' + round(got) + '</span>' +
      '<span class="vb-x ' + cls + '">' + glyph + ' ' +
        (near ? word : Math.abs(Math.round(pct)) + '% ' + word) +
        ' <span class="vb-exp">vs ' + round(want) + ' expected</span></span>' +
      '</div>';
  }

  /** Which reference the cards are comparing against right now. */
  function vfyBasis() {
    const el = document.querySelector('input[name="vfy-cmp"]:checked');
    return el ? el.value : 'district';
  }

  /** The measures behind one finding, drawn rather than described. */
  function vfyMeasures(f) {
    const items = vfyData.items || [];
    const bars = [];

    const basis = vfyBasis();
    const refFor = (item, n) => basis === 'norm'
      ? { v: window.normFor(item, n), why: 'the prescribed entitlement' }
      : { v: vfyExpected(f.d, item, n), why: 'the district average' };

    // Meals first: it is the one an officer checks against the photograph.
    const wantMeals = refFor('meals', f.n);
    if (wantMeals.v != null) bars.push(vfyBar('Meals', f.n.m, wantMeals.v, 'meals', wantMeals.why));

    // Then any consumable the reasons actually complained about.
    const flagged = {};
    (f.r || []).forEach(x => {
      if (x.code !== 'PERHEAD_HIGH' && x.code !== 'PERHEAD_LOW') return;
      items.forEach(it => { if (x.t.indexOf(it) >= 0) flagged[it] = true; });
    });
    items.forEach((it, j) => {
      if (!flagged[it]) return;
      const want = refFor(it, f.n);
      if (want.v == null) return;
      bars.push(vfyBar(it.charAt(0).toUpperCase() + it.slice(1),
        (f.n.u || [])[j] || 0, want.v, it, want.why));
    });

    // A register that does not balance has no expectation to plot against -
    // the opening and closing figures are not in this file - so it is stated
    // as a chip rather than invented as a bar.
    const ledger = (f.r || []).filter(x => x.code === 'LEDGER_OFF').map(x => {
      const hit = items.filter(it => x.t.toLowerCase().indexOf(it) >= 0)[0];
      return '<span class="vb-chip" title="' + esc(x.t) + '">\u26a0 ' +
        esc(hit ? hit + ' register does not balance' : 'register does not balance') + '</span>';
    }).join('');

    const other = (f.r || []).filter(x =>
      x.code === 'MEALS_SHORT' || x.code === 'MEALS_EXCESS').map(x =>
      '<span class="vb-chip" title="' + esc(x.t) + '">\u26a0 ' +
      esc(x.code === 'MEALS_SHORT' ? 'meals short of beneficiaries present'
        : 'more meals than beneficiaries present') + '</span>').join('');

    const noNorm = !bars.length && vfyBasis() === 'norm'
      ? '<p class="vb-nonorm">No entitlement is configured for these commodities, so ' +
        'this centre cannot be measured against one. Set them in console/js/norms.js ' +
        'from the Government Order in force.</p>' : '';
    return noNorm + (bars.length ? '<div class="vb-set">' + bars.join('') + '</div>' : '') +
      (ledger || other ? '<div class="vb-chips">' + ledger + other + '</div>' : '') +
      // The full wording is kept, not discarded: an officer writing a note
      // needs the sentence, and the record has to stay quotable.
      '<details class="vb-more"><summary>wording</summary><ul class="vfy-why">' +
      (f.r || []).map(x => '<li>' + esc(x.t) + '</li>').join('') + '</ul></details>';
  }

  function renderVerify() {
    if (!vfyData) {
      $('vfy-queue').innerHTML = Charts.empty(
        'No verification run published for this month yet. It is built by the nightly job.');
      $('vfy-cards').innerHTML = '';
      $('vfy-behaviour').innerHTML = '';
      return;
    }
    const rows = vfyRows();
    const all = (vfyData.findings || []).filter(f => names.awcs[f.a]);
    const reviewed = all.filter(f => vfyReviews[f.a + '|' + vfyIso(f.d)]);
    const mism = reviewed.filter(f => vfyReviews[f.a + '|' + vfyIso(f.d)].v === 'MISMATCH');

    // Say what the comparison rests on, every time, so a reader is never
    // guessing which of the two questions the bars are answering.
    const cmpNote = $('vfy-cmp-note');
    if (cmpNote) {
      cmpNote.textContent = vfyBasis() === 'norm'
        ? (window.normsConfigured()
            ? window.NUTRITION_NORMS.source
            : 'Not configured yet — set the per-day quantities in console/js/norms.js.')
        : 'Fitted across every centre that reported that day.';
    }

    $('vfy-cards').innerHTML =
      bigcard('bc-red', 'Reports to check', all.length - reviewed.length, 'not yet reviewed') +
      bigcard('bc-grey', 'Flagged this month', all.length, 'of every report filed') +
      bigcard('bc-teal', 'Reviewed', reviewed.length,
        all.length ? Math.round(100 * reviewed.length / all.length) + '% of the queue' : '') +
      bigcard('bc-maroon', 'Confirmed mismatches', mism.length, 'photo did not match the entry');

    if (!rows.length) {
      $('vfy-queue').innerHTML = Charts.empty(all.length
        ? 'Nothing matches these filters — try "Everything".'
        : 'No report contradicted itself this month.');
    } else {
      const phBtn = (id, label) => id
        ? '<button class="btn btn-plain btn-inline" data-ph="' + esc(id) + '">' + label + '</button> '
        : '';
      $('vfy-queue').innerHTML = rows.slice(0, 200).map((f, i) => {
        const iso = vfyIso(f.d);
        const r = vfyReviews[f.a + '|' + iso];
        const badge = r
          ? '<span class="tag ' + VFY_VERDICT[r.v].cls + '">' + esc(VFY_VERDICT[r.v].label) +
            '</span> <span class="reg-sub">' + esc(r.by) + ', ' + esc(String(r.at).slice(0, 10)) +
            (r.n ? ' — ' + esc(r.n) : '') + '</span>'
          : '<span class="tag WARN">not reviewed</span>';
        const items = (vfyData.items || []).map((k, j) =>
          esc(k) + ' ' + (f.n.u ? f.n.u[j] : 0)).join(' · ');
        return '<div class="vfy-card">' +
          '<div class="vfy-head"><b>' + esc(awcName(f.a)) + '</b>' +
            '<span class="reg-sub">' + esc(sectorName(f.s)) + ' · ' + esc(prettyDay(iso)) + '</span>' +
            '<span class="vfy-score" title="How far this report is from adding up">' +
            f.score + '</span></div>' +
          '<div class="vfy-body">' + vfyMeasures(f) +
          '<div class="vfy-entered">Entered: <b>' + f.n.c + '</b> ' +
            (f.n.c === 1 ? 'child' : 'children') + ' · ' + f.n.p + ' pregnant · ' +
            f.n.o + (f.n.o === 1 ? ' other' : ' others') + ' · <b>' + f.n.m + '</b> ' +
            (f.n.m === 1 ? 'meal' : 'meals') +
            (items ? '<span class="reg-sub"> — ' + items + '</span>' : '') + '</div></div>' +
          '<div class="vfy-actions">' +
            phBtn(f.ph.c, 'children photo') + phBtn(f.ph.m, 'meal photo') +
            phBtn(f.ph.p, 'pregnant photo') + phBtn(f.ph.o, 'others photo') +
            '<span class="vfy-verdict">' + badge + '</span>' +
            '<span class="vfy-btns">' +
              '<button class="btn btn-plain btn-inline" data-v="MATCHES" data-i="' + i + '">Photo matches</button> ' +
              '<button class="btn btn-plain btn-inline" data-v="MISMATCH" data-i="' + i + '">Does not match</button> ' +
              '<button class="btn btn-plain btn-inline" data-v="EXPLAINED" data-i="' + i + '">Explained</button>' +
            '</span></div></div>';
      }).join('') +
      (rows.length > 200 ? '<p class="info">Showing the 200 highest-scoring of ' +
        rows.length + '. Narrow by sector to see the rest.</p>' : '');
      bindPhotoButtons($('vfy-queue'));
      $('vfy-queue').querySelectorAll('button[data-v]').forEach(b => {
        b.onclick = () => submitVerdict(rows[Number(b.dataset.i)], b.dataset.v, b);
      });
    }

    // Behaviour is a question about a centre, not about one report, so it sits
    // apart from the queue and carries no verdict buttons.
    const beh = (vfyData.centres || []).filter(c => names.awcs[c.a] &&
      ($('vfy-scope').value === 'ALL' || names.awcs[c.a].sc === $('vfy-scope').value));
    $('vfy-behaviour').innerHTML = !beh.length
      ? Charts.empty('No centre showed an unusual reporting pattern this month.')
      : '<table><tr><th>Sector</th><th>AWC</th><th>Days filed</th><th>Avg children</th>' +
        '<th>Score</th><th>What stands out</th></tr>' +
        beh.slice(0, 100).map(c => '<tr><td>' + esc(sectorName(c.s)) + '</td><td>' +
          esc(awcName(c.a)) + '</td><td>' + c.days + '</td><td>' + c.mean + '</td><td>' +
          c.score + '</td><td class="remark">' +
          c.r.map(x => esc(x.t)).join('<br>') + '</td></tr>').join('') + '</table>';
  }

  async function submitVerdict(f, verdict, btn) {
    const iso = vfyIso(f.d);
    const note = verdict === 'MATCHES' ? ''
      : (prompt(verdict === 'MISMATCH'
          ? 'What did the photograph actually show? (recorded against your name)'
          : 'What explains it? (recorded against your name)', '') || '').trim();
    if (verdict !== 'MATCHES' && !note) return;   // a verdict against someone needs a reason
    btn.disabled = true;
    try {
      const res = await Api.post({ action: 'reviewFinding', token: token,
        awcId: f.a, date: iso, verdict: verdict, note: note,
        score: f.score, codes: f.r.map(x => x.code).join(',') });
      if (!res.ok) { alert('Could not record it: ' + res.code); return; }
      vfyReviews[f.a + '|' + iso] = { v: verdict, n: note, by: res.by || me.name, at: res.at || '' };
      renderVerify();
    } catch (e) {
      alert('Could not reach the server.');
    } finally {
      btn.disabled = false;
    }
  }

  function verifyCsv() {
    if (!vfyData) return;
    const rows = [['date', 'sector', 'awc_id', 'awc', 'score', 'children', 'pregnant',
      'others', 'meals', 'reasons', 'verdict', 'reviewed_by', 'note']];
    vfyRows().forEach(f => {
      const iso = vfyIso(f.d);
      const r = vfyReviews[f.a + '|' + iso];
      rows.push([iso, sectorName(f.s), f.a, awcName(f.a), f.score, f.n.c, f.n.p, f.n.o, f.n.m,
        f.r.map(x => x.t).join(' | '), r ? r.v : 'NOT_REVIEWED', r ? r.by : '', r ? r.n : '']);
    });
    downloadCsv('report-verification-' + vfyLoadedYm + '.csv', rows);
  }

  // ---------------- Map ----------------
  // The payload is pre-computed by the summary trigger and served through an
  // authorised call — it holds precise GPS of identifiable staff and so is
  // deliberately NOT among the public summary files the rest of this console
  // reads. Scope filtering happens server-side.
  let mapLoaded = false;

  const MAP_CHIPS = [
    { k: 'all', label: 'Everything', c: 'all' },
    { k: 'present', label: 'Present', c: 'present' },
    { k: 'doubt', label: 'Not trustworthy', c: 'doubt' },
    { k: 'nofix', label: 'No fix', c: 'nofix' },
    { k: 'unmarked', label: 'Not marked', c: 'unmarked' },
    { k: 'filed', label: 'Filed', c: 'filed' }
  ];

  function renderMapChips() {
    const n = DistrictMap.counts();
    const cur = DistrictMap.getFilter();
    $('map-chips').innerHTML = MAP_CHIPS.map(ch =>
      '<button class="map-chip' + (ch.k === cur ? ' sel' : '') + '" data-f="' + ch.k + '">' +
      esc(ch.label) + '<b>' + (n[ch.c] || 0) + '</b></button>').join('');
    $('map-chips').querySelectorAll('button[data-f]').forEach(b => {
      b.onclick = () => {
        DistrictMap.setFilter(b.dataset.f, mapNameOf, mapUnitOf);
        renderMapChips();
      };
    });
  }

  const mapNameOf = uid => (names.users[uid] && names.users[uid].n) || uid;
  const mapUnitOf = aid => (names.awcs[aid] && names.awcs[aid].n) || aid;

  async function loadMap() {
    $('map-when').textContent = 'Loading…';
    const res = await Api.post({ action: 'mapDay', token: token });
    if (!res.ok) {
      if (['AUTH', 'EXPIRED', 'REVOKED'].indexOf(res.code) >= 0) { authLost(); return; }
      $('map-when').textContent = res.code === 'NOT_BUILT'
        ? 'The map has not been built yet today — it is produced by the same job that refreshes the dashboard.'
        : 'Could not load the map (' + res.code + ').';
      return;
    }
    mapLoaded = true;
    DistrictMap.render($('map-canvas'), res, mapNameOf, mapUnitOf);
    renderMapChips();
    const n = DistrictMap.counts();
    $('map-when').textContent = 'As of ' + String(res.generatedAt || '').slice(11, 16) +
      ' · ' + n.present + ' marked, ' + n.unmarked + ' not marked, ' + n.filed + ' reports' +
      ' · positions shown for ' + n.all + ' of them';
  }

  // ---------------- Leave Register ----------------
  // One tabular view of the whole annual register: entitlement, days taken,
  // days pending a decision, and balance for every person in scope. All the
  // arithmetic that decides a balance is done SERVER-side (apiLeaveRegister_)
  // and shipped here as numbers, so this tab can never disagree with the
  // balance the worker sees in the app.
  let regData = null;

  function fillRegisterControls() {
    const y = new Date().getFullYear();
    $('reg-year').innerHTML = [y, y - 1, y - 2]
      .map(v => '<option value="' + v + '">' + v + '</option>').join('');
    $('reg-sector').innerHTML = '<option value="ALL">All sectors in my scope</option>' +
      (names.sectors || []).map(sc =>
        '<option value="' + esc(sc.code) + '">' + esc(sc.name) + ' (' + esc(sc.code) + ')</option>').join('');
  }

  async function loadRegister() {
    $('reg-table').innerHTML = '<p class="info">Loading register&hellip;</p>';
    const res = await Api.post({ action: 'leaveRegister', token: token, year: $('reg-year').value });
    if (!res.ok) {
      if (['AUTH', 'EXPIRED', 'REVOKED'].indexOf(res.code) >= 0) { authLost(); return; }
      $('reg-table').innerHTML = '<p class="info">Could not load the register (' + esc(res.code) + ').</p>';
      return;
    }
    regData = res;
    renderRegister();
  }

  /** Rows for the current filters: every in-scope person, zero-filled. */
  function registerRows() {
    if (!regData) return [];
    const stat = {};
    (regData.rows || []).forEach(r => { stat[r.u] = r; });
    const sec = $('reg-sector').value;
    const q = $('reg-search').value.trim().toLowerCase();
    const only = $('reg-only').value;
    const ent = regData.ent || {};
    // The blurb states the entitlement for the year ACTUALLY on screen, so
    // looking at 2025 does not describe it with 2026's rule.
    if (ent.OPTIONAL != null) $('reg-ent-opt').textContent = ent.OPTIONAL;
    if (ent.CASUAL != null) $('reg-ent-cas').textContent = ent.CASUAL;
    if (ent.EARNED != null) $('reg-ent-earn').textContent = ent.EARNED;
    const out = [];
    Object.keys(names.users || {}).forEach(uid => {
      const u = names.users[uid];
      if (u.s && u.s !== 'ACTIVE') return;   // retired/blocked staff hold no live balance
      if (sec !== 'ALL' && u.sc !== sec) return;
      if (q && (u.n || '').toLowerCase().indexOf(q) < 0 && uid.toLowerCase().indexOf(q) < 0) return;
      const st = stat[uid] || { taken: {}, pend: {} };
      const per = {};
      let totTaken = 0, totPend = 0, exhausted = false;
      LEAVE_ORDER.forEach(t => {
        const taken = st.taken[t] || 0;
        const pend = st.pend[t] || 0;
        const cap = ent[t];                  // undefined for SICK = uncapped
        const bal = cap == null ? null : Math.max(0, cap - taken - pend);
        // When an entitlement is cut mid-year, days already sanctioned can
        // exceed it. A balance of 0 would hide that; the overdraw is exactly
        // what an officer needs to see, so it is carried separately.
        const over = cap == null ? 0 : Math.max(0, taken + pend - cap);
        per[t] = { ent: cap == null ? null : cap, taken: taken, pend: pend,
          bal: bal, over: over };
        totTaken += taken;
        totPend += pend;
        if (bal === 0) exhausted = true;
      });
      if (only === 'active' && !totTaken && !totPend) return;
      if (only === 'exhausted' && !exhausted) return;
      out.push({ uid: uid, name: u.n || uid, cadre: u.c || '', sc: u.sc || '',
        role: u.r || '', per: per, totTaken: totTaken, totPend: totPend });
    });
    out.sort((a, b) => a.sc === b.sc ? a.name.localeCompare(b.name) : a.sc.localeCompare(b.sc));
    return out;
  }

  /** Column set: all four types, or just the one the type filter selects. */
  function registerTypes() {
    const t = $('reg-type').value;
    return t ? [t] : LEAVE_ORDER.slice();
  }

  function renderRegister() {
    if (!regData) return;
    const rows = registerRows();
    const types = registerTypes();

    const sum = { taken: 0, pend: 0, people: 0, med: 0 };
    rows.forEach(r => {
      types.forEach(t => { sum.taken += r.per[t].taken; sum.pend += r.per[t].pend; });
      sum.med += r.per.SICK.taken;
      if (types.some(t => r.per[t].taken || r.per[t].pend)) sum.people++;
    });
    $('reg-cards').innerHTML =
      bigcard('bc-grey', 'Staff in register', rows.length, 'active staff in scope') +
      bigcard('bc-teal', 'Staff who took leave', sum.people, String(regData.year)) +
      bigcard('bc-olive', 'Days taken', sum.taken, 'approved days') +
      bigcard('bc-maroon', 'Days awaiting decision', sum.pend, 'held against balance') +
      bigcard('bc-blue', 'Medical days', sum.med, 'no annual limit');

    if (!rows.length) {
      $('reg-table').innerHTML = '<p class="info">No staff match these filters.</p>';
      $('reg-apps-head').hidden = true;
      $('reg-apps').innerHTML = '';
      $('reg-heat').innerHTML = '';
      return;
    }

    const head = '<table><tr><th>Name</th><th>User ID</th><th>Cadre</th><th>Sector</th>' +
      types.map(t => '<th>' + esc(LEAVE_LABEL[t]) +
        (regData.ent[t] != null ? ' (' + regData.ent[t] + ')' : ' (no limit)') +
        '<br><span class="reg-sub">taken &middot; pending &middot; balance</span></th>').join('') +
      '<th>Total taken</th></tr>';
    const body = rows.map(r => '<tr><td>' + esc(r.name) + '</td><td>' + esc(r.uid) +
      '</td><td>' + esc(r.cadre) + '</td><td>' + esc(sectorName(r.sc)) + '</td>' +
      types.map(t => {
        const c = r.per[t];
        const bal = c.bal == null ? '&infin;' : c.bal;
        const cls = c.over ? ' class="reg-over"' : c.bal === 0 ? ' class="reg-zero"' : '';
        const flag = c.over
          ? ' <span class="reg-overtag" title="Days already sanctioned exceed this year&rsquo;s ' +
            'entitlement of ' + c.ent + '. Nothing has been withdrawn.">' + c.over + ' over</span>'
          : '';
        return '<td' + cls + '>' + c.taken + ' &middot; ' + c.pend + ' &middot; <b>' + bal +
          '</b>' + flag + '</td>';
      }).join('') +
      '<td>' + r.totTaken + (r.totPend ? ' (+' + r.totPend + ')' : '') + '</td></tr>').join('');
    $('reg-table').innerHTML = head + body + '</table>';

    renderRegisterApps();
    renderRegisterHeat();
  }

  function registerApps() {
    if (!regData) return [];
    const sec = $('reg-sector').value;
    const q = $('reg-search').value.trim().toLowerCase();
    const type = $('reg-type').value;
    return (regData.apps || []).filter(a => {
      const u = names.users[a.u];
      if (!u) return false;
      if (type && a.type !== type) return false;
      if (sec !== 'ALL' && u.sc !== sec) return false;
      if (q && (u.n || '').toLowerCase().indexOf(q) < 0 && a.u.toLowerCase().indexOf(q) < 0) return false;
      return true;
    });
  }

  function renderRegisterApps() {
    const apps = registerApps();
    $('reg-apps-head').hidden = !apps.length;
    if (!apps.length) { $('reg-apps').innerHTML = ''; return; }
    $('reg-apps').innerHTML = '<table><tr><th>Name</th><th>Sector</th><th>From</th><th>To</th>' +
      '<th>Days</th><th>Type</th><th>Reason</th><th>Govt. certificate</th>' +
      '<th>Status</th><th>Applied</th><th>Decided by</th></tr>' +
      apps.map(a => {
        const u = names.users[a.u] || {};
        return '<tr><td>' + esc(u.n || a.u) + '</td><td>' + esc(sectorName(u.sc)) +
          '</td><td>' + esc(a.from) + '</td><td>' + esc(a.to) + '</td><td>' + a.days +
          '</td><td>' + esc(LEAVE_LABEL[a.type] || a.type) + '</td><td>' + esc(a.reason || '') +
          '</td><td>' + certCell(a) + '</td><td><span class="tag ' +
          (a.status === 'APPROVED' ? 'OK' : a.status === 'REJECTED' ? 'ERR' : 'WARN') + '">' +
          esc(a.status) + '</span></td><td>' + esc(String(a.at).slice(0, 10)) + '</td><td>' +
          decidedBy(a) + '</td></tr>';
      }).join('') + '</table>';
    bindPhotoButtons($('reg-apps'));
  }

  function registerCsv() {
    if (!regData) return;
    const types = registerTypes();
    const head = ['user_id', 'name', 'cadre', 'sector_code', 'sector'];
    types.forEach(t => head.push(t + '_entitled', t + '_taken', t + '_pending', t + '_balance',
      t + '_over_entitlement'));
    head.push('total_taken', 'total_pending');
    const rows = [head];
    registerRows().forEach(r => {
      const line = [r.uid, r.name, r.cadre, r.sc, sectorName(r.sc)];
      types.forEach(t => {
        const c = r.per[t];
        line.push(c.ent == null ? 'NO LIMIT' : c.ent, c.taken, c.pend,
          c.bal == null ? 'NO LIMIT' : c.bal, c.over || 0);
      });
      line.push(r.totTaken, r.totPend);
      rows.push(line);
    });
    downloadCsv('leave-register-' + regData.year + '.csv', rows);
  }

  function registerAppsCsv() {
    if (!regData) return;
    const rows = [['leave_id', 'user_id', 'name', 'sector', 'from', 'to', 'days', 'type',
      'reason', 'status', 'applied_at', 'decided_by', 'decided_by_name', 'decided_at',
      'govt_institution', 'certificate_no', 'certificate_photo_id']];
    registerApps().forEach(a => {
      const u = names.users[a.u] || {};
      rows.push([a.id, a.u, u.n || '', sectorName(u.sc), a.from, a.to, a.days,
        LEAVE_LABEL[a.type] || a.type, a.reason || '', a.status, a.at, a.by || '',
        a.byName || '', a.byAt || '', a.mi || '', a.mc || '', a.mp || '']);
    });
    downloadCsv('leave-applications-' + regData.year + '.csv', rows);
  }

  // ---------------- Reports ----------------
  function fillReportControls() {
    $('report-ym').value = new Date().toISOString().slice(0, 7);
    const secs = (names.sectors || []);
    const all = (me.role === 'ADMIN' || me.role === 'CDPO')
      ? '<option value="ALL">Whole ' + (me.role === 'ADMIN' ? 'district' : 'project') + '</option>' : '';
    $('report-scope').innerHTML = all + secs.map(s =>
      '<option value="' + esc(s.code) + '">' + esc(s.name) + ' (' + esc(s.code) + ')</option>').join('');
  }

  function lateAfterFor(uid) {
    const u = names.users[uid] || {};
    const scheds = (orgData && orgData.schedules) || [];
    let best = null, bestScore = -1;
    for (const r of scheds) {
      const pOK = r.project_code === u.pj, pAll = r.project_code === 'ALL';
      const cOK = r.cadre === u.c, cAll = r.cadre === 'ALL';
      if (!(pOK || pAll) || !(cOK || cAll)) continue;
      const score = (pOK ? 2 : 0) + (cOK ? 1 : 0);
      if (score > bestScore) { best = r; bestScore = score; }
    }
    return (best && best.late_after) || '09:30';
  }

  async function buildReport() {
    const ym = $('report-ym').value;
    const scope = $('report-scope').value;
    if (!ym || !scope) return;
    $('report-table').innerHTML = '<p class="info">Building…</p>';
    const cur = (meta && meta.month) || new Date().toISOString().slice(0, 7);
    const path = sc => ym === cur ? 'summary/month/' + sc + '.json' : 'summary/archive/' + ym + '/' + sc + '.json';
    const secList = scope === 'ALL' ? (names.sectors || []).map(s => s.code) : [scope];
    const files = await Promise.all(secList.map(sc => Api.fetchJson(path(sc))));

    const dim = new Date(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)), 0).getDate();
    const anyFile = files.find(Boolean);
    if (!anyFile) {
      $('report-table').innerHTML = '<p class="info">No published data for ' + esc(ym) +
        ' yet. Month files appear after the first nightly run.</p>';
      reportRows = null;
      return;
    }
    const hols = {};
    for (let d = 1; d <= dim; d++) {
      const dd = String(d).padStart(2, '0');
      if ((anyFile.holidays && anyFile.holidays[dd]) ||
        new Date(ym + '-' + dd + 'T12:00:00').getDay() === 0) hols[dd] = 1;
    }
    const daysSoFar = ym === cur ? Math.min(dim, new Date().getDate()) : dim;
    let workingDays = 0;
    for (let d = 1; d <= daysSoFar; d++) {
      if (!hols[String(d).padStart(2, '0')]) workingDays++;
    }

    const perUser = [];
    const perSector = {};
    files.forEach((f, i) => {
      if (!f) return;
      const sc = secList[i];
      const stats = perSector[sc] = { staff: 0, present: 0, late: 0, outside: 0, leave: 0 };
      const uids = new Set(Object.keys(f.users || {}).concat(Object.keys(f.leaves || {})));
      uids.forEach(uid => {
        if (!names.users[uid]) return;
        const lateAt = lateAfterFor(uid);
        let present = 0, late = 0, outside = 0;
        const days = (f.users || {})[uid] || {};
        Object.keys(days).forEach(dd => {
          const c = days[dd];
          if (!c.IN || c.IN.x === 'REJ') return;
          present++;
          if (c.IN.t && c.IN.t > lateAt) late++;
          if (c.IN.gf === 'OUTSIDE') outside++;
        });
        const leave = Object.keys((f.leaves || {})[uid] || {}).length;
        const absent = Math.max(0, workingDays - present - leave);
        stats.staff++; stats.present += present; stats.late += late;
        stats.outside += outside; stats.leave += leave;
        perUser.push([userName(uid), (names.users[uid] || {}).c || '', sectorName(sc),
          present, late, outside, leave, absent,
          workingDays ? Math.round(100 * present / workingDays) + '%' : '–']);
      });
    });

    if (scope === 'ALL') {
      reportHead = ['Sector', 'Staff', 'Working days', 'Present-days', 'Avg %', 'Late', 'Outside', 'Leave days'];
      reportRows = secList.filter(sc => perSector[sc] && perSector[sc].staff).map(sc => {
        const s = perSector[sc];
        return [sectorName(sc), s.staff, workingDays, s.present,
          Math.round(100 * s.present / (s.staff * workingDays || 1)) + '%', s.late, s.outside, s.leave];
      });
    } else {
      reportHead = ['Name', 'Cadre', 'Sector', 'Present days', 'Late', 'Outside', 'Leave days', 'Absent', 'Attendance %'];
      reportRows = perUser.sort((a, b) => a[0] < b[0] ? -1 : 1);
    }
    $('report-table').innerHTML = '<p class="info">' + esc(ym) + ' — ' + workingDays +
      ' working days counted' + (ym === cur ? ' so far (month in progress)' : '') +
      '. Absent = working days − present − leave.</p>' +
      '<table><tr>' + reportHead.map(h => '<th>' + esc(h) + '</th>').join('') + '</tr>' +
      reportRows.map(r => '<tr>' + r.map(c => '<td>' + esc(c) + '</td>').join('') + '</tr>').join('') +
      '</table>';
  }

  function reportCsv() {
    if (!reportRows) { alert('Build a report first.'); return; }
    downloadCsv('attendance-report-' + $('report-ym').value + '-' + $('report-scope').value + '.csv',
      [reportHead].concat(reportRows));
  }

  // ---------------- All-time report (Excel) ----------------
  // The workbook itself is built by js/alltime.js (the same sheets as
  // tools/all-time-report.py); it and the ExcelJS library load on first click
  // so the console's boot stays light.
  function loadScriptOnce(src, ready) {
    return new Promise((resolve, reject) => {
      if (ready()) { resolve(); return; }
      const s = document.createElement('script');
      s.src = src;
      s.onload = resolve;
      s.onerror = () => reject(new Error('Could not load ' + src));
      document.head.appendChild(s);
    });
  }

  async function buildAllTime() {
    const btn = $('btn-report-alltime');
    const note = $('report-alltime-note');
    const say = msg => { note.hidden = false; note.textContent = msg; };
    btn.disabled = true;
    try {
      say('Loading…');
      await loadScriptOnce('vendor/exceljs.min.js', () => !!window.ExcelJS);
      await loadScriptOnce('js/alltime.js', () => !!window.AllTimeReport);
      const r = await window.AllTimeReport.build({ Api, names, meta, me, sectorName, lateAfterFor }, say);
      say('Downloaded: ' + r.rolls + ' on rolls, ' + r.never + ' never marked, ' + r.stopped +
        ' stopped marking, ' + r.opDays + ' operational days up to ' + r.endDate + '.');
    } catch (err) {
      say('Could not build the all-time report: ' + (err && err.message || err));
    } finally {
      btn.disabled = false;
    }
  }

  // ---------------- Heat maps (ported from the SJGP register, 16.10.2026) ----------------
  // Every map here is read off the month files the summariser already
  // publishes, so the district pays nothing new for them. An archived month
  // never changes and is kept for the session; the running month is re-read
  // after two minutes.
  const mfCache = {};
  function monthFile(ym, sc) {
    const cur = (meta && meta.month) || new Date().toISOString().slice(0, 7);
    const path = ym === cur ? 'summary/month/' + sc + '.json' : 'summary/archive/' + ym + '/' + sc + '.json';
    const hit = mfCache[path];
    if (hit && (ym !== cur || Date.now() - hit.at < 120000)) return hit.p;
    const p = Api.fetchJson(path).catch(() => null);
    mfCache[path] = { at: Date.now(), p: p };
    return p;
  }
  const hmIso = d => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  const MON3 = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const WD3 = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const dm = key => Number(key.slice(8, 10)) + ' ' + MON3[Number(key.slice(5, 7)) - 1];
  const hmPanel = (title, sub, body) => '<div class="hmpanel"><div class="chartbox"><h3>' + esc(title) +
    (sub ? ' <span class="mut" style="font-weight:500;font-size:12px">' + esc(sub) + '</span>' : '') + '</h3>' + body + '</div></div>';
  /** FIELD staff of the chosen scope, by sector. */
  function scopeStaff(scope) {
    const secList = scope === 'ALL' ? (names.sectors || []).map(s => s.code) : [scope];
    const by = {};
    secList.forEach(sc => { by[sc] = []; });
    Object.keys(names.users || {}).forEach(uid => {
      const u = names.users[uid];
      if (u.r === 'FIELD' && by[u.sc] && (!u.s || u.s === 'ACTIVE')) by[u.sc].push(uid);
    });
    return { secList: secList, by: by, n: secList.reduce((s, sc) => s + by[sc].length, 0) };
  }
  /** One day's figures across the scope's files: who marked, late, outside, on leave. */
  function dayFigures(files, staff, ym, dd) {
    const f = { present: 0, late: 0, outside: 0, full: 0, leave: 0 };
    staff.secList.forEach(sc => {
      const file = files[ym + '|' + sc];
      if (!file) return;
      staff.by[sc].forEach(uid => {
        const c = ((file.users || {})[uid] || {})[dd];
        const lv = ((file.leaves || {})[uid] || {})[dd];
        if (c && c.IN && c.IN.x !== 'REJ') {
          f.present++;
          if (c.IN.t && c.IN.t > lateAfterFor(uid)) f.late++;
          if (c.IN.gf === 'OUTSIDE') f.outside++;
          if (c.OUT && c.OUT.x !== 'REJ') f.full++;
        } else if (lv) f.leave++;
      });
    });
    return f;
  }
  async function scopeFiles(scope, yms, status) {
    const staff = scopeStaff(scope);
    const want = [];
    yms.forEach(ym => staff.secList.forEach(sc => want.push([ym, sc])));
    if (status) status.textContent = 'Reading ' + want.length + ' month file(s)…';
    const got = await Promise.all(want.map(([ym, sc]) => monthFile(ym, sc)));
    const files = {};
    got.forEach((f, i) => { if (f) files[want[i][0] + '|' + want[i][1]] = f; });
    if (status) status.textContent = '';
    return { staff: staff, files: files };
  }

  // THE FORTNIGHT IS A HEAT MAP WITH THE FIGURES ON IT. Six columns of
  // figures read one at a time; a tint under each lets the eye find the heavy
  // days of a column at once while the figure is still there to be read. EACH
  // COLUMN IS SCALED TO ITS OWN FORTNIGHT HIGH, because 900 present and 12
  // outside the fence are not on one scale, and darker is simply MORE: the
  // map does not say whether more is good. A Sunday or holiday is off and
  // carries no not-marked figure; a nought is left blank.
  // ---------- scroll hints ----------
  // A table wider than its panel scrolls sideways, but an overlay scrollbar
  // (Mac, touch, most laptops) shows nothing until you try; the cut-off right
  // edge just looks like the end. So every .tablewrap / .hmwrap that overflows
  // gets a line above it saying so, with a button for each direction, and the
  // scrollbar itself is styled to stay visible. Re-checked on every render and
  // resize; the hint hides again when the table fits.
  function scrollHints() {
    document.querySelectorAll('.tablewrap, .hmwrap').forEach(w => {
      const wide = w.scrollWidth > w.clientWidth + 2;
      const t = w.firstElementChild;
      if (t && t.tagName === 'TABLE' && !/(dayhm|hm|lvcal)/.test(t.className)) { t.classList.toggle('wide', wide); colGrips(w, t); }
      let n = w.previousElementSibling && w.previousElementSibling.classList.contains('scrollnudge') ? w.previousElementSibling : null;
      if (!wide) { if (n) n.hidden = true; return; }
      if (!n) {
        n = document.createElement('div');
        n.className = 'scrollnudge';
        n.innerHTML = '<span>Wider than the screen — scroll sideways, drag the header row, or drag a column edge to resize</span>' +
          '<button type="button" data-dir="-1" aria-label="Scroll left">&#9664;</button>' +
          '<button type="button" data-dir="1" aria-label="Scroll right">&#9654;</button>';
        n.querySelectorAll('button').forEach(b => b.onclick = () => w.scrollBy({ left: Number(b.dataset.dir) * Math.max(120, w.clientWidth * 0.7), behavior: 'smooth' }));
        w.parentNode.insertBefore(n, w);
        w.addEventListener('scroll', () => scrollEdges(w, n), { passive: true });
      }
      n.hidden = false;
      scrollEdges(w, n);
    });
  }
  // ---------- column grips ----------
  // Every heading of a list table carries a grip on its right edge. Drag it
  // to widen or narrow that column; double-click it to put the table back.
  // The first drag freezes every column at its present width and switches the
  // table to fixed layout, so only the dragged column moves and text that no
  // longer fits is cut with an ellipsis instead of pushing its neighbours.
  // Dragging a heading itself pans the table sideways - the natural gesture
  // when the right-hand columns are out of view. Heat maps keep their own
  // cell sizes and are left alone.
  function colGrips(w, t) {
    const row = t.rows[0];
    if (!row || t.dataset.grips) return;
    t.dataset.grips = '1';
    const widths = () => Array.from(row.cells).forEach(c => { c.style.width = c.getBoundingClientRect().width + 'px'; });
    Array.from(row.cells).forEach(th => {
      if (th.tagName !== 'TH') return;
      const g = document.createElement('span');
      g.className = 'colgrip';
      g.title = 'Drag to resize this column; double-click to reset the table';
      th.appendChild(g);
      g.onpointerdown = e => {
        if (e.button !== 0) return;
        e.preventDefault(); e.stopPropagation();
        if (!t.classList.contains('resized')) {
          const tw = t.getBoundingClientRect().width;
          widths(); t.style.width = tw + 'px'; t.classList.add('resized');
        }
        const x0 = e.clientX, w0 = th.getBoundingClientRect().width, tw0 = t.getBoundingClientRect().width;
        g.classList.add('on'); g.setPointerCapture(e.pointerId);
        g.onpointermove = ev => { const nw = Math.max(40, w0 + ev.clientX - x0); th.style.width = nw + 'px'; t.style.width = (tw0 - w0 + nw) + 'px'; };
        g.onpointerup = g.onpointercancel = () => { g.onpointermove = g.onpointerup = g.onpointercancel = null; g.classList.remove('on'); scrollHints(); };
      };
      g.ondblclick = e => {
        e.stopPropagation();
        Array.from(row.cells).forEach(c => { c.style.width = ''; });
        t.style.width = ''; t.classList.remove('resized'); scrollHints();
      };
      th.onpointerdown = e => {
        if (e.button !== 0 || !t.classList.contains('wide') || e.target.closest('.colgrip, input, button, a, select, label')) return;
        const x0 = e.clientX, s0 = w.scrollLeft; let moved = false;
        th.setPointerCapture(e.pointerId);
        th.onpointermove = ev => { const dx = ev.clientX - x0; if (!moved && Math.abs(dx) < 5) return; moved = true; w.scrollLeft = s0 - dx; };
        th.onpointerup = th.onpointercancel = () => { th.onpointermove = th.onpointerup = th.onpointercancel = null; };
      };
    });
  }
  function scrollEdges(w, n) {
    const b = n.querySelectorAll('button');
    b[0].disabled = w.scrollLeft <= 1;
    b[1].disabled = w.scrollLeft + w.clientWidth >= w.scrollWidth - 1;
  }
  function initScrollHints() {
    let due = 0;
    const soon = () => { if (!due) due = requestAnimationFrame(() => { due = 0; scrollHints(); }); };
    new MutationObserver(soon).observe($('main'), { childList: true, subtree: true });
    window.addEventListener('resize', soon);
    soon();
  }

  let fnDays = 21;
  try { fnDays = [14, 21, 30].indexOf(Number(localStorage.getItem('an_fn_days'))) >= 0 ? Number(localStorage.getItem('an_fn_days')) : 21; } catch (e) { /* storage may be shut */ }
  async function loadFortnight() {
    const scope = $('an-scope').value;
    if (!scope || !names) return;
    const el = $('an-fortnight');
    el.innerHTML = '<p class="info">Reading the last ' + fnDays + ' days…</p>';
    const now = new Date(), days = [];
    for (let i = 0; i < fnDays; i++) {
      const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
      days.push(hmIso(d));
    }
    const yms = Array.from(new Set(days.map(k => k.slice(0, 7))));
    const { staff, files } = await scopeFiles(scope, yms, null);
    if (!Object.keys(files).length) {
      el.innerHTML = '<p class="info">No published month file for this scope yet. The fortnight appears after the first nightly run.</p>';
      return;
    }
    const rows = days.map(key => {
      const ym = key.slice(0, 7), dd = key.slice(8, 10);
      const anyF = staff.secList.map(sc => files[ym + '|' + sc]).filter(Boolean)[0] || {};
      const off = (anyF.holidays && anyF.holidays[dd]) || (new Date(key + 'T12:00:00').getDay() === 0 ? 'Sunday' : '');
      const f = dayFigures(files, staff, ym, dd);
      f.absent = off ? null : Math.max(0, staff.n - f.present - f.leave);
      return Object.assign({ key: key, off: off }, f);
    });
    const cols = [['present', 'Present'], ['full', 'IN and OUT'], ['late', 'Late'], ['outside', 'Outside fence'], ['leave', 'On leave'], ['absent', 'Not marked']];
    const hi = {};
    cols.forEach(([k]) => { hi[k] = Math.max(0, ...rows.map(r => r[k] || 0)); });
    const bin = (v, k) => { if (!(v > 0) || !(hi[k] > 0)) return ''; const q = v / hi[k]; return q <= .2 ? 'k1' : q <= .4 ? 'k2' : q <= .6 ? 'k3' : q <= .8 ? 'k4' : 'k5'; };
    const today = hmIso(now);
    const across = rows.slice().reverse();   // oldest on the left, today on the right
    const dayHead = r => '<th class="' + (r.key === today ? 'today' : r.off ? 'off' : '') + '"' + (r.off ? ' title="' + esc(r.off) + '"' : '') + '>' +
      (r.key.slice(8, 10) === '01' ? esc(dm(r.key)) : Number(r.key.slice(8, 10))) + '<small>' + (r.key === today ? 'today' : r.off ? esc(r.off.length > 8 ? 'holiday' : r.off) : WD3[new Date(r.key + 'T12:00:00').getDay()]) + '</small></th>';
    let t = '<div class="hmbar"><div class="segtabs" role="tablist" id="fn-days">' +
      [14, 21, 30].map(n => '<button type="button" role="tab" data-fn="' + n + '" aria-selected="' + (fnDays === n) + '">' + n + ' days</button>').join('') + '</div></div>';
    t += '<div class="tablewrap"><table class="dayhm' + (fnDays >= 30 ? ' n30' : '') + '"><thead><tr><th></th>' + across.map(dayHead).join('') + '</tr></thead><tbody>';
    cols.forEach(([k, label]) => {
      t += '<tr><td class="d">' + label + '</td>' +
        across.map(r => {
          const v = r[k];
          const off = r.off && k === 'absent';
          const txt = off ? '—' : (v == null || v === 0 ? '—' : String(v));
          return '<td class="c ' + (off ? 'off' : bin(v, k)) + '"' + (v > 0 && !off ? ' title="' + esc(dm(r.key) + ': ' + v + ' ' + (k === 'absent' ? 'not marked' : k === 'full' ? 'with both marks' : k)) + '"' : '') + '>' + txt + '</td>';
        }).join('') + '</tr>';
    });
    t += '</tbody></table></div>';
    t += '<div class="hmleg"><span>Darker is more, row by row; each measure is scaled to its own fortnight high:</span>' +
      [1, 2, 3, 4, 5].map(i => '<span><i style="background:var(--hm' + i + ')"></i></span>').join('') +
      '<span><i style="background:var(--well)"></i>Sunday or holiday: nobody is due</span><span>A dash is a nought. More is not better on every row; read the label.</span></div>';
    el.innerHTML = hmPanel('Day by day · the last ' + fnDays + ' days', dm(across[0].key) + ' – ' + dm(today) + ' · ' + staff.n + ' field staff in scope', t);
    el.querySelectorAll('#fn-days button').forEach(b => b.onclick = () => {
      fnDays = Number(b.dataset.fn);
      try { localStorage.setItem('an_fn_days', String(fnDays)); } catch (e) { /* a preference, not a record */ }
      loadFortnight();
    });
  }

  // ATTENDANCE, DAY BY DAY, FOR A YEAR. Weeks across, Monday to Sunday down;
  // a cell is the staff who marked that day, or by the switch those who came
  // late, those on sanctioned leave, or on the working days already past,
  // those who did neither. Due is TODAY'S roll and the screen says so: on a
  // day months ago "not marked" is an upper figure. Sundays and holidays are
  // grey and never counted as unmarked.
  const ATC_MEASURES = { marked: 'Marked', notmarked: 'Not marked', late: 'Marked late', leave: 'On leave' };
  let atcYear = String(new Date().getFullYear()), atcMeasure = 'marked', atcData = null;
  async function loadYearCal(force) {
    const scope = $('an-scope').value;
    if (!scope || !names) return;
    const el = $('an-year');
    const key = scope + '|' + atcYear;
    if (!force && atcData && atcData.key === key) { renderYearCal(); return; }
    el.innerHTML = '<p class="info">Reading the year off the published month files (the first time takes a few seconds)…</p>';
    const now = new Date(), y = Number(atcYear);
    const lastM = y < now.getFullYear() ? 12 : y > now.getFullYear() ? 0 : now.getMonth() + 1;
    const yms = [];
    for (let m = 1; m <= lastM; m++) yms.push(y + '-' + String(m).padStart(2, '0'));
    const { staff, files } = await scopeFiles(scope, yms, null);
    const cal = {}, off = {};
    const today = hmIso(now);
    const T = { workingDays: 0, workingDaysPast: 0, marks: 0, late: 0, leaveDays: 0 };
    for (let t = Date.UTC(y, 0, 1); t <= Date.UTC(y, 11, 31); t += 86400000) {
      const d = new Date(t), k = d.toISOString().slice(0, 10), ym = k.slice(0, 7), dd = k.slice(8, 10);
      const anyF = staff.secList.map(sc => files[ym + '|' + sc]).filter(Boolean)[0];
      const o = d.getUTCDay() === 0 ? 'Sunday' : (anyF && anyF.holidays && anyF.holidays[dd]) || '';
      if (o) { off[k] = o; } else { T.workingDays++; if (k <= today) T.workingDaysPast++; }
      if (!anyF || k > today) continue;
      const f = dayFigures(files, staff, ym, dd);
      cal[k] = { marked: f.present, late: f.late, leave: f.leave };
      T.marks += f.present; T.late += f.late; T.leaveDays += f.leave;
    }
    atcData = { key: key, year: y, due: staff.n, cal: cal, off: off, today: today, totals: T, months: Object.keys(files).length };
    renderYearCal();
  }
  function atcValue(key, c, o) {
    if (atcMeasure === 'marked') return c ? c.marked : 0;
    if (atcMeasure === 'late') return c ? c.late : 0;
    if (atcMeasure === 'leave') return c ? c.leave : 0;
    if (o || key > atcData.today || !c) return 0;
    return Math.max(0, atcData.due - c.marked - c.leave);
  }
  function renderYearCal() {
    const A = atcData, el = $('an-year');
    const y = A.year, today = A.today;
    const jan1 = Date.UTC(y, 0, 1), dec31 = Date.UTC(y, 11, 31), dow0 = (new Date(jan1).getUTCDay() + 6) % 7, start = jan1 - dow0 * 86400000;
    const weeks = [];
    let hi = 0;
    for (let t = start; t <= dec31; t += 7 * 86400000) {
      const w = { from: new Date(t).toISOString().slice(0, 10), days: [], total: 0, wd: 0 };
      for (let d = 0; d < 7; d++) {
        const dt = new Date(t + d * 86400000), key = dt.toISOString().slice(0, 10), inYear = dt.getUTCFullYear() === y;
        const o = inYear ? A.off[key] : '', n = inYear ? atcValue(key, A.cal[key], o) : 0;
        w.days.push({ key: key, n: n, inYear: inYear, off: o, future: key > today }); w.total += n;
        if (inYear && !o && key <= today) w.wd++;
        if (n > hi) hi = n;
      }
      weeks.push(w);
    }
    // marked is a share of those due; the rest are scaled to the year's high
    const bin = v => {
      if (v <= 0) return '';
      if (atcMeasure === 'marked') { const s = A.due ? v / A.due : 0; return s < .5 ? 'k1' : s < .7 ? 'k2' : s < .85 ? 'k3' : s < .95 ? 'k4' : 'k5'; }
      const q = hi ? v / hi : 0; return q <= .2 ? 'k1' : q <= .4 ? 'k2' : q <= .6 ? 'k3' : q <= .8 ? 'k4' : 'k5';
    };
    const total = weeks.reduce((s, w) => s + w.total, 0);
    const monthOf = w => { const d = new Date(w.from + 'T00:00:00Z'); return d.getUTCDate() <= 7 ? MON3[d.getUTCMonth()] : ''; };
    const word = ATC_MEASURES[atcMeasure].toLowerCase();
    const years = [];
    for (let v = new Date().getFullYear(); v >= 2026; v--) years.push(v);
    let h = '<div class="hmbar"><div class="segtabs" role="tablist" id="atc-measure">' +
      Object.keys(ATC_MEASURES).map(k => '<button type="button" role="tab" data-atc="' + k + '" aria-selected="' + (atcMeasure === k) + '">' + ATC_MEASURES[k] + '</button>').join('') + '</div>' +
      '<label>Year<select id="atc-year">' + years.map(v => '<option value="' + v + '"' + (String(v) === atcYear ? ' selected' : '') + '>' + v + '</option>').join('') + '</select></label></div>';
    if (!A.months) {
      h += '<p class="info">No published month file for ' + y + ' in this scope.</p>';
    } else {
      h += '<div class="hmwrap" style="max-height:none;padding:8px 6px"><table class="lvcal"><thead><tr><th class="d"></th>' + weeks.map(w => '<th>' + monthOf(w) + '</th>').join('') + '</tr></thead><tbody>';
      ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].forEach((dn, d) => {
        h += '<tr><th class="d">' + dn + '</th>';
        weeks.forEach(w => {
          const x = w.days[d];
          const cls = 'c ' + (!x.inYear || x.future ? 'off' : x.off ? (x.n ? bin(x.n) : 'off') : bin(x.n)) + (x.key === today ? ' today' : '');
          const tip = !x.inYear ? '' : x.future ? dm(x.key) + ': not yet' :
            dm(x.key) + (x.off ? ', ' + x.off : '') + ': ' + (x.n ? x.n + ' ' + word : (x.off && atcMeasure === 'notmarked' ? 'off day, nobody is due' : 'none ' + word)) +
            (atcMeasure === 'marked' && A.due && !x.off ? ' of ' + A.due + ' due' : '');
          h += '<td class="' + cls + '"' + (tip ? ' title="' + esc(tip) + '"' : '') + '></td>';
        });
        h += '</tr>';
      });
      h += '<tr><td class="wl">Week total</td>' + weeks.map(w => '<td class="w" title="' + esc('week of ' + dm(w.from) + ': ' + w.total + ' ' + word + (w.wd ? ' over ' + w.wd + ' working day' + (w.wd === 1 ? '' : 's') : '')) + '">' + (w.total || '') + '</td>').join('') + '</tr>';
      h += '</tbody></table></div>';
      const leg = atcMeasure === 'marked' ? ['none', 'under 50%', '50–69%', '70–84%', '85–94%', '95% and over'] : ['none', 'lowest fifth', '', 'middle', '', 'the year\'s high'];
      h += '<div class="hmleg"><span>' + (atcMeasure === 'marked' ? 'Marked, as a share of the ' + A.due + ' due:' : 'Staff on the day, scaled to the year\'s high:') + '</span>' +
        leg.map((l, i) => '<span><i style="' + (i ? 'background:var(--hm' + i + ')' : 'background:var(--panel);box-shadow:inset 0 0 0 1px var(--line)') + '"></i>' + l + '</span>').join('') +
        '<span><i style="background:var(--well)"></i>Sunday, holiday or not yet</span><span><i style="box-shadow:inset 0 0 0 2px var(--st-warn);background:var(--panel)"></i>today</span></div>';
      const T = A.totals, avg = T.workingDaysPast ? Math.round(T.marks / T.workingDaysPast) : 0;
      h += '<p class="hmnote"><b>' + T.marks.toLocaleString('en-IN') + ' marks</b> over ' + T.workingDaysPast + ' working day' + (T.workingDaysPast === 1 ? '' : 's') + ' of ' + y + ' so far, about ' + avg + ' a day against ' + A.due + ' due today' +
        (T.late ? '; ' + T.late.toLocaleString('en-IN') + ' of them late' : '') + (T.leaveDays ? '; ' + T.leaveDays.toLocaleString('en-IN') + ' staff-days of sanctioned leave' : '') + '. ' +
        'One person counts once a day. <b>Due is today\'s roll</b>, so on a day months ago "not marked" is an upper figure: someone who joined since was not due then. Sundays and holidays are never counted as unmarked. ' +
        'This is a picture of the year and not a charge.</p>';
    }
    el.innerHTML = hmPanel('Attendance, week by week · ' + y, ATC_MEASURES[atcMeasure] + ' · ' + A.due + ' due · ' + (total ? total.toLocaleString('en-IN') + ' in all' : 'nothing yet'), h);
    el.querySelectorAll('[data-atc]').forEach(b => { b.onclick = () => { atcMeasure = b.dataset.atc; renderYearCal(); }; });
    $('atc-year').onchange = e => { atcYear = e.target.value; loadYearCal(); };
  }

  // THE LEAVE REGISTER'S TWO MAPS. The district week by week: fifty-three
  // columns of weeks, seven rows of days, a cell is the staff on sanctioned
  // leave that day under the filters chosen, and a row of week totals. Then
  // when the leave fell: one row an officer, one column a month, a cell the
  // days taken in that month (a spell split across the months it falls in),
  // an outlined cell an application still awaiting the decision.
  const lvBin = v => v <= 0 ? '' : v < 2 ? 'k1' : v < 4 ? 'k2' : v < 6 ? 'k3' : v < 10 ? 'k4' : 'k5';
  const lvCalBin = v => v <= 0 ? '' : v < 2 ? 'k1' : v < 4 ? 'k2' : v < 7 ? 'k3' : v < 13 ? 'k4' : 'k5';
  function renderRegisterHeat() {
    const el = $('reg-heat');
    if (!regData) { el.innerHTML = ''; return; }
    const y = Number(regData.year), apps = registerApps();
    const today = hmIso(new Date());
    const y0 = Date.UTC(y, 0, 1), y1 = Date.UTC(y, 11, 31);
    // every calendar day of each spell inside the year, by officer and by day
    const perDay = {}, officers = {};
    apps.forEach(a => {
      if (a.status !== 'APPROVED' && a.status !== 'PENDING') return;
      const f = Date.parse(a.from + 'T00:00:00Z'), t = Date.parse((a.to || a.from) + 'T00:00:00Z');
      if (isNaN(f) || isNaN(t)) return;
      const o = officers[a.u] = officers[a.u] || { u: a.u, m: new Array(12).fill(0), am: new Array(12).fill(0), v: 0, a: 0 };
      for (let d = Math.max(f, y0); d <= Math.min(t, y1); d += 86400000) {
        const k = new Date(d).toISOString().slice(0, 10), mi = new Date(d).getUTCMonth();
        if (a.status === 'APPROVED') { perDay[k] = (perDay[k] || 0) + 1; o.m[mi]++; o.v++; }
        else { o.am[mi]++; o.a++; }
      }
    });
    // ---- the district, week by week ----
    const dow0 = (new Date(y0).getUTCDay() + 6) % 7, start = y0 - dow0 * 86400000;
    const weeks = [];
    for (let t = start; t <= y1; t += 7 * 86400000) {
      const w = { from: new Date(t).toISOString().slice(0, 10), days: [], total: 0 };
      for (let d = 0; d < 7; d++) {
        const dt = new Date(t + d * 86400000), key = dt.toISOString().slice(0, 10), inYear = dt.getUTCFullYear() === y;
        const n = inYear ? (perDay[key] || 0) : 0;
        w.days.push({ key: key, n: n, inYear: inYear }); w.total += n;
      }
      weeks.push(w);
    }
    const total = weeks.reduce((s, w) => s + w.total, 0);
    const monthOf = w => { const d = new Date(w.from + 'T00:00:00Z'); return d.getUTCDate() <= 7 ? MON3[d.getUTCMonth()] : ''; };
    let cal;
    if (!total) cal = '<p class="info">Nobody on sanctioned leave in ' + y + ' under these filters.</p>';
    else {
      const peak = weeks.reduce((b, w) => w.total > b.total ? w : b, weeks[0]);
      const peakDay = weeks.flatMap(w => w.days).reduce((b, d) => d.n > b.n ? d : b, { n: 0 });
      cal = '<div class="hmwrap" style="max-height:none;padding:8px 6px"><table class="lvcal"><thead><tr><th class="d"></th>' + weeks.map(w => '<th>' + monthOf(w) + '</th>').join('') + '</tr></thead><tbody>';
      ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].forEach((dn, d) => {
        cal += '<tr><th class="d">' + dn + '</th>';
        weeks.forEach(w => {
          const x = w.days[d];
          const cls = 'c ' + (x.inYear ? lvCalBin(x.n) : 'off') + (x.key === today ? ' today' : '');
          const tip = x.inYear ? dm(x.key) + ': ' + (x.n ? x.n + ' on sanctioned leave' : 'nobody on leave') : '';
          cal += '<td class="' + cls + '"' + (tip ? ' title="' + esc(tip) + '"' : '') + '></td>';
        });
        cal += '</tr>';
      });
      cal += '<tr><td class="wl">Week total</td>' + weeks.map(w => '<td class="w' + (w.total && w === peak ? ' hi' : '') + '" title="' + esc('week of ' + dm(w.from) + ': ' + w.total + ' staff-day' + (w.total === 1 ? '' : 's')) + '">' + (w.total || '') + '</td>').join('') + '</tr>';
      cal += '</tbody></table></div>';
      cal += '<div class="hmleg"><span>Staff away on the day:</span><span><i style="background:var(--panel);box-shadow:inset 0 0 0 1px var(--line)"></i>none</span><span><i style="background:var(--hm1)"></i>1</span><span><i style="background:var(--hm2)"></i>2–3</span><span><i style="background:var(--hm3)"></i>4–6</span><span><i style="background:var(--hm4)"></i>7–12</span><span><i style="background:var(--hm5)"></i>13+</span><span><i style="box-shadow:inset 0 0 0 2px var(--st-warn);background:var(--panel)"></i>today</span></div>';
      cal += '<p class="hmnote"><b>' + total.toLocaleString('en-IN') + ' staff-days</b> of sanctioned leave in ' + y + '. The busiest week began on <b>' + esc(dm(peak.from)) + '</b> with ' + peak.total + ' staff-day' + (peak.total === 1 ? '' : 's') +
        (peakDay.n ? '; the busiest day was <b>' + esc(dm(peakDay.key)) + '</b> with ' + peakDay.n + ' away' : '') + '. A cell counts the staff whose sanctioned leave covers that day; Sundays and holidays inside a spell are counted as the spell covers them. Nothing awaiting a decision is on this map.</p>';
    }
    // ---- when the leave fell ----
    const rows = Object.keys(officers).map(k => officers[k]).filter(o => o.v > 0 || o.a > 0)
      .sort((a, b) => b.v - a.v || b.a - a.a || userName(a.u).localeCompare(userName(b.u)));
    const curM = String(y) === today.slice(0, 4) ? Number(today.slice(5, 7)) - 1 : 12;
    let heat;
    if (!rows.length) heat = '<p class="info">Nothing taken in ' + y + ' under these filters.</p>';
    else {
      heat = '<div class="hmwrap"><table class="hm"><thead><tr><th class="who">Staff</th>' + MON3.map((m, i) => '<th' + (i === curM ? ' style="color:var(--tx)"' : '') + '>' + m + '</th>').join('') + '<th>Year</th></tr></thead><tbody>';
      rows.slice(0, 400).forEach(o => {
        const u = names.users[o.u] || {};
        heat += '<tr><td class="who" title="' + esc(userName(o.u)) + '">' + esc(userName(o.u)) + '<small>' + esc((u.c || '') + ' · ' + sectorName(u.sc || '')) + '</small></td>';
        for (let i = 0; i < 12; i++) {
          const v = o.m[i], a = o.am[i];
          const tip = userName(o.u) + ', ' + MON3[i] + ' ' + y + ': ' + (v > 0 ? v + ' day' + (v === 1 ? '' : 's') + ' taken' : 'nothing taken') + (a > 0 ? '; ' + a + ' awaiting decision' : '');
          heat += '<td class="c ' + lvBin(v) + (a > 0 && v <= 0 ? ' w' : '') + '" title="' + esc(tip) + '">' + (v > 0 ? v : (a > 0 ? '<span style="font-size:10px">' + a + '?</span>' : '')) + '</td>';
        }
        heat += '<td class="t">' + o.v + (o.a > 0 ? ' <small style="color:var(--st-warn)">+' + o.a + '</small>' : '') + '</td></tr>';
      });
      heat += '</tbody></table></div>';
      heat += '<div class="hmleg"><span>Days in the month:</span><span><i style="background:var(--panel);box-shadow:inset 0 0 0 1px var(--line)"></i>none</span><span><i style="background:var(--hm1)"></i>1</span><span><i style="background:var(--hm2)"></i>2–3</span><span><i style="background:var(--hm3)"></i>4–5</span><span><i style="background:var(--hm4)"></i>6–9</span><span><i style="background:var(--hm5)"></i>10+</span><span><i class="w"></i>awaiting decision, not debited</span>' +
        (rows.length > 400 ? '<span class="mut">· the first 400 of ' + rows.length + ' lines; the CSV carries all</span>' : '') + '</div>';
      heat += '<p class="hmnote">A cell is the days taken in that month, a spell split across the months it falls in, so a row adds up to the officer\'s year. An outlined cell is an application awaiting the decision: it is not debited until it is passed.</p>';
    }
    const typeWord = $('reg-type').value ? (LEAVE_LABEL[$('reg-type').value] || '').toLowerCase() : 'every kind of leave';
    const scopeWord = $('reg-sector').value === 'ALL' ? 'whole scope' : sectorName($('reg-sector').value);
    el.innerHTML = hmPanel('The district, week by week · ' + y, scopeWord + ' · ' + typeWord, cal) +
      hmPanel('When the leave fell · ' + y, rows.length + ' staff · ' + typeWord, heat);
  }

  // ---------------- Analytics ----------------
  const anCache = {}; // ym|scope -> sector files

  function fillAnalyticsControls() {
    $('an-ym').value = new Date().toISOString().slice(0, 7);
    const secs = names.sectors || [];
    const all = (me.role === 'ADMIN' || me.role === 'CDPO')
      ? '<option value="ALL">Whole ' + (me.role === 'ADMIN' ? 'district' : 'project') + '</option>' : '';
    $('an-scope').innerHTML = all + secs.map(s =>
      '<option value="' + esc(s.code) + '">' + esc(s.name) + '</option>').join('');
  }

  async function runAnalytics() {
    const ym = $('an-ym').value, scope = $('an-scope').value;
    if (!ym || !scope) return;
    const status = $('an-status');
    const cur = (meta && meta.month) || new Date().toISOString().slice(0, 7);
    const path = sc => ym === cur ? 'summary/month/' + sc + '.json' : 'summary/archive/' + ym + '/' + sc + '.json';
    const secList = scope === 'ALL' ? (names.sectors || []).map(s => s.code) : [scope];
    status.textContent = 'Loading ' + secList.length + ' sector file(s)…';
    const key = ym + '|' + scope;
    if (!anCache[key]) {
      const files = await Promise.all(secList.map(sc => Api.fetchJson(path(sc))));
      anCache[key] = {};
      files.forEach((f, i) => { if (f) anCache[key][secList[i]] = f; });
      setTimeout(() => { delete anCache[key]; }, 120000); // keep it fresh-ish
    }
    status.textContent = '';
    renderAnalytics(ym, scope, secList, anCache[key]);
  }

  /**
   * Attendance % per month over the last 6 months for the chosen scope
   * (like the district's "Attendance Timeline" BI sample). Months with no
   * published data are skipped silently.
   */
  async function loadTimeline() {
    const endYm = $('an-ym').value, scope = $('an-scope').value;
    if (!endYm || !scope) return;
    const status = $('an-status');
    status.textContent = 'Building timeline…';
    const secList = scope === 'ALL' ? (names.sectors || []).map(s => s.code) : [scope];
    const cur = (meta && meta.month) || new Date().toISOString().slice(0, 7);
    const months = [];
    let y = Number(endYm.slice(0, 4)), m = Number(endYm.slice(5, 7));
    for (let i = 0; i < 6; i++) {
      months.unshift(y + '-' + String(m).padStart(2, '0'));
      m--; if (m === 0) { m = 12; y--; }
    }
    const staff = Object.keys(names.users).filter(uid =>
      names.users[uid].r === 'FIELD' && secList.indexOf(names.users[uid].sc) >= 0).length || 1;
    const points = [];
    for (const mm of months) {
      const path = sc => mm === cur ? 'summary/month/' + sc + '.json' : 'summary/archive/' + mm + '/' + sc + '.json';
      const files = await Promise.all(secList.map(sc => Api.fetchJson(path(sc))));
      const got = files.filter(Boolean);
      if (!got.length) { points.push(null); continue; }
      const dim = new Date(Number(mm.slice(0, 4)), Number(mm.slice(5, 7)), 0).getDate();
      const anyF = got[0];
      let work = 0;
      const lastDay = mm === cur ? Math.min(dim, new Date().getDate()) : dim;
      for (let d = 1; d <= lastDay; d++) {
        const dd = String(d).padStart(2, '0');
        const hol = (anyF.holidays && anyF.holidays[dd]) ||
          new Date(mm + '-' + dd + 'T12:00:00').getDay() === 0;
        if (!hol) work++;
      }
      let present = 0;
      got.forEach(f => Object.keys(f.users || {}).forEach(uid => {
        if (!names.users[uid] || names.users[uid].r !== 'FIELD') return;
        Object.keys(f.users[uid]).forEach(dd => {
          const c = f.users[uid][dd];
          if (c.IN && c.IN.x !== 'REJ') present++;
        });
      }));
      points.push(work ? Math.round(100 * present / (staff * work)) : null);
    }
    status.textContent = '';
    $('an-timeline').innerHTML = points.some(p => p != null)
      ? '<div class="chartbox"><h3>Attendance timeline — last 6 months (' +
        esc(scope === 'ALL' ? 'whole scope' : sectorName(scope)) + ')</h3>' +
        Charts.line(months, [{ name: 'Attendance %', color: Charts.PAL[1], area: true,
          values: points }], { pct: true }) + '</div>'
      : '<p class="info">No published months in this range yet — the timeline grows as months accumulate.</p>';
  }

  function renderAnalytics(ym, scope, secList, files) {
    const got = secList.filter(sc => files[sc]);
    if (!got.length) {
      $('an-content').innerHTML = '<p class="info">No published data for ' + esc(ym) +
        ' yet — month files appear after the first nightly run. Today\'s live picture is on the Dashboard tab.</p>';
      return;
    }
    const dim = new Date(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)), 0).getDate();
    const anyF = files[got[0]];
    const hols = {};
    for (let d = 1; d <= dim; d++) {
      const dd = String(d).padStart(2, '0');
      if ((anyF.holidays && anyF.holidays[dd]) ||
        new Date(ym + '-' + dd + 'T12:00:00').getDay() === 0) {
        hols[dd] = (anyF.holidays && anyF.holidays[dd]) || 'Sunday';
      }
    }
    const cur = (meta && meta.month) || new Date().toISOString().slice(0, 7);
    const lastDay = ym === cur ? Math.min(dim, new Date().getDate()) : dim;
    let workDds = [];
    for (let d = 1; d <= lastDay; d++) {
      const dd = String(d).padStart(2, '0');
      if (!hols[dd]) workDds.push(dd);
    }
    const wk = $('an-week').value;
    if (wk) workDds = workDds.filter(dd => Math.ceil(Number(dd) / 7) === Number(wk));
    if (!workDds.length) {
      $('an-content').innerHTML = '<p class="info">No working days in that week of ' + esc(ym) + '.</p>';
      return;
    }

    // ---- assemble ----
    const staffOf = {};   // sc -> uid list (in scope)
    const perDay = {};    // dd -> {present, late, outside}
    const flagCount = {};
    const inBuckets = [0, 0, 0, 0, 0];
    let totOut = 0; // present days that also have a valid OUT mark
    const secStats = {};  // sc -> {staff, presentDays, late, outside, unverified, leave, series}
    const userStats = {}; // uid -> {present, late, absentSet, leave, sc, streak}
    workDds.forEach(dd => { perDay[dd] = { present: 0, late: 0, outside: 0 }; });

    got.forEach(sc => {
      const f = files[sc];
      const uids = Object.keys(names.users).filter(uid =>
        names.users[uid].sc === sc && names.users[uid].r === 'FIELD');
      staffOf[sc] = uids;
      const st = secStats[sc] = { staff: uids.length, presentDays: 0, late: 0, outside: 0,
        unverified: 0, leave: 0, series: workDds.map(() => 0) };
      uids.forEach(uid => {
        const days = (f.users || {})[uid] || {};
        const lvs = (f.leaves || {})[uid] || {};
        const lateAt = lateAfterFor(uid);
        const us = userStats[uid] = { present: 0, late: 0, leave: Object.keys(lvs).length,
          absent: 0, sc: sc, maxStreak: 0 };
        let streak = 0;
        workDds.forEach((dd, di) => {
          const c = days[dd];
          const inOk = c && c.IN && c.IN.x !== 'REJ';
          if (inOk) {
            us.present++; st.presentDays++; perDay[dd].present++; st.series[di]++;
            streak = 0;
            const t = c.IN.t || '';
            if (t && t > lateAt) { us.late++; st.late++; perDay[dd].late++; }
            if (c.IN.gf === 'OUTSIDE') { st.outside++; perDay[dd].outside++; }
            if (c.IN.gf === 'UNVERIFIED') st.unverified++;
            if (c.OUT && c.OUT.x !== 'REJ') totOut++;
            if (t) {
              const m = Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
              inBuckets[m < 540 ? 0 : m < 570 ? 1 : m < 600 ? 2 : m < 660 ? 3 : 4]++;
            }
            ['IN', 'OUT'].forEach(ty => {
              if (c[ty] && c[ty].fl) c[ty].fl.split(',').forEach(fl => {
                if (fl) flagCount[fl] = (flagCount[fl] || 0) + 1;
              });
            });
          } else if (lvs[dd]) {
            st.leave++; streak = 0;
          } else {
            us.absent++; streak++;
            if (streak > us.maxStreak) us.maxStreak = streak;
          }
        });
      });
    });

    const totStaff = got.reduce((s, sc) => s + secStats[sc].staff, 0);
    const totPresent = got.reduce((s, sc) => s + secStats[sc].presentDays, 0);
    const totLate = got.reduce((s, sc) => s + secStats[sc].late, 0);
    const totOutside = got.reduce((s, sc) => s + secStats[sc].outside, 0);
    const totUnv = got.reduce((s, sc) => s + secStats[sc].unverified, 0);
    const totLeave = got.reduce((s, sc) => s + secStats[sc].leave, 0);
    const possible = totStaff * workDds.length || 1;
    const attPct = Math.round(100 * totPresent / possible);
    const onTimePct = totPresent ? Math.round(100 * (totPresent - totLate) / totPresent) : 0;
    const verifPct = totPresent ? Math.round(100 * (totPresent - totOutside - totUnv) / totPresent) : 0;

    // ---- KPI strip ----
    let html = '<div class="bigcards">' +
      bigcard('bc-teal', 'Attendance', attPct + '%', totPresent + ' present-days of ' + possible) +
      bigcard('bc-blue', 'On time', onTimePct + '%', totLate + ' late marks') +
      bigcard('bc-olive', 'GPS verified', verifPct + '%', totOutside + ' outside · ' + totUnv + ' unverified') +
      bigcard('bc-maroon', 'Leave days', totLeave, 'approved this month') +
      bigcard('bc-grey', 'Working days', workDds.length, (ym === cur ? 'so far · ' : '') +
        Object.keys(hols).length + ' holidays/Sundays') +
      '</div>';

    // ---- chart grid: daily trend + composition + quality + patterns ----
    const labels = workDds.map(dd => Number(dd) + '');
    const wd = [[], [], [], [], [], []]; // Mon..Sat
    workDds.forEach(dd => {
      const day = new Date(ym + '-' + dd + 'T12:00:00').getDay();
      if (day >= 1 && day <= 6) wd[day - 1].push(100 * perDay[dd].present / (totStaff || 1));
    });
    const wdNames = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const totAbsent = Math.max(0, possible - totPresent - totLeave);
    html += '<div class="charts">' +
      '<div class="chartbox span2"><h3>Daily attendance — ' + esc(ym) + '</h3>' +
      Charts.line(labels, [
        { name: 'Present', color: Charts.PAL[0], area: true, values: workDds.map(dd => perDay[dd].present) },
        { name: 'Late (of present)', color: Charts.PAL[3], values: workDds.map(dd => perDay[dd].late) },
        { name: 'Outside fence', color: Charts.PAL[4], values: workDds.map(dd => perDay[dd].outside) }
      ]) + '</div>' +
      '<div class="chartbox"><h3>Month composition (person-days)</h3>' +
      Charts.stack([
        { label: 'Present', value: totPresent, color: Charts.STATUS.ok },
        { label: 'On leave', value: totLeave, color: Charts.STATUS.idle },
        { label: 'Absent', value: totAbsent, color: Charts.STATUS.bad }
      ], { center: attPct + '%', centerLabel: 'attendance' }) + '</div>' +
      '<div class="chartbox"><h3>GPS verification (IN marks)</h3>' +
      Charts.stack([
        { label: 'Inside fence', value: Math.max(0, totPresent - totOutside - totUnv), color: Charts.STATUS.ok },
        { label: 'Outside fence', value: totOutside, color: Charts.STATUS.warn },
        { label: 'Unverified', value: totUnv, color: Charts.STATUS.idle }
      ], { center: verifPct + '%', centerLabel: 'verified' }) + '</div>' +
      '<div class="chartbox"><h3>Day closure (OUT marked)</h3>' +
      Charts.meter(totOut, totPresent, { color: Charts.PAL[0], unit: 'person-days',
        foot: Math.max(0, totPresent - totOut) + ' person-days closed without an OUT mark' }) + '</div>' +
      '<div class="chartbox"><h3>Attendance rate by day (%)</h3>' +
      Charts.line(labels, [
        { name: '% of staff present', color: Charts.PAL[1], area: true,
          values: workDds.map(dd => Math.round(100 * perDay[dd].present / (totStaff || 1))) }
      ], { pct: true }) + '</div>' +
      '<div class="chartbox"><h3>Attendance by weekday</h3>' +
      Charts.bar(wdNames.map((n, i) => ({
        label: n, color: Charts.PAL[1],
        value: wd[i].length ? Math.round(wd[i].reduce((a, b) => a + b, 0) / wd[i].length) : 0
      })), { pct: true }) + '</div>' +
      '<div class="chartbox"><h3>Punctuality (all IN marks)</h3>' +
      bandsChart([
        { label: 'Before 9:00', value: inBuckets[0] }, { label: '9:00–9:30', value: inBuckets[1] },
        { label: '9:30–10:00', value: inBuckets[2] }, { label: '10:00–11:00', value: inBuckets[3] },
        { label: 'After 11:00', value: inBuckets[4] }
      ], 'No IN marks this month.') + '</div>' +
      '<div class="chartbox"><h3>Data-quality flags</h3>' +
      (Object.keys(flagCount).length
        ? Charts.bar(Object.keys(flagCount).sort((a, b) => flagCount[b] - flagCount[a]).slice(0, 6)
            .map(fl => ({ label: fl.slice(0, 12), title: fl + ': ' + flagCount[fl],
              value: flagCount[fl] })), { color: Charts.STATUS.warn })
        : '<p class="info">No flags this month — clean data.</p>') + '</div></div>';

    // ---- sector league (ALL) or coverage heatmap rows ----
    if (scope === 'ALL') {
      const rows = got.map(sc => {
        const s = secStats[sc];
        const poss = s.staff * workDds.length || 1;
        return { sc: sc, name: sectorName(sc), staff: s.staff,
          pct: Math.round(100 * s.presentDays / poss),
          late: s.late, outside: s.outside, leave: s.leave, series: s.series };
      }).sort((a, b) => b.pct - a.pct);
      // Rate pill + trend arrow: second half of the period vs the first.
      const trendArrow = series => {
        const half = Math.floor(series.length / 2);
        if (half < 1) return '<span class="trend-flat">=</span>';
        const a = series.slice(0, half).reduce((x, y) => x + y, 0) / half;
        const rest = series.slice(half);
        const b = rest.reduce((x, y) => x + y, 0) / rest.length;
        return b > a * 1.05 ? '<span class="trend-up">▲</span>'
          : b < a * 0.95 ? '<span class="trend-down">▼</span>'
          : '<span class="trend-flat">=</span>';
      };
      const pill = ratePill;
      html += '<div class="chartbox"><h3>Sector league table</h3><div class="tablewrap"><table>' +
        '<tr><th>#</th><th>Sector</th><th>Staff</th><th>Attendance</th><th>Trend</th><th>Late</th>' +
        '<th>Outside</th><th>Leave</th><th>Daily</th></tr>' +
        rows.map((r, i) =>
          '<tr><td>' + (i + 1) + '</td><td>' + esc(r.name) + '</td><td>' + r.staff + '</td>' +
          '<td>' + pill(r.pct) + '</td><td>' + trendArrow(r.series) + '</td>' +
          '<td>' + r.late + '</td><td>' + r.outside + '</td><td>' + r.leave +
          '</td><td>' + Charts.spark(r.series) + '</td></tr>').join('') + '</table></div></div>';

      html += '<div class="chartbox"><h3>Coverage heatmap — sector × day (darker = fuller attendance)</h3>' +
        Charts.heatmap(rows.map(r => ({
          label: r.name,
          cells: workDds.map((dd, di) => ({
            v: r.staff ? secStats[r.sc].series[di] / r.staff : null,
            title: r.name + ' ' + ym + '-' + dd + ': ' + secStats[r.sc].series[di] + '/' + r.staff
          }))
        })), workDds.map(dd => Number(dd) + '')) + '</div>';
    } else {
      const sc = scope;
      html += '<div class="chartbox"><h3>Worker × day heatmap — ' + esc(sectorName(sc)) + '</h3>' +
        Charts.heatmap((staffOf[sc] || []).slice(0, 60).map(uid => {
          const f = files[sc];
          const days = (f.users || {})[uid] || {};
          const lvs = (f.leaves || {})[uid] || {};
          return { label: userName(uid),
            cells: workDds.map(dd => {
              const c = days[dd];
              const inOk = c && c.IN && c.IN.x !== 'REJ';
              return { v: inOk ? 1 : lvs[dd] ? -1 : 0,
                title: userName(uid) + ' ' + ym + '-' + dd + ': ' +
                  (inOk ? 'present ' + (c.IN.t || '') : lvs[dd] ? lvs[dd] + ' leave' : 'absent') };
            }) };
        }), workDds.map(dd => Number(dd) + '')) + '</div>';
    }

    // ---- attention list (decision-making) ----
    const worst = Object.keys(userStats)
      .map(uid => Object.assign({ uid: uid }, userStats[uid]))
      .filter(u => u.absent > 0)
      .sort((a, b) => b.absent - a.absent || b.maxStreak - a.maxStreak).slice(0, 15);
    html += '<div class="chartbox"><h3>Needs attention — most absences</h3>' +
      (worst.length ? '<div class="tablewrap"><table><tr><th>Name</th><th>Sector</th><th>Absent days</th>' +
        '<th>Longest streak</th><th>Present</th><th>Late</th><th>Leave</th></tr>' +
        worst.map(u =>
          '<tr><td>' + esc(userName(u.uid)) + '</td><td>' + esc(sectorName(u.sc)) + '</td>' +
          '<td><b style="color:#d13438">' + u.absent + '</b></td><td>' + u.maxStreak +
          '</td><td>' + u.present + '</td><td>' + u.late + '</td><td>' + u.leave + '</td></tr>').join('') +
        '</table></div>' : '<p class="info">Nobody with unexplained absences. Excellent.</p>') + '</div>';

    // ---- auto insights ----
    const insights = [];
    if (scope === 'ALL' && got.length > 1) {
      const league = got.map(sc => ({ sc: sc,
        pct: Math.round(100 * secStats[sc].presentDays / (secStats[sc].staff * workDds.length || 1)) }))
        .sort((a, b) => b.pct - a.pct);
      insights.push('Best sector: <b>' + esc(sectorName(league[0].sc)) + '</b> (' + league[0].pct +
        '%); weakest: <b>' + esc(sectorName(league[league.length - 1].sc)) + '</b> (' +
        league[league.length - 1].pct + '%).');
    }
    let worstDay = null;
    workDds.forEach(dd => {
      const pct = 100 * perDay[dd].present / (totStaff || 1);
      if (!worstDay || pct < worstDay.pct) worstDay = { dd: dd, pct: Math.round(pct) };
    });
    if (worstDay) insights.push('Lowest-attendance day: <b>' + esc(ym + '-' + worstDay.dd) +
      '</b> (' + worstDay.pct + '%).');
    if (totLate) insights.push('<b>' + totLate + '</b> late marks; ' + (inBuckets[4] || 0) +
      ' IN marks after 11:00.');
    if (flagCount.FAKE_GPS_SUSPECT) insights.push('<b style="color:#d13438">' +
      flagCount.FAKE_GPS_SUSPECT + ' fake-GPS-suspect marks</b> — check the Flagged tab.');
    const streaky = worst.filter(u => u.maxStreak >= 3).length;
    if (streaky) insights.push('<b>' + streaky + '</b> worker(s) with 3+ consecutive unexplained absences.');
    html = '<div class="chartbox insights"><h3>Key insights — ' + esc(ym) + '</h3><ul>' +
      insights.map(i => '<li>' + i + '</li>').join('') + '</ul></div>' + html;

    $('an-content').innerHTML = html;
  }

  // ---------------- Admin ----------------
  /**
   * The approval queue. Loaded whenever the tab is drawn rather than cached:
   * it is short, someone is blocked behind every line of it, and a stale
   * queue would have an officer approving requests already dealt with.
   */
  async function loadDeviceRequests() {
    const block = $('devreq-block');
    if (!block) return;
    let list = [];
    try {
      const res = await Api.post({ action: 'deviceRequests', token: token });
      if (!res || !res.ok) { block.hidden = true; return; }
      list = res.requests || [];
    } catch (e) { block.hidden = true; return; }

    drRows = list;
    block.hidden = !list.length;
    $('devreq-count').textContent = list.length;
    const why = {
      DEVICE_MISMATCH: 'Bound to a different phone',
      DEVICE_FULL: 'This phone already has two workers',
      DEVICE_CADRE: 'Another worker of the same cadre holds this phone'
    };
    $('devreq-table').innerHTML = '<table><tr><th class="dr-pick"></th>' +
      '<th>Worker</th><th>Cadre</th><th>Centre</th>' +
      '<th>Why she is blocked</th><th>Who holds the phone now</th><th>Asked</th>' +
      '<th>Decision</th></tr>' +
      list.map((r, i) => '<tr><td class="dr-pick">' +
        '<input type="checkbox" class="dr-pick-box" data-i="' + i + '"></td><td>' +
        esc(r.name) + '</td><td>' + esc(r.cadre) + '</td><td>' +
        esc(r.awcId ? awcName(r.awcId) : sectorDisplay(r.sector)) + '</td><td>' +
        esc(why[r.reason] || r.reason) + '</td><td>' +
        (r.holders.length
          ? r.holders.map(h => esc(h.name) + ' (' + esc(h.cadre) + ')').join('<br>')
          : '<span class="muted">nobody</span>') + '</td><td>' +
        esc(String(r.at).slice(0, 16).replace('T', ' ')) + '</td><td>' +
        '<button class="btn btn-plain btn-inline" data-req="' + esc(r.id) +
          '" data-dec="APPROVED">Approve</button> ' +
        '<button class="btn btn-plain btn-inline" data-req="' + esc(r.id) +
          '" data-dec="REJECTED">Reject</button>' +
        '</td></tr>').join('') + '</table>';

    $('devreq-table').querySelectorAll('.dr-pick-box').forEach(c => { c.onchange = drSyncBar; });
    $('dr-chk-all').checked = false;
    $('dr-chk-all').onchange = drToggleAll;
    $('btn-dr-bulk-ok').onclick = () => drBulk('APPROVED');
    $('btn-dr-bulk-no').onclick = () => drBulk('REJECTED');
    drSyncBar();

    $('devreq-table').querySelectorAll('button[data-req]').forEach(b => {
      b.onclick = async () => {
        const who = list.find(r => r.id === b.dataset.req);
        if (!who) { loadDeviceRequests(); return; }   // queue moved under us
        const ok = b.dataset.dec === 'APPROVED'
          ? confirm('Approve ' + who.name + '?\n\nHer current phone binding is cleared. ' +
              'The next phone she signs in from becomes her phone.')
          : confirm('Reject the request from ' + who.name +
              '?\n\nNothing changes and she stays blocked.');
        if (!ok) return;
        b.disabled = true;
        // Api.post THROWS once its five attempts are spent. Without this catch
        // the rejection was unhandled, the button stayed disabled for good and
        // the officer was told nothing at all — a click that did nothing.
        try {
          const res = await Api.post({ action: 'deviceRequestDecide', token: token,
            id: b.dataset.req, decision: b.dataset.dec });
          if (res && res.ok) { loadDeviceRequests(); return; }
          alert('Failed: ' + ((res && res.code) || 'ERR'));
        } catch (e) {
          alert('Could not reach the server — nothing was changed. Try again.');
        }
        b.disabled = false;
      };
    });
  }

  /** The requests ticked right now, in the order the table drew them. */
  function drPicked() {
    return Array.from($('devreq-table').querySelectorAll('.dr-pick-box'))
      .filter(c => c.checked)
      .map(c => drRows[Number(c.dataset.i)])
      .filter(Boolean);
  }

  /** Keep the count and the buttons honest about what is actually ticked. */
  function drSyncBar() {
    const boxes = $('devreq-table').querySelectorAll('.dr-pick-box');
    const n = drPicked().length;
    $('dr-sel-count').textContent = n
      ? n + ' of ' + boxes.length + ' selected'
      : 'Nothing selected';
    $('btn-dr-bulk-ok').disabled = !n;
    $('btn-dr-bulk-no').disabled = !n;
    $('dr-chk-all').checked = !!boxes.length && n === boxes.length;
  }

  function drToggleAll() {
    const on = $('dr-chk-all').checked;
    $('devreq-table').querySelectorAll('.dr-pick-box').forEach(c => { c.checked = on; });
    drSyncBar();
  }

  /**
   * Decide the whole selection in one call — select all, approve, done.
   *
   * The server re-checks the role, the sector scope and the PENDING state of
   * every request in the list, so this is a convenience for the officer, not
   * a shortcut around authorisation. It reports what it SKIPPED as well as
   * what it changed: a request another officer decided a minute ago is left
   * alone, and whoever pressed the button has to be told that.
   */
  async function drBulk(decision) {
    const picked = drPicked();
    if (!picked.length) return;
    const who = picked.slice(0, 8).map(r => r.name).join(', ') +
      (picked.length > 8 ? ', and ' + (picked.length - 8) + ' more' : '');
    const n = picked.length + ' request' + (picked.length === 1 ? '' : 's');
    const ok = decision === 'APPROVED'
      ? confirm('Approve ' + n + '?\n\n' + who +
          '\n\nEach binding is cleared. The next phone each of them signs in from becomes hers.')
      : confirm('Reject ' + n + '?\n\n' + who + '\n\nNothing changes and they stay blocked.');
    if (!ok) return;
    const btns = [$('btn-dr-bulk-ok'), $('btn-dr-bulk-no')];
    btns.forEach(b => { b.disabled = true; });
    try {
      const res = await Api.post({ action: 'deviceRequestDecideBulk', token: token,
        ids: picked.map(r => r.id), decision: decision });
      if (!res || !res.ok) alert('Failed: ' + ((res && res.code) || 'ERR'));
      else {
        const skipped = (res.skipped || []).length;
        alert(res.changed + ' request' + (res.changed === 1 ? '' : 's') +
          (decision === 'APPROVED' ? ' approved.' : ' rejected.') +
          (skipped ? '\n\n' + skipped + ' skipped — already decided by someone else, ' +
            'or outside your sector.' : ''));
      }
    } catch (e) {
      alert('Could not reach the server — nothing was changed. Try again.');
    } finally {
      btns.forEach(b => { b.disabled = false; });
      loadDeviceRequests();
    }
  }

  function renderAdmin() {
    // The approval queue is NOT reloaded here. renderAdmin runs on every
    // keystroke in the search box, and reloading the queue from there posted
    // a request per keystroke and rebuilt the table under the officer's
    // pointer — a click landing in that window hit a button that no longer
    // existed and did nothing at all. The queue is loaded when the tab opens
    // and after every decision, which is when it actually changes.
    if (!names) return;
    const q = $('admin-search').value.trim().toLowerCase();
    const lf = $('admin-filter').value; // '' | 'REG' | 'NOT'
    const matches = Object.keys(names.users).filter(uid => {
      const u = names.users[uid];
      if (lf === 'REG' && !u.pn) return false;
      if (lf === 'NOT' && u.pn) return false;
      if (!q) return true;
      return u.n.toLowerCase().includes(q) || String(u.p).includes(q) ||
        awcName(u.a).toLowerCase().includes(q) || uid.toLowerCase() === q;
    }).sort((a, b) => names.users[a].n < names.users[b].n ? -1 : 1);
    const uids = matches.slice(0, 200);

    // Accurate totals over the FULL user list — the table itself renders at
    // most 200 rows, so counting tags in it under-reports.
    const all = Object.keys(names.users);
    const reg = all.filter(uid => names.users[uid].pn).length;
    $('admin-stats').textContent = all.length + ' users total · ' + reg +
      ' registered & logged · ' + (all.length - reg) + ' not registered' +
      (matches.length > uids.length
        ? ' — showing first ' + uids.length + ' of ' + matches.length + ' matches (search to narrow)'
        : ' — ' + matches.length + ' match' + (matches.length === 1 ? '' : 'es') + ' shown');

    const isAdmin = me.role === 'ADMIN';
    $('admin-table').innerHTML = '<table><tr><th>ID</th><th>Name</th><th>Cadre</th><th>Phone</th>' +
      '<th>AWC / Sector</th><th>Role</th><th>Status</th><th>Leave approval</th>' +
      '<th>Login Status</th><th>Actions</th></tr>' +
      uids.map(uid => {
        const u = names.users[uid];
        return '<tr><td>' + esc(uid) + '</td><td>' + esc(u.n) + '</td><td>' + esc(u.c) + '</td><td>' +
          esc(u.p || 'NO PHONE') + '</td><td>' + esc(u.a ? awcName(u.a) : sectorDisplay(u.sc)) + '</td><td>' +
          esc(u.r) + '</td><td>' + esc(u.s) + '</td><td>' + leaveApprovalCell(uid, u, isAdmin) + '</td><td>' +
          (u.pn ? '<span class="tag OK">REGISTERED &amp; LOGGED</span>'
                : '<span class="tag ERR">NOT REGISTERED</span>') + '</td><td>' +
          '<button class="btn btn-plain btn-inline" data-do="pinReset" data-uid="' + esc(uid) + '">Reset PIN</button> ' +
          '<button class="btn btn-plain btn-inline" data-do="deviceUnbind" data-uid="' + esc(uid) + '">Unbind phone</button>' +
          (isAdmin ? ' <button class="btn btn-plain btn-inline" data-do="toggle" data-uid="' + esc(uid) + '">' +
            (u.s === 'ACTIVE' ? 'Deactivate' : 'Activate') + '</button>' : '') +
          '</td></tr>';
      }).join('') + '</table>';

    $('admin-table').querySelectorAll('button[data-do]').forEach(b => {
      // adminAction awaits Api.post, which throws when the server cannot be
      // reached. Unhandled, that rejection made Reset PIN / Unbind / Activate
      // silently do nothing at all.
      b.onclick = () => adminAction(b.dataset.do, b.dataset.uid)
        .catch(() => alert('Could not reach the server — nothing was changed. Try again.'));
    });
  }

  /**
   * Leave sanction is separable from the ADMIN role: an officer can keep full
   * console access with this right withdrawn. Only ADMINs can hold it at all,
   * so everyone else reads '—' rather than an off switch that means nothing.
   */
  function leaveApprovalCell(uid, u, isAdmin) {
    if (u.r !== 'ADMIN') return '—';
    const on = u.la !== 0;
    const tag = on ? '<span class="tag OK">CAN APPROVE</span>'
                   : '<span class="tag ERR">WITHDRAWN</span>';
    if (!isAdmin || uid === me.id) return tag;   // nobody withdraws their own
    return tag + ' <button class="btn btn-plain btn-inline" data-do="leaveApprover" data-uid="' +
      esc(uid) + '">' + (on ? 'Withdraw' : 'Grant') + '</button>';
  }

  async function adminAction(what, uid) {
    const u = names.users[uid];
    if (what === 'pinReset') {
      if (!confirm('Reset PIN for ' + u.n + '? They set a new PIN at next login.')) return;
      const res = await Api.post({ action: 'pinReset', token: token, userId: uid });
      alert(res.ok ? 'PIN cleared. ' + u.n + ' sets a new one at next login.' : 'Failed: ' + res.code);
    } else if (what === 'deviceUnbind') {
      if (!confirm('Unbind ' + u.n + '\'s phone? Their next login binds the new phone.')) return;
      const res = await Api.post({ action: 'deviceUnbind', token: token, userId: uid });
      alert(res.ok ? 'Device unbound.' : 'Failed: ' + res.code);
    } else if (what === 'leaveApprover') {
      const on = u.la !== 0;
      if (!confirm((on ? 'Withdraw leave-sanction power from ' : 'Grant leave-sanction power to ') +
        u.n + '?\n\nTheir other console access is unchanged.')) return;
      const res = await Api.post({ action: 'setLeaveApprover', token: token,
        userId: uid, canApprove: !on });
      if (res.ok) { u.la = on ? 0 : 1; renderAdmin(); } else alert('Failed: ' + res.code);
    } else if (what === 'toggle') {
      const to = u.s === 'ACTIVE' ? 'INACTIVE' : 'ACTIVE';
      if (!confirm((to === 'INACTIVE' ? 'Deactivate ' : 'Activate ') + u.n + '?')) return;
      const res = await Api.post({
        action: 'userUpsert', token: token,
        user: { user_id: uid, phone: u.p, name: u.n, cadre: u.c, role: u.r,
          project_code: u.pj, sector_code: u.sc, awc_id: u.a, status: to }
      });
      if (res.ok) { u.s = to; renderAdmin(); } else alert('Failed: ' + res.code);
    }
  }

  /** Create a console account. ADMIN only; the server checks that again. */
  function initNewUserForm() {
    const isAdmin = me.role === 'ADMIN';
    $('admin-newuser').hidden = !isAdmin;
    if (!isAdmin) return;
    $('nu-project').innerHTML = (names.projects || []).map(pr =>
      '<option value="' + esc(pr.code) + '">' + esc(pr.name) + ' (' + esc(pr.code) + ')</option>').join('');
    $('nu-sector').innerHTML = (names.sectors || []).map(sc =>
      '<option value="' + esc(sc.code) + '">' + esc(sc.name) + ' (' + esc(sc.code) + ')</option>').join('');
    const sync = () => {
      const r = $('nu-role').value;
      $('nu-project').hidden = r !== 'CDPO';
      $('nu-sector').hidden = r !== 'SUPERVISOR';
    };
    $('nu-role').onchange = sync;
    sync();
    $('btn-nu-add').onclick = createConsoleUser;
  }

  async function createConsoleUser() {
    const msg = $('nu-msg');
    msg.textContent = '';
    const name = $('nu-name').value.trim();
    const phone = $('nu-phone').value.replace(/\D/g, '');
    const role = $('nu-role').value;
    if (!name) { msg.textContent = 'Enter the officer\'s name or designation.'; return; }
    if (!/^\d{10}$/.test(phone)) { msg.textContent = 'Enter a 10-digit mobile number.'; return; }

    // A shared phone is normal for AWT+AWH pairs but never for a console
    // officer — say so before creating a second account on the same number.
    const clash = Object.keys(names.users).filter(id => names.users[id].p === phone);
    if (clash.length && !confirm('This number already belongs to ' +
      clash.map(id => names.users[id].n).join(', ') +
      '.\n\nCreate a SEPARATE account on the same number?')) return;

    const user = { name: name, phone: phone, role: role,
      cadre: role === 'ADMIN' ? 'OTHER' : role,
      project_code: role === 'CDPO' ? $('nu-project').value : '',
      sector_code: role === 'SUPERVISOR' ? $('nu-sector').value : '', awc_id: '' };
    $('btn-nu-add').disabled = true;
    try {
      const res = await Api.post({ action: 'userUpsert', token: token, user: user });
      if (!res.ok) { msg.textContent = 'Failed: ' + res.code; return; }
      msg.textContent = 'Created ' + name + ' as ' + role + ' (' + res.userId +
        '). They log in with ' + phone + ' and set their own PIN.';
      $('nu-name').value = '';
      $('nu-phone').value = '';
      await refreshNames();
      renderAdmin();
    } catch (e) {
      msg.textContent = 'Could not reach the server — try again.';
    } finally {
      $('btn-nu-add').disabled = false;
    }
  }

  /** Re-pull the name map so a new account appears without a full reload. */
  async function refreshNames() {
    const res = await Api.post({ action: 'nameMap', token: token });
    if (res.ok) names = res;
  }

  function fillAwcPicker() {
    const ids = Object.keys(names.awcs || {});
    // AWCs with no coordinates first — those are the ones to fix.
    ids.sort((a, b) => {
      const am = names.awcs[a].lat == null ? 0 : 1, bm = names.awcs[b].lat == null ? 0 : 1;
      return am !== bm ? am - bm : (names.awcs[a].n < names.awcs[b].n ? -1 : 1);
    });
    $('awc-pick').innerHTML = ids.map(id =>
      '<option value="' + esc(id) + '">' + esc(names.awcs[id].n) + ' (' + esc(id) + ')' +
      (names.awcs[id].lat == null ? ' — NO GPS SET' : '') + '</option>').join('');
  }

  function captureAwc() {
    const awcId = $('awc-pick').value;
    const msg = $('awc-msg');
    if (!awcId) return;
    if (!('geolocation' in navigator)) { msg.textContent = 'No GPS in this browser.'; return; }
    msg.textContent = 'Getting GPS fix…';
    navigator.geolocation.getCurrentPosition(async pos => {
      if (pos.coords.accuracy > 100) {
        msg.textContent = 'GPS accuracy ±' + Math.round(pos.coords.accuracy) +
          ' m is too poor (need ≤100 m). Move to open sky and retry.';
        return;
      }
      const res = await Api.post({
        action: 'setAwcCoords', token: token, awcId: awcId,
        lat: pos.coords.latitude, lng: pos.coords.longitude
      });
      if (res.ok) {
        msg.textContent = 'Saved: ' + pos.coords.latitude.toFixed(6) + ', ' + pos.coords.longitude.toFixed(6) +
          ' (±' + Math.round(pos.coords.accuracy) + ' m) for ' + awcName(awcId) + '.';
        if (names.awcs[awcId]) { names.awcs[awcId].lat = pos.coords.latitude; names.awcs[awcId].lng = pos.coords.longitude; }
        fillAwcPicker();
      } else msg.textContent = 'Failed: ' + res.code;
    }, () => { msg.textContent = 'Could not get GPS. Allow location access and retry.'; },
    { enableHighAccuracy: true, timeout: 20000, maximumAge: 0 });
  }

  // ---------------- Postings (ADMIN; ported from the SJGP register) ----------------
  /**
   * The queue is the officer's; the plan is the server's answer to exactly
   * that queue. Any edit to the queue drops the plan, and Apply is offered
   * only once a dry run of the current queue has at least one row that will
   * change. The server runs the same checks again on apply.
   */
  let poQueue = [];      // [{uid, act, dest}]
  let poPlan = null;     // dry-run plan for poQueue as it stands, else null
  let poPlanKey = '';

  function poKey() { return JSON.stringify(poQueue); }
  function poDestLabel(role, dest) {
    if (role === 'FIELD') return awcName(dest) + ' (' + dest + ')';
    if (role === 'SUPERVISOR') return sectorDisplay(dest);
    if (role === 'CDPO') {
      const p = (names.projects || []).find(x => x.code === dest);
      return p ? p.name + ' (' + p.code + ')' : dest;
    }
    return dest;
  }
  function poNowLabel(u) {
    if (u.r === 'FIELD') return (u.a ? awcName(u.a) + ' (' + u.a + ')' : 'no centre') + (u.sc ? ' · ' + u.sc : '');
    if (u.r === 'SUPERVISOR') return u.sc ? 'sector ' + u.sc.split(',').map(s => s.trim()).join(' + ') : 'no sector';
    if (u.r === 'CDPO') return u.pj ? 'project ' + u.pj : 'no project';
    return '—';
  }

  function initPostings() {
    const block = $('admin-postings');
    if (!block) return;
    const isAdmin = me.role === 'ADMIN';
    block.hidden = !isAdmin;
    if (!isAdmin) return;
    $('po-search').oninput = poFillUsers;
    $('po-user').onchange = poSyncDest;
    $('po-act').onchange = poSyncDest;
    $('btn-po-add').onclick = poQueueAdd;
    $('btn-po-dry').onclick = () => poRun(true);
    $('btn-po-apply').onclick = () => poRun(false);
    $('btn-po-clear').onclick = () => { poQueue = []; poPlan = null; renderPoQueue(); $('po-msg').textContent = ''; };
    poSyncDest();
    renderPoQueue();
    loadPostingHistory();
  }

  /** The people matching the search box: never the district accounts, at most 40. */
  function poFillUsers() {
    const q = $('po-search').value.trim().toLowerCase();
    const sel = $('po-user');
    if (!q) { sel.innerHTML = '<option value="">Type to search</option>'; poSyncDest(); return; }
    const hits = Object.keys(names.users).filter(uid => {
      const u = names.users[uid];
      if (u.r === 'ADMIN') return false;
      return u.n.toLowerCase().includes(q) || String(u.p).includes(q) || uid.toLowerCase() === q;
    }).sort((a, b) => names.users[a].n < names.users[b].n ? -1 : 1).slice(0, 40);
    sel.innerHTML = hits.length
      ? hits.map(uid => { const u = names.users[uid]; return '<option value="' + esc(uid) + '">' + esc(u.n) + ' · ' + esc(u.r === 'FIELD' ? u.c : u.r) + ' · ' + esc(poNowLabel(u)) + '</option>'; }).join('')
      : '<option value="">No one matches</option>';
    poSyncDest();
  }

  /** The act and the destination list follow the chosen person's role. */
  function poSyncDest() {
    const uid = $('po-user').value;
    const u = uid ? names.users[uid] : null;
    const act = $('po-act');
    const dest = $('po-dest');
    const addDrop = !!u && u.r === 'SUPERVISOR';
    Array.from(act.options).forEach(o => { if (o.value !== 'MOVE') o.disabled = !addDrop; });
    if (!addDrop) act.value = 'MOVE';
    if (!u) { dest.innerHTML = '<option value="">Pick a person first</option>'; return; }
    if (u.r === 'FIELD') {
      const bySector = {};
      Object.keys(names.awcs || {}).forEach(id => { (bySector[names.awcs[id].sc] = bySector[names.awcs[id].sc] || []).push(id); });
      dest.innerHTML = Object.keys(bySector).sort().map(sc =>
        '<optgroup label="' + esc(sectorDisplay(sc)) + '">' +
        bySector[sc].sort((a, b) => names.awcs[a].n < names.awcs[b].n ? -1 : 1).map(id =>
          '<option value="' + esc(id) + '"' + (id === u.a ? ' disabled' : '') + '>' + esc(names.awcs[id].n) + ' (' + esc(id) + ')' + (id === u.a ? ' — now' : '') + '</option>').join('') +
        '</optgroup>').join('');
    } else if (u.r === 'SUPERVISOR') {
      const held = u.sc.split(',').map(s => s.trim()).filter(Boolean);
      const drop = act.value === 'DROP';
      dest.innerHTML = (names.sectors || []).filter(s => drop ? held.includes(s.code) : true).map(s =>
        '<option value="' + esc(s.code) + '"' + (act.value === 'ADD' && held.includes(s.code) ? ' disabled' : '') + '>' +
        esc(s.name) + ' (' + esc(s.code) + ')' + (held.includes(s.code) ? ' — held' : '') + '</option>').join('') ||
        '<option value="">No sector to drop</option>';
    } else if (u.r === 'CDPO') {
      dest.innerHTML = (names.projects || []).map(p =>
        '<option value="' + esc(p.code) + '"' + (p.code === u.pj ? ' disabled' : '') + '>' + esc(p.name) + ' (' + esc(p.code) + ')' + (p.code === u.pj ? ' — now' : '') + '</option>').join('');
    } else dest.innerHTML = '<option value="">No posting for this role</option>';
  }

  function poQueueAdd() {
    const uid = $('po-user').value, act = $('po-act').value, dest = $('po-dest').value;
    const msg = $('po-msg');
    if (!uid) { msg.textContent = 'Pick a person.'; return; }
    if (!dest) { msg.textContent = 'Pick a destination.'; return; }
    if (poQueue.some(r => r.uid === uid)) { msg.textContent = names.users[uid].n + ' is already queued — one change per person per order.'; return; }
    if (poQueue.length >= 50) { msg.textContent = 'An order carries at most 50 changes. Apply this one first.'; return; }
    poQueue.push({ uid: uid, act: act, dest: dest });
    poPlan = null;
    msg.textContent = '';
    renderPoQueue();
  }

  function renderPoQueue() {
    const box = $('po-plan');
    const planOk = poPlan && poPlanKey === poKey() ? poPlan : null;
    $('btn-po-dry').disabled = !poQueue.length;
    $('btn-po-clear').disabled = !poQueue.length;
    $('btn-po-apply').disabled = !(planOk && planOk.some(p => p.ok));
    if (!poQueue.length) { box.innerHTML = '<p class="info">Nothing queued.</p>'; return; }
    const actWord = { MOVE: 'Move to', ADD: 'Add charge of', DROP: 'Drop charge of' };
    box.innerHTML = '<table><tr><th>Person</th><th>Now</th><th>Change</th><th>Dry run</th><th></th></tr>' +
      poQueue.map((r, i) => {
        const u = names.users[r.uid] || { n: r.uid, r: '', c: '', a: '', sc: '', pj: '' };
        const p = planOk ? planOk[i] : null;
        return '<tr><td>' + esc(u.n) + ' <span class="muted">' + esc(u.r === 'FIELD' ? u.c : u.r) + '</span></td><td>' +
          esc(poNowLabel(u)) + '</td><td>' + esc(actWord[r.act] || r.act) + ' ' + esc(poDestLabel(u.r, r.dest)) + '</td>' +
          (!p ? '<td class="muted">not run</td>'
            : p.ok ? '<td class="po-ok">' + esc(p.from) + '<span class="po-arrow">\u2192</span>' + esc(p.to) + (p.note ? ' <span class="muted">(' + esc(p.note) + ')</span>' : '') + '</td>'
            : '<td class="po-no">refused: ' + esc(p.why) + '</td>') +
          '<td><button class="btn btn-plain btn-inline" data-po-rm="' + i + '">Remove</button></td></tr>';
      }).join('') + '</table>';
    box.querySelectorAll('button[data-po-rm]').forEach(b => {
      b.onclick = () => { poQueue.splice(Number(b.dataset.poRm), 1); poPlan = null; renderPoQueue(); };
    });
  }

  async function poRun(dry) {
    const msg = $('po-msg');
    if (!poQueue.length) return;
    if (!dry) {
      const n = (poPlan || []).filter(p => p.ok).length;
      if (!confirm('Apply ' + n + ' posting change' + (n === 1 ? '' : 's') + '?\n\nEach is written to the audit log with the prior posting. Refused rows are skipped.')) return;
    }
    [$('btn-po-dry'), $('btn-po-apply'), $('btn-po-clear')].forEach(b => { b.disabled = true; });
    msg.textContent = dry ? 'Running dry\u2026' : 'Applying\u2026';
    try {
      const res = await Api.post({ action: 'postingUpdate', token: token, rows: poQueue, dry: dry ? '1' : '0' });
      if (!res || !res.ok) { msg.textContent = 'Failed: ' + ((res && res.code) || 'ERR'); return; }
      if (dry) {
        poPlan = res.plan || [];
        poPlanKey = poKey();
        const ok = poPlan.filter(p => p.ok).length;
        msg.textContent = ok + ' of ' + poPlan.length + ' would change' + (ok < poPlan.length ? '; the rest are refused and would be skipped.' : '.') + ' Nothing was written.';
      } else {
        msg.textContent = res.applied + ' applied' + (res.skipped ? ', ' + res.skipped + ' skipped' : '') + '. The roll above is refreshed.';
        poQueue = []; poPlan = null;
        await refreshNames();
        renderAdmin();
        loadPostingHistory();
      }
    } catch (e) {
      msg.textContent = 'Could not reach the server \u2014 nothing was changed. Try again.';
    } finally {
      renderPoQueue();
    }
  }

  function poSideLabel(role, p) {
    if (!p) return '\u2014';
    if (role === 'FIELD') return (p.awc_id ? awcName(p.awc_id) + ' (' + p.awc_id + ')' : 'no centre') + (p.sector_code ? ' \u00b7 ' + p.sector_code : '');
    if (role === 'SUPERVISOR') return p.sector_code ? 'sector ' + String(p.sector_code).split(',').map(s => s.trim()).join(' + ') : 'no sector';
    if (role === 'CDPO') return p.project_code ? 'project ' + p.project_code : 'no project';
    return [p.project_code, p.sector_code, p.awc_id].filter(Boolean).join(' \u00b7 ') || '\u2014';
  }

  async function loadPostingHistory() {
    const box = $('po-history');
    if (!box) return;
    box.innerHTML = '<p class="info">Reading\u2026</p>';
    let rows = [];
    try {
      const res = await Api.post({ action: 'postings', token: token });
      if (!res || !res.ok) { box.innerHTML = '<p class="info">Could not read the history (' + esc((res && res.code) || 'ERR') + ').</p>'; return; }
      rows = res.rows || [];
    } catch (e) { box.innerHTML = '<p class="info">Could not reach the server.</p>'; return; }
    if (!rows.length) { box.innerHTML = '<p class="info">No posting has been changed through the console yet.</p>'; return; }
    box.innerHTML = '<table><tr><th>When</th><th>Person</th><th>Act</th><th>From</th><th>To</th><th>By</th></tr>' +
      rows.map(r => {
        const u = names.users[r.uid];
        const role = u ? u.r : '';
        return '<tr><td>' + esc(String(r.at).slice(0, 16).replace('T', ' ')) + '</td><td>' + esc(u ? u.n : r.uid) +
          ' <span class="muted">' + esc(u ? (u.r === 'FIELD' ? u.c : u.r) : '') + '</span></td><td>' + esc(r.act) + '</td><td>' +
          esc(poSideLabel(role, r.before)) + '</td><td>' + esc(poSideLabel(role, r.after)) + '</td><td>' + esc(userName(r.by)) + '</td></tr>';
      }).join('') + '</table>';
  }

  // ---------------- Notices (the ladder's register; ported from the SJGP register) ----------------
  let NTC = null;

  async function loadNotices() {
    const box = $('ntc-content'), msg = $('ntc-msg');
    msg.textContent = '';
    box.innerHTML = '<p class="info">Reading\u2026</p>';
    try {
      const res = await Api.post({ action: 'notices', token: token });
      if (!res || !res.ok) {
        box.innerHTML = '';
        msg.textContent = res && res.code === 'NO_ACTION'
          ? 'The notice ladder is off. It is carried in the backend but runs only once the district sets the script property FEATURE_ON=notices (Health shows the switch).'
          : 'Failed: ' + ((res && res.code) || 'ERR');
        return;
      }
      NTC = res;
      renderNotices();
    } catch (e) { box.innerHTML = ''; msg.textContent = 'Could not reach the server \u2014 try again.'; }
  }

  function ntcWho(r) { return esc(r.name) + ' <span class="muted">' + esc(r.cadre) + (r.awc ? ' \u00b7 ' + esc(r.awc) : '') + (r.sector ? ' \u00b7 ' + esc(r.sector) : '') + '</span>'; }
  function ntcDmy(d) { return esc(String(d || '').split('-').reverse().join('.')); }
  function ntcPicked() { return Array.from(document.querySelectorAll('#ntc-content .ntc-pick:checked')).map(c => c.value); }
  function ntcSyncBar() {
    const n = ntcPicked().length, admin = me.role === 'ADMIN';
    $('btn-ntc-serve').disabled = !admin || !n;
    $('btn-ntc-drop').disabled = !admin || !n;
  }

  function renderNotices() {
    const r = NTC, box = $('ntc-content');
    $('ntc-when').textContent = 'Read ' + String(r.at).slice(0, 16).replace('T', ' ');
    const pill = $('ntc-count');
    pill.textContent = r.proposed.length; pill.hidden = !r.proposed.length;
    let html = '<div class="bigcards">' +
      bigcard(r.proposed.length ? 'bc-red' : 'bc-olive', 'proposed', r.proposed.length, 'waiting for the district') +
      bigcard(r.served.length ? 'bc-maroon' : 'bc-olive', 'served', r.served.length, 'awaiting acknowledgement') +
      bigcard('bc-teal', 'acknowledged', r.acked.length, 'on file') +
      bigcard('bc-grey', 'reminders', r.remindersWeek, 'in the last 7 days') +
      bigcard('bc-grey', 'dropped', r.dropped, 'proposed and not served') + '</div>';
    const admin = me.role === 'ADMIN';
    html += '<h3>Proposed</h3><p class="info">The ' + r.scnFrom + 'rd unmarked working day of the month, or beyond. ' +
      (admin ? 'Tick, then Serve or Drop. Attendance is read again when you serve.' : 'Served by the district\u2019s ADMIN.') + '</p>';
    html += r.proposed.length
      ? '<div class="tablewrap"><table><tr>' + (admin ? '<th><input type="checkbox" id="ntc-all"></th>' : '') + '<th>Person</th><th>Day</th><th>Unmarked this month</th><th>Proposed</th></tr>' +
        r.proposed.map(n => '<tr>' + (admin ? '<td><input type="checkbox" class="ntc-pick" value="' + esc(n.id) + '"></td>' : '') + '<td>' + ntcWho(n) + '</td><td>' + ntcDmy(n.date) +
          '</td><td><b>' + n.seq + '</b></td><td>' + esc(String(n.issuedAt).slice(0, 16).replace('T', ' ')) + '</td></tr>').join('') + '</table></div>'
      : '<p class="info">Nothing is waiting.</p>';
    html += '<h3>Served, awaiting acknowledgement</h3>';
    html += r.served.length
      ? '<div class="tablewrap"><table><tr><th>Notice</th><th>Person</th><th>Day</th><th>Served</th><th>By</th></tr>' +
        r.served.map(n => '<tr><td style="font-family:var(--mono)">' + esc(n.no) + '</td><td>' + ntcWho(n) + '</td><td>' + ntcDmy(n.date) + '</td><td>' +
          esc(String(n.servedAt).slice(0, 16).replace('T', ' ')) + '</td><td>' + esc(n.servedBy) + '</td></tr>').join('') + '</table></div>'
      : '<p class="info">None.</p>';
    html += '<h3>Acknowledged</h3>';
    html += r.acked.length
      ? '<div class="tablewrap"><table><tr><th>Notice</th><th>Person</th><th>Day</th><th>Acknowledged</th><th>Explanation</th></tr>' +
        r.acked.map(n => '<tr><td style="font-family:var(--mono)">' + esc(n.no) + '</td><td>' + ntcWho(n) + '</td><td>' + ntcDmy(n.date) + '</td><td>' +
          esc(String(n.ackAt).slice(0, 16).replace('T', ' ')) + '</td><td>' + esc(n.ackNote || '\u2014') + '</td></tr>').join('') + '</table></div>'
      : '<p class="info">None.</p>';
    box.innerHTML = html;
    box.querySelectorAll('.ntc-pick').forEach(c => { c.onchange = ntcSyncBar; });
    const all = $('ntc-all');
    if (all) all.onchange = () => { box.querySelectorAll('.ntc-pick').forEach(c => { c.checked = all.checked; }); ntcSyncBar(); };
    ntcSyncBar();
  }

  async function ntcDecide(what) {
    const ids = ntcPicked();
    if (!ids.length) return;
    const n = ids.length + ' notice' + (ids.length === 1 ? '' : 's');
    const ok = what === 'serve'
      ? confirm('Serve ' + n + '?\n\nEach is numbered and locks her app until she acknowledges it. Attendance for the day is read again first: anyone who marked meanwhile is dropped, not served. No leave is debited.')
      : confirm('Drop ' + n + '?\n\nNothing is served and nothing is on her file.');
    if (!ok) return;
    const msg = $('ntc-msg');
    [$('btn-ntc-serve'), $('btn-ntc-drop')].forEach(b => { b.disabled = true; });
    try {
      const req = { action: 'noticeDecide', token: token };
      req[what] = ids;
      const res = await Api.post(req);
      if (!res || !res.ok) { msg.textContent = 'Failed: ' + ((res && res.code) || 'ERR'); return; }
      msg.textContent = (res.served || []).length + ' served, ' + (res.dropped || []).length + ' dropped' +
        ((res.skipped || []).length ? ', ' + res.skipped.length + ' skipped (already decided)' : '') + '.';
      await loadNotices();
    } catch (e) {
      msg.textContent = 'Could not reach the server \u2014 nothing was changed. Try again.';
    } finally { ntcSyncBar(); }
  }

  // ---------------- Mock GPS (ADMIN; ported from the SJGP register) ----------------
  let ML = null;   // the last reading

  async function loadMockloc(fresh) {
    const box = $('ml-content'), msg = $('ml-msg');
    msg.textContent = '';
    box.innerHTML = '<p class="info">Reading the morning fixes\u2026</p>';
    $('btn-ml-run').disabled = true;
    try {
      const res = await Api.post({ action: 'mockloc', token: token, days: $('ml-days').value, fresh: fresh ? '1' : '0' });
      if (!res || !res.ok) { box.innerHTML = ''; msg.textContent = 'Failed: ' + ((res && res.code) || 'ERR'); return; }
      ML = res;
      renderMockloc();
    } catch (e) {
      box.innerHTML = '';
      msg.textContent = 'Could not reach the server \u2014 try again.';
    } finally {
      $('btn-ml-run').disabled = false;
    }
  }

  function mlWho(w) {
    return esc(w.name) + ' <span class="muted">' + esc(w.cadre) + (w.awcName ? ' \u00b7 ' + esc(w.awcName) : '') + (w.sector ? ' \u00b7 ' + esc(w.sector) : '') + '</span>';
  }
  function mlDates(d) {
    const a = (d || []).map(x => x.slice(5).replace('-', '/'));
    return a.length > 6 ? a.slice(0, 6).join(', ') + ' +' + (a.length - 6) : a.join(', ');
  }
  function mlAcc(v) { return v == null ? '\u2014' : Math.round(v) + ' m'; }

  function renderMockloc() {
    const r = ML, box = $('ml-content');
    $('ml-when').textContent = 'Read ' + String(r.at).slice(0, 16).replace('T', ' ') + ' \u00b7 ' + r.from + ' to ' + r.to;
    $('btn-ml-csv').hidden = !(r.findings.length || r.leads.length);
    const s = r.scanned;
    let html = '<div class="bigcards">' +
      bigcard(r.findings.length ? 'bc-red' : 'bc-olive', 'findings', r.findings.length, 'same point, two or more mornings') +
      bigcard(r.leads.length ? 'bc-maroon' : 'bc-olive', 'leads', r.leads.length, 'claimed 0\u20131 m') +
      bigcard(r.shared.length ? 'bc-maroon' : 'bc-olive', 'shared points', r.shared.length, 'two centres, one fix') +
      bigcard('bc-grey', 'people read', s.judged, s.notJudged + ' not judged (under ' + r.thresholds.minDays + ' mornings)') +
      bigcard('bc-blue', 'located mornings', s.located, s.marks + ' IN marks in the window') +
      '</div>';

    html += '<h3>Findings</h3><p class="info">The same coordinate to six decimals on two or more mornings, each claimed at ' + r.thresholds.fineM +
      ' m or better. Scatter is the median distance of her mornings from their centre: a real phone shows tens of metres, a pinned one shows 0.</p>';
    html += r.findings.length
      ? '<div class="tablewrap"><table><tr><th>Person</th><th>Mornings</th><th>Pinned</th><th>Coordinate</th><th>Scatter</th><th>Accuracy (median / best)</th><th>Dates</th></tr>' +
        r.findings.map(f => '<tr><td>' + mlWho(f) + '</td><td>' + f.located + '</td><td><b>' + f.pinnedDays + '</b></td><td style="font-family:var(--mono)">' + esc(f.coord) +
          '</td><td>' + f.scatterM + ' m</td><td>' + mlAcc(f.accMedian) + ' / ' + mlAcc(f.accMin) + '</td><td>' + esc(mlDates(f.dates)) + '</td></tr>').join('') + '</table></div>'
      : '<p class="info">None in this window.</p>';

    html += '<h3>Leads</h3><p class="info">A claimed accuracy of ' + r.thresholds.perfectM + ' m or better on some morning, from a phone that is not pinned. A cached fix can do this once; a pattern cannot.</p>';
    html += r.leads.length
      ? '<div class="tablewrap"><table><tr><th>Person</th><th>Mornings</th><th>Perfect</th><th>Scatter</th><th>Accuracy (median / best)</th><th>Dates</th></tr>' +
        r.leads.map(f => '<tr><td>' + mlWho(f) + '</td><td>' + f.located + '</td><td><b>' + f.perfectDays + '</b></td><td>' + f.scatterM + ' m</td><td>' +
          mlAcc(f.accMedian) + ' / ' + mlAcc(f.accMin) + '</td><td>' + esc(mlDates(f.dates)) + '</td></tr>').join('') + '</table></div>'
      : '<p class="info">None in this window.</p>';

    html += '<h3>Shared points</h3><p class="info">One fine fix under two people of different centres on the same morning. An AWT and her AWH share the centre phone and stand in one spot, so a pair of the same centre is not read here.</p>';
    html += r.shared.length
      ? '<div class="tablewrap"><table><tr><th>Date</th><th>Coordinate</th><th>Under</th></tr>' +
        r.shared.map(g => '<tr><td>' + esc(g.date) + '</td><td style="font-family:var(--mono)">' + esc(g.coord) + '</td><td>' +
          g.users.map(w => mlWho(w) + ' <span class="muted">' + esc(w.at) + ' \u00b7 ' + mlAcc(w.acc) + '</span>').join('<br>') + '</td></tr>').join('') + '</table></div>'
      : '<p class="info">None in this window.</p>';
    html += '<p class="info">' + esc(r.note) + '</p>';
    box.innerHTML = html;
  }

  function mocklocCsv() {
    if (!ML) return;
    const rows = [['kind', 'user_id', 'name', 'cadre', 'awc_id', 'awc', 'sector', 'mornings_located', 'days', 'coordinate', 'scatter_m', 'acc_median_m', 'acc_best_m', 'dates']];
    ML.findings.forEach(f => rows.push(['FINDING', f.uid, f.name, f.cadre, f.awc, f.awcName, f.sector, f.located, f.pinnedDays, f.coord, f.scatterM, f.accMedian == null ? '' : f.accMedian, f.accMin == null ? '' : f.accMin, (f.dates || []).join(' ')]));
    ML.leads.forEach(f => rows.push(['LEAD', f.uid, f.name, f.cadre, f.awc, f.awcName, f.sector, f.located, f.perfectDays, '', f.scatterM, f.accMedian == null ? '' : f.accMedian, f.accMin == null ? '' : f.accMin, (f.dates || []).join(' ')]));
    downloadCsv('mock-gps-' + ML.from + '-to-' + ML.to + '.csv', rows);
  }

  // ---------------- Performance / SLA (district admin only) ----------------
  /**
   * Live diagnostics run on demand: timed probes to both API deployments,
   * static-hosting latency + data freshness, field sync-delay percentiles
   * (today.json perf block), this browser's own API reliability counters
   * (recorded by api.js), and page-load timing. Nothing is stored server-side.
   */
  // ---------- Advisory: a circular from the district (FeatureAdvisory.gs) ----------
  let ADV = null, advFilter = 'all', advBusy = false;
  const advForm = { title: '', message: '', audience: 'ALL', sectors: [] };
  const advWhen = iso => iso ? String(iso).slice(0, 10).split('-').reverse().join('.') + (String(iso).length > 15 ? ' ' + String(iso).slice(11, 16) : '') : '—';
  async function loadAdvisory(id) {
    const el = $('adv-content');
    if (!ADV) el.innerHTML = '<p class="info">Reading the advisory register…</p>';
    let r;
    try { r = await Api.post({ action: 'advisory', token: token, id: id || undefined }); }
    catch (e) { r = { ok: false, code: String(e && e.message || e) }; }
    if (!r || !r.ok) {
      if (r && ['AUTH', 'EXPIRED', 'REVOKED'].indexOf(r.code) >= 0) { authLost(); return; }
      el.innerHTML = '<p class="info">The register could not be read: ' + esc((r && (r.msg || r.code)) || 'no answer') + '</p>';
      return;
    }
    ADV = r;
    const pend = r.advisory && r.standing && r.advisory.id === r.standing ? r.totals.pending : 0;
    $('adv-count').hidden = !pend;
    $('adv-count').textContent = pend;
    renderAdvisory();
  }
  function advReachText() {
    const C = (ADV && ADV.counts) || { total: 0, byAudience: {}, bySector: {} };
    const aud = advForm.audience;
    let n = 0;
    if (!advForm.sectors.length) n = C.byAudience[aud] || 0;
    else advForm.sectors.forEach(sc => { n += (C.bySector[sc] || {})[aud] || 0; });
    const who = aud === 'ALL' ? 'staff' : aud === 'SUPERVISOR' ? 'supervisors' : aud + ' workers';
    return 'This reaches ' + n + ' ' + who + (advForm.sectors.length ? ' in ' + advForm.sectors.length + ' sector' + (advForm.sectors.length === 1 ? '' : 's') : ' across the whole scope') + '.';
  }
  function renderAdvisory() {
    const el = $('adv-content');
    const a = ADV.advisory, T = ADV.totals || { due: 0, acknowledged: 0, pending: 0 };
    const retired = !!(a && a.status !== 'ACTIVE');
    const byOrder = !!(a && a.status === 'RETIRED');
    const pct = (x, y) => y ? Math.round(100 * x / y) : 0;
    let h = '';
    if (a) {
      const where = a.sectors && a.sectors.length ? (a.sectors.length > 2 ? a.sectors.length + ' sectors' : a.sectors.map(sectorName).join(', ')) : 'every sector';
      h += '<div class="bigcards">' +
        bigcard('bc-teal', 'Acknowledged', T.acknowledged, 'of ' + T.due + ' addressed') +
        bigcard(T.pending ? 'bc-red' : 'bc-grey', 'Still pending', T.pending, T.pending ? 'see the names below' : 'everyone has read it') +
        bigcard('bc-blue', 'Read', pct(T.acknowledged, T.due) + '%', 'of the staff addressed') +
        bigcard('bc-grey', 'Issued', advWhen(a.publishedAt).slice(0, 10), a.publishedBy || 'the district') +
        bigcard('bc-olive', 'Addressed to', a.audience === 'ALL' ? 'All staff' : a.audience, where) + '</div>';
      h += '<div class="chartbox hmpanel"><h3>' + (retired ? 'A circular already retired' : 'The standing advisory') + ' <span class="mut" style="font-weight:500;font-size:12px">' + esc(a.id) + '</span></h3>' +
        '<div class="toolbar" style="padding:0 var(--sp2)">' +
        (retired ? '<button class="btn btn-plain btn-inline" id="adv-back">' + (ADV.standing ? 'Back to the circular now standing' : 'Back to the register') + '</button><span class="info">' +
          (byOrder ? 'Retired by order on ' + esc(advWhen(a.retiredAt)) + (a.retiredBy ? ' by ' + esc(a.retiredBy) : '') + '. It no longer opens on any phone; every receipt below stands.' : 'Retired when a later circular was published. Every receipt below stands.') + '</span>'
          : (ADV.canPublish ? '<button class="btn btn-plain btn-inline" id="adv-retire"' + (advBusy ? ' disabled' : '') + '>Retire this circular</button><span class="info">It stops opening on every phone. Nothing is deleted: the circular and every receipt stay here.</span>' : '')) + '</div>' +
        '<div class="advhead"><div style="flex:1;min-width:280px"><div class="lab">Title</div><div class="ttl">' + esc(a.title) + '</div>' +
        '<div class="lab">The line every worker is shown</div><div class="msg">' + esc(a.message) + '</div></div>' +
        (a.url ? '<a class="btn btn-primary btn-inline" href="' + esc(a.url) + '" target="_blank" rel="noopener">Open the document</a>' : '') + '</div></div>';
      h += '<div class="charts"><div class="chartbox"><h3>Sector by sector <span class="mut" style="font-weight:500;font-size:12px">read of addressed</span></h3><div class="tablewrap" style="margin:0 var(--sp2) var(--sp2)"><table>' +
        (ADV.coverage || []).map(cv => '<tr><td>' + esc(cv.name) + '</td><td class="num">' + cv.acknowledged + '/' + cv.due + '</td><td style="width:40%"><div class="bar"><i style="width:' + pct(cv.acknowledged, cv.due) + '%;background:' + (cv.acknowledged >= cv.due ? 'var(--st-ok)' : 'var(--pri)') + '"></i></div></td></tr>').join('') + '</table></div></div>';
      const rows = (ADV.roll || []).filter(r => advFilter === 'all' || (advFilter === 'ack' ? r.acknowledged : !r.acknowledged));
      h += '<div class="chartbox"><h3>Staff member by staff member <span class="mut" style="font-weight:500;font-size:12px">' + T.acknowledged + ' acknowledged · ' + T.pending + ' pending</span></h3>' +
        '<div class="toolbar" style="padding:0 var(--sp2)"><input id="adv-find" type="search" placeholder="Search name or sector"><div class="chips">' +
        [['all', 'Everyone', (ADV.roll || []).length], ['ack', 'Acknowledged', T.acknowledged], ['pending', 'Pending', T.pending]].map(([k, n, c]) => '<button data-advf="' + k + '" aria-pressed="' + (advFilter === k) + '">' + n + ' <b>' + c + '</b></button>').join('') +
        '</div><button class="btn btn-plain btn-inline" id="adv-csv">CSV of this register</button></div>' +
        '<div class="tablewrap" style="margin:0 var(--sp2) var(--sp2);max-height:520px"><table><thead><tr><th>Name</th><th>Cadre</th><th>Sector</th><th>Status</th><th>Acknowledged at</th></tr></thead><tbody id="adv-body">' +
        (rows.length ? rows.map(r => '<tr><td>' + esc(r.name) + '</td><td class="mut">' + esc(r.cadre || r.role) + '</td><td class="mut">' + esc(sectorName(r.sc)) + '</td><td>' +
          (r.acknowledged ? '<span class="tag OK">read</span>' : '<span class="tag ERR">pending</span>') + '</td><td class="num mut">' + (r.acknowledged ? esc(advWhen(r.ackAt)) : '—') + '</td></tr>').join('')
          : '<tr><td colspan="5" class="info">Nobody on the roll matches this filter.</td></tr>') + '</tbody></table></div></div></div>';
    } else {
      const issued = (ADV.list || []).length;
      h += '<div class="bigcards">' + bigcard('bc-grey', 'Staff on the roll', T.due, 'who a circular would reach') + bigcard('bc-grey', 'Standing advisory', 'none', ADV.canPublish ? 'publish one below' : 'nothing standing') +
        bigcard('bc-grey', 'Issued before', issued, issued ? 'every one retired' : 'nothing issued yet') + '</div>';
      h += '<div class="chartbox hmpanel"><h3>No advisory is standing</h3><p class="info">' + (ADV.canPublish ? 'Publish one below. ' : '') + 'It opens on every addressed worker&rsquo;s home screen the next time the app is opened, and this screen then names who has read it and who has not.' + (issued ? ' The circulars already issued are kept in the history below, receipts and all.' : '') + '</p></div>';
    }
    const hist = ADV.list || [];
    if (hist.length) {
      h += '<div class="chartbox hmpanel"><h3>Every circular the district has issued <span class="mut" style="font-weight:500;font-size:12px">' + hist.length + ' on the record · nothing is deleted</span></h3>' +
        '<div class="tablewrap" style="margin:0 var(--sp2) var(--sp2)"><table><thead><tr><th>Circular</th><th>Issued</th><th>Addressed to</th><th>Read</th><th></th><th>Status</th></tr></thead><tbody>' +
        hist.map(x => {
          const on = !!(a && x.id === a.id);
          const where = x.sectors && x.sectors.length ? (x.sectors.length > 2 ? x.sectors.length + ' sectors' : x.sectors.map(sectorName).join(', ')) : 'every sector';
          return '<tr class="click' + (on ? ' on' : '') + '" data-advopen="' + esc(x.id) + '"><td>' + esc(x.title) + (on ? ' <span class="tag">open</span>' : '') + '</td><td class="mut">' + esc(advWhen(x.publishedAt)) + '</td><td class="mut">' + esc(x.audience === 'ALL' ? 'All staff' : x.audience) + ' · ' + esc(where) + '</td>' +
            '<td class="num">' + x.acknowledged + '/' + x.due + '</td><td><div class="bar"><i style="width:' + pct(x.acknowledged, x.due) + '%;background:var(--pri)"></i></div></td><td>' + (x.status === 'ACTIVE' ? '<span class="tag OK">standing</span>' : '<span class="tag">retired</span>') + '</td></tr>';
        }).join('') + '</tbody></table></div><p class="info">Open any circular to read it and see, name by name, who has acknowledged it.</p></div>';
    }
    if (ADV.canPublish) {
      const secs = names.sectors || [];
      h += '<div class="chartbox hmpanel"><h3>Publish an advisory <span class="mut" style="font-weight:500;font-size:12px">it opens on every addressed phone and stays there until acknowledged</span></h3><div class="advform">' +
        '<label>Title<input type="text" id="adv-title" value="' + esc(advForm.title) + '" placeholder="Health advisory for the monsoon"></label>' +
        '<label>The line every worker is shown<textarea id="adv-message" placeholder="Boil drinking water at the centre for the next two weeks.">' + esc(advForm.message) + '</textarea></label>' +
        '<label>Which staff<select id="adv-aud">' + [['ALL', 'Every staff member'], ['AWT', 'Teachers (AWT)'], ['AWH', 'Helpers (AWH)'], ['SUPERVISOR', 'Supervisors']].map(([k, n]) => '<option value="' + k + '"' + (advForm.audience === k ? ' selected' : '') + '>' + n + '</option>').join('') + '</select></label>' +
        '<div><div style="font-size:12px;color:var(--tx-2);margin-bottom:6px">Which sectors</div><div class="chips" id="adv-sectors"><button data-advs="" aria-pressed="' + (advForm.sectors.length === 0) + '">Every sector</button>' +
        secs.map(s => '<button data-advs="' + esc(s.code) + '" aria-pressed="' + (advForm.sectors.indexOf(s.code) >= 0) + '">' + esc(s.name) + '</button>').join('') + '</div><p class="info" id="adv-reach" style="margin-top:8px">' + esc(advReachText()) + '</p></div>' +
        '<div><input type="file" id="adv-file" accept=".pdf,.doc,.docx,.jpg,.jpeg,.png" style="font-size:13px"><p class="info" style="margin-top:6px">PDF, Word or an image of the signed page, up to 12 MB. The file is stored in Drive, shared view-only by link, and every addressed worker gets the link.</p></div>' +
        '<div class="toolbar" style="padding:0"><button class="btn btn-primary btn-inline" id="adv-go"' + (advBusy ? ' disabled' : '') + '>' + (advBusy ? 'Publishing…' : 'Publish to the staff addressed') + '</button>' +
        (a && !retired ? '<span class="info">Publishing a new advisory retires the one standing. Nothing is deleted.</span>' : '') + '</div></div></div>';
    }
    el.innerHTML = h;
    // ---- wiring ----
    const back = $('adv-back'); if (back) back.onclick = () => loadAdvisory('');
    const ret = $('adv-retire'); if (ret) ret.onclick = advRetire;
    el.querySelectorAll('[data-advf]').forEach(b => { b.onclick = () => { advFilter = b.dataset.advf; renderAdvisory(); }; });
    el.querySelectorAll('[data-advopen]').forEach(tr => { tr.onclick = () => loadAdvisory(tr.dataset.advopen); });
    const find = $('adv-find');
    if (find) find.oninput = () => {
      const q = find.value.trim().toLowerCase();
      el.querySelectorAll('#adv-body tr').forEach(tr => { tr.hidden = !!q && tr.textContent.toLowerCase().indexOf(q) < 0; });
    };
    const csv = $('adv-csv');
    if (csv) csv.onclick = () => downloadCsv('advisory-' + (a ? a.id : 'none') + '.csv', [['user_id', 'name', 'cadre', 'sector', 'status', 'acknowledged_at']]
      .concat((ADV.roll || []).map(r => [r.u, r.name, r.cadre || r.role, sectorName(r.sc), r.acknowledged ? 'read' : 'pending', r.ackAt || ''])));
    const t = $('adv-title'); if (t) t.oninput = () => { advForm.title = t.value; };
    const m = $('adv-message'); if (m) m.oninput = () => { advForm.message = m.value; };
    const au = $('adv-aud'); if (au) au.onchange = () => { advForm.audience = au.value; $('adv-reach').textContent = advReachText(); };
    el.querySelectorAll('[data-advs]').forEach(b => {
      b.onclick = () => {
        const sc = b.dataset.advs;
        if (!sc) advForm.sectors = [];
        else { const i = advForm.sectors.indexOf(sc); if (i >= 0) advForm.sectors.splice(i, 1); else advForm.sectors.push(sc); }
        el.querySelectorAll('[data-advs]').forEach(x => x.setAttribute('aria-pressed', x.dataset.advs ? advForm.sectors.indexOf(x.dataset.advs) >= 0 : advForm.sectors.length === 0));
        $('adv-reach').textContent = advReachText();
      };
    });
    const go = $('adv-go'); if (go) go.onclick = advPublish;
  }
  async function advPublish() {
    if (advBusy) return;
    const title = advForm.title.trim(), message = advForm.message.trim();
    if (!title || !message) { $('adv-msg').textContent = 'A title and the one line every worker is shown are both needed.'; return; }
    if (!confirm('Publish "' + title + '"?\n' + advReachText() + (ADV.advisory && ADV.advisory.status === 'ACTIVE' ? '\nThe circular now standing is retired.' : ''))) return;
    const fi = $('adv-file');
    let file = null;
    if (fi && fi.files && fi.files[0]) {
      const f0 = fi.files[0];
      if (f0.size > 12 * 1024 * 1024) { $('adv-msg').textContent = 'That file is over 12 MB.'; return; }
      file = { name: f0.name, b64: await new Promise((res, rej) => { const fr = new FileReader(); fr.onload = () => res(String(fr.result).split(',')[1]); fr.onerror = () => rej(fr.error); fr.readAsDataURL(f0); }) };
    }
    advBusy = true; renderAdvisory();
    $('adv-msg').textContent = 'Publishing…';
    try {
      const r = await Api.post({ action: 'advPublish', token: token, title: title, message: message, audience: advForm.audience, sectors: advForm.sectors, file: file || undefined });
      if (r && r.ok) { $('adv-msg').textContent = 'Published ' + r.id + '.'; advForm.title = ''; advForm.message = ''; }
      else $('adv-msg').textContent = 'Not published: ' + ((r && (r.msg || r.code)) || 'no answer');
    } catch (e) { $('adv-msg').textContent = 'Not published: ' + (e.message || e); }
    advBusy = false;
    await loadAdvisory('');
  }
  async function advRetire() {
    const a = ADV && ADV.advisory;
    if (!a || advBusy) return;
    if (!confirm('Retire "' + a.title + '"? It stops opening on every phone. The circular and every receipt stay on the register.')) return;
    advBusy = true; renderAdvisory();
    try {
      const r = await Api.post({ action: 'advRetire', token: token, id: a.id });
      $('adv-msg').textContent = r && r.ok ? 'Retired ' + r.id + (r.already ? ' (it was already ' + r.status.toLowerCase() + ')' : '') + '.' : 'Not retired: ' + ((r && (r.msg || r.code)) || 'no answer');
    } catch (e) { $('adv-msg').textContent = 'Not retired: ' + (e.message || e); }
    advBusy = false;
    await loadAdvisory('');
  }

  // ---------- Health: the register's pre-flight (Features.gs / FeatureHealth.gs) ----------
  async function renderHealth() {
    const el = $('health-content');
    el.innerHTML = '<p class="info">Reading the register (a few seconds)&hellip;</p>';
    $('health-msg').textContent = '';
    let h;
    try { h = await Api.post({ action: 'health', token: token }); }
    catch (e) { h = { ok: false, code: String(e && e.message || e) }; }
    if (!h || !h.ok) {
      el.innerHTML = '<p class="info">The register could not be read: ' +
        esc((h && (h.msg || h.code)) || 'no answer') + '</p>';
      return;
    }
    $('health-when').textContent = 'Read at ' + new Date(h.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) +
      (h.build ? ' - backend ' + h.build : '');
    const light = ok => '<span class="tag ' + (ok ? 'OK' : 'ERR') + '">' + (ok ? 'OK' : 'ATTENTION') + '</span>';
    const panel = (title, ok, body) => '<div class="chartbox"><h3>' + esc(title) + ' ' + light(ok) +
      '</h3><div class="hbody">' + body + '</div></div>';
    const li = items => '<ul class="hlist">' + items.join('') + '</ul>';
    const t = h.triggers || {};
    const tb = t.error ? '<p class="info">' + esc(t.error) + '</p>' : li(Object.keys(t.wanted || {}).map(k =>
      '<li>' + (t.missing.indexOf(k) < 0 ? '<span class="tag OK">installed</span>' : '<span class="tag ERR">missing</span>') +
      ' <b>' + esc(k) + '</b> <span class="mut">' + esc(t.wanted[k]) + '</span></li>')) +
      (t.missing.length ? '<p class="info">Press <b>Install the district\'s daily jobs</b> above. It is safe to press twice.</p>' : '');
    const b = h.backup || {};
    const bb = b.error ? '<p class="info">' + esc(b.error) + '</p>' :
      '<p class="info">Newest copy <b>' + esc(b.newest || 'none') + '</b> - ' + esc(b.copies || 0) + ' dated copies kept' +
      (b.keep ? ' (the last ' + esc(b.keep) + ' are retained)' : '') + (b.why ? ' - ' + esc(b.why) : '') + '</p>' +
      ((b.missingLast14 || []).length
        ? '<p class="info">Nights with no copy in the last 14: <b>' + esc(b.missingLast14.join(', ')) + '</b></p>'
        : '<p class="info">Every night of the last fortnight has a copy.</p>');
    const m = h.mail || {};
    const mb = m.error ? '<p class="info">' + esc(m.error) + '</p>' :
      '<div class="bigcard bc-blue"><div class="k">Messages left today</div><div class="v">' + esc(m.remaining) +
      '</div><div class="sub">' + esc(m.looksLike) + '</div></div>';
    const r = h.roll || {};
    const rb = r.error ? '<p class="info">' + esc(r.error) + '</p>' :
      '<div class="bigcards"><div class="bigcard bc-teal"><div class="k">Active accounts</div><div class="v">' + esc(r.active) + '</div><div class="sub">' +
      esc(r.field) + ' field - ' + esc(r.console) + ' console</div></div>' +
      '<div class="bigcard ' + (r.withoutPin ? 'bc-red' : 'bc-grey') + '"><div class="k">Never set a PIN</div><div class="v">' + esc(r.withoutPin) +
      '</div><div class="sub">have not logged in once</div></div></div>';
    const c = h.calendar || {};
    const cb = c.error ? '<p class="info">' + esc(c.error) + '</p>' :
      '<p class="info"><b>' + esc(c.holidays) + '</b> holidays declared for ' + esc(c.year) +
      (c.nextYear ? ', ' + esc(c.nextYear) + ' for ' + esc(c.year + 1) : ', none yet for ' + esc(c.year + 1)) +
      (c.today ? '. Today is <b>' + esc(c.today) + '</b>.' : '.') + '</p>';
    const s = h.summary || {};
    const sb = s.error ? '<p class="info">' + esc(s.error) + '</p>' :
      '<p class="info">Last published <b>' + (s.generatedAt ? esc(s.generatedAt.replace('T', ' ').slice(0, 16)) : 'never') + '</b>' +
      (s.ageMin != null ? ' (' + (s.ageMin < 60 ? s.ageMin + ' min' : Math.round(s.ageMin / 60) + ' h') + ' ago)' : '') + '</p>';
    const f = h.features || {};
    const fb = f.error ? '<p class="info">' + esc(f.error) + '</p>' :
      li((f.live || []).map(x => '<li><span class="tag OK">live</span> <b>' + esc(x.name) + '</b> <span class="mut">' +
        esc(x.title) + ' - answers ' + esc(x.actions.join(', ')) + (x.daily ? ' - has daily work' : '') + '</span></li>')
        .concat((f.skipped || []).map(x => '<li><span class="tag WARN">off</span> <b>' + esc(x.name) + '</b> <span class="mut">' + esc(x.why) + '</span></li>')));
    el.innerHTML =
      '<div class="' + (h.allWell ? 'holiday-note' : 'dupe-bar') + '">' +
      (h.allWell ? 'Every check passed. The register is fit to be changed.'
        : 'Attention: ' + esc(h.concerns.join(', ')) + '. The panels below say what.') + '</div>' +
      '<div class="charts">' +
      panel('Daily jobs', t.ok, tb) + panel('Nightly backup', b.ok, bb) +
      panel('Mail allowance', m.ok, mb) + panel('The roll', r.ok, rb) +
      panel('Holiday calendar', c.ok, cb) + panel('Published summary', s.ok, sb) +
      panel('Feature modules', !f.error, fb) + '</div>';
  }

  async function healthInstall() {
    const btn = $('btn-health-install');
    btn.disabled = true;
    $('health-msg').textContent = 'Installing\u2026';
    try {
      const r = await Api.post({ action: 'installJobs', token: token });
      $('health-msg').textContent = r.ok ? 'Installed: ' + r.installed.join(', ') : 'Not installed: ' + (r.msg || r.code);
    } catch (e) { $('health-msg').textContent = 'Not installed: ' + (e.message || e); }
    btn.disabled = false;
    renderHealth();
  }

  async function healthBackup() {
    if (!confirm('Run the nightly backup now? It copies the master and every monthly workbook into the backup folder (about a minute).')) return;
    const btn = $('btn-health-backup');
    btn.disabled = true;
    $('health-msg').textContent = 'Backing up\u2026';
    try {
      const r = await Api.post({ action: 'runBackup', token: token });
      $('health-msg').textContent = (r.ok ? 'Backup completed' : 'Backup FAILED: ' + (r.msg || r.code)) +
        ' - ' + (r.made || 0) + ' dated copy made in ' + (r.seconds || 0) + ' s' +
        (r.after && r.after.newest ? ' - newest now ' + r.after.newest : '');
    } catch (e) { $('health-msg').textContent = 'Backup did not answer: ' + (e.message || e); }
    btn.disabled = false;
    renderHealth();
  }

  async function renderPerf() {
    const el = $('perf-content');
    el.innerHTML = '<p class="info">Running live checks (a few seconds)…</p>';
    $('perf-when').textContent = '';
    const pill = st => '<span class="tag ' + (st === 'OK' ? 'OK' : st === 'WARN' ? 'WARN' : 'ERR') +
      '">' + st + '</span>';
    const fmtS = v => v == null ? '—' : v < 90 ? v + ' s' : Math.round(v / 60) + ' min';

    // 1. Both API deployments: 3 timed probes each.
    const eps = (window.CONSOLE_CONFIG.ENDPOINTS ||
      [window.CONSOLE_CONFIG.ENDPOINT]).filter(Boolean);
    const epRows = [];
    for (let e = 0; e < eps.length; e++) {
      const times = [];
      let okc = 0;
      for (let i = 0; i < 3; i++) {
        const t0 = performance.now();
        try {
          const res = await fetch(eps[e], { method: 'POST',
            headers: { 'Content-Type': 'text/plain;charset=utf-8' },
            body: '{"action":"perf-probe"}' });
          const txt = await res.text();
          if (res.ok && txt.trim().charAt(0) === '{') {
            okc++; times.push(Math.round(performance.now() - t0));
          }
        } catch (err) { /* counted as failure */ }
      }
      times.sort((a, b) => a - b);
      epRows.push({ name: 'Server ' + (e + 1) + (e ? ' (backup)' : ' (primary)'),
        ok: okc, med: times.length ? times[Math.floor((times.length - 1) / 2)] : null,
        best: times.length ? times[0] : null });
    }

    // 2. Static hosting (GitHub Pages): timed meta.json + pipeline heartbeat.
    // checkedAt = the summariser's alive-signal (committed every ≤30 min even
    // when idle); generatedAt = last actual data change (only moves when new
    // marks arrived — old is normal on a quiet afternoon).
    let staticMs = null, beatMin = null, dataMin = null;
    try {
      const t0 = performance.now();
      const meta2 = await Api.fetchJson('summary/meta.json');
      staticMs = Math.round(performance.now() - t0);
      if (meta2) {
        const beat = meta2.checkedAt || meta2.generatedAt;
        if (beat) beatMin = Math.round((Date.now() - new Date(beat)) / 60000);
        if (meta2.generatedAt) {
          dataMin = Math.round((Date.now() - new Date(meta2.generatedAt)) / 60000);
        }
      }
    } catch (err) { /* shown as — */ }

    // 3. This browser's API reliability today (api.js counters).
    let sess = null;
    try {
      sess = JSON.parse(localStorage.getItem(
        'apiPerf_' + new Date().toISOString().slice(0, 10)) || 'null');
    } catch (err) { /* fine */ }

    // 4. Page load timing.
    const nav = performance.getEntriesByType && performance.getEntriesByType('navigation')[0];
    const dclMs = nav ? Math.round(nav.domContentLoadedEventEnd) : null;

    const pf = (today && today.perf) || null;
    const probesTotal = eps.length * 3;
    const probesOk = epRows.reduce((s, r) => s + r.ok, 0);
    const priMed = epRows.length ? epRows[0].med : null;

    // ---- SLA table ----
    const slas = [];
    slas.push(['API availability (live probes)', '100%',
      probesTotal ? Math.round(100 * probesOk / probesTotal) + '% (' + probesOk + '/' + probesTotal + ')' : '—',
      !probesTotal ? 'WARN' : probesOk === probesTotal ? 'OK' : probesOk >= probesTotal / 2 ? 'WARN' : 'BREACH',
      'every probe must return JSON, not an error page']);
    slas.push(['API response time (median)', '≤ 3.0 s',
      priMed == null ? '—' : (priMed / 1000).toFixed(1) + ' s',
      priMed == null ? 'WARN' : priMed <= 3000 ? 'OK' : priMed <= 6000 ? 'WARN' : 'BREACH',
      'Apps Script cold starts can add ~5 s to the first call']);
    slas.push(['Summary pipeline heartbeat', '≤ 35 min',
      beatMin == null ? '—' : beatMin + ' min',
      beatMin == null ? 'WARN' : beatMin <= 35 ? 'OK' : beatMin <= 60 ? 'WARN' : 'BREACH',
      'checks every 5 min, commits an idle heartbeat every ≤30 min; last data change ' +
      (dataMin == null ? '—' : dataMin + ' min ago') + ' (only moves when new marks arrive)']);
    slas.push(['Static site response', '≤ 1.5 s',
      staticMs == null ? '—' : (staticMs / 1000).toFixed(2) + ' s',
      staticMs == null ? 'WARN' : staticMs <= 1500 ? 'OK' : staticMs <= 4000 ? 'WARN' : 'BREACH',
      'GitHub Pages CDN serving the dashboard data']);
    const pfOn = pf && (pf.on || (pf.sdP95 != null ? { n: pf.marks, med: pf.sdMed, p95: pf.sdP95 } : null));
    slas.push(['Mark sync delay — online marks (p95)', '≤ 5 min',
      pfOn && pfOn.n ? fmtS(pfOn.p95) : '—',
      !pfOn || !pfOn.n ? 'WARN' : pfOn.p95 <= 300 ? 'OK' : pfOn.p95 <= 900 ? 'WARN' : 'BREACH',
      'marks made WITH network; closing the app mid-upload still counts until next open, ' +
      'so a long tail here means user behaviour, not a slow server']);
    slas.push(['Console API success (this browser, today)', '≥ 99%',
      sess && sess.a ? Math.round(100 * sess.ok / sess.a) + '% of ' + sess.a + ' attempts' : 'no data yet',
      !sess || !sess.a ? 'WARN' : sess.ok / sess.a >= 0.99 ? 'OK' : sess.ok / sess.a >= 0.95 ? 'WARN' : 'BREACH',
      'includes retried attempts; failover masks most failures']);
    slas.push(['Console page load (DOM ready)', '≤ 3.0 s',
      dclMs == null ? '—' : (dclMs / 1000).toFixed(1) + ' s',
      dclMs == null ? 'WARN' : dclMs <= 3000 ? 'OK' : dclMs <= 6000 ? 'WARN' : 'BREACH',
      'this page, this device, this network']);

    let html = '<div class="chartbox"><h3>Service levels — checked live just now</h3>' +
      '<div class="tablewrap"><table><tr><th>Metric</th><th>Target</th><th>Now</th>' +
      '<th>Status</th><th>Notes</th></tr>' +
      slas.map(s => '<tr><td>' + s[0] + '</td><td>' + s[1] + '</td><td>' + esc(s[2]) +
        '</td><td>' + pill(s[3]) + '</td><td class="info">' + s[4] + '</td></tr>').join('') +
      '</table></div></div>';

    html += '<div class="charts">' +
      '<div class="chartbox"><h3>API deployments</h3>' +
      (epRows.length ? '<div class="tablewrap"><table><tr><th>Deployment</th><th>Probes OK</th>' +
        '<th>Median</th><th>Best</th></tr>' +
        epRows.map(r => '<tr><td>' + r.name + '</td><td>' + r.ok + '/3</td><td>' +
          (r.med == null ? '—' : r.med + ' ms') + '</td><td>' +
          (r.best == null ? '—' : r.best + ' ms') + '</td></tr>').join('') + '</table></div>' +
        '<p class="info">Clients try both automatically — one healthy deployment keeps everyone working.</p>'
        : '<p class="info">No endpoints configured (demo mode).</p>') + '</div>' +
      '<div class="chartbox"><h3>Field sync today</h3>' +
      (pf && pf.on ? '<div class="tablewrap"><table>' +
        '<tr><th></th><th>Online marks</th><th>Offline (queued)</th></tr>' +
        '<tr><td>Count</td><td><b>' + pf.on.n + '</b></td><td><b>' + pf.off.n + '</b></td></tr>' +
        '<tr><td>Median capture→server</td><td><b>' + fmtS(pf.on.med) + '</b></td><td><b>' +
        fmtS(pf.off.med) + '</b></td></tr>' +
        '<tr><td>95th percentile</td><td><b>' + fmtS(pf.on.p95) + '</b></td><td><b>' +
        fmtS(pf.off.p95) + '</b></td></tr>' +
        '<tr><td>Late syncs (&gt;24 h)</td><td colspan="2"><b>' + pf.lateSync + '</b></td></tr></table></div>' +
        '<p class="info">Offline marks waiting for network is the offline-first design working — ' +
        'only the online column is a service-level signal.</p>'
        : pf ? '<p class="info">Sync split appears after the next summary regeneration (~5 min).</p>'
        : '<p class="info">No sync stats in today\'s summary yet (regenerates every 5 min).</p>') + '</div>' +
      '<div class="chartbox"><h3>This browser session</h3>' +
      (sess && sess.a ? '<div class="tablewrap"><table>' +
        '<tr><td>API attempts today</td><td><b>' + sess.a + '</b></td></tr>' +
        '<tr><td>Succeeded</td><td><b>' + sess.ok + '</b></td></tr>' +
        '<tr><td>Failed attempts</td><td><b>' + sess.f + '</b></td></tr>' +
        '<tr><td>Saved by retry/failover</td><td><b>' + sess.rt + '</b></td></tr>' +
        '<tr><td>Average latency</td><td><b>' +
        (sess.ok ? Math.round(sess.ms / sess.ok) + ' ms' : '—') + '</b></td></tr></table></div>'
        : '<p class="info">Counters build up as this browser uses the console.</p>') + '</div></div>';

    el.innerHTML = html;
    $('perf-when').textContent = 'Checked at ' + new Date().toLocaleTimeString() +
      ' — use Re-run checks to measure again.';
  }

  // ---------------- tabs & events ----------------
  function switchTab(name) {
    ['today', 'analytics', 'exceptions', 'rpts', 'monthly', 'reports', 'leaves', 'register',
      'map', 'verify', 'admin', 'perf', 'health', 'advisory', 'mockloc', 'notices'].forEach(t => {
      $('tab-' + t).classList.toggle('sel', t === name);
      $('view-' + t).hidden = t !== name;
    });
    // The top bar names the view; the phone bar and the drawer follow.
    const lbl = $('tab-' + name).querySelector('.lbl');
    $('top-title').textContent = lbl ? lbl.textContent : name;
    document.querySelectorAll('#bottomnav [data-go]').forEach(b => {
      if (b.getAttribute('data-go') === name) b.setAttribute('aria-current', 'page');
      else b.removeAttribute('aria-current');
    });
    document.body.classList.remove('navopen');
    if (name === 'admin') { renderAdmin(); loadDeviceRequests(); }
    if (name === 'leaves') renderLeaves();
    // The register is a full-year pull; fetch it on first open, then let the
    // Reload button decide — switching tabs must not re-hit the backend.
    if (name === 'register' && !regData) loadRegister();
    // Leaflet measures its container on creation, so the first draw has to
    // happen after this panel is visible — and every later visit needs a
    // re-measure because the panel was display:none in between.
    if (name === 'map') { if (!mapLoaded) loadMap(); else DistrictMap.invalidate(); }
    if (name === 'verify' && !vfyLoadedYm) loadVerify();
    if (name === 'perf') renderPerf();
    if (name === 'health') renderHealth();
    if (name === 'mockloc' && !ML) loadMockloc(false);
    if (name === 'notices' && !NTC) loadNotices();
    if (name === 'advisory' && !ADV) loadAdvisory('');
    if (name === 'analytics' && $('an-content').querySelector('p')) runAnalytics();
    if (name === 'analytics') { if (!$('an-fortnight').innerHTML) loadFortnight(); if (!$('an-year').innerHTML) loadYearCal(); }
  }

  function bind() {
    $('btn-login').onclick = doLogin;
    ['in-phone', 'in-pin', 'in-newpin2'].forEach(id => {
      $(id).addEventListener('keydown', e => { if (e.key === 'Enter') doLogin(); });
    });
    $('btn-logout').onclick = doLogout;
    $('btn-refresh').onclick = refreshAll;
    $('btn-today-csv').onclick = todayCsv;
    $('today-search').oninput = renderToday;
    $('today-filter').onchange = renderToday;
    $('tab-today').onclick = () => switchTab('today');
    $('tab-analytics').onclick = () => switchTab('analytics');
    $('an-scope').addEventListener('change', () => { loadFortnight(); loadYearCal(); });
    $('btn-an-load').onclick = runAnalytics;
    $('an-week').onchange = runAnalytics;
    $('btn-an-timeline').onclick = loadTimeline;
    $('btn-theme').onclick = () => {
      const dark = document.body.classList.toggle('dark');
      localStorage.setItem('consoleTheme', dark ? 'dark' : 'light');
      $('btn-theme').textContent = dark ? '☀️' : '🌙';
    };
    if (document.body.classList.contains('dark')) $('btn-theme').textContent = '☀️';
    // Dense is the default (it is in the markup, so a page whose script never
    // ran still renders dense); the choice is kept per browser.
    $('btn-density').onclick = () => {
      const dense = document.body.classList.toggle('dense');
      $('btn-density').setAttribute('aria-pressed', dense ? 'true' : 'false');
      localStorage.setItem('consoleDensity', dense ? 'dense' : 'comfortable');
    };
    // Below 760px the rail is a drawer opened from More on the phone bar.
    document.querySelectorAll('#bottomnav [data-go]').forEach(b => {
      b.onclick = () => switchTab(b.getAttribute('data-go'));
    });
    $('btn-more').onclick = () => document.body.classList.toggle('navopen');
    $('navscrim').onclick = () => document.body.classList.remove('navopen');
    $('tab-exceptions').onclick = () => { switchTab('exceptions'); markExcSeen(); };
    // The archive is fetched on first open, not at boot: six month files is
    // not something to pull for every console login.
    $('tab-rpts').onclick = () => { switchTab('rpts'); markRptsSeen(); loadRpts(); };
    $('rpts-today-search').oninput = renderRptToday;
    $('btn-rpts-todaycsv').onclick = rptsTodayCsv;
    $('rpts-range').onchange = loadRpts;
    $('btn-rpts-load').onclick = loadRpts;
    $('rpts-scope').onchange = renderRpts;
    $('rpts-day').oninput = () => { $('rpts-allday').checked = false; renderRpts(); };
    $('rpts-allday').onchange = renderRpts;
    $('btn-rpts-csv').onclick = rptsCsv;
    $('btn-rpts-daycsv').onclick = rptsDayCsv;
    $('btn-rpts-detailcsv').onclick = rptsDetailCsv;
    $('btn-rpts-missing-csv').onclick = rptsMissingCsv;
    $('tab-monthly').onclick = () => switchTab('monthly');
    $('tab-reports').onclick = () => switchTab('reports');
    $('tab-leaves').onclick = () => switchTab('leaves');
    $('tab-register').onclick = () => switchTab('register');
    $('tab-map').onclick = () => switchTab('map');
    $('tab-verify').onclick = () => switchTab('verify');
    $('lv-chk-all').onchange = lvToggleAll;
    $('btn-lv-dedupe').onclick = lvDedupe;
    $('btn-case-geo').onclick = downloadCaseGeo;
    $('btn-lv-bulk-ok').onclick = () => lvBulkDecide('APPROVED');
    $('btn-lv-bulk-no').onclick = () => lvBulkDecide('REJECTED');
    $('btn-vfy-load').onclick = loadVerify;
    $('vfy-month').onchange = loadVerify;
    $('vfy-scope').onchange = renderVerify;
    $('vfy-day').onchange = renderVerify;
    document.querySelectorAll('input[name="vfy-cmp"]').forEach(r => {
      r.onchange = renderVerify;
    });
    $('vfy-filter').onchange = renderVerify;
    $('vfy-search').oninput = renderVerify;
    $('btn-vfy-csv').onclick = verifyCsv;
    $('btn-map-fit').onclick = () => DistrictMap.fitAll();
    $('btn-map-reload').onclick = loadMap;
    $('btn-reg-load').onclick = loadRegister;
    $('reg-year').onchange = loadRegister;
    // Sector / type / staff-set / search only re-filter what is already loaded.
    $('reg-sector').onchange = renderRegister;
    $('reg-type').onchange = renderRegister;
    $('reg-only').onchange = renderRegister;
    $('reg-search').oninput = renderRegister;
    $('btn-reg-csv').onclick = registerCsv;
    $('btn-reg-apps-csv').onclick = registerAppsCsv;
    $('tab-admin').onclick = () => switchTab('admin');
    $('tab-perf').onclick = () => switchTab('perf');
    $('tab-health').onclick = () => switchTab('health');
    $('tab-mockloc').onclick = () => switchTab('mockloc');
    $('tab-notices').onclick = () => switchTab('notices');
    $('btn-ntc-reload').onclick = loadNotices;
    $('btn-ntc-serve').onclick = () => ntcDecide('serve');
    $('btn-ntc-drop').onclick = () => ntcDecide('drop');
    $('btn-ml-run').onclick = () => loadMockloc(true);
    $('btn-ml-csv').onclick = mocklocCsv;
    $('tab-advisory').onclick = () => switchTab('advisory');
    $('btn-adv-reload').onclick = () => loadAdvisory(ADV ? ADV.viewing : '');
    $('btn-health-run').onclick = renderHealth;
    $('btn-health-install').onclick = healthInstall;
    $('btn-health-backup').onclick = healthBackup;
    $('btn-perf-run').onclick = () => renderPerf();
    $('btn-month-load').onclick = loadMonth;
    $('btn-month-csv').onclick = monthCsv;
    $('btn-report-load').onclick = buildReport;
    $('btn-report-csv').onclick = reportCsv;
    $('btn-report-alltime').onclick = buildAllTime;
    $('admin-search').oninput = renderAdmin;
    $('admin-filter').onchange = renderAdmin;
    $('btn-awc-capture').onclick = captureAwc;
    $('lightbox-close').onclick = () => { $('lightbox').hidden = true; };
    $('lightbox').onclick = e => { if (e.target === $('lightbox')) $('lightbox').hidden = true; };
  }

  async function init() {
    if (localStorage.getItem('consoleTheme') === 'dark') document.body.classList.add('dark');
    if (localStorage.getItem('consoleDensity') === 'comfortable') {
      document.body.classList.remove('dense');
      $('btn-density').setAttribute('aria-pressed', 'false');
    }
    bind();
    // District halt. The console is LOCKED unless the server has said the
    // service is running: index.html ships <body class="dense svc-locked">,
    // and under that class the stylesheet renders three words - SERVICE NOT
    // FOUND - and nothing else. Api.post relays the server's word on every
    // reply that carries it, and it is asked once at open. "Running" is
    // remembered in localStorage so a running console opens without waiting
    // on the network. A halted answer also signs this browser out.
    const lockSvc = on => { document.body.classList.toggle('svc-locked', on); };
    window.addEventListener('svc-state', e => {
      const halted = !!(e.detail || {}).halted;
      lockSvc(halted);
      try {
        if (halted) localStorage.removeItem('svcLive');
        else localStorage.setItem('svcLive', '1');
      } catch (err) { /* a hint, not a record */ }
      // token cleared first: doLogout() must not ask a halted server to log out
      if (halted && (token || me)) { token = null; doLogout(); }
    });
    try {
      if (localStorage.getItem('svcLive') === '1') lockSvc(false);
    } catch (e) { /* storage shut: locked until the server answers */ }
    Api.post({ action: 'ping' }).catch(() => {});
    if (token && me) {
      try { await boot(); return; } catch (e) { /* fall through to login */ }
    }
    doLogoutUiOnly();
  }

  function doLogoutUiOnly() {
    $('main').hidden = true;
    $('screen-login').hidden = false;
  }

  document.addEventListener('DOMContentLoaded', init);
  return {};
})();
