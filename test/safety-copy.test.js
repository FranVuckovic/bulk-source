/**
 * The second copy of the log.
 *
 * It exists because Chrome can delete the whole database. The app then opened as
 * if it were new, and training went on in it. Most tests here are about that
 * moment: a copy that follows the database replaces the last good log with a log
 * of one workout.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createFakeEnv } from './helpers/fake-indexeddb.js';
import {
  openDatabase,
  DB_VERSION,
  put,
  getAll,
  saveSession,
  snapshot,
  withTransaction,
  request,
  softDeleteSession,
  softDeleteRow,
  editDatedRow,
  deleteSessionCascade,
  remove,
  ALL_STORES,
} from '../js/db.js';
import { applyImport, validateImport, verifyAgainst } from '../js/export.js';
import { writeCopy, readCopy, describeCopy, keepCopy, dropCopy, COPY_KEYS } from '../js/safety-copy.js';

const freshDb = () => openDatabase({ indexedDB: createFakeEnv().indexedDB, version: DB_VERSION });

/** What localStorage is to this module, with room for as much as Chrome gives it. */
class FakeStorage {
  constructor({ room = 5 * 1024 * 1024, cells = new Map() } = {}) {
    Object.assign(this, { room, cells });
  }
  getItem(key) {
    return this.cells.has(key) ? this.cells.get(key) : null;
  }
  setItem(key, value) {
    const others = [...this.cells].filter(([other]) => other !== key).reduce((sum, [k, v]) => sum + k.length + v.length, 0);
    if (others + key.length + String(value).length > this.room) {
      // A real one throws this and leaves the old value where it was.
      throw Object.assign(new Error('exceeded the quota'), { name: 'QuotaExceededError' });
    }
    this.cells.set(key, String(value));
  }
  removeItem(key) {
    this.cells.delete(key);
  }
  /** The same storage as another tab, or the next start of the app, sees it. */
  again() {
    return new FakeStorage({ room: this.room, cells: this.cells });
  }
}

// In the past: a deletion is stamped with the real clock, and one from before
// the workout itself would not be believed.
const day = (n) => new Date(Date.UTC(2026, 2, 1 + n)).toISOString().slice(0, 10);

/** One invented workout with its sets. `log` names the database it was logged in. */
async function train(db, n, { log = 'before', sets = 4 } = {}) {
  const dateISO = day(n);
  return saveSession(
    db,
    {
      dateISO, localDate: dateISO, startedAt: `${dateISO}T17:00:00.000Z`, endedAt: `${dateISO}T18:00:00.000Z`,
      sessionId: 'ABC'[n % 3], planId: 'flopip-2', operationId: `start:${log}:${n}`, status: 'complete', deletedAtISO: null,
    },
    Array.from({ length: sets }, (_, i) => ({
      exerciseId: ['benchComp', 'legpress'][i % 2], slotIndex: i, setIndex: 0, load: 60 + 2.5 * i, reps: 8, rpe: 8,
      logicalKey: `${log}:${n}:${i}`, operationId: `${log}:${n}:${i}`, timestampISO: `${dateISO}T17:1${i % 10}:00.000Z`, deletedAtISO: null,
    }))
  );
}

/** A log with some workouts and a weigh-in, as it was before it disappeared. */
async function fullLog(workouts = 6) {
  const db = await freshDb();
  for (let n = 0; n < workouts; n++) await train(db, n);
  await put(db, 'daily', { dateISO: day(1), savedAtISO: `${day(1)}T06:30:00.000Z`, bodyweight: 71.3, note: 'invented' });
  await put(db, 'maxes', { exerciseId: 'benchComp', workingMax: 97.5, conf: 'high', setAtISO: day(1) });
  await put(db, 'settings', { key: 'activePlanId', value: 'flopip-2' });
  return db;
}

const keysOf = (storage) => [...storage.cells.keys()].sort();

/* ── it is a real copy ───────────────────────────────────────────────── */

test('the second copy can be put back into an empty database, whole', async () => {
  // A copy nobody ever restored is a hope, not a copy. This one goes through
  // the same check and the same import as a file.
  const db = await fullLog();
  const storage = new FakeStorage();
  const wrote = await writeCopy(storage, () => snapshot(db), { appVersion: 'v2.30.0' });
  assert.equal(wrote.ok, true);
  assert.equal(wrote.written, true);

  const copy = readCopy(storage.again());
  assert.equal(copy.ok, true);
  const report = validateImport(copy.snapshot);
  assert.equal(report.ok, true, report.problems.join('; '));
  assert.equal(report.complete, true, 'it restores like a complete backup');

  const target = await freshDb();
  await applyImport(target, copy.snapshot, { withTransaction, request });
  const check = verifyAgainst(copy.snapshot, await snapshot(target));
  assert.equal(check.ok, true, check.problems.join('; '));
  assert.deepEqual((await snapshot(target)).data.sets, (await snapshot(db)).data.sets);
});

test('a copy says what is in it, without what is in the bin', async () => {
  const db = await fullLog(6);
  await softDeleteSession(db, 6);
  const storage = new FakeStorage();
  await writeCopy(storage, await snapshot(db), { appVersion: 'v2.30.0' });

  const { atISO, ...said } = describeCopy(storage);
  assert.equal(said.workouts, 5, 'the number he sees in the app');
  assert.equal(said.counts.sessionLogs, 6, 'the one in the bin is in the copy all the same');
  assert.equal(said.weighIns, 1);
  assert.equal(said.newestWorkout, day(4));
  assert.equal(said.appVersion, 'v2.30.0');
  assert.ok(Date.parse(atISO), 'and when it was made');
  assert.equal(said.snapshot, undefined, 'describing it does not unpack it');
});

test('pictures stay out of the copy, and it says how many', async () => {
  const db = await fullLog(2);
  const picture = { imageBytes: new Uint8Array(300000).fill(7), thumbBytes: new Uint8Array(9000).fill(8), bytes: 300000 };
  await put(db, 'media', { dateISO: day(0), kind: 'physique', note: 'front', ...picture });
  // Restored from a zip once: it still names the files it came from.
  await put(db, 'media', { dateISO: day(1), kind: 'physique', ...picture, photoFile: 'photos/x.jpg', thumbFile: 'photos/x-thumb.jpg' });
  await put(db, 'media', { dateISO: day(1), kind: 'physique', ...picture, deletedAtISO: `${day(4)}T10:00:00.000Z` });
  await put(db, 'media', { dateISO: day(1), kind: 'formcheck', note: 'video on the laptop', fileRef: 'bench.mp4' });

  const storage = new FakeStorage();
  const wrote = await writeCopy(storage, await snapshot(db));
  assert.equal(wrote.photosLeftOut, 2, 'not the one in the bin, and not the reference that never had a picture');
  assert.ok(wrote.chars < 20000, `the pictures would have filled the storage: ${wrote.chars}`);

  const { media } = readCopy(storage).snapshot.data;
  assert.equal(media.length, 4, 'what is known about each photo stays');
  assert.equal(media[0].note, 'front');
  assert.equal(media[0].photoLeftOut, true, 'and it is marked, so it cannot pass for a photo that never was');
  assert.equal(media[3].photoLeftOut, undefined);
  assert.ok(media.every((row) => !row.imageBytes && !row.thumbBytes && !row.photoFile && !row.thumbFile));
  assert.equal(validateImport(readCopy(storage).snapshot).photosLeftOut, 2);
});

/* ── THE RULE ────────────────────────────────────────────────────────── */

test('one workout after a wipe does not replace the last good copy', async () => {
  // The log disappeared, the app looked new, and the next workout was logged.
  const full = await fullLog(6);
  const storage = new FakeStorage();
  await writeCopy(storage, () => snapshot(full));
  const good = storage.getItem(COPY_KEYS.a);

  const wiped = await freshDb();
  const empty = await writeCopy(storage, () => snapshot(wiped));
  assert.deepEqual(empty, { ok: true, written: false, setAside: false }, 'an empty log is not worth copying');
  assert.equal(readCopy(storage).workouts, 6, 'and does not touch what is there');

  await train(wiped, 40, { log: 'after' });
  const wrote = await writeCopy(storage, () => snapshot(wiped));
  assert.equal(wrote.ok, true);
  assert.equal(wrote.setAside, true, 'the app is told, so it can tell him');
  assert.equal(readCopy(storage, 'kept').workouts, 6);
  assert.equal(readCopy(storage, 'latest').workouts, 1);

  // And every workout after that one leaves it alone too.
  for (let n = 41; n < 45; n++) {
    await train(wiped, n, { log: 'after' });
    assert.equal((await writeCopy(storage, () => snapshot(wiped))).setAside, false);
  }
  assert.equal(readCopy(storage, 'latest').workouts, 5);
  assert.equal(storage.getItem(COPY_KEYS.a), good, 'the good copy is the same to the last character');
});

test('the same holds after the app was closed and opened in between', async () => {
  // While the app runs it remembers what it wrote. After a restart it has to
  // open the copy to know, and the answer has to be the same.
  const storage = new FakeStorage();
  const full = await fullLog(3);
  await writeCopy(storage, () => snapshot(full));
  const wiped = await freshDb();
  await train(wiped, 40, { log: 'after' });

  const later = storage.again();
  assert.equal((await writeCopy(later, () => snapshot(wiped))).setAside, true);
  assert.equal(readCopy(later, 'kept').workouts, 3);
});

test('a wiped log that starts again with the same numbers is still a different log', async () => {
  // Both databases count from 1. Compared by id, the first workout after the
  // wipe is the first one from before it, and nothing would look lost.
  const storage = new FakeStorage();
  const full = await fullLog(1);
  await writeCopy(storage, () => snapshot(full));
  const wiped = await freshDb();
  await train(wiped, 40, { log: 'after' });
  assert.equal((await getAll(wiped, 'sessionLogs'))[0].id, (await getAll(full, 'sessionLogs'))[0].id);

  assert.equal((await writeCopy(storage, () => snapshot(wiped))).setAside, true);
  assert.equal(readCopy(storage, 'kept').snapshot.data.sessionLogs[0].operationId, 'start:before:0');
});

test('a lost weigh-in is enough to keep the copy', async () => {
  const full = await fullLog(0);
  const storage = new FakeStorage();
  await writeCopy(storage, () => snapshot(full));
  const wiped = await freshDb();
  await put(wiped, 'daily', { dateISO: day(40), savedAtISO: `${day(40)}T06:30:00.000Z`, bodyweight: 71.9 });
  assert.equal((await writeCopy(storage, () => snapshot(wiped))).setAside, true);
  assert.equal(readCopy(storage, 'kept').weighIns, 1);
});

test('a set that vanished from a workout is a loss too, also while the app is open', async () => {
  // The workout is still in the log, so only looking at workouts it is all
  // there. The copy is the one place that still has the set.
  const db = await fullLog(3);
  const storage = new FakeStorage();
  await writeCopy(storage, () => snapshot(db));
  await remove(db, 'sets', 5);
  assert.equal((await writeCopy(storage, () => snapshot(db))).setAside, true);
  assert.equal(readCopy(storage, 'kept').snapshot.data.sets.length, 12);
  assert.equal(readCopy(storage, 'latest').snapshot.data.sets.length, 11);
});

test('a second wipe overwrites neither copy', async () => {
  const storage = new FakeStorage();
  const full = await fullLog(6);
  await writeCopy(storage, () => snapshot(full));
  const second = await freshDb();
  for (let n = 40; n < 43; n++) await train(second, n, { log: 'after' });
  await writeCopy(storage, () => snapshot(second));
  const before = new Map(storage.cells);

  const third = await freshDb();
  await train(third, 80, { log: 'again' });
  const wrote = await writeCopy(storage, () => snapshot(third));
  assert.equal(wrote.ok, false, 'two copies hold what is nowhere else, so the newest state is not copied');
  assert.equal(wrote.reason, 'waiting');
  assert.deepEqual(storage.cells, before);

  // Once he has answered about the first, the second one takes its place.
  await dropCopy(storage, 'kept');
  assert.equal((await writeCopy(storage, () => snapshot(third))).setAside, true);
  assert.equal(readCopy(storage, 'kept').workouts, 3);
  assert.equal(readCopy(storage, 'latest').workouts, 1);
});

test('deleting, emptying the bin and correcting are not losses', async () => {
  // Every false alarm here is a line on the Train screen about an older copy
  // that holds nothing he wants, and the next real one is not believed.
  const db = await fullLog(6);
  await put(db, 'daily', { dateISO: day(2), savedAtISO: `${day(2)}T06:30:00.000Z`, bodyweight: 7.1 });
  const storage = new FakeStorage();
  const copied = async (what) => {
    const wrote = await writeCopy(storage.again(), () => snapshot(db));
    assert.equal(wrote.ok, true, what);
    assert.equal(wrote.setAside, false, what);
  };
  await copied('the first copy');

  await softDeleteSession(db, 2);
  await copied('a workout moved to the bin');
  await deleteSessionCascade(db, 2);
  await copied('the bin emptied');

  // Binned and destroyed between two copies: the copy still has it alive.
  await softDeleteSession(db, 3);
  await deleteSessionCascade(db, 3);
  await softDeleteRow(db, 'daily', 2);
  await remove(db, 'daily', 2);
  await copied('binned and destroyed before the next copy');

  await editDatedRow(db, 'daily', 1, { bodyweight: 71.8, dateISO: day(3) });
  await copied('a weigh-in corrected and moved to another day');
  const [log] = (await getAll(db, 'sessionLogs')).filter((row) => row.id === 4);
  await put(db, 'sessionLogs', { ...log, dateISO: day(9), localDate: day(9), startedAt: `${day(9)}T17:05:00.000Z` });
  await copied('a workout moved to another day');
});

test('when the comparison itself fails, the copy is kept', async () => {
  const storage = new FakeStorage();
  await writeCopy(storage, await snapshot(await fullLog(6)));
  const wrote = await writeCopy(storage.again(), await snapshot(await fullLog(6)), {
    missing() {
      throw new Error('a shape nobody thought of');
    },
  });
  assert.equal(wrote.setAside, true, 'not knowing is no reason to throw a log away');
  assert.equal(readCopy(storage, 'kept').workouts, 6);
});

test('the comparison gets the older log first', async () => {
  // Swapped, it would ask what the wiped log has that the good one lacks, and
  // a log with nothing in it lacks nothing.
  const storage = new FakeStorage();
  await writeCopy(storage, await snapshot(await fullLog(6)));
  const seen = [];
  await writeCopy(storage.again(), await snapshot(await fullLog(2)), {
    missing(older, newer) {
      seen.push([older, newer].map((side) => (side.data ?? side).sessionLogs.length));
      return { workouts: 0, weighIns: 0, measurements: 0, any: false };
    },
  });
  assert.deepEqual(seen, [[6, 2]]);
  assert.equal(readCopy(storage).workouts, 2, 'and its answer is followed');
  assert.equal(readCopy(storage, 'kept').reason, 'none');
});

/* ── when something goes wrong ───────────────────────────────────────── */

test('a full storage leaves the last copy as it was and says the newest is not copied', async () => {
  const db = await fullLog(6);
  const storage = new FakeStorage();
  const first = await writeCopy(storage, () => snapshot(db));
  storage.room = first.chars + 60;

  for (let n = 6; n < 30; n++) await train(db, n);
  const wrote = await writeCopy(storage, () => snapshot(db));
  assert.equal(wrote.ok, false);
  assert.equal(wrote.reason, 'full');
  assert.match(wrote.message, /no room/);
  assert.equal(readCopy(storage).workouts, 6);
});

test('with room for one copy only, the older log wins over the newest', async () => {
  const full = await fullLog(20);
  const storage = new FakeStorage();
  const first = await writeCopy(storage, () => snapshot(full));
  storage.room = first.chars + 100;

  const wiped = await freshDb();
  await train(wiped, 40, { log: 'after' });
  const wrote = await writeCopy(storage, () => snapshot(wiped));
  assert.equal(wrote.ok, false);
  assert.equal(wrote.reason, 'full');
  assert.equal(wrote.setAside, true, 'setting it aside took no room: only the mark moved');
  assert.equal(readCopy(storage, 'kept').workouts, 20);
  assert.equal(readCopy(storage, 'latest').reason, 'none');

  // Not even room for the mark: it stays where it is, and stays protected.
  const packed = new FakeStorage();
  await writeCopy(packed, () => snapshot(full));
  packed.room = packed.getItem(COPY_KEYS.a).length + COPY_KEYS.a.length;
  assert.equal((await writeCopy(packed, () => snapshot(wiped))).reason, 'full');
  assert.equal(readCopy(packed).workouts, 20);
});

test('half a copy, a changed letter and a wrong count are refused, never thrown', async () => {
  const storage = new FakeStorage();
  await writeCopy(storage, await snapshot(await fullLog(6)));
  const text = storage.getItem(COPY_KEYS.a);
  const envelope = JSON.parse(text);
  const refuses = (broken, why, reason = 'damaged') => {
    storage.cells.set(COPY_KEYS.a, typeof broken === 'string' ? broken : JSON.stringify(broken));
    const answer = readCopy(storage);
    assert.equal(answer.ok, false, why);
    assert.equal(answer.reason, reason, why);
    assert.ok(answer.message, why);
    assert.equal(answer.snapshot, undefined, 'and nothing of it is handed out');
  };

  for (const length of [0, 1, 40, text.length >> 1, text.length - 1]) refuses(text.slice(0, length), `cut to ${length}`);
  for (const length of [0, 7, 400, envelope.payload.length - 4]) {
    refuses({ ...envelope, payload: envelope.payload.slice(0, length) }, `payload cut to ${length}`);
  }
  const middle = envelope.payload.length >> 1;
  const swapped = envelope.payload[middle] === 'A' ? 'B' : 'A';
  refuses({ ...envelope, payload: envelope.payload.slice(0, middle) + swapped + envelope.payload.slice(middle + 1) }, 'one letter');
  refuses({ ...envelope, crc: envelope.crc ^ 1 }, 'a wrong checksum');
  refuses({ ...envelope, bytes: envelope.bytes + 1 }, 'a wrong length');
  refuses({ ...envelope, bytes: 4e9 }, 'a length no phone has memory for');
  refuses({ ...envelope, counts: { ...envelope.counts, sessionLogs: 7 } }, 'a workout short');
  refuses('null', 'nothing');
  refuses('"a note of some other page"', 'something else entirely');
  refuses({ ...envelope, format: 2 }, 'made by a newer version', 'newer');

  storage.cells.set(COPY_KEYS.a, text);
  assert.equal(readCopy(storage).ok, true, 'the copy it all started from is good');
});

test('a damaged copy is replaced by a good one, and a copy from a newer version is not', async () => {
  const db = await fullLog(6);
  const damaged = new FakeStorage();
  damaged.setItem(COPY_KEYS.a, '{"format":1,"counts":{"sessionLogs":61},"payload":"AAAA"');
  assert.equal((await writeCopy(damaged, () => snapshot(db))).setAside, false);
  assert.equal(readCopy(damaged).workouts, 6);

  // An older build started once by accident must not throw away what a newer
  // one wrote and it cannot read.
  const newer = new FakeStorage();
  newer.setItem(COPY_KEYS.a, '{"format":2,"counts":{},"payload":"AAAA"}');
  assert.equal((await writeCopy(newer, () => snapshot(db))).setAside, true);
  assert.equal(readCopy(newer, 'kept').reason, 'newer');
  assert.equal(readCopy(newer, 'latest').workouts, 6);
});

test('a damaged newest copy takes nothing from the older one beside it', async () => {
  const storage = new FakeStorage();
  await writeCopy(storage, await snapshot(await fullLog(6)));
  const wiped = await freshDb();
  await train(wiped, 40, { log: 'after' });
  await writeCopy(storage, () => snapshot(wiped));
  const newest = storage.getItem(COPY_KEYS.b);

  for (const broken of [newest.slice(0, newest.length >> 1), newest.replace(/"crc":\d+/, '"crc":1'), '']) {
    const beside = new FakeStorage({ cells: new Map(storage.cells) });
    beside.setItem(COPY_KEYS.b, broken);
    assert.equal(readCopy(beside, 'latest').reason, 'damaged');
    assert.equal(readCopy(beside, 'kept').workouts, 6);

    // The next write mends the newest and still leaves the older one alone.
    assert.equal((await writeCopy(beside, () => snapshot(wiped))).ok, true);
    assert.equal(readCopy(beside, 'latest').workouts, 1);
    assert.equal(readCopy(beside, 'kept').workouts, 6);
  }
});

test('without CompressionStream the copy is bigger and just as readable', async () => {
  const db = await fullLog(6);
  const packed = await writeCopy(new FakeStorage(), () => snapshot(db));

  class Breaks {
    constructor() {
      throw new TypeError("Unsupported compression format: 'deflate-raw'");
    }
  }
  for (const CompressionStream of [null, Breaks]) {
    const storage = new FakeStorage();
    const wrote = await writeCopy(storage, () => snapshot(db), { CompressionStream });
    assert.equal(wrote.ok, true);
    assert.ok(wrote.chars > packed.chars * 3, 'it really is not packed');
    assert.deepEqual(readCopy(storage).snapshot.data.sets, (await snapshot(db)).data.sets);
  }
});

test('a copy that cannot be read back never replaces one that can', async () => {
  // A compressor that drops the end of the data without saying so. Nothing
  // would be noticed until the day the copy is needed.
  class Loses {
    constructor() {
      const inner = new CompressionStream('deflate-raw');
      const [first] = [new TransformStream({
        transform(chunk, controller) {
          controller.enqueue(chunk.subarray(0, chunk.length >> 1));
        },
      })];
      this.writable = inner.writable;
      this.readable = inner.readable.pipeThrough(first);
    }
  }
  const db = await fullLog(6);
  const storage = new FakeStorage();
  await writeCopy(storage, () => snapshot(db));
  await train(db, 7);
  const wrote = await writeCopy(storage, () => snapshot(db), { CompressionStream: Loses });
  assert.equal(wrote.ok, false);
  assert.equal(wrote.reason, 'failed');
  assert.equal(readCopy(storage).workouts, 6, 'the last good one is still there');
});

test('a snapshot that failed or lacks a store changes nothing', async () => {
  const storage = new FakeStorage();
  const db = await fullLog(6);
  await writeCopy(storage, () => snapshot(db));
  const before = new Map(storage.cells);

  const closed = await writeCopy(storage, () => Promise.reject(new Error('The database connection is closing.')));
  assert.equal(closed.reason, 'failed');
  assert.match(closed.detail, /closing/, 'why, for whoever has to find out');

  const whole = await snapshot(db);
  const { daily, ...rest } = whole.data;
  assert.ok(daily);
  assert.equal((await writeCopy(storage, { ...whole, data: rest })).reason, 'failed', 'part of a log is not a copy of it');
  assert.equal((await writeCopy(storage, undefined)).reason, 'failed');
  assert.deepEqual(storage.cells, before);
});

test('a workout started while the log is being read does not spoil the copy', async () => {
  // The stores are read one after the other, so the copy got the first set of a
  // workout and not the workout. Its checksum was right, and the import refused
  // all of it: found out on the day it is needed.
  for (let wait = 0; wait < 24; wait++) {
    const db = await fullLog(1);
    const storage = new FakeStorage();
    const writing = writeCopy(storage, () => snapshot(db));
    for (let i = 0; i < wait; i++) await new Promise((resolve) => setImmediate(resolve));
    await train(db, 9);
    assert.equal((await writing).ok, true);
    const report = validateImport(readCopy(storage).snapshot);
    assert.equal(report.ok, true, `${wait}: ${report.problems.join('; ')}`);
  }

  // The same without depending on who is faster.
  const torn = await snapshot(await fullLog(2));
  torn.data.sessionLogs.pop();
  const storage = new FakeStorage();
  const wrote = await writeCopy(storage, torn);
  assert.equal(wrote.setsLeftOut, 4, 'nothing is left out without saying so');
  assert.equal(readCopy(storage).snapshot.data.sets.length, 4);
});

test('a set that landed alone in a new database does not count as a log', async () => {
  // The database was deleted under the open page, and the page logged on.
  const storage = new FakeStorage();
  await writeCopy(storage, await snapshot(await fullLog(6)));
  const wiped = await freshDb();
  await put(wiped, 'sets', { sessionLogId: 6, exerciseId: 'benchComp', slotIndex: 0, setIndex: 4, load: 60, reps: 8, logicalKey: '6:0:4', operationId: 'alone' });
  assert.deepEqual(await writeCopy(storage, () => snapshot(wiped)), { ok: true, written: false, setAside: false });
  assert.equal(readCopy(storage).workouts, 6);
});

test('a browser that refuses storage gets an answer, not an error', async () => {
  const refuse = () => {
    throw Object.assign(new Error('Access is denied for this document.'), { name: 'SecurityError' });
  };
  const db = await fullLog(1);
  for (const storage of [null, undefined, { getItem: refuse, setItem: refuse, removeItem: refuse }]) {
    assert.equal((await writeCopy(storage, () => snapshot(db))).reason, 'unavailable');
    assert.equal((await keepCopy(storage)).reason, 'unavailable');
    assert.equal((await dropCopy(storage, 'both')).reason, 'unavailable');
    assert.equal(readCopy(storage).reason, 'unavailable');
    assert.equal(describeCopy(storage, 'kept').reason, 'unavailable');
  }
});

/* ── two at the same time ────────────────────────────────────────────── */

/** A compressor that takes a while: the first one asked for takes the longest. */
function slowFirst() {
  let delay = 60;
  return class {
    constructor(format) {
      const inner = new CompressionStream(format);
      const wait = delay;
      delay = 0;
      const hold = new TransformStream({ flush: () => new Promise((resolve) => setTimeout(resolve, wait)) });
      this.writable = inner.writable;
      this.readable = inner.readable.pipeThrough(hold);
    }
  };
}

test('of two writes at the same time the later state is what is left', async () => {
  // The first takes longer to pack. Finishing last, it would have put the log
  // back to how it was before the last workout.
  const db = await fullLog(6);
  const storage = new FakeStorage();
  const CompressionStream = slowFirst();
  const earlier = await snapshot(db);
  await train(db, 7);
  const later = await snapshot(db);

  const answers = await Promise.all([
    writeCopy(storage, earlier, { CompressionStream }),
    writeCopy(storage, later, { CompressionStream }),
  ]);
  assert.deepEqual(answers.map((a) => a.ok && !a.setAside), [true, true]);
  assert.equal(readCopy(storage).workouts, 7);
  assert.deepEqual(keysOf(storage), [COPY_KEYS.a]);
});

test('two tabs writing at the same time lose nothing', async () => {
  const db = await fullLog(6);
  const here = new FakeStorage();
  const there = here.again();
  const CompressionStream = slowFirst();
  const earlier = await snapshot(db);
  await train(db, 7);
  const later = await snapshot(db);

  await Promise.all([writeCopy(here, earlier, { CompressionStream }), writeCopy(there, later, { CompressionStream })]);
  // The tab that was behind finished last. It may not replace what it has not
  // seen, so the fuller copy is set aside rather than overwritten.
  const copies = [readCopy(here, 'latest'), readCopy(here, 'kept')];
  assert.equal(Math.max(...copies.map((copy) => copy.workouts ?? 0)), 7);
  assert.ok(copies.every((copy) => copy.ok));
});

test('an erase while a copy is being made leaves no copy behind', async () => {
  // Otherwise the app would offer him, on the next start, the log he had just
  // erased on purpose.
  const db = await fullLog(6);
  const storage = new FakeStorage();
  await writeCopy(storage, () => snapshot(db));
  await keepCopy(storage);

  const running = writeCopy(storage, () => snapshot(db), { CompressionStream: slowFirst() });
  const erased = dropCopy(storage, 'both');
  await running;
  assert.deepEqual(await erased, { ok: true });
  assert.deepEqual(keysOf(storage), []);
});

test('a write that has to wait takes the log as it is when its turn comes', async () => {
  const db = await fullLog(6);
  const storage = new FakeStorage();
  const first = writeCopy(storage, () => snapshot(db), { CompressionStream: slowFirst() });
  const second = writeCopy(storage, () => snapshot(db));
  await train(db, 7);
  await first;
  assert.equal((await second).workouts, 7);
});

/* ── his answers ─────────────────────────────────────────────────────── */

test('"Start empty" keeps the copy, and a second one is not lost to it', async () => {
  const storage = new FakeStorage();
  assert.equal((await keepCopy(storage)).reason, 'none');

  await writeCopy(storage, await snapshot(await fullLog(6)));
  assert.deepEqual(await keepCopy(storage), { ok: true, setAside: true });
  assert.equal(readCopy(storage, 'kept').workouts, 6);
  assert.equal(readCopy(storage, 'latest').reason, 'none');
  assert.deepEqual(await keepCopy(storage), { ok: true, setAside: false }, 'asked twice, it is still kept');

  // He starts empty, trains, and it happens again before he has answered.
  const second = await freshDb();
  await train(second, 40, { log: 'after' });
  await writeCopy(storage, () => snapshot(second));
  assert.equal((await keepCopy(storage)).reason, 'waiting');
  assert.equal(readCopy(storage, 'kept').workouts, 6);
  assert.equal(readCopy(storage, 'latest').workouts, 1);
});

test('deleting one copy leaves the other, and an unknown name deletes nothing', async () => {
  const storage = new FakeStorage();
  await writeCopy(storage, await snapshot(await fullLog(6)));
  const wiped = await freshDb();
  await train(wiped, 40, { log: 'after' });
  await writeCopy(storage, () => snapshot(wiped));

  for (const slot of [undefined, null, '', 'a', 'older']) assert.equal((await dropCopy(storage, slot)).ok, false);
  assert.equal(readCopy(storage, 'kept').workouts, 6);
  assert.equal(readCopy(storage, 'latest').workouts, 1);
  assert.equal(readCopy(storage, 'older').ok, false);

  await dropCopy(storage, 'kept');
  assert.equal(readCopy(storage, 'kept').reason, 'none');
  assert.equal(readCopy(storage, 'latest').workouts, 1);

  // The copy that is left goes on being the one that is written.
  await train(wiped, 41, { log: 'after' });
  await writeCopy(storage, () => snapshot(wiped));
  assert.equal(readCopy(storage).workouts, 2);
  assert.equal(keysOf(storage).length, 1);
});

test('two copies without the mark are both safe', async () => {
  // The mark is a few letters in their own key. Should it ever be gone, one of
  // the two still counts as set aside, and the other is compared as always.
  const storage = new FakeStorage();
  await writeCopy(storage, await snapshot(await fullLog(6)));
  const wiped = await freshDb();
  await train(wiped, 40, { log: 'after' });
  await writeCopy(storage, () => snapshot(wiped));
  storage.removeItem(COPY_KEYS.kept);

  const third = await freshDb();
  await train(third, 80, { log: 'again' });
  assert.equal((await writeCopy(storage, () => snapshot(third))).reason, 'waiting');
  assert.deepEqual(new Set(['kept', 'latest'].map((slot) => readCopy(storage, slot).workouts)), new Set([6, 1]));
});

/* ── size ────────────────────────────────────────────────────────────── */

test('years of training fit, twice', async () => {
  // Chrome gives a site about five million characters. Two copies have to fit
  // into them for as long as a log is likely to grow: here 800 workouts of 28
  // sets, which is four years of training four times a week.
  const data = Object.fromEntries(ALL_STORES.map((store) => [store, []]));
  const exercises = ['benchComp', 'legpress', 'pullupNorm', 'rowCSR', 'lateral', 'triOH', 'curlEZ'];
  for (let n = 1; n <= 800; n++) {
    const dateISO = day(n);
    const operationId = `start:flopip-2:${Math.ceil(n / 5)}:${'ABCDE'[n % 5]}:${(n * 2654435761 % 4294967296).toString(16)}-${(n * 40503 % 65536).toString(16)}`;
    data.sessionLogs.push({ id: n, dateISO, localDate: dateISO, startedAt: `${dateISO}T17:0${n % 10}:12.345Z`, endedAt: `${dateISO}T18:1${n % 10}:45.678Z`, sessionId: 'ABCDE'[n % 5], planId: 'flopip-2', operationId, bodyweight: 64 + (n % 50) / 10, deletedAtISO: null });
    for (let i = 0; i < 28; i++) {
      data.sets.push({
        id: n * 28 + i, sessionLogId: n, logicalKey: `${n}:${i >> 2}:${i % 4}`, operationId: `${n}:${i >> 2}:${i % 4}-${dateISO}T17:${10 + i}:${10 + ((n * 7 + i) % 50)}.${100 + ((n * 37 + i * 11) % 900)}Z`,
        exerciseId: exercises[i >> 2], slotIndex: i >> 2, setIndex: i % 4, load: 40 + ((n * 3 + i * 7) % 60) * 2.5, reps: 3 + ((n + i) % 10), rpe: 6 + ((n + i) % 9) / 2,
        timestampISO: `${dateISO}T17:${10 + i}:${10 + ((n * 7 + i) % 50)}.${100 + ((n * 37 + i * 11) % 900)}Z`, localDate: dateISO, timeZone: 'Etc/UTC', isIndexSet: i % 4 === 0, toFailure: false, note: null, deletedAtISO: null,
      });
    }
    data.daily.push({ id: n, dateISO, savedAtISO: `${dateISO}T06:${10 + (n % 50)}:00.000Z`, bodyweight: 64 + (n % 70) / 10 });
  }
  const storage = new FakeStorage();
  const wrote = await writeCopy(storage, { format: 4, takenAtISO: '2028-10-01T10:00:00.000Z', kind: 'json-snapshot', data });
  assert.equal(wrote.ok, true, wrote.message);
  assert.ok(wrote.chars * 2 < 5 * 1024 * 1024 * 0.8, `${wrote.chars} characters`);

  const wiped = await freshDb();
  await train(wiped, 1000, { log: 'later' });
  assert.equal((await writeCopy(storage, () => snapshot(wiped))).setAside, true);
  assert.equal(readCopy(storage, 'kept').workouts, 800);
  assert.equal(readCopy(storage, 'latest').workouts, 1);
});

/* ── wording ─────────────────────────────────────────────────────────── */

test('no answer of the second copy talks about how it works', () => {
  // He reads these on the screen, in English that is not his first language.
  const source = readFileSync(new URL('../js/safety-copy.js', import.meta.url), 'utf8');
  const messages = [...source.slice(source.indexOf('const MESSAGES'), source.indexOf('const no =')).matchAll(/'([^']+)'/g)].map((m) => m[1]);
  assert.equal(messages.length, 7);
  for (const message of messages) {
    assert.doesNotMatch(message, /!|localStorage|IndexedDB|quota|origin|atomic|checksum|payload|JSON|storage/i, message);
    for (const sentence of message.split('. ')) assert.ok(sentence.split(' ').length <= 16, `too long: ${sentence}`);
  }
});
