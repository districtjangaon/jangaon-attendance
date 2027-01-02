/**
 * Main.gs — HTTP entry points and routing.
 *
 * All POST bodies are JSON sent as Content-Type text/plain (a CORS "simple
 * request", so the browser never preflights — Apps Script web apps cannot
 * answer OPTIONS). The session token travels in the body, never in a header.
 */

function doPost(e) {
  let req;
  try {
    req = JSON.parse(e.postData.contents);
  } catch (err) {
    return jsonOut_({ ok: false, code: 'BAD_JSON' });
  }
  try {
    const action = String(req.action || '');
    // build is the fingerprint of the sources this deployment is serving. It
    // is how the deploy script proves that EVERY endpoint the app calls was
    // rolled, not only the one named in .clasp.json — on 2026-08-30 one of the
    // two was a version behind and answered every request as if it were fine.
    // A content hash of code carries no identifier and no secret.
    if (action === 'ping') return jsonOut_({ ok: true, ts: nowIso_(), build: backendBuild_(), halted: serviceHalted_() });
    // District halt (Util.gs, serviceHalted_): nothing below this line runs -
    // no login, no sync, no console read. ping alone stays up, so a deploy can
    // still be verified and a client can learn that the service is back.
    if (serviceHalted_()) return jsonOut_(serviceHaltReply_());
    if (action === 'login') return jsonOut_(apiLogin_(req));
    if (action === 'diag') return jsonOut_(apiDiag_(req)); // DIAG_KEY-gated, read-only
    // Sits beside login for the same reason login does: a worker locked out of
    // her own phone binding has no token to present. PIN-checked inside, and
    // it shares login's per-phone rate limit and lockout.
    if (action === 'deviceRequest') return jsonOut_(apiDeviceRequest_(req));

    // Everything else requires a valid session token.
    const auth = verifyToken_(req.token);
    if (!auth.ok) return jsonOut_(auth);

    const ROUTES = {
      // field app
      sync: apiSync_,
      config: apiConfig_,
      myHistory: apiMyHistory_,
      logout: apiLogout_,
      leaveApply: apiLeaveApply_,
      myLeaves: apiMyLeaves_,
      leaveBalance: apiLeaveBalance_,
      myIssues: apiMyIssues_,
      resolveIssue: apiResolveIssue_,
      appMode: apiAppMode_,
      seenPing: apiSeenPing_,
      stockCarry: apiStockCarry_,
      centreUsers: apiCentreUsers_,
      centreLogin: apiCentreLogin_,
      // console (supervisor/cdpo/admin)
      nameMap: apiNameMap_,
      correction: apiCorrection_,
      leaveList: apiLeaveList_,
      leaveRegister: apiLeaveRegister_,
      mapDay: apiMapDay_,
      reviewFinding: apiReviewFinding_,
      reviewList: apiReviewList_,
      leaveDecide: apiLeaveDecide_,
      leaveDecideBulk: apiLeaveDecideBulk_,
      leaveDedupe: apiLeaveDedupe_,
      caseGeo: apiCaseGeo_,
      pinReset: apiPinReset_,
      deviceUnbind: apiDeviceUnbind_,
      deviceRequests: apiDeviceRequestList_,
      deviceRequestDecide: apiDeviceRequestDecide_,
      deviceRequestDecideBulk: apiDeviceRequestDecideBulk_,
      setAwcCoords: apiSetAwcCoords_,
      raiseIssue: apiRaiseIssue_,
      listIssues: apiListIssues_,
      closeIssue: apiCloseIssue_,
      // console (admin)
      userUpsert: apiUserUpsert_,
      setLeaveApprover: apiSetLeaveApprover_,
      importUsers: apiImportUsers_,
      setSchedules: apiSetSchedules_,
      testReset: apiTestReset_,
      revoke: apiRevoke_
    };
    const fn = ROUTES[action];
    if (!fn) {
      // Feature modules (Features.gs) are offered the action only after the
      // core has declined it and the token has been checked.
      const fr = featurePost_(auth, req);
      return jsonOut_(fr || { ok: false, code: 'NO_ACTION' });
    }
    return jsonOut_(fn(auth, req));
  } catch (err) {
    return jsonOut_({ ok: false, code: 'ERR', msg: String((err && err.message) || err) });
  }
}

/**
 * The fingerprint stamped into COMBINED.gs by the build. Absent when the
 * individual .gs files are loaded straight into the editor rather than built,
 * which is a legitimate way to work — so this reports 'unbuilt' rather than
 * throwing a ReferenceError at anyone who pings it.
 */
function backendBuild_() {
  try { return BACKEND_BUILD; } catch (e) { return 'unbuilt'; }
}

function doGet(e) {
  const action = (e && e.parameter && e.parameter.action) || '';
  try {
    if (action === 'ping') return jsonOut_({ ok: true, ts: nowIso_(), build: backendBuild_(), halted: serviceHalted_() });
    if (serviceHalted_()) return jsonOut_(serviceHaltReply_()); // district halt: photos too
    if (action === 'photo') return apiPhoto_(e.parameter);
    return jsonOut_({ ok: true, service: 'attendance-backend', ts: nowIso_() });
  } catch (err) {
    return jsonOut_({ ok: false, code: 'ERR', msg: String((err && err.message) || err) });
  }
}
