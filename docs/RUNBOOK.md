# Deployment runbook

Written for a district IT officer. No programming needed — only copy-paste.
Time needed: about 2 hours the first time.

## 0. What you need before starting

- A Google account **owned by the department** (not anyone's personal Gmail —
  if that person leaves or loses the account, all attendance data and photos
  go with them). Recommended: create `wdcw.jangaon.attendance@gmail.com`,
  store the password with the technical admin and one more officer.
- A GitHub account (free) for hosting the app pages.
- The file `AWC DATA-31.07.2026.xlsx` (or newer) from the district office.
- A Windows/any PC with Python 3 installed (for the one-time data conversion).

## 1. Prepare the master data (on the PC)

1. Put the district xlsx in the `input/` folder of this project.
2. Run: `pip install openpyxl` then `python tools/import-awc.py`
3. It writes 5 files into `master-data/` plus **`ISSUES.md` — open it and
   read it.** It lists wrong phone numbers, missing GPS coordinates and vacant
   posts that the sectors should fix. Nothing in it blocks go-live.
4. Add the two console accounts as rows in `IMPORT_USERS.csv` (ids from
   U2001 so they never collide with the imported staff, which ends around
   U1161): the **technical admin** and the **Collector** — each with their
   phone, name, cadre `OTHER`, role `ADMIN`, other columns empty. Everyone
   from the register stays a plain field user; leave `supervisor_phone` in
   `IMPORT_SECTORS.csv` empty.

**These files contain real names and phone numbers. Never email them around,
never upload them anywhere, never commit them to GitHub.** The project's
`.gitignore` already blocks them.

## 2. Create the backend (Google account)

1. Sign in to the department Google account. Go to `script.google.com` →
   New project. Name it `attendance-backend`.
2. Two pastes, nothing else:
   - Open `backend/COMBINED.gs` (single-file bundle of the whole backend) →
     select all → paste into the editor's `Code.gs`, replacing its contents.
   - Project Settings → tick "Show appsscript.json manifest" → back in the
     editor open `appsscript.json` → replace its contents with
     `backend/appsscript.json`. This also auto-enables the Drive service
     (photo auto-delete) — no separate step.
   (After any later backend change, re-run `python tools/build-combined.py`
   and re-paste.)
3. Project Settings → Script properties → add `ADMIN_PHONE` (the technical
   admin's 10-digit mobile) and `ADMIN_NAME`. These stay in the project,
   never in the public code repository.
4. Save (Ctrl+S). In the toolbar function dropdown pick **`setupAll`** →
   Run; approve the permission prompts (Advanced → "Go to attendance-backend
   (unsafe)" is normal for your own unpublished script). It creates the
   ATTENDANCE_MASTER spreadsheet, the AttendancePhotos folder, the current
   month's attendance file, and the timed jobs.

## 3. Load the master data

1. Open ATTENDANCE_MASTER (link is in Drive). Create five new tabs named
   exactly: `IMPORT_PROJECTS`, `IMPORT_SECTORS`, `IMPORT_AWCS`,
   `IMPORT_USERS`, `IMPORT_SCHEDULES`.
2. Open each `master-data/IMPORT_*.csv` in Excel and copy-paste the whole
   sheet (including the header row) into the matching tab.
3. In the Apps Script editor run `importFromSheets()`. The log should say
   `projects: 3 / sectors: 27 / awcs: 695 / users: ~1190 added`.
4. Re-running it later with a corrected file is safe: it updates details but
   never touches anyone's PIN or phone binding.

## 4. Publish the web app

1. Deploy → New deployment → type **Web app**.
   - Execute as: **Me**
   - Who has access: **Anyone** (the app itself checks PINs and tokens;
     "Anyone" only means the URL is reachable — required for field phones
     that have no Google account)
2. Copy the web app URL ending in `/exec`. You will paste it in step 6.

## 5. Publish the app pages (GitHub)

1. Create a GitHub repository (e.g. `jangaon-attendance`), push this project
   to it, enable **Settings → Pages → Deploy from branch → main / root**.
2. Create a fine-grained personal access token: GitHub → Settings →
   Developer settings → Fine-grained tokens → only this repository →
   Repository permissions → **Contents: Read and write**. Set expiry 1 year
   (put a calendar reminder to renew).
3. In Apps Script → Project Settings → Script properties, add:
   - `GH_TOKEN` = the token
   - `GH_REPO` = `yourgithubname/jangaon-attendance`
4. Run `publishOrg()` once — this pushes `summary/org.json` so the console
   knows sector and AWC names.

## 6. Wire the endpoint

1. Copy `app/js/config.example.js` to `app/js/config.js`; set
   `DEMO: false` and paste the `/exec` URL.
2. Same for `console/js/config.example.js` → `console/js/config.js`.
3. Commit and push. The phone app is now at
   `https://<name>.github.io/<repo>/app/`, the console at `.../console/`.

## 7. Onboard the first 10 users (pilot sector)

1. The technical admin visits the pilot sector. On each worker's centre phone, open the app URL
   in Chrome → menu → **Add to Home screen**.
2. The worker types the centre phone number. If two names appear (teacher and
   helper share the phone) each taps their own name and sets **their own**
   4-digit PIN. The privacy notice is on that screen.
3. Mark IN together the first time: IN → photo → done. Check the mark appears
   in the console within 10 minutes.
4. Teach the two rules: *always the same phone* (it is bound to your account;
   changing phones needs the district office), and *airplane mode is fine* — the
   app says "saved on phone, will send later" and sends by itself.

## 8. Daily operations

- **Technical admin**: open console → Exceptions each afternoon; Accept/Reject
  with a reason. Fix AWCs marked "NO GPS SET" (Users & Admin → capture GPS
  standing at the centre, during field visits). Watch the staleness banner
  (green = healthy).
- **Collector**: same console login, full district view; Monthly CSV export
  for honorarium processing is on the Monthly tab.
- **Forgot PIN**: admin → Users & Admin → Reset PIN → worker sets a new
  one at next login. **New phone**: Unbind phone, then login binds the new one.
- **New console account** (Collector, Additional Collector, CDPO, supervisor):
  admin → Users & Admin → **Add a console account**. Name, 10-digit mobile,
  role; CDPO also picks a project and SUPERVISOR a sector. The officer then
  logs in with that number and sets their own PIN. ADMIN is the highest role —
  whole district, user administration, and leave sanction.
- **Leave sanction is separate from the role.** Users & Admin shows a **Leave
  approval** column for every ADMIN: *CAN APPROVE* or *WITHDRAWN*, with a
  Grant/Withdraw button. Withdrawing it removes the Approve/Reject buttons and
  refuses the action server-side (`NOT_LEAVE_APPROVER`) while leaving all other
  access intact. Nobody can withdraw their own — otherwise a district ends up
  with no one able to approve anything. Every change is audit-logged.
- **Who approved a leave** is shown on the Leaves tab, in the Leave Register's
  applications table, in the CSV export, and in the worker's own app list.
  Applications decided before this was recorded read "not recorded" and are
  never relabelled with whoever holds the post today; ones settled under the
  old auto-approval policy read "auto-approved (old policy)".
- **Leaves**: workers apply from the app menu (needs internet); applications
  auto-approve (set script property `LEAVE_AUTO_APPROVE` to `0` to require
  manual approval). Console → Leaves lists them; rejecting one returns those
  days to "not marked". Approved leave shows as ON_LEAVE on the dashboard,
  blue L in the monthly grid, and fills leaveId/leaveType in the register.
- **Holidays**: the state list lives in the `Holidays` tab (date, name);
  Sundays are automatic. Update it yearly: drop the new `holidays.xlsx` in
  `input/`, run `python tools/import-awc.py`, re-import the `IMPORT_HOLIDAYS`
  tab, run `importFromSheets`. On holidays nobody is marked LATE, the console
  says "attendance not expected", and the monthly grid greys the day.
- **Detailed register (Excel)**: in the Apps Script editor run
  **`buildRegister`** — it rebuilds a `Register` tab in the current month's
  attendance spreadsheet: one row per mark with person, sector, AWC, GPS,
  verification, photo link and timings. For an older month run it as
  `buildRegister('2026-07')` from a temporary function or keep the tab from
  month-end. File → Download → Excel for offline use.
- **Map**: console → Map shows where today's marks were actually taken. Read
  the shapes, not just the colours — a **filled circle** is a mark taken at
  that spot; a **ring** is not attendance at all. A solid ring means the app
  was opened there today; a dashed ring means the last time that person marked
  anywhere was an earlier date, printed in the popup. Anyone with no location
  of their own is simply absent from the map: no office address or centre
  point is ever substituted, so **"not on the map" never means "not at work"**.
  "No fix" means accuracy worse than 250 m — an area, not a place, and not
  evidence of anything. Hold Ctrl and scroll to zoom.
  The payload is built by the same trigger that refreshes the dashboard, so it
  is as fresh as the staleness banner says. Unlike the other summaries it is
  **not** published to the public Pages repo — it carries precise GPS of named
  staff, so it is kept in the private `MapCache` tab and served only to a
  logged-in console user, scoped to their own sectors.
  Three tabs appear in ATTENDANCE_MASTER on first run and need no maintenance:
  `Seen` (one row per person per day, pruned to 7 days each night), `LastFix`
  (last located mark per person, rebuilt nightly) and `MapCache`.
- **Verification**: console → Verification lists daily reports whose own
  numbers do not agree — children reported without the meals, eggs or rations
  to match, or a stock register that does not balance. Nobody can check 695
  photographs a day, and no software can count children in a photograph
  reliably; what the arithmetic can do is point at the twenty reports worth
  opening. **A finding is a question, not a finding of guilt** — a short day, a
  festival, a late delivery and a typing mistake all look identical. Open the
  photo, decide, and record what you saw; your name and words are stored with
  it and audit-logged. Reviews are append-only, so a verdict is never rewritten.
  Expected consumption is **learned per beneficiary group**, not per child. A
  centre feeds children, pregnant and lactating women, and other beneficiaries,
  and they do not eat the same things: Balamrutham+ goes to the women,
  Balamrutham to the children, eggs and the cooked meal to a mix. The system
  fits `used ≈ a×children + b×women + c×others` from the district's own reports,
  so a centre with many pregnant women is measured against **its own mix**. If
  the fit does not explain the district's data, nothing is flagged for that item
  — no model, no accusation. To use the real scheme entitlements instead, add a
  `Norms` tab to ATTENDANCE_MASTER with rows of `item, per_head` (`eggs, 1`);
  it overrides the fitted figures.
  The "Reporting patterns" table below the queue is about a centre over a
  month, not one report, and deliberately carries no verdict buttons.
  Built by the nightly job; run **`buildVerifyMonth`** in the editor to rebuild
  a month on demand.
- **Trigger failure emails** from Google land in the department inbox — read
  them; the capacity doc's "what breaks first" section says what to do.

## 9. Backups & leaving

- ATTENDANCE_MASTER + monthly files live in the department Drive. Once a
  quarter: File → Download → xlsx, store on the office PC.
- If the responsible officer changes: change the Google password, the GitHub
  password, and mint a fresh `GH_TOKEN`. Nothing else moves — ownership is
  the department account, which is the whole point.

## 10. Suspending and resuming the service

The district suspended the service on 2027-01-02. The backend build from that
date is **halted by default**: every request except `ping` is refused with
`SERVICE_HALTED`, and all seven time-driven jobs (`summaryTick`, `nightlyJob`,
`reaperJob`, `monthPrep`, `backupNow`, `sendDailyAttendanceEmail`,
`featureDaily`) return without doing anything. Nothing was deleted: users,
attendance rows, photographs and the installed triggers are untouched.

**What users see.** The app and the console show three words and nothing
else: `SERVICE NOT FOUND`. There is no sign-in screen, no menu and no footer
(the build tag is not on that screen either; it is still in the page source
and in `ping`). Both are locked by default and unlock only when the server
answers that the service is running, so the screen is the same with or
without a network.

**Everybody is signed out.** When an app hears `halted` it drops every
account on that phone; the console drops its session. Records a phone had
saved but not sent are kept on the phone. On the server, `serviceHalt` and
`serviceResume` revoke every session (Audit action `SESSIONS_REVOKED_ALL`), so
after a resume **every user signs in again with their PIN**. Device bindings
are not touched, so nobody needs a new phone approval.

- **Resume:** Apps Script editor -> run `serviceResume` (Maintenance.gs). It
  revokes every session, sets the script property `SERVICE_STATE=LIVE` and
  writes two Audit rows. No deploy and no app update: phones show the sign-in
  screen at their next open, and anything a phone had queued is sent after
  its owner signs in. Run the function - setting the property by hand resumes
  the service without signing anybody out.
- **Suspend again:** run `serviceHalt`. It signs everybody out at once.
- **The words on the screen** are fixed in the app and console builds. The
  script property `SERVICE_HALT_MSG` changes only the `msg` field of the
  refusal reply, which the current builds do not display.
- **Check from a terminal:** `curl -sL "<exec url>?action=ping"` answers
  `"halted":true` or `"halted":false`.
- **While suspended** the photo reaper does not run, so photographs are kept
  past the 45-day retention period, and no nightly backup is taken. Both run
  again once the service is resumed.
- **Days with no marks.** The all-time report and the daily email skip days
  on which under 10% of the roll marked, so suspended days are not counted
  there. Check the monthly views before acting on any absence dated inside
  the suspension.
- Deploying a backend build while `SERVICE_STATE` is unset halts the service.
  To make running the default again, set `SERVICE_HALTED_DEFAULT = false` in
  `backend/Util.gs`.
