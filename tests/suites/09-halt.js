/* Service halt: the district's instruction of 2027-01-02 to disconnect every
   user and stop all operation and access, for now. What has to hold:

     - halted is the DEFAULT of the build, so deploying it is the halt;
     - every door is shut - login, every token action, the feature actions,
       doGet and the photo proxy - with ping the one exception, because the
       deploy verification and the clients both need it;
     - refusing writes nothing;
     - every time-driven job stands down. A halted service that went on
       mailing "not marked" lists would be accusing people who cannot mark;
     - what a refused user is told is three words: SERVICE NOT FOUND;
     - it is one switch back - but the halt signs everybody out, so every
       session from before it is dead and each user signs in again. */
'use strict';
const fs = require('fs');
const path = require('path');
const { BACKEND } = require('../gasmock');

const JOBS = ['summaryTick', 'nightlyJob', 'reaperJob', 'monthPrep', 'backupNow',
  'sendDailyAttendanceEmail', 'featureDaily'];

module.exports = {
  name: 'Service halt',
  run(t, load) {
    const env = load({ now: '2027-01-02T17:30:00+05:30' });
    env.seed();
    const ctx = env.ctx;
    const get = p => JSON.parse(ctx.doGet({ parameter: p || {} }).getContent());
    const rows = name => env.master.getSheetByName(name).getLastRow();
    const refused = r => r && r.ok === false && r.code === 'SERVICE_HALTED' && r.halted === true && !!r.msg;

    /* ---- running: the mock sets SERVICE_STATE=LIVE ---- */
    const token = ctx.issueToken_(ctx.getUserById_('U2000'), 'dev-1');
    t.eq(env.post({ action: 'ping' }).halted, false, 'running: ping says halted=false');
    t.eq(env.post({ action: 'login', phone: '12' }).code, 'BAD_PHONE', 'running: login is reached');
    t.eq(env.post({ action: 'sync', token: 'x' }).code, 'AUTH', 'running: a bad token is judged as a bad token');
    t.eq(env.post({ action: 'nameMap', token: token }).ok, true, 'running: a valid admin session reads the register');
    t.eq(get({}).service, 'attendance-backend', 'running: doGet answers');

    /* ---- halted: nothing set, so the default compiled into the build decides ---- */
    delete env.props.SERVICE_STATE;
    t.eq(ctx.serviceHalted_(), true, 'a build with no SERVICE_STATE is halted');
    const sessions = rows('Sessions'), audits = rows('Audit');
    const fetches = env.fetches.length, mails = env.outbox.length;

    const ping = env.post({ action: 'ping' });
    t.ok(ping.ok === true && ping.halted === true, 'halted: ping still answers, and says so', JSON.stringify(ping));
    t.ok(ping.build === 'unbuilt' || /^[0-9a-f]{12}$/.test(String(ping.build)),
      'halted: ping still carries the build the deploy script verifies', JSON.stringify(ping));

    ['login', 'deviceRequest', 'diag', 'sync', 'config', 'myHistory', 'logout', 'leaveApply',
      'nameMap', 'mapDay', 'leaveList', 'correction', 'pinReset', 'userUpsert', 'importUsers',
      'health', 'myDays', 'no-such-action', ''].forEach(a => {
      const r = env.post({ action: a, phone: '9000000001', deviceId: 'dev-1', token: token });
      t.ok(refused(r), 'halted: ' + (a || '(no action)') + ' is refused', JSON.stringify(r));
    });
    t.eq(rows('Sessions'), sessions, 'halted: a refused login opens no session');
    t.eq(rows('Audit'), audits, 'halted: refusing writes nothing to the audit log');
    t.eq(env.cacheStore['lg_9000000001'], undefined, 'halted: a refused login does not even count against the rate limit');

    t.ok(get({ action: 'ping' }).halted === true, 'halted: GET ping answers, and says so');
    t.ok(refused(get({})), 'halted: the bare GET is refused', JSON.stringify(get({})));
    t.ok(refused(get({ action: 'photo', id: 'p1', token: token })), 'halted: the photo proxy is refused');

    t.eq(env.post({ action: 'login', phone: '9000000001', deviceId: 'd' }).msg, 'SERVICE NOT FOUND',
      'halted: what a refused user is told is three words');
    env.props.SERVICE_HALT_MSG = 'Closed by order no. 1.';
    t.eq(env.post({ action: 'login', phone: '9000000001', deviceId: 'd' }).msg, 'Closed by order no. 1.',
      'halted: SERVICE_HALT_MSG replaces the text of the reply');
    delete env.props.SERVICE_HALT_MSG;

    env.props.SERVICE_STATE = 'maybe';
    t.eq(ctx.serviceHalted_(), true, 'an unrecognised SERVICE_STATE falls back to the default, not to running');
    delete env.props.SERVICE_STATE;

    /* ---- halted: every time-driven job stands down ---- */
    JOBS.forEach(fn => {
      let out, threw = '';
      try { out = ctx[fn](); } catch (e) { threw = String(e); }
      t.ok(!threw, 'halted: ' + fn + ' returns without running', threw);
      if (fn === 'featureDaily') t.contains(out, 'halted', 'halted: featureDaily says why it ran nothing');
    });
    t.eq(env.fetches.length, fetches, 'halted: no job published anything');
    t.eq(env.outbox.length, mails, 'halted: no job sent any mail');
    t.eq(rows('Audit'), audits, 'halted: no job wrote to the audit log');

    /* Structural: the guard is the FIRST statement of every function a time
       trigger can call - including any trigger added after this was written. */
    const src = {};
    fs.readdirSync(BACKEND).filter(f => /\.gs$/.test(f) && f !== 'COMBINED.gs')
      .forEach(f => { src[f] = fs.readFileSync(path.join(BACKEND, f), 'utf8'); });
    const all = Object.keys(src).map(f => src[f]).join('\n');
    const targets = [];
    all.replace(/ScriptApp\.newTrigger\('([A-Za-z0-9_]+)'\)/g, (m, fn) => { if (targets.indexOf(fn) < 0) targets.push(fn); return m; });
    t.eq(targets.slice().sort(), JOBS.slice().sort(), 'the jobs tested here are exactly the ones a trigger can call');
    targets.forEach(fn => {
      const m = all.match(new RegExp('function ' + fn + '\\(\\) \\{\\r?\\n([^\\r\\n]*)'));
      t.ok(m && /^\s*if \(serviceHalted_\(\)\) return/.test(m[1]),
        fn + ' checks the halt before anything else', m ? m[1] : 'function not found');
    });

    /* ---- one switch back, and everybody signs in again ---- */
    const open = () => {
      const sh = env.master.getSheetByName('Sessions');
      const n = sh.getLastRow() - 1;
      return n < 1 ? 0 : sh.getRange(2, 6, n, 1).getValues().filter(r => String(r[0]) !== 'TRUE').length;
    };
    const auditActions = from => {
      const sh = env.master.getSheetByName('Audit');
      const n = sh.getLastRow() - from;
      return n < 1 ? [] : sh.getRange(from + 1, 3, n, 1).getValues().map(r => String(r[0]));
    };
    t.ok(open() >= 1, 'while halted, the session from before the halt is still open on the sheet', String(open()));

    const said = ctx.serviceResume();
    t.contains(said, '-> LIVE', 'serviceResume() reports what it changed');
    t.contains(said, 'sessions signed out: ', 'and how many sessions it closed');
    t.eq(env.props.SERVICE_STATE, 'LIVE', 'and sets SERVICE_STATE=LIVE');
    t.eq(open(), 0, 'resume: every session from before the halt is revoked');
    t.eq(auditActions(audits), ['SESSIONS_REVOKED_ALL', 'SERVICE_STATE'],
      'the sign-out and the resume are both audit-logged');
    t.eq(env.post({ action: 'ping' }).halted, false, 'resumed: ping says halted=false');
    t.eq(env.post({ action: 'nameMap', token: token }).code, 'REVOKED',
      'resumed: the session issued before the halt is dead, though it was cached as good');
    const fresh = ctx.issueToken_(ctx.getUserById_('U2000'), 'dev-1');
    t.eq(env.post({ action: 'nameMap', token: fresh }).ok, true, 'resumed: signing in again works');

    t.contains(ctx.serviceResume(), 'nobody signed out', 'resuming a service that is already running says so');
    t.eq(env.post({ action: 'nameMap', token: fresh }).ok, true, 'and signs nobody out');
    t.eq(auditActions(audits + 2), ['SERVICE_STATE'], 'and logs only the switch');

    ctx.serviceHalt();
    t.eq(auditActions(audits + 3), ['SESSIONS_REVOKED_ALL', 'SERVICE_STATE'], 'a halt and its sign-out are audit-logged too');
    t.ok(refused(env.post({ action: 'nameMap', token: fresh })), 'serviceHalt() shuts it again');
    t.eq(open(), 0, 'and closes every session at once');
    ctx.serviceResume();
    t.eq(env.post({ action: 'nameMap', token: fresh }).code, 'REVOKED',
      'a session from before serviceHalt() does not come back with the service');
  }
};
