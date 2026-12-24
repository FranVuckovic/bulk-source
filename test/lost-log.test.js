/**
 * The log has to survive a wipe: noticing that it is gone, and the second copy.
 *
 * Chrome can delete the whole database. The app then opened as if it were new
 * and said nothing, and training went on in it. Each part that stands in the way
 * of that now has its own tests. These go through the whole app and are about
 * the parts being connected: two defects in this project were code that was
 * written, tested, and never called.
 *
 * Everything here is invented.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { createPhone, openApp, rowsOf, settingOf, textOf } from './helpers/app.js';
import { bytesOf, choose, copyOn, everything, finish, loadsOf, logSet, newPhone, putAway, tapSet, train, weighIn } from './helpers/training.js';
import { ALL_STORES, onCommit, openDatabase, put, request, withTransaction, writesAreBlocked } from '../js/db.js';
import { openDemoDatabase } from '../js/demo.js';
import { parseImport } from '../js/export.js';
import { COPY_KEYS, keepCopy, readCopy } from '../js/safety-copy.js';
import { questionView } from '../js/ui/backups.js';

/* ═══════════════════════════════════════════════════════════════════════
   The log is gone when the app is opened
   ═══════════════════════════════════════════════════════════════════════ */

test('a log that is gone is asked about, and put back exactly as it was', async () => {
  // The app opened as if it were new and said nothing.
  const { phone, app: before } = await newPhone();
  await train(before, 40);
  await weighIn(before, 84.2);
  await putAway(before);
  const log = await everything(phone);
  assert.equal(log.sessionLogs.length, 1);

  phone.indexedDB.evict('bulk');
  const app = await openApp(phone);
  assert.match(
    app.screen(),
    /^Your log is gone from this phone The app didn't delete it: Chrome probably did, to free up space\. I kept a second copy: 1 workout, last saved \d+ \w+, \d\d:\d\d\./
  );

  // On every screen, and with the database locked: nothing can be logged first.
  for (const tab of ['body', 'log', 'train']) {
    app.goTo(tab);
    assert.match(app.screen(), /^Your log is gone/, `${tab} opens as if nothing happened`);
  }
  assert.ok(!app.has('tick') && !app.has('save-daily'));
  assert.ok(writesAreBlocked(), 'something can be written behind the question');

  app.tap('copy-put-back');
  await app.until(() => /Your log is back/.test(app.sheet()), 'the log is back');
  assert.match(app.sheet(), /1 workout and 1 weigh-in\./);
  assert.deepEqual(await everything(phone), log, 'not what was there before');
  assert.equal(writesAreBlocked(), null);

  app.tap('sheet-close');
  app.goTo('train');
  await logSet(app, 45);
  await app.close();
});

test('a log that did not come back whole is not called back without a word', async () => {
  // "Your log is back" is after which he deletes the file.
  const { phone, app: before } = await newPhone();
  await train(before, 40);
  await putAway(before);
  phone.indexedDB.evict('bulk');
  const app = await openApp(phone);
  // A database that says that it has stored a set, and has not.
  const { records } = phone.indexedDB.databases.get('bulk').stores.get('sets');
  records.set = () => records;
  app.tap('copy-put-back');
  await app.until(() => app.sheet(), 'an answer');
  assert.match(app.sheet(), /Bulk compared your log with it afterwards and found a difference\. Look through your Log, and do not delete the file or the copy\./);
  await app.close();
});

test('a log that is there is not asked about, also when it comes from an older version', async () => {
  // v2.29 knows nothing of a second copy or of the setting that says "I started
  // empty". An update must not greet him with "your log is gone".
  const { phone, app: before } = await newPhone();
  await train(before);
  await before.close();
  phone.indexedDB.databases.get('bulk').stores.get('settings').records.delete('startedFreshISO');
  for (const key of Object.values(COPY_KEYS)) phone.localStorage.removeItem(key);

  const app = await openApp(phone);
  assert.ok(app.has('tick'), app.screen().slice(0, 200));
  await app.until(() => copyOn(phone).ok, 'a first copy is made without anything being logged');
  assert.equal(copyOn(phone).workouts, 1);
  await app.close();
});

test('a new phone is asked once, and not at every start', async () => {
  const phone = createPhone();
  const first = await openApp(phone);
  assert.match(first.screen(), /^Bulk is empty on this phone Did you use it before\?/);
  first.tap('new-here');
  await first.until(() => first.has('tick'), 'the app opens');
  await first.close();

  const second = await openApp(phone);
  assert.ok(second.has('tick'), 'asked again');
  await second.close();
});

test('one workout after the loss does not replace the good copy', async () => {
  // What a copy that simply follows the database turns into: the last good log
  // replaced by a log of one workout.
  const { phone, app: autumn } = await newPhone({ at: '2031-10-06T18:00:00' });
  await train(autumn, 40);
  await train(autumn, 50);
  await train(autumn, 60);
  await putAway(autumn);
  const old = readCopy(phone.localStorage).snapshot.data;

  phone.indexedDB.evict('bulk');
  const december = await openApp(phone, { at: '2031-12-08T18:00:00' });
  december.tap('start-empty');
  await december.until(() => /Bulk is empty now/.test(december.sheet()), 'it starts empty');
  assert.match(december.sheet(), /The copy with 3 workouts is still on this phone\. You find it in Settings, Data & backups/);
  december.tap('sheet-close');
  await train(december, 70);
  await putAway(december);

  assert.equal(copyOn(phone, 'kept').workouts, 3, 'the good copy is gone');
  assert.equal(copyOn(phone, 'latest').workouts, 1);
  assert.deepEqual(readCopy(phone.localStorage, 'kept').snapshot.data, old, 'the good copy was changed');

  // Train says that it is there, and its button adds it to what he has now.
  const app = await openApp(phone, { at: '2031-12-10T18:00:00' });
  assert.match(app.screen(), /^! An older copy with 3 workouts is still here\. Last saved 6 October, \d\d:\d\d\. Add it to my log/);
  const [recent] = await rowsOf(phone, 'sessionLogs');
  app.tap('older-copy-add');
  await app.until(() => app.sheet(), 'it says what will happen');
  assert.match(app.sheet(), /3 workouts from October will be added\. Your 1 workout from December stays\./);
  assert.match(app.sheet(), /FOPIP: rotation 1 on this phone becomes rotation 2, because it came later\./);
  assert.equal((await rowsOf(phone, 'sessionLogs')).length, 1, 'written before he agreed');

  // At no moment is the database the only place where the three are.
  const { localStorage } = phone;
  const { removeItem } = localStorage;
  let fewest = Infinity;
  localStorage.removeItem = (key) => {
    removeItem.call(localStorage, key);
    fewest = Math.min(fewest, Math.max(...['kept', 'latest'].map((slot) => copyOn(phone, slot).workouts ?? 0)));
  };
  app.tap('add-import');
  await app.until(() => /Added to your log/.test(app.sheet()), 'it is added');
  assert.match(app.sheet(), /3 workouts added\. Your log has 4 workouts now\./);
  const logs = await rowsOf(phone, 'sessionLogs');
  const sets = await rowsOf(phone, 'sets');
  assert.equal(logs.length, 4);
  assert.deepEqual(loadsOf(sets), [40, 50, 60, 70], 'a workout was written over another one');
  assert.equal(logs.find((log) => log.id === recent.id).operationId, recent.operationId, 'the workout from December lost its place');
  assert.ok(sets.every((set) => logs.some((log) => log.id === set.sessionLogId)));

  // Answered: the older copy goes, and the one that follows the log has all four.
  await app.until(() => !copyOn(phone, 'kept').ok && copyOn(phone, 'latest').workouts === 4, 'the copies are in order');
  assert.ok(fewest >= 3 && fewest < Infinity, `the older copy went when the other one had ${fewest}`);
  app.tap('sheet-close');
  app.goTo('train');
  assert.doesNotMatch(app.screen(), /older copy/);
  await app.close();
});

test('the older copy is not deleted before he has seen the file with it', async () => {
  // It was deleted in the same tap that made the file. Chrome can ask first, or
  // be told never to allow a download, and then those workouts were nowhere.
  const { phone, app: before } = await newPhone();
  await train(before);
  await putAway(before);
  await keepCopy(phone.localStorage);

  const app = await openApp(phone);
  app.openSettings();
  app.tap('older-copy-delete');
  assert.match(app.sheet(), /^Delete that copy\? It has 1 workout\. First it goes to your downloads as a file/);
  assert.ok(!app.has('older-copy-delete-confirm'), 'it can be deleted without a file');
  phone.downloads.length = 0;
  app.tap('older-copy-file');
  await app.until(() => /^First, look in your downloads/.test(app.sheet()), 'the file is made');
  const [file] = phone.downloads;
  assert.match(file.name, /^bulk-older-copy-\d{4}-\d\d-\d\d-\d{6}\.zip$/);
  assert.ok(app.sheet().includes(file.name), 'he is not told what to look for');
  assert.equal(parseImport(await bytesOf(file)).data.sessionLogs.length, 1);
  await app.settle();
  assert.equal(copyOn(phone, 'kept').workouts, 1, 'the copy went before he had looked');

  // It is not there after all, so he keeps the copy.
  app.tap('sheet-close');
  assert.equal(copyOn(phone, 'kept').workouts, 1);
  app.tap('older-copy-delete');
  app.tap('older-copy-file');
  await app.until(() => app.has('older-copy-delete-confirm'), 'once more');
  app.tap('older-copy-delete-confirm');
  await app.until(() => !copyOn(phone, 'kept').ok, 'it is deleted');
  await app.close();
});

test('a workout he never deleted does not go to the bin when the older copy is added', async () => {
  // He restored a file with two of his three workouts, and discarded the next one
  // he started. It had the number of the third, so "number 3 was deleted" sent
  // the real one to the bin, with the words "Deleted before", and the copy went.
  const { phone, app: before } = await newPhone({ at: '2031-10-06T18:00:00' });
  await train(before, 40);
  await train(before, 50);
  const file = await bytesOf(phone.downloads.at(-1));
  await train(before, 60);
  await putAway(before);

  phone.indexedDB.evict('bulk');
  const app = await openApp(phone, { at: '2031-10-08T18:00:00' });
  await choose(app, 'bulk-backup.zip', file);
  app.tap('add-import');
  await app.until(() => /Your log is back/.test(app.sheet()), 'the file is restored');
  app.tap('sheet-close');
  await app.until(() => copyOn(phone, 'kept').workouts === 3, 'the copy with all three is set aside');
  app.goTo('train');
  await logSet(app, 70);
  app.tap('discard-session');
  app.tap('confirm-discard-session');
  await app.until(async () => (await rowsOf(phone, 'sessionLogs')).some((log) => log.deletedAtISO) && !app.sheet(), 'it is discarded');
  app.openSettings();
  app.tap('empty-bin');
  app.tap('empty-bin-confirm');
  await app.until(() => /Bin emptied/.test(app.sheet()), 'the bin is empty');
  app.tap('sheet-close');

  app.goTo('train');
  app.tap('older-copy-add');
  await app.until(() => app.sheet(), 'it says what will happen');
  assert.match(app.sheet(), /1 workout from October will be added\./);
  assert.doesNotMatch(app.sheet(), /bin/);
  app.tap('add-import');
  await app.until(() => /Added to your log/.test(app.sheet()), 'it is added');
  const { sessionLogs: logs, sets } = await everything(phone);
  assert.deepEqual(logs.map((log) => log.deletedAtISO ?? null), [null, null, null]);
  assert.deepEqual(loadsOf(sets), [40, 50, 60]);
  await app.close();
});

test('after a second loss he hears of both copies, not only of the small one', async () => {
  // "I kept a second copy: 1 workout", and nothing about the other three.
  const { phone, app: autumn } = await newPhone({ at: '2031-10-06T18:00:00' });
  for (const load of [40, 50, 60]) await train(autumn, load);
  await putAway(autumn);
  phone.indexedDB.evict('bulk');
  const december = await openApp(phone, { at: '2031-12-08T18:00:00' });
  december.tap('start-empty');
  await december.until(() => /Bulk is empty now/.test(december.sheet()), 'it starts empty');
  december.tap('sheet-close');
  await train(december, 70);
  await putAway(december);
  phone.indexedDB.evict('bulk');

  const app = await openApp(phone, { at: '2031-12-09T18:00:00' });
  assert.match(app.screen(), /I kept a second copy: 1 workout, last saved .* An older copy with 3 workouts is here too\. You can add it later\./);
  app.tap('copy-put-back');
  await app.until(() => /Your log is back/.test(app.sheet()), 'the small one is back');
  app.tap('sheet-close');
  assert.match(app.screen(), /^! An older copy with 3 workouts is still here/);
  await app.close();
});

test('restoring from a file does not write over what only the copy has', async () => {
  // The question offered the copy and he chose a file. The niggle, the max or the
  // corrected set of the last days was in the copy alone, and the next copy a few
  // seconds later was made from the file.
  const { phone, app: before } = await newPhone();
  await train(before, 40);
  const file = await bytesOf(phone.downloads.at(-1));
  before.goTo('body');
  before.type('niggleSite', 'left ankle');
  before.tap('save-niggle');
  await before.until(async () => (await rowsOf(phone, 'niggles')).length === 1, 'the niggle is stored');
  await putAway(before);

  phone.indexedDB.evict('bulk');
  const app = await openApp(phone);
  await choose(app, 'bulk-backup.zip', file);
  app.tap('add-import');
  await app.until(() => /Your log is back/.test(app.sheet()), 'the file is restored');
  app.tap('sheet-close');
  await app.settle(400);
  assert.equal(copyOn(phone, 'kept').counts?.niggles, 1, 'the niggle is nowhere any more');

  app.goTo('train');
  assert.match(app.screen(), /^! An older copy with 1 workout is still here\./);
  app.tap('older-copy-add');
  await app.until(() => app.sheet(), 'what it would add');
  assert.match(app.sheet(), /1 niggle will be added\./);
  app.tap('add-import');
  await app.until(() => /Added to your log/.test(app.sheet()), 'it is added');
  assert.deepEqual((await rowsOf(phone, 'niggles')).map((row) => row.site), ['left ankle']);
  await app.close();

  // With a file that has all of it, there is nothing to set aside and to ask.
  const { phone: other, app: first } = await newPhone();
  await train(first, 40);
  await putAway(first);
  other.indexedDB.evict('bulk');
  const next = await openApp(other);
  await choose(next, 'bulk-backup.zip', await bytesOf(other.downloads.at(-1)));
  next.tap('add-import');
  await next.until(() => /Your log is back/.test(next.sheet()), 'the newest file is restored');
  await next.settle(400);
  assert.equal(copyOn(other, 'kept').ok, false, 'a line on Train about nothing');
  await next.close();
});

test('after a file that has everything, no older copy is offered because of pictures', async () => {
  // The open page still had the pictures, the file did not. So the copy was set
  // aside for them, and it did not have them either: "Only small things are new".
  const { phone, app: before } = await newPhone();
  await before.close();
  const db = await openDatabase({ indexedDB: phone.indexedDB });
  await put(db, 'media', { dateISO: '2031-02-03', kind: 'photo', mimeType: 'image/jpeg', imageBytes: new Uint8Array(900).fill(5), thumbBytes: new Uint8Array(90) });
  db.close();
  const app = await openApp(phone, { at: '2031-02-04T18:00:00' });
  await train(app, 40);

  phone.indexedDB.evict('bulk');
  await app.until(() => app.has('copy-put-back'), 'the question');
  await choose(app, 'bulk-backup.zip', await bytesOf(phone.downloads.at(-1)));
  app.tap('add-import');
  await app.until(() => /Your log is back/.test(app.sheet()), 'the file is restored');
  await app.settle(400);
  assert.equal(copyOn(phone, 'kept').ok, false);
  app.tap('sheet-close');
  app.goTo('train');
  assert.doesNotMatch(app.screen(), /older copy/);
  await app.close();
});

test('after "Start empty", a file with all that is in the older copy answers it', async () => {
  // Train went on offering an older copy in which nothing was new, and to get
  // rid of it he had to save one more file and tap four times.
  for (const [weighsInAfterwards, stays] of [[false, false], [true, true]]) {
    const { phone, app: before } = await newPhone();
    await train(before, 40);
    const file = await bytesOf(phone.downloads.at(-1));
    if (weighsInAfterwards) await weighIn(before, 84.2);
    await putAway(before);

    phone.indexedDB.evict('bulk');
    const app = await openApp(phone);
    app.tap('start-empty');
    await app.until(() => /Bulk is empty now/.test(app.sheet()), 'it is empty');
    app.tap('sheet-close');
    app.openSettings();
    await choose(app, 'bulk-backup.zip', file);
    app.tap('add-import');
    await app.until(() => /Your log is back/.test(app.sheet()), 'the file is added');
    await app.settle(400);
    assert.equal(copyOn(phone, 'kept').ok, stays, 'a copy with something new has to wait, and only that one');
    assert.equal(copyOn(phone, 'latest').workouts, 1, 'the log as it is now has its own copy');
    assert.deepEqual(loadsOf(await rowsOf(phone, 'sets')), [40]);
    app.tap('sheet-close');
    app.goTo('train');
    assert.equal(/older copy/.test(app.screen()), stays);
    await app.close();
  }
});

test('a picture that was in no copy comes back with the zip that has it', async () => {
  // There is no room for pictures in the second copy. The app says where one
  // may still be, so bringing that in has to do it.
  const { phone, app: before } = await newPhone();
  await before.close();
  const db = await openDatabase({ indexedDB: phone.indexedDB });
  const picture = new Uint8Array(3000).fill(7);
  await put(db, 'media', { dateISO: '2031-02-03', kind: 'photo', mimeType: 'image/jpeg', imageBytes: picture, thumbBytes: picture.slice(0, 500) });
  db.close();

  const now = await openApp(phone, { at: '2031-02-04T18:00:00' });
  await train(now);
  now.openSettings();
  now.tap('open-export');
  now.tap('do-export');
  await now.until(() => /Exported/.test(now.sheet()), 'the zip with the picture');
  const zip = await bytesOf(phone.downloads.at(-1));
  await putAway(now);

  phone.indexedDB.evict('bulk');
  const app = await openApp(phone, { at: '2031-02-05T18:00:00' });
  assert.match(app.screen(), /The picture of 1 photo is not in it\./);
  app.tap('copy-put-back');
  await app.until(() => /The picture of 1 photo was not in the copy\./.test(app.sheet()), 'the log is back without it');
  app.tap('sheet-close');
  assert.equal((await rowsOf(phone, 'media'))[0].photoLeftOut, true);

  app.openSettings();
  await choose(app, 'bulk-export.zip', zip);
  assert.match(app.sheet(), /There are no new workouts or weigh-ins in the backup\. The picture of 1 photo will be back\./);
  app.tap('add-import');
  await app.until(() => /Added to your log The picture of 1 photo is back\./.test(app.sheet()), 'the zip is brought in');
  const [photo, ...more] = await rowsOf(phone, 'media');
  assert.deepEqual([more.length, photo.photoLeftOut, [...photo.imageBytes]], [0, undefined, [...picture]]);
  await app.close();
});

test('a photo that comes without its picture is announced, from the older copy and from a file', async () => {
  // The sheet promised "and 1 photo too", and in Body he found a grey box.
  const { phone, app: before } = await newPhone();
  await before.close();
  const db = await openDatabase({ indexedDB: phone.indexedDB });
  await put(db, 'media', { dateISO: '2031-02-03', kind: 'photo', mimeType: 'image/jpeg', imageBytes: new Uint8Array(900), thumbBytes: new Uint8Array(90) });
  db.close();
  const now = await openApp(phone, { at: '2031-02-04T18:00:00' });
  await train(now);
  const file = await bytesOf(phone.downloads.at(-1));
  await putAway(now);
  phone.indexedDB.evict('bulk');

  const app = await openApp(phone, { at: '2031-02-05T18:00:00' });
  app.tap('start-empty');
  await app.until(() => /Bulk is empty now/.test(app.sheet()), 'it starts empty');
  app.tap('sheet-close');
  app.tap('older-copy-add');
  await app.until(() => app.sheet(), 'what adding will do');
  assert.match(app.sheet(), /^Restore that copy\? .*1 photo too\..*The picture of 1 photo is not in the copy\./);
  app.tap('add-import');
  await app.until(() => /Your log is back/.test(app.sheet()), 'it is back');
  assert.match(app.sheet(), /The picture of 1 photo was not in the copy\./);
  await app.close();

  const { app: other } = await newPhone();
  other.openSettings();
  await choose(other, 'bulk-backup.zip', file);
  assert.match(other.sheet(), /The picture of 1 photo is not in the backup\./);
  await other.close();
});

test('a copy that cannot be read is said to be there, not passed over', async () => {
  const { phone, app: before } = await newPhone();
  await train(before);
  await putAway(before);
  phone.localStorage.setItem(COPY_KEYS.a, phone.localStorage.getItem(COPY_KEYS.a).slice(0, -40));
  phone.indexedDB.evict('bulk');

  const app = await openApp(phone);
  assert.match(app.screen(), /^Your log is gone from this phone.*The second copy is damaged and cannot be read\. Restore from a file Start empty/);
  await app.close();
  const view = textOf(questionView({ question: { kind: 'unreadable', message: 'It is <broken>.' } }));
  assert.match(view, /It is <broken>\./);
});

/* ═══════════════════════════════════════════════════════════════════════
   The log goes while the app is open
   ═══════════════════════════════════════════════════════════════════════ */

test('a log deleted under the open app is noticed, and the running workout is not lost', async () => {
  // In a test Chrome did this while the app was open. The page went on showing
  // everything from memory, and every set after that went nowhere.
  const { phone, app } = await newPhone();
  await train(app, 40);
  await logSet(app, 50, '0:0');
  await logSet(app, 52.5, '1:0');
  app.type('note', 'left shoulder a bit stiff');
  await app.settle();

  phone.indexedDB.evict('bulk');
  await app.until(() => /^Your log is gone/.test(app.screen()), 'it is noticed');
  assert.match(app.screen(), /I kept a second copy: 2 workouts\. The workout you were doing is in it too\./);
  assert.ok(writesAreBlocked());
  assert.deepEqual(await rowsOf(phone, 'sessionLogs'), [], 'it carried on as if nothing had happened');

  // Closed now, it is still all there.
  await app.until(() => readCopy(phone.localStorage).snapshot?.data.sets.length === 3, 'the copy has the last set');

  app.tap('copy-put-back');
  await app.until(() => /Your log is back/.test(app.sheet()), 'the log is back');
  assert.match(app.sheet(), /2 workouts\. Workout \w+ is open again\./);
  app.tap('sheet-close');

  // And goes on where it was: the same workout, not a second one.
  await logSet(app, 55, '1:1');
  const [, open] = await rowsOf(phone, 'sessionLogs');
  const sets = await rowsOf(phone, 'sets');
  assert.equal((await rowsOf(phone, 'sessionLogs')).length, 2);
  assert.equal(open.endedAt ?? null, null);
  assert.equal(open.note, 'left shoulder a bit stiff');
  assert.equal(sets.filter((set) => set.sessionLogId === open.id).length, 3);
  assert.equal(await settingOf(phone, 'activeSessionLogId'), open.id);
  await finish(app);
  await app.close();
});

test('emptying the bin does not delete a copy that still waits for his answer', async () => {
  // Lost twice, and both times he took a file and not the copy. So two copies
  // wait, one of them in the place of the latest. Then he deletes the only workout
  // and empties the bin: the log is empty as he wants it, and the copy of "this
  // log" went with it. It was the only place that had the weigh-in.
  const { phone, app: before } = await newPhone();
  await train(before, 40);
  const file = await bytesOf(phone.downloads.at(-1));
  await train(before, 41);
  await putAway(before);
  const takeTheFile = async () => {
    phone.indexedDB.evict('bulk');
    const app = await openApp(phone);
    await choose(app, 'bulk-backup.zip', file);
    app.tap('add-import');
    await app.until(() => /Your log is back/.test(app.sheet()), 'the file is restored');
    app.tap('sheet-close');
    return app;
  };
  const second = await takeTheFile();
  await weighIn(second, 90);
  await putAway(second);
  const app = await takeTheFile();
  assert.deepEqual([copyOn(phone, 'kept').workouts, copyOn(phone, 'latest').weighIns], [2, 1], 'two copies wait');

  app.goTo('log');
  app.tap('history-open', { key: 'session:1' });
  app.tap('history-delete');
  app.tap('history-delete-confirm');
  await app.until(async () => (await rowsOf(phone, 'sessionLogs'))[0].deletedAtISO && !app.sheet(), 'the workout is in the bin');
  app.openSettings();
  app.tap('empty-bin');
  app.tap('empty-bin-confirm');
  await app.until(() => /Bin emptied/.test(app.sheet()), 'the bin is empty');
  assert.deepEqual(await rowsOf(phone, 'sessionLogs'), []);
  assert.deepEqual([copyOn(phone, 'kept').workouts, copyOn(phone, 'latest').weighIns], [2, 1], 'the weigh-in is nowhere any more');
  await app.close();
});

test('an exercise he added a moment before the loss comes back with its name', async () => {
  // The copy was from before he added it. "Put it back" ended in a script error,
  // and after that Bulk did not start any more: his log was there, out of reach.
  const { phone, app } = await newPhone();
  await train(app, 40);
  await app.settle(400);
  app.tap('toggle-ex', { si: '0' });
  app.tap('open-swap', { si: '0' });
  app.tap('open-custom-exercise');
  app.type('cx-name', 'Garage Press');
  app.tap('save-custom-exercise');
  await app.until(async () => (await settingOf(phone, 'customExercises'))?.length === 1 && !app.sheet(), 'it is his exercise');
  await logSet(app, 62.5);

  phone.indexedDB.evict('bulk');
  await app.until(() => app.has('copy-put-back'), 'the question');
  app.tap('copy-put-back');
  await app.until(() => /Your log is back/.test(app.sheet()), 'the log is back');
  app.tap('sheet-close');
  assert.match(app.screen(), /Garage Press/);
  assert.deepEqual((await settingOf(phone, 'customExercises')).map(({ name }) => name), ['Garage Press']);
  await app.close();

  // A log that has lost the name already, from a copy of before this repair. The
  // exercise gets the name that its id was made from.
  phone.indexedDB.databases.get('bulk').stores.get('settings').records.delete('customExercises');
  const next = await openApp(phone);
  assert.doesNotMatch(next.screen(), /Could not start/);
  assert.match(next.screen(), /garage press/i);
  await logSet(next, 65, '1:0');
  await next.close();
});

test('a workout he had just deleted stays deleted, with its sets', async () => {
  // The copy is a few seconds behind. After "Put it back" the workout was in the
  // bin and its set still counted in the charts. With the bin emptied as well, all
  // of it was in the log again.
  for (const emptied of [false, true]) {
    const { phone, app } = await newPhone();
    await train(app, 40);
    await train(app, 50);
    await app.settle(400);
    app.goTo('log');
    app.tap('history-open', { key: 'session:1' });
    app.tap('history-delete');
    app.tap('history-delete-confirm');
    await app.until(async () => (await rowsOf(phone, 'sessionLogs'))[0].deletedAtISO && !app.sheet(), 'the first workout is in the bin');
    if (emptied) {
      app.openSettings();
      app.tap('empty-bin');
      app.tap('empty-bin-confirm');
      await app.until(() => /Bin emptied/.test(app.sheet()), 'the bin is empty');
    }
    phone.indexedDB.evict('bulk');
    await app.until(() => app.has('copy-put-back'), 'the question');
    app.tap('copy-put-back');
    await app.until(() => /Your log is back/.test(app.sheet()), 'the log is back');
    const { sessionLogs: logs, sets } = await everything(phone);
    assert.deepEqual(logs.filter((log) => !log.deletedAtISO).map((log) => log.id), [2], `the deleted workout is back (bin emptied: ${emptied})`);
    assert.deepEqual(loadsOf(sets.filter((set) => !set.deletedAtISO)), [50], `its set counts (bin emptied: ${emptied})`);
    await app.close();
  }
});

test('pictures that only the open page has are named before he starts empty', async () => {
  // They are in no copy. "If you start empty, the copy stays on this phone" was all
  // that he read, and then they were gone.
  const { phone, app: before } = await newPhone();
  await train(before, 40);
  await putAway(before);
  const db = await openDatabase({ indexedDB: phone.indexedDB });
  for (const day of ['2031-02-03', '2031-02-04']) {
    await put(db, 'media', { dateISO: day, kind: 'photo', mimeType: 'image/jpeg', imageBytes: new Uint8Array(900).fill(5), thumbBytes: new Uint8Array(90) });
  }
  db.close();

  const app = await openApp(phone);
  phone.indexedDB.evict('bulk');
  await app.until(() => app.has('copy-put-back'), 'the question');
  assert.match(app.screen(), /The pictures of 2 photos come back only with "Put it back"\. Put it back/);
  app.tap('copy-put-back');
  await app.until(() => /Your log is back/.test(app.sheet()), 'the log is back');
  assert.deepEqual((await rowsOf(phone, 'media')).map((photo) => photo.imageBytes.length), [900, 900]);
  await app.close();

  // From the copy alone there is no such promise.
  phone.indexedDB.evict('bulk');
  const next = await openApp(phone);
  assert.match(next.screen(), /The pictures of 2 photos are not in it\./);
  assert.doesNotMatch(next.screen(), /come back only/);
  await next.close();
});

test('a set he was typing is said to be waiting, and it is', async () => {
  // The question came over the open sheet and the numbers were gone without a word.
  const { phone, app } = await newPhone();
  await logSet(app, 50);
  app.tap('open-step', { si: '0', i: '1' });
  app.type('field-load', 57.5);
  phone.indexedDB.evict('bulk');
  await app.until(() => /^Your log is gone/.test(app.screen()), 'the question');
  assert.match(app.screen(), /The set you were typing is not saved yet\. Put the log back, then open that set again\./);
  app.tap('copy-put-back');
  await app.until(() => /Your log is back/.test(app.sheet()), 'the log is back');
  app.tap('sheet-close');
  if (!app.has('open-step', { si: '0', i: '1' })) app.tap('toggle-ex', { si: '0' });
  app.tap('open-step', { si: '0', i: '1' });
  assert.equal(app.page.document.getElementById('field-load')?.value ?? /data-act-input="field-load"[^>]*value="([^"]*)"|value="([^"]*)"[^>]*data-act-input="field-load"/.exec(app.html())?.slice(1).find(Boolean), '57.5');
  await app.close();
});

test('a log put back the next morning does not store the weigh-in under yesterday', async () => {
  // The page had been open all night. "Put it back" kept the form he had not
  // finished, and with it yesterday's date.
  const { phone, app } = await newPhone({ at: '2031-10-06T20:00:00' });
  await train(app, 40);
  app.goTo('body');
  app.type('sleepHours', '6');
  app.leave();
  app.pass(11);
  phone.indexedDB.evict('bulk');
  app.comeBack();
  await app.until(() => app.has('copy-put-back'), 'the question');
  app.tap('copy-put-back');
  await app.until(() => /Your log is back/.test(app.sheet()), 'the log is back');
  app.tap('sheet-close');
  await weighIn(app, 83.9);
  assert.deepEqual((await rowsOf(phone, 'daily')).map((row) => row.dateISO), ['2031-10-07']);
  await app.close();

  // On the same day, what he had typed is still there.
  const { phone: other, app: today } = await newPhone({ at: '2031-10-06T20:00:00' });
  await train(today, 40);
  today.goTo('body');
  today.type('sleepHours', '6');
  other.indexedDB.evict('bulk');
  await today.until(() => today.has('copy-put-back'), 'the question');
  today.tap('copy-put-back');
  await today.until(() => /Your log is back/.test(today.sheet()), 'the log is back');
  today.tap('sheet-close');
  await weighIn(today, 83.9);
  assert.deepEqual((await rowsOf(other, 'daily')).map((row) => row.sleepHours), [6], 'what he had typed is lost');
  await today.close();
});

test('"Start empty" does nothing when another open page has put the log back', async () => {
  // "Bulk is empty now", over his whole log. Then Train offered the same log as an
  // older copy.
  const { phone, app } = await newPhone();
  await train(app, 40);
  await app.settle(400);
  const rows = await everything(phone);
  phone.indexedDB.evict('bulk');
  await app.until(() => app.has('start-empty'), 'the question');
  // The other page has its own lock, so what it writes goes past this one's.
  const { stores } = phone.indexedDB.databases.get('bulk');
  for (const store of ALL_STORES) for (const row of rows[store]) stores.get(store).records.set(row.id ?? row.key ?? row.exerciseId, row);

  app.tap('start-empty');
  await app.until(() => app.sheet(), 'an answer');
  assert.match(app.sheet(), /^Your log is back Another open page of Bulk put it back\. Nothing was emptied\. You are in rotation 1 of FOPIP\. Done$/);
  app.tap('sheet-close');
  app.goTo('train');
  assert.match(app.screen(), /session 2 of 6/);
  assert.equal(copyOn(phone, 'kept').ok, false, 'the same log, called an older copy');
  assert.equal(await settingOf(phone, 'startedFreshISO'), rows.settings.find((row) => row.key === 'startedFreshISO')?.value);
  await app.close();
});

test('the app closed at that moment asks at the next start, with the open workout in it', async () => {
  const { phone, app } = await newPhone();
  await logSet(app, 50);
  phone.indexedDB.evict('bulk');
  await app.until(() => copyOn(phone).ok && /^Your log is gone/.test(app.screen()), 'it is noticed and copied');
  await app.close();

  const next = await openApp(phone);
  assert.match(next.screen(), /1 workout, last saved .*The workout you were doing is in it too\./);
  next.tap('copy-put-back');
  await next.until(() => /Workout D is open again/.test(next.sheet()), 'the workout goes on');
  assert.equal(await settingOf(phone, 'activeSessionLogId'), 1);
  await next.close();
});

test('a tap that could not be saved is not passed over in silence', async () => {
  // The first thing to notice can be the set he is logging.
  const { phone, app } = await newPhone();
  await logSet(app, 50);
  phone.indexedDB.evict('bulk', { quietly: true });
  tapSet(app, 50, '0:1');
  await app.until(() => /^Your log is gone/.test(app.screen()), 'the refused set is what tells');
  await app.until(() => /The last thing you tapped was not saved\. Put the log back, then do it again\./.test(app.screen()), 'he is told');
  assert.equal(app.sheet(), '', 'a second message on top of the question');
  await app.close();
});

test('coming back to the app is when it looks, and a closed connection alone is not a loss', async () => {
  const { phone, app } = await newPhone();
  await train(app);
  // The connection is closed and the log is still there.
  for (const db of phone.indexedDB.connections) db.closed = true;
  app.leave();
  app.comeBack();
  await app.settle();
  assert.ok(app.has('tick'), 'asked about a log that is there');
  await logSet(app, 50);

  phone.indexedDB.evict('bulk', { quietly: true });
  app.leave();
  app.comeBack();
  await app.until(() => /^Your log is gone/.test(app.screen()), 'it looks when he comes back');
  await app.close();
});

test('start empty with no room for a copy waits until he has seen the file with his log', async () => {
  // The page is then the only place where the log is, and "start empty" must
  // not be what ends it. It made a file and emptied the app in one tap, and with
  // downloads not allowed that was the end of his log.
  const { phone, app } = await newPhone();
  await train(app);
  await app.settle();
  for (const key of Object.values(COPY_KEYS)) phone.localStorage.removeItem(key);
  phone.localStorage.room = 200;
  phone.indexedDB.evict('bulk');
  await app.until(() => /Do not close Bulk before you put it back/.test(app.screen()), 'it says so');
  assert.ok(!app.has('pick-import'));

  phone.downloads.length = 0;
  app.tap('start-empty');
  await app.until(() => /^First, look in your downloads/.test(app.sheet()), 'he gets a file');
  assert.equal(parseImport(await bytesOf(phone.downloads[0])).data.sessionLogs.length, 1);
  assert.ok(app.sheet().includes(phone.downloads[0].name));
  await app.settle();
  assert.equal(await settingOf(phone, 'startedFreshISO'), undefined, 'it is empty before he has looked');

  // The file is not there, so he goes back, and the log is still to be had.
  app.tap('sheet-close');
  assert.match(app.screen(), /^Your log is gone from this phone/);
  app.tap('copy-put-back');
  await app.until(() => /Your log is back/.test(app.sheet()), 'the log is back');
  assert.equal((await rowsOf(phone, 'sessionLogs')).length, 1);
  await app.close();
});

test('start empty is done when he says that the file is there, and names no copy that does not exist', async () => {
  // Where the browser keeps no second copy at all, "The copy is still on this
  // phone" was said about nothing.
  for (const blocked of [false, true]) {
    const phone = Object.assign(createPhone(), { keeps: true });
    if (blocked) phone.localStorage = null;
    const app = await openApp(phone);
    app.tap('new-here');
    await app.until(() => app.has('tick'), 'the app opens');
    await train(app);
    await app.settle();
    app.openSettings();
    if (blocked) assert.doesNotMatch(app.screen(), /older copy/);
    if (!blocked) {
      for (const key of Object.values(COPY_KEYS)) phone.localStorage.removeItem(key);
      phone.localStorage.room = 200;
    }
    phone.indexedDB.evict('bulk');
    await app.until(() => app.has('start-empty') && /There is no second copy/.test(app.screen()), 'the question');
    app.tap('start-empty');
    await app.until(() => app.has('start-empty-now'), 'the file');
    app.tap('start-empty-now');
    await app.until(() => /^Bulk is empty now Done$/.test(app.sheet()), 'it is empty');
    app.tap('sheet-close');
    app.goTo('train');
    assert.ok(app.has('tick'));
    assert.ok(await settingOf(phone, 'startedFreshISO'));
    await app.close();
  }
});

test('on a full phone "Put it back" says what to do, and the copy stays', async () => {
  // The lack of room that makes Chrome delete a log also keeps it from being put
  // back. He read "QuotaExceededError", with advice to go to a screen that is not
  // there, and the next button on the page was "Start empty".
  const { phone, app: before } = await newPhone();
  await train(before);
  const file = await bytesOf(phone.downloads.at(-1));
  await putAway(before);
  phone.indexedDB.evict('bulk');
  const app = await openApp(phone);
  phone.indexedDB.full = true;

  const said = 'Your phone is full Delete some videos or photos, then try again. Do not close Bulk before that. The copy of your log is still here. Close';
  app.tap('copy-put-back');
  await app.until(() => app.sheet(), 'he is told');
  assert.equal(app.sheet(), said);
  app.tap('sheet-close');
  await choose(app, 'bulk-backup.zip', file);
  app.tap('add-import');
  await app.until(() => app.sheet() === said, 'a file says the same');
  app.tap('sheet-close');
  // A "Start empty" that failed used to have set the copy aside already, and
  // Train then called it an older one.
  app.tap('start-empty');
  await app.until(() => app.sheet() === said, 'and so does "Start empty"');
  app.tap('sheet-close');
  assert.match(app.screen(), /^Your log is gone from this phone/);
  assert.deepEqual([copyOn(phone, 'latest').workouts, copyOn(phone, 'kept').ok], [1, false]);

  phone.indexedDB.full = false;
  app.tap('copy-put-back');
  await app.until(() => /Your log is back/.test(app.sheet()), 'with room again it works');
  app.tap('sheet-close');
  assert.doesNotMatch(app.screen(), /older copy/);

  // The same for a set: no word that he cannot do anything with.
  phone.indexedDB.full = true;
  tapSet(app, 50, '0:0');
  await app.until(() => /^Your phone is full/.test(app.sheet()), 'the set');
  assert.equal(app.sheet(), 'Your phone is full That was not saved. Delete some videos or photos, then try again. Close');
  await app.close();
});

test('with not one byte free he hears that the phone is full, and not to close Bulk', async () => {
  // Seen on a real full disk. A set was answered with "Transaction failed" and the
  // next one with "Close Bulk completely and open it again". Opened again on a
  // full phone, Chrome can throw the second copy away as well.
  const { phone, app } = await newPhone();
  await train(app, 40);
  await logSet(app, 50, '1:0');
  await app.settle(400);
  phone.indexedDB.noSpace = true;
  const said = 'Your phone is full That was not saved. Delete some videos or photos, then try again. Do not close Bulk before that. Close';
  for (const load of [51, 52]) {
    tapSet(app, load, '1:1');
    await app.until(() => /not saved|did not save/i.test(app.sheet()), 'an answer');
    await app.until(() => app.sheet() === said, `the answer to ${load}`);
    app.tap('sheet-close');
  }
  phone.indexedDB.noSpace = false;
  await app.until(async () => {
    app.leave();
    app.comeBack();
    await app.settle(50);
    return !phone.indexedDB.connections.at(-1).closed;
  }, 'with room again it finds the log');
  await logSet(app, 53, '1:1');
  assert.deepEqual(loadsOf(await rowsOf(phone, 'sets')), [40, 50, 53]);

  // The same when the log is gone as well: no question can be asked then, because
  // the empty log cannot be opened to see that it is empty.
  await app.settle(400);
  phone.indexedDB.evict('bulk');
  phone.indexedDB.noSpace = true;
  await app.settle(100);
  tapSet(app, 54, '1:2');
  await app.until(() => app.sheet() === said, 'the same words');
  app.tap('sheet-close');
  phone.indexedDB.noSpace = false;
  app.leave();
  app.comeBack();
  await app.until(() => app.has('copy-put-back'), 'with room, the question');
  // In the middle of a save Chrome can also give no reason at all.
  phone.indexedDB.noSpace = 'no reason';
  app.tap('copy-put-back');
  await app.until(() => app.sheet(), 'an answer');
  assert.equal(app.sheet(), 'Your phone is full Delete some videos or photos, then try again. Do not close Bulk before that. The copy of your log is still here. Close');

  // Room for what is there and none for a new database is the same to him. Chrome
  // says "aborted" then, and he was told to close Bulk.
  phone.indexedDB.noSpace = false;
  app.tap('sheet-close');
  app.tap('copy-put-back');
  await app.until(() => /is back/.test(app.sheet()), 'the log is back');
  app.tap('sheet-close');
  await app.settle(400);
  phone.indexedDB.full = true;
  phone.indexedDB.evict('bulk');
  await app.settle(100);
  tapSet(app, 55, '1:2');
  await app.until(() => app.sheet() === said, 'the same words for a phone that is only nearly full');
  app.tap('sheet-close');
  phone.indexedDB.full = false;
  app.leave();
  app.comeBack();
  await app.until(() => app.has('copy-put-back'), 'with room, the question again');
  await app.close();
});

test('when Chrome does not open the log, room on the phone comes before closing Bulk', async () => {
  // "Close Bulk completely and open it again. Your data has not been touched." The
  // log was gone, and closing and opening is what lost the second copy, in one of
  // three tries on a real full disk.
  const { phone, app: before } = await newPhone();
  await train(before, 40);
  await putAway(before);
  phone.indexedDB.noSpace = true;
  const app = await openApp(phone);
  assert.match(
    app.screen(),
    /^Could not start Chrome could not open your log\. If your phone is full, first delete some videos or photos\. Then close Bulk completely and open it again\. Bulk also has a second copy of your log: 1 workout, last saved .*\. To be safe, save it as a file before you close Bulk\. Save the second copy as a file$/
  );
  await app.close();
});

/* ═══════════════════════════════════════════════════════════════════════
   The offline worker
   ═══════════════════════════════════════════════════════════════════════ */

test('Chrome deletes the offline worker with the log, and the page that still has the last sets stays', async () => {
  // The page was told that its worker had changed, and loaded itself again. The
  // sets since the last copy were only in that page. In a real clean-up a set
  // came back with its old numbers, and without a signal there was no app left.
  const phone = Object.assign(createPhone(), { keeps: true, hasWorker: true });
  const app = await openApp(phone, { search: '?sw=1' });
  app.tap('new-here');
  await app.until(() => app.has('tick'), 'the app opens');
  // No copy of anything, so what comes back comes from the page.
  phone.localStorage.room = 0;
  await logSet(app, 50);
  await logSet(app, 52.5, '0:1');
  const { workers } = app.page;
  assert.equal(workers.registered, 1);

  phone.indexedDB.evict('bulk');
  workers.evict();
  await app.until(() => /^Your log is gone/.test(app.screen()), 'it is noticed');
  assert.ok(!app.page.reloaded, 'the only page with the log in it was loaded again');
  assert.equal(workers.registered, 2, 'without a worker the next start needs a signal');
  workers.takeOver();
  assert.ok(!app.page.reloaded, 'the worker is back, and the log is not yet');

  app.tap('copy-put-back');
  await app.until(() => /Your log is back/.test(app.sheet()), 'the log is back');
  assert.deepEqual(loadsOf(await rowsOf(phone, 'sets')), [50, 52.5]);
  await app.close();
});

test('without a signal at that moment, the offline worker is put back later', async () => {
  // It tried once, in a gym with a bad signal, and never again while Bulk was
  // open. The next start without a signal ended on Chrome's own error page.
  const phone = Object.assign(createPhone(), { keeps: true, hasWorker: true });
  const app = await openApp(phone, { search: '?sw=1' });
  const { workers } = app.page;
  app.tap('new-here');
  await app.until(() => app.has('tick'), 'the app opens');
  workers.evict();
  assert.equal(workers.registered, 2, 'tried at once');
  app.online();
  assert.equal(workers.registered, 3, 'the signal is back and nobody tries');
  app.leave();
  assert.equal(workers.registered, 3, 'tried while nobody is there');
  app.comeBack();
  assert.equal(workers.registered, 4, 'he is back and nobody tries');
  workers.takeOver();
  app.online();
  app.leave();
  app.comeBack();
  assert.equal(workers.registered, 4, 'tried again although it is there');
  await app.close();
});

test('"Update now" also works when the new version has taken over already', async () => {
  // It did so while his log was gone, and then the page is not loaded again. The
  // box "Update ready" stayed, and every tap on it did nothing.
  const phone = Object.assign(createPhone(), { keeps: true, hasWorker: true, newerBuild: true });
  const app = await openApp(phone, { search: '?sw=1' });
  app.tap('new-here');
  await app.until(() => app.has('tick'), 'the app opens');
  await train(app, 50);
  phone.indexedDB.evict('bulk');
  await app.until(() => app.has('copy-put-back'), 'the question');
  app.page.workers.takeOver();
  app.tap('copy-put-back');
  await app.until(() => /Your log is back/.test(app.sheet()), 'the log is back');
  app.tap('sheet-close');
  assert.ok(!app.page.reloaded);
  app.tap('apply-update');
  await app.until(() => app.page.reloaded, 'the new version');
  await app.close();
});

test('the page is loaded again for a newer build, and for nothing else', async () => {
  // The first worker after a new start took the page over a few seconds in, and
  // whatever was open closed: "Your log is back", or a set he was typing.
  const phone = Object.assign(createPhone(), { keeps: true });
  const app = await openApp(phone, { search: '?sw=1' });
  app.page.workers.takeOver();
  assert.ok(!app.page.reloaded, 'the first worker has the same files as the page');
  app.page.workers.takeOver();
  assert.ok(!app.page.reloaded, 'loaded again in the middle of the question');
  app.tap('new-here');
  await app.until(() => app.has('tick'), 'the app opens');
  app.page.workers.takeOver();
  assert.equal(app.page.reloaded, true, 'an update that never arrives');
  await app.close();

  const next = await openApp(Object.assign(createPhone(), { keeps: true }), { search: '?sw=1' });
  next.tap('new-here');
  await next.until(() => next.has('tick'), 'the app opens');
  next.page.workers.takeOver();
  assert.ok(!next.page.reloaded, 'loaded again for the first worker, under the set he was typing');
  await next.close();
});

/* ═══════════════════════════════════════════════════════════════════════
   The second copy
   ═══════════════════════════════════════════════════════════════════════ */

test('every kind of change reaches the second copy, and a burst of them makes one', async () => {
  // It hangs on the one door all writes go through. A list of places that call
  // it would be missing the next one.
  const { phone, app } = await newPhone();
  await logSet(app, 50);
  await app.until(() => copyOn(phone).counts?.sets === 1, 'a set');
  await app.settle(400);

  const before = phone.localStorage.writes;
  for (let n = 0; n < 12; n++) app.type('note', 'word '.repeat(n + 1));
  await app.until(() => readCopy(phone.localStorage).snapshot.data.sessionLogs[0].note?.length === 60, 'a note being typed');
  await app.settle(400);
  const written = phone.localStorage.writes - before;
  assert.ok(written >= 1 && written <= 3, `${written} copies for twelve letters`);

  app.openSettings();
  app.tap('unit', { id: 'lb' });
  await app.until(() => readCopy(phone.localStorage).snapshot.data.settings.some((row) => row.key === 'unit' && row.value === 'lb'), 'a setting');
  await app.close();
});

test('the last set is in the second copy the moment he leaves the app', async () => {
  // The copy waits for a pause of three seconds. Android can stop or end a page
  // that is not on the screen before that.
  const { phone, app } = await newPhone();
  await logSet(app, 40);
  await app.settle(400);
  await logSet(app, 50, '0:1');
  app.leave({ andStop: true });
  await app.until(() => copyOn(phone).counts?.sets === 2, 'the copy when he leaves');
  app.comeBack();
  await app.settle();
  await logSet(app, 60, '1:0');
  await app.close();
  assert.equal(copyOn(phone).counts?.sets, 3, 'the copy when the page goes');
});

test('a storage that is full never stops a set from being saved', async () => {
  const { phone, app } = await newPhone();
  phone.localStorage.room = 0;
  await logSet(app, 50);
  app.leave();
  await app.settle();
  app.comeBack();
  await logSet(app, 50, '0:1');
  assert.equal(app.sheet(), '');
  app.openSettings();
  assert.match(app.screen(), /There is no room for the second copy\. Your log is fine\./);
  await app.close();
});

test('erasing everything takes both copies with it, and is not asked about afterwards', async () => {
  // Otherwise the next start would offer to bring back what he erased.
  const { phone, app: before } = await newPhone();
  await train(before);
  await putAway(before);
  await keepCopy(phone.localStorage);

  const app = await openApp(phone);
  await app.until(() => copyOn(phone, 'latest').ok && copyOn(phone, 'kept').ok, 'two copies');
  app.openSettings();
  app.tap('erase');
  assert.match(app.sheet(), /and so is every copy that Bulk keeps on this phone\. Files you saved or sent stay where they are\./);
  app.type('erase-confirm', 'ERASE');
  app.tap('erase-confirm');
  await app.until(async () => !app.sheet() && !(await rowsOf(phone, 'sessionLogs')).length, 'everything is gone');
  await app.settle(400);
  assert.deepEqual(Object.values(COPY_KEYS).filter((key) => phone.localStorage.getItem(key)), []);
  await app.close();

  const next = await openApp(phone);
  assert.ok(next.has('tick'), next.screen().slice(0, 200));
  await next.close();
});

test('a second open page does not bring back what he erased', async () => {
  // It found the log empty, said that Chrome had probably deleted it, and wrote
  // its own log into the second copy. One tap, and what he had erased was back.
  const { phone, app } = await newPhone();
  await train(app, 40);
  await app.until(() => copyOn(phone).ok, 'the copy');
  assert.match(app.screen(), /session 2 of 6/);

  // The other page erases: everything and both copies, with the reason in it.
  const other = await openDatabase({ indexedDB: phone.indexedDB });
  await withTransaction(other, [...ALL_STORES], 'readwrite', async (stores) => {
    for (const store of stores) await request(store.clear());
    await request(stores[ALL_STORES.indexOf('settings')].put({ key: 'startedFreshISO', value: new Date().toISOString() }));
  });
  for (const key of Object.values(COPY_KEYS)) phone.localStorage.removeItem(key);
  other.close();

  app.leave();
  app.comeBack();
  await app.until(() => /session 1 of 6/.test(app.screen()), 'this page is empty too');
  assert.equal(app.sheet(), '');
  assert.equal(writesAreBlocked(), null);
  await app.settle(400);
  for (const slot of ['latest', 'kept']) assert.ok(!copyOn(phone, slot).workouts, `the erased workout is in the ${slot} copy`);
  await logSet(app, 50);
  assert.equal((await rowsOf(phone, 'sessionLogs')).length, 1);
  await app.close();

  const next = await openApp(phone);
  assert.doesNotMatch(next.screen(), /older copy|is gone/);
  await next.close();
});

test('the log is never empty without the reason beside it, also not for a moment', async () => {
  // The other page can look at any time. The erase wrote the reason a moment
  // after the log was gone.
  const { phone, app } = await newPhone();
  await train(app);
  const found = [];
  const stop = onCommit(() => {
    const { stores } = phone.indexedDB.databases.get('bulk');
    if (!stores.get('sessionLogs').records.size) found.push(stores.get('settings').records.has('startedFreshISO'));
  });
  try {
    app.openSettings();
    app.tap('erase');
    app.type('erase-confirm', 'ERASE');
    app.tap('erase-confirm');
    await app.until(async () => !app.sheet() && !(await rowsOf(phone, 'sessionLogs')).length, 'everything is gone');
  } finally {
    stop();
  }
  assert.ok(found.length && found.every(Boolean), JSON.stringify(found));
  await app.close();
});

test('emptying the bin does not destroy a set that he has logged again', async () => {
  // He took the tick off and logged that set once more. The bin on the screen was
  // the one from before, so emptying it destroyed the set he had done, with the
  // words "Nothing else was touched", and Train went on showing it.
  const { phone, app } = await newPhone();
  const binned = async () => (await rowsOf(phone, 'sets')).filter((set) => set.deletedAtISO);
  const takeOff = async (i) => {
    app.tap('tick', { si: '0', i });
    await app.until(async () => (await binned()).length === 1, 'the set is in the bin');
    await app.settle();
  };
  await logSet(app, 40);
  await logSet(app, 42, '0:1');
  await takeOff('1');
  tapSet(app, 41, '0:1');
  await app.until(async () => !(await binned()).length && !app.sheet(), 'it is logged again');
  await app.settle();
  app.openSettings();
  assert.match(app.screen(), /Bin empty/);

  // The same when another open page has taken something out of the bin.
  app.goTo('train');
  await takeOff('0');
  const [set] = await binned();
  phone.indexedDB.databases.get('bulk').stores.get('sets').records.set(set.id, { ...set, deletedAtISO: null });
  app.openSettings();
  app.tap('empty-bin');
  app.tap('empty-bin-confirm');
  await app.until(() => /Bin emptied/.test(app.sheet()), 'the bin is empty');
  assert.match(app.sheet(), /0 records destroyed/);
  assert.deepEqual(loadsOf(await rowsOf(phone, 'sets')), [40, 41]);
  await app.close();
});

test('an emptied bin that leaves nothing is not taken for a loss', async () => {
  const { phone, app } = await newPhone();
  await weighIn(app, 84.2);
  app.tap('sheet-close');
  await app.until(() => copyOn(phone).ok, 'the copy');
  app.goTo('log');
  app.tap('history-open');
  app.tap('history-delete');
  app.tap('history-delete-confirm');
  await app.until(async () => (await rowsOf(phone, 'daily'))[0].deletedAtISO && !app.sheet(), 'it is in the bin');
  app.openSettings();
  app.tap('empty-bin');
  app.tap('empty-bin-confirm');
  await app.until(() => /Bin emptied/.test(app.sheet()), 'the bin is empty');
  await app.settle(400);
  await app.close();

  const next = await openApp(phone);
  assert.ok(next.has('tick'), `"Chrome probably did it" about something he did: ${next.screen().slice(0, 160)}`);
  assert.equal(copyOn(phone).ok, false, 'what he destroyed is still in the copy');
  await next.close();
});

test('the demo makes no copies, asks nothing and leaves the real ones alone', async () => {
  const { phone, app: real } = await newPhone();
  await train(real);
  await putAway(real);
  const copies = () => Object.values(COPY_KEYS).map((key) => phone.localStorage.getItem(key));
  const before = copies();
  // A demo that was filled before, so that no pictures have to be drawn.
  const demo = await openDemoDatabase();
  await put(demo, 'sessionLogs', { dateISO: '2031-01-06', sessionId: 'D', startedAt: '2031-01-06T17:00:00.000Z', endedAt: '2031-01-06T18:00:00.000Z' });
  demo.close();
  phone.indexedDB.evict('bulk');
  phone.localStorage.setItem('bulk.demoMode', 'on');

  const app = await openApp(phone);
  assert.ok(app.has('tick'), 'the question about the real log came up in the demo');
  assert.doesNotMatch(app.screen(), /backup file|second copy|may delete/);
  app.openSettings();
  assert.match(app.screen(), /No copies and no backup files are made of the demo/);
  app.leave();
  await app.settle(400);
  app.comeBack();
  await app.settle();
  assert.deepEqual(copies(), before, 'the demo was copied over the real log');
  assert.ok(writesAreBlocked(), 'the demo can be written to');
  assert.equal(phone.indexedDB.databases.has('bulk'), false, 'the demo opened the real log');
  await app.close();

  phone.localStorage.removeItem('bulk.demoMode');
  const back = await openApp(phone);
  assert.match(back.screen(), /^Your log is gone from this phone/);
  await back.close();
});
