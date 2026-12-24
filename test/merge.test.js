/**
 * Bringing a backup into a phone that has been trained on since.
 *
 * The whole log can vanish from a phone, and what is left looks like a new app.
 * With one workout in that there are two logs: a file with months in it, and
 * the phone. An import could only choose between them, or write one over
 * the other by `id`, and both have counted from 1.
 *
 * Every test here is about a record that such an import would lose, double, or
 * file in the wrong place. The last part makes up whole histories, puts them
 * together both ways, and compares the result with what is known to have
 * happened.
 */

import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createFakeEnv } from './helpers/fake-indexeddb.js';
import {
  openDatabase, DB_VERSION, ALL_STORES, alive, checkIntegrity, confirmWorkingMax, deletedRecords, deleteSessionCascade,
  editDatedRow, finishSessionAtomic, get, getAll, patchSessionLog, put, putSetIdempotent, readSettings, remove, request,
  restoreRow, restoreSession, snapshot, softDeleteRow, softDeleteSession, startSessionAtomic, withTransaction, writeSetting,
} from '../js/db.js';
import { applyImport, buildExport, importPolicy, parseImport, validateImport, verifyAgainst, withoutPhotoBytes } from '../js/export.js';
import { blockFor, customExerciseId, effortModeFor } from '../js/plan.js';
import { newCycle } from '../js/cycle.js';
import { belongsTo, cycleSettingKeys, planIdOf } from '../js/plans.js';
import { combine, missingFrom } from '../js/merge.js';

const plans = Object.fromEntries(
  ['plan-fopip-v2', 'plan-flopip-2'].map((file) => {
    const plan = JSON.parse(readFileSync(new URL(`../data/${file}.json`, import.meta.url)));
    return [plan.meta.id, plan];
  })
);
const FOPIP = 'fopip-v2';
const FLOPIP = 'flopip-2';

/* ═══════════════════════════════════════════════════════════════════════
   A phone, a clock, and the truth
   ═══════════════════════════════════════════════════════════════════════ */

/*
 * One clock for every phone in a test. Which change was the later one is what
 * most of this is about, and the database stamps its own records.
 */
mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-08-03T08:00:00.000Z') });
const goTo = (iso) => mock.timers.setTime(Date.parse(iso));
const pass = (minutes = 1) => mock.timers.setTime(Date.now() + minutes * 60_000 + 7);
const nowISO = () => new Date().toISOString();
const today = () => nowISO().slice(0, 10);

/*
 * The database in these tests commits on a timer, and a timer takes a
 * millisecond. There are tens of thousands of commits below, and none of them
 * is about time.
 */
const realTimeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...args) => (ms ? realTimeout(fn, ms, ...args) : setImmediate(fn, ...args));

let made = 0;

const write = (db, parsed) => applyImport(db, parsed, { withTransaction, request });

const SUBJECT = { sessionLog: 'sessionLogs', set: 'sets' };

/** The record an audit entry names, as `store:id`. A change of readiness was written under the session's own id. */
function subjectOf(entry) {
  const id = entry.entityId ?? (entry.action === 'readiness' ? entry.id : null);
  return typeof id === 'number' ? `${SUBJECT[entry.entity] ?? entry.entity}:${id}` : null;
}

/**
 * A phone with Bulk on it. It writes with the functions the app writes with.
 *
 * Beside the database it keeps what no database knows: which record is really
 * which (`who`), which one an audit entry or a max was written about (`about`),
 * and when each was really last changed (`facts`). A merge is checked against
 * that, and not against another reading of the same rows.
 */
class Phone {
  static async empty() {
    const db = await openDatabase({ indexedDB: createFakeEnv().indexedDB, version: DB_VERSION });
    return Object.assign(new Phone(), { db, who: new Map(), about: new Map(), facts: new Map() });
  }

  /** The same log on a second phone: an export, imported into an empty app. */
  async copy() {
    const other = await Phone.empty();
    await write(other.db, await this.file());
    other.who = new Map(this.who);
    other.about = new Map(this.about);
    other.facts = structuredClone(this.facts);
    return other;
  }

  file() {
    return snapshot(this.db);
  }

  rows(store) {
    return getAll(this.db, store);
  }

  row(store, id) {
    return get(this.db, store, id);
  }

  settings() {
    return readSettings(this.db);
  }

  /* ── the truth beside it ── */

  isNew(store, id, parent = null) {
    const name = `${store} ${++made}`;
    this.who.set(`${store}:${id}`, name);
    this.facts.set(name, { store, parent, edited: Date.now(), used: Date.now(), binned: null, purged: false });
    this.touchParent(name);
    return id;
  }

  fact(store, id) {
    return this.facts.get(this.who.get(`${store}:${id}`));
  }

  touchParent(name) {
    const parent = this.facts.get(this.facts.get(name)?.parent);
    if (parent) parent.used = Date.now();
  }

  changed(store, id, what) {
    const name = this.who.get(`${store}:${id}`);
    const now = Date.now();
    const known = { edit: { edited: now, used: now }, delete: { binned: now }, restore: { binned: null, used: now }, purge: { purged: true } };
    Object.assign(this.facts.get(name), known[what]);
    if (what !== 'purge') this.touchParent(name);
  }

  /** What was done with a record can no longer be read anywhere, so no merge can be right about it but by luck. */
  forget(name) {
    const fact = this.facts.get(name);
    if (!fact) return;
    fact.forgotten = true;
    const parent = this.facts.get(fact.parent);
    if (parent) parent.vague = true;
  }

  async audit(entry) {
    const row = { atISO: nowISO(), ...entry };
    this.isWritten({ ...row, id: await put(this.db, 'auditLog', row) });
  }

  isWritten(entry) {
    const name = `auditLog ${++made}`;
    this.who.set(`auditLog:${entry.id}`, name);
    this.about.set(name, this.who.get(subjectOf(entry)) ?? null);
  }

  /** The database functions write their own audit entries. */
  async noteAudit() {
    for (const entry of await this.rows('auditLog')) if (!this.who.has(`auditLog:${entry.id}`)) this.isWritten(entry);
  }

  /* ── what app.js does ── */

  async plan() {
    return plans[(await this.settings()).activePlanId ?? FOPIP];
  }

  async cycles(planId) {
    return alive(await this.rows('cycles')).filter((cycle) => belongsTo(cycle, planId)).sort((x, y) => x.sequence - y.sequence);
  }

  async rotation() {
    const plan = await this.plan();
    const stored = await this.settings();
    const keys = cycleSettingKeys(plan.meta.id);
    const sequence = Number(stored[keys.sequence] ?? 1);
    return (
      (await this.cycles(plan.meta.id)).find((cycle) => cycle.sequence === sequence) ??
      newCycle(plan, { sequence, startedAtISO: stored[keys.startedAtISO] ?? null, localStartDate: stored[keys.startedDate] ?? null })
    );
  }

  async open() {
    const { activeSessionLogId } = await this.settings();
    const log = activeSessionLogId == null ? null : await this.row('sessionLogs', activeSessionLogId);
    return log && !log.endedAt && !log.deletedAtISO ? log : null;
  }

  async start(sessionId = 'A') {
    pass();
    const cycle = await this.rotation();
    const plan = plans[cycle.planId];
    const { log } = await startSessionAtomic(
      this.db,
      {
        dateISO: today(), localDate: today(), timeZone: 'UTC', startedAt: nowISO(), endedAt: null, sessionId,
        planId: plan.meta.id, rotationPosition: sessionId, cycleId: cycle.id, cycleSequence: cycle.sequence,
        blockId: blockFor(plan, cycle.sequence).id, effortMode: effortModeFor(plan, cycle.sequence), readiness: 'normal',
        bodyweight: null, sessionRpe: null, note: null, isPartial: false, deviations: { swaps: {}, extras: [] }, grips: {},
      },
      { operationId: `start:${cycle.id}:${sessionId}:${crypto.randomUUID()}` }
    );
    return this.isNew('sessionLogs', log.id);
  }

  async log(slotIndex, setIndex, values = {}) {
    pass(3);
    const { id: sessionLogId } = await this.open();
    const operationId = `${sessionLogId}:${slotIndex}:${setIndex}-${nowISO()}`;
    const { set, created, displaced } = await putSetIdempotent(
      this.db,
      {
        sessionLogId, slotIndex, setIndex, exerciseId: 'bench', load: 100, reps: 5, rpe: 8, note: null,
        timestampISO: nowISO(), localDate: today(), ...values,
      },
      { operationId }
    );
    if (displaced) this.changed('sets', displaced.id, 'delete');
    if (created) this.isNew('sets', set.id, this.who.get(`sessionLogs:${sessionLogId}`));
    else this.changed('sets', set.id, 'edit');
    if (!created) this.changed('sets', set.id, 'restore');
    this.changed('sessionLogs', sessionLogId, 'edit');
    await this.noteAudit();
    return set.id;
  }

  /** A typing mistake put right in the open session: the same row, a new operation, no audit entry. */
  async retype(setId, values) {
    pass();
    const set = await this.row('sets', setId);
    await putSetIdempotent(this.db, { ...set, ...values, editedAtISO: nowISO() }, { operationId: `${set.logicalKey}-${nowISO()}` });
    this.changed('sets', setId, 'edit');
  }

  async finish(patch = {}) {
    pass(5);
    const { id } = await this.open();
    await finishSessionAtomic(this.db, id, { endedAt: nowISO(), localEndDate: today(), isPartial: false, ...patch });
    this.changed('sessionLogs', id, 'edit');
    return id;
  }

  async train(sessionId = 'A', { sets = 2, load = 100, exerciseId = 'bench', ...patch } = {}) {
    const id = await this.start(sessionId);
    for (let i = 0; i < sets; i++) await this.log(0, i, { load: load + i, exerciseId });
    await this.finish(patch);
    return id;
  }

  async reopen(id) {
    pass();
    const { endedAt } = await this.row('sessionLogs', id);
    await patchSessionLog(this.db, id, { endedAt: null, localEndDate: null, status: 'active', isPartial: false });
    await writeSetting(this.db, 'activeSessionLogId', id);
    await this.audit({ entity: 'sessionLog', entityId: id, action: 'reopen', from: endedAt, to: null });
    this.changed('sessionLogs', id, 'edit');
  }

  async setReadiness(value) {
    pass();
    const { id, readiness: from } = await this.open();
    await patchSessionLog(this.db, id, { readiness: value });
    // As the app wrote it before v2.30, under the session's own id and over
    // whatever entry was there, and as it does now. A log has both.
    const asBefore = value === 'yellow';
    if (asBefore) this.forget(this.about.get(this.who.get(`auditLog:${id}`)));
    await this.audit({ entity: 'sessionLog', action: 'readiness', [asBefore ? 'id' : 'entityId']: id, from, to: value });
    this.changed('sessionLogs', id, 'edit');
  }

  async redate(id, dateISO) {
    pass();
    const from = (await this.row('sessionLogs', id)).dateISO;
    await patchSessionLog(this.db, id, { dateISO, localDate: dateISO });
    for (const set of await this.setsOf(id)) await put(this.db, 'sets', { ...set, localDate: dateISO });
    await this.audit({ entity: 'sessionLog', entityId: id, action: 'edit', field: 'dateISO', from, to: dateISO });
    this.changed('sessionLogs', id, 'edit');
  }

  async setsOf(logId) {
    return (await this.rows('sets')).filter((set) => set.sessionLogId === logId);
  }

  async correctSet(id, field, to) {
    pass();
    const set = await this.row('sets', id);
    await put(this.db, 'sets', { ...set, [field]: to });
    await this.audit({ entity: 'set', entityId: id, action: 'edit', field, from: set[field] ?? null, to });
    this.changed('sets', id, 'edit');
  }

  async delete(store, id) {
    pass();
    if (store === 'sessionLogs') {
      await softDeleteSession(this.db, id);
      if ((await this.settings()).activeSessionLogId === id) await writeSetting(this.db, 'activeSessionLogId', null);
    } else await softDeleteRow(this.db, store, id);
    this.changed(store, id, 'delete');
    await this.noteAudit();
  }

  async restore(store, id) {
    pass();
    if (store === 'sessionLogs') await restoreSession(this.db, id, { today: today() });
    else await restoreRow(this.db, store, id);
    this.changed(store, id, 'restore');
    await this.noteAudit();
  }

  async emptyBin() {
    pass();
    for (const { store, id } of await deletedRecords(this.db)) {
      this.changed(store, id, 'purge');
      // An entry says that set 5 was deleted, and nothing says any more whose set that was.
      const workout = this.facts.get(this.fact(store, id).parent);
      if (workout) workout.vague = true;
      if (store === 'sessionLogs') {
        for (const set of await this.setsOf(id)) this.changed('sets', set.id, 'purge');
        await deleteSessionCascade(this.db, id);
      } else await remove(this.db, store, id);
    }
  }

  async add(store, row) {
    pass();
    return this.isNew(store, await put(this.db, store, { dateISO: today(), localDate: today(), ...row }));
  }

  weigh(bodyweight, more = {}) {
    pass();
    return this.add('daily', { bodyweight, bodyfatPct: null, note: null, savedAtISO: nowISO(), ...more });
  }

  measure(waist, more = {}) {
    pass();
    return this.add('measurements', { waist, note: null, savedAtISO: nowISO(), ...more });
  }

  photograph(picture, more = {}) {
    const bytes = new Uint8Array(picture);
    return this.add('media', {
      kind: 'front', note: null, imageBytes: bytes, thumbBytes: bytes.slice(0, 1), imageType: 'image/jpeg', width: 3, height: 4,
      bytes: bytes.length, originalBytes: 1000 + bytes[0], originalName: `picture-${bytes[0]}.jpg`, ...more,
    });
  }

  async edit(store, id, patch) {
    pass();
    const { changed } = await editDatedRow(this.db, store, id, patch);
    if (changed.length) this.changed(store, id, 'edit');
    await this.noteAudit();
  }

  /** The current rotation closes, and the next one is opened, or found when a correction has opened it before. */
  async advance() {
    pass();
    const cycle = await this.rotation();
    const plan = plans[cycle.planId];
    const to = Math.min(cycle.sequence + 1, plan.meta.rotations);
    if (to === cycle.sequence) return;
    await put(this.db, 'cycles', { ...cycle, status: 'partial', endedAtISO: nowISO(), localEndDate: today() });
    await this.openRotation(plan, to);
    await this.audit({ entity: 'cycle', action: 'advance', from: cycle.sequence, to, reason: 'rotation complete' });
  }

  async openRotation(plan, sequence) {
    const there = (await this.cycles(plan.meta.id)).find((cycle) => cycle.sequence === sequence);
    const cycle = there ?? newCycle(plan, { sequence, startedAtISO: nowISO(), localStartDate: today() });
    if (!there) await put(this.db, 'cycles', cycle);
    await writeSetting(this.db, cycleSettingKeys(plan.meta.id).sequence, sequence);
    return cycle;
  }

  async correctRotation(to) {
    pass();
    const cycle = await this.rotation();
    if (to === cycle.sequence) return;
    await this.openRotation(plans[cycle.planId], to);
    await this.audit({ entity: 'plan', action: 'correct', field: 'cycleSequence', from: cycle.sequence, to, reason: 'by hand' });
  }

  async move(id, to) {
    pass();
    const log = await this.row('sessionLogs', id);
    const plan = plans[planIdOf(log)];
    let cycle = (await this.cycles(plan.meta.id)).find((each) => each.sequence === to);
    if (!cycle) {
      cycle = newCycle(plan, { sequence: to, startedAtISO: nowISO(), localStartDate: today() });
      await put(this.db, 'cycles', cycle);
    }
    await patchSessionLog(this.db, id, { cycleId: cycle.id, cycleSequence: to, blockId: blockFor(plan, to).id });
    await this.audit({ entity: 'sessionLogs', entityId: id, action: 'edit', fields: ['cycleSequence'], previous: { cycleSequence: log.cycleSequence } });
    this.changed('sessionLogs', id, 'edit');
  }

  async choosePlan(planId) {
    pass();
    const from = (await this.settings()).activePlanId ?? FOPIP;
    const keys = cycleSettingKeys(planId);
    if (!(await this.cycles(planId)).length && (await this.settings())[keys.sequence] == null) {
      const first = await this.openRotation(plans[planId], 1);
      await writeSetting(this.db, keys.startedAtISO, first.startedAtISO);
      await writeSetting(this.db, keys.startedDate, first.localStartDate);
    }
    await writeSetting(this.db, 'activePlanId', planId);
    await this.audit({ entity: 'plan', action: 'switch', from, to: planId });
  }

  async addExercise(name) {
    pass();
    const list = (await this.settings()).customExercises ?? [];
    const there = list.find((exercise) => exercise.name.toLowerCase() === name.toLowerCase());
    if (there) return there.id;
    const id = customExerciseId(name, list.map((exercise) => exercise.id));
    await writeSetting(this.db, 'customExercises', [...list, { id, name, basedOn: null, addedAtISO: nowISO() }]);
    return id;
  }

  /** A single that counts as the new max, as `writeAttemptMax` stores it. */
  async setMax(setId) {
    pass();
    const { exerciseId, load } = await this.row('sets', setId);
    await confirmWorkingMax(this.db, { exerciseId, workingMax: load, conf: 'high', setAtISO: nowISO(), sourceSetId: setId, blockId: 1 }, 'measured-single');
    const { id, setAtISO } = (await this.rows('maxHistory')).at(-1);
    this.isNew('maxHistory', id);
    for (const max of [this.who.get(`maxHistory:${id}`), setAtISO]) this.about.set(max, this.who.get(`sets:${setId}`));
    return id;
  }
}

/** Put a file, or another phone's log, into this one the way the app will. */
async function bringIn(phone, file) {
  const result = combine(await phone.file(), file, { plans });
  await write(phone.db, result.combined);
  return result;
}

/** The stores in one order: the fake database and a browser sort text keys differently. */
const inOrder = ({ data }) =>
  Object.fromEntries(ALL_STORES.map((store) => [store, new Map(data[store].map((row) => [row.id ?? row.key ?? row.exerciseId, row]))]));

const numbersOf = (rows) => rows.map((row) => row.cycleSequence);
const live = async (phone, store) => alive(await phone.rows(store));

/* ═══════════════════════════════════════════════════════════════════════
   What happened to him
   ═══════════════════════════════════════════════════════════════════════ */

/** Five rotations of one plan, then the other plan; and a few workouts logged after the log was gone. */
async function beforeAndAfter() {
  const before = await Phone.empty();
  goTo('2026-02-02T17:00:00.000Z');
  for (let rotation = 1; rotation <= 5; rotation++) {
    await before.train('A', { load: 80 + rotation });
    if (rotation < 5) await before.advance();
    pass(7 * 24 * 60);
  }
  await before.weigh(82.4);
  await before.measure(84);
  await before.choosePlan(FLOPIP);
  for (const session of ['A', 'B']) await before.train(session);
  await before.advance();
  await before.train('C');

  const after = await Phone.empty();
  goTo('2026-06-01T17:00:00.000Z');
  for (const session of ['B', 'D']) await after.train(session, { load: 60 });
  await after.advance();
  await after.train('A', { load: 61 });
  await after.weigh(83.1);
  return { before, after };
}

test('two logs that both count from 1: no workout is written over by one with the same number', async () => {
  const { before, after } = await beforeAndAfter();
  const loads = async (...phones) => (await Promise.all(phones.map((phone) => phone.rows('sets')))).flat().map((set) => set.load).sort();
  const all = await loads(before, after);

  const { combined, report } = await bringIn(after, await before.file());
  assert.equal(combined.data.sessionLogs.length, 8 + 3);
  assert.deepEqual(await loads(after), all);
  assert.equal(report.added.workouts, 8);
  assert.equal(report.staying.workouts, 3);
  assert.deepEqual(report.staying.workoutSpan, { from: '2026-06-01', to: '2026-06-01' });
  assert.equal(report.added.weighIns, 1);
  assert.equal((await live(after, 'daily')).length, 2);

  // Each set is still in the workout it was done in.
  for (const log of await after.rows('sessionLogs')) {
    const inIt = await after.setsOf(log.id);
    assert.equal(inIt.length, 2);
    for (const set of inIt) assert.ok(log.startedAt < set.timestampISO && set.timestampISO < log.endedAt);
  }
});

test('training from after the loss would count as rotation 1 and 2 a second time', async () => {
  for (const onPhone of ['before', 'after']) {
    const both = await beforeAndAfter();
    const phone = both[onPhone];
    const { report } = await bringIn(phone, await both[onPhone === 'before' ? 'after' : 'before'].file());

    const since = (await phone.rows('sessionLogs')).filter((log) => log.dateISO >= '2026-06');
    assert.deepEqual(numbersOf(since), [6, 6, 7], onPhone);
    // Rotation 6 is in the first block of real training, not in the baseline.
    for (const log of since) assert.equal(log.blockId, blockFor(plans[FOPIP], 6).id);

    const cycles = await phone.cycles(FOPIP);
    assert.deepEqual(cycles.map((cycle) => cycle.sequence), [1, 2, 3, 4, 5, 6, 7]);
    for (const log of await phone.rows('sessionLogs')) {
      const cycle = await phone.row('cycles', log.cycleId);
      assert.equal(cycle.sequence, log.cycleSequence);
      assert.equal(planIdOf(cycle), planIdOf(log));
    }
    // Rotation 5 was the current one until the log went. It is not any more.
    assert.equal(cycles[4].status, 'partial');
    assert.equal(cycles[4].endedAtISO, since[0].startedAt);
    assert.equal(cycles[6].status, 'active');

    assert.deepEqual(
      report.rotations.map(({ planId, side, from, to, workouts }) => ({ planId, side, from, to, workouts })),
      [
        { planId: FOPIP, side: onPhone === 'after' ? 'current' : 'incoming', from: 1, to: 6, workouts: 2 },
        { planId: FOPIP, side: onPhone === 'after' ? 'current' : 'incoming', from: 2, to: 7, workouts: 1 },
      ]
    );
  }
});

test('a phone that lost its log falls back to the first plan, and that is not a choice', async () => {
  const { before, after } = await beforeAndAfter();
  const { report } = await bringIn(after, await before.file());
  const settings = await after.settings();
  assert.equal(settings.activePlanId, FLOPIP);
  assert.equal(settings[cycleSettingKeys(FLOPIP).sequence], 2);
  assert.equal(settings[cycleSettingKeys(FOPIP).sequence], 7);
  assert.deepEqual(report.plan, { id: FLOPIP, rotation: 2, chosenBy: 'incoming', before: FOPIP });
});

test('a plan chosen on this phone is not changed back by an old file', async () => {
  const { before, after } = await beforeAndAfter();
  await after.choosePlan(FLOPIP);
  await after.choosePlan(FOPIP);
  const { report } = await bringIn(after, await before.file());
  const settings = await after.settings();
  assert.equal(settings.activePlanId, FOPIP);
  assert.equal(report.plan.chosenBy, 'current');
  // Looking at the other plan put it at rotation 1. He is at 2.
  assert.equal(settings[cycleSettingKeys(FLOPIP).sequence], 2);
});

test('the same file twice adds everything twice', async () => {
  const { before, after } = await beforeAndAfter();
  const file = await before.file();
  const first = await bringIn(after, file);
  assert.equal(first.report.nothingNew, false);

  const stored = await after.file();
  const second = combine(stored, file, { plans });
  assert.equal(second.report.nothingNew, true);
  assert.deepEqual(inOrder(second.combined), inOrder(stored));
  assert.equal(second.report.added.workouts, 0);

  // Weeks later, with more training since, the same old file is still old.
  await after.train('A');
  await after.edit('daily', (await after.rows('daily'))[0].id, { bodyweight: 81 });
  await after.delete('sessionLogs', (await after.rows('sessionLogs'))[2].id);
  const later = await after.file();
  assert.deepEqual(inOrder(combine(later, file, { plans }).combined), inOrder(later));
});

test('a plan of 25 rotations has no rotation 26', async () => {
  const before = await Phone.empty();
  await before.choosePlan(FLOPIP);
  await before.correctRotation(24);
  await before.train('A');
  await before.advance();
  await before.train('A');
  const after = await Phone.empty();
  pass(60 * 24 * 7);
  await after.choosePlan(FLOPIP);
  await after.correctRotation(24);
  for (const session of ['A', 'B']) await after.train(session);
  await after.advance();
  await after.train('C');
  const file = await before.file();

  await bringIn(after, file);
  assert.deepEqual(numbersOf(await after.rows('sessionLogs')).sort(), [24, 25, 25, 25, 25]);
  assert.deepEqual((await after.cycles(FLOPIP)).map((cycle) => cycle.sequence), [1, 24, 25]);
  assert.equal((await after.settings())[cycleSettingKeys(FLOPIP).sequence], 25);
  assert.equal(combine(await after.file(), file, { plans }).report.nothingNew, true);
});

test('a rotation he numbered himself after the loss is moved no further than it has to be', async () => {
  const before = await Phone.empty();
  for (let rotation = 1; rotation <= 3; rotation++) {
    await before.train();
    await before.advance();
  }
  const after = await Phone.empty();
  await after.train('A');
  // "I was in rotation 4." One workout too late, but right.
  await after.correctRotation(5);
  await after.train('B');
  await bringIn(after, await before.file());
  const [first, second] = await after.rows('sessionLogs');
  assert.deepEqual(numbersOf([first, second]), [4, 5]);
  assert.equal((await after.settings())[cycleSettingKeys(FOPIP).sequence], 5);
});

/* ═══════════════════════════════════════════════════════════════════════
   The same record on both sides
   ═══════════════════════════════════════════════════════════════════════ */

test('an older copy brings back what was deleted since, or deletes what was changed since', async () => {
  const phone = await Phone.empty();
  const [deleted, changed] = [await phone.train('A'), await phone.train('B')];
  const [heavy, light] = [await phone.weigh(82), await phone.weigh(81)];
  const other = await phone.copy();

  await phone.delete('sessionLogs', deleted);
  await phone.delete('daily', heavy);
  await other.delete('sessionLogs', changed);
  await other.delete('daily', light);
  // Work on a workout after the other side deleted it: he wants to keep it.
  await phone.correctSet((await phone.setsOf(changed))[0].id, 'load', 102.5);
  await phone.edit('daily', light, { bodyweight: 73.3 });

  for (const [here, there] of [[phone, other], [other, phone]]) {
    const { data } = combine(await here.file(), await there.file(), { plans }).combined;
    const log = (id) => data.sessionLogs.find((row) => row.id === id);
    assert.ok(log(deleted).deletedAtISO);
    assert.equal(log(deleted).statusBeforeDelete, 'complete');
    assert.equal(log(changed).deletedAtISO, null);
    assert.equal(log(changed).status, 'complete');
    // The sets go the way of the workout: a restore looks for its stamp on them.
    for (const set of data.sets) assert.equal(set.deletedAtISO ?? null, log(set.sessionLogId).deletedAtISO ?? null);
    assert.deepEqual(data.daily.map((row) => !!row.deletedAtISO), [true, false]);
    assert.equal(data.daily[1].bodyweight, 73.3);
  }
});

test('a workout restored on one side goes back to the bin', async () => {
  const phone = await Phone.empty();
  const id = await phone.train();
  await phone.delete('sessionLogs', id);
  const older = await phone.file();
  await phone.restore('sessionLogs', id);
  const { data } = combine(older, await phone.file(), { plans }).combined;
  assert.equal(data.sessionLogs[0].deletedAtISO, null);
  assert.equal(data.sessionLogs[0].status, 'complete');
  assert.deepEqual(data.sets.map((set) => set.deletedAtISO), [null, null]);
});

test('a set deleted on its own comes back with the workout', async () => {
  const phone = await Phone.empty();
  const id = await phone.train('A', { sets: 3 });
  const older = await phone.file();
  const [twice] = await phone.setsOf(id);
  await phone.delete('sets', twice.id);
  const { data } = combine(older, await phone.file(), { plans }).combined;
  assert.deepEqual(data.sets.map((set) => !!set.deletedAtISO), [true, false, false]);
});

test('what was emptied out of the bin comes back into the log', async () => {
  const phone = await Phone.empty();
  const id = await phone.train();
  const weighIn = await phone.weigh(28);
  await phone.train('B');
  const older = await phone.file();
  await phone.delete('sessionLogs', id);
  await phone.delete('daily', weighIn);
  await phone.emptyBin();

  const { combined, report } = await bringIn(phone, older);
  // Not lost, and not back in the log either.
  assert.ok(combined.data.sessionLogs.find((log) => log.id === id).deletedAtISO);
  assert.ok(combined.data.daily.find((row) => row.id === weighIn).deletedAtISO);
  assert.equal(report.added.workouts, 0);
  assert.equal(report.binned.workouts, 1);
  // A restore puts back the workout and its sets, as from any other deletion.
  await phone.restore('sessionLogs', id);
  assert.equal(alive(await phone.setsOf(id)).length, 2);
});

test('after a wipe, "session 1 was deleted" is about another session 1', async () => {
  // Since v2.30 an entry also says which record it is about. All of his earlier
  // ones have the number and nothing else.
  for (const version of ['v2.30', 'v2.29']) {
    const before = await Phone.empty();
    await before.train();
    await before.weigh(82);
    const after = await Phone.empty();
    const mistake = await after.train('B');
    const typo = await after.weigh(28);
    await after.delete('sessionLogs', mistake);
    await after.delete('daily', typo);
    await after.emptyBin();
    await after.train('C');
    const here = await after.file();
    if (version === 'v2.29') for (const entry of here.data.auditLog) delete entry.of;

    const { data } = combine(here, await before.file(), { plans }).combined;
    assert.equal(alive(data.sessionLogs).length, 2, version);
    assert.equal(alive(data.daily).length, 1, version);
    // And the entries about the deletions do not end up about what the file brought.
    const about = data.auditLog.filter((entry) => entry.action === 'delete').map((entry) => `${entry.entity} ${entry.entityId}`);
    for (const [store, entity] of [['sessionLogs', 'sessionLog'], ['daily', 'daily']]) {
      for (const row of data[store]) assert.ok(!about.includes(`${entity} ${row.id}`), `${version}: ${entity} ${row.id}`);
    }
  }
});

test('what was destroyed for good comes back alive when an import had given it another number', async () => {
  // He had trained on after the loss, so the workouts of the file got new numbers.
  // He deleted one of them and emptied the bin. The same file, or the older copy,
  // then put it back into his log: "session 2 was deleted" is not about its 1.
  const before = await Phone.empty();
  const [first] = [await before.train('A'), await before.train('B')];
  const typo = await before.weigh(28);
  const file = await before.file();
  const after = await Phone.empty();
  await after.train('C');
  await after.weigh(82);
  await bringIn(after, file);

  const there = async (store, id, name) => (await after.rows(store)).find((row) => row[name] === file.data[store].find((row) => row.id === id)[name]);
  const workout = await there('sessionLogs', first, 'operationId');
  const weighIn = await there('daily', typo, 'savedAtISO');
  assert.ok(workout.id !== first && weighIn.id !== typo, 'the numbers this is about');
  pass();
  await softDeleteSession(after.db, workout.id);
  await deleteSessionCascade(after.db, workout.id);
  await softDeleteRow(after.db, 'daily', weighIn.id);
  await remove(after.db, 'daily', weighIn.id);

  assert.equal(missingFrom(file, await after.file()).any, false, 'an older copy is kept for what he deleted');
  const { data } = (await bringIn(after, file)).combined;
  assert.deepEqual(alive(data.sessionLogs).map((log) => log.sessionId).sort(), ['B', 'C']);
  assert.deepEqual(alive(data.daily).map((row) => row.bodyweight), [82]);
});

test('what was logged and deleted in the first hour of a day counts as not deleted', async () => {
  // The day of a weigh-in begins at his midnight, and it was read as that of
  // London. East of there, a deletion at 00:25 came before the day it was on.
  const { TZ } = process.env;
  process.env.TZ = 'Asia/Tokyo';
  try {
    assert.equal(new Date('2026-07-10T00:20:00').toISOString(), '2026-07-09T15:20:00.000Z', 'the clock of that place');
    const phone = await Phone.empty();
    goTo('2026-07-08T09:00:00.000Z');
    await phone.weigh(82, { dateISO: '2026-07-08' });
    goTo('2026-07-09T15:20:00.000Z');
    const day = { dateISO: '2026-07-10', localDate: '2026-07-10' };
    const typo = await phone.weigh(28, day);
    // A photo has no moment of its own, only its day.
    const wrong = await phone.photograph([7, 7, 7], day);
    const file = await phone.file();
    await phone.delete('daily', typo);
    await phone.delete('media', wrong);
    await phone.emptyBin();

    assert.equal(missingFrom(file, await phone.file()).any, false, 'an older copy is kept for what he deleted');
    const { data } = (await bringIn(phone, file)).combined;
    assert.deepEqual(alive(data.daily).map((row) => row.bodyweight), [82]);
    assert.deepEqual(alive(data.media), []);
  } finally {
    if (TZ === undefined) delete process.env.TZ;
    else process.env.TZ = TZ;
  }
});

test('after an older file is restored, a discarded start has the number of a real workout', async () => {
  // A database counts on from the highest number that was brought into it. He
  // restored a file with two of his three workouts, started one by mistake,
  // discarded it and emptied the bin. "Number 3 was deleted" then threw his real
  // third workout into the bin when the second copy was added, and the copy went.
  const before = await Phone.empty();
  for (const session of ['A', 'B']) await before.train(session);
  await before.weigh(82);
  const file = await before.file();
  const third = await before.train('C');
  const weighIn = await before.weigh(83);

  const after = await Phone.empty();
  await write(after.db, file);
  const mistake = await after.start('D');
  const typo = await after.weigh(28);
  assert.deepEqual([mistake, typo], [third, weighIn], 'the numbers this is about');
  await after.delete('sessionLogs', mistake);
  await after.delete('daily', typo);
  await after.emptyBin();

  // The second copy asks the same question before it is written over.
  const copy = await before.file();
  assert.deepEqual(missingFrom(copy, await after.file()), { workouts: 1, weighIns: 1, measurements: 0, any: true });
  const { combined, report } = await bringIn(after, copy);
  assert.deepEqual(alive(combined.data.sessionLogs).map((log) => log.sessionId), ['A', 'B', 'C']);
  assert.deepEqual(alive(combined.data.daily).map((row) => row.bodyweight), [82, 83]);
  assert.deepEqual([report.binned.workouts, report.binned.weighIns], [0, 0]);
});

test('a workout deleted while the clock was behind comes back with an older file', async () => {
  // The deletion was "earlier" than the last set, so the set counted as work
  // done after it. The side that deleted it knew everything the other one knew.
  const phone = await Phone.empty();
  goTo('2027-09-20T17:00:00.000Z');
  const [mistake, kept] = [await phone.train('A'), await phone.train('B')];
  const weighIn = await phone.weigh(28);
  const other = await phone.copy();
  const older = await other.file();
  goTo('2027-09-10T17:00:00.000Z');
  await phone.delete('sessionLogs', mistake);
  await phone.delete('daily', weighIn);
  goTo('2027-09-21T17:00:00.000Z');

  for (const [here, there] of [[await phone.file(), older], [older, await phone.file()]]) {
    const { data } = combine(here, there, { plans }).combined;
    assert.deepEqual(alive(data.sessionLogs).map((log) => log.id), [kept]);
    assert.deepEqual(alive(data.sets).map((set) => set.sessionLogId), [kept, kept]);
    assert.equal(alive(data.daily).length, 0);
  }

  // Worked on after that over there, it is wanted again.
  await other.correctSet((await other.setsOf(mistake))[0].id, 'load', 102.5);
  assert.equal(alive(combine(await phone.file(), await other.file(), { plans }).combined.data.sessionLogs).length, 2);
});

test('two copies that both went on: a workout deleted on one is not the one with the same number on the other', async () => {
  const phone = await Phone.empty();
  await phone.train('A');
  const other = await phone.copy();
  const [mine, theirs] = [await phone.train('B', { sets: 3 }), await other.train('C', { sets: 2 })];
  assert.equal(mine, theirs);
  await other.delete('sessionLogs', theirs);
  await other.emptyBin();
  await other.train('D');
  const { data } = combine(await phone.file(), await other.file(), { plans }).combined;
  assert.deepEqual(alive(data.sessionLogs).map((log) => log.sessionId).sort(), ['A', 'B', 'D']);
});

test('the same weigh-in corrected on both sides: one correction vanishes without a word', async () => {
  const phone = await Phone.empty();
  const id = await phone.weigh(82, { note: 'after breakfast' });
  const other = await phone.copy();
  await phone.edit('daily', id, { bodyweight: 73.6 });
  await other.edit('daily', id, { bodyweight: 73.8 });

  for (const [here, there, kept] of [[phone, other, 'keptIncoming'], [other, phone, 'keptCurrent']]) {
    const { combined, report } = combine(await here.file(), await there.file(), { plans });
    assert.equal(combined.data.daily.length, 1);
    assert.equal(combined.data.daily[0].bodyweight, 73.8);
    assert.equal(report.changed.weighIns, 1);
    assert.equal(report.changed[kept], 1);
    // The screen of a weigh-in lists what it held before from these entries.
    const earlier = combined.data.auditLog.filter((entry) => entry.entity === 'daily' && entry.entityId === combined.data.daily[0].id);
    assert.ok(earlier.some((entry) => entry.action === 'edit' && entry.previous.bodyweight === 73.6));
    assert.ok(earlier.some((entry) => entry.action === 'edit' && entry.previous.bodyweight === 82));
  }
});

test('two weigh-ins on one day are taken for one', async () => {
  const [one, other] = [await Phone.empty(), await Phone.empty()];
  await one.weigh(82);
  await other.weigh(81.6);
  assert.equal(combine(await one.file(), await other.file(), { plans }).combined.data.daily.length, 2);
});

test('an old weigh-in without a stamp is doubled once its note was corrected', async () => {
  const phone = await Phone.empty();
  const id = await phone.add('daily', { bodyweight: 82, note: 'hotel scale' });
  await phone.add('daily', { bodyweight: 82.6, note: null });
  const older = await phone.file();
  await phone.edit('daily', id, { note: 'scale at the hotel' });
  const { data } = combine(older, await phone.file(), { plans }).combined;
  assert.deepEqual(data.daily.map((row) => row.note), ['scale at the hotel', null]);
});

test('a workout carried on with on two phones loses the sets of one of them', async () => {
  const phone = await Phone.empty();
  const id = await phone.start('A');
  await phone.log(0, 0);
  const other = await phone.copy();
  await phone.log(0, 1, { load: 105 });
  await other.log(1, 0, { exerciseId: 'row', load: 70 });
  await other.log(1, 1, { exerciseId: 'row', load: 70 });
  await other.finish();

  const { combined, report } = await bringIn(phone, await other.file());
  assert.equal(combined.data.sessionLogs.length, 1);
  assert.deepEqual((await phone.setsOf(id)).map((set) => set.logicalKey), [`${id}:0:0`, `${id}:0:1`, `${id}:1:0`, `${id}:1:1`]);
  assert.equal(report.changed.workouts, 1);
  assert.equal(report.added.workouts, 0);
  // Finished over there, so no longer the open one here.
  assert.equal((await phone.settings()).activeSessionLogId, null);
});

test('a workout moved to the right day leaves the sets of the other side behind', async () => {
  const phone = await Phone.empty();
  const id = await phone.start('A');
  await phone.log(0, 0);
  const other = await phone.copy();
  await other.log(0, 1);
  await other.finish();
  await phone.finish();
  await phone.redate(id, '2026-08-01');
  for (const [here, there] of [[phone, other], [other, phone]]) {
    const { data } = combine(await here.file(), await there.file(), { plans }).combined;
    assert.equal(data.sessionLogs[0].dateISO, '2026-08-01');
    assert.deepEqual(data.sets.map((set) => set.localDate), ['2026-08-01', '2026-08-01']);
  }
});

test('records from before every record had a name of its own are added again', async () => {
  const phone = await Phone.empty();
  const [first, second, third] = [await phone.train('A'), await phone.train('B'), await phone.train('C')];
  const bare = async (store, row, fields) => put(phone.db, store, Object.fromEntries(Object.entries(row).filter(([key]) => !fields.includes(key))));
  await bare('sessionLogs', await phone.row('sessionLogs', first), ['operationId']);
  await bare('sessionLogs', await phone.row('sessionLogs', second), ['operationId', 'startedAt', 'endedAt']);
  await put(phone.db, 'sessionLogs', { ...(await phone.row('sessionLogs', third)), operationId: `start:cycle-1-1:C:${today()}` });
  for (const set of await phone.rows('sets')) await put(phone.db, 'sets', { ...set, operationId: `migrated-v3-set-${set.id}` });
  const older = await phone.file();
  await phone.correctSet(1, 'reps', 6);

  const { combined } = combine(await phone.file(), older, { plans });
  assert.equal(combined.data.sessionLogs.length, 3);
  assert.equal(combined.data.sets.length, 6);
  assert.equal(combined.data.sets[0].reps, 6);
});

/* ═══════════════════════════════════════════════════════════════════════
   What points at what
   ═══════════════════════════════════════════════════════════════════════ */

test('two databases that numbered their old sets alike cannot both be stored', async () => {
  const [one, other] = [await Phone.empty(), await Phone.empty()];
  await one.train();
  await other.train();
  for (const phone of [one, other]) {
    for (const set of await phone.rows('sets')) await put(phone.db, 'sets', { ...set, operationId: `migrated-v3-set-${set.id}` });
  }
  const file = await other.file();
  // The database itself refuses two sets with one name, and with it the whole import.
  await bringIn(one, file);
  assert.equal((await one.rows('sets')).length, 4);
  assert.equal(combine(await one.file(), file, { plans }).report.nothingNew, true);
});

test('a max points at a set of somebody else', async () => {
  const { before, after } = await beforeAndAfter();
  const attempt = (await before.rows('sets')).at(-1);
  await before.setMax(attempt.id);
  await bringIn(after, await before.file());
  const [max] = await after.rows('maxes');
  const source = await after.row('sets', max.sourceSetId);
  assert.equal(source.timestampISO, attempt.timestampISO);
  assert.equal((await after.rows('maxHistory'))[0].sourceSetId, source.id);
});

test('a max that was beaten on the other phone is gone from the history', async () => {
  const [one, other] = [await Phone.empty(), await Phone.empty()];
  for (const [phone, load] of [[one, 120], [other, 125]]) {
    await phone.train('A', { sets: 1, load });
    await phone.setMax(1);
  }
  // A max that was set before there was a history.
  await remove(one.db, 'maxHistory', 1);
  const { data } = combine(await one.file(), await other.file(), { plans }).combined;
  assert.deepEqual(data.maxes.map((max) => max.workingMax), [125]);
  assert.deepEqual(data.maxHistory.map((max) => max.workingMax).sort(), [120, 125]);
  for (const max of data.maxHistory) assert.equal(data.sets.find((set) => set.id === max.sourceSetId).load, max.workingMax);
});

test('an exercise he added turns into another one he added under the same id', async () => {
  const [one, other] = [await Phone.empty(), await Phone.empty()];
  const ids = [await one.addExercise('Cable press'), await other.addExercise('Cable: press!')];
  assert.equal(ids[0], ids[1]);
  await one.train('A', { exerciseId: ids[0] });
  const swapped = await other.train('B', { exerciseId: ids[1] });
  await patchSessionLog(other.db, swapped, { deviations: { swaps: { 0: ids[1] }, extras: [{ ex: ids[1], sets: 2 }] } });
  await other.addExercise('Belt squat');
  await one.addExercise('Belt squat');

  const { data } = (await bringIn(one, await other.file())).combined;
  const { customExercises } = await one.settings();
  assert.deepEqual(customExercises.map((exercise) => exercise.name), ['Cable press', 'Belt squat', 'Cable: press!']);
  const nameOf = (id) => customExercises.find((exercise) => exercise.id === id).name;
  const [mine, theirs] = data.sessionLogs;
  assert.deepEqual(data.sets.map((set) => nameOf(set.exerciseId)), ['Cable press', 'Cable press', 'Cable: press!', 'Cable: press!']);
  assert.equal(mine.sessionId, 'A');
  assert.equal(nameOf(theirs.deviations.swaps[0]), 'Cable: press!');
  assert.equal(nameOf(theirs.deviations.extras[0].ex), 'Cable: press!');
});

test('a backup without the pictures takes the pictures off the phone', async () => {
  const phone = await Phone.empty();
  const kept = await phone.photograph([1, 2, 3]);
  await phone.photograph([4, 5, 6]);
  const backup = withoutPhotoBytes(await phone.file());
  await phone.edit('media', kept, { note: 'week 1' });

  const other = await Phone.empty();
  await bringIn(other, backup);
  assert.equal((await other.rows('media')).length, 2);

  for (const [here, there] of [[await phone.file(), backup], [backup, await phone.file()]]) {
    const { combined, report } = combine(here, there, { plans });
    const { data } = combined;
    assert.equal(report.pictures, here === backup ? 2 : 0, 'he is not told that the pictures come back');
    assert.deepEqual(data.media.map((row) => [...row.imageBytes]), [[1, 2, 3], [4, 5, 6]]);
    assert.deepEqual(data.media.map((row) => row.note), ['week 1', null]);
    assert.ok(data.media.every((row) => !row.photoLeftOut));
  }
});

/* ═══════════════════════════════════════════════════════════════════════
   The workout that is still running
   ═══════════════════════════════════════════════════════════════════════ */

test('the open workout is closed or lost by an import', async () => {
  const { before, after } = await beforeAndAfter();
  await before.start('E');
  await before.log(0, 0);
  const lastSet = nowISO();
  await after.start('B');
  await after.log(0, 0);
  const running = await after.open();

  const { report } = await bringIn(after, await before.file());
  assert.equal((await after.open()).operationId, running.operationId);
  const { cycleSequence: rotation } = await after.open();
  assert.deepEqual(report.openWorkout, { side: 'current', planId: FOPIP, sessionId: 'B', rotation, dateISO: today() });
  assert.notEqual(rotation, running.cycleSequence);
  // The one in the file cannot be finished from anywhere. It ends at its last set.
  assert.equal(report.closedWorkouts, 1);
  const left = (await after.rows('sessionLogs')).filter((log) => !log.endedAt);
  assert.equal(left.length, 1);
  const closed = (await after.rows('sessionLogs')).find((log) => log.sessionId === 'E');
  assert.deepEqual([closed.endedAt, closed.status, closed.isPartial], [lastSet, 'partial', true]);
});

test('a workout that was running when the log went is not open again on the phone', async () => {
  const before = await Phone.empty();
  await before.train('A');
  await before.start('B');
  await before.log(0, 0);
  const after = await Phone.empty();
  await bringIn(after, await before.file());
  assert.equal((await after.open()).sessionId, 'B');
});

/* ═══════════════════════════════════════════════════════════════════════
   Through the real import
   ═══════════════════════════════════════════════════════════════════════ */

test('what was combined does not pass the checks of the import', async () => {
  const { before, after } = await beforeAndAfter();
  await before.photograph([7, 8, 9]);
  const { zip } = buildExport(await before.file(), plans[FOPIP]);
  const { combined, report } = combine(await after.file(), parseImport(zip), { plans });

  assert.deepEqual(validateImport(combined).problems, []);
  assert.equal(importPolicy(combined).complete, true);
  await write(after.db, combined);
  assert.deepEqual(verifyAgainst(combined, await after.file()).problems, []);
  assert.deepEqual((await checkIntegrity(after.db)).problems, []);
  for (const store of ALL_STORES) assert.equal((await after.rows(store)).length, report.stores[store].total, store);

  // And the phone goes on from there.
  await after.choosePlan(FOPIP);
  await after.train('B');
  assert.equal((await after.rows('sessionLogs')).at(-1).cycleSequence, 7);
});

test('combining changes the logs it was given', async () => {
  const { before, after } = await beforeAndAfter();
  const [here, there] = [await after.file(), await before.file()];
  const copies = structuredClone([here, there]);
  combine(here, there, { plans });
  missingFrom(here, there);
  assert.deepEqual([here, there], copies);
});

test('one record that lacks a field keeps the whole backup out', async () => {
  // Working maxes from before they had a time did that: "Cannot read properties
  // of null", and not one of the workouts could be added.
  const { before, after } = await beforeAndAfter();
  await before.photograph([7, 8, 9]);
  await before.setMax((await before.rows('sets')).at(-1).id);
  await before.delete('daily', 1);
  const files = [await after.file(), await before.file()];
  const [here, there] = files;

  const pick = (row, isIn) => Object.fromEntries(Object.entries(row).filter(([field]) => isIn(field)));
  for (const store of ALL_STORES) {
    const key = { settings: 'key', maxes: 'exerciseId' }[store] ?? 'id';
    const fields = new Set(files.flatMap((file) => file.data[store]).flatMap((row) => Object.keys(row)));
    fields.delete(key);
    for (const field of fields) {
      for (const isIn of [(name) => name !== field, (name) => name === field || name === key]) {
        const [bareHere, bareThere] = files.map((file) => ({ ...file, data: { ...file.data, [store]: file.data[store].map((row) => pick(row, isIn)) } }));
        for (const [x, y] of [[bareHere, there], [here, bareThere], [bareHere, bareThere], [bareThere, here], [bareThere, there]]) {
          assert.doesNotThrow(() => combine(x, y, { plans }), `${store}: ${isIn(key) && isIn(field) ? 'only' : 'without'} ${field}`);
        }
      }
    }
  }
});

test('a plan this version does not know makes the import fail', async () => {
  const { before, after } = await beforeAndAfter();
  const { combined } = combine(await after.file(), await before.file());
  assert.equal(combined.data.sessionLogs.length, 8 + 3);
  assert.deepEqual(validateImport(combined).problems, []);
});

/* ═══════════════════════════════════════════════════════════════════════
   Is anything in the older copy that is not here?
   ═══════════════════════════════════════════════════════════════════════ */

test('one workout after the loss passes for the whole log', async () => {
  const { before, after } = await beforeAndAfter();
  assert.deepEqual(missingFrom(await before.file(), await after.file()), { workouts: 8, weighIns: 1, measurements: 1, any: true });
  assert.deepEqual(missingFrom(await before.file(), await before.file()), { workouts: 0, weighIns: 0, measurements: 0, any: false });
  // Both numbered their workouts from 1, and both deleted number 1.
  await after.delete('sessionLogs', 1);
  await after.emptyBin();
  assert.equal(missingFrom(await before.file(), await after.file()).workouts, 8);
  await bringIn(after, await before.file());
  assert.equal(missingFrom(await before.file(), await after.file()).any, false);
});

test('ordinary use looks as if something had been lost', async () => {
  const phone = await Phone.empty();
  const [first, second] = [await phone.train('A'), await phone.train('B')];
  const [weighIn, tape] = [await phone.weigh(82), await phone.measure(84)];
  await phone.start('C');
  const set = await phone.log(0, 0);
  const older = await phone.file();

  await phone.retype(set, { load: 90 });
  await phone.log(0, 0, { exerciseId: 'row' });
  await phone.finish();
  await phone.edit('daily', weighIn, { bodyweight: 81 });
  await phone.redate(second, '2026-08-02');
  await phone.advance();
  assert.equal(missingFrom(older, await phone.file()).any, false);

  await phone.delete('sessionLogs', first);
  await phone.delete('measurements', tape);
  assert.equal(missingFrom(older, await phone.file()).any, false, 'in the bin');
  await phone.emptyBin();
  assert.equal(missingFrom(older, await phone.file()).any, false, 'emptied out of the bin');
});

test('a workout that is there without one of its sets passes for complete', async () => {
  const phone = await Phone.empty();
  await phone.train('A', { sets: 3 });
  await phone.weigh(82);
  const older = await phone.file();
  await remove(phone.db, 'sets', 2);
  assert.deepEqual(missingFrom(older, await phone.file()), { workouts: 1, weighIns: 0, measurements: 0, any: true });
});

/* ═══════════════════════════════════════════════════════════════════════
   Whole histories, made up
   ═══════════════════════════════════════════════════════════════════════ */

/** The same choices for the same seed, so that a failure can be run again. */
function choicesFrom(seed) {
  let state = seed * 2654435761;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
  return { chance: (p) => next() < p, upTo: (n) => Math.floor(next() * n), pick: (list) => list[Math.floor(next() * list.length)] };
}

const BODY = ['daily', 'measurements', 'niggles', 'media'];
const LIFTS = ['bench', 'row', 'squat'];
const ADDED = ['Cable press', 'cable press', 'Cable: press!', 'Belt squat', 'Belt squat 2'];

/** Something he might do next. What the app would refuse is not done. */
const DOINGS = [
  [14, async (phone, { pick, upTo, chance }) => {
    const open = await phone.open();
    if (!open) return phone.start(pick((await phone.plan()).meta.rotationOrder));
    const slot = upTo(3);
    const there = (await phone.setsOf(open.id)).filter((set) => !set.deletedAtISO && set.slotIndex === slot).length;
    // Now and then a place that is taken: logged again, or swapped to another exercise.
    const place = there && chance(0.15) ? upTo(there) : there;
    return phone.log(slot, place, { exerciseId: chance(0.8) ? LIFTS[slot] : pick(LIFTS), load: 40 + upTo(80), note: chance(0.2) ? `felt ${++made}` : null });
  }],
  [5, async (phone, { chance }) => (await phone.open()) && phone.finish({ note: chance(0.5) ? `workout ${++made}` : null })],
  [1, async (phone) => {
    const open = await phone.open();
    return open && phone.delete('sessionLogs', open.id);
  }],
  [2, async (phone, { pick, upTo }) => {
    const open = await phone.open();
    const sets = open ? alive(await phone.setsOf(open.id)) : [];
    return sets.length && phone.retype(pick(sets).id, { load: 40 + upTo(80) });
  }],
  [1, async (phone, { pick, upTo }) => {
    const sets = await live(phone, 'sets');
    return sets.length && phone.correctSet(pick(sets).id, 'reps', 1 + upTo(12));
  }],
  [1, async (phone, { pick }) => {
    const sets = await live(phone, 'sets');
    return sets.length && phone.delete('sets', pick(sets).id);
  }],
  [3, (phone, { upTo }) => phone.weigh(70 + upTo(200) / 10)],
  [2, (phone, { upTo }) => phone.measure(75 + upTo(200) / 10)],
  [1, (phone, { upTo }) => phone.add('niggles', { area: 'elbow', severity: upTo(5), note: `since set ${++made}` })],
  [1, (phone, { upTo }) => phone.photograph([upTo(256), upTo(256), ++made % 256])],
  [3, async (phone, { pick, chance }) => {
    const store = pick(BODY);
    const rows = await live(phone, store);
    const patch = store === 'daily' && chance(0.5) ? { bodyweight: 60 + (++made % 40) } : { note: `note ${++made}` };
    return rows.length && phone.edit(store, pick(rows).id, patch);
  }],
  [2, async (phone, { pick }) => {
    const store = pick(['sessionLogs', ...BODY]);
    const rows = await live(phone, store);
    return rows.length && phone.delete(store, pick(rows).id);
  }],
  [2, async (phone, { pick }) => {
    const binned = await deletedRecords(phone.db);
    if (!binned.length) return null;
    const { store, id, row } = pick(binned);
    // A place somebody else has taken since is not given back by the app either.
    return !String(row.logicalKey).includes('#displaced') && phone.restore(store, id);
  }],
  [0.5, (phone) => phone.emptyBin()],
  [2, async (phone) => !(await phone.open()) && phone.advance()],
  [0.3, async (phone, { upTo }) => !(await phone.open()) && phone.correctRotation(1 + upTo(6))],
  [0.5, async (phone, { pick, upTo }) => {
    const { meta } = await phone.plan();
    const logs = (await live(phone, 'sessionLogs')).filter((log) => belongsTo(log, meta.id));
    const [log, to] = [logs.length && pick(logs), 1 + upTo(6)];
    return log && log.cycleSequence !== to && phone.move(log.id, to);
  }],
  [0.4, async (phone, { pick }) => {
    const to = pick([FOPIP, FLOPIP]);
    return !(await phone.open()) && to !== (await phone.plan()).meta.id && phone.choosePlan(to);
  }],
  [0.7, async (phone, { pick }) => {
    const exerciseId = await phone.addExercise(pick(ADDED));
    const open = await phone.open();
    return open && phone.log(3, alive(await phone.setsOf(open.id)).filter((set) => set.slotIndex === 3).length, { exerciseId });
  }],
  [0.7, async (phone, { pick }) => {
    const sets = await live(phone, 'sets');
    return sets.length && phone.setMax(pick(sets).id);
  }],
  [0.5, async (phone, { pick }) => (await phone.open()) && phone.setReadiness(pick(['yellow', 'normal']))],
  [0.5, async (phone, { pick, upTo }) => {
    const logs = await live(phone, 'sessionLogs');
    return logs.length && phone.redate(pick(logs).id, `2026-07-${10 + upTo(20)}`);
  }],
  [0.4, async (phone, { pick }) => {
    const logs = (await live(phone, 'sessionLogs')).filter((log) => log.endedAt);
    return logs.length && !(await phone.open()) && phone.reopen(pick(logs).id);
  }],
];
const WEIGHT = DOINGS.reduce((sum, [weight]) => sum + weight, 0);

async function liveOn(phones, choices, steps) {
  for (let step = 0; step < steps; step++) {
    let left = choices.upTo(WEIGHT * 10) / 10;
    const [, doing] = DOINGS.find(([weight]) => (left -= weight) < 0) ?? DOINGS[0];
    await doing(choices.pick(phones), choices);
    if (choices.chance(0.2)) pass(12 * 60);
  }
}

/** How two logs come to be: what happened to him, and what else can. */
const PASTS = {
  async 'the log was lost and he trained on'(choices) {
    const [before, after] = [await Phone.empty(), await Phone.empty()];
    await liveOn([before], choices, 60);
    await liveOn([after], choices, 25);
    return [after, before];
  },
  async 'the file is an older state of the phone'(choices) {
    const phone = await Phone.empty();
    await liveOn([phone], choices, 40);
    const file = await phone.copy();
    await liveOn([phone], choices, 30);
    return [phone, file];
  },
  async 'two phones went on from one log'(choices) {
    const phone = await Phone.empty();
    await liveOn([phone], choices, 30);
    const other = await phone.copy();
    await liveOn([phone, other], choices, 50);
    return [phone, other];
  },
  async 'an older file was restored, and he went on from that'(choices) {
    const phone = await Phone.empty();
    await liveOn([phone], choices, 30);
    const older = await phone.copy();
    await liveOn([phone], choices, 25);
    await liveOn([older], choices, 25);
    return [older, phone];
  },
};

/* ── the truth, and what a merge made of it ── */

const COUNTING = ['sessionLogs', 'sets', ...BODY, 'maxHistory', 'auditLog'];
const FILED = ['id', 'operationId', 'logicalKey', 'sessionLogId', 'sourceSetId', 'cycleId', 'cycleSequence', 'blockId'];
const MARKS = ['updatedAtISO', 'editedAtISO', 'deletedAtISO', 'status', 'statusBeforeDelete', 'imageBytes', 'thumbBytes'];
const ENDING = ['endedAt', 'localEndDate', 'isPartial'];
const placeOf = (set) => [set.slotIndex, set.setIndex, set.exerciseId];

/** What a row says, in one text, without where it is filed. Exercises go by their name. */
function said(row, exercises, skip = []) {
  const out = {};
  for (const field of Object.keys(row).sort()) {
    if (FILED.includes(field) || MARKS.includes(field) || skip.includes(field) || row[field] == null) continue;
    out[field] = field === 'exerciseId' ? exercises.get(row[field]) ?? row[field] : row[field];
  }
  return JSON.stringify(out);
}

const exercisesIn = (data) =>
  new Map((data.settings.find((row) => row.key === 'customExercises')?.value ?? []).map(({ id, name }) => [id, name.toLowerCase()]));

/**
 * What must have become of a record, from what really happened to it on both
 * sides. When one of the two is an older state of the other, a number means the
 * same in both, and what was emptied out of the bin can always be shown.
 */
function fateOf(one, other, { isOneLine = false } = {}) {
  if (!one || !other) return (one ?? other).binned != null ? 'bin' : 'log';
  const isUnclear = [one, other].some((fact) => fact.forgotten || fact.vague);
  if (isUnclear && (one.binned == null) !== (other.binned == null)) return 'bin if it can be shown';
  if (one.purged || other.purged) {
    const [gone, here] = one.purged ? [one, other] : [other, one];
    if (here.binned != null || isOneLine) return 'bin';
    return here.used > gone.binned ? 'log' : 'bin if it can be shown';
  }
  if (one.binned == null || other.binned == null) {
    if (one.binned == null && other.binned == null) return 'log';
    const [binned, here] = one.binned != null ? [one, other] : [other, one];
    return here.used > binned.binned ? 'log' : 'bin';
  }
  return 'bin';
}

const tally = { pairs: 0, records: 0, shared: 0, unproven: 0, merged: 0, renumbered: 0 };

/** Compare a combined log with the truth. Returns who is who in it. */
async function check(here, there, { combined, report, ids }, { isOneLine } = {}) {
  const phones = { current: here, incoming: there };
  const files = { current: (await here.file()).data, incoming: (await there.file()).data };
  const { data } = combined;
  const rows = Object.fromEntries(ALL_STORES.map((store) => [store, new Map(data[store].map((row) => [row.id ?? row.key ?? row.exerciseId, row]))]));
  for (const store of ALL_STORES) assert.equal(rows[store].size, data[store].length, `one key for two rows in ${store}`);
  for (const field of ['logicalKey', 'operationId']) {
    const values = data.sets.map((set) => set[field]);
    assert.equal(new Set(values).size, values.length, `two sets with one ${field}`);
  }

  /* No record is lost, none is doubled, and no two have become one. */
  const nameAt = new Map();
  const idOf = new Map();
  const alias = new Map();
  const twice = new Set();
  for (const side of ['current', 'incoming']) {
    for (const store of COUNTING) {
      for (const row of files[side][store]) {
        const name = phones[side].who.get(`${store}:${row.id}`);
        const id = ids[side][store].get(row.id);
        assert.ok(rows[store].has(id), `${name} is lost`);
        // Without the audit entry that says what it held before, a niggle is two. Rather that than one of them gone.
        if (idOf.has(name) && idOf.get(name) !== id) {
          assert.ok(here.facts.get(name)?.forgotten || there.facts.get(name)?.forgotten, `${name} is there twice`);
          twice.add(name);
        }
        idOf.set(name, id);
        const other = nameAt.get(`${store}:${id}`);
        if (other && other !== name) {
          // Both phones went on with one workout and logged the same set number of the same exercise.
          assert.equal(store, 'sets', `${name} and ${other} have become one`);
          const twin = files.current.sets.find((set) => ids.current.sets.get(set.id) === id);
          assert.deepEqual(placeOf(row), placeOf(twin), `${name} and ${other} have become one`);
          alias.set(name, other);
        } else nameAt.set(`${store}:${id}`, name);
      }
    }
  }
  for (const store of COUNTING) {
    for (const [id, row] of rows[store]) assert.ok(nameAt.has(`${store}:${id}`) || row.reason === 'merged', `${store} ${id} comes from nowhere`);
  }

  /* Each is in the log or in the bin as it should be, and says what was said last. */
  const exercises = { combined: exercisesIn(data), current: exercisesIn(files.current), incoming: exercisesIn(files.incoming) };
  const rowOn = (side, store, id) => files[side][store].find((row) => ids[side][store].get(row.id) === id) ?? null;
  const aliased = new Set([...alias].flat());
  /** A set that was emptied out with its workout is as if it had never been there: it stands or falls with the workout. */
  const factOn = (phone, name) => {
    const fact = phone.facts.get(name);
    return phone.facts.get(fact?.parent)?.purged ? undefined : fact;
  };
  const closed = new Set(
    ['current', 'incoming'].flatMap((side) => files[side].sessionLogs.filter((log) => !log.endedAt).map((log) => ids[side].sessionLogs.get(log.id)))
  );
  for (const [name, id] of idOf) {
    const { store } = here.facts.get(name) ?? there.facts.get(name) ?? {};
    tally.records += 1;
    if (!store || aliased.has(name) || twice.has(name)) continue;
    const row = rows[store].get(id);
    const [one, other] = [factOn(here, name), factOn(there, name)];
    if (one && other) tally.shared += 1;
    if (store !== 'maxHistory') {
      let fate = fateOf(one, other, { isOneLine });
      const home = store === 'sets' ? rows.sessionLogs.get(row.sessionLogId) : null;
      if (home?.deletedAtISO) fate = 'bin';
      if (fate === 'bin if it can be shown') tally.unproven += !row.deletedAtISO;
      else assert.equal(row.deletedAtISO ? 'bin' : 'log', fate, `${name} is in the wrong place`);
      if (store === 'sessionLogs') assert.equal(row.status === 'deleted', !!row.deletedAtISO, `${name} has the wrong status`);
    }
    const skip = [...(store === 'sets' ? ['localDate'] : []), ...(closed.has(id) ? ENDING : [])];
    const versions = ['current', 'incoming'].map((side) => [side, rowOn(side, store, id)]).filter(([, version]) => version);
    const isKnown = versions.length > 1 && one.edited !== other.edited && !one.forgotten && !other.forgotten;
    const last = isKnown ? [versions[one.edited > other.edited ? 0 : 1]] : versions;
    const says = said(row, exercises.combined, skip);
    assert.ok(last.some(([side, version]) => said(version, exercises[side], skip) === says), `${name} does not say what was said last: ${says}`);
    if (store === 'media') assert.deepEqual([...row.imageBytes], [...versions[0][1].imageBytes]);
    if (store === 'sessionLogs') {
      const filed = last.map(([side, version]) => ids[side].cycles.get(version.cycleId));
      assert.ok(filed.includes(row.cycleId), `${name} is filed in ${row.cycleId} and not in ${filed}`);
    }
  }

  /* What he typed is somewhere: in the record, or in the list of what it held before. */
  const trail = new Map();
  for (const entry of data.auditLog) {
    const about = subjectOf(entry);
    if (about) trail.set(about, [...(trail.get(about) ?? []), entry]);
  }
  const typed = { sessionLogs: ['note'], sets: ['exerciseId', 'load', 'reps', 'note'], daily: ['bodyweight', 'note'], measurements: ['waist', 'note'], niggles: ['severity', 'note'] };
  for (const side of ['current', 'incoming']) {
    for (const [store, fields] of Object.entries(typed)) {
      for (const row of files[side][store]) {
        const id = ids[side][store].get(row.id);
        for (const field of fields.filter((each) => row[each] != null)) {
          const plain = (value, from) => (field === 'exerciseId' ? exercises[from].get(value) ?? value : value);
          const held = [rows[store].get(id)[field], ...(trail.get(`${store}:${id}`) ?? []).flatMap((entry) => [entry.field === field ? entry.from : null, entry.previous?.[field]])];
          assert.ok(held.some((value) => plain(value, 'combined') === plain(row[field], side)), `${store} ${id}: the ${field} ${row[field]} is nowhere`);
        }
      }
    }
  }

  /* Whatever pointed at a record points at the same one. What pointed at nothing does not point at another. */
  const pointsRight = (side, store, from, to, what, name) => {
    const real = alias.get(name) ?? name;
    // A restored copy counts on from what it has, and can use the number of one that is gone. That is in the file already.
    const isReused = ['current', 'incoming'].some((each) => {
      const stored = files[each][store].some((row) => row.id === from && phones[each].who.get(`${store}:${from}`) !== name);
      return stored && (each === side || [...phones[each].about.values()].includes(name));
    });
    if (isReused || twice.has(name)) return;
    const wasThere = files[side][store].some((row) => row.id === from);
    if (wasThere || (idOf.has(name) && rows[store].has(to))) assert.equal(to, idOf.get(real), `${what} points at another record`);
    else assert.ok(!rows[store].has(to), `${what} pointed at nothing, and now at ${nameAt.get(`${store}:${to}`)}`);
  };
  for (const side of ['current', 'incoming']) {
    for (const set of files[side].sets) {
      const row = rows.sets.get(ids[side].sets.get(set.id));
      pointsRight(side, 'sessionLogs', set.sessionLogId, row.sessionLogId, `set ${set.id}`, phones[side].who.get(`sessionLogs:${set.sessionLogId}`));
      assert.ok(row.logicalKey.startsWith(`${row.sessionLogId}:`), `set ${set.id} has the key of another workout`);
    }
    for (const max of files[side].maxHistory) {
      const row = rows.maxHistory.get(ids[side].maxHistory.get(max.id));
      pointsRight(side, 'sets', max.sourceSetId, row.sourceSetId, `max ${max.id}`, phones[side].about.get(phones[side].who.get(`maxHistory:${max.id}`)));
    }
    for (const max of files[side].maxes) {
      const [exerciseId] = [...exercises.combined].find(([, name]) => name === exercises[side].get(max.exerciseId)) ?? [max.exerciseId];
      const row = rows.maxes.get(exerciseId);
      if (row.setAtISO === max.setAtISO) pointsRight(side, 'sets', max.sourceSetId, row.sourceSetId, `the max of ${exerciseId}`, phones[side].about.get(max.setAtISO));
      else assert.ok(row.setAtISO > max.setAtISO, 'an older max stands');
    }
    for (const entry of files[side].auditLog) {
      const [about, row] = [subjectOf(entry), rows.auditLog.get(ids[side].auditLog.get(entry.id))];
      if (!about) continue;
      const [store, from] = about.split(':');
      const name = phones[side].about.get(phones[side].who.get(`auditLog:${entry.id}`));
      pointsRight(side, store, Number(from), Number(subjectOf(row).split(':')[1]), `entry ${entry.id}`, name);
    }
  }

  /* One open workout at most, and it is the one the settings name. */
  const settings = new Map(data.settings.map((row) => [row.key, row.value]));
  const running = data.sessionLogs.filter((log) => !log.endedAt && !log.deletedAtISO).map((log) => log.id);
  assert.deepEqual(running, settings.get('activeSessionLogId') == null ? [] : [settings.get('activeSessionLogId')]);
  const mine = await here.open();
  if (mine && !running.length) assert.ok(rowOn('incoming', 'sessionLogs', mine.id)?.endedAt || rows.sessionLogs.get(mine.id).deletedAtISO, 'the open workout was closed');

  checkRotations(files, rows, settings, ids);

  /* What he is told adds up. */
  for (const [word, store] of Object.entries({ workouts: 'sessionLogs', sets: 'sets', weighIns: 'daily', measurements: 'measurements', niggles: 'niggles', photos: 'media' })) {
    const told = report.added[word] + report.staying[word] + report.same[word] + report.changed[word];
    assert.equal(told, alive(data[store]).length, `the count of ${word}`);
  }
  for (const store of ALL_STORES) assert.equal(report.stores[store].total, data[store].length);
  tally.pairs += 1;
  tally.merged += data.auditLog.filter((entry) => entry.reason === 'merged').length;
  tally.renumbered += report.rotations.length;
  // Two names for one record: the same one of them whichever phone it is seen from.
  const oneName = new Map([...alias].flatMap(([x, y]) => [x, y].map((name) => [name, [x, y].sort()[0]])));
  const nameOf = (key) => oneName.get(nameAt.get(key)) ?? nameAt.get(key) ?? 'none';
  /** The record a max or an entry points at, unless the number is another's by now. */
  const aboutOf = (store, row) => {
    const said = nameOf(store === 'maxHistory' ? `sets:${row.sourceSetId}` : subjectOf(row));
    const name = nameAt.get(`${store}:${row.id}`);
    const real = here.about.get(name) ?? there.about.get(name);
    return row.reason === 'merged' || said === (oneName.get(real) ?? real) ? said : 'none';
  };
  return { nameOf, aboutOf };
}

function checkRotations(files, rows, settings, ids) {
  const stored = [...rows.cycles.values()];
  for (const [planId, plan] of Object.entries(plans)) {
    const numbers = stored.filter((cycle) => belongsTo(cycle, planId)).map((cycle) => cycle.sequence);
    assert.equal(new Set(numbers).size, numbers.length, `two rotations with one number: ${numbers.sort((x, y) => x - y)}`);
    const keys = cycleSettingKeys(planId);
    const pointer = Number(settings.get(keys.sequence) ?? 1);
    assert.ok(pointer <= plan.meta.rotations);
    const implied = newCycle(plan, { sequence: pointer, startedAtISO: settings.get(keys.startedAtISO), localStartDate: settings.get(keys.startedDate) });

    for (const log of [...rows.sessionLogs.values()].filter((each) => planIdOf(each) === planId)) {
      const cycle = rows.cycles.get(log.cycleId) ?? (numbers.includes(pointer) ? null : implied);
      assert.equal(cycle?.id, log.cycleId, `workout ${log.id} is in no rotation`);
      assert.deepEqual([cycle.sequence, planIdOf(cycle)], [log.cycleSequence, planId]);
      assert.equal(log.blockId, blockFor(plan, log.cycleSequence).id);
    }

    /*
     * No two rotations of one side are put together, and its own stay in the
     * order they were in. One that both know stays where it is, even when he
     * had numbered it far ahead by hand.
     */
    for (const [side, other] of [['current', 'incoming'], ['incoming', 'current']]) {
      const shared = new Set(ids[other].cycles.values());
      const went = new Map();
      for (const log of alive(files[side].sessionLogs).filter((each) => planIdOf(each) === planId)) {
        const { cycleId, cycleSequence } = rows.sessionLogs.get(ids[side].sessionLogs.get(log.id));
        if (cycleId === ids[side].cycles.get(log.cycleId)) went.set(log.cycleSequence, { cycleId, number: cycleSequence });
      }
      const inTheirOrder = [...went].sort((x, y) => x[0] - y[0]).map(([, now]) => now);
      const told = `the rotations of the ${side} side went to ${inTheirOrder.map(({ number }) => number)}`;
      assert.equal(new Set(inTheirOrder.map(({ number }) => number)).size, inTheirOrder.length, told);
      const own = inTheirOrder.filter(({ cycleId }) => !shared.has(cycleId)).map(({ number }) => number);
      assert.deepEqual(own, [...own].sort((x, y) => x - y), told);
    }
  }
}

/** One log as a list of what is in it, for comparing two that numbered it differently. */
function contents({ combined }, { nameOf, aboutOf }, { ignoreEnding = false } = {}) {
  const { data } = combined;
  const exercises = exercisesIn(data);
  const skip = ignoreEnding ? [...ENDING, 'localDate'] : ['localDate'];
  const saysEntry = (row) => [row.atISO, row.action, row.from, row.to, said(row.previous ?? {}, exercises), row.previous?.cycleSequence].join();
  const lines = [];
  for (const store of COUNTING) {
    for (const row of data[store]) {
      lines.push([
        store,
        row.reason === 'merged' ? 'merged' : nameOf(`${store}:${row.id}`),
        store === 'auditLog' ? saysEntry(row) : said(row, exercises, skip),
        row.deletedAtISO ?? '',
        row.cycleSequence ?? '',
        row.sessionLogId ? nameOf(`sessionLogs:${row.sessionLogId}`) : '',
        row.sourceSetId || (store === 'auditLog' && subjectOf(row)) ? aboutOf(store, row) : '',
      ].join(' | '));
    }
  }
  for (const max of data.maxes) lines.push(`max | ${exercises.get(max.exerciseId) ?? max.exerciseId} | ${max.workingMax} | ${max.setAtISO}`);
  for (const name of exercises.values()) lines.push(`exercise | ${name}`);
  return lines.sort();
}

const PAIRS = Number(process.env.MERGE_PAIRS ?? 15);
const FIRST = Number(process.env.MERGE_SEED ?? 1);

for (const [past, begin] of Object.entries(PASTS)) {
  const isOneLine = begin === PASTS['the file is an older state of the phone'];
  test(`${past}: a record is lost, doubled, mixed up or misfiled`, async () => {
    for (let seed = FIRST; seed < FIRST + PAIRS; seed++) {
      try {
        goTo('2026-08-03T08:00:00.000Z');
        const [here, there] = await begin(choicesFrom(seed));
        const [mine, theirs] = [await here.file(), await there.file()];

        const result = combine(mine, theirs, { plans });
        const known = await check(here, there, result, { isOneLine });
        assert.deepEqual(validateImport(result.combined).problems, []);

        // The same file again, and what this phone itself was before.
        for (const [what, file] of [['the file', theirs], ['the phone as it was', mine]]) {
          const again = combine(result.combined, file, { plans });
          assert.deepEqual(inOrder(again.combined), inOrder(result.combined), `${what} was added a second time`);
          assert.equal(again.report.nothingNew, true, `${what} is not new`);
        }

        // From the other phone's side the same log comes out.
        const mirrored = combine(theirs, mine, { plans });
        const knownThere = await check(there, here, mirrored, { isOneLine });
        const ignoreEnding = !!((await here.open()) || (await there.open()));
        assert.deepEqual(contents(result, known, { ignoreEnding }), contents(mirrored, knownThere, { ignoreEnding }));

        // Nothing either of them had is missing, and the database takes it.
        assert.equal(missingFrom(mine, result.combined).any, false);
        assert.equal(missingFrom(theirs, result.combined).any, false);
        await write(here.db, result.combined);
        assert.deepEqual(verifyAgainst(result.combined, await here.file()).problems, []);
        assert.deepEqual((await checkIntegrity(here.db)).problems, []);
      } catch (error) {
        throw new Error(`MERGE_SEED=${seed}: ${error.message}`, { cause: error });
      }
    }
  });
}

test('the made-up histories would pass because nothing happened in them', () => {
  if (process.env.MERGE_PAIRS) console.log(tally);
  assert.equal(tally.pairs, 2 * PAIRS * Object.keys(PASTS).length);
  assert.ok(tally.records > 50 * tally.pairs);
  assert.ok(tally.shared > 0 && tally.merged > 0 && tally.renumbered > 0);
});
