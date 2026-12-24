# Bulk v2 — verification

**Current build:** `sw.js` VERSION `v2.6.0` · database v3 · plan format 3 · plan
`fopip-v2`
**Automated verification:** 20 August 2026 · 308 passing, 0 failing
**Current visual/interactive verification:** pending for v2.6.0

Two lines of work were merged to reach this build. The v2.2.0–v2.4.0 changes —
demo mode, the five-section navigation, the repair tools, the version display,
the wall-clock timers, the readiness fixes and the high-rep estimate — were
verified by driving the built app in a real Chromium at 390 × 844 against
twelve rotations of generated history, and v2.4.0 was published on that
evidence. The v2.5 changes on top of it have been tested through domain,
database, rendering, wiring, failure-propagation and performance tests, but
have **not** completed a real-browser acceptance pass: the environment that
wrote them could not attach a browser controller, so claiming visual
verification for them would be false. Browser observations below are evidence
for the build they name, not for v2.6.0 as a whole.

v1 is archived at `archive/v1/` and tagged `v1.0`. It still runs and still
reads a v1 export.

---

## How to reproduce the current automated pass

```bash
npm test
```

```bash
npm run serve
```

Then either turn on **demo mode** in Settings, or open
`http://localhost:8123/dev/sample-data.html` and press **Load twelve rotations
of sample data** — they run the same generator and both write to the *demo*
database, never to the real one.

The sample data resolves every session through the same plan engine the Train
screen uses, so what it writes is what the app would have prescribed on that
rotation. It deliberately crosses three blocks, leaves the last rotation
part-finished, skips one session mid-rotation and includes two
yellow-readiness days, because those are the states that used to be reachable
only by hand.

The offline shell is switched off on `localhost` so edits are visible without a
version bump. To exercise the update path itself, open `http://localhost:8123/?sw=1`.

---

## Current automated evidence

| Suite | Tests | What it holds down |
|---|---|---|
| `calc.test.js` | 48 | The RPE table, e1RM and its confidence, rounding, prescriptions, the working-max rule and its exceptions |
| `screens.test.js` | 28 | Every screen *and every section behind a tab* on an empty database, and at both ends of every block, with no arithmetic leaking into the page |
| `db.test.js` | 27 | Migrations with backfill, idempotent writes under a real race, atomic session start and finish, cascade and soft delete |
| `progress.test.js` | 25 | Rolling averages, slopes, records, decision flags, deload triggers |
| `shell.test.js` | 20 | The offline shell covers the module graph, and the app calls the safe paths rather than merely containing them |
| `plan.test.js` | 17 | The plan file's own shape and rules |
| `plan-engine.test.js` | 16 | That all 33 × 6 rotations resolve, and what readiness does to them |
| `volume.test.js` | 15 | Fractional sets, head against whole-muscle counting, planned versus completed |
| `export.test.js` | 14 | Zip round-trip with CRC, staged validation, atomic apply, content verification |
| `analytics.test.js` | 13 | Every metric the Progress screen renders, including the four v1 defects |
| `timing.test.js` | 13 | Rest and duration from the stored tick times, and every case where they must not be reported |
| `cycle.test.js` | 12 | Rotation progress, partial and skipped positions, corrections, projection |
| `rough-estimate.test.js` | 8 | That the high-rep estimate joins the table smoothly and never poses as the real one |
| `recovery.test.js` | 7 | Soft delete, restore, the bin listing, that a cascade-deleted set is not listed apart from its session, that a set deleted alone restores without touching its session, and refusing stores it cannot recover |
| `service-worker.test.js` | 7 | The takeover rule, and that no branch can answer a module request with the shell |
| `duration.test.js` | 6 | How long a session takes with its warm-up ramps counted |
| `performance.test.js` | 6 | 200 sessions and 6,000 sets against explicit budgets |
| `timer.test.js` | 6 | That the rest timer reads correctly across a gap with no ticks delivered at all |
| `body-ui.test.js` | 4 | The Body screen's save feedback and secondary logs |
| `photos.test.js` | 4 | Orientation-independent fitting and size formatting |
| `readiness.test.js` | 4 | The four defects reachable by flagging a day part-way through a session |
| `resurrection.test.js` | 3 | That a deleted entry stays deleted when anything else is saved |
| `demo.test.js` | 2 | That the demo generator replaces rather than duplicates, and cannot reach the personal database |
| `train-ui.test.js` | 2 | Custom workouts and the grouped training actions |
| `charts.test.js` | 1 | Chart recency banding |

**308 passing, 0 failing**, about 2 s.

New v2.5 regressions include demo isolation and visibility, recoverable session
discard, custom workouts staying out of the A–F rotation, manual index sets,
collapsible Plan sections, record evidence, chart recency bands, and rejected UI
writes reaching the central error handler. The demo generator is seeded twice
through the real database layer to prove it replaces rather than duplicates
data, cannot alter the personal database, and stays read-only after boot. A
wiring audit checks every literal button, change control, text input and file
picker against a real handler.

Coverage is diagnostic rather than a release score:

```bash
node --test --experimental-test-coverage test/*.test.js
```

On 20 August it reported roughly 69% line, 75% branch and 71% function
coverage. Database, demo, cycle, plan and volume modules are around 96–100%
line coverage; DOM-heavy action modules are lower. That is exactly why the
real-device checklist below remains mandatory.

`shell.test.js` exists because two of the defects found during this pass were
not wrong code but unused code. `js/photos.js` was imported by the Body screen
and absent from the precache list, so the app would have worked everywhere
except offline. `startSessionAtomic` was written and tested and then not
called: `ensureActiveLog` wrote the log and the active pointer separately, so
five taps in one turn of the event loop opened five sessions for the same slot.
A test that only exercises a function cannot catch either.

The performance suite is the one that will catch a regression silently: it
builds 200 sessions and 6,000 sets and asserts that block comparison across
every tracked lift finishes inside 1.5 s. The v1 implementation was quadratic —
a `logs.find` inside a `sets.find` inside a loop over every point of every lift —
and at this size that is tens of millions of comparisons.

---

## Current v2.6.0 real-browser acceptance checklist

Use a narrow phone viewport and both colour schemes. Run once with demo data
and once with a fresh disposable personal database.

- Confirm the demo banner appears only in demo mode, “Back to my data” returns
  to the personal database, and changing demo data does not change personal
  data.
- Start A, log/edit/unlog a set, toggle index-set status, add and remove a set,
  swap an exercise, set grip, and finish. Reload after each save-sensitive step
  and confirm the state survived.
- Start a session accidentally, discard it, confirm it appears in Recently
  deleted, restore it, discard it again, and confirm a fresh session can start.
- Build and finish a custom workout; confirm it does not advance the A–F
  rotation or inflate planned rotation volume.
- Inspect Plan on a phone: tabs wrap without horizontal scrolling; workout and
  muscle sections open and close independently; no card is stuck open.
- Inspect Strength: lift selection needs no horizontal scroll; record evidence
  precedes the chart; weight, reps, RPE, date and e1RM are legible; block
  baseline reads as calibration, not a failed negative score. The selected
  lift must show “Prescriptions use” beside “Best eligible set this block”, and
  relative strength must appear before Programming diagnostics.
- Inspect “Is this going to plan?”: Bodyweight & waist, Strength, Strength
  relative to bodyweight and Plan completion must be distinct visible groups,
  not another layer of collapsed navigation.
- Inspect Settings: Demo stays at the top; routine Training & display begins
  open; Data & backups, Privacy & storage, Deletion & reset and About begin
  collapsed and open independently.
- Inspect Summary, measurements and Settings for clipped text, excessive blank
  space, overlapping tap targets and unwanted horizontal scroll.
- Export, delete one harmless demo entry, restore it, import the export in a
  disposable database, and run the integrity check.
- Install/update with `?sw=1`: an update must wait for approval, warn if a
  session is active, reload once, and still open offline.
- Check the console for exceptions and CSP/service-worker errors throughout.

Until this list passes, v2.6.0 is a tested release candidate, not a
published release.

---

## Historical v2.1.3 manual evidence

Each item below was checked on 19 August 2026 against v2.1.3 in the browser with
the sample database, in both colour schemes at 390 × 844. It remains useful
regression context but does not certify the later UI changes.

### The maths says what it means

- **Gain rate.** The verdict quotes the real band and says which side of it the
  rate sits on. With sample data at 0.50 kg/week in calendar week 14 it reads
  *"Gaining faster than the band. 0.50 kg/week against a 0.2–0.25 kg/week target
  for week 14"* — and, because 0.50 is inside the plan's own action thresholds
  of 0.1 and 0.6, the advice is to wait rather than to cut calories. v1 called
  the same number "on target" while printing the band it was outside.
- **Four-week change.** *"Up 6.7 kg in 5 weeks. From 118.8 on 2026-07-16 to
  125.4 on 2026-08-18."* Both ends are real index sets. v1 subtracted the value
  four points ago from the all-time best.
- **Block comparison.** Rows are first-to-last in date order and every tracked
  lift gets its own bar; the Baseline block shows −10.8 kg on the bench rather
  than converting the regression into a gain.
- **The goal is kilograms.** *"140 kg bench in 9–17 weeks"* — a range, in
  kilograms, whatever the display unit is set to.
- **Evidence is attached.** Every verdict carries its sample count, span and
  fit: *"(12 readings over 93 days, a good fit)"*.

### Charts

- Points are spaced by date, so a gap looks like a gap; month ticks sit on the
  axis.
- Every point answers a tap — verified on the estimated-1RM chart, which
  returns `2026-06-10 · rotation 4 · 107.5×1 @8 → 116.6 kg`. There is no hover
  on the device this runs on, so an SVG `<title>` would be an invisible tooltip.
- The bodyweight target is a corridor anchored at the start of the phase whose
  band it draws, not a strip painted around the latest reading.
- Volume is grouped per rotation, not per calendar week, and the
  planned-against-logged bars are counted with the same ruler on both sides.
- Records are concrete categories with dates and the set behind them, and
  bodyweight lifts say so: *"+5.0 × 10, 95.0 kg with bodyweight"*.

### Data

- **Export round-trip.** 1.7 MB zip, 8 photo files, `verifyAgainst` clean,
  `validateImport` clean.
- **Import is atomic and real.** With `measurements` deliberately emptied, the
  staged import restored all 14 rows, 1,817 sets and 26,417 bytes of image data
  in one transaction, and verification passed against the restored database.
- **Deletion is recoverable.** Deleting session D of rotation 12 removed it from
  every chart, put it in *Recently deleted*, and one tap restored it — as a
  *partial* session, not promoted to complete.
- **The bin is the only thing that destroys.** Settings → Empty the bin, behind
  two confirmations and an offered backup.

### Sessions and rotations

- **A session opens once, however fast you tap.** Five ticks fired in the same
  turn of the event loop produce one session log and five sets. Before the fix
  they produced four session logs.
- **Finishing writes a real end state.** 14 of 27 sets → `status: complete`,
  `completionRatio: 0.52`, `prescribedSets: 27`, `loggedSets: 14`, active
  pointer cleared, and the next position reported: *"Next in the rotation: F ·
  1 still to do in rotation 12."*
- **A finished rotation can be advanced from the cycle card, not only from the
  save dialog.** Completing all six offers *Start rotation 13*; taking it closes
  rotation 12 as `complete` with an end date, creates rotation 13 with the right
  block and effort mode, and moves the next session to A. Dismissing the save
  dialog no longer strands the offer.

### Training rules

- **The AMRAP cannot be faked.** Ticking the AMRAP row writes **zero** sets and
  opens the rep editor. Confirmed by counting rows in IndexedDB either side of
  the tap: 1,817 before, 1,817 after.
- **Readiness trims the session.** A red day drops session A from 26 sets to 19
  and removes the AMRAP and any hold.
- **Bodyweight lifts are never prescribed a negative plate.** Ten reps at RPE 8
  off a 122 kg pull-up max works out below 90 kg of bodyweight; the app now says
  *bodyweight only* and names the rep range as the difficulty, instead of
  prescribing −7.5 kg and writing an impossible value into the export.

### The shell

- No console errors and no CSP violations on any screen.
- The service worker serves the whole shell from one versioned cache, so a
  half-updated app is not reachable.
- **The update flow, end to end on the live site.** With v2.1.0 controlling and
  v2.1.1 published: the banner appeared, *Update now* reloaded the page once,
  the old cache was deleted, and the banner did not come back. It warns first
  if a session is open.
- **Taking over from v1.** Registered the archived v1 worker on a clean origin,
  let it take control, then registered v2.1.1: it activated without waiting,
  claimed the page and dropped the old cache. This is not a nicety — v1's
  worker answered any failed fetch with `index.html`, including a request for a
  JavaScript module, which Chrome refuses to run as `text/html`. On a device
  holding it, the app rendered its header and tab bar and nothing else, and had
  no way to say why: the module that reports errors was one of the ones that
  failed to load.
- A second tab takes the pen and the older one says so rather than racing it.

### What happens if the site goes away

Tested by taking the origin down under a running install, because the app is
served from a repository that may be made private again.

- **The site returning 404 does not unregister the worker.** Forced an update
  check against a missing `sw.js`: the check failed with a 404, and the
  registration, the active worker and all 27 cached files survived intact.
- **The origin disappearing entirely does not stop the app.** With the server
  stopped, a full reload rendered the whole app from cache — plan, rotation
  position, twelve rotations of history — and logging a set still wrote to
  IndexedDB. Every shell file is served cache-first, so the network is a
  fallback, never a requirement.
- **An evicted cache repairs itself.** Emptied the shell cache under the
  running worker: one reload put all 27 files back. Without the repair pass a
  reload only restored the 21 files the page happens to import, leaving the
  icons and the manifest missing — an app that is quietly no longer installable
  or fully offline, and that only tells you in a gym with no signal.

Nothing is ever sent anywhere. There is no account, no sync and no request to
any host but the one the app was served from. Going private stops updates
arriving; it does not touch what is already on the phone.

---

## v2.2.0 — verified by driving the app

Each of these was performed in Chromium at 390 × 844 against the built app, and
the database was read directly to confirm what actually landed.

### Demo mode cannot touch real data

- One set logged to the real database (`bulk`): 1 set, 1 session.
- Demo mode on: `bulk-demo` seeded with **69 sessions and 1,817 sets**; the
  orange band appeared in the header on every screen.
- Ticking a set in demo mode left the demo count at 1,817 and showed the
  refusal. The write is turned away inside `withTransaction`, which every write
  in the app passes through.
- The real database read **1 set, 1 session** throughout.
- Demo mode off: the real database was byte-identical to before.

### Versions

- With v2.1.3 controlling and a newer build published under it, the header read
  **`v2.1.3 → v2.2.0`** and the banner named both ends of the move.
- On a development machine, where the offline shell is off, it reads
  **not cached** rather than inventing a number.

### The site going away

Both cases, with the app already installed and the worker in control:

| | Renders | Worker | Cache | Can still log |
|---|---|---|---|---|
| **Origin answers 404** (repo made private) | yes | registered, active | 28 files intact | yes |
| **Origin unreachable** (no signal) | yes | registered, active | 28 files intact | yes |

Every tab rendered in both. **What you lose while private is updates and the
ability to install it somewhere new — not the app you already have, and not one
byte of what you logged.**

### Nothing phones home

Every network request the app made across a full pass — boot, service-worker
registration, all five sections, Settings — went to **one host, the one it was
served from**. Zero external hosts. There is no analytics, no font, no CDN, no
remote image and no telemetry, and the content-security policy would refuse one
if it were added by mistake.

### Repairs

- A session moved from 19 Aug to 11 Aug took **both its sets** with it and wrote
  one audit row.
- A finished session reopened, landed on the Train screen with its logged work
  intact, and was refused while another session was open.
- One set had five fields corrected — load, reps, RPE, exercise, note — with
  **five audit rows**, and its note then appeared in the session detail.
- Deleting that one set left it recoverable in the Bin, and the twenty-seven
  sets of a cascade-deleted session did **not** each appear there.

### Readiness, mid-session

- Rotation 11 session A with a bench set logged: a red day is **refused**, and
  the slot order is unchanged. Before this, red removed the static hold at
  index 0 and shifted every logged set onto the wrong exercise.
- Rotation 1: switching to yellow after logging keeps the logged set visible,
  writes `readiness: yellow` to the session log, and survives a reload.

## v2.3.0 — found by using it in a gym

The first real session was logged on v2.1.3 and the export read back here.
Everything below was diagnosed against those 27 sets rather than against
generated data.

### Fifteen of twenty-seven sets showed no estimate, and would not say why

Reported as "no e1RM when the added weight is 0". It is not the zero — the same
zero at twelve reps estimates fine at 132.4 kg, and the prescribed row on the
same screen is also +0 kg and shows 121.8. It is the twelve-rep limit, which is
deliberate; the silence was not. Every withheld estimate now names its reason.

### The rest timer measured how often the browser called it

`restLeft -= 1` on a one-second interval, which mobile browsers throttle to
about once a minute in the background or suspend outright. Rewritten against
`Date.now()`; six tests move the clock forward by up to a day without
delivering a single tick.

### A session reported eight hours

`startedAt` 11:14, first set 16:30. The log opens on the first thing you do and
un-ticking a set removes the set but not the log, so a tap that was undone
stamped the start five hours early. The session screen shows the span the work
actually occupied, says how far out the start is, and offers to move it.

### Verified against the real export

Imported through the app's own import path: 1 session, 27 sets, 5 settings
restored. The session screen then reported 14,746 kg moved, 340 reps, 27 sets,
6 to failure, a typical rest of 7m 28s across 22 counted gaps, and 164 minutes
of work — with the comparison section correctly saying there is nothing to
compare a first session against.

## v2.4.0 — a deleted entry was coming back

Reported as a suspicion — "I think an entry I deleted has maybe returned
automatically" — and reproduced exactly on the second attempt.

`loadEverything` filters the dated stores through `alive()`. The four save
handlers each inlined their own `getAll(...).sort(...)` and **all four had
dropped the filter**. So deleting a weigh-in put it in the bin correctly, and
then saving *any* weigh-in reloaded the store raw and brought the deleted one
back — into History, into the charts, and into every average — until the next
full reload quietly removed it again.

The database was right throughout, which is what made it hard to believe and
hard to catch: an export taken at any point looked perfectly correct.

Reproduced in Chromium against the real database: two weigh-ins, delete one
(list goes to 1), save any weigh-in (**list goes back to 2**), reload (back to
1). After the fix it stays at 1, and the row is still in the bin and still
restorable. The cause was duplication, so the fix is one shared `reloadDated`
rather than a fourth copy of the filter.

## v2.30.0 — the log was gone and nothing said so

1057 tests, 0 failing. Then driven in a real Chromium at 360 × 740, light and
dark, with the project's own invented history (69 workouts, 1,814 sets):

- **Deleted on disk between two starts.** The app asked instead of opening
  empty. "Put it back" restored every store row for row, pictures aside.
- **Deleted under the open page, three sets into a workout.** Noticed within a
  second, the last set was in the copy, and the workout went on in the same
  session. Chrome closes the connection *before* it has finished deleting, and
  refuses to open the database until then. The first version of the check asked
  once, got no answer and carried on. It asks again now, and the pretend
  database in the tests behaves the same way.
- **Start empty, train once, add the older copy.** The one workout did not
  replace the copy with 69. Afterwards there were 70, and rotation 1 of the new
  log had moved behind the last one of the old.
- **The file from that phone, brought into one with three other workouts.** 73
  workouts, integrity check clean. The same file again: nothing to add.
- **Working maxes without a time stopped every import**, found by doing the
  above with the sample data. A test now takes every field out of every store in
  turn, and a file that still cannot be added can be restored.
- **An update from v2.29.0 through the service worker** asked nothing, made the
  first copy by itself, and started offline.
- Also: no room for a copy, a database that cannot be opened, demo mode, and
  "Erase everything", after which the next start asks nothing.

Then three testers who had not written it tried to break it, one of them with a
disk so small that Chrome cleaned up by itself. What they found, and what is
different since:

- **Chrome deletes the service worker together with the log.** The page took that
  for an update and loaded itself again, and the sets since the last copy were
  only in that page. It stays open now, and puts the worker back.
- **One mistyped number made every later backup useless.** 75 hours of sleep were
  stored without a question, and the import refused the whole file for them. An
  odd number is named now and does not stop a restore. Every file is read back
  when it is made, and one that this app would refuse does not count.
- **"Start empty", "Delete that copy" and "Replace everything" trusted a
  download.** Refused by the browser, it was the end of that log. Where the file
  is all that is left, they wait now until he has seen it.
- **"Session 3 was deleted" could mean another session 3.** After a restore the
  numbers start again. A deletion now says which record it was about.
- **A second open page undid "Erase everything".** It found the log gone and wrote
  its own back into the second copy.
- **A full phone was told "QuotaExceededError".** The words say what to do now.
- **Every set took longer with every weigh-in.** The averages were worked out
  again for each row on the screen. Not new, and noticed because it was measured.

Then four more, on the build with those repairs. One let a program tap at random
on the pretend phone and looked for every logged number after each step, one went
from version to version and back, one read the code, and one used it like its
owner, also on a disk without a free byte. What is different since:

- **Emptying the bin could destroy a set that was in the log.** The screen still
  had the bin from before that set was logged again. It is read from the database
  now, at that moment.
- **"Restore from a file" was the end of what only the copy had:** a niggle, a new
  max, a corrected set. That copy is set aside and offered on Train.
- **An exercise of his own, added seconds before the loss, kept Bulk from
  starting.** It comes back with its name.
- **Adding a backup during a workout could change that workout.** It got another
  plan, or a rotation in which the session has other exercises, and a set he had
  done stood under one of those. Adding waits now until the workout is finished,
  unless the backup already has the end of it.
- **A backup that took him long to find was ignored,** because the screen had
  been drawn again in the meantime.
- **On a phone without a free byte he read Chrome's words,** or "Close Bulk", which
  can cost the second copy as well. Now making room comes first.
- **The offline part was put back once, or not at all without a signal.** It is
  tried again when there is one.
- **The older versions cannot read the new files.** See "Going back from v2.30.0"
  in `PUBLISHING.md`.

One more went through those repairs, and two of them had faults of their own. A
backup in which the open workout was finished had to wait for it too, and whoever
discarded the workout then had it in the bin. And after a loss with pictures an
older copy was offered that had nothing new in it. Both are repaired.

A really full disk was tried again after that: Chrome deleted four logs out of
five during a workout, all four came back with every confirmed set, and the one
with a bookmark was not touched.

What that cannot show: whether Chrome on the phone says yes to protecting the
log, and what an app does with the file it is sent. Both were answered by the
test.

**If Chrome is killed within about a minute after a clean-up,** the sets of that
minute are lost. It writes localStorage to the disk only that often. Its source
says that Chrome on Android also writes it when the app is left or the screen goes
off. That was not seen on a phone.

**What the random taps still find.** When the phone's clock is set back by hours, a
deletion can count as older than the change before it. And when Chrome allows no
second copy at all, a workout in the bin comes back without its sets.

## Known limits

**The second copy is in the same browser.** It survives Chrome's clean-up. It
does not survive a lost phone, "Clear browsing data" or removing the app with
its data, and Chrome can lose it when it starts on a phone without a free byte.
The files and "Send a copy" are for that.

**The sample data is not real training.** Loads follow the plan's own
prescriptions with a fixed growth rate and no bad days, so the trend lines are
tidier than a real log will ever be. It is there to exercise the code, not to
demonstrate a result.

**The launcher icon is not the app's to change.** Android bakes it into the
installed app, so an icon change reaches the home screen only when the app is
reinstalled, or whenever Chrome next decides to regenerate it. The filenames
carry a version so the browser has something to notice; nothing in the page can
force it.

**Photo decoding depends on the browser.** An iPhone HEIC that Chrome cannot
decode is reported as a readable error rather than silently skipped, but it is
still not imported. Sharing it as JPEG works.

**`frame-ancestors` is not set.** It cannot be delivered from a meta tag, and
GitHub Pages does not let you add response headers. Everything else in the
policy is enforced.

**One tab is advisory.** The database is safe regardless — `logicalKey` and
`operationId` are unique indexes, so nothing can be written twice. What the tab
lock adds is the warning, and it needs `BroadcastChannel`.
