/**
 * The file after a workout, the copy that leaves the phone, and the one line
 * that says when something about them is not right.
 *
 * A backup that has to be remembered is an old one on the day it is needed. A
 * file the app makes by itself is only worth something if it is complete, if it
 * opens, and if the app is honest about when it has none.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { constants, deflateRawSync } from 'node:zlib';

import { createFakeEnv } from './helpers/fake-indexeddb.js';
import { openDatabase, DB_VERSION, put, getAll, saveSession, snapshot, withTransaction, request, writeSetting } from '../js/db.js';
import {
  applyImport,
  buildExport,
  importPolicy,
  inflateRaw,
  makeZip,
  parseImport,
  readZip,
  validateImport,
  verifyAgainst,
} from '../js/export.js';
import {
  backupFacts,
  backupName,
  backupStamp,
  backupStatus,
  buildBackup,
  buildSendCopy,
  fileDueAfterWeighIn,
  isFullBackup,
  sendDue,
  spokenMonths,
  spokenTime,
  withStamp,
} from '../js/backup.js';

const freshDb = () => openDatabase({ indexedDB: createFakeEnv().indexedDB, version: DB_VERSION });
const bytesOf = (text) => new TextEncoder().encode(text);

/** An evening in the phone's own time, whatever zone the test runs in. */
const evening = (day = 16, hour = 20, minute = 5) => new Date(2027, 4, day, hour, minute, 0);

/** A log with something in most stores. All of it is invented. */
async function someLog({ workouts = 5 } = {}) {
  const db = await freshDb();
  for (let n = 0; n < workouts; n++) {
    const dateISO = `2027-05-${String(10 + n).padStart(2, '0')}`;
    await saveSession(
      db,
      { dateISO, sessionId: 'ABCDE'[n % 5], startedAt: `${dateISO}T17:00:00.000Z`, endedAt: `${dateISO}T18:00:00.000Z`, operationId: `start:${n}`, note: n ? null : 'naïve, "très dur" 💪' },
      Array.from({ length: 6 }, (_, i) => ({ exerciseId: 'benchComp', slotIndex: 0, setIndex: i, load: 80 + n, reps: 8 - (i % 3), rpe: 8, logicalKey: `${n}:0:${i}`, operationId: `${n}:0:${i}` }))
    );
  }
  await put(db, 'daily', { dateISO: '2027-05-10', savedAtISO: '2027-05-10T06:30:00.000Z', bodyweight: 71.3 });
  await put(db, 'measurements', { dateISO: '2027-05-10', savedAtISO: '2027-05-10T06:35:00.000Z', waist: 71 });
  await put(db, 'niggles', { dateISO: '2027-05-11', site: 'Right ankle', severity: 1 });
  await put(db, 'maxes', { exerciseId: 'benchComp', workingMax: 97.5, conf: 'high', setAtISO: '2027-05-10' });
  await put(db, 'cycles', { id: 'flopip-2:1', sequence: 1, planId: 'flopip-2', status: 'active' });
  await put(db, 'settings', { key: 'activePlanId', value: 'flopip-2' });
  return db;
}

async function putBack(parsed, db) {
  const target = db ?? (await freshDb());
  const report = validateImport(parsed);
  assert.equal(report.ok, true, report.problems.join('; '));
  await applyImport(target, parsed, { withTransaction, request });
  return target;
}

/* ── the file ────────────────────────────────────────────────────────── */

test('the file after a workout is a complete backup that restores the whole log', async () => {
  const db = await someLog();
  const file = await buildBackup(await snapshot(db), { now: evening(), appVersion: 'v2.30.0' });
  assert.equal(file.type, 'application/zip');

  const parsed = parseImport(file.bytes);
  assert.deepEqual(importPolicy(parsed).reasons, []);
  assert.equal(importPolicy(parsed).complete, true, 'the import takes it for complete, so a new phone gets everything');
  assert.equal(isFullBackup(file.meta), true);
  assert.equal(file.meta.workouts, 5);
  assert.equal(file.meta.appVersion, 'v2.30.0');

  const after = (await snapshot(await putBack(parsed))).data;
  const before = (await snapshot(db)).data;
  for (const store of ['sessionLogs', 'sets', 'daily', 'measurements', 'niggles', 'maxes', 'cycles']) {
    assert.deepEqual(after[store], before[store], store);
  }
});

test('the file is small, and other programs can open it', async () => {
  // He is short of space, and that is what deleted the log in the first place.
  const db = await someLog({ workouts: 20 });
  const taken = await snapshot(db);
  const { bytes } = await buildBackup(taken, { now: evening() });
  const plain = JSON.stringify(taken).length;
  assert.ok(bytes.length * 5 < plain, `${bytes.length} bytes for ${plain} of data`);

  const dir = mkdtempSync(join(tmpdir(), 'bulk-backup-'));
  try {
    const path = join(dir, 'backup.zip');
    writeFileSync(path, bytes);
    assert.match(execFileSync('unzip', ['-t', path], { encoding: 'utf8' }), /No errors detected/);
    assert.deepEqual(execFileSync('unzip', ['-Z1', path], { encoding: 'utf8' }).trim().split('\n'), ['meta.json', 'data.json']);
    // The way out when nothing else works: unpack it and choose data.json.
    const data = execFileSync('unzip', ['-p', path, 'data.json']);
    assert.equal(parseImport(new Uint8Array(data)).data.sessionLogs.length, 20);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('without CompressionStream the file is bigger and just as complete', async () => {
  const taken = await snapshot(await someLog());
  const small = await buildBackup(taken, { now: evening() });
  const big = await buildBackup(taken, { now: evening(), CompressionStream: null });
  assert.ok(big.bytes.length > small.bytes.length * 2);
  assert.deepEqual(parseImport(big.bytes), parseImport(small.bytes));
});

test('the name carries the day and the time on the phone', () => {
  // The day in London is the wrong day for a workout that ends after midnight
  // further east, and two files with one name make Chrome stop and ask. The one
  // after a workout and the one saved by hand right after it had one name.
  assert.equal(backupName(evening(), 'zip'), 'bulk-backup-2027-05-16-200500.zip');
  assert.equal(backupName(new Date(2027, 0, 2, 0, 5, 7), 'txt'), 'bulk-backup-2027-01-02-000507.txt');
});

test('a backup passes the check "does this backup match" the moment it is made', async () => {
  // Every export once failed it, because its own date was written afterwards.
  const db = await someLog();
  const { bytes, stamp } = await buildBackup(await snapshot(db), { now: evening() });
  assert.deepEqual(stamp, { lastBackupAtISO: evening().toISOString(), lastBackupISO: '2027-05-16' });
  assert.equal((await getAll(db, 'settings')).some((row) => row.key === 'lastBackupAtISO'), false, 'making it stores nothing');

  for (const [key, value] of Object.entries(stamp)) await writeSetting(db, key, value);
  const check = verifyAgainst(parseImport(bytes), await snapshot(db));
  assert.equal(check.ok, true, check.problems.join('; '));
});

test('the stamp replaces the old one instead of standing beside it', async () => {
  const taken = await snapshot(await someLog());
  const once = withStamp(taken, backupStamp(evening(15)));
  const twice = withStamp(once, backupStamp(evening(16)));
  const dates = twice.data.settings.filter((row) => row.key === 'lastBackupISO');
  assert.deepEqual(dates, [{ key: 'lastBackupISO', value: '2027-05-16' }]);
  assert.equal(taken.data.settings.some((row) => row.key === 'lastBackupISO'), false, 'and the snapshot itself is not changed');
});

test('part of a log never counts as a backup', async () => {
  // An export of one week, or one without the sets, set "last backup" to today.
  const taken = await snapshot(await someLog());
  const meta = (options) => buildExport(taken, null, options).meta;
  assert.equal(isFullBackup(meta()), true);
  assert.equal(isFullBackup(meta({ include: { plan: false } })), true, 'the plan comes with the app');
  assert.equal(isFullBackup(meta({ from: '2027-01-01', to: '2027-12-31' })), true, 'a range that left nothing out');
  assert.equal(isFullBackup(meta({ from: '2027-05-12' })), false);
  for (const category of ['sets', 'daily', 'measurements', 'niggles', 'media', 'maxes']) {
    assert.equal(isFullBackup(meta({ include: { [category]: false } })), false, category);
  }
  assert.equal(isFullBackup(undefined), false);

  const { sets, ...rest } = taken.data;
  assert.ok(sets.length);
  await assert.rejects(buildBackup({ ...taken, data: rest }, { now: evening() }), /could not be read/);
  assert.throws(() => buildSendCopy({ ...taken, data: rest }, { now: evening() }), /could not be read/);
});

test('one set without its workout does not make a backup useless', async () => {
  // The import refuses a log with such a set, all of it. Every file made since
  // would have looked fine in Downloads and been refused on the new phone.
  const taken = await snapshot(await someLog());
  taken.data.sets.push({ id: 900, sessionLogId: 99, exerciseId: 'benchComp', slotIndex: 0, setIndex: 0, load: 80, reps: 5, logicalKey: '99:0:0', operationId: 'alone' });
  assert.equal(validateImport({ format: 4, data: taken.data }).ok, false, 'the refusal this is about');

  const file = await buildBackup(taken, { now: evening() });
  const copy = buildSendCopy(taken, { now: evening() });
  for (const [parsed, meta] of [[parseImport(file.bytes), file.meta], [parseImport(bytesOf(copy.text)), copy.meta]]) {
    assert.equal(meta.setsLeftOut, 1, 'and it says so');
    assert.equal(meta.counts.sets, 30);
    assert.equal((await snapshot(await putBack(parsed))).data.sets.length, 30);
  }
});

test('whatever the app lets him type, its own backup can be restored', async () => {
  // 7.5 hours of sleep typed as 75 was stored without a question, and from then
  // on the import refused every file made, whole: "daily[0] has impossible sleep
  // hours". The app went on saying that he had a backup.
  const taken = await snapshot(await someLog());
  Object.assign(taken.data.daily[0], { sleepHours: 75, bodyweight: 925 });
  Object.assign(taken.data.sets[0], { load: -20 });
  Object.assign(taken.data.sets[1], { reps: 250 });
  assert.equal(validateImport({ format: 4, data: taken.data }).ok, false, 'the refusal this is about');

  const file = await buildBackup(taken, { now: evening() });
  const copy = buildSendCopy(taken, { now: evening() });
  for (const [parsed, { restorable }] of [[parseImport(file.bytes), file], [parseImport(bytesOf(copy.text)), copy]]) {
    assert.equal(restorable, true);
    const report = validateImport(parsed, { oddNumbers: 'say' });
    assert.deepEqual([report.ok, report.problems], [true, []]);
    assert.deepEqual(report.warnings, ['4 numbers in it look like typing mistakes. They stay as they are. You can correct them in the Log.']);
    const db = await freshDb();
    await applyImport(db, parsed, { withTransaction, request });
    const { data } = await snapshot(db);
    assert.deepEqual([data.daily[0].sleepHours, data.sets[0].load, data.sets[1].reps], [75, -20, 250]);
  }
});

test('a file that the app itself would refuse is not taken for a backup', async () => {
  // It is found out when the file is made, and not on the day it is needed.
  const taken = await snapshot(await someLog());
  taken.data.sets[3].load = 'eighty';
  assert.equal((await buildBackup(taken, { now: evening() })).restorable, false);
  assert.equal(buildSendCopy(taken, { now: evening() }).restorable, false);
});

/* ── photos ──────────────────────────────────────────────────────────── */

const picture = (seed) => ({
  imageBytes: new Uint8Array(5000).fill(seed), thumbBytes: new Uint8Array(500).fill(seed), imageType: 'image/jpeg',
  bytes: 5000, originalBytes: 100000 + seed, originalName: `IMG_${seed}.jpg`, width: 960, height: 1280,
});

test('restoring a backup without pictures does not take the pictures off the phone', async () => {
  // "Replace everything" empties the photos first. The automatic backup knows
  // about every photo and holds none of them.
  const db = await someLog();
  await put(db, 'media', { dateISO: '2027-05-10', kind: 'physique', note: 'before', ...picture(1) });
  await put(db, 'media', { dateISO: '2027-05-11', kind: 'physique', ...picture(2) });
  const { bytes, meta } = await buildBackup(await snapshot(db), { now: evening() });
  assert.equal(meta.photosLeftOut, 2);
  const parsed = parseImport(bytes);
  assert.equal(validateImport(parsed).photosLeftOut, 2, 'the import sheet can say so before anything is written');

  // The note was changed since. It is still the same photo.
  const [first] = await getAll(db, 'media');
  await put(db, 'media', { ...first, note: 'after' });
  await putBack(parsed, db);
  const photos = await getAll(db, 'media');
  assert.deepEqual(photos.map((row) => [row.note ?? null, row.imageBytes?.[0], row.thumbBytes?.[0], row.photoLeftOut]), [
    ['before', 1, 1, undefined],
    [null, 2, 2, undefined],
  ]);

  // On a new phone the pictures are not there, and the row says why.
  const [there] = await getAll(await putBack(parseImport(bytes)), 'media');
  assert.equal(there.photoLeftOut, true);
  assert.equal(there.imageBytes, undefined);
});

test('a picture is never given to a different photo with the same number', async () => {
  // Numbers start at 1 again after a wipe.
  const db = await someLog();
  await put(db, 'media', { dateISO: '2027-05-10', kind: 'physique', ...picture(1) });
  const { bytes } = await buildBackup(await snapshot(db), { now: evening() });

  const other = await freshDb();
  await put(other, 'media', { dateISO: '2027-05-10', kind: 'physique', ...picture(9) });
  await putBack(parseImport(bytes), other);
  const [row] = await getAll(other, 'media');
  assert.equal(row.originalName, 'IMG_1.jpg');
  assert.equal(row.imageBytes, undefined);
});

test('photos that once came out of a zip do not make the next backup unreadable', async () => {
  // Such a photo still carries the name of its file in that zip, and a backup
  // that names a file it does not hold is refused.
  const db = await someLog();
  await put(db, 'media', { dateISO: '2027-05-10', kind: 'physique', ...picture(1) });
  const { zip } = buildExport(await snapshot(db), null);
  const second = await putBack(parseImport(zip));
  assert.ok((await getAll(second, 'media'))[0].photoFile, 'it does carry it');

  const { bytes } = await buildBackup(await snapshot(second), { now: evening() });
  assert.equal(parseImport(bytes).data.media.length, 1);
});

test('the check does not call a backup wrong for the pictures it left out', async () => {
  const db = await someLog();
  await put(db, 'media', { dateISO: '2027-05-10', kind: 'physique', note: 'front', ...picture(1) });
  const { bytes, stamp } = await buildBackup(await snapshot(db), { now: evening() });
  for (const [key, value] of Object.entries(stamp)) await writeSetting(db, key, value);

  const check = verifyAgainst(parseImport(bytes), await snapshot(db));
  assert.equal(check.ok, true, check.problems.join('; '));

  // It still notices what is in the file and different here.
  const [row] = await getAll(db, 'media');
  await put(db, 'media', { ...row, note: 'side' });
  assert.equal(verifyAgainst(parseImport(bytes), await snapshot(db)).ok, false);
});

/* ── the copy that leaves the phone ──────────────────────────────────── */

test('the .txt he sends to himself can be imported', async () => {
  // Chrome on Android refuses to share a .zip or a .json. A copy that leaves
  // the phone and cannot come back is worth nothing.
  const db = await someLog();
  const copy = buildSendCopy(await snapshot(db), { now: evening() });
  assert.equal(copy.name, 'bulk-backup-2027-05-16-200500.txt');
  assert.equal(copy.type, 'text/plain');
  assert.deepEqual(copy.stamp, { lastSentAtISO: evening().toISOString() });
  assert.equal(JSON.parse(copy.text).data.sessionLogs.length, 5, 'it is the plain JSON and nothing around it');

  // As it is, and as an editor on a computer may hand it back.
  for (const text of [copy.text, `\ufeff${copy.text}`, `\n  ${copy.text}\r\n`]) {
    const parsed = parseImport(bytesOf(text));
    assert.equal(importPolicy(parsed).complete, true);
    const after = (await snapshot(await putBack(parsed))).data;
    assert.deepEqual(after.sets, (await snapshot(db)).data.sets);
    assert.equal(after.sessionLogs[0].note, 'naïve, "très dur" 💪');
  }
});

test('a file that is not a backup is refused in plain words', () => {
  const said = (bytes) => {
    try {
      parseImport(bytes);
    } catch (error) {
      return error.message;
    }
    return assert.fail('it was accepted');
  };
  const whole = bytesOf(JSON.stringify({ format: 4, data: { sessionLogs: [{ id: 1, dateISO: '2027-05-10' }] } }));
  assert.match(said(whole.subarray(0, whole.length - 9)), /damaged, or it was not downloaded completely/);
  for (const other of [bytesOf('Shopping: eggs, rice'), new Uint8Array(0), new Uint8Array([0xff, 0xd8, 0xff, 0xe0])]) {
    assert.match(said(other), /not a Bulk backup/);
  }
  assert.match(said(bytesOf('{"name":"some other app"}')), /not exported by Bulk/);
});

/* ── reading compressed zips ─────────────────────────────────────────── */

/** Bytes with long repeats, short repeats and stretches that do not repeat. */
function mixed(length) {
  const out = new Uint8Array(length);
  let seed = 7;
  for (let i = 0; i < length; i++) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    out[i] = i % 5000 < 1500 ? seed >> 16 : i % 5000 < 3000 ? 65 : bytesOf('sessionLogId')[i % 12];
  }
  return out;
}

test('what any compressor writes comes back byte for byte', () => {
  // The reader is written by hand, so it is held against zlib in every way zlib
  // can write: nothing compressed, fixed codes, its own codes, many blocks.
  const inputs = [new Uint8Array(0), bytesOf('a'), bytesOf('Bulk '.repeat(9)), mixed(200000), new Uint8Array(70000), new Uint8Array(66000).map((_, i) => (i * 7919) >> 3)];
  const ways = [
    { level: 0 }, { level: 1 }, { level: 6 }, { level: 9 }, { level: 9, memLevel: 1 },
    { strategy: constants.Z_FIXED }, { strategy: constants.Z_HUFFMAN_ONLY }, { strategy: constants.Z_RLE }, { windowBits: 9 },
  ];
  for (const input of inputs) {
    for (const way of ways) {
      const out = inflateRaw(new Uint8Array(deflateRawSync(input, way)), input.length);
      assert.ok(Buffer.from(out).equals(Buffer.from(input)), `${input.length} bytes, ${JSON.stringify(way)}`);
    }
  }
});

test('damaged compressed data is refused, never returned and never endless', () => {
  const input = mixed(20000);
  const packed = new Uint8Array(deflateRawSync(input));
  for (const size of [0, 19999, 20001, 4e9, -1, NaN]) assert.throws(() => inflateRaw(packed, size), /damaged/, `${size}`);
  for (const length of [0, 1, 10, packed.length >> 1, packed.length - 1]) {
    assert.throws(() => inflateRaw(packed.subarray(0, length), input.length), /damaged/, `cut to ${length}`);
  }

  // One wrong bit anywhere either breaks the unpacking or the checksum.
  const zip = makeZip([{ name: 'data.json', data: input, packed }]);
  const start = 30 + 'data.json'.length;
  for (let i = 0; i < packed.length; i += 97) {
    const broken = zip.slice();
    broken[start + i] ^= 1 << i % 8;
    assert.throws(() => readZip(broken), /data\.json is corrupted/, `byte ${i}`);
  }
});

test('a zip that is cut off is refused wherever it is cut', async () => {
  const { bytes } = await buildBackup(await snapshot(await someLog()), { now: evening() });
  const view = new DataView(bytes.buffer);
  const endOfData = view.getUint32(bytes.length - 6, true);
  for (let length = 0; length < endOfData; length += 41) {
    assert.throws(() => parseImport(bytes.subarray(0, length)), (error) => {
      assert.doesNotMatch(error.message, /DataView|bounds|undefined|JSON input/, `cut to ${length}: ${error.message}`);
      return true;
    });
  }

  // Cut where data.json begins, what is left is a zip with only meta.json in
  // it. "Not exported by Bulk" would send him looking for another file.
  const second = 30 + 'meta.json'.length + view.getUint32(18, true);
  assert.throws(() => parseImport(bytes.subarray(0, second + 12)), /cut off/);
});

test('a zip packed again in a way the app cannot read says what to do instead', () => {
  // Some programs write the sizes after the data. The header then says zero,
  // and reading on found an empty file and called it intact.
  const zip = makeZip([{ name: 'data.json', data: bytesOf('{"format":4,"data":{}}') }]);
  const later = zip.slice();
  later[6] |= 8;
  assert.throws(() => readZip(later), /Unpack it and choose the file data\.json/);
  const other = zip.slice();
  other[8] = 12;
  assert.throws(() => readZip(other), /Unpack it and choose the file data\.json/);
});

/* ── when a file or a copy is due ────────────────────────────────────── */

test('a weigh-in makes a file only when the last complete one is two days old', () => {
  const now = evening();
  const ago = (hours) => new Date(now.getTime() - hours * 3600000).toISOString();
  assert.equal(fileDueAfterWeighIn({ now, lastBackupAtISO: null }), true);
  assert.equal(fileDueAfterWeighIn({ now, lastBackupAtISO: ago(47) }), false);
  assert.equal(fileDueAfterWeighIn({ now, lastBackupAtISO: ago(49) }), true);
  assert.equal(fileDueAfterWeighIn({ now, lastBackupAtISO: 'not a date' }), true);
  // Written while the clock was a month ahead. Believed, it would stop the
  // files after a weigh-in for a month.
  assert.equal(fileDueAfterWeighIn({ now, lastBackupAtISO: ago(-24 * 30) }), true);
});

const workout = (finished, more = {}) => ({ id: finished.getTime(), endedAt: finished.toISOString(), deletedAtISO: null, ...more });

test('a copy to send is due after a week with workouts, and not before', () => {
  const now = evening(16);
  const logs = [workout(evening(3)), workout(evening(8)), workout(evening(15))];
  const due = (more) => sendDue({ now, logs, ...more });

  assert.deepEqual(due({ lastSentAtISO: evening(9).toISOString() }), {
    due: true, days: 7, workouts: 1, sentAtISO: evening(9).toISOString(),
  });
  assert.equal(due({ lastSentAtISO: evening(10).toISOString() }).due, false, 'six days');
  assert.equal(due({ lastSentAtISO: evening(15, 21).toISOString() }).due, false, 'nothing new since');
  assert.equal(due({ lastSentAtISO: evening(-6).toISOString(), logs: [] }).due, false, 'a month without training');

  // Never sent: a week from the first workout, not from the first start.
  assert.equal(due({}).due, true);
  assert.equal(due({ logs: [workout(evening(10))] }).due, false);
  assert.equal(due({ logs: [workout(evening(9))] }).due, true);
});

/* ── the one line on Train ───────────────────────────────────────────── */

const well = () => ({
  now: evening(16),
  logs: [workout(evening(13)), workout(evening(15))],
  kept: { ok: false, reason: 'none' },
  storage: { supported: true, persisted: true },
  lastBackupAtISO: evening(15, 20, 20).toISOString(),
  lastSentAtISO: evening(14).toISOString(),
});
const older = { ok: true, workouts: 58, weighIns: 31, atISO: evening(16, 19).toISOString() };

test('nothing is said when all is well', () => {
  assert.equal(backupStatus(well()), null);
  assert.equal(backupStatus({ now: evening(), storage: { supported: true, persisted: true } }), null, 'nor on a new phone');
});

test('of several problems only the most serious is said', () => {
  // Four warnings at once are read as none.
  const all = { ...well(), kept: older, storage: { supported: true, persisted: false }, lastBackupAtISO: null, lastSentAtISO: null, logs: [workout(evening(-6))] };
  const said = [];
  for (const solved of [{}, { kept: null }, { storage: { supported: true, persisted: true } }, { lastBackupAtISO: evening(15).toISOString() }, { lastSentAtISO: evening(15).toISOString() }]) {
    Object.assign(all, solved);
    said.push(backupStatus(all)?.kind ?? null);
  }
  assert.deepEqual(said, ['older-copy', 'not-protected', 'not-in-a-file', 'not-sent', null]);
});

test('every line has a sentence, one button and plain values', () => {
  const lines = [
    backupStatus({ ...well(), kept: older }),
    backupStatus({ ...well(), kept: { ...older, workouts: 0, weighIns: 1 } }),
    backupStatus({ ...well(), storage: { supported: true, persisted: false } }),
    backupStatus({ ...well(), lastBackupAtISO: evening(14).toISOString() }),
    backupStatus({ ...well(), lastBackupAtISO: evening(12).toISOString() }),
    backupStatus({ ...well(), lastBackupAtISO: null }),
    backupStatus({ ...well(), lastSentAtISO: evening(5).toISOString() }),
    backupStatus({ ...well(), lastSentAtISO: null, logs: [workout(evening(5))] }),
  ];
  assert.deepEqual(lines.map((line) => line.text), [
    'An older copy with 58 workouts is still here.',
    'An older copy with 1 weigh-in is still here.',
    'Chrome may delete your log when your phone is low on space.',
    'Your last workout is in no backup file.',
    'Your last 2 workouts are in no backup file.',
    'Save one backup file now. After that, Bulk makes one after every workout.',
    'No copy was sent from this phone for 11 days.',
    'Send a copy of your log to yourself, by email for example.',
  ]);
  assert.deepEqual(lines.map((line) => line.button), [
    'Add it to my log', 'Add it to my log', 'Protect it', 'Save a file', 'Save a file', 'Save a file', 'Send a copy', 'Send a copy',
  ]);
  for (const line of lines) {
    assert.ok(Object.values(line).every((value) => value === null || typeof value !== 'object'), 'no view has to work anything out');
  }
  assert.equal(lines[0].detail, 'Last saved 16 May, 19:05.');
  assert.deepEqual(lines.map((line) => line.canPutAway), [false, false, true, false, false, false, false, false]);
});

test('a second copy that cannot be made is said on Train, until a copy is sent', () => {
  // It is what brings a deleted log back by itself. When there was no room for
  // it, Train said nothing and Settings said "Healthy".
  const full = { ok: false, reason: 'full', message: 'There is no room for the second copy. Your log is fine.' };
  const state = { ...well(), copyProblem: full, lastSentAtISO: null };
  const line = backupStatus(state);
  assert.deepEqual([line.kind, line.text, line.button], ['no-second-copy', full.message, 'Send a copy']);
  assert.equal(line.detail, 'Send a copy to yourself, to be safe.');
  // What he can do has been done, for a week. Every day would soon be never.
  assert.equal(backupStatus({ ...state, lastSentAtISO: evening(10).toISOString() }), null);
  assert.equal(backupStatus({ ...state, lastSentAtISO: evening(9).toISOString() }).kind, 'no-second-copy');
  // What comes first in the list still comes first.
  assert.equal(backupStatus({ ...state, storage: { supported: true, persisted: false } }).kind, 'not-protected');
  assert.equal(backupStatus({ ...state, lastBackupAtISO: null }).kind, 'not-in-a-file');
  // Nothing to copy yet, and a copy that waits for his answer, are no problem.
  assert.equal(backupStatus({ ...state, logs: [] }), null);
  assert.equal(backupStatus({ ...state, logs: [workout(evening(13))], copyProblem: { ...full, reason: 'waiting' } }), null);
});

test('after an update the export he made before is not called "none"', () => {
  // The first new sentence he read was that no backup file had been made yet,
  // the day after he had made one. Its day is all that the old version stored.
  const state = { ...well(), lastBackupAtISO: null, lastBackupISO: '2027-05-14' };
  const said = 'Your last export was on 14 May. Bulk cannot tell if everything was in it.';
  assert.equal(backupFacts(state).find((fact) => fact.kind === 'file').text, said);
  const off = { ...state, filesOff: true };
  assert.deepEqual([backupStatus(off).text, backupStatus(off).button], [said, 'Save a file']);
  assert.equal(backupStatus({ ...off, lastBackupISO: 'some day' }).text, 'No complete backup file has been made yet.');
});

test('on the first day the line about a file says what to do, and not that something may be wrong', () => {
  // "Bulk cannot tell if everything was in it" was the second yellow line of the
  // day. Nothing was wrong: the next workout makes a file.
  for (const lastBackupISO of [null, '2027-05-14']) {
    const line = backupStatus({ ...well(), lastBackupAtISO: null, lastBackupISO });
    assert.deepEqual([line.text, line.button], ['Save one backup file now. After that, Bulk makes one after every workout.', 'Save a file']);
  }
});

test('the app does not say that nothing was ever sent, because it cannot know', () => {
  // "Start empty" and adding the older copy leave out when a copy was last sent.
  // He had sent one two weeks before and read that there was none.
  const state = { ...well(), lastSentAtISO: null, logs: [workout(evening(5))] };
  const line = backupStatus(state);
  assert.equal(`${line.text} ${line.detail}`, 'Send a copy of your log to yourself, by email for example. Then it is not only on this phone.');
  for (const text of [line.text, line.detail, backupFacts(state).at(-1).text]) assert.doesNotMatch(text, /No copy was sent|yet/);
});

test('an older copy that cannot be read does not hide that the second copy is behind', () => {
  // It is in the way of the second copy, and only one that can be read has its
  // own line. So Train said nothing at all.
  const behind = { ok: false, reason: 'waiting', message: 'The newest workouts are not in the second copy.' };
  for (const reason of ['damaged', 'newer']) {
    const line = backupStatus({ ...well(), lastSentAtISO: null, kept: { ok: false, reason, message: 'It cannot be read.' }, copyProblem: behind });
    assert.deepEqual([line?.kind, line?.text], ['no-second-copy', behind.message], reason);
  }
  assert.equal(backupStatus({ ...well(), kept: older, copyProblem: behind }).kind, 'older-copy');
});

test('a copy that is newer than the log is not called older', () => {
  // After "Replace everything" with an old file, what waits is what he replaced.
  // Called "an older copy", it asks to be deleted.
  const logs = [workout(evening(13), { localDate: '2027-05-13' })];
  const text = (newestWorkout) => backupStatus({ ...well(), logs, kept: { ...older, newestWorkout } }).text;
  assert.equal(text('2027-05-15'), 'A newer copy with 58 workouts is still here.');
  assert.equal(text('2027-05-13'), 'An older copy with 58 workouts is still here.');
  assert.equal(text(null), 'An older copy with 58 workouts is still here.');
});

test('where the browser keeps no second copy, there is no older one either', () => {
  // Blocked storage was taken for a copy that cannot be read, with a button to
  // add it and one to delete it.
  const blocked = { ok: false, reason: 'unavailable', message: 'This browser does not let Bulk keep a second copy.' };
  const kinds = (kept) => backupFacts({ ...well(), kept }).map((fact) => fact.kind);
  assert.ok(!kinds(blocked).includes('older-copy'));
  assert.ok(!kinds({ ok: false, reason: 'none' }).includes('older-copy'));
  const damaged = backupFacts({ ...well(), kept: { ok: false, reason: 'damaged', message: 'It is damaged.' } })[0];
  assert.deepEqual([damaged.kind, damaged.canBeAdded], ['older-copy', false], 'a button that can only fail');
});

test('"not protected" can be put away for a week, and hides nothing else', () => {
  const state = { ...well(), storage: { supported: true, persisted: false } };
  assert.equal(backupStatus({ ...state, putAwayAtISO: evening(10).toISOString() }), null);
  assert.equal(backupStatus({ ...state, putAwayAtISO: evening(9).toISOString() }).kind, 'not-protected');
  assert.equal(backupStatus({ ...state, putAwayAtISO: evening(15).toISOString(), lastBackupAtISO: null }).kind, 'not-in-a-file');
  // Put away while the clock was a year ahead, it would never have come back.
  assert.equal(backupStatus({ ...state, putAwayAtISO: '2028-05-16T10:00:00.000Z' }).kind, 'not-protected');
  // A button that cannot help is not offered.
  assert.equal(backupStatus({ ...state, storage: { supported: false, persisted: false } }), null);
});

test('a workout finished long after its last set is not taken for backed up', () => {
  // Its end is set back to the last set. A file made between that set and the
  // tap on Finish has the workout half done.
  const late = workout(evening(15, 18), { finishPressedAt: evening(15, 22).toISOString() });
  const state = { ...well(), logs: [late], lastBackupAtISO: evening(15, 20).toISOString() };
  assert.equal(backupStatus(state).kind, 'not-in-a-file');
  assert.equal(backupStatus({ ...state, lastBackupAtISO: evening(15, 22, 20).toISOString() }), null);
});

test('open workouts and the ones in the bin are not missing from a file', () => {
  const logs = [workout(evening(16, 18), { endedAt: null }), workout(evening(16, 18), { deletedAtISO: evening(16, 19).toISOString() })];
  assert.equal(backupStatus({ ...well(), logs }), null);
});

test('while the file after a workout is being made nothing is wrong yet', () => {
  const state = { ...well(), logs: [workout(evening(16, 20))] };
  assert.equal(backupStatus({ ...state, saving: true }), null);
  assert.equal(backupStatus(state).workouts, 1, 'and when that failed, it is said');
});

test('with the files switched off, a missing file is said once a week and not after every workout', () => {
  // The switch was his answer. Warned after the next workout and the one after
  // it, with no way to put it away, he would have stopped reading the line.
  const state = { ...well(), filesOff: true };
  assert.equal(backupStatus({ ...state, lastBackupAtISO: evening(10).toISOString() }), null, 'six days');
  const line = backupStatus({ ...state, lastBackupAtISO: evening(9).toISOString() });
  assert.deepEqual([line.kind, line.text], ['not-in-a-file', 'Your last 2 workouts are in no backup file.'], 'a week');
  // Never a file at all is not a file from this week.
  assert.equal(backupStatus({ ...state, lastBackupAtISO: null }).kind, 'not-in-a-file');
  // What comes after it in the list is not hidden by it.
  assert.equal(backupStatus({ ...state, lastBackupAtISO: evening(12).toISOString(), lastSentAtISO: evening(5).toISOString() }).kind, 'not-sent');
  // And with the files on, one missing file is said at once.
  assert.equal(backupStatus({ ...state, filesOff: false, lastBackupAtISO: evening(14).toISOString() }).kind, 'not-in-a-file');
});

test('a backup dated in the future does not call new workouts safe', () => {
  // The clock was wrong once. Taken at its word, the app would have said
  // nothing until the clock got there.
  assert.equal(backupStatus({ ...well(), lastBackupAtISO: '2028-06-01T10:00:00.000Z' }).kind, 'not-in-a-file');
});

/* ── Settings ────────────────────────────────────────────────────────── */

const copyNow = { ok: true, workouts: 2, weighIns: 3, atISO: evening(15, 20, 21).toISOString(), photosLeftOut: 0 };

test('Settings says all of it, also when it is fine', () => {
  const facts = backupFacts({ ...well(), copy: copyNow });
  assert.deepEqual(facts.map((fact) => [fact.kind, fact.ok]), [['protected', true], ['second-copy', true], ['file', true], ['sent', true]]);
  assert.deepEqual(facts.map((fact) => fact.text), [
    'Chrome does not delete your log when your phone is low on space. A lost phone or deleted browsing data can still take it.',
    'The second copy in Chrome has 2 workouts, last saved 15 May, 20:21.',
    'Last backup file made: 15 May, 20:20. Look for it in your downloads.',
    'Last copy sent from this phone: 14 May, 20:05.',
  ]);
});

test('Settings does not hide a copy that fell behind, or one that waits', () => {
  // A second copy that could not be written is still there, and older than the
  // log. Shown with a tick, it is the promise that failed him.
  const facts = backupFacts({
    ...well(),
    kept: older,
    storage: { supported: true, persisted: false },
    copy: { ...copyNow, photosLeftOut: 1 },
    copyProblem: { ok: false, reason: 'full', message: 'There is no room for the second copy.' },
    lastBackupAtISO: evening(13, 12).toISOString(),
    lastSentAtISO: null,
  });
  assert.ok(facts.every((fact) => !fact.ok));
  assert.deepEqual(facts.map((fact) => fact.text), [
    'An older copy with 58 workouts is still here, last saved 16 May, 19:05.',
    'Chrome may delete your log when your phone is low on space.',
    'There is no room for the second copy. The second copy in Chrome has 2 workouts, last saved 15 May, 20:21. 1 photo is not in it.',
    'Last backup file made: 13 May, 12:05. Look for it in your downloads. 2 workouts since then are in no file.',
    'Bulk does not know of a copy that you sent to yourself.',
  ]);

  const none = backupFacts({ now: evening(), kept: { ok: false, reason: 'damaged', message: 'It cannot be read.' } });
  assert.deepEqual(none.map((fact) => fact.text), [
    'An older copy is still here, but it is damaged. Bulk cannot read it.',
    'This browser cannot promise to keep your log.',
    'There is no second copy.',
    'No complete backup file has been made yet.',
    'Bulk does not know of a copy that you sent to yourself.',
  ]);
});

test('a copy that does not say when it was made leaves no half sentence', () => {
  const undated = { ...older, atISO: null };
  assert.equal(backupStatus({ ...well(), kept: undated }).detail, '');
  assert.deepEqual(backupFacts({ ...well(), kept: undated, copy: { ...copyNow, atISO: null } }).map((fact) => fact.text).slice(0, 3), [
    'An older copy with 58 workouts is still here.',
    'Chrome does not delete your log when your phone is low on space. A lost phone or deleted browsing data can still take it.',
    'The second copy in Chrome has 2 workouts.',
  ]);
});

test('times are said in the phone\'s own time, with the year when it is another', () => {
  assert.equal(spokenTime(evening(16, 19).toISOString(), evening()), '16 May, 19:05');
  assert.equal(spokenTime(new Date(2027, 5, 1, 7, 5).toISOString(), new Date(2028, 0, 3)), '1 June 2027, 07:05');
  assert.equal(spokenTime(null, evening()), '');
  assert.equal(spokenTime('nonsense', evening()), '');
});

test('workouts from another year are not said to be from this one', () => {
  // "3 workouts from December will be added" is what he decides on.
  const on = (from, to = from) => spokenMonths({ from, to }, '2031-01-05');
  assert.equal(on('2031-01-02', '2031-01-04'), 'from January');
  assert.equal(on('2030-12-01', '2030-12-19'), 'from December 2030');
  assert.equal(on('2030-08-10', '2030-11-08'), 'from August to November 2030');
  assert.equal(on('2030-12-28', '2031-01-03'), 'from December 2030 to January 2031');
  assert.equal(spokenMonths({ from: '2030-03-01', to: '2030-05-31' }, '2030-06-01'), 'from March to May');
  assert.equal(spokenMonths(null, '2031-01-05'), '', 'half a sentence about nothing');
});

test('nothing here talks to him about how it works', () => {
  // He reads English as a second language, and it is his phone, not his code.
  const said = [
    ...[older, null].flatMap((kept) =>
      [true, false].flatMap((persisted) =>
        [null, evening(13).toISOString()].flatMap((at) =>
          [backupStatus({ ...well(), kept, storage: { supported: true, persisted }, lastBackupAtISO: at, lastSentAtISO: at }),
            backupStatus({ ...well(), copyProblem: { reason: 'full', message: 'There is no room.' }, lastSentAtISO: at, lastBackupISO: '2027-05-01', lastBackupAtISO: at }),
            ...backupFacts({ ...well(), kept, storage: { supported: persisted, persisted }, copy: copyNow, lastBackupAtISO: at, lastSentAtISO: at })]
        )
      )
    ),
  ].filter(Boolean);
  assert.ok(said.length > 30);
  for (const { text, detail = '', button = '' } of said) {
    for (const words of [text, detail, button]) {
      assert.doesNotMatch(words, /!|localStorage|IndexedDB|quota|origin|atomic|persistent|JSON|safe in|undefined|NaN|null/i, words);
    }
  }
});
