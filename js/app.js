/**
 * app.js — bootstrap, state, routing and every write to the database.
 *
 * The screens are pure-ish: they render from state and raise actions. Anything
 * that touches storage happens here, in one place, so there is exactly one path
 * a set can take from the screen into IndexedDB.
 */

import {
  openDatabase,
  blockWrites,
  allowWrites,
  readSettings,
  writeSetting,
  getAll,
  put,
  remove,
  withTransaction,
  request,
  alive,
  putSetIdempotent,
  startSessionAtomic,
  finishSessionAtomic,
  patchSessionLog,
  softDeleteSession,
  restoreSession,
  logicalSetKey,
  softDeleteRow,
  restoreRow,
  editDatedRow,
  deletedRecords,
  deleteSessionCascade,
  claimSingleTab,
  parseStoreKey,
  snapshot,
  countAll,
  onCommit,
  confirmWorkingMax,
  requestPersistentStorage,
  storageEstimate,
  checkIntegrity,
  ALL_STORES,
  FORMAT_VERSION,
} from './db.js';
import { prescribedSetCount, sortLogsByDate } from './progress.js';
import { systemLoad, attemptMaxEffect, maxBeforeAttempt } from './calc.js';
import { checkWorkingMax } from './plausibility.js';
import { personalBestBefore, bodyweightOn, correctionFor } from './analytics.js';
import { localDate, localDateOf, nowISO, timeZone, utcOffsetMinutes, daysBetween } from './dates.js';
import {
  blockFor,
  effortModeFor,
  resolveSession,
  toDisplaySession,
  assertPlansValid,
  withCustomExercises,
  customExerciseId,
} from './plan.js';
import {
  newCycle,
  cycleProgress,
  nextSession,
  blockBoundary,
  completionRatio,
  sessionStatusFor,
  projectedFinish,
  planCorrection,
} from './cycle.js';
import {
  buildExport,
  parseImport,
  validateImport,
  applyImport,
  verifyAgainst,
  withoutPhotoBytes,
  withoutStraySets,
} from './export.js';
import { combine, intoBin } from './merge.js';
import { writeCopy, readCopy, describeCopy, keepCopy, dropCopy, countsIn, isEmptyLog, isThere } from './safety-copy.js';
import {
  backupName,
  backupStamp,
  withStamp,
  buildBackup,
  buildSendCopy,
  canBeRestored,
  isFullBackup,
  fileDueAfterWeighIn,
  sendDue,
  backupStatus,
  backupFacts,
  spokenTime,
  whatIsIn,
} from './backup.js';
import {
  escape,
  fmtLoad,
  fmtNum,
  flag,
  deviceIsolationNote,
  openSheet,
  closeSheet,
  sheetIsOpen,
  setSheetHooks,
  stopRest,
  toggleTimer,
  resetTimer,
  openTimerPanel,
  expandTimer,
  setTimerView,
  setCountdown,
  adjustRest,
  setTimerMode,
  setNotify,
  wireTimerDrag,
  fromDisplay,
  toDisplay,
  parseNumber,
} from './ui/components.js';
import * as train from './ui/train.js';
import * as body from './ui/body.js';
import * as progress from './ui/progress.js';
import * as plan from './ui/plan.js';
import * as settings from './ui/settings.js';
import * as history from './ui/history.js';
import * as calculator from './ui/calculator.js';
import * as backups from './ui/backups.js';
import { releaseAllImageUrls } from './photos.js';
import { demoModeOn, setDemoMode, openDemoDatabase, seedDemoData, DEMO_ROTATIONS } from './demo.js';
import { DEFAULT_PLAN_ID, PLAN_FILES, belongsTo, planIdOf, cycleSettingKeys, withSharedLibrary } from './plans.js';
import { LIBRARY_URL, withExerciseLibrary } from './library.js';

const TABS = { train: 'Bulk', body: 'Body', prog: 'Progress', plan: 'Plan', log: 'Log', set: 'Settings' };

/** The bottom sections, in order. Settings is reached from the gear. */
const BOTTOM_TABS = ['train', 'body', 'prog', 'plan', 'log'];

const state = {
  db: null,
  plan: null,
  // Every plan the app can run, by id, each with the exercises you added merged
  // in. `plan` is whichever of these is active.
  plans: {},
  activePlanId: DEFAULT_PLAN_ID,
  maxHistory: [],
  settings: { unit: 'kg', increment: 2.5, bodyweight: 90, barKg: 20 },
  storage: { supported: false, persisted: false },
  integrity: null,
  buildVersion: null,
  updateVersion: null,
  shellReport: null,
  demo: false,

  // The copies of the log, and what is to be said about them. `question` is on
  // screen instead of the app while the log is empty and nobody knows why.
  question: null,
  copies: { latest: null, kept: null },
  copyProblem: null,
  savingFile: false,
  fileNote: '',
  backupLine: null,
  backupFacts: null,
  sendDue: null,
  askToProtectAgain: false,

  logs: [],
  sets: [],
  cycles: [],
  cycle: null,
  cycleProgress: null,
  next: null,
  boundary: null,
  effortMode: null,
  projection: null,
  readiness: 'normal',
  daily: [],
  measurements: [],
  niggles: [],
  media: [],
  maxes: new Map(),
  lastByExercise: new Map(),
  todayISO: null,

  tab: 'train',
  trainSessionId: null,
  position: { nextSessionId: null, sessionsDone: 0, lastSessionId: null },
  block: { idx: 0, label: '0', startedISO: null },
  blockProgress: { blockDone: 0, sessionTarget: 0, readyForReview: false },
  calibration: false,

  activeLog: null,
  loggedSets: new Map(),
  exOpen: new Set(['0']),
  cleared: new Set(),
  grips: {},
  deviations: { swaps: {}, extras: [], addedSets: {}, exerciseNotes: {}, phaseSwaps: {} },
  // Slots where you have already been told a swap will displace logged sets.
  swapConfirmed: new Set(),
  draft: { note: '', bodyweight: '', sessionRpe: '' },
  sheetCtx: null,

  // Body screen
  bodyDraft: { dateISO: null },
  auditLog: [],
  shut: new Set(),
  pendingSave: null,

  // Progress and Plan
  progressLift: 'benchComp',
  progressSection: null,
  historyFilter: 'all',
  planSection: null,
  tipOpen: null,
  exerciseSearch: '',
  planProgress: { sessionsDone: 0, daysElapsed: null, calendarWeek: 1, pace: null },
};

/* ═══════════════════════════════════════════════════════════════════════
   Loading
   ═══════════════════════════════════════════════════════════════════════ */

// Civil dates come from the device's own calendar. v1 used toISOString, which
// is UTC: anything logged after local midnight was filed under the previous day.
const todayISO = () => localDate();

async function loadEverything() {
  state.todayISO = todayISO();

  // Deleted rows are filtered out here, once, so no screen has to remember to
  // do it. They are kept in `state.deleted` for the recovery centre — a delete
  // in this app takes a record out of the way, not out of existence.
  const byDate = (a, b) => a.dateISO.localeCompare(b.dateISO);
  state.logs = sortLogsByDate(alive(await getAll(state.db, 'sessionLogs')));
  state.sets = alive(await getAll(state.db, 'sets'));
  state.daily = alive(await getAll(state.db, 'daily')).sort(byDate);
  state.measurements = alive(await getAll(state.db, 'measurements')).sort(byDate);
  state.niggles = alive(await getAll(state.db, 'niggles')).sort(byDate);
  state.media = alive(await getAll(state.db, 'media')).sort(byDate);
  state.maxes = new Map((await getAll(state.db, 'maxes')).map((m) => [m.exerciseId, m]));
  // Kept in state so the Log can show what a replacement replaced. A weigh-in
  // written over is not visible anywhere else — that is exactly how a day of
  // tape readings went missing with only a photograph left of them.
  state.auditLog = await getAll(state.db, 'auditLog');
  state.deleted = await deletedRecords(state.db);

  state.maxHistory = await getAll(state.db, 'maxHistory');

  /*
   * Only this plan's cycles and sessions decide where this plan is.
   *
   * Both plans letter their sessions from A, so without this an "A" trained
   * under one plan would complete position A of the other. Records written
   * before plans were tagged belong to the original plan — see plans.js.
   */
  const planId = state.plan.meta.id;
  state.cycles = alive(await getAll(state.db, 'cycles'))
    .filter((cycle) => belongsTo(cycle, planId))
    .sort((a, b) => a.sequence - b.sequence);
  const finished = state.logs.filter((log) => log.endedAt && belongsTo(log, planId));
  const plannedFinished = finished.filter((log) => state.plan.meta.rotationOrder.includes(log.rotationPosition));

  // ── where the plan actually is ──
  const stored = await readSettings(state.db);
  const keys = cycleSettingKeys(planId);
  const sequence = Math.min(Math.max(1, Number(stored[keys.sequence] ?? 1)), state.plan.meta.rotations);
  state.cycle =
    state.cycles.find((c) => c.sequence === sequence) ||
    newCycle(state.plan, {
      sequence,
      startedAtISO: stored[keys.startedAtISO] ?? null,
      localStartDate: stored[keys.startedDate] ?? null,
    });

  state.cycleProgress = cycleProgress(state.plan, state.cycle, plannedFinished);
  state.next = nextSession(state.plan, state.cycle, plannedFinished);
  state.boundary = blockBoundary(state.plan, state.cycle);

  const block = blockFor(state.plan, state.cycle.sequence);
  state.block = { idx: block.id, label: String(block.id), name: block.name, ...block };
  state.effortMode = effortModeFor(state.plan, state.cycle.sequence);

  // Kept in the shape the screens already read, so the engine change does not
  // ripple through every view at once.
  state.position = {
    nextSessionId: state.next.position,
    sessionsDone: plannedFinished.length,
    lastSessionId: plannedFinished.length ? plannedFinished[plannedFinished.length - 1].rotationPosition ?? null : null,
  };
  state.blockProgress = {
    blockDone: state.cycleProgress.complete,
    sessionTarget: state.plan.meta.rotationOrder.length,
    readyForReview: state.cycleProgress.finished && state.boundary.atBoundary,
    daysElapsed: state.cycle.localStartDate ? daysBetween(state.cycle.localStartDate, state.todayISO) : null,
  };

  const firstLogged = plannedFinished.length
    ? (plannedFinished[0].localDate || plannedFinished[0].dateISO || '').slice(0, 10)
    : null;
  state.planProgress = {
    sessionsDone: plannedFinished.length,
    cyclesDone: Math.max(0, state.cycle.sequence - 1) + (state.cycleProgress.finished ? 1 : 0),
    daysElapsed: firstLogged ? daysBetween(firstLogged, state.todayISO) : null,
    calendarWeek: firstLogged ? Math.floor(Math.max(0, daysBetween(firstLogged, state.todayISO)) / 7) + 1 : 1,
    pace: null,
  };
  // Cleared first: it is only set when there is a pace to project from, and a
  // projection left over from the plan you just switched away from would
  // describe the wrong plan.
  state.projection = null;
  if (state.planProgress.daysElapsed > 0) {
    state.planProgress.pace = plannedFinished.length / (state.planProgress.daysElapsed / 7);
    state.projection = projectedFinish(state.plan, {
      cyclesDone: state.planProgress.cyclesDone,
      daysElapsed: state.planProgress.daysElapsed,
    });
  }

  state.calibration = false;

  buildHistory();
}

/** Most recent previous sets per exercise — the prefill and the "last time" line. */
function buildHistory() {
  const byLog = new Map(state.logs.map((log) => [log.id, log]));
  const latest = new Map();

  for (const set of state.sets) {
    if (state.activeLog && set.sessionLogId === state.activeLog.id) continue;
    const log = byLog.get(set.sessionLogId);
    if (!log) continue;
    const entry = latest.get(set.exerciseId);
    if (!entry || log.dateISO > entry.dateISO) {
      latest.set(set.exerciseId, {
        dateISO: log.dateISO,
        logId: log.id,
        sessionId: log.sessionId,
        planId: planIdOf(log),
        sets: [set],
      });
    } else if (log.id === entry.logId) {
      entry.sets.push(set);
    }
  }

  for (const entry of latest.values()) {
    entry.sets.sort((a, b) => (a.setIndex ?? 0) - (b.setIndex ?? 0));
    entry.note = entry.sets.map((s) => s.note).find(Boolean) || null;
  }

  /*
   * An exercise split in two inherits the history of the one it came from,
   * until it has some of its own.
   *
   * "Cable pronation / supination" was one exercise and is now two, and every
   * set ever logged is filed under the old id. Rewriting those sets to pick a
   * half would be inventing a fact the record does not contain — a logged set
   * says what was lifted, not which direction. So nothing is rewritten: the old
   * sets keep their own exercise and their own name in the Log, and the two new
   * halves read the parent's last session as their starting point.
   *
   * The moment a half has a session of its own, the inheritance stops and it
   * carries its own history from there.
   */
  for (const [id, exercise] of Object.entries(state.plan.exercises)) {
    if (!exercise.splitFrom || latest.has(id)) continue;
    const parent = latest.get(exercise.splitFrom);
    if (parent) latest.set(id, { ...parent, inheritedFrom: exercise.splitFrom });
  }

  state.lastByExercise = latest;
}

/**
 * An exercise in the open workout that this app does not have gets the name its
 * id was made from.
 *
 * He added it, and the log came back from a copy that was made a few seconds
 * before. The workout could not be drawn then, and that stopped the whole app,
 * at every start: his log was there and he could not get at it.
 */
function nameUnknownExercises() {
  const { swaps, extras } = state.deviations;
  const unknown = [...Object.values(swaps ?? {}), ...(extras ?? []).map(({ ex }) => ex)].filter((id) => id && !state.plan.exercises[id]);
  if (!unknown.length) return;
  const named = unknown.map((id) => ({ id, name: id.replace(/^custom-/, '').replaceAll('-', ' ') }));
  state.plan = state.plans[state.plan.meta.id] = withCustomExercises(state.plan, named);
}

/** Rebuilds the in-progress session from storage, so a reload loses nothing. */
async function restoreActiveSession() {
  const settings = await readSettings(state.db);
  const activeId = settings.activeSessionLogId ?? null;
  const active = activeId != null ? state.logs.find((log) => log.id === activeId) : null;

  if (!active) {
    state.activeLog = null;
    state.trainSessionId = state.trainSessionId || state.position.nextSessionId || state.plan.meta.rotationOrder[0];
    return;
  }

  /*
   * An open session belongs to the plan it was started under, and its sets are
   * stored against that plan's slots. If the active plan is somehow a different
   * one — a backup restored from before a switch — the session wins, because
   * showing its sets against another plan's exercises would misfile them.
   */
  const ownPlan = planIdOf(active);
  if (ownPlan !== state.plan.meta.id && state.plans[ownPlan]) {
    state.activePlanId = ownPlan;
    state.plan = state.plans[ownPlan];
    await writeSetting(state.db, 'activePlanId', ownPlan);
    await loadEverything();
  }

  state.activeLog = active;
  state.trainSessionId = active.sessionId;
  // Restored from the log, not reset to normal. A session opened on a yellow
  // day used to un-trim itself the moment the app was reopened.
  state.readiness = active.readiness || 'normal';
  state.deviations = active.deviations || { swaps: {}, extras: [], addedSets: {}, exerciseNotes: {}, phaseSwaps: {} };
  nameUnknownExercises();
  state.grips = active.grips || {};
  // Stored values are kilograms; the draft is labelled with the display unit.
  // v1 copied the raw kg straight into a field labelled lb, so a 90 kg session
  // reopened as "90 lb" and finishing converted it again to 40.8 kg.
  state.draft = {
    note: active.note || '',
    bodyweight:
      active.bodyweight == null ? '' : String(Math.round(toDisplay(active.bodyweight, state.settings.unit) * 10) / 10),
    sessionRpe: active.sessionRpe == null ? '' : String(active.sessionRpe),
  };

  state.loggedSets = train.loggedSetsFor(state.sets, active.id);
  for (const key of state.loggedSets.keys()) state.exOpen.add(key.split(':')[0]);
}

/**
 * Re-read the open session after something else changed its records.
 *
 * Correcting, deleting or restoring a set in the Log, or moving the session to
 * another rotation, reloaded the stores and left the Train screen holding the
 * old log and the old sets: a set deleted in the Log stayed ticked, a restored
 * one stayed unticked, Finish counted from the stale map, and the next draft
 * save wrote the stale log back over the move.
 */
function rebuildActiveSession() {
  if (!state.activeLog) return;
  const stored = state.logs.find((log) => log.id === state.activeLog.id);
  if (!stored) return;
  state.activeLog = stored;
  state.loggedSets = train.loggedSetsFor(state.sets, stored.id);
}

/**
 * Re-read one dated store after writing to it.
 *
 * Every one of these used to inline its own `getAll(...).sort(...)`, and all
 * four had drifted from the one in `loadEverything` by dropping the `alive()`
 * filter. So deleting a weigh-in put it in the bin correctly, and then saving
 * *any* weigh-in reloaded the store raw and brought the deleted one back — into
 * History, into the charts, and into the averages — until the next full reload
 * quietly removed it again. The database was right the whole time; only what
 * the app was holding was wrong, which is the hardest kind of wrong to notice.
 *
 * The fix is not the filter. The fix is that there is one of these now, so it
 * cannot be applied in one place and forgotten in another.
 */
async function reloadDated(store) {
  const rows = alive(await getAll(state.db, store)).sort((a, b) => a.dateISO.localeCompare(b.dateISO));
  state[store] = rows;
  // The bin has to be re-read too: saving over a soft-deleted row at the same
  // date replaces it, and the recovery list would go on offering it back.
  state.deleted = await deletedRecords(state.db);
  // And the audit log, because a save may have just recorded the values it
  // replaced, and the Log shows them from here.
  state.auditLog = await getAll(state.db, 'auditLog');
  buildHistory();
  render();
}

/* ═══════════════════════════════════════════════════════════════════════
   Writes
   ═══════════════════════════════════════════════════════════════════════ */

/*
 * Two ticks in quick succession both find `state.activeLog` empty, because
 * neither has finished writing yet. Holding the in-flight promise means the
 * second one waits for the first rather than starting a second session.
 */
let startingSession = null;

/**
 * The session log is created by the first thing you actually do, not by looking.
 *
 * Through `startSessionAtomic`, which checks the active pointer and the
 * operation id inside the same transaction as the write. v1 wrote the log and
 * the pointer separately, so a fast run of taps could open four sessions for
 * the same slot — the guarantee existed and was tested, and the app was not
 * calling it.
 */
async function ensureActiveLog() {
  if (state.activeLog) return state.activeLog;
  if (startingSession) return startingSession;

  /*
   * The same question the Start button asks, asked here because this is where
   * every session is opened — the first tick, a swap, an added exercise. Only
   * Start used to ask, so one tick on a finished rotation filed a second A
   * into it. Asked, never refused: the answer is recorded and the session
   * starts where it says.
   */
  const question = train.startQuestion(state);
  if (question && !train.isAnswered(state, question)) throw new train.NeedsAnswer(question);
  const answer = question ? state.startAnswer : null;
  const intoPrevious = answer?.choice === 'previous' && question.previous;
  const cycle = intoPrevious ? state.cycles.find((c) => c.id === question.previous.cycleId) || state.cycle : state.cycle;

  // Stable for this one start attempt, but never reused for a later legitimate
  // restart of the same workout. The active-pointer transaction and
  // `startingSession` prevent double opens; a date-level key incorrectly
  // resurrected a discarded session when the user tried again that day.
  const nonce = globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const operationId = `start:${cycle.id}:${state.trainSessionId}:${nonce}`;

  startingSession = (async () => {
    const { log } = await startSessionAtomic(
      state.db,
      {
        dateISO: todayISO(),
        localDate: todayISO(),
        timeZone: timeZone(),
        startedAt: nowISO(),
        endedAt: null,
        sessionId: state.trainSessionId,
        // Which plan this was trained under. Both plans letter their sessions
        // from A, and this is what stops one plan's A completing the other's.
        planId: state.plan.meta.id,
        // Null for the blank custom session AND for a saved custom workout:
        // neither carries a rotation position, so neither can satisfy, advance
        // or inflate A–F. `cycleProgress` filters on exactly this.
        rotationPosition: train.isOutsideRotation(state) ? null : state.trainSessionId,
        cycleId: cycle.id,
        cycleSequence: cycle.sequence,
        blockId: blockFor(state.plan, cycle.sequence)?.id ?? state.block.idx,
        effortMode: effortModeFor(state.plan, cycle.sequence),
        // Started after being told it was a second one in this rotation, or not
        // the rotation's first letter, and trained here anyway.
        outOfOrder: answer?.choice === 'anyway',
        readiness: state.readiness || 'normal',
        // Real until said otherwise: a session logged as it happens is the
        // normal case, and the switch beside Finish is for the times it is not.
        timingReliable: true,
        rotationIndex: train.isOutsideRotation(state)
          ? null
          : state.plan.meta.rotationOrder.indexOf(state.trainSessionId),
        bodyweight: null,
        sessionRpe: null,
        note: null,
        isPartial: false,
        deviations: state.deviations,
        grips: state.grips,
      },
      { operationId }
    );

    state.logs = sortLogsByDate(alive(await getAll(state.db, 'sessionLogs')));
    state.activeLog = state.logs.find((row) => row.id === log.id) || log;
    return state.activeLog;
  })();

  try {
    return await startingSession;
  } finally {
    startingSession = null;
  }
}

async function saveSet(slotIndex, setIndex, values) {
  /*
   * A new set for a session that was left open — another day, or hours after
   * its last set — is asked about first. Restoring yesterday's open log and
   * appending to it filed today's sets under yesterday's date, silently.
   * Correcting a set already in it is not appending, and is not asked about.
   */
  if (state.activeLog && !state.loggedSets.has(`${slotIndex}:${setIndex}`) && state.staleAnswered !== state.activeLog.id) {
    const stale = train.staleSession(state.activeLog, [...state.loggedSets.values()], nowISO());
    if (stale) throw new train.NeedsAnswer(stale);
  }
  const log = await ensureActiveLog();
  const slot = train.slotsFor(state)[slotIndex];
  const key = `${slotIndex}:${setIndex}`;
  const existing = state.loggedSets.get(key);
  // An edit keeps the time the set was logged and records when it was changed.
  const stamps = train.setStamps(existing, nowISO());

  const record = {
    ...(existing ? { id: existing.id } : {}),
    sessionLogId: log.id,
    logicalKey: logicalSetKey(log.id, slotIndex, setIndex),
    exerciseId: slot.ex,
    slotIndex,
    setIndex,
    load: values.load ?? null,
    reps: values.reps ?? null,
    rpe: values.rpe ?? null,
    rir: values.rpe == null ? null : Math.max(0, 10 - values.rpe),
    toFailure: !!values.toFailure,
    isAmrap: !!values.isAmrap,
    // Shipped in v2.21.0 as a button that set a field nothing stored, so the
    // flag was gone the moment the sheet closed. It is the whole point of the
    // set — a ground-out rep that cannot claim a record — so it is stored.
    formBreakdown: !!values.formBreakdown,
    // 'made' | 'missed' | null, on the weekly attempt only. A made attempt is
    // the strongest evidence the app ever sees: a weight you actually pressed.
    attemptResult: values.attemptResult ?? null,
    // The plan supplies the default, but the logger can deliberately promote
    // or demote this individual set when it is the best evidence from the day.
    isIndexSet: values.isIndexSet == null ? !!slot.idx : !!values.isIndexSet,
    isMyoRep: !!values.isMyoRep,
    velocity: values.velocity ?? null,
    note: values.note ?? null,
    wasPrescribed: !!values.wasPrescribed,
    prescribedLoad: values.prescribedLoad ?? null,
    timestampISO: stamps.timestampISO,
    editedAtISO: stamps.editedAtISO,
    localDate: existing?.localDate ?? todayISO(),
    // These describe `timestampISO`, so they stay with it.
    timeZone: existing?.timeZone ?? timeZone(),
    utcOffsetMinutes: existing?.utcOffsetMinutes ?? utcOffsetMinutes(),
    /*
     * The one-tap path sends the grip the row is DISPLAYING, which on an
     * untouched slot is the exercise's default rather than an entry in
     * `state.grips`. Reading only the map stored null for exactly those sets —
     * the same defect the one-tap comment says it fixed, fixed for pauseStyle
     * and missed for this one, so analytics still mixed incomparable grips.
     */
    gripWidth: values.gripWidth ?? state.grips[`${state.trainSessionId}-${slotIndex}`] ?? null,
    // Stored per set: without it, a pull-up log stops being interpretable the
    // moment your bodyweight changes. His weigh-ins, not the Settings figure —
    // that stayed at 90 kg on every set while he went from 86 to 93.
    bodyweightUsed: state.plan.exercises[slot.ex].bodyweightLoaded ? bodyweightOn(state.daily, todayISO(), state.settings.bodyweight) : null,
    variantUsed: slot.swappedFrom ? slot.ex : null,
    // Taken as sent when the caller says anything about it, null included: the
    // editor's pause buttons toggle off, and `??` would have kept the old value.
    pauseStyle: 'pauseStyle' in values ? values.pauseStyle ?? null : existing?.pauseStyle ?? null,
  };

  // Was this a record? Ask BEFORE the set is stored, or it beats itself.
  const beaten = personalBestBefore(record, state.sets, { exercises: state.plan.exercises, logs: state.logs });

  // Idempotent: a double tap, or a retried save, resolves to one row because
  // the logical key is a unique index rather than a convention.
  const { set: written, displaced } = await putSetIdempotent(state.db, record, {
    operationId: values.operationId ?? `${record.logicalKey}-${stamps.stamp}`,
  });
  state.loggedSets.set(key, written);
  // `alive` is not optional here. Reloading the raw store puts every set you
  // have ever deleted back into the charts, the volume count and the records
  // until the next full reload quietly removes them again — the same defect
  // that was fixed for the dated stores and missed here.
  state.sets = alive(await getAll(state.db, 'sets'));
  // Logging a set again takes it out of the bin, and a swap puts one in. The bin
  // of a moment ago still had it, and emptying that destroyed a set he had done.
  if (displaced || state.deleted.some(({ store, id }) => store === 'sets' && id === written.id)) {
    state.deleted = await deletedRecords(state.db);
  }

  const asked = await applyAttemptMax(existing, written);

  render();

  // A question about the working max outranks the celebration: an implausible
  // attempt is far more likely a typo than a record. The record itself is
  // reported, not shown from here: opening the sheet at the end of a save put
  // it under whoever called, and the set editor closed "the sheet" straight
  // afterwards — the record sheet — so a record logged in the editor was never
  // seen. The caller celebrates once its own sheet is out of the way.
  return { set: written, beaten: asked === 'asked' ? null : beaten };
}

/**
 * What a change to an attempt set does to the working max.
 *
 * A made attempt writes the working max, because the button that marks it
 * made is the confirmation — a measured single is better evidence than any
 * estimate the app can compute, and every prescription in the plan, the five
 * bench variations included, is derived from this one number. It is not
 * gated on being higher: if a lower single is what he actually pressed, that
 * is what is true.
 *
 * Three things it did not do. It wrote on every save of a made set, so
 * editing the note appended another history row. It had no sanity check, so
 * 1325 for 132.5 became the max for every bench load. And nothing undid it:
 * un-marking the attempt or deleting the set left its max in place. Now it
 * writes only when the attempt becomes made or its load changes, asks first
 * when the new max is far from the current one, and restores the previous
 * max — through the append-only history, so the undo is itself recorded —
 * when the attempt is un-made or deleted.
 */
async function applyAttemptMax(before, after) {
  const effect = attemptMaxEffect(before, after);
  if (effect === 'write') return writeAttemptMax(after);
  if (effect === 'revert') return revertAttemptMax(before);
  return 'none';
}

async function writeAttemptMax(set, { confirmed = false } = {}) {
  const workingMax = systemLoad(set.load, set.bodyweightUsed || 0);
  const exercise = state.plan.exercises[set.exerciseId];
  if (!confirmed) {
    const unit = state.settings.unit;
    const current = train.workingMaxInfo(state, set.exerciseId)?.value ?? null;
    const check = checkWorkingMax(workingMax, current, {
      name: exercise?.name?.split(' (')[0] || 'this lift',
      fmt: (kg) => `${Math.round(toDisplay(kg, unit) * 10) / 10} ${unit}`,
    });
    if (!check.ok) {
      openSheet(`<div class="ttl">Check this number</div>
        <p style="text-align:center;margin:14px 0 4px;font-size:14px;color:var(--ink)">${escape(check.message)}</p>
        <p style="text-align:center;font-size:13px">The set is saved either way. This only decides whether it becomes the working max.</p>
        <button class="big mt" data-act="confirm-attempt-max" data-id="${escape(String(set.id))}">Save as the working max</button>
        <button class="big ghost mt" data-act="sheet-close">Fix the set first</button>`);
      return 'asked';
    }
  }
  await confirmWorkingMax(
    state.db,
    {
      exerciseId: set.exerciseId,
      workingMax,
      conf: exercise?.maxConf ?? 'high',
      setAtISO: nowISO(),
      sourceSetId: set.id,
      blockId: state.block.idx,
    },
    'measured-single'
  );
  state.maxes = new Map((await getAll(state.db, 'maxes')).map((m) => [m.exerciseId, m]));
  state.maxHistory = await getAll(state.db, 'maxHistory');
  return 'written';
}

async function revertAttemptMax(set) {
  const current = state.maxes.get(set.exerciseId) || null;
  const history = (await getAll(state.db, 'maxHistory')).filter((row) => row.exerciseId === set.exerciseId);
  const previous = maxBeforeAttempt(history, current, set.id);
  if (!previous) return 'none';
  await confirmWorkingMax(
    state.db,
    {
      exerciseId: set.exerciseId,
      workingMax: previous.workingMax,
      conf: state.plan.exercises[set.exerciseId]?.maxConf ?? 'high',
      setAtISO: nowISO(),
      sourceSetId: previous.sourceSetId,
      blockId: state.block.idx,
    },
    'attempt undone'
  );
  await put(state.db, 'auditLog', {
    atISO: nowISO(), entity: 'max', entityId: set.exerciseId, action: 'revert', field: 'workingMax',
    from: current?.workingMax ?? null, to: previous.workingMax, reason: `attempt set ${set.id} no longer made`,
  });
  state.maxes = new Map((await getAll(state.db, 'maxes')).map((m) => [m.exerciseId, m]));
  state.maxHistory = await getAll(state.db, 'maxHistory');
  return 'reverted';
}

function celebrate(pr) {
  const unit = state.settings.unit;
  openSheet(`<div class="ttl">That is a record</div>
    <p style="text-align:center;font-size:34px;font-weight:800;margin:14px 0 2px;letter-spacing:-.02em">${fmtLoad(
      pr.value,
      unit
    )} ${unit}</p>
    <p style="text-align:center;font-size:13px;margin:0 0 4px">estimated max · ${escape(pr.name)}</p>
    <p style="text-align:center;font-size:14px;color:var(--goodtx);font-weight:650">+${fmtLoad(pr.gain, unit)} ${unit} on your previous best of ${fmtLoad(
      pr.previous,
      unit
    )}</p>
    <button class="big mt" data-act="sheet-close">Back to it</button>`);
}

/**
 * "Remove this set" in the set editor.
 *
 * This used to call `remove` — a hard delete, no audit entry, nothing in the
 * bin. It was the only place in the app that destroyed a logged set, and it
 * disagreed with the Log, where deleting the same set is recoverable. Two
 * meanings for one action, and the destructive one was the one reachable
 * mid-session with a mistyped weight still on screen.
 *
 * It is a soft delete now, like everything else. Logging that slot again
 * overwrites the same row through `logicalKey` and clears `deletedAtISO`, so an
 * unlog-then-relog leaves nothing behind in the bin.
 */
async function removeSet(slotIndex, setIndex) {
  const key = `${slotIndex}:${setIndex}`;
  const existing = state.loggedSets.get(key);
  if (existing) {
    await softDeleteRow(state.db, 'sets', existing.id, { reason: 'removed from the set editor' });
    await applyAttemptMax(existing, { ...existing, deletedAtISO: nowISO() });
    state.loggedSets.delete(key);
    state.sets = alive(await getAll(state.db, 'sets'));
    state.deleted = await deletedRecords(state.db);
  }
  render();
}

/** Swaps, added exercises and grips belong to the session that used them. */
async function saveDeviations() {
  if (!state.activeLog) await ensureActiveLog();
  // Patched, not written whole: see patchSessionLog.
  state.activeLog = await patchSessionLog(state.db, state.activeLog.id, { deviations: state.deviations, grips: state.grips });
}

async function persistDraft() {
  if (!state.activeLog) return;
  const unit = state.settings.unit;
  const bodyweight = parseNumber(state.draft.bodyweight);
  const sessionRpe = parseNumber(state.draft.sessionRpe);

  // Only the draft's own fields. Writing the whole in-memory log reverted
  // anything changed since it was loaded — a move to another rotation from
  // the Log was undone by the next keystroke here.
  state.activeLog = await patchSessionLog(state.db, state.activeLog.id, {
    note: state.draft.note || null,
    bodyweight: bodyweight == null ? null : fromDisplay(bodyweight, unit),
    sessionRpe,
  });
}

async function finishSession() {
  await persistDraft();
  const saved = train.customWorkoutById(state, state.trainSessionId);
  const isCustom = train.isOutsideRotation(state);
  const session = saved
    ? { id: saved.id, name: saved.name }
    : isCustom
      ? { id: 'Custom', name: 'Custom workout' }
      : state.plan.sessions.find((s) => s.id === state.trainSessionId);
  const prescribed = prescribedSetCount({ slots: train.slotsFor(state) });
  const logged = state.loggedSets.size;
  const ratio = completionRatio(logged, prescribed);

  // One transaction: the end state and the active pointer move together, so a
  // failure between them cannot leave a finished session looking active.
  // Finish pressed long after the last set ends the session at that set plus a
  // rest, and keeps the button time beside it. See `finishTimes`.
  const times = train.finishTimes([...state.loggedSets.values()], nowISO());
  const { log: finishedLog } = await finishSessionAtomic(state.db, state.activeLog.id, {
    endedAt: times.endedAt,
    finishPressedAt: times.finishPressedAt,
    endedAtSource: times.endedAtSource,
    localEndDate: localDateOf(times.endedAt),
    isPartial: ratio != null && ratio < 0.5,
    completionRatio: ratio,
    prescribedSets: prescribed,
    loggedSets: logged,
    status: sessionStatusFor(ratio),
    note: state.draft.note || null,
  });
  state.activeLog = finishedLog;

  const minutes = Math.round(
    (Date.parse(finishedLog.endedAt) - Date.parse(finishedLog.startedAt)) / 60000
  );

  // Everything the session left on screen goes, readiness included: a red day
  // is about today, not about the next session.
  train.resetSessionState(state);
  stopRest();

  await loadEverything();
  state.trainSessionId = state.position.nextSessionId;
  render();

  state.fileNote = '';
  openSheet(`<div class="ttl">Session saved</div>
    <p style="text-align:center;margin:14px 0 4px;font-size:15px;color:var(--ink)"><b>${escape(session.id)} · ${escape(session.name)}</b></p>
    <p style="text-align:center;font-size:13px">${logged} of ${prescribed} sets${
      finishedLog.isPartial ? ' — logged as a partial session' : ''
    }${Number.isFinite(minutes) && minutes > 0 ? ` · ${minutes} min` : ''}</p>
    ${
      isCustom
        ? `<p style="text-align:center;font-size:13px">Saved to History and analytics. The plan did not move; next in the rotation is still <b>${escape(
            state.position.nextSessionId
          )}</b>.</p>${backups.fileNote(state)}<button class="big mt" data-act="sheet-close">Done</button>`
        : state.cycleProgress.finished
        ? `<p style="text-align:center;font-size:13px">That completes <b>rotation ${state.cycle.sequence}</b>${
            state.cycleProgress.partial || state.cycleProgress.skipped
              ? ` — with ${state.cycleProgress.partial + state.cycleProgress.skipped} position${
                  state.cycleProgress.partial + state.cycleProgress.skipped === 1 ? '' : 's'
                } partial or skipped`
              : ''
          }.${
            state.boundary.atBoundary
              ? ` It also ends <b>${escape(state.boundary.fromName)}</b>. Review your working maxes before moving on.`
              : ''
          }</p>
          ${backups.fileNote(state)}
          <button class="big mt" data-act="advance-cycle">Start rotation ${state.cycle.sequence + 1}</button>
          <button class="big ghost mt" data-act="sheet-close">Not yet</button>`
        : `<p style="text-align:center;font-size:13px">Next in the rotation: <b>${escape(
            state.position.nextSessionId
          )}</b> · ${state.cycleProgress.pending} still to do in rotation ${state.cycle.sequence}.</p>
          ${backups.fileNote(state)}
          <button class="big mt" data-act="sheet-close">Done</button>`
    }${backups.sendWhenDue(state)}`);

  // Last, and nobody waits for it. The workout is stored and the sheet says so,
  // and that is true whatever becomes of its file.
  saveFileAfterwards();
}

/**
 * Re-derive the local date, and say whether it moved.
 *
 * `state.todayISO` used to be computed once, in `loadEverything`, at boot. An
 * installed PWA resumed from the background does not reload — the page has been
 * alive since you last opened it — so after midnight every "today" the Body
 * screen used still meant the day the app was last started.
 *
 * That is not a display problem. `daily` and `measurements` are keyed by
 * `dateISO`: the Body screen prefilled from the stale day's records, which is
 * why the boxes were not empty, and saving wrote over that day rather than
 * creating a new one. Reported from real use, with a photograph of the readings
 * it destroyed.
 */
function refreshToday() {
  const now = todayISO();
  if (now === state.todayISO) return false;
  state.todayISO = now;
  return true;
}

/**
 * Say so, before anything is tapped, when the open session was left open.
 *
 * Asked on boot and when the day rolls over in a resumed app. The same
 * question a new tick asks; nothing changes until it is answered.
 */
function askIfStale() {
  if (state.question || !state.activeLog || state.staleAnswered === state.activeLog.id || sheetIsOpen()) return;
  const stale = train.staleSession(state.activeLog, [...state.loggedSets.values()], nowISO());
  if (stale) train.askQuestion(state, stale);
}

/**
 * Bring the app back to the current day.
 *
 * Called when the app is shown again and on a slow timer, so an app left open
 * across midnight rolls over on its own rather than waiting to be reloaded.
 */
async function rollOverIfNeeded() {
  // First whether the log is still there: everything below reads it again.
  if (!state.db || !(await logIsHere()) || state.question || !refreshToday()) return;
  // Readiness is about the day. With nothing open, yesterday's answer is not
  // today's; an open session keeps its own, restored from its log.
  if (!state.activeLog) state.readiness = 'normal';
  await loadEverything();
  buildHistory();
  resetBodyDraft();
  render();
  askIfStale();
}

/**
 * A blank Body form for one day.
 *
 * It used to prefill from whatever was already stored for the date. That is
 * what made the boxes full when you opened the screen, which reads as "the form
 * did not clear" rather than "you already logged this day" — and it is how a
 * day of tape readings was written over.
 *
 * The form is empty now, always. Saving appends an entry and empties it again,
 * so logging twice in a day is just logging twice. Changing something you
 * already saved is done in the Log, on that entry, on purpose.
 */
function fillBodyDraftFrom(dateISO) {
  const daily = {};
  const measurement = {};
  const unit = state.settings.unit;
  const show = (value) => (value == null ? '' : String(Math.round(toDisplay(value, unit) * 10) / 10));

  state.bodyDraft = {
    dateISO,
    bodyweight: show(daily.bodyweight),
    bodyfatPct: daily.bodyfatPct == null ? '' : String(daily.bodyfatPct),
    sleepHours: daily.sleepHours == null ? '' : String(daily.sleepHours),
    steps: daily.steps == null ? '' : String(daily.steps),
    mood: daily.mood == null ? '' : String(daily.mood),
    caffeine: daily.caffeine || '',
    // No default: blank means "not recorded", and guessing "home" would put a
    // fact in the database that nobody stated.
    scale: daily.scale || '',
    scaleNote: daily.scaleNote || '',
    note: daily.note || '',
    niggleSite: '',
    niggleSeverity: '1',
    niggleContext: '',
  };
  for (const [id] of body.MEASUREMENT_SITES) {
    state.bodyDraft[`m-${id}`] = measurement[id] == null ? '' : String(measurement[id]);
  }
  // Today's stored choice if there is one, otherwise the default. A row saved
  // before this field existed has no time against it, and reopening it must not
  // invent one — but a fresh entry starts on waking, which is the reading that
  // is actually repeatable.
  state.bodyDraft.measureTime = measurement.timeOfDay || body.DEFAULT_MEASUREMENT_TIME;
  state.bodyDraft.measureTimeNote = measurement.timeOfDayNote || '';
}

/**
 * Back to today.
 *
 * The date is re-derived first, every time. It used to be read from a value
 * worked out once at boot, which on a resumed PWA meant the Body screen went on
 * writing to the day the app was last started.
 */
function resetBodyDraft() {
  refreshToday();
  fillBodyDraftFrom(state.todayISO);
}

/**
 * The Body screen's draft, in the two independent parts it is really made of.
 *
 * Saving one part used to clear the whole draft, so a set of tape readings
 * typed but not yet saved was wiped by saving the weigh-in above it. Nothing
 * was lost from the database — it had never reached the database — which is
 * exactly why it was worse: several minutes of measuring, gone with no warning
 * and nothing to recover.
 */
const DRAFT_SECTIONS = Object.freeze({
  daily: ['bodyweight', 'bodyfatPct', 'sleepHours', 'steps', 'mood', 'caffeine', 'scale', 'scaleNote', 'note'],
  measurements: ['measureTimeNote'],
});

/** Empty only the fields belonging to the section that was just saved. */
function clearDraftSection(section) {
  refreshToday();
  state.bodyDraft.dateISO = state.todayISO;

  for (const field of DRAFT_SECTIONS[section] ?? []) state.bodyDraft[field] = '';

  if (section === 'measurements') {
    for (const [id] of body.MEASUREMENT_SITES) state.bodyDraft[`m-${id}`] = '';
    state.bodyDraft.measureTime = body.DEFAULT_MEASUREMENT_TIME;
  }
}

/* ═══════════════════════════════════════════════════════════════════════
   The log has to survive a wipe
   ═══════════════════════════════════════════════════════════════════════ */

/*
 * The whole database can disappear without anybody touching anything: Chrome
 * deletes it when the phone is short of space. The app then opened as if it were
 * new, and training went on in it. This is what stands in the way of that now:
 *
 *   a second copy, in the one place the clean-up leaves alone (safety-copy.js);
 *   a question instead of an empty app when the log is gone;
 *   a look whether it is still there, each time the app is opened again;
 *   a file after every workout, and a copy he can send off the phone (backup.js).
 *
 * None of it gets in the way of a save. No write waits for anything here, and
 * what goes wrong is said and ends here. And none of it runs in demo mode: that
 * log is invented, and these places belong to the real one.
 */

/** Where the second copy lives. Null where the browser refuses even to show it. */
function copyStorage() {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

/** Files and copies are made of the real log only. One of the demo could be added to it later. */
function refuseInDemo() {
  if (state.demo) throw new Error('This is demo data, so there is nothing to save.');
}

/** Settings the copies need, stored and in state together. */
async function storeSettings(values) {
  for (const [key, value] of Object.entries(values)) {
    await writeSetting(state.db, key, value);
    state.settings[key] = value;
  }
}

/** This empty log is what he wants. Without it the next start would ask what happened. */
const markStartedFresh = () => storeSettings({ startedFreshISO: nowISO() });

/**
 * Empty every store, with that mark in the same transaction. Another page of
 * Bulk can look at any moment, and must never find it empty without the reason.
 */
async function emptyOnPurpose(stores) {
  for (const store of stores) await request(store.clear());
  await request(stores[ALL_STORES.indexOf('settings')].put({ key: 'startedFreshISO', value: nowISO() }));
}

/** Opened here and nowhere else, so that a closed connection is always noticed. */
const openLog = () => openDatabase({ onClosed: () => logIsHere() });

/**
 * Open the log again after its connection was closed.
 *
 * The close comes before the deletion is done, and until it is, Chrome refuses
 * to open the database. Asked once and at once, it gave no answer, and the page
 * went on as if nothing had happened.
 */
async function openLogAgain(wait = 200) {
  try {
    return await openLog();
  } catch (error) {
    if (wait > 3000 || !['AbortError', 'UnknownError'].includes(error?.name)) throw error;
    await new Promise((resolve) => setTimeout(resolve, wait));
    return openLogAgain(wait * 2);
  }
}

/** Why the log could not be opened again. Null while it can be. `showFailure` says it. */
let notOpened = null;

/** How many rows each store holds. Through a new connection when the old one was closed. */
async function countLog() {
  try {
    return await countAll(state.db);
  } catch {
    state.db = await openLogAgain();
    return countAll(state.db);
  }
}

/**
 * Put the question about an empty log on screen, or take it away with null.
 *
 * While it is there nothing can be written, except by its answer. A tap that
 * was still on its way would otherwise store its set, alone, in the empty
 * database behind the question.
 */
function ask(question) {
  state.question = question;
  if (question) blockWrites('Your log is not on this phone right now. Answer the question on the screen first.');
  else allowWrites();
}

/*
 * An import, an erase and an answer to the question change everything at once.
 * Until `state` has been read again, "the database does not have what this page
 * shows" means nothing. An answer that fails leaves the question where it was.
 */
let changing = 0;
async function changeEverything(work) {
  changing += 1;
  if (state.question) allowWrites();
  try {
    return await work();
  } finally {
    changing -= 1;
    if (state.question) ask(state.question);
  }
}

/**
 * Read everything again after something was added to the log, and keep what he
 * was typing: a weigh-in that is not saved yet, the note of the open workout.
 *
 * On a new day the Body form starts again, as it does without a loss. The page
 * had been open all night, and with yesterday's form his morning weigh-in was
 * stored under yesterday.
 */
async function adoptWithDrafts() {
  const { bodyDraft, draft, activeLog, todayISO: day } = state;
  await adoptStoredState();
  if (state.todayISO === day) state.bodyDraft = bodyDraft;
  if (activeLog && activeLog.id === state.activeLog?.id) state.draft = draft;
}

/* ── the second copy ─────────────────────────────────────────────────── */

/*
 * The last snapshot this page took, without the pictures. With what is in
 * `state` it is the whole log, should the database go away. See `logInMemory`.
 */
let lastTaken = null;

async function takeSnapshot() {
  const taken = await snapshot(state.db);
  // An empty one is what a wipe looks like, and must not take the place of the
  // last one that had something in it.
  if (!isEmptyLog(countsIn(taken.data))) lastTaken = withoutPhotoBytes(taken);
  return taken;
}

const COPY_WAIT = 3000;
const COPY_WAIT_MOST = 20000;
const copying = { timer: 0, wait: COPY_WAIT, since: null };

/** Something was saved: bring the second copy up to date in a few seconds. */
function copySoon(wait = copying.wait) {
  copying.since ??= Date.now();
  clearTimeout(copying.timer);
  // Typing a note saves with every letter. The copy waits for a pause in it,
  // but not until he has finished writing.
  const left = copying.since + COPY_WAIT_MOST - Date.now();
  copying.timer = setTimeout(copyNow, Math.max(0, Math.min(wait, left)));
}

/** Write it now, if anything was saved since the last one. Never rejects. */
async function copyNow() {
  if (copying.since == null || state.demo || state.question) return;
  clearTimeout(copying.timer);
  copying.since = null;
  const started = Date.now();
  const answer = await writeCopy(copyStorage(), takeSnapshot, { appVersion: state.buildVersion });
  // A long log on a slow phone takes longer to pack, so it is packed less often.
  copying.wait = Math.min(COPY_WAIT_MOST, Math.max(COPY_WAIT, 20 * (Date.now() - started)));
  state.copyProblem = answer.ok ? null : answer;
  readAboutCopies();
  paintBackups();
}

/** What the copies say about themselves. Read after every change to them, not on every render. */
function readAboutCopies() {
  if (state.demo) return;
  const storage = copyStorage();
  state.copies = { latest: describeCopy(storage), kept: describeCopy(storage, 'kept') };
}

/** Would adding the older copy change nothing any more? */
async function olderCopyIsInTheLog() {
  const copy = readCopy(copyStorage(), 'kept');
  return copy.ok && !!whatAddingDoes(await takeSnapshot(), copy.snapshot)?.nothingNew;
}

/**
 * Everything in the older copy is in the log now, so it can go.
 *
 * The log is copied first, and only then is the older copy deleted: at no
 * moment is the database the only place. When there is no room for both, the
 * older one makes room, and the log is copied right after.
 */
async function forgetOlderCopy() {
  copying.since ??= Date.now();
  await copyNow();
  if (state.copyProblem?.reason !== 'failed') await dropCopy(copyStorage(), 'kept');
  if (state.copyProblem) copySoon(0);
  readAboutCopies();
}

/**
 * Work out what Train and Settings say about the copies. Here, because a view
 * calculates nothing.
 */
function lookAtBackups() {
  if (state.demo) return;
  const { settings, storage, copies } = state;
  const about = {
    now: new Date(),
    logs: state.logs,
    storage,
    kept: copies.kept,
    copyProblem: state.copyProblem,
    lastBackupAtISO: settings.lastBackupAtISO,
    lastBackupISO: settings.lastBackupISO,
    lastSentAtISO: settings.lastSentAtISO,
  };
  state.backupLine = backupStatus({
    ...about,
    putAwayAtISO: settings.protectPutAwayAtISO,
    saving: state.savingFile,
    filesOff: !settings.backupAfterWorkout,
  });
  state.backupFacts = backupFacts({ ...about, copy: copies.latest });
  state.sendDue = sendDue(about);
}

/**
 * The same, for what changed by itself: a copy written, a file saved.
 *
 * Only the lines about it are drawn again. A whole render would take the
 * keyboard away from a weigh-in he is typing.
 */
function paintBackups() {
  lookAtBackups();
  const line = document.getElementById('backup-line');
  if (line) line.innerHTML = backups.statusLine(state);
  const facts = document.getElementById('backup-facts');
  if (facts) facts.innerHTML = backups.factLines(state);
  const health = document.getElementById('backup-health');
  if (health) health.textContent = backups.health(state);
}

/* ── when the log is gone ────────────────────────────────────────────── */

/**
 * What to ask when there is nothing in the database. Null when there is, and
 * when he has said that this is how he wants it.
 */
function questionForEmptyLog() {
  if (state.settings.startedFreshISO || !isEmptyLog(state.integrity?.counts)) return null;
  let unreadable = null;
  for (const slot of ['latest', 'kept']) {
    const copy = readCopy(copyStorage(), slot);
    if (copy.ok) return questionAbout(copy, slot);
    if (isThere(copy)) unreadable ??= { kind: 'unreadable', message: copy.message };
  }
  return unreadable ?? { kind: 'new' };
}

/** The question about a log that can be put back, from the second copy or from this page's memory. */
function questionAbout(copy, slot) {
  const { data } = copy.snapshot;
  const openId = data.settings.find((row) => row.key === 'activeSessionLogId')?.value ?? null;
  const open = data.sessionLogs.find((log) => log.id === openId && !log.endedAt && !log.deletedAtISO);
  const { kept } = state.copies;
  return {
    kind: 'copy',
    slot,
    // Set aside after an earlier loss, and often the bigger one of the two.
    older: slot !== 'kept' && kept?.ok ? whatIsIn(kept) : null,
    ...copy,
    has: whatIsIn(copy),
    savedAt: spokenTime(copy.atISO, new Date()),
    openWorkout: open?.sessionId ?? null,
  };
}

/** Does this page show anything he logged? */
const showsALog = () =>
  !!state.maxes.size ||
  [state.logs, state.sets, state.daily, state.measurements, state.niggles, state.media, state.maxHistory, state.deleted].some(
    (rows) => rows?.length
  );

/**
 * The log as this page still has it, after the database was deleted under it.
 *
 * `state` is read back from the database after every write, so it has whatever
 * was saved, up to the last tap. It is not all of a log: some of what is in the
 * bin, the other plan's rotations and most settings are not in it. Those come
 * from the last snapshot, which is a few seconds older, or from the second copy
 * when this page has not been open long enough to take one.
 */
function logInMemory() {
  const base = (lastTaken ?? readCopy(copyStorage()).snapshot)?.data;
  const binned = (store) => (state.deleted || []).filter((entry) => entry.store === store).map((entry) => entry.row);
  const before = new Map((base?.settings ?? []).map((row) => [row.key, row.value]));
  const { sequence } = cycleSettingKeys(state.plan.meta.id);
  const pointers = { activeSessionLogId: state.activeLog?.id ?? null };
  // The open workout can have one in it that the snapshot does not know yet.
  if (state.settings.customExercises?.length) pointers.customExercises = state.settings.customExercises;
  if ((before.get('activePlanId') ?? DEFAULT_PLAN_ID) !== state.activePlanId) pointers.activePlanId = state.activePlanId;
  if (Number(before.get(sequence) ?? 1) !== state.cycle.sequence) pointers[sequence] = state.cycle.sequence;

  const held = {
    sessionLogs: [...binned('sessionLogs'), ...state.logs, state.activeLog],
    sets: [...binned('sets'), ...state.sets, ...state.loggedSets.values()],
    maxes: state.maxes.values(),
    maxHistory: state.maxHistory,
    auditLog: state.auditLog,
    cycles: state.cycles,
    settings: Object.entries(pointers).map(([key, value]) => ({ key, value })),
  };
  for (const store of ['daily', 'measurements', 'niggles', 'media']) held[store] = [...binned(store), ...state[store]];

  /*
   * The snapshot can be older than a deletion. What was emptied out of the bin
   * since then is only in the snapshot, and there it is still alive. A workout
   * in the bin has its sets with it, and those are in no list of this page.
   */
  const known = new Set((base?.auditLog ?? []).map((entry) => entry.id));
  const binnedSince = new Map(
    state.auditLog
      .filter((entry) => entry.action === 'delete' && !known.has(entry.id))
      .map((entry) => [`${entry.entity === 'sessionLog' ? 'sessionLogs' : entry.entity}:${entry.entityId}`, entry.atISO])
  );
  const inBin = (store, row, atISO) => (atISO && !row.deletedAtISO ? intoBin(store, row, atISO) : row);

  const keys = { maxes: 'exerciseId', settings: 'key' };
  const data = {};
  for (const store of ALL_STORES) {
    const key = keys[store] ?? 'id';
    const rows = new Map();
    // The later one stands, so the snapshot first and then what is on screen.
    for (const row of base?.[store] ?? []) rows.set(row[key], inBin(store, row, binnedSince.get(`${store}:${row[key]}`)));
    for (const row of held[store]) if (row) rows.set(row[key], row);
    data[store] = [...rows.values()];
  }
  const workouts = new Map(data.sessionLogs.map((log) => [log.id, log]));
  data.sets = data.sets.map((set) => inBin('sets', set, workouts.get(set.sessionLogId)?.deletedAtISO));
  return withoutStraySets({ format: FORMAT_VERSION, takenAtISO: nowISO(), kind: 'json-snapshot', data });
}

let looking = null;

/**
 * Is the log this page shows still in the database? False when it has gone, and
 * then the question about it is on screen.
 *
 * Chrome's clean-up deletes it under an open page, and the page goes on showing
 * what it has in memory. Asked when the app is opened again, every minute, when
 * the connection closes, and when a write is refused, which is what a write
 * after the deletion always is.
 *
 * Not in a tab that another tab has taken over: what that one shows is old.
 */
function logIsHere() {
  if (!state.db || state.demo || state.question || state.readOnly || changing) return Promise.resolve(true);
  looking ??= lookForLog()
    .then((isHere) => {
      notOpened = null;
      return isHere;
    })
    // No answer is not "it is gone". The next save says what is wrong.
    .catch((error) => {
      console.error(error);
      notOpened = error;
      return true;
    })
    .finally(() => {
      looking = null;
    });
  return looking;
}

async function lookForLog() {
  // A closed connection alone loses nothing: the log may well be there behind a
  // new one.
  const counts = await countLog();
  // An import or an erase that began in the meantime explains an empty database.
  if (changing || !isEmptyLog(counts) || !showsALog()) return true;
  /*
   * A wipe takes the settings too. When they still say that he wanted it empty,
   * he erased it, or started empty, in another page of Bulk. This page then
   * called the log gone, wrote its own log back into the second copy, and one
   * tap undid the erase.
   */
  if ((await readSettings(state.db)).startedFreshISO) {
    lastTaken = null;
    train.resetSessionState(state);
    await adoptStoredState();
    readAboutCopies();
    closeSheet();
    render();
    return true;
  }
  await askWhatIsGone();
  return false;
}

async function askWhatIsGone() {
  const rescued = logInMemory();
  const visible = (store) => alive(rescued.data[store]).length;
  const question = questionAbout(
    {
      snapshot: rescued,
      atISO: rescued.takenAtISO,
      workouts: visible('sessionLogs'),
      weighIns: visible('daily'),
      measurements: visible('measurements'),
      // The pictures are still in this page's memory. They are in no copy.
      photosLeftOut: 0,
      picturesHere: alive(rescued.data.media).filter((photo) => photo.imageBytes?.length).length,
    },
    'memory'
  );
  // At once, because from here on nothing may be written to the empty database.
  ask(question);
  // A set he was typing is kept when its sheet closes. See `keepStepDraft`.
  const { stepDrafts } = state;
  closeSheet();
  question.halfTyped = state.stepDrafts !== stepDrafts;
  render();
  window.scrollTo(0, 0);

  // And to where it survives: this page can be closed at any moment.
  question.stored = writeCopy(copyStorage(), rescued, { appVersion: state.buildVersion });
  question.inMemoryOnly = !(await question.stored).ok;
  copying.since = null;
  clearTimeout(copying.timer);
  readAboutCopies();
  if (question.inMemoryOnly && state.question === question) render();
}

/**
 * What adding this would do. Null when that cannot be worked out: a file can
 * hold something nobody has thought of. It can still take the place of
 * everything, and on an empty phone that is all he wants from it.
 */
function whatAddingDoes(taken, incoming) {
  try {
    return combine(taken, incoming, { plans: state.plans }).report;
  } catch (error) {
    console.error(error);
    return null;
  }
}

/**
 * He chose a file although there was a copy. What only the copy has, like a max
 * or a corrected set of the last days, was gone with the next copy that was
 * made. It is set aside instead, and Train offers to add it.
 */
async function keepWhatTheFileLacks(taken) {
  if (state.question?.kind !== 'copy') return;
  // The copy as it is stored. The open page can know more, like the pictures,
  // and Train then offered an older copy in which none of that was.
  const copy = readCopy(copyStorage());
  if (!copy.ok || whatAddingDoes(taken, copy.snapshot)?.nothingNew) return;
  await keepCopy(copyStorage());
  readAboutCopies();
}

/**
 * The workout that has to be finished before this can be added, or null.
 *
 * An open workout keeps the plan it was started in, and that plan is then the
 * one he is on. The sheet promised the plan of the backup, and he ended up in
 * the other one. Switching the plan in Settings waits for the same thing.
 *
 * It can also get another rotation, and in some rotations a session has other
 * exercises. Its sets are stored by their place in it, so one that he had done
 * was then shown under the exercise that is at that place there.
 *
 * Not when nothing is open afterwards. A copy can be from before he finished,
 * and a file from after it. Told to finish or discard that workout first, he
 * could put it in the bin, and there it stayed when the file was added.
 */
function finishFirst(adds) {
  const { activeLog, question, plan } = state;
  if (!activeLog || question || !adds || adds.nothingNew || !adds.openWorkout) return null;
  const exercisesIn = (rotation) => resolveSession(plan, { rotation, sessionId: activeLog.sessionId }).slots.map(({ ex }) => ex).join();
  const isMoved = adds.plan.id !== plan.meta.id || exercisesIn(adds.openWorkout.rotation) !== exercisesIn(activeLog.cycleSequence);
  return isMoved ? activeLog.sessionId : null;
}

/**
 * Bring another log into this one: read what is here, work out the two
 * together, and write that.
 *
 * All in one transaction. Between a snapshot and an import after it, a set
 * could be saved that is in neither. `asItWas` is for the second copy and an
 * empty database: that is a restore of this very log, settings included, and
 * there is nothing to work out. When the database turns out not to be empty,
 * because another tab put the log back first, it is added like anything else.
 */
function bringIn(incoming, { asItWas = false } = {}) {
  return withTransaction(state.db, [...ALL_STORES], 'readwrite', async (stores, tx) => {
    const rows = await Promise.all(stores.map((store) => request(store.getAll())));
    const here = { data: Object.fromEntries(ALL_STORES.map((store, i) => [store, rows[i]])) };
    const { combined, report } =
      asItWas && isEmptyLog(countsIn(here.data))
        ? { combined: incoming, report: null }
        : combine(here, incoming, { plans: state.plans });
    if (!report?.nothingNew) {
      await applyImport(state.db, combined, {
        request,
        withTransaction: (_db, names, _mode, body) => body(names.map((name) => tx.objectStore(name)), tx),
      });
    }
    return { combined, report };
  });
}

/* ── the file after a workout ────────────────────────────────────────── */

/** Something went wrong, and the message says all of it. The usual advice is not added. */
class Told extends Error {}

/**
 * Hand a backup to the browser. One that Bulk itself would refuse is handed over
 * too, because everything is in it, and it does not count as a backup: nobody
 * looks for another one while the screen says that there is one.
 */
function handOver({ bytes, text, name, type, restorable }) {
  downloadBytes(bytes ?? text, name, type);
  if (!restorable) throw new Told('Bulk made a file but cannot read it back. Do not count on it. Your log is fine.');
}

let lastFile = Promise.resolve();

/** A complete backup file, handed to the browser. One at a time. */
function makeBackupFile() {
  const file = lastFile.then(async () => {
    state.savingFile = true;
    paintBackups();
    try {
      // The time first: a workout finished while the log is being read counts
      // as not in the file, and not the other way round.
      const now = new Date();
      const made = await buildBackup(await takeSnapshot(), { now, appVersion: state.buildVersion });
      handOver(made);
      await storeSettings(made.stamp);
      return made;
    } finally {
      state.savingFile = false;
      paintBackups();
    }
  });
  lastFile = file.catch(() => {});
  return file;
}

/** One line in the sheet that is open, about the file. False when that sheet is not there. */
function sayAboutFile(text) {
  state.fileNote = text;
  const note = document.getElementById('file-note');
  if (note) note.textContent = text;
  return !!note;
}

/**
 * The file after a workout, a weigh-in or an import. Never rejects, and nobody
 * waits for it: what was just saved is saved, whatever becomes of its file.
 *
 * Chrome does not say what became of a download. It can ask first, or be told
 * never to allow one. So the app says that the file was made, and where it
 * should be, and not that it is there.
 */
async function saveFileAfterwards() {
  if (state.demo || !state.settings.backupAfterWorkout) return;
  try {
    sayAboutFile('Making a backup file…');
    await makeBackupFile();
    sayAboutFile('A backup file was made. It should be in your downloads.');
  } catch (error) {
    console.error(error);
    if (!(await logIsHere())) return;
    const text = error instanceof Told ? error.message : 'Only the backup file could not be made. What you logged is saved.';
    if (sayAboutFile(text) || sheetIsOpen()) return;
    openSheet(`<div class="ttl">No backup file</div>
      <p style="text-align:center;margin:14px 0;font-size:14px;color:var(--ink)">${text}</p>
      <button class="big" data-act="save-file">Try again</button>
      <button class="big ghost mt" data-act="sheet-close">Close</button>`);
  }
}

/**
 * Back from putting the star on it in Chrome: the same question, asked again.
 *
 * The address opened Bulk there too, and that page took over from this one. He
 * is here again, so this one takes over in turn, with everything read again.
 * Otherwise the way to protect his log ends in a warning about a second tab.
 */
async function backFromTheStar() {
  if (state.readOnly) {
    state.tabLock?.release();
    state.readOnly = false;
    claimTab();
    await adoptWithDrafts();
    render();
  }
  if (await ctx.protectStorage()) backups.nowProtected();
  else backups.stillNotProtected();
}

/**
 * Leaving the app is the last sure moment to write the second copy, and coming
 * back is when the log can be gone: `rollOverIfNeeded` looks first.
 */
function wireSecondCopy() {
  onCommit(({ db }) => {
    if (db === state.db) copySoon();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) copyNow();
    else if (state.askToProtectAgain) backFromTheStar().catch(showFailure);
  });
  window.addEventListener('pagehide', () => copyNow());
  // A log from before this version has no copy yet, and one from the last visit
  // may have been closed too fast. Not at once: the first screen comes first.
  copySoon(1500);
}

/* ═══════════════════════════════════════════════════════════════════════
   Screens
   ═══════════════════════════════════════════════════════════════════════ */

function screenFor(tab) {
  if (tab === 'train') return train.view(ctx);
  if (tab === 'body') return body.view(ctx);
  if (tab === 'prog') return progress.view(ctx);
  if (tab === 'plan') return plan.view(ctx);
  if (tab === 'log') return history.view(ctx);
  return settings.view(ctx);
}

/**
 * The update banner.
 *
 * A new build is never applied under you: it sits in the wings until you say
 * so, and it says plainly that an active session would be interrupted.
 */
/**
 * The read-only banner, shown to a tab that has lost the lock.
 *
 * It does not lock the interface: a stale tab that refuses to do anything is
 * worse than one that tells you it is stale, and reload is one tap away.
 */
function staleBanner() {
  if (!state.readOnly) return '';
  return `<div class="flag f-warn" style="margin:0 0 12px"><i>!</i><span>
    <b>Bulk is open in another tab.</b> That one is now the live copy. Anything you log here may be overwritten by
    it, and what you see was loaded before it started.
    <button data-act="reload-app" style="display:block;margin-top:6px;background:none;border:0;color:var(--s1);font:inherit;font-weight:650;padding:0;cursor:pointer">Reload this tab</button>
  </span></div>`;
}

/**
 * A rest length that is not one of the presets.
 *
 * Minutes and seconds separately rather than one box: 2:45 typed into a single
 * field is ambiguous, and 165 seconds is not how anyone thinks about a rest.
 */
function openCustomTimer(ctx) {
  const current = ctx.state.timerSeconds ?? 180;
  openSheet(`<div class="ttl">How long?</div>
    <div class="g3" style="margin-top:14px">
      <div><label for="tmin">Minutes</label>
        <input id="tmin" type="number" inputmode="numeric" min="0" max="60" step="1"
          value="${Math.floor(current / 60)}" data-pick></div>
      <div><label for="tsec">Seconds</label>
        <input id="tsec" type="number" inputmode="numeric" min="0" max="59" step="5"
          value="${current % 60}" data-pick></div>
      <div></div>
    </div>
    <button class="big mt" data-act="rest-custom-start">Start it</button>
    <button class="big ghost mt" data-act="sheet-close">Cancel</button>`);
  requestAnimationFrame(() => document.getElementById('tmin')?.focus());
}

/**
 * The update banner names both versions.
 *
 * "A new version is ready" does not tell you what you are moving from, what you
 * are moving to, or whether it landed. Both numbers are stated here and the
 * header carries the same pair, so after the reload you can see at a glance
 * whether the update actually took.
 */
function updateBanner() {
  if (!state.updateReady) return '';
  const mid = !!state.activeLog;
  const from = state.buildVersion || 'the current build';
  const to = state.updateVersion;

  return `<div class="flag f-${mid ? 'warn' : 'info'}" style="margin:0 0 12px"><i>${mid ? '!' : 'i'}</i><span>
    <b>Update ready${to ? `: ${escape(from)} → ${escape(to)}` : ''}.</b> ${
      to
        ? ''
        : `You are on <b>${escape(from)}</b>. `
    }${
      mid
        ? 'You are part-way through a session — finish it first. Applying an update reloads the app, and an unlogged set would be lost.'
        : 'It is downloaded and waiting. Applying it reloads the app; <b>your training data is untouched</b> — the update replaces code only and never opens the database.'
    }
    <button data-act="apply-update" style="display:block;margin-top:6px;background:none;border:0;color:var(--s1);font:inherit;font-weight:650;padding:0;cursor:pointer">Update now${
      to ? ` — take ${escape(to)}` : ''
    }</button>
  </span></div>`;
}

/**
 * What build is this, in the two words that answer it.
 *
 * `not cached` is the honest answer on a development machine, where the offline
 * shell is deliberately off and there is no worker to ask. With an update
 * waiting it reads `v2.1.3 → v2.1.4`, because "which version am I moving from
 * and to" is the question an update banner has to answer and the old one did
 * not.
 */
function versionLabel() {
  const from = state.buildVersion;
  const to = state.updateVersion;
  if (!from) return 'not cached';
  return to && to !== from ? `${from} → ${to}` : from;
}

function render() {
  document.getElementById('ttl').textContent = state.question ? 'Bulk' : TABS[state.tab];

  document.body.classList.toggle('demo', state.demo);
  document.getElementById('demostrip').hidden = !state.demo;
  document.body.classList.toggle('asking', !!state.question);

  const version = document.getElementById('ver');
  version.textContent = versionLabel();
  version.classList.toggle('up', !!state.updateVersion && state.updateVersion !== state.buildVersion);

  // Always the rotation, on every screen, and always tappable. The session
  // letter used to live here and duplicated the session header directly below
  // it; where you are in 33 rotations is the thing worth carrying everywhere.
  document.getElementById('chip').textContent = `Rotation ${state.cycle.sequence}/${state.plan.meta.rotations}`;
  lookAtBackups();
  // The question comes before every screen. Behind it is an app that looks new,
  // and one workout logged there is how the loss went unnoticed the last time.
  // No update is offered next to it: a reload would drop what this page holds.
  const view = document.getElementById('view');
  const unfolded = [...view.querySelectorAll('.settings-group')].map((group) => group.open);
  view.innerHTML = staleBanner() + (state.question ? backups.questionView(state) : updateBanner() + screenFor(state.tab));
  // A switch in Settings draws the screen again. The part he has open stays
  // open, or every tap in it would fold it away under his finger.
  view.querySelectorAll('.settings-group').forEach((group, i) => {
    group.open = unfolded[i] ?? group.open;
  });

  for (const key of BOTTOM_TABS) {
    document.getElementById(`n-${key}`).classList.toggle('on', key === state.tab);
  }
}

/* ═══════════════════════════════════════════════════════════════════════
   Actions
   ═══════════════════════════════════════════════════════════════════════ */

const ctx = {
  state,
  render,
  goTo,
  saveSet,
  removeSet,
  saveDeviations,
  finishSession,
  celebrate,

  openSession(id) {
    if (state.activeLog && state.activeLog.sessionId !== id) {
      openSheet(`<div class="ttl">Session in progress</div>
        <p style="text-align:center;margin:14px 0 4px;font-size:14px;color:var(--ink)">You have <b>${state.loggedSets.size} sets</b> logged in session ${escape(
          state.activeLog.sessionId
        )}.</p>
        <p style="text-align:center;font-size:13px">Finish that session before starting another, carry on where you left off, or move it to Recently deleted.</p>
        <button class="big mt" data-act="sheet-close">Carry on</button>
        <button class="big ghost danger-text mt" data-act="discard-session" data-next="${escape(id)}">Discard it and open ${escape(
          id
        )}</button>`);
      return;
    }
    if (!state.activeLog && state.trainSessionId !== id) {
      // An unstarted custom builder is only a draft. Switching away discards
      // that draft rather than leaking its exercises into a planned session.
      state.deviations = { swaps: {}, extras: [], addedSets: {}, exerciseNotes: {}, phaseSwaps: {} };
      state.swapConfirmed = new Set();
      state.grips = {};
      state.loggedSets = new Map();
    }
    state.trainSessionId = id;
    state.exOpen = new Set(['0']);
    state.cleared = new Set();
    render();
  },

  toKg: (value) => (value == null ? null : fromDisplay(value, state.settings.unit)),

  /**
   * Move the Body screen to another day, and reload what is stored for it.
   *
   * Refuses a future date: there is no reading from tomorrow, and a mistyped
   * year is otherwise a record you will never find again.
   */
  setBodyDate(dateISO) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateISO)) return;
    refreshToday();
    if (dateISO > state.todayISO) return;
    state.bodyDraft = { ...state.bodyDraft, dateISO };
    fillBodyDraftFrom(dateISO);
    render();
  },

  /**
   * Add an exercise the plan does not have, and keep it.
   *
   * Stored in `settings`, which needs no schema migration and already travels
   * in every export. The muscle map is copied from the exercise it stands in
   * for — asking anyone to weight six muscles by hand produces a form nobody
   * fills in correctly, and "it trains the same things as a leg press" is one
   * tap and is right.
   *
   * Returns the new id so the caller can switch to it immediately.
   */
  async addCustomExercise({ name, basedOn }) {
    const clean = String(name || '').trim();
    if (!clean) throw new Error('An exercise needs a name.');

    const existing = state.settings.customExercises || [];
    if ([...existing, ...Object.values(state.plan.exercises)].some((e) => e.name.toLowerCase() === clean.toLowerCase())) {
      throw new Error(`There is already an exercise called ${clean}.`);
    }

    const id = customExerciseId(clean, existing.map((e) => e.id));
    const next = [...existing, { id, name: clean, basedOn: basedOn || null, addedAtISO: nowISO() }];

    await writeSetting(state.db, 'customExercises', next);
    state.settings.customExercises = next;
    for (const id of Object.keys(state.plans)) state.plans[id] = withCustomExercises(state.plans[id], next);
    state.plan = state.plans[state.activePlanId] || withCustomExercises(state.plan, next);
    render();
    return id;
  },

  /**
   * A weigh-in is a log entry. Saving appends one; it never replaces.
   *
   * That is the whole point of v4. The store is keyed by an id now, so a second
   * save on the same day is a second entry — a morning reading and an evening
   * one, or a correction made deliberately in the Log, but never a silent
   * overwrite of something you cannot get back.
   */
  async saveDaily(row) {
    const written = await put(state.db, 'daily', row);
    // Emptied so the next one is a fresh entry, not an edit of this one — but
    // only this section. Tape readings being typed alongside it are untouched.
    clearDraftSection('daily');
    await reloadDated('daily');
    state.fileNote = '';
    // On a rest day, or a week without training, this is what keeps the last
    // file from getting old. Not waited for, like the one after a workout.
    if (fileDueAfterWeighIn({ now: new Date(), lastBackupAtISO: state.settings.lastBackupAtISO })) saveFileAfterwards();
    return { id: written };
  },

  /** Tape readings are a log entry too. Same rule: append, never replace. */
  async saveMeasurements(row) {
    const written = await put(state.db, 'measurements', row);
    clearDraftSection('measurements');
    await reloadDated('measurements');
    return { id: written };
  },

  /**
   * Change an entry that already exists. Only reachable from the Log, and only
   * behind a confirmation — an edit is a deliberate act, not a side effect of
   * opening a screen.
   */
  async editEntry(store, id, patch) {
    const result = await editDatedRow(state.db, store, parseStoreKey(store, id), patch);
    await reloadDated(store);
    return result;
  },

  async saveNiggle(row) {
    await put(state.db, 'niggles', row);
    state.bodyDraft.niggleSite = '';
    state.bodyDraft.niggleContext = '';
    await reloadDated('niggles');
  },

  async deleteMedia(id, { reason = null } = {}) {
    await softDeleteRow(state.db, 'media', id, { reason });
    await loadEverything();
    buildHistory();
    render();
  },

  async saveMedia(row) {
    await put(state.db, 'media', row);
    await reloadDated('media');
  },

  /** Confirming a working max writes it and appends to the audit history. */
  async confirmMax(exerciseId, workingMax, reason) {
    await confirmWorkingMax(
      state.db,
      {
        exerciseId,
        workingMax,
        conf: state.plan.exercises[exerciseId].maxConf,
        setAtISO: nowISO(),
        sourceSetId: null,
        blockId: state.block.idx,
      },
      reason
    );
    await loadEverything();
    render();
  },

  /**
   * Deleting is the only irreversible thing here, so it goes through one path
   * with one cascade rule: a session takes its sets with it.
   */
  /**
   * Deleting takes a record out of the way, not out of existence.
   *
   * Everything here is a soft delete with an audit entry behind it, so a
   * mis-tap — or a weigh-in typed as 9.2 instead of 92 and noticed a week
   * later — is recoverable from Settings rather than gone.
   */
  async deleteEntry(kind, id, { reason = null } = {}) {
    if (kind === 'session') {
      const attempts = state.sets.filter((set) => set.sessionLogId === id && set.attemptResult === 'made');
      await softDeleteSession(state.db, id, { reason });
      for (const set of attempts) await applyAttemptMax(set, { ...set, deletedAtISO: nowISO() });
      if (state.activeLog?.id === id) {
        // The same reset as Finish. Clearing only the log and its sets left the
        // discarded session's swaps, extras, grips, note and readiness to be
        // applied to whatever was opened next. And the rest timer, as Finish
        // stops it: left running, the discarded session's "2:59" kept counting
        // over the Start button of the next one.
        train.resetSessionState(state);
        stopRest();
        await writeSetting(state.db, 'activeSessionLogId', null);
      }
    } else {
      const store = { daily: 'daily', measurement: 'measurements', niggle: 'niggles', media: 'media' }[kind];
      if (!store) throw new Error(`nothing knows how to delete a ${kind}`);
      await softDeleteRow(state.db, store, id, { reason });
    }
    await loadEverything();
    buildHistory();
  },

  /**
   * Destroy everything in the bin. The only call in the app that removes rows
   * rather than marking them, which is why it lives behind two confirmations.
   */
  async emptyBin() {
    return changeEverything(async () => {
      copying.since ??= Date.now();
      await copyNow();
      // What is in the bin now, not what this page last saw in it.
      const doomed = await deletedRecords(state.db);
      for (const entry of doomed) {
        if (entry.store === 'sessionLogs') {
          await deleteSessionCascade(state.db, entry.id);
        } else {
          await remove(state.db, entry.store, entry.id);
        }
      }
      if (doomed.length && isEmptyLog(await countAll(state.db))) {
        // That was all there was. An empty log is what he asked for, so the
        // next start must neither ask about it nor offer to bring it back. Not
        // so for a copy that waits for his answer: that one is of another log.
        if (state.copyProblem?.reason !== 'waiting') await dropCopy(copyStorage(), 'latest');
        await markStartedFresh();
        lastTaken = null;
        readAboutCopies();
      }
      await loadEverything();
      buildHistory();
      return doomed.length;
    });
  },

  /** Put one back, from the recovery centre. */
  async restoreEntry(store, rawKey) {
    // A key that came back through a data attribute is a string. A weigh-in is
    // keyed by its date and a session by a number, so it has to be put back
    // into its own type before IndexedDB will find it.
    const key = parseStoreKey(store, rawKey);
    const result =
      store === 'sessionLogs' ? await restoreSession(state.db, key, { today: todayISO() }) : await restoreRow(state.db, store, key);
    await loadEverything();
    // A session discarded by mistake today comes back as the open one. Only
    // then is the Train screen rebuilt from scratch; anything else restored
    // into the open session refreshes it in place.
    if (result?.reopened && !state.activeLog) await restoreActiveSession();
    else rebuildActiveSession();
    buildHistory();
  },

  /**
   * The zip: CSVs for reading, data.json for restoring, photos as files.
   * Selective by date range and by content type.
   */
  async exportZip(options = {}) {
    refuseInDemo();
    /*
     * Only a complete export counts as a backup. A date range or an unticked
     * box used to set the same "last backup" date, and a log can be half gone
     * while the screen says that it was backed up today. Which one this is
     * follows from what is in it, so it is put together once without the
     * pictures to find out.
     *
     * The date goes into the file before it goes into the database. Written
     * after the snapshot, it was a setting the database had and the backup did
     * not, and every export failed the app's own "verify a backup restores" the
     * moment it was taken. A verifier that cries wolf on a good backup is worse
     * than no verifier: it teaches you to ignore the one time it is right.
     * Written to the database first, it says that a file was saved which may
     * still fail.
     */
    const now = new Date();
    // One set without its workout makes a restore refuse the whole file.
    const taken = withoutStraySets(await takeSnapshot());
    const isWhole = isFullBackup(buildExport(withoutPhotoBytes(taken), state.plan, options).meta);
    const { zip, meta } = buildExport(isWhole ? withStamp(taken, backupStamp(now)) : taken, state.plan, options);
    const name = backupName(now, 'zip').replace('backup', 'export');
    handOver({ bytes: zip, name, type: 'application/zip', restorable: !isWhole || canBeRestored(zip) });
    if (isWhole) await storeSettings(backupStamp(now));
    return meta;
  },

  /**
   * Advance to the next rotation. One deliberate action, never automatic.
   *
   * v1 read blockIdx and never wrote it, so the block could not advance at all
   * and three encoded plan features were unreachable for the whole 33 weeks.
   */
  async advanceCycle({ reason = 'rotation complete' } = {}) {
    const from = state.cycle.sequence;
    const to = Math.min(from + 1, state.plan.meta.rotations);
    if (to === from) return { moved: false, reason: 'this is the last rotation of the plan' };

    // Close the cycle that is finishing, then open the next one.
    await put(state.db, 'cycles', {
      ...state.cycle,
      status: state.cycleProgress.finished && !state.cycleProgress.partial && !state.cycleProgress.skipped
        ? 'complete'
        : 'partial',
      endedAtISO: nowISO(),
      localEndDate: todayISO(),
    });

    // Reused if it is already there. Moving a session into the next rotation,
    // or correcting the rotation number, creates its cycle; writing another
    // left two cycles at one sequence and loadEverything picked whichever
    // sorted first, with the moved session attached to the other.
    const existing = state.cycles.find((c) => c.sequence === to);
    if (!existing) {
      await put(state.db, 'cycles', newCycle(state.plan, { sequence: to, startedAtISO: nowISO(), localStartDate: todayISO() }));
    }
    await writeSetting(state.db, cycleSettingKeys(state.plan.meta.id).sequence, to);
    await put(state.db, 'auditLog', {
      atISO: nowISO(), entity: 'cycle', action: 'advance', from, to, reason,
    });

    await loadEverything();
    render();
    return { moved: true, from, to };
  },

  /**
   * Move one session into a different rotation.
   *
   * The repair for a session filed against the wrong rotation — which happens
   * when a rotation finished and the plan had not been moved on yet, so the
   * work went into the rotation that was already complete. The session and its
   * sets stay exactly as logged; only which rotation they count towards moves.
   *
   * The target cycle is created if the plan has not reached it yet, because the
   * common case is correcting a session into the rotation you thought you were
   * already in.
   */
  async moveSessionToCycle(logId, toSequence) {
    const log = state.logs.find((row) => row.id === logId);
    if (!log) return { moved: false, reason: 'that session is no longer here' };
    // Rotations belong to a plan. A session from another plan has no rotation
    // in this one to be moved into.
    if (!belongsTo(log, state.plan.meta.id)) {
      return { moved: false, reason: 'that session was trained under a different plan — switch to it in Settings to move it' };
    }

    // Refused rather than clamped: a blank became 0 and then rotation 1, and
    // 7.5 became a rotation with no effort mode.
    const to = Number(toSequence);
    if (!Number.isInteger(to) || to < 1 || to > state.plan.meta.rotations) {
      return { moved: false, reason: `a rotation is a whole number from 1 to ${state.plan.meta.rotations}` };
    }
    const from = log.cycleSequence ?? null;
    if (to === from) return { moved: false, reason: 'it is already in that rotation' };

    let cycle = state.cycles.find((c) => c.sequence === to);
    if (!cycle) {
      cycle = newCycle(state.plan, { sequence: to, startedAtISO: nowISO(), localStartDate: todayISO() });
      await put(state.db, 'cycles', cycle);
    }

    const moved = await patchSessionLog(state.db, logId, { cycleId: cycle.id, cycleSequence: to, blockId: blockFor(state.plan, to).id });
    await put(state.db, 'auditLog', {
      atISO: nowISO(), entity: 'sessionLogs', entityId: logId, action: 'edit',
      fields: ['cycleSequence'], previous: { cycleSequence: from },
      reason: 'moved to another rotation', restorable: false,
    });
    // The repair sheet offers this for the open session too. The Train screen's
    // copy takes the new rotation, so nothing it does next can file the work
    // under the old one.
    if (state.activeLog?.id === logId) state.activeLog = moved;

    await loadEverything();
    rebuildActiveSession();
    buildHistory();
    render();
    return { moved: true, from, to, sessionId: log.sessionId };
  },

  /**
   * Correct the rotation number by hand, with a reason recorded.
   *
   * Needed after an import, a mis-tap, or training that happened away from the
   * app. Nothing about the plan position may change silently.
   */
  async correctCycle(to, reason) {
    const correction = planCorrection({
      field: 'cycleSequence', from: state.cycle.sequence, to, reason, atISO: nowISO(), max: state.plan.meta.rotations,
    });
    if (!correction.ok) return correction;

    const existing = state.cycles.find((c) => c.sequence === to);
    if (!existing) {
      await put(state.db, 'cycles', newCycle(state.plan, { sequence: to, startedAtISO: nowISO(), localStartDate: todayISO() }));
    }
    await writeSetting(state.db, cycleSettingKeys(state.plan.meta.id).sequence, to);
    await put(state.db, 'auditLog', correction.entry);

    await loadEverything();
    render();
    return { ok: true };
  },

  /**
   * Switch to another plan.
   *
   * Nothing is deleted or rewritten. Every session ever logged stays in History
   * under the plan it was trained in, and each plan keeps its own rotation, so
   * switching back returns the old plan to exactly where it was left.
   *
   * Refused while a session is open: its sets are stored against the slots of
   * the plan it was started under, and moving those slots out from under it
   * would file the work against different exercises.
   */
  async switchPlan(planId) {
    if (!state.plans[planId]) return { ok: false, reason: 'that plan is not in this build' };
    if (planId === state.activePlanId) return { ok: false, reason: 'that plan is already active' };
    if (state.activeLog) {
      return { ok: false, reason: `Session ${state.activeLog.sessionId} is open. Finish or discard it first.` };
    }

    const from = state.activePlanId;
    const target = state.plans[planId];
    const keys = cycleSettingKeys(planId);
    const stored = await readSettings(state.db);

    // A plan never run before starts its first rotation today, and the cycle is
    // stored so its id carries the date rather than a placeholder.
    const hasCycle = alive(await getAll(state.db, 'cycles')).some((cycle) => belongsTo(cycle, planId));
    if (!hasCycle && stored[keys.sequence] == null) {
      const first = newCycle(target, { sequence: 1, startedAtISO: nowISO(), localStartDate: todayISO() });
      await put(state.db, 'cycles', first);
      await writeSetting(state.db, keys.sequence, 1);
      await writeSetting(state.db, keys.startedAtISO, first.startedAtISO);
      await writeSetting(state.db, keys.startedDate, first.localStartDate);
    }

    await writeSetting(state.db, 'activePlanId', planId);
    await put(state.db, 'auditLog', { atISO: nowISO(), entity: 'plan', action: 'switch', from, to: planId });

    state.activePlanId = planId;
    state.plan = target;
    state.trainSessionId = null;
    train.resetSessionState(state);
    state.planOpenSession = undefined;

    await loadEverything();
    await restoreActiveSession();
    buildHistory();
    render();
    return { ok: true, from, to: planId };
  },

  /**
   * Start the clock, without logging anything.
   *
   * The session has always started itself on the first tick, and still does —
   * this is not a step you have to take, and nothing refuses to work without
   * it. It exists so the warm-up can be inside the recorded session rather than
   * before it, which is the difference between "68 minutes" and "68 minutes
   * plus however long I was on the bike".
   */
  async startSession() {
    if (state.activeLog) return state.activeLog;
    const log = await ensureActiveLog();
    render();
    return log;
  },

  /**
   * Say whether this session's timestamps mean anything.
   *
   * Stored on the log, so it travels with the session and applies to it alone.
   * Everything except the timing report is unaffected either way.
   */
  async setTimingReliable(reliable) {
    if (!state.activeLog) return;
    const from = state.activeLog.timingReliable !== false;
    state.activeLog = await patchSessionLog(state.db, state.activeLog.id, { timingReliable: !!reliable });
    await put(state.db, 'auditLog', {
      atISO: nowISO(), entity: 'sessionLog', entityId: state.activeLog.id, action: 'edit',
      field: 'timingReliable', from, to: !!reliable,
    });
    render();
  },

  /* ═══════════════════════════════════════════════════════════════════════
     Repairs
     ═══════════════════════════════════════════════════════════════════════ */

  /*
   * Deleting has been recoverable since v2. Editing was not recoverable and,
   * mostly, was not possible: a session logged on the wrong day stayed on the
   * wrong day, a set logged against the wrong exercise stayed there, and a
   * session finished by a mis-tap was finished. The only repair was to delete
   * the whole thing and log it again from memory.
   *
   * Every repair below writes an audit entry naming the field, the old value
   * and the new one. Nothing about what you did changes without a record of the
   * change — the same rule the plan position has always been held to.
   */

  /** Move a session to a different date, taking its sets with it. */
  async repairSessionDate(logId, dateISO) {
    const log = state.logs.find((row) => row.id === logId);
    if (!log) throw new Error('that session no longer exists');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateISO || '')) throw new Error('that is not a date');
    const from = (log.dateISO || '').slice(0, 10);
    if (from === dateISO) return { moved: false };

    // The sets carry their own local date, which every per-day figure reads. A
    // session moved without them would sit on one day while its work sat on
    // another, and nothing would look wrong until a chart disagreed with a list.
    const sets = state.sets.filter((set) => set.sessionLogId === logId);
    await patchSessionLog(state.db, logId, { dateISO, localDate: dateISO });
    for (const set of sets) await put(state.db, 'sets', { ...set, localDate: dateISO });
    await put(state.db, 'auditLog', {
      atISO: nowISO(), entity: 'sessionLog', entityId: logId, action: 'edit',
      field: 'dateISO', from, to: dateISO, movedSets: sets.length,
    });

    await loadEverything();
    await restoreActiveSession();
    render();
    return { moved: true, from, to: dateISO, sets: sets.length };
  },

  /**
   * Move a session's start to its first set.
   *
   * For the log opened by a tap that was then undone: un-ticking deletes the
   * set but not the session, so the start instant can sit hours before any work
   * happened and every duration derived from it is wrong.
   */
  async repairSessionStart(logId) {
    const log = state.logs.find((row) => row.id === logId);
    if (!log) throw new Error('that session no longer exists');

    const stamps = state.sets
      .filter((set) => set.sessionLogId === logId && set.timestampISO)
      .map((set) => set.timestampISO)
      .sort();
    if (!stamps.length) return { moved: false };

    const from = log.startedAt;
    const to = stamps[0];
    const end = log.endedAt || stamps[stamps.length - 1];

    await patchSessionLog(state.db, logId, { startedAt: to });
    await put(state.db, 'auditLog', {
      atISO: nowISO(), entity: 'sessionLog', entityId: logId, action: 'edit', field: 'startedAt', from, to,
    });

    await loadEverything();
    await restoreActiveSession();
    buildHistory();
    render();
    return {
      moved: true,
      wasSeconds: from ? Math.round((Date.parse(end) - Date.parse(from)) / 1000) : null,
      spanSeconds: Math.round((Date.parse(end) - Date.parse(to)) / 1000),
    };
  },

  /**
   * Move a session's end to its last set, plus a rest.
   *
   * The other half of the start repair, for the sessions finished hours after
   * their last set before Finish learned to do this itself. The time Finish
   * was actually pressed is kept as `finishPressedAt`.
   */
  async repairSessionEnd(logId) {
    const log = state.logs.find((row) => row.id === logId);
    if (!log) throw new Error('that session no longer exists');
    if (!log.endedAt) return { moved: false };

    const sets = state.sets.filter((set) => set.sessionLogId === logId);
    const times = train.finishTimes(sets, log.endedAt);
    if (times.endedAtSource !== 'last-set') return { moved: false };

    const from = log.endedAt;
    await put(state.db, 'sessionLogs', {
      ...log,
      endedAt: times.endedAt,
      localEndDate: localDateOf(times.endedAt),
      finishPressedAt: log.finishPressedAt ?? from,
      endedAtSource: 'last-set',
    });
    await put(state.db, 'auditLog', {
      atISO: nowISO(), entity: 'sessionLog', entityId: logId, action: 'edit', field: 'endedAt', from, to: times.endedAt,
    });

    await loadEverything();
    rebuildActiveSession();
    buildHistory();
    render();
    const start = Date.parse(log.startedAt);
    return {
      moved: true,
      wasSeconds: Number.isFinite(start) ? Math.round((Date.parse(from) - start) / 1000) : null,
      nowSeconds: Number.isFinite(start) ? Math.round((Date.parse(times.endedAt) - start) / 1000) : null,
    };
  },

  /**
   * Reopen a finished session so it can be carried on.
   *
   * For the session ended by a mis-tap with half the work still to do. Refused
   * while another session is open, because two active sessions is the state
   * `startSessionAtomic` exists to prevent.
   */
  async reopenSession(logId) {
    if (state.activeLog) {
      return { ok: false, reason: `Session ${state.activeLog.sessionId} is already open. Finish that one first.` };
    }
    const log = state.logs.find((row) => row.id === logId);
    if (!log) return { ok: false, reason: 'that session no longer exists' };

    await patchSessionLog(state.db, logId, { endedAt: null, localEndDate: null, status: 'active', isPartial: false });
    await writeSetting(state.db, 'activeSessionLogId', logId);
    await put(state.db, 'auditLog', {
      atISO: nowISO(), entity: 'sessionLog', entityId: logId, action: 'reopen', from: log.endedAt, to: null,
    });

    await loadEverything();
    await restoreActiveSession();
    buildHistory();
    state.tab = 'train';
    render();
    return { ok: true, sessionId: log.sessionId };
  },

  /** Correct one stored set: its numbers, its note, or which exercise it was. */
  async repairSet(setId, patch) {
    const set = state.sets.find((row) => row.id === setId);
    if (!set) throw new Error('that set no longer exists');

    // What follows from the change comes with it: a set moved to another lift
    // takes that lift's bodyweight rule, and RIR follows RPE.
    const log = state.logs.find((row) => row.id === set.sessionLogId);
    patch = correctionFor(set, patch, {
      exercises: state.plan.exercises,
      daily: state.daily,
      fallbackBodyweight: state.settings.bodyweight,
      dateISO: (log?.localDate || log?.dateISO || '').slice(0, 10) || null,
    });

    const changed = Object.entries(patch).filter(([key, value]) => (set[key] ?? null) !== (value ?? null));
    if (!changed.length) return { changed: 0 };

    // The estimate is recomputed from the stored numbers on every read, so
    // nothing derived has to be corrected alongside them. That is the whole
    // reason nothing derived is ever stored.
    await put(state.db, 'sets', { ...set, ...patch });
    await applyAttemptMax(set, { ...set, ...patch });
    for (const [field, to] of changed) {
      await put(state.db, 'auditLog', {
        atISO: nowISO(), entity: 'set', entityId: setId, action: 'edit', field, from: set[field] ?? null, to: to ?? null,
      });
    }

    await loadEverything();
    rebuildActiveSession();
    buildHistory();
    render();
    return { changed: changed.length };
  },

  /** Remove one set, recoverably. */
  async deleteSet(setId, { reason = null } = {}) {
    const set = state.sets.find((row) => row.id === setId);
    await softDeleteRow(state.db, 'sets', setId, { reason });
    if (set) await applyAttemptMax(set, { ...set, deletedAtISO: nowISO() });
    await loadEverything();
    rebuildActiveSession();
    buildHistory();
    render();
  },

  /**
   * Today's readiness. Applied to the resolved session, never stored as plan.
   *
   * Three things had to be true here and only the first one was.
   *
   * It is stored on the session log, and updated when it changes. The log used
   * to stamp whatever readiness was showing when the *first set* was saved and
   * never look again, so training a yellow day that you flagged after your
   * first set was filed in history as a normal one.
   *
   * It survives a reload, restored from that log. It used to reset to normal
   * while the session stayed open, which silently un-trimmed the session you
   * were half way through.
   *
   * And it refuses a change that would reattribute work you have already
   * logged. See `readinessWouldReindex`.
   */
  async setReadiness(value) {
    const from = state.readiness || 'normal';
    if (value === from) return;

    if (state.loggedSets.size && train.readinessWouldReindex(state, value)) {
      openSheet(`<div class="ttl">Not changed</div>
        <p style="text-align:center;margin:14px 0 6px;font-size:14px;color:var(--ink)">You have <b>${
          state.loggedSets.size
        } set${state.loggedSets.size === 1 ? '' : 's'}</b> logged, and a <b>${escape(
          value
        )}</b> day removes an exercise from this session.</p>
        <p style="text-align:center;font-size:13px">Sets are stored against their position in the session, so dropping
        an exercise would shift every set after it onto the wrong lift. Nothing has been changed.</p>
        <p style="text-align:center;font-size:13px">If today really is a ${escape(
          value
        )} day, finish this session and log the rest as a fresh one — or delete it from History and start again.</p>
        <button class="big mt" data-act="sheet-close">Leave it on ${escape(from)}</button>`);
      return;
    }

    state.readiness = value;
    if (state.activeLog) {
      state.activeLog = await patchSessionLog(state.db, state.activeLog.id, { readiness: value });
      // `entityId`, like every other entry. As its own `id` it was stored over
      // whatever entry had that number already.
      await put(state.db, 'auditLog', {
        atISO: nowISO(), entity: 'sessionLog', action: 'readiness', entityId: state.activeLog.id, from, to: value,
      });
    }
    render();
  },

  /**
   * A plain JSON file with every record in it, offered before anything is lost.
   *
   * It is complete, photos included, so it counts as a backup. The one taken
   * before an import does not: what is about to be stored is not in it. And
   * that one may be a file Bulk cannot read back, unless it `isOnlyOne`: then
   * nothing goes on.
   * The answer is the name of the file.
   */
  async downloadBackup({ label = 'backup', isOnlyOne = label === 'backup' } = {}) {
    refuseInDemo();
    const now = new Date();
    const counts = label === 'backup';
    const taken = withoutStraySets(await takeSnapshot());
    const payload = counts ? withStamp(taken, backupStamp(now)) : taken;
    const bytes = new TextEncoder().encode(JSON.stringify(payload, null, 2));
    const name = backupName(now, 'json').replace('backup', label);
    handOver({ bytes, name, type: 'application/json', restorable: !isOnlyOne || canBeRestored(bytes) });
    if (counts) await storeSettings(backupStamp(now));
    return name;
  },

  /**
   * Step one: read and check. Nothing is written.
   *
   * v1 cleared and repopulated each store the moment a file was chosen, one
   * store at a time, with no validation and no way back. Importing into a
   * populated database silently replaced settings and any store the archive
   * happened to contain.
   *
   * What adding it would do is worked out here too, on the log as it is now, so
   * that he reads it before he decides. It is worked out again when he does.
   */
  async stageImport(file) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    let parsed;
    try {
      parsed = parseImport(bytes);
    } catch (error) {
      // A picture, or half a download. Nothing failed to save, so it is said
      // where the other problems of a file are said.
      state.pendingImport = null;
      return { ok: false, message: error.message, problems: [], warnings: [] };
    }
    const taken = await takeSnapshot();
    const current = countsIn(taken.data);
    const report = validateImport(parsed, { current, oddNumbers: 'say' });
    const adds = report.ok ? whatAddingDoes(taken, parsed) : null;
    state.pendingImport = report.ok
      ? {
          parsed,
          report,
          name: file.name,
          madeAt: spokenTime(report.takenAtISO, new Date()),
          isEmptyHere: isEmptyLog(current),
          adds,
          finishFirst: finishFirst(adds),
        }
      : null;
    return report;
  },

  /** The same first step for the older copy that was set aside. */
  async stageOlderCopy() {
    const copy = readCopy(copyStorage(), 'kept');
    const adds = copy.ok ? whatAddingDoes(await takeSnapshot(), copy.snapshot) : null;
    state.pendingImport = copy.ok
      ? {
          parsed: copy.snapshot,
          copy: { ...copy, savedAt: spokenTime(copy.atISO, new Date()) },
          adds,
          finishFirst: finishFirst(adds),
        }
      : null;
    return copy;
  },

  /**
   * Step two: add it to the log. Nothing here goes away.
   *
   * A file and the older copy both come through this. When it is in, there is a
   * new file with both logs in it, because no file has that yet.
   */
  async addStagedImport() {
    const staged = state.pendingImport;
    // A second tap on the same button, while the first is being done.
    if (!staged && changing) return null;
    if (!staged) throw new Error('Choose the backup again. Nothing has been changed.');
    state.pendingImport = null;

    const result = await changeEverything(async () => {
      await countLog();
      const { combined, report } = await bringIn(staged.parsed);
      const taken = await takeSnapshot();
      const check = verifyAgainst(combined, taken);
      await keepWhatTheFileLacks(taken);
      ask(null);
      await adoptWithDrafts();
      return { report, check };
    });
    // When everything in the older copy is in the log now, it has been answered.
    // Also when that came with a file: the line on Train then offered nothing.
    if (result.check.ok && (staged.copy || (await olderCopyIsInTheLog()))) await forgetOlderCopy();
    state.fileNote = '';
    render();
    if (!result.report.nothingNew) saveFileAfterwards();
    return result;
  },

  /**
   * Step two, the other choice: replace everything, in one transaction across
   * every affected store. Either the whole restore lands or the database is
   * untouched.
   *
   * A safety export is taken first, because the thing being replaced is the
   * only copy of months of training. The second copy keeps it as well. Where
   * there is none, that file is all that is left and nobody knows whether it
   * arrived: `file` is its name then, and nothing is replaced before he has
   * looked.
   */
  async applyStagedImport({ sawTheFile = false } = {}) {
    refuseInDemo();
    const staged = state.pendingImport;
    if (!staged) throw new Error('nothing staged to import');

    if (!sawTheFile) {
      const copy = await writeCopy(copyStorage(), takeSnapshot, { appVersion: state.buildVersion });
      const file = await ctx.downloadBackup({ label: 'before-import', isOnlyOne: !copy.ok });
      if (!copy.ok) return { file };
    }

    return changeEverything(async () => {
      await countLog();
      const restored = await applyImport(state.db, staged.parsed, { withTransaction, request });
      const modes = staged.report.modes || {};
      state.pendingImport = null;
      await keepWhatTheFileLacks(await takeSnapshot());
      ask(null);

      // The backup's settings are now the settings: its active plan, each plan's
      // rotation pointer, its units. Re-read all of them, not just the records.
      await adoptStoredState();
      render();
      return { restored, modes };
    });
  },

  /* ═══════════════════════════════════════════════════════════════════════
     The answers about an empty log, and the copies
     ═══════════════════════════════════════════════════════════════════════ */

  /**
   * "Put it back": the second copy becomes the log again.
   *
   * In one transaction, like every import, and compared with the copy when it
   * is in. The copy stays until that comparison is right.
   */
  async putCopyBack() {
    const { question } = state;
    if (question?.kind !== 'copy' || changing) return null;

    const check = await changeEverything(async () => {
      await countLog();
      const { combined } = await bringIn(question.snapshot, { asItWas: true });
      const compared = verifyAgainst(combined, await snapshot(state.db));
      ask(null);
      await adoptWithDrafts();
      return compared;
    });
    if (question.slot === 'kept' && check.ok) await forgetOlderCopy();
    else await copyNow();
    render();
    return { check, back: question };
  },

  /**
   * "Start empty", and "I'm new here". The copy is set aside, not deleted.
   *
   * What this page still has and no copy could be made of goes into a file
   * first, and nothing else happens until he has seen that file. Whether a
   * download arrived is something only he can say. Starting empty is not a way
   * to lose a log.
   */
  async startEmpty({ sawTheFile = false } = {}) {
    const { question } = state;
    const stored = await question?.stored;
    if (stored && !stored.ok && !sawTheFile) {
      const file = await buildBackup(question.snapshot, { now: new Date(), appVersion: state.buildVersion });
      handOver(file);
      return { file: file.name };
    }
    let isBack = false;
    await changeEverything(async () => {
      // Another page of Bulk can have put the log back meanwhile. Then this page
      // said "Bulk is empty now" over his whole log.
      isBack = !isEmptyLog(await countLog());
      if (!isBack) {
        await markStartedFresh();
        // After the line above, which fails on a full phone. The question is then
        // still there, and so is the copy that it is about.
        await keepCopy(copyStorage());
        lastTaken = null;
      }
      ask(null);
      await adoptStoredState();
    });
    readAboutCopies();
    render();
    return { isBack, waits: state.copies.kept };
  },

  /** The older copy as a file, before it is deleted. It may be the only place where those workouts are. */
  async saveOlderCopy() {
    refuseInDemo();
    const copy = readCopy(copyStorage(), 'kept');
    if (!copy.ok) throw new Told(copy.message);
    const file = await buildBackup(copy.snapshot, { now: new Date(), appVersion: state.buildVersion });
    const name = file.name.replace('backup', 'older-copy');
    handOver({ ...file, name });
    return name;
  },

  /**
   * "Delete that copy", the other answer about the older copy. Only after he has
   * seen it as a file: nothing but emptying the bin destroys anything in this app.
   */
  async deleteOlderCopy() {
    refuseInDemo();
    await dropCopy(copyStorage(), 'kept');
    state.pendingImport = null;
    copySoon();
    readAboutCopies();
    render();
  },

  /**
   * Ask the browser again to keep the log. Its answer can change: when he put a
   * star on Bulk's address in Chrome, the next question is answered with yes.
   */
  async protectStorage() {
    state.storage = { ...state.storage, ...(await requestPersistentStorage()) };
    // After the two steps he comes back to this page. It asks again by itself.
    state.askToProtectAgain = !state.storage.persisted;
    paintBackups();
    return state.storage.persisted;
  },

  /** "Not now" on that line. It is back in a week. */
  async putProtectAway() {
    await storeSettings({ protectPutAwayAtISO: nowISO() });
    render();
  },

  /** "Save a file". He asked for this one, so what goes wrong is reported like any other tap. */
  async saveBackupFile() {
    refuseInDemo();
    const file = await makeBackupFile().catch((error) => {
      if (error instanceof Told) throw error;
      throw new Told('The file could not be made. Your log is fine. Try "Send a copy" instead.', { cause: error });
    });
    render();
    return file;
  },

  async setFileAfterWorkout(on) {
    await storeSettings({ backupAfterWorkout: on });
    render();
  },

  /**
   * Hand a copy to another app, so that the log is not only on this phone.
   *
   * "Sent" is all that is known: the other app does not say what it did with
   * the file. Where no app can be asked, the copy is downloaded instead, and
   * then it has not left the phone and is not counted as sent.
   */
  async sendCopy() {
    refuseInDemo();
    const copy = buildSendCopy(await takeSnapshot(), { now: new Date(), appVersion: state.buildVersion });
    const files = typeof File === 'function' ? [new File([copy.text], copy.name, { type: copy.type })] : [];
    if (copy.restorable && files.length && navigator.canShare?.({ files })) {
      try {
        await navigator.share({ files });
        await storeSettings(copy.stamp);
        render();
        return { sent: true };
      } catch (error) {
        // He closed the list of apps, or tapped twice. Neither is an error.
        if (['AbortError', 'InvalidStateError'].includes(error?.name)) return { cancelled: true };
        console.warn(error);
      }
    }
    handOver(copy);
    return { sent: false, name: copy.name };
  },

  /** Read a backup and compare its contents with what is stored. Writes nothing. */
  async verifyBackup(file) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const parsed = parseImport(bytes);
    // Compared with what a backup has in it, or every one would be called wrong.
    const live = withoutStraySets(await snapshot(state.db));
    return verifyAgainst(parsed, live);
  },

  /**
   * Everything the app stores, settings included, in one transaction.
   *
   * Settings used to be spared, and they hold where you are in each plan:
   * `cycleSequence`, `cycleSequence@flopip-2`, the start dates and which plan
   * is active. After an erase the plan resumed at rotation N with no history
   * behind it. Erase means a fresh install now, for both plans.
   */
  async eraseEverything() {
    return changeEverything(async () => {
      await withTransaction(state.db, [...ALL_STORES], 'readwrite', emptyOnPurpose);
      // Both copies too, or the next start would offer to bring back what he
      // erased. After the commit: an erase that failed must not cost him those.
      lastTaken = null;
      await dropCopy(copyStorage(), 'both');
      train.resetSessionState(state);
      await adoptStoredState();
      readAboutCopies();
    });
  },

  showExercise(id) {
    const x = state.plan.exercises[id];
    const muscles = Object.entries(x.m)
      .sort(([, a], [, b]) => b - a)
      .map(([m, w]) => `<span class="tag ${w >= 0.9 ? 'p' : ''}">${escape(state.plan.muscles[m].label)}${w < 1 ? ` (${w})` : ''}</span>`)
      .join('');

    openSheet(`<div class="ttl">${escape(x.name)}</div>
      <div style="margin-top:12px">${muscles || '<span class="tag">no counted stimulus</span>'}</div>
      <p style="margin-top:12px">${escape(x.why)}</p>
      <h3>How</h3><ul style="margin:0;padding-left:18px;font-size:13.5px;color:var(--ink2);line-height:1.6">${x.how
        .map((h) => `<li>${escape(h)}</li>`)
        .join('')}</ul>
      ${x.watch ? `<div class="cue mt">${escape(x.watch)}</div>` : ''}
      <h3>Substitutes</h3><p style="margin:0">${x.subs.map(escape).join(' · ')}</p>
      <h3>Rest</h3><p style="margin:0">${x.defaultRestSec} seconds${
        x.tracksMax ? ` · max confidence: ${x.maxConf === 'high' ? 'high' : 'indicative only'}` : ' · no stored max'
      }</p>
      <button class="big ghost mt" data-act="sheet-close">Close</button>`);
  },
};

/* ═══════════════════════════════════════════════════════════════════════
   Where you are, and how back works
   ═══════════════════════════════════════════════════════════════════════ */

/*
 * Android's back button is a system gesture, and an installed PWA that ignores
 * it closes instead of going back — which, four levels into the Plan screen, is
 * the difference between a step backwards and losing your place entirely.
 *
 * Every move between screens pushes a history entry describing where you are.
 * Back pops it and the app re-renders from what popped, so the browser's own
 * stack is the source of truth rather than a second one kept alongside it. An
 * open sheet is a level too: back closes the sheet before it changes screen,
 * because that is what the gesture means when something is covering the page.
 */
const VIEW_KEYS = ['tab', 'progressSection', 'planSection', 'logSection', 'bodySection', 'historyFilter', 'historyStatus', 'logSessionId', 'tipOpen'];

const currentView = () => Object.fromEntries(VIEW_KEYS.map((key) => [key, state[key] ?? null]));

function applyView(view) {
  for (const key of VIEW_KEYS) state[key] = view?.[key] ?? null;
  state.historyFilter = state.historyFilter || 'all';
  state.historyStatus = state.historyStatus || 'active';
  state.tab = state.tab || 'train';
}

/** Move to a screen, recording it so back can return here. */
function goTo(patch, { replace = false } = {}) {
  const next = { ...currentView(), ...patch };

  // Moving to a different bottom section starts that section at its own top.
  if (patch.tab && patch.tab !== state.tab) {
    next.progressSection = patch.progressSection ?? null;
    next.planSection = patch.planSection ?? null;
    next.tipOpen = patch.tipOpen ?? null;
    next.logSection = patch.logSection ?? null;
    next.bodySection = patch.bodySection ?? null;
  }

  applyView(next);
  closeSheet();
  try {
    // `window.` is not decoration here: this module imports the History *screen*
    // as `history`, which shadows the global. Without the prefix this reads as
    // ui/history.js and throws "history.replaceState is not a function" during
    // boot, which takes the whole app down.
    // A sheet closed on the way here leaves an entry: the new screen takes it
    // over rather than pushing past it. See "one sheet replacing another".
    if (keepClosingSheetEntry() || replace) window.history.replaceState({ view: next }, '');
    else window.history.pushState({ view: next }, '');
  } catch {
    // A browser that refuses the history entry still navigates; it just cannot
    // offer back. Never a reason to fail the tap itself.
  }
  render();

  // Landing on the top of a forty-item accordion is not arriving at the entry
  // you were sent to. When a view names one, go to it instead.
  //
  // On the next frame, because closing a sheet gives its history entry back and
  // that navigation is asynchronous: scrolling now would be undone by it.
  window.scrollTo(0, 0);
  if (next.tipOpen) requestAnimationFrame(scrollToOpenTip);
}

/**
 * Put the opened knowledge entry below whatever is stuck to the top.
 *
 * `scrollIntoView` puts it at the top of the viewport, which on this screen is
 * underneath the title bar and the section tabs — so you land in the middle of
 * the entry's second paragraph with no idea which entry you are in. The tabs
 * wrap to two rows on a narrow phone, so the offset is measured rather than
 * guessed at.
 */
function scrollToOpenTip() {
  const target = document.getElementById('tip-open');
  if (!target) return;
  const stuck = [...document.querySelectorAll('.top, .subnav')].reduce(
    (lowest, el) => Math.max(lowest, el.getBoundingClientRect().bottom),
    0
  );
  window.scrollTo({ top: window.scrollY + target.getBoundingClientRect().top - stuck - 8 });
}

/*
 * A covering sheet is a level of its own.
 *
 * It gets a real history entry when it opens, because back with something over
 * the page has to mean "close that", and it can only mean that if there is an
 * entry to spend. Without one — on the first screen, before any navigation —
 * the back gesture went straight past the app, which on an installed PWA means
 * closing it with a set editor open.
 *
 * Closing a sheet by tapping spends the entry too, so the stack does not grow
 * a stale level per sheet. `ignoreNextPop` stops that from recursing: when the
 * close was itself caused by a back press, the entry is already gone.
 *
 * ONE SHEET REPLACING ANOTHER. Closing a sheet and opening the next one (or
 * moving to another screen) in the same tap used to call `history.back()`
 * and then `pushState()` straight after it. `back()` is asynchronous, so it
 * landed after the push: the new sheet's entry was the one spent, and the
 * next close stepped back over a real screen. Closing "Rotation 7" that way
 * left the app for `about:blank`, and Back after a record celebration skipped
 * the Log. So the give-back waits a task, and whatever opens in the meantime
 * takes over the entry that is already there instead of pushing another.
 * One Back always closes one sheet.
 */
let sheetEntry = false;
let ignoreNextPop = false;
let givingBack = null;

/** A sheet closed by a tap and not replaced: give its history entry back. */
function giveBackSheetEntry() {
  givingBack = null;
  ignoreNextPop = true;
  try {
    window.history.back();
  } catch {
    ignoreNextPop = false;
  }
}

/**
 * Something opened in the same tap as a sheet closed: keep the closed sheet's
 * entry rather than giving it back. True when there was one to keep.
 */
function keepClosingSheetEntry() {
  if (!givingBack) return false;
  clearTimeout(givingBack);
  givingBack = null;
  return true;
}

function onSheetOpen() {
  if (sheetEntry) return;
  sheetEntry = true;
  try {
    if (keepClosingSheetEntry()) window.history.replaceState({ sheet: true, view: currentView() }, '');
    else window.history.pushState({ sheet: true, view: currentView() }, '');
  } catch {
    sheetEntry = false;
  }
}

function onSheetClose({ fromBack }) {
  // Backdrop, back button or anything else: a set half-typed in the editor is
  // kept for when that row is opened again. See `keepStepDraft`.
  train.keepStepDraft(state);
  if (!sheetEntry) return;
  sheetEntry = false;
  if (fromBack) return;
  givingBack = setTimeout(giveBackSheetEntry, 0);
}

/*
 * Two things the on-screen keyboard breaks, and neither can be fixed in CSS
 * alone.
 *
 * The sheet is anchored to the bottom of the *layout* viewport, which the
 * keyboard covers rather than shrinks — so "Log this set" ended up behind it
 * and every single set needed a scroll before it could be saved. visualViewport
 * reports how much is actually visible; the difference is the keyboard, and the
 * sheet is lifted by exactly that. Browsers without visualViewport keep the old
 * behaviour rather than getting a guess.
 *
 * And a number box that already holds 9 appends when you type 10, giving 910 or
 * 109 depending on where the caret landed. Selecting the contents on focus
 * makes the first keystroke replace them, which is what typing into a field
 * showing a current value is universally taken to mean. Deferred a frame
 * because Android Chrome moves the caret itself after focus.
 */
/*
 * The elapsed clock on the Train screen.
 *
 * Same rule as the rest timer, for the same reason: the element carries the
 * instant the session started and every repaint subtracts it from Date.now().
 * Nothing accumulates, so a throttled or suspended interval costs a late
 * redraw and never a wrong number. The element is rewritten by every render,
 * which is why this reads it from the DOM each time rather than holding a
 * reference to it.
 */
function paintSessionClock() {
  const el = document.getElementById('sess-elapsed');
  const since = el?.dataset.since;
  if (!el || !since) return;
  const seconds = Math.max(0, (Date.now() - Date.parse(since)) / 1000);
  const value = Math.round(seconds);
  const h = Math.floor(value / 3600);
  const m = Math.floor((value % 3600) / 60);
  const sec = value % 60;
  el.textContent = h
    ? `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`
    : `${m}:${String(sec).padStart(2, '0')}`;
}

function wireSessionClock() {
  setInterval(paintSessionClock, 1000);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) paintSessionClock();
  });
  window.addEventListener('focus', paintSessionClock);
}

/**
 * The app must not go on believing it is yesterday.
 *
 * An installed PWA is resumed, not reloaded, so nothing here can be worked out
 * once at boot and trusted afterwards.
 */
function wireDayRollover() {
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) rollOverIfNeeded();
  });
  window.addEventListener('focus', () => rollOverIfNeeded());
  setInterval(rollOverIfNeeded, 60000);
}

function wireKeyboardHandling() {
  const viewport = window.visualViewport;
  if (viewport) {
    const fit = () => {
      const covered = Math.max(0, window.innerHeight - viewport.height - viewport.offsetTop);
      // Ignore the few pixels a URL bar contributes; only a keyboard is worth moving for.
      document.documentElement.style.setProperty('--kb', `${covered > 120 ? covered : 0}px`);
    };
    viewport.addEventListener('resize', fit);
    viewport.addEventListener('scroll', fit);
    fit();
  }

  document.addEventListener('focusin', (event) => {
    const el = event.target;
    if (!(el instanceof HTMLInputElement)) return;
    if (el.dataset.pick === undefined) return;
    requestAnimationFrame(() => {
      try {
        el.select();
      } catch {
        // Some browsers refuse select() on a number input. Not worth failing a tap over.
      }
    });
  });
}

function wireBackButton() {
  setSheetHooks({ onOpen: onSheetOpen, onClose: onSheetClose });

  // This app decides where every navigation lands — `goTo` scrolls to the top,
  // or to the entry it was sent to. Left on 'auto', the browser also restores
  // whatever scroll position it remembers for a history entry, asynchronously,
  // and whichever lands second wins. Closing a sheet spends a history entry, so
  // a link inside one (the calculator's "how this maths works") scrolled to its
  // target and was then yanked back to zero a frame later.
  try {
    window.history.scrollRestoration = 'manual';
  } catch {
    // Not supported. The only cost is the jump this prevents.
  }
  window.history.replaceState({ view: currentView() }, '');

  window.addEventListener('popstate', (event) => {
    // His own Back, in the moment between a tap closing a sheet and that sheet
    // giving its entry back: the gesture already spent it.
    if (keepClosingSheetEntry()) return;
    // Our own doing: a sheet was closed by a tap and gave its entry back.
    if (ignoreNextPop) {
      ignoreNextPop = false;
      return;
    }
    if (sheetIsOpen()) {
      sheetEntry = false;
      closeSheet({ fromBack: true });
      render();
      return;
    }
    if (event.state?.view) {
      applyView(event.state.view);
      render();
      window.scrollTo(0, 0);
    }
  });
}

const globalActions = {
  'reload-app'() {
    location.reload();
  },

  /** "Save as the working max" on the question a far-off made attempt asks. */
  async 'confirm-attempt-max'(ctx, data) {
    const set = state.sets.find((row) => String(row.id) === String(data.id));
    closeSheet();
    if (set && set.attemptResult === 'made' && !set.deletedAtISO) await writeAttemptMax(set, { confirmed: true });
    render();
  },

  /**
   * Which build is this, and is it whole?
   *
   * Reached from the version in the header. Everything here answers a question
   * that used to need a developer: what am I running, is an update waiting,
   * are all the offline files actually present, and where does this data live.
   */
  'about-build'() {
    const from = state.buildVersion;
    const to = state.updateVersion;
    const shell = state.shellReport;

    openSheet(`<div class="ttl">This build</div>
      <p style="text-align:center;font-size:30px;font-weight:800;margin:14px 0 2px;letter-spacing:-.02em;font-variant-numeric:tabular-nums">${escape(
        from || 'not cached'
      )}</p>
      <p style="text-align:center;font-size:13px;margin:0 0 12px">${
        from
          ? 'the version running on this device right now'
          : 'served straight from a development machine, with the offline shell switched off so every edit is visible'
      }</p>
      ${
        to && to !== from
          ? `<div class="flag f-info"><i>i</i><span><b>${escape(from)} → ${escape(to)}</b> is downloaded and waiting.
              Applying it reloads the app. It replaces code only — the update path never opens your database.</span></div>
             <button class="big mt" data-act="apply-update">Update now — take ${escape(to)}</button>`
          : from
            ? flag('ok', '✓', '<b>This is the newest build this device has seen.</b> The app checks for a new one every time it starts.')
            : ''
      }
      ${
        shell
          ? flag(
              shell.offline ? 'warn' : 'ok',
              shell.offline ? '!' : '✓',
              shell.offline
                ? `<b>Offline shell not verified.</b> There was no connection to check against. The app still runs on what is already cached.`
                : `<b>Offline shell complete — ${shell.checked} files.</b>${
                    shell.restored ? ` ${shell.restored} were missing and have been put back.` : ' Nothing was missing.'
                  } This is what lets the app run with no signal, and with the website gone.`
            )
          : ''
      }
      <h3>Where this data lives</h3>
      ${deviceIsolationNote()}
      <p class="hint">Plan <b>${escape(state.plan.meta.id)}</b> · plan format ${state.plan.format} ·
        database v${state.integrity?.formatVersion ?? '—'}</p>
      <button class="big ghost mt" data-act="sheet-close">Close</button>`);
  },

  /**
   * Into and out of demo mode.
   *
   * Both directions reload. The database handle, the write lock and every
   * derived thing in `state` are decided during boot, and re-deriving them in
   * place would be a second code path doing the same job as the first — the
   * kind that works until the day it does not. A reload has one path, and it is
   * the one that runs every time the app starts.
   */
  'demo-on'() {
    openSheet(`<div class="ttl">Turn on demo mode</div>
      <p style="text-align:center;font-size:13.5px;margin:14px 0 10px;color:var(--ink)">Every screen and chart fills
      with <b>twelve rotations of invented training</b>, so you can see what the app looks like with a history behind it.</p>
      ${flag('ok', '✓', `<b>Your real data is not at risk, by construction.</b> Demo data lives in a separate database. While
        demo mode is on the app does not open your real log at all — so there is nothing for it to damage, and turning
        demo mode off gives it back exactly as it is now.`)}
      ${flag('ok', '✓', `<b>Nothing can be logged.</b> Writing is switched off at the database, not hidden in the screens.
        A save button that still works would fail loudly rather than quietly succeed.`)}
      ${flag('info', 'i', `<b>It is unmistakable.</b> An orange band sits in the header on every screen until you turn it off.`)}
      <button class="big mt" data-act="demo-on-confirm">Show me the demo</button>
      <button class="big ghost mt" data-act="sheet-close">Cancel</button>`);
  },

  'demo-on-confirm'() {
    if (!setDemoMode(true)) {
      openSheet(`<div class="ttl">Could not switch</div>
        <p style="text-align:center;font-size:13.5px;margin:14px 0">This browser will not let the app remember the
        setting, so demo mode cannot be turned on. Your data is untouched.</p>
        <button class="big mt" data-act="sheet-close">Close</button>`);
      return;
    }
    location.reload();
  },

  'demo-off'() {
    setDemoMode(false);
    location.reload();
  },

  /** The rotation chip goes where the rotation is explained. */
  'chip-tap'() {
    state.tab = 'plan';
    state.planSection = null;
    closeSheet();
    render();
    // After the render, or the anchor does not exist yet.
    requestAnimationFrame(() => {
      document.getElementById('periodisation')?.scrollIntoView({ block: 'start' });
    });
  },

  /**
   * Apply a waiting build. The worker swaps, `controllerchange` fires, and the
   * page reloads once — so every module comes from the same new version rather
   * than a mix of the two.
   */
  async 'apply-update'() {
    if (state.activeLog && !confirm('You have a session open. Updating reloads the app and anything not yet logged is lost. Update anyway?')) {
      return;
    }
    const registration = await navigator.serviceWorker?.getRegistration();
    if (registration?.waiting) registration.waiting.postMessage('apply-update');
    // It took over already, while his log was gone and no page was reloaded.
    else if (navigator.serviceWorker?.controller) location.reload();
  },

  async 'advance-cycle'(ctx) {
    const result = await ctx.advanceCycle();
    closeSheet();
    if (result.moved) {
      // The rotation moved, so the screen behind the sheet has to move with it
      // — otherwise you close this and are still looking at the old rotation's
      // session picker.
      state.trainSessionId = state.position.nextSessionId;
      render();
      openSheet(`<div class="ttl">Rotation ${result.to}</div>
        <p style="text-align:center;font-size:14px;margin:14px 0 4px;color:var(--ink)">${escape(state.block.name)}</p>
        <p style="text-align:center;font-size:13px">${escape(state.block.theme)}</p>
        ${
          state.effortMode === 'high' || state.effortMode === 'standard'
            ? `<p style="text-align:center;font-size:13px">Effort mode this rotation: <b>${escape(state.effortMode)} failure</b>.</p>`
            : ''
        }
        <button class="big mt" data-act="sheet-close">Start</button>`);
    }
  },

  'open-cycle-control'(ctx) {
    openSheet(`<div class="ttl">Where the plan is</div>
      <p style="text-align:center;font-size:13px;margin:12px 0 4px">Rotation <b>${state.cycle.sequence}</b> of ${
        state.plan.meta.rotations
      } · ${escape(state.block.name)}</p>
      <p style="text-align:center;font-size:13px">${state.cycleProgress.complete} of ${
        state.plan.meta.rotationOrder.length
      } sessions done this rotation</p>
      <div class="mt"><label for="cycle-to">Set the rotation number</label>
        <input id="cycle-to" type="number" min="1" max="${state.plan.meta.rotations}" value="${state.cycle.sequence}"></div>
      <div class="mt"><label for="cycle-why">Why</label>
        <input id="cycle-why" type="text" placeholder="Trained away from the app, imported twice…"></div>
      ${
        state.cycleProgress.finished
          ? `<div class="flag f-ok" style="margin-top:10px"><i>✓</i><span><b>Rotation ${
              state.cycle.sequence
            } is finished.</b>${
              state.boundary.atBoundary
                ? ` It also ends <b>${escape(state.boundary.fromName)}</b> — review your working maxes before moving on.`
                : ''
            }</span></div>
          <button class="big mt" data-act="advance-cycle">Start rotation ${state.cycle.sequence + 1}</button>`
          : ''
      }
      <p class="hint">Corrections are recorded with their reason. Nothing about the plan position changes silently.</p>
      <button class="big${state.cycleProgress.finished ? ' ghost' : ''} mt" data-act="correct-cycle">Correct it</button>
      <button class="big ghost mt" data-act="sheet-close">Cancel</button>`);
  },

  async 'correct-cycle'(ctx) {
    const to = Number(document.getElementById('cycle-to')?.value);
    const reason = document.getElementById('cycle-why')?.value?.trim();
    const result = await ctx.correctCycle(to, reason);

    if (!result.ok) {
      openSheet(`<div class="ttl">Not changed</div>
        <p style="text-align:center;font-size:14px;margin:14px 0;color:var(--ink)">${escape(result.reason)}</p>
        <button class="big mt" data-act="sheet-close">Close</button>`);
      return;
    }
    closeSheet();
    render();
  },

  readiness(ctx, data) {
    return ctx.setReadiness(data.id);
  },

  tab(_ctx, data) {
    goTo({ tab: data.tab });
  },
  settings() {
    goTo({ tab: 'set' });
  },
  'sheet-close'() {
    closeSheet();
    render();
  },
  'discard-session'(_ctx, data) {
    if (!state.activeLog) return;
    const next = data.next || '';
    openSheet(`<div class="ttl">Discard session ${escape(state.activeLog.sessionId)}</div>
      <p style="text-align:center;margin:14px 0 6px;font-size:14px;color:var(--ink)">Move this session and its <b>${
        state.loggedSets.size
      } logged set${state.loggedSets.size === 1 ? '' : 's'}</b> to Recently deleted?</p>
      <p style="text-align:center;font-size:13px">The clock will stop. Nothing is permanently erased: you can restore the session from Log → Bin until you empty it.</p>
      <button class="big danger mt" data-act="confirm-discard-session"${
        next ? ` data-next="${escape(next)}"` : ''
      }>Move to Recently deleted</button>
      <button class="big ghost mt" data-act="sheet-close">Keep session</button>`);
  },
  async 'confirm-discard-session'(ctx, data) {
    const id = state.activeLog?.id;
    if (id == null) return;
    await ctx.deleteEntry('session', id, { reason: 'discarded while active' });
    if (data.next) {
      state.trainSessionId = data.next;
      state.exOpen = new Set(['0']);
      state.cleared = new Set();
    }
    closeSheet();
    render();
  },
  'rest-skip'() {
    stopRest();
  },
  'rest-toggle'() {
    toggleTimer();
  },
  'rest-reset'() {
    resetTimer();
  },
  'rest-expand'(_ctx, _data, event) {
    // A drag of the bubble ends in a click the browser sends anyway. The bubble
    // marks it, and it is ignored here rather than opening the panel every time
    // you move the thing out of your way.
    if (document.getElementById('rest-bubble')?.dataset.suppressClick) return;
    setTimerView('full');
  },
  'rest-collapse'() {
    setTimerView('bubble');
  },
  'rest-custom'(ctx) {
    openCustomTimer(ctx);
  },
  'rest-custom-start'() {
    const minutes = Number(document.getElementById('tmin')?.value) || 0;
    const seconds = Number(document.getElementById('tsec')?.value) || 0;
    const total = Math.min(60 * 60, Math.max(5, minutes * 60 + seconds));
    setCountdown(total);
    closeSheet();
  },
  'rest-preset'(_ctx, data) {
    setCountdown(Number(data.sec));
  },
  'rest-adjust'(_ctx, data) {
    adjustRest(Number(data.sec));
  },
  'rest-mode'(_ctx, data) {
    setTimerMode(data.id);
  },
  'open-timer'() {
    openTimerPanel();
  },
  async unit(_ctx, data) {
    const from = state.settings.unit;
    const to = data.id;
    if (from === to) return;

    // Convert anything typed but not yet saved, so the number on screen keeps
    // meaning the same weight.
    const convert = (text) => {
      const parsed = parseNumber(text);
      if (parsed == null) return text;
      const kg = fromDisplay(parsed, from);
      return String(Math.round(toDisplay(kg, to) * 10) / 10);
    };
    state.draft.bodyweight = convert(state.draft.bodyweight);
    state.bodyDraft.bodyweight = convert(state.bodyDraft.bodyweight);

    state.settings.unit = to;
    await writeSetting(state.db, 'unit', to);
    render();
  },

  /**
   * Centimetres or inches, for tape measurements.
   *
   * A view setting and nothing more. Every measurement is written to the
   * database in centimetres whatever this says, and the entry form stays in
   * centimetres too — the owner logs in cm and wants to *read* in inches, and a
   * form that silently changed unit under him is how a cm number gets typed
   * into an inches box.
   */
  async lengthUnit(_ctx, data) {
    if (state.settings.lengthUnit === data.id) return;
    state.settings.lengthUnit = data.id;
    await writeSetting(state.db, 'lengthUnit', data.id);
    render();
  },
};

const changeHandlers = {
  /**
   * Whether a finished countdown announces itself.
   *
   * Off by default, and permission is only asked for when it is switched on —
   * an app that demands notification permission on first launch has told you
   * nothing about why it wants it.
   */
  async 'rest-notify'(value) {
    await setNotify(value === 'true' || value === 'on' || value === true);
  },

  async bodyweight(value) {
    const parsed = parseNumber(value);
    if (parsed == null || parsed <= 0) return;
    state.settings.bodyweight = fromDisplay(parsed, state.settings.unit);
    await writeSetting(state.db, 'bodyweight', state.settings.bodyweight);
    render();
  },
  async increment(value) {
    state.settings.increment = parseNumber(value);
    await writeSetting(state.db, 'increment', state.settings.increment);
    render();
  },
};

/** Hand a file to the browser. Only this and `sendCopy` let anything leave the app. */
function downloadBytes(data, filename, type) {
  const blob = new Blob([data], { type });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  // Long enough for a phone that asks first where the file should go.
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

/*
 * What to do when Chrome does not open the log. It gives no reason, and a phone
 * without room is the likely one. In this order: closed and opened again on a
 * full phone, Chrome can lose the second copy as well.
 */
const ROOM_FIRST = 'If your phone is full, first delete some videos or photos. Then close Bulk completely and open it again.';

/** Is there no room left on the phone? Chrome has more than one way to say so. */
const isFull = (error) => error?.name === 'QuotaExceededError' || /quota|full disk|no.?space/i.test(error?.message ?? '');

/**
 * `asked` is the question that was on screen when he tapped. One that has come
 * up since says why the tap failed: the log had been deleted under the page.
 */
async function showFailure(error, { asked = state.question } = {}) {
  // Not a failure: a write that needs an answer first. Nothing was saved.
  if (error instanceof train.NeedsAnswer) {
    train.askQuestion(state, error.question);
    return;
  }

  /*
   * A refusal is not a failure. In demo mode every write is turned away at the
   * database on purpose, and reporting that as "that did not save" would read
   * as a bug in the app rather than the guarantee it actually is.
   */
  if (state.demo) {
    openSheet(`<div class="ttl">Nothing saves in demo mode</div>
      <p style="text-align:center;margin:14px 0 4px;font-size:14px;color:var(--ink)">That is the point of it — writing is
      switched off at the database, so it is not possible rather than merely discouraged.</p>
      <p style="text-align:center;font-size:13px">Your real training log is in a different database and has not been
      opened since demo mode came on. Turn demo mode off and it is exactly as you left it.</p>
      <button class="big mt" data-act="demo-off">Back to my data</button>
      <button class="big ghost mt" data-act="sheet-close">Keep looking around</button>`);
    return;
  }

  console.error(error);
  await logIsHere();
  if (state.question && state.question !== asked) {
    // Not one more error on top of it. The page he is looking at says it.
    state.question.lostTap = true;
    render();
    return;
  }

  const { question } = state;
  // Nothing looks at the database behind the question. Why it refused is only
  // said when it is opened again.
  if (question) {
    await countLog().then(
      () => (notOpened = null),
      (reason) => (notOpened = reason)
    );
  }
  let title = error instanceof Told ? 'That did not work' : 'That did not save';
  let message = error?.message || String(error);
  // While his log is gone there are no screens behind the question to send him to.
  let advice = error instanceof Told ? '' : question
    ? 'Nothing has been changed.'
    : 'Nothing else has been changed. If this keeps happening, export your data from Log → Backups before carrying on.';
  if (isFull(error) || isFull(notOpened)) {
    // The lack of room that deletes a log also keeps it from being put back, and
    // the browser's words for it do not say what to do. When Chrome starts with
    // no room at all it can lose the second copy too, so first the room.
    title = 'Your phone is full';
    message = `${question ? '' : 'That was not saved. '}Delete some videos or photos, then try again.`;
    const isGone = question?.snapshot || notOpened;
    advice = `${isGone ? 'Do not close Bulk before that.' : ''}${
      !question?.snapshot ? '' : question.inMemoryOnly ? ' Only this open page still has your log.' : ' The copy of your log is still here.'
    }`;
  } else if (['InvalidStateError', 'AbortError'].includes(error?.name)) {
    // The browser's own words for a closed connection, before a save or in the
    // middle of it. It has been opened again if that was possible.
    message = await countAll(state.db).then(
      () => 'Bulk lost the connection to your log for a moment. It is back. Please do that again.',
      () => `Bulk cannot reach your log. ${ROOM_FIRST}`
    );
  }
  openSheet(`<div class="ttl">${title}</div>
    <p style="text-align:center;margin:14px 0 4px;font-size:14px;color:var(--ink)">${escape(message)}</p>
    ${advice ? `<p style="text-align:center;font-size:13px">${advice}</p>` : ''}
    <button class="big mt" data-act="sheet-close">Close</button>`);
}

function wireEvents() {
  document.addEventListener('click', (event) => {
    const el = event.target.closest('[data-act]');
    if (!el) return;
    const act = el.dataset.act;
    const handler =
      globalActions[act] ||
      backups.actions[act] ||
      train.actions[act] ||
      body.actions[act] ||
      progress.actions[act] ||
      history.actions[act] ||
      plan.actions[act] ||
      settings.actions[act] ||
      calculator.actions[act];
    if (!handler) return;

    // A write that fails has to say so. Silently doing nothing is the one
    // outcome that would let a session go unrecorded without anyone noticing.
    const asked = state.question;
    const failed = (error) => showFailure(error, { asked });
    try {
      Promise.resolve(handler(ctx, el.dataset, event)).catch(failed);
    } catch (error) {
      failed(error);
    }
  });

  // Chart points answer on tap. There is no hover on the only device this runs
  // on, so an SVG <title> would be an invisible tooltip.
  document.addEventListener('click', (event) => {
    const point = event.target.closest('[data-tip]');
    const wrap = (point || event.target).closest?.('.ch-wrap');
    if (!wrap) return;
    const slot = wrap.querySelector('[data-tip-slot]');
    if (!slot) return;
    if (!point) return;
    if (!slot.dataset.rest) slot.dataset.rest = slot.textContent;
    slot.textContent = point.dataset.tip;
    slot.classList.add('on');
  });

  /*
   * Typing and changing a field write too, and until now only *clicking*
   * reported a failure. `persistDraft` saves the session note and bodyweight on
   * every keystroke, and `changeHandlers` writes the unit, the increment and
   * the bodyweight — all three returned promises nobody was watching, so a
   * write that failed produced an unhandled rejection in the console and
   * nothing at all on screen.
   *
   * Silence is the one outcome this app is not allowed to have: it is how a
   * session goes unrecorded without anyone noticing. Every path that can write
   * now ends at `showFailure`, the same as a tap does.
   */
  document.addEventListener('input', (event) => {
    const el = event.target;
    const asked = state.question;
    const failed = (error) => showFailure(error, { asked });
    if (el.dataset.bind) {
      state.draft[el.dataset.bind] = el.value;
      Promise.resolve(persistDraft()).catch(failed);
      return;
    }
    if (el.dataset.bodyField) {
      state.bodyDraft[el.dataset.bodyField] = el.value;
      return;
    }
    const input = el.dataset.actInput;
    if (input) {
      // Every module that exports `inputs` has to be listed here. body.js was
      // added later and was not, so its date picker was rendered, wired to a
      // handler, and silently did nothing — the same shape as the two defects
      // `shell.test.js` exists to catch. A test now checks this list against
      // the modules.
      const handler =
        train.inputs[input] || plan.inputs[input] || body.inputs[input] || calculator.inputs[input];
      Promise.resolve(handler?.(ctx, el.value)).catch(failed);
    }
  });

  document.addEventListener('change', (event) => {
    const asked = state.question;
    const failed = (error) => showFailure(error, { asked });
    const name = event.target.dataset.actChange;
    if (name) Promise.resolve(changeHandlers[name]?.(event.target.value)).catch(failed);

    const fileAction = event.target.dataset.actFile;
    if (fileAction && event.target.files?.length) {
      // A picker that takes one file gets one; a picker that takes many gets
      // the list. Passing only files[0] to a multiple picker is how five of six
      // chosen photos used to vanish without a word.
      const handler = body.files[fileAction] || settings.files[fileAction];
      const argument = event.target.multiple ? event.target.files : event.target.files[0];
      Promise.resolve(handler?.(ctx, argument)).catch(failed);
      event.target.value = '';
    }
  });
}

/* ═══════════════════════════════════════════════════════════════════════
   Boot
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * Read everything the app keeps in settings — which plan is active, each plan's
 * rotation pointer, units, the exercises you added — and rebuild the whole of
 * state from the database.
 *
 * Boot does this once. A restore and an erase replace the settings underneath a
 * running app, and they used to reload only the records: `loadEverything`
 * worked out the rotation for whatever `state.plan` already was. Restoring a
 * FLOPIP 2 backup onto a fresh install therefore kept running FOPIP, filed the
 * next session as FOPIP rotation 8, and that open session then held FOPIP in
 * place across a reload. One function for all three, so they cannot drift.
 */
async function adoptStoredState() {
  const settings = await readSettings(state.db);
  const fallbackPlan = state.basePlans.find((p) => p.meta.id === DEFAULT_PLAN_ID) || state.basePlans[0];
  state.settings = {
    unit: settings.unit,
    increment: settings.increment,
    // Pull-ups, chin-ups and dips run on bodyweight + added. The bodyweight is
    // `bodyweightOn`: the 7-day average of the weigh-ins nearest the day, so a
    // 0.4 kg morning cannot move a prescription. This setting is its fallback
    // when there is no weigh-in within a week.
    bodyweight: settings.bodyweight ?? fallbackPlan.meta.referenceBodyweightKg ?? 90,
    barKg: settings.barKg ?? 20,
    // Exercises you added. Kept in state so the Settings screen and the swap
    // sheet can both read the list, and merged into the plan below.
    customExercises: Array.isArray(settings.customExercises) ? settings.customExercises : [],
    lengthUnit: settings.lengthUnit,
    lastBackupISO: settings.lastBackupISO ?? null,
    // The moment of the last complete file and of the last copy sent. The date
    // above cannot tell a workout before the file from one after it.
    lastBackupAtISO: settings.lastBackupAtISO ?? null,
    lastSentAtISO: settings.lastSentAtISO ?? null,
    protectPutAwayAtISO: settings.protectPutAwayAtISO ?? null,
    // On, unless he switched it off.
    backupAfterWorkout: settings.backupAfterWorkout !== false,
    startedFreshISO: settings.startedFreshISO ?? null,
  };

  /*
   * The plan the rest of the app sees includes what you added to it.
   *
   * Merged once, here, before anything renders — so prescriptions, volume
   * counting, the Log, the similarity search and the phases view all read a
   * custom exercise the same way as one of the plan's own. There is nothing
   * downstream that needs to know the difference.
   */
  state.plans = Object.fromEntries(
    state.basePlans.map((p) => [p.meta.id, withCustomExercises(p, state.settings.customExercises)])
  );
  // A stored choice naming a plan this build does not have falls back to the
  // original rather than refusing to start.
  state.activePlanId = state.plans[settings.activePlanId] ? settings.activePlanId : DEFAULT_PLAN_ID;
  state.plan = state.plans[state.activePlanId];

  // Whatever was open in memory belonged to the data that was just replaced.
  // Left in place, the Train screen kept showing the old plan's session and
  // the next tap filed a set against it.
  state.activeLog = null;
  state.loggedSets = new Map();
  state.cleared = new Set();
  state.grips = {};
  state.deviations = { swaps: {}, extras: [], addedSets: {}, exerciseNotes: {}, phaseSwaps: {} };
  state.swapConfirmed = new Set();
  state.draft = { note: '', bodyweight: '', sessionRpe: '' };
  state.readiness = 'normal';
  state.trainSessionId = null;
  state.exOpen = new Set(['0']);

  // The pictures are remembered by the id of their record, and those ids can
  // belong to other photos now.
  releaseAllImageUrls();

  await loadEverything();
  resetBodyDraft();
  await restoreActiveSession();
  // Rebuilt now that the active session is known, so today's own sets never
  // become their own "last time".
  buildHistory();

  state.integrity = await checkIntegrity(state.db);
}

/**
 * Another tab of the same app is a data-loss shape: two drafts, two ideas of
 * the active session, and the second write silently wins. The newest tab keeps
 * the pen; this one steps back and says so rather than fighting it.
 */
function claimTab() {
  state.tabLock = claimSingleTab({
    onLost() {
      state.readOnly = true;
      render();
    },
  });
}

async function boot() {
  if (location.protocol === 'file:') {
    throw new Error(
      'Bulk has to be served over http, not opened as a file — browsers block a page on file:// from loading the plan. Run "npm run serve" and open http://localhost:8123.'
    );
  }

  // Every plan, not only the active one: History shows sessions from all of
  // them by name, and switching plans must not need a connection.
  const loaded = [];
  for (const file of PLAN_FILES) {
    const response = await fetch(file.url);
    if (!response.ok) throw new Error(`Could not load the plan ${file.id} (${response.status} ${response.statusText}).`);
    loaded.push(await response.json());
  }
  const planned = withSharedLibrary(loaded);
  // A plan that contradicts itself stops here, with the problems named,
  // before the database is opened. The library is checked by its own tests.
  assertPlansValid(planned);
  /*
   * The exercise library goes into every plan, after the plans have shared
   * theirs: a plan's own definition of an id always wins, so nothing already
   * logged changes meaning. A library that will not load costs the extra
   * exercises, not the app — it is in the offline shell, so this is a broken
   * deploy rather than a gym with no signal.
   */
  let library = null;
  try {
    const response = await fetch(LIBRARY_URL);
    if (response.ok) library = await response.json();
    else console.warn(`Could not load the exercise library (${response.status} ${response.statusText}).`);
  } catch (error) {
    console.warn('Could not load the exercise library.', error);
  }
  const shared = planned.map((plan) => withExerciseLibrary(plan, library));
  // Kept without custom exercises merged in, so a restore can merge its own.
  state.basePlans = shared;
  // The demo seeds whichever plan is active, so it needs one before settings
  // are readable. The real choice is made below, once the database is open.
  state.plan = shared.find((p) => p.meta.id === DEFAULT_PLAN_ID) || shared[0];

  /*
   * Which database — and it is a decision made once, here, before anything else
   * happens. In demo mode the app opens `bulk-demo` and never opens the real
   * log at all, which is why turning demo mode off cannot have cost anything:
   * there was no handle through which it could have.
   *
   * The seed runs with writes still allowed, because filling the demo database
   * is a write. The lock goes on immediately afterwards and stays on for the
   * whole session, so from the first render onwards nothing anywhere in the app
   * can commit a readwrite transaction.
   */
  state.demo = demoModeOn();
  if (state.demo) {
    state.db = await openDemoDatabase();
    if (!(await getAll(state.db, 'sessionLogs')).length) {
      await seedDemoData(state.db, state.plan, { rotations: DEMO_ROTATIONS });
    }
    blockWrites(
      'Demo mode is on, so nothing can be saved. Turn it off in Settings to get back to your own training log.'
    );
  } else {
    allowWrites();
    state.db = await openLog().catch((error) => {
      throw new Told(`Chrome could not open your log. ${ROOM_FIRST}`, { cause: error });
    });
  }

  await adoptStoredState();
  if (!state.demo) {
    readAboutCopies();
    ask(questionForEmptyLog());
  }

  claimTab();
  window.addEventListener('pagehide', () => state.tabLock?.release());

  wireEvents();
  wireBackButton();
  wireKeyboardHandling();
  wireSessionClock();
  wireDayRollover();
  wireTimerDrag();
  if (!state.demo) wireSecondCopy();
  render();
  askIfStale();

  // Asked for after the first render, so the prompt never delays the screen.
  // What it says about protection is said last: `supported` in the estimate is
  // about the estimate. A browser that will not say how much is used is no
  // reason to replace a running app with "Could not start".
  const used = await storageEstimate().catch(() => ({ usage: null, quota: null }));
  state.storage = { ...used, ...(await requestPersistentStorage()) };
  registerServiceWorker();
  if (state.tab === 'set') render();
  else paintBackups();
}

/**
 * The offline shell. Registered after boot so a failing service worker can
 * never stop the app starting — the app works without it, it just needs a
 * connection.
 */
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

function registerServiceWorker() {
  if (!('serviceWorker' in navigator) || location.protocol === 'file:') return;

  // Not on localhost, unless asked for with ?sw=1.
  //
  // The worker serves the whole shell out of one versioned cache, which is what
  // makes an update atomic — and which, while developing, means every edit is
  // invisible until the version is bumped. That is correct in production and
  // pure friction here, so the development host opts out and the flag exists
  // for the times the update path itself is what needs testing.
  const forced = new URLSearchParams(location.search).get('sw') === '1';
  if (LOCAL_HOSTS.has(location.hostname) && !forced) return;

  /*
   * A reload only when one build takes the place of another.
   *
   * Chrome's clean-up deletes this worker together with the log, and that is a
   * change of controller too. The reload it caused threw away the one page that
   * still had the last sets in memory, and without a signal it ended on Chrome's
   * own error page. The first worker on a new phone is no reason either: it holds
   * the very files this page came from. And no reload while his log is gone.
   *
   * Once, ever. Without the guard a controller change during startup can put the
   * app in a reload loop, which on a phone looks exactly like a crash.
   */
  const workers = navigator.serviceWorker;
  let controlled = !!workers.controller;
  let reloading = false;
  workers.addEventListener('controllerchange', () => {
    const replaced = controlled && !!workers.controller;
    controlled = !!workers.controller;
    // Deleted. Put back, or the next start needs a signal.
    if (!controlled) workers.register('./sw.js').catch(() => {});
    else if (!replaced) {
      if (!state.buildVersion) workers.controller.postMessage('version');
    } else if (!reloading && !state.question) {
      reloading = true;
      location.reload();
    }
  });

  // The one try above can fall into a gym with a bad signal. Tried again when the
  // signal is back and each time he comes back to the app, until it is there.
  const putBack = () => {
    if (!workers.controller && !document.hidden) workers.register('./sw.js').catch(() => {});
  };
  window.addEventListener('online', putBack);
  document.addEventListener('visibilitychange', putBack);

  navigator.serviceWorker
    .register('./sw.js')
    .then((registration) => {
      const offer = (worker) => {
        // 'installed' with a controller already present means this is an
        // update, not a first install. A first install has nothing to offer.
        if (worker && worker.state === 'installed' && navigator.serviceWorker.controller) {
          state.updateReady = true;
          // Ask the waiting build what it calls itself, so the banner can name
          // both ends of the move rather than only saying that one exists.
          // A build older than v2.2.0 does not answer this and the banner
          // falls back to naming the current version alone.
          worker.postMessage('waiting-version');
          render();
        }
      };

      offer(registration.waiting);
      registration.addEventListener('updatefound', () => {
        const worker = registration.installing;
        worker?.addEventListener('statechange', () => offer(worker));
      });

      navigator.serviceWorker.addEventListener('message', (event) => {
        if (event.data?.version) {
          state.buildVersion = event.data.version;
          render();
        }
        // Sent by the build that is waiting, not the one in control. Kept in a
        // separate field precisely so the two can never be confused — showing
        // the incoming version as the running one would be worse than showing
        // nothing.
        if (event.data?.waitingVersion) {
          state.updateVersion = event.data.waitingVersion;
          render();
        }
        if (event.data?.shell) {
          state.shellReport = event.data.shell;
          render();
        }
      });
      navigator.serviceWorker.controller?.postMessage('version');
      // Ask the worker to top up anything missing from the offline shell. A
      // cache emptied by the browser under storage pressure otherwise stays
      // half-empty, and you find out in a gym with no signal.
      navigator.serviceWorker.controller?.postMessage('verify-shell');

      // Checked on every start rather than only when the browser feels like
      // it, so an update lands the next time the app is opened.
      registration.update().catch(() => {});
    })
    .catch((error) => console.warn('service worker not registered:', error.message));
}

boot().catch((error) => {
  // A log that cannot be opened again must not take the second copy with it.
  const copy = state.demo ? null : readCopy(copyStorage());
  const saysWhatToDo = error instanceof Told;
  document.getElementById('view').innerHTML = `<div class="card"><h3 style="margin-top:0">Could not start</h3>
    <p>${escape(error.message)}</p>
    ${saysWhatToDo ? '' : '<p class="hint">Your data has not been touched. Reload to try again.</p>'}${
      copy?.ok
        ? `<p class="hint">Bulk also has a second copy of your log: ${escape(whatIsIn(copy))}, last saved ${escape(
            spokenTime(copy.atISO, new Date())
          )}. ${saysWhatToDo ? 'To be safe, save it as a file before you close Bulk.' : 'If reloading does not help, save it as a file.'}</p>
          <button class="big ghost mt" id="rescue-copy">Save the second copy as a file</button>
          <p class="hint" id="rescue-note" style="overflow-wrap:anywhere"></p>`
        : ''
    }</div>`;
  document.getElementById('rescue-copy')?.addEventListener('click', () => {
    const file = buildSendCopy(copy.snapshot, { now: new Date(), appVersion: state.buildVersion });
    downloadBytes(file.text, file.name, file.type);
    document.getElementById('rescue-note').textContent = `The file was made. Look for it in your downloads: ${file.name}`;
  });
  throw error;
});
