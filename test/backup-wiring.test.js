/**
 * The log has to survive a wipe: the files, bringing one in, and what Train
 * says about it. `lost-log.test.js` is the other half.
 *
 * Making a backup was something he had to remember, and the import could only
 * choose between the backup and what he had logged since. These go through the
 * whole app, from the tap to the file and to what is stored.
 *
 * Everything here is invented.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { createPhone, openApp, rowsOf, settingOf } from './helpers/app.js';
import { bytesOf, choose, copyOn, everything, finish, loadsOf, logSet, newPhone, putAway, train, weighIn } from './helpers/training.js';
import { backupFacts, backupStatus } from '../js/backup.js';
import { openDatabase, put, softDeleteSession, writesAreBlocked } from '../js/db.js';
import { parseImport, validateImport, verifyAgainst } from '../js/export.js';
import { COPY_KEYS, readCopy } from '../js/safety-copy.js';
import { actions, factLines, statusLine } from '../js/ui/backups.js';

/* ═══════════════════════════════════════════════════════════════════════
   The file after a workout
   ═══════════════════════════════════════════════════════════════════════ */

test('a finished workout is in a complete file, and only then is it called backed up', async () => {
  const { phone, app } = await newPhone();
  await train(app, 62.5);

  const [file] = phone.downloads;
  assert.match(file.name, /^bulk-backup-\d{4}-\d\d-\d\d-\d{6}\.zip$/);
  const parsed = parseImport(await bytesOf(file));
  assert.equal(validateImport(parsed).complete, true);
  assert.ok(parsed.data.sessionLogs[0].endedAt, 'the file was made before the workout was finished');
  assert.deepEqual(loadsOf(parsed.data.sets), [62.5]);
  assert.equal(parsed.data.settings.find((row) => row.key === 'activeSessionLogId')?.value ?? null, null);

  const stamp = parsed.data.settings.find((row) => row.key === 'lastBackupAtISO').value;
  assert.equal(await settingOf(phone, 'lastBackupAtISO'), stamp);
  // The app's own check of a file, straight after: it used to fail every one.
  assert.deepEqual(verifyAgainst(parsed, { data: await everything(phone) }), { ok: true, problems: [] });
  await app.close();
});

test('finishing a workout still works when everything about the backup fails', async () => {
  // A backup is there to protect the workout. It must never be what damages,
  // delays or undoes one.
  const { phone, app } = await newPhone();
  await logSet(app, 40);
  phone.downloadsWork = false;
  phone.localStorage.room = 0;
  await finish(app);
  await app.until(() => /Only the backup file could not be made\. What you logged is saved\./.test(app.sheet()), 'he is told');
  assert.match(app.sheet(), /^Session saved/, 'the message about the file took the place of the workout');

  const [log] = await rowsOf(phone, 'sessionLogs');
  assert.ok(log.endedAt);
  assert.equal(await settingOf(phone, 'activeSessionLogId'), null);
  assert.equal(await settingOf(phone, 'lastBackupAtISO'), undefined, 'a file that was not saved counts as a backup');

  app.tap('sheet-close');
  app.goTo('train');
  assert.match(app.screen(), /^! Save one backup file now\. After that, Bulk makes one after every workout\. Save a file/);
  // A file he asks for himself is a tap like any other, so it says that it
  // failed. It used to send him to the export, which fails for the same reason.
  app.tap('save-file');
  await app.until(() => /^That did not work/.test(app.sheet()), 'the central handler reports it');
  assert.equal(app.sheet(), 'That did not work The file could not be made. Your log is fine. Try "Send a copy" instead. Close');
  app.tap('sheet-close');

  phone.downloadsWork = true;
  app.tap('save-file');
  await app.until(() => /Backup file made It should be in your downloads\./.test(app.sheet()), 'the next one works');
  app.tap('sheet-close');
  assert.doesNotMatch(app.screen(), /backup file/);
  await app.close();
});

test('a browser that never answers holds up neither the next workout nor the next backup', async () => {
  const real = globalThis.CompressionStream;
  const { phone, app } = await newPhone();
  try {
    globalThis.CompressionStream = class {
      constructor() {
        this.readable = new ReadableStream({});
        this.writable = new WritableStream({ write: () => new Promise(() => {}) });
      }
    };
    await logSet(app, 40);
    await finish(app);
    assert.match(app.sheet(), /Making a backup file…/);
    app.tap('sheet-close');
    await logSet(app, 45);
    await finish(app);
    assert.equal((await rowsOf(phone, 'sessionLogs')).filter((log) => log.endedAt).length, 2);
    // Backups wait for each other. After a while they are made without it.
    await app.until(() => phone.downloads.length === 2, 'both files');
    assert.deepEqual(loadsOf(parseImport(await bytesOf(phone.downloads[1])).data.sets), [40, 45]);
    await app.until(() => copyOn(phone).workouts === 2, 'and the second copy');
  } finally {
    globalThis.CompressionStream = real;
    await app.close();
  }
});

test('no sentence says that a file has arrived, because no page can know', async () => {
  // "A backup file is in your downloads." was there with the download refused,
  // and a missing backup looked like a good one. What the app knows is that it
  // made the file.
  const { readFile, readdir } = await import('node:fs/promises');
  const folder = new URL('../js/', import.meta.url);
  for (const name of (await readdir(folder, { recursive: true })).filter((file) => file.endsWith('.js'))) {
    const source = await readFile(new URL(name, folder), 'utf8');
    assert.doesNotMatch(source, /\b(?:is|are|was) (?:now )?(?:in a file )?in your downloads/, name);
  }
});

test('a weigh-in saves a file when the last one is older than two days, and not every morning', async () => {
  const { phone, app: monday } = await newPhone({ at: '2031-03-03T07:00:00' });
  await weighIn(monday, 84.2);
  await monday.until(() => phone.downloads.length === 1, 'the first weigh-in, in no file yet');
  await monday.until(() => /in your downloads/.test(monday.sheet()), 'and says so');
  await putAway(monday);

  const tuesday = await openApp(phone, { at: '2031-03-04T07:00:00' });
  await weighIn(tuesday, 84.4);
  await tuesday.settle(300);
  assert.equal(phone.downloads.length, 1, 'a file every morning');
  await putAway(tuesday);

  const thursday = await openApp(phone, { at: '2031-03-06T07:00:00' });
  await weighIn(thursday, 84.3);
  await thursday.until(() => phone.downloads.length === 2, 'three days later');
  assert.equal(parseImport(await bytesOf(phone.downloads[1])).data.daily.length, 3);
  await thursday.close();
});

test('switched off, no file is saved, and Train says which workouts are in none', async () => {
  const { phone, app } = await newPhone();
  app.openSettings();
  app.tap('file-after-workout', { id: 'off' });
  await app.until(async () => (await settingOf(phone, 'backupAfterWorkout')) === false, 'it is off');
  app.goTo('train');
  await logSet(app);
  await finish(app);
  await app.settle(300);
  assert.equal(phone.downloads.length, 0);
  assert.doesNotMatch(app.sheet(), /backup file/);
  app.tap('sheet-close');
  assert.match(app.screen(), /No complete backup file has been made yet/);

  // One made by hand is good for a week. Settings goes on saying what is in it.
  app.tap('save-file');
  await app.until(() => phone.downloads.length === 1, 'the file he asked for');
  await app.until(() => /Backup file made/.test(app.sheet()), 'and it is said');
  app.tap('sheet-close');
  await logSet(app, 45);
  await finish(app);
  app.tap('sheet-close');
  await app.settle(300);
  assert.equal(phone.downloads.length, 1);
  assert.doesNotMatch(app.screen(), /in no backup file/, 'a warning after every workout');
  app.openSettings();
  assert.match(app.screen(), /1 workout since then is in no file/);
  await app.close();
});

test('an export that leaves something out does not count as a backup', async () => {
  // Any export set the date of the "last backup". A range of two weeks, or
  // without the sets, and the screen said that everything was backed up today.
  const { phone, app } = await newPhone();
  app.openSettings();
  app.tap('file-after-workout', { id: 'off' });
  await app.until(async () => (await settingOf(phone, 'backupAfterWorkout')) === false, 'no automatic file');
  app.goTo('train');
  await logSet(app);
  await finish(app);
  app.tap('sheet-close');
  app.openSettings();

  app.tap('open-export');
  app.page.document.getElementById('ex-sets').checked = false;
  app.tap('do-export');
  await app.until(() => /Exported/.test(app.sheet()), 'the export without the sets');
  assert.match(app.sheet(), /It is a part of your log, not a complete backup\./);
  assert.equal(await settingOf(phone, 'lastBackupAtISO'), undefined);
  assert.equal(await settingOf(phone, 'lastBackupISO'), undefined);
  app.tap('sheet-close');

  app.tap('open-export');
  app.tap('do-export');
  await app.until(() => /Exported/.test(app.sheet()), 'the whole export');
  assert.doesNotMatch(app.sheet(), /not a complete backup/);
  assert.ok(await settingOf(phone, 'lastBackupAtISO'));
  assert.equal(await settingOf(phone, 'lastBackupISO'), new Date().toLocaleDateString('sv'));
  const parsed = parseImport(await bytesOf(phone.downloads.at(-1)));
  assert.deepEqual(verifyAgainst(parsed, { data: await everything(phone) }).problems, []);
  await app.close();
});

/* ═══════════════════════════════════════════════════════════════════════
   Bringing a backup in
   ═══════════════════════════════════════════════════════════════════════ */

test('a backup is added to what is there, although both logs count from 1', async () => {
  // "Merge" wrote records by their id. Two databases that both started at 1
  // meant that August was written over December, without a word.
  const { phone: old, app: august } = await newPhone({ at: '2031-08-04T18:00:00' });
  await train(august, 41);
  await train(august, 42);
  await august.close();
  const file = await bytesOf(old.downloads.at(-1));

  const { phone, app } = await newPhone({ at: '2031-12-01T18:00:00' });
  await train(app, 81);
  const mine = (await everything(phone)).sessionLogs[0];
  app.openSettings();
  await choose(app, 'bulk-backup-2031-08-04-1810.zip', file);
  assert.match(app.sheet(), /^Add this backup\?/);
  assert.match(app.sheet(), /2 workouts from August will be added\. Your 1 workout from December stays\./);
  assert.equal((await rowsOf(phone, 'sessionLogs')).length, 1, 'written before he agreed');

  phone.downloads.length = 0;
  app.tap('add-import');
  await app.until(() => /Added to your log/.test(app.sheet()), 'it is added');
  const { sessionLogs: logs, sets } = await everything(phone);
  assert.deepEqual(loadsOf(sets), [41, 42, 81]);
  const { cycleId, cycleSequence, blockId, ...same } = mine;
  const { cycleId: _c, cycleSequence: _s, blockId: _b, ...now } = logs.find((log) => log.id === mine.id);
  assert.deepEqual(now, same, 'his own workout was written over');
  assert.equal(sets.find((set) => set.load === 81).sessionLogId, mine.id);

  // No file has both yet, so there is one now.
  await app.until(() => phone.downloads.length === 1 && /in your downloads/.test(app.sheet()), 'a new file with all three');
  assert.equal(parseImport(await bytesOf(phone.downloads[0])).data.sessionLogs.length, 3);
  app.tap('sheet-close');

  // The same file again adds nothing.
  const before = await everything(phone);
  await choose(app, 'bulk-backup-2031-08-04-1810.zip', file);
  assert.match(app.sheet(), /Everything in the backup is in your log already\. There is nothing to add\. Close Replace everything$/);
  assert.ok(!app.has('add-import'));
  assert.deepEqual(await everything(phone), before);
  await app.close();
});

test('a mistyped number in the log does not make every later backup useless', async () => {
  // 7.5 hours of sleep typed as 75. It is stored without a question, and the
  // import then refused every file made after it: months, for one number.
  const { phone: old, app: before } = await newPhone();
  await weighIn(before, 84.2);
  before.tap('sheet-close');
  await before.close();
  const db = await openDatabase({ indexedDB: old.indexedDB });
  const [row] = await rowsOf(old, 'daily');
  await put(db, 'daily', { ...row, sleepHours: 75 });
  db.close();
  const day = await openApp(old);
  await train(day, 41);
  day.openSettings();
  day.tap('send-copy');
  await day.until(() => /Not sent yet/.test(day.sheet()), 'the copy as a file');
  await day.close();
  const [zip, text] = old.downloads.slice(-2);
  assert.match(`${zip.name} ${text.name}`, /\.zip .*\.txt$/);

  for (const file of [zip, text]) {
    const phone = createPhone();
    const app = await openApp(phone);
    await choose(app, file.name, await bytesOf(file));
    assert.match(app.sheet(), /^Restore this backup\?/, file.name);
    // It is his number, so it stays, and he is told.
    assert.match(app.sheet(), /1 number in it looks like a typing mistake\. It stays as it is\. You can correct it in the Log\./);
    app.tap('add-import');
    await app.until(() => /Your log is back/.test(app.sheet()), 'it is restored');
    assert.equal((await rowsOf(phone, 'daily'))[0].sleepHours, 75);
    assert.deepEqual(loadsOf(await rowsOf(phone, 'sets')), [41]);
    await app.close();
  }
});

test('one set without its workout does not make the last file before an erase useless', async () => {
  // A restore refuses a file with such a set in it, for everything in it. The
  // JSON offered before "Erase everything" and the file made before "Replace
  // everything" were such files, and the first one counted as a backup.
  const { phone, app } = await newPhone();
  await train(app, 41);
  const old = await bytesOf(phone.downloads.at(-1));
  await train(app, 42);
  await app.close();
  const db = await openDatabase({ indexedDB: phone.indexedDB });
  const [{ id, ...set }] = await rowsOf(phone, 'sets');
  await put(db, 'sets', { ...set, sessionLogId: 999, logicalKey: '999:0:0', operationId: 'nowhere' });
  db.close();

  const again = await openApp(phone);
  phone.downloads.length = 0;
  again.openSettings();
  again.tap('history-backup');
  await again.until(() => phone.downloads.length === 1, 'the JSON');
  again.tap('open-export');
  again.tap('do-export');
  await again.until(() => /Exported/.test(again.sheet()), 'the zip');
  again.tap('sheet-close');
  await choose(again, 'bulk-backup.zip', old);
  again.tap('replace-everything');
  again.tap('confirm-import');
  await again.until(() => /Restored/.test(again.sheet()), 'the log is replaced');
  assert.deepEqual(phone.downloads.map(({ name }) => name.replace(/-\d.*\./, '.')), ['bulk-backup.json', 'bulk-export.zip', 'bulk-before-import.json']);
  for (const file of phone.downloads) {
    const parsed = parseImport(await bytesOf(file));
    const report = validateImport(parsed);
    assert.deepEqual([report.ok, report.complete, parsed.data.sessionLogs.length], [true, true, 2], `${file.name}: ${report.problems.join('; ')}`);
  }
  await again.close();
});

test('a file that Bulk itself could not read again does not count as a backup', async () => {
  const { phone, app } = await newPhone();
  await logSet(app, 40);
  await app.close();
  const db = await openDatabase({ indexedDB: phone.indexedDB });
  const [set] = await rowsOf(phone, 'sets');
  await put(db, 'sets', { ...set, load: 'forty' });
  db.close();

  const again = await openApp(phone);
  await finish(again);
  await again.until(() => /cannot read it back\. Do not count on it\. Your log is fine\./.test(again.sheet()), 'he is told');
  assert.equal(phone.downloads.length, 1, 'it still has everything in it, so he gets it');
  assert.equal(await settingOf(phone, 'lastBackupAtISO'), undefined);
  again.tap('sheet-close');
  assert.match(again.screen(), /^! Save one backup file now\./);
  await again.close();
});

test('a workout he deleted by mistake is not said to be in his log', async () => {
  // He brings a backup in to get it back, and read "Everything in the backup is
  // in your log already". It is in the bin, where he can take it out.
  const { phone, app } = await newPhone();
  await train(app, 41);
  await train(app, 42);
  const file = await bytesOf(phone.downloads.at(-1));
  await app.close();
  const db = await openDatabase({ indexedDB: phone.indexedDB });
  await softDeleteSession(db, 1);
  db.close();

  const again = await openApp(phone);
  again.openSettings();
  await choose(again, 'bulk-backup.zip', file);
  assert.match(
    again.sheet(),
    /Everything in the backup is in your log or in your bin\. There is nothing to add\. In your bin: 1 workout\. To put it back, open Log → Bin\./
  );
  assert.ok(!again.has('add-import'));
  again.tap('sheet-close');

  // With something new in it as well, the one that stays in the bin is named.
  const { phone: other, app: later } = await newPhone();
  await train(later, 43);
  await later.close();
  const third = await openApp(phone);
  third.openSettings();
  await choose(third, 'bulk-backup.zip', await bytesOf(other.downloads.at(-1)));
  assert.doesNotMatch(third.sheet(), /in the bin/, 'about a workout that is not in that file');
  await third.close();
});

test('the file chooser offers the .txt he sent to himself, wherever a file is chosen', async () => {
  // Without it the only copy that leaves the phone cannot be chosen again.
  const app = await openApp(createPhone());
  const opens = (act) => {
    app.page.pickerFor = null;
    app.tap(act);
    const accept = app.page.pickerFor?.attributes.accept.split(',') ?? [];
    for (const kind of ['.txt', '.zip', '.json']) assert.ok(accept.includes(kind), `${act}: ${kind}`);
  };
  opens('pick-import');
  app.tap('new-here');
  await app.until(() => app.has('tick'), 'the app opens');
  app.openSettings();
  opens('pick-import');
  opens('pick-verify');
  app.goTo('log');
  app.tap('log-section', { id: 'backups' });
  opens('pick-import');
  opens('pick-verify');
  await app.close();
});

test('a file that he takes long to find is still taken when the screen was drawn again meanwhile', async () => {
  // On a new phone the offline worker says its version at that moment, and that
  // draws the screen again. The field he had opened went with it, and the backup
  // he picked was thrown away without a word.
  const { phone: old, app: before } = await newPhone();
  await train(before, 41);
  await before.close();
  const file = await bytesOf(old.downloads[0]);

  const app = await openApp(createPhone(), { search: '?sw=1' });
  app.tap('pick-import');
  app.page.workers.say({ version: 'v0.0.1' });
  app.choose('bulk-backup.zip', file);
  await app.until(() => /^Restore this backup\?/.test(app.sheet()), 'the sheet about the file');
  app.tap('add-import');
  await app.until(() => /Your log is back/.test(app.sheet()), 'it is restored');
  app.tap('sheet-close');

  app.openSettings();
  app.tap('pick-verify');
  app.page.workers.say({ version: 'v0.0.1' });
  app.choose('bulk-backup.zip', file);
  await app.until(() => app.sheet(), 'the check of the file');

  // And so for every one there is, also one that comes later.
  app.tap('sheet-close');
  for (const open of [() => app.openSettings(), () => app.goTo('body'), () => (app.goTo('log'), app.tap('log-section', { id: 'backups' }))]) {
    open();
    assert.doesNotMatch(app.html(), /type="file"/, 'a field for a file that is drawn again with the screen');
  }
  await app.close();
});

test('on an empty phone a file is restored from the question itself, plan and rotation included', async () => {
  const { phone: old, app: before } = await newPhone();
  await train(before, 41);
  await before.close();

  const phone = createPhone();
  const app = await openApp(phone);
  await choose(app, 'bulk-backup.zip', await bytesOf(old.downloads[0]));
  assert.match(app.sheet(), /^Restore this backup\?/);
  assert.ok(!app.has('replace-everything'), 'a choice between two things that are the same');
  app.tap('add-import');
  await app.until(() => /Your log is back/.test(app.sheet()), 'it is restored');
  assert.match(app.sheet(), /^Your log is back 1 workout\. You are in rotation 1 of FOPIP\./);
  assert.deepEqual((await rowsOf(phone, 'sessionLogs')).map((log) => log.operationId), (await rowsOf(old, 'sessionLogs')).map((log) => log.operationId));
  app.tap('sheet-close');
  assert.ok(app.has('tick'), 'the question is still there');
  assert.equal(writesAreBlocked(), null);
  await app.close();
});

test('adding a backup during a workout leaves the workout open, with what he has typed', async () => {
  const { phone: old, app: before } = await newPhone();
  await train(before, 41);
  await before.close();

  const { phone, app } = await newPhone();
  await logSet(app, 81);
  app.type('sessionRpe', '7');
  app.openSettings();
  await choose(app, 'bulk-backup.zip', await bytesOf(old.downloads[0]));
  app.tap('add-import');
  await app.until(() => /Added to your log/.test(app.sheet()), 'it is added');
  app.tap('sheet-close');
  app.goTo('train');
  assert.match(app.page.fixed.get('view').html, /data-bind="sessionRpe"[^>]*value="7"|value="7"[^>]*data-bind="sessionRpe"/);
  await logSet(app, 82.5, '0:1');
  const open = (await rowsOf(phone, 'sessionLogs')).find((log) => !log.endedAt);
  assert.deepEqual(loadsOf((await rowsOf(phone, 'sets')).filter((set) => set.sessionLogId === open.id)), [81, 82.5]);
  await app.close();
});

async function chooseSecondPlan(app) {
  app.openSettings();
  app.tap('pick-plan', { id: 'flopip-2' });
  app.tap('confirm-plan');
  await app.until(() => !app.sheet() && app.has('tick'), 'the other plan');
}

test('a backup from the other plan waits until the open workout is finished', async () => {
  // The sheet promised the plan of the backup. The open workout kept the one it
  // was started in, so he ended up in that one, and stayed there.
  const { phone: old, app: before } = await newPhone({ at: '2031-04-01T18:00:00' });
  await chooseSecondPlan(before);
  await train(before, 41);
  const file = await bytesOf(old.downloads.at(-1));
  await before.close();

  const { phone, app } = await newPhone({ at: '2031-05-01T18:00:00' });
  await logSet(app, 81);
  app.openSettings();
  await choose(app, 'bulk-backup.zip', file);
  assert.match(app.sheet(), /Your plan changes to FLOPIP 2, rotation 1\. Finish or discard workout D first\. Then add this backup\. Close/);
  assert.ok(!app.has('add-import'));
  app.tap('sheet-close');

  app.goTo('train');
  await finish(app);
  await app.until(() => /in your downloads/.test(app.sheet()), 'its file');
  app.tap('sheet-close');
  app.openSettings();
  await choose(app, 'bulk-backup.zip', file);
  app.tap('add-import');
  await app.until(() => /Added to your log/.test(app.sheet()), 'it is added');
  assert.match(app.sheet(), /You are in rotation 1 of FLOPIP 2\./);
  assert.equal(await settingOf(phone, 'activePlanId'), 'flopip-2');
  await app.close();
});

test('a backup that gives the open workout other exercises waits as well', async () => {
  // Rotation 1 of after the loss becomes a later one, and there session E has
  // other exercises. A set is stored by its place, so the row he had done was
  // shown as a set of the fly.
  const { phone: old, app: before } = await newPhone({ at: '2031-04-01T18:00:00' });
  await chooseSecondPlan(before);
  await train(before, 41);
  before.tap('open-cycle-control');
  before.type('cycle-to', 2);
  before.type('cycle-why', 'for this test');
  before.tap('correct-cycle');
  await before.until(() => !before.sheet() && /Cycle 2\/25/.test(before.screen()), 'rotation 2');
  before.tap('pick-session', { id: 'A' });
  await train(before, 42);
  const file = await bytesOf(old.downloads.at(-1));
  await before.close();

  // Session B has the same ones in both, and does not have to wait.
  for (const [session, waits] of [['E', true], ['B', false]]) {
    const { app } = await newPhone({ at: '2031-05-01T18:00:00' });
    await chooseSecondPlan(app);
    app.tap('pick-session', { id: session });
    app.tap('start-session');
    app.tap('start-answer', { choice: 'anyway' });
    await app.until(() => app.has('discard-session'), `${session} is open`);
    app.openSettings();
    await choose(app, 'bulk-backup.zip', file);
    assert.match(app.sheet(), /rotation 1 on this phone becomes rotation \d, because it came later\./);
    assert.equal(/Finish or discard workout \w first\. Then add this backup\./.test(app.sheet()), waits, session);
    assert.equal(app.has('add-import'), !waits, session);
    await app.close();
  }
});

test('a backup in which the open workout is finished does not wait for it, and finishes it', async () => {
  // The copy was from before his last set, the file from after "Finish". He was
  // told to finish or discard the workout first. Discarded, it lay in the bin,
  // and it stayed there when the file with all of it was added.
  const { phone, app } = await newPhone();
  await train(app, 41);
  await logSet(app, 62);
  await app.until(() => copyOn(phone, 'latest').counts?.sets === 2, 'the copy');
  const early = new Map(phone.localStorage.map);
  await logSet(app, 63, '1:0');
  await finish(app);
  await app.until(() => /in your downloads/.test(app.sheet()), 'the file');
  await app.close();
  const file = await bytesOf(phone.downloads.at(-1));

  phone.indexedDB.evict('bulk');
  phone.localStorage.map = early;
  const again = await openApp(phone);
  again.tap('copy-put-back');
  await again.until(() => /Workout \w is open again/.test(again.sheet()), 'the workout is open again');
  again.tap('sheet-close');
  again.openSettings();
  await choose(again, 'bulk-backup.zip', file);
  assert.match(again.sheet(), /1 set will be added to a workout you already have\. .*Workout E is finished in the backup, so it will be finished here too\./);
  assert.doesNotMatch(again.sheet(), /Finish or discard/);
  again.tap('add-import');
  await again.until(() => /Added to your log/.test(again.sheet()), 'it is added');
  const logs = await rowsOf(phone, 'sessionLogs');
  assert.deepEqual(logs.map((log) => [!!log.endedAt, !!log.deletedAtISO]), [[true, false], [true, false]]);
  assert.deepEqual(loadsOf(await rowsOf(phone, 'sets')), [41, 62, 63]);
  assert.equal(await settingOf(phone, 'activeSessionLogId'), null);
  again.tap('sheet-close');
  again.goTo('train');
  assert.ok(!again.has('discard-session'), 'nothing is open any more');
  await again.close();
});

test('sets that a workout gets from a backup are said, and are not called small things', async () => {
  // "There are no new workouts or weigh-ins in the copy. Only small things are
  // new, like settings." Those sets were nowhere else, and below that was the
  // button "Delete that copy".
  const { phone, app } = await newPhone();
  await logSet(app, 51);
  await logSet(app, 52, '0:1');
  await finish(app);
  await app.until(() => /in your downloads/.test(app.sheet()), 'the file of the first workout');
  app.tap('sheet-close');
  await train(app, 41);
  const file = await bytesOf(phone.downloads.at(-1));
  await app.close();
  const lost = (await rowsOf(phone, 'sets')).find((set) => set.load === 52);
  phone.indexedDB.databases.get('bulk').stores.get('sets').records.delete(lost.id);

  const again = await openApp(phone);
  again.openSettings();
  await choose(again, 'bulk-backup.zip', file);
  // Both workouts in one number, and nothing about different versions.
  assert.match(again.sheet(), /1 set will be added to a workout you already have\. Your 2 workouts are in the backup too\. Add to my log/);
  again.tap('add-import');
  await again.until(() => /Added to your log/.test(again.sheet()), 'it is added');
  assert.deepEqual(loadsOf(await rowsOf(phone, 'sets')), [41, 51, 52]);
  await again.close();
});

test('what stays is all of his workouts in one number', async () => {
  // "Your 1 workout stays. 1 workout is in both already", for somebody who has
  // two: he looks for the other one.
  const { phone, app } = await newPhone();
  await train(app, 41);
  const first = await bytesOf(phone.downloads.at(-1));
  await train(app, 42);
  await app.close();
  const { phone: other, app: elsewhere } = await newPhone();
  elsewhere.openSettings();
  await choose(elsewhere, 'bulk-backup.zip', first);
  elsewhere.tap('add-import');
  await elsewhere.until(() => /Your log is back/.test(elsewhere.sheet()), 'the first workout there');
  elsewhere.tap('sheet-close');
  elsewhere.goTo('train');
  await train(elsewhere, 43);
  await elsewhere.close();

  const again = await openApp(phone);
  again.openSettings();
  await choose(again, 'bulk-backup.zip', await bytesOf(other.downloads.at(-1)));
  assert.match(again.sheet(), /1 workout from \w+ will be added\. Your 2 workouts stay\. 1 of them is in the backup too\./);
  await again.close();
});

test('calling a day yellow does not write over an older line about something else', async () => {
  // The line was stored under the number of the workout, and those lines count
  // from 1 too. They are where an import reads what was deleted, and when.
  const { phone, app: before } = await newPhone();
  await before.close();
  const db = await openDatabase({ indexedDB: phone.indexedDB });
  const line = { atISO: '2026-01-02T10:00:00.000Z', entity: 'daily', action: 'delete', entityId: 9 };
  await put(db, 'auditLog', line);
  db.close();

  const app = await openApp(phone);
  app.tap('start-session');
  await app.until(() => /Discard session/.test(app.screen()), 'workout 1 is open');
  app.tap('readiness', { id: 'yellow' });
  await app.until(async () => (await rowsOf(phone, 'auditLog')).length === 2, 'both lines');
  const [first, second] = await rowsOf(phone, 'auditLog');
  assert.deepEqual(first, { ...line, id: 1 });
  assert.deepEqual([second.action, second.entityId, second.to], ['readiness', 1, 'yellow']);
  await app.close();
});

test('"Replace everything" is the second choice, asks again and keeps what it replaces', async () => {
  const { phone: old, app: before } = await newPhone();
  await train(before, 41);
  await before.close();

  const { phone, app } = await newPhone();
  await train(app, 81);
  await app.until(() => copyOn(phone).ok, 'the second copy');
  app.openSettings();
  await choose(app, 'bulk-backup.zip', await bytesOf(old.downloads[0]));
  app.tap('replace-everything');
  assert.match(app.sheet(), /^Replace everything\?.*Workouts 1 1.*replaces everything.*Your log as it is now is saved to your downloads first\./);
  assert.deepEqual(loadsOf(await rowsOf(phone, 'sets')), [81], 'replaced at the first tap');

  phone.downloads.length = 0;
  app.tap('confirm-import');
  await app.until(() => /Restored/.test(app.sheet()), 'it is replaced');
  assert.deepEqual(loadsOf(await rowsOf(phone, 'sets')), [41]);
  assert.match(phone.downloads[0].name, /^bulk-before-import-.*\.json$/);
  assert.deepEqual(loadsOf(parseImport(await bytesOf(phone.downloads[0])).data.sets), [81]);

  // The second copy that follows does not lose the replaced workout either.
  await app.until(() => copyOn(phone, 'kept').ok, 'the replaced log is set aside');
  assert.equal(readCopy(phone.localStorage, 'kept').snapshot.data.sets[0].load, 81);
  await app.close();
});

test('"Replace everything" waits until he has seen the file, when there is no second copy', async () => {
  // That file is then all that is left of his log, and no page can see whether
  // Chrome let it through. It was replaced in the same tap all the same.
  const { phone: old, app: before } = await newPhone();
  await train(before, 41);
  await before.close();

  const { phone, app } = await newPhone();
  await train(app, 81);
  await app.settle();
  for (const key of Object.values(COPY_KEYS)) phone.localStorage.removeItem(key);
  phone.localStorage.room = 200;
  app.openSettings();
  await choose(app, 'bulk-backup.zip', await bytesOf(old.downloads[0]));
  phone.downloads.length = 0;
  app.tap('replace-everything');
  app.tap('confirm-import');
  await app.until(() => /^(First, look in your downloads|Restored)/.test(app.sheet()), 'an answer');
  await app.settle();
  assert.deepEqual(loadsOf(await rowsOf(phone, 'sets')), [81], 'it is replaced before he has looked');
  assert.match(app.sheet(), /^First, look in your downloads .* It is there, replace my data Keep my log$/);
  assert.ok(app.sheet().includes(phone.downloads[0].name));
  assert.deepEqual(loadsOf(parseImport(await bytesOf(phone.downloads[0])).data.sets), [81]);

  app.tap('confirm-import-now');
  await app.until(() => /^Restored/.test(app.sheet()), 'it is replaced');
  assert.deepEqual(loadsOf(await rowsOf(phone, 'sets')), [41]);
  assert.equal(phone.downloads.length, 1, 'one file is enough');
  await app.close();
});

test('a backup that cannot be added can still be restored', async () => {
  // Working maxes without a time stopped the working out, and with it the only
  // way in for a file, on an empty phone too.
  const { phone: old, app: before } = await newPhone();
  await train(before, 41);
  await before.close();
  const parsed = parseImport(await bytesOf(old.downloads[0]));
  parsed.data.settings.push({ key: 7, value: 'nobody knows what this is' });
  const file = new TextEncoder().encode(JSON.stringify({ format: 4, kind: 'json-snapshot', data: parsed.data }));

  const phone = createPhone();
  const app = await openApp(phone);
  await choose(app, 'bulk-backup.json', file);
  assert.match(app.sheet(), /^Restore this backup\? .*Everything in it will be put on this phone\. Restore it Cancel$/);
  app.tap('confirm-import');
  await app.until(() => /^Restored/.test(app.sheet()), 'it is restored');
  assert.deepEqual(loadsOf(await rowsOf(phone, 'sets')), [41]);
  app.tap('sheet-close');
  assert.ok(app.has('tick'), 'the question is still there');
  await app.close();

  const { phone: used, app: later } = await newPhone();
  await train(later, 81);
  later.openSettings();
  await choose(later, 'bulk-backup.json', file);
  assert.match(later.sheet(), /Bulk cannot add this backup to your log\. It can only take the place of everything\. Replace everything Cancel$/);
  assert.deepEqual(loadsOf(await rowsOf(used, 'sets')), [81]);
  later.tap('replace-everything');
  assert.match(later.sheet(), /^Replace everything\?/);
  await later.close();
});

test('a file that is not a backup is refused in words, and changes nothing', async () => {
  const { phone, app } = await newPhone();
  await train(app);
  const before = await everything(phone);
  app.openSettings();
  await choose(app, 'holiday.jpg', new TextEncoder().encode('not a backup at all'));
  assert.match(app.sheet(), /^That backup cannot be restored holiday\.jpg That file is not a Bulk backup\..* Nothing has been changed\. Choose another backup\. Close$/);
  assert.deepEqual(await everything(phone), before);
  app.tap('sheet-close');

  // Half of a download, and a file with holes in it. He read "data.json runs past
  // the end of the archive" and "Cannot read properties of null".
  const zip = await bytesOf(phone.downloads.at(-1));
  await choose(app, 'half.zip', zip.subarray(0, zip.length >> 1));
  assert.match(app.sheet(), /^That backup cannot be restored half\.zip [^:]*damaged[^:]* Nothing has been changed\. Choose another backup\. Close$/);
  assert.doesNotMatch(app.sheet(), /archive|json/);
  app.tap('sheet-close');
  const { data } = parseImport(zip);
  await choose(app, 'holes.json', new TextEncoder().encode(JSON.stringify({ format: 4, data: { ...data, sets: [null, ...data.sets] } })));
  assert.match(app.sheet(), /^That backup cannot be restored holes\.json Something in that file is wrong, so Bulk does not use it\. Nothing has been changed\./);
  assert.doesNotMatch(app.sheet(), /properties of|undefined/);
  assert.deepEqual(await everything(phone), before);
  await app.close();
});

/* ═══════════════════════════════════════════════════════════════════════
   A copy that leaves the phone
   ═══════════════════════════════════════════════════════════════════════ */

test('a copy counts as sent when it was handed over, not when it was only offered', async () => {
  const { phone, app } = await newPhone();
  await train(app, 41);
  app.openSettings();

  // He looks at the list of apps and closes it. That is not an error.
  phone.share = async () => {
    throw Object.assign(new Error('Share canceled'), { name: 'AbortError' });
  };
  app.tap('send-copy');
  await app.settle();
  assert.equal(app.sheet(), '');
  assert.equal(await settingOf(phone, 'lastSentAtISO'), undefined);

  // No app takes files, as on a desktop: it goes to the downloads and has not
  // left the phone.
  phone.share = null;
  phone.downloads.length = 0;
  app.tap('send-copy');
  await app.until(() => /Not sent yet/.test(app.sheet()), 'he is told');
  assert.match(phone.downloads[0].name, /\.txt$/);
  assert.equal(await settingOf(phone, 'lastSentAtISO'), undefined);
  app.tap('sheet-close');

  let sent = null;
  phone.share = async (file) => {
    sent = file;
  };
  app.tap('send-copy');
  await app.until(() => /The copy was sent\. Check that it arrived\./.test(app.sheet()), 'it is sent');
  assert.match(sent.name, /^bulk-backup-.*\.txt$/);
  assert.equal(sent.type, 'text/plain');
  assert.ok(await settingOf(phone, 'lastSentAtISO'));
  await app.close();

  // And what was sent can be brought in again, as it is.
  const other = createPhone();
  const next = await openApp(other);
  await choose(next, sent.name, new Uint8Array(await sent.arrayBuffer()));
  next.tap('add-import');
  await next.until(() => /Your log is back/.test(next.sheet()), 'a .txt is read');
  assert.deepEqual(loadsOf(await rowsOf(other, 'sets')), [41]);
  await next.close();
});

test('after a workout sending is offered when it is due, and only then', async () => {
  const { phone, app: first } = await newPhone({ at: '2031-05-05T18:00:00' });
  await logSet(first);
  await finish(first);
  assert.ok(!first.has('send-copy'), 'asked after the very first workout');
  await putAway(first);

  const later = await openApp(phone, { at: '2031-05-14T18:00:00' });
  await logSet(later);
  await finish(later);
  assert.match(later.sheet(), /Send a copy Send a copy of your log to yourself, by email for example\. Then you still have it if you lose the phone\./);
  phone.share = async () => {};
  later.tap('send-copy');
  await later.until(() => /The copy was sent/.test(later.sheet()), 'it is sent');
  // The file of the workout is saved at the same moment, and says so in the
  // same sheet. It used to write over the answer when it was the slower one.
  await later.until(() => /A backup file was made/.test(later.sheet()), 'the file is made');
  assert.match(later.sheet(), /^Session saved .* The copy was sent\. Check that it arrived\.$/, 'one of the two answers is lost');
  assert.doesNotMatch(later.sheet(), /by email for example/, 'it still asks for what he has just done');
  assert.ok(!later.has('send-copy'));
  await later.close();
});

/* ═══════════════════════════════════════════════════════════════════════
   Protection, and the one line on Train
   ═══════════════════════════════════════════════════════════════════════ */

test('the warning about protection leads to it, can wait a week, and goes by itself', async () => {
  const phone = createPhone();
  const first = await openApp(phone, { at: '2031-05-05T18:00:00' });
  first.tap('new-here');
  await first.until(() => first.has('protect'), 'the line on Train');
  assert.match(first.screen(), /^! Chrome may delete your log when your phone is low on space\. Protect it Not now/);
  first.tap('protect-later');
  await first.until(() => !first.has('protect'), 'put away');
  await first.close();

  const soon = await openApp(phone, { at: '2031-05-08T18:00:00' });
  assert.ok(!soon.has('protect'), 'back after three days');
  await soon.close();

  const later = await openApp(phone, { at: '2031-05-13T18:00:00' });
  await later.until(() => later.has('protect'), 'back after a week');
  const asked = phone.askedToKeep;
  later.tap('protect');
  await later.until(() => /Two steps to protect it/.test(later.sheet()), 'the two steps');
  assert.equal(phone.askedToKeep, asked + 1, 'Chrome was not asked again');
  assert.match(later.sheet(), /Open this address in Chrome: http:\/\/localhost\/bulk\/ Tap the three dots, then the star\. Then open Bulk again\./);
  later.tap('copy-address');
  await later.until(() => phone.clipboard === 'http://localhost/bulk/', 'the address is copied');

  // Chrome does not say yes to every bookmark. Without a word it looked as if he
  // had done the two steps wrong.
  later.leave();
  later.comeBack();
  await later.until(() => /Chrome still says no\. Keep the star, and try again tomorrow\./.test(later.sheet()), 'he gets an answer');

  // He puts the star on it and comes back. Nobody has to tap anything.
  phone.keeps = true;
  later.leave();
  later.comeBack();
  await later.until(() => /^Your log is protected/.test(later.sheet()), 'it asks again by itself');
  later.tap('sheet-close');
  assert.doesNotMatch(later.screen(), /may delete/);
  await later.close();
});

test('the way to protect the log does not end in a warning about a second tab', async () => {
  // The address he puts the star on opens Bulk in Chrome as well. That page took
  // over, and the app he came back to told him to reload it.
  const { phone, app } = await newPhone();
  await app.close();
  phone.keeps = false;
  const again = await openApp(phone);
  await again.until(() => again.has('protect'), 'the line on Train');
  again.tap('protect');
  await again.until(() => /Two steps to protect it/.test(again.sheet()), 'the two steps');

  const heard = [];
  const chrome = new phone.BroadcastChannel('bulk-tabs');
  chrome.onmessage = ({ data }) => heard.push(data.type);
  again.leave();
  chrome.postMessage({ type: 'claim', id: 'the page in Chrome', at: 1 });
  await again.until(() => /Bulk is open in another tab/.test(again.screen()), 'the other page takes over');
  phone.keeps = true;
  again.comeBack();
  await again.until(() => /^Your log is protected/.test(again.sheet()), 'it asked again');
  again.tap('sheet-close');
  assert.doesNotMatch(again.screen(), /another tab|may delete/);
  assert.deepEqual(heard, ['release', 'claim'], 'the page in Chrome still thinks that it is the one');
  await logSet(again, 50);
  chrome.close();
  await again.close();
});

test('every start asks Chrome to keep the log, also when it already said yes', async () => {
  const phone = createPhone();
  phone.keeps = true;
  const app = await openApp(phone);
  assert.equal(phone.askedToKeep, 1);
  await app.close();
});

test('"Healthy" is not said above a warning', async () => {
  // It stood over "Chrome may delete your log" and over "There is no room for the
  // second copy", inside a group that is closed. So he had no reason to open it.
  const phone = createPhone();
  const app = await openApp(phone);
  app.tap('new-here');
  await app.until(() => app.has('protect'), 'the app opens, and is not protected');
  app.openSettings();
  const word = () => app.page.document.getElementById('backup-health').textContent;
  assert.equal(word(), 'Needs attention');

  phone.keeps = true;
  phone.share = async () => {};
  app.goTo('train');
  app.tap('protect');
  await app.until(() => /protected/.test(app.sheet()), 'protected');
  app.tap('sheet-close');
  await train(app);
  app.openSettings();
  app.tap('send-copy');
  await app.until(() => /The copy was sent/.test(app.sheet()), 'and one is sent');
  app.tap('sheet-close');
  await app.until(() => copyOn(phone).ok, 'the second copy');
  await app.until(() => word() === 'Healthy', 'with every line fine');

  phone.localStorage.room = 0;
  app.goTo('train');
  await logSet(app, 50);
  await app.settle(400);
  app.openSettings();
  assert.equal(word(), 'Needs attention');
  await app.close();
});

test('each line has a button that is wired, and none of them says undefined', () => {
  const now = new Date(2031, 4, 20, 19, 0);
  const log = (day) => ({ id: day, endedAt: new Date(2031, 4, day, 18).toISOString() });
  const kept = { ok: true, workouts: 3, weighIns: 0, atISO: new Date(2031, 3, 2, 9).toISOString() };
  const yes = { supported: true, persisted: true };
  const situations = {
    'older-copy': { now, kept, storage: yes },
    'not-protected': { now, storage: { supported: true, persisted: false } },
    'not-in-a-file': { now, logs: [log(19)], storage: yes },
    'no-second-copy': {
      now, logs: [log(19)], storage: yes, lastBackupAtISO: new Date(2031, 4, 20).toISOString(),
      copyProblem: { ok: false, reason: 'full', message: 'There is no room.' },
    },
    'not-sent': { now, logs: [log(2)], storage: yes, lastBackupAtISO: new Date(2031, 4, 19).toISOString() },
  };
  for (const [kind, situation] of Object.entries(situations)) {
    const line = backupStatus(situation);
    assert.equal(line.kind, kind);
    const html = statusLine({ backupLine: line }) + factLines({ backupFacts: backupFacts(situation), storage: situation.storage });
    assert.doesNotMatch(html, /undefined|null|NaN|\[object/, kind);
    const [act] = [...html.matchAll(/data-act="([^"]*)"/g)].map((match) => match[1]);
    assert.equal(typeof actions[act], 'function', `${kind}: "${act}"`);
  }
  assert.equal(statusLine({ backupLine: null }), '', 'something is said when all is well');
});
