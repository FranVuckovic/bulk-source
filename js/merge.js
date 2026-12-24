/**
 * merge.js — two logs made into one, with nothing lost from either.
 *
 * The whole database can vanish from a phone. Whoever trains on in what looks
 * like a new app is left with two logs that both matter: a file with months in
 * it, and a phone with the last week. An import could replace one with the
 * other, or write the file's rows over the phone's by `id`. Both databases have
 * counted from 1, so that second way puts old workouts in the place of new ones.
 *
 * So an id says nothing here about what a record is. A workout is recognised by
 * the operation that started it, or by the moment it started. A set by its
 * workout and its place in it. A weigh-in by the moment it was saved. What both
 * logs have becomes one record. Everything else is added under an id that is
 * free, and whatever points at it follows.
 *
 * THE RULES
 *
 *   Nothing is dropped. A record only one side has is added, one in the bin
 *   goes to the bin, and one that was emptied out of the bin comes back into
 *   the bin and not into the log.
 *
 *   The same record, changed on both sides: the later change stands, a deletion
 *   included. What had been typed on the other side is kept in the audit log,
 *   where every other edit keeps it.
 *
 *   Two different rotations with the same number: the younger training moves
 *   behind the older, as one piece. It never moves past the plan's last
 *   rotation; whatever does not fit is filed in that one.
 *
 *   Where you are now: the plan you chose on this phone stays, and a phone that
 *   never chose one takes the other side's choice. Each plan stands where it
 *   was trained last.
 *
 *   The answer is the same whichever of the two is on the phone, and adding the
 *   same file again changes nothing.
 *
 * Pure: two snapshots in, one out. No DOM, no storage, no clock. Neither
 * snapshot is changed, and a row that stays as it was is handed back itself.
 */

import { ALL_STORES, DEFAULT_SETTINGS, FORMAT_VERSION, nameOfRecord } from './db.js';
import { DEFAULT_PLAN_ID, cycleSettingKeys, planIdOf } from './plans.js';
import { customExerciseId } from './plan.js';
import { cycleProgress, newCycle } from './cycle.js';

/* ═══════════════════════════════════════════════════════════════════════
   Small tools
   ═══════════════════════════════════════════════════════════════════════ */

/** Milliseconds, so stamps compare whatever their precision. A missing one is "never". */
const at = (iso) => {
  // A day without a time begins at his midnight. Read as London's, a photo that
  // was deleted at 00:25 was deleted before the day it was taken on.
  const time = typeof iso === 'string' ? Date.parse(iso.length === 10 ? `${iso}T00:00` : iso) : NaN;
  return Number.isNaN(time) ? -Infinity : time;
};

const dayOf = (row) => String(row?.localDate || row?.dateISO || '').slice(0, 10) || null;

const isLive = (row) => !row.deletedAtISO;

/**
 * One text per content, whatever order the fields were written in. A field that
 * is missing and one that is null say the same thing: nothing was recorded.
 */
function canonical(value) {
  if (value == null) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (ArrayBuffer.isView(value)) return `bytes:${value.byteLength}`;
  if (Array.isArray(value)) return `[${value.map(canonical).join()}]`;
  const fields = Object.keys(value).filter((field) => value[field] != null).sort();
  return `{${fields.map((field) => `${JSON.stringify(field)}:${canonical(value[field])}`).join()}}`;
}

const same = (x, y) => x === y || canonical(x) === canonical(y);

/** The row with these fields, or the row itself when it already says all of it. */
const withFields = (row, fields) =>
  Object.keys(fields).every((field) => same(row[field], fields[field])) ? row : { ...row, ...fields };

const ID = new Set(['id']);
const without = (row, fields) => Object.fromEntries(Object.entries(row).filter(([field]) => !fields.has(field)));

const pushTo = (map, key, value) => (map.has(key) ? map.get(key).push(value) : map.set(key, [value]));

/* ═══════════════════════════════════════════════════════════════════════
   One log, opened
   ═══════════════════════════════════════════════════════════════════════ */

/** The stores whose keys count up from 1 in every new database. */
const NUMBERED = Object.freeze(['sessionLogs', 'sets', 'daily', 'measurements', 'niggles', 'media', 'maxHistory', 'auditLog']);

/** The audit log names a store by whichever word the code that wrote it used. */
const SUBJECTS = Object.freeze({
  sessionLog: 'sessionLogs', sessionLogs: 'sessionLogs', set: 'sets', sets: 'sets',
  daily: 'daily', measurements: 'measurements', niggles: 'niggles', media: 'media',
});

/** The record an audit entry is about, or null when it is about none with a number. */
function subjectOf(entry) {
  const store = SUBJECTS[entry.entity];
  // Before v2.30 a change of readiness was written with the session's id as the
  // entry's own, and nowhere else. Entries from before v4 name a weigh-in by its
  // date.
  const id = entry.entityId ?? (entry.action === 'readiness' ? entry.id : null);
  return store && typeof id === 'number' ? { store, id } : null;
}

/**
 * An audit entry by when it was written and what was done. Its numbers are left
 * out: an earlier merge may have changed the id it names, or the rotation.
 */
const markOf = ({ atISO, entity, action, field, fields, entityId }) =>
  [atISO, entity, action, field, (fields ?? []).join(), typeof entityId === 'string' ? entityId : ''].map((part) => part ?? '').join('|');

/** What the audit log calls going into the bin and coming out of it. */
const BINNING = Object.freeze(['delete', 'displaced']);
const BIN = Object.freeze([...BINNING, 'restore']);

/** An undone attempt names its set in words. It is the only reference that is prose. */
const ATTEMPT_UNDONE = /^attempt set (\d+) no longer made$/;

function openLog(name, snapshot) {
  const data = snapshot?.data ?? snapshot ?? {};
  return { name, rows: Object.fromEntries(ALL_STORES.map((store) => [store, Array.isArray(data[store]) ? data[store] : []])) };
}

/** Everything looked up more than once, once. */
function indexLog(side) {
  const { rows } = side;
  side.settings = new Map(rows.settings.map((row) => [row.key, row.value]));
  side.byId = Object.fromEntries(NUMBERED.map((store) => [store, new Map(rows[store].map((row) => [row.id, row]))]));
  side.setsOf = new Map();
  for (const set of rows.sets) pushTo(side.setsOf, set.sessionLogId, set);
  side.trail = new Map();
  side.named = new Map();
  for (const entry of rows.auditLog) {
    const subject = subjectOf(entry);
    if (subject) pushTo(side.trail, `${subject.store}:${subject.id}`, entry);
    if (subject && entry.of != null) pushTo(side.named, `${subject.store}:${entry.of}`, entry);
  }
}

/**
 * Is this entry about this record, or about another one that had its number?
 * Those about the bin say so since v2.30. The others say nothing, and their
 * number is taken at its word.
 */
const isAbout = (entry, row) => entry.of == null || entry.of === nameOfRecord(row);

const setsIn = (side, log) => side.setsOf.get(log.id) ?? [];
const trailOf = (side, store, row) => (side.trail.get(`${store}:${row.id}`) ?? []).filter((entry) => isAbout(entry, row));

/** Both logs, opened, with the exercises he added under the same ids on both sides. */
function openPair(current, incoming) {
  const a = openLog('current', current);
  const b = openLog('incoming', incoming);
  const exercises = joinExercises(a, b);
  indexLog(a);
  indexLog(b);
  return { a, b, exercises };
}

/* ═══════════════════════════════════════════════════════════════════════
   The exercises he added
   ═══════════════════════════════════════════════════════════════════════ */

const customsIn = (side) => {
  const value = side.rows.settings.find((row) => row.key === 'customExercises')?.value;
  return Array.isArray(value) ? value.filter(Boolean) : [];
};

const exerciseName = (exercise) => String(exercise.name ?? '').trim().toLowerCase();

/** The same value with every renamed exercise under its new id, however deep it sits. */
function renamed(value, names) {
  if (typeof value === 'string') return names.get(value) ?? value;
  if (!value || typeof value !== 'object' || ArrayBuffer.isView(value)) return value;
  if (Array.isArray(value)) return value.map((item) => renamed(item, names));
  return Object.fromEntries(Object.entries(value).map(([field, item]) => [field, renamed(item, names)]));
}

/**
 * One list of added exercises, by name.
 *
 * The id is made from the name, so two databases can use one id for two
 * exercises, and after an earlier merge two ids for one. The name is what the
 * app itself refuses to have twice. Where an id has to change it is the
 * incoming side's, and its sets, swaps and maxes are renamed before anything is
 * compared, so everything below sees one list.
 */
function joinExercises(a, b) {
  const mine = customsIn(a);
  const theirs = customsIn(b);
  const names = new Map();
  const list = [...mine];
  const taken = new Set([...mine, ...theirs].map((exercise) => exercise.id));

  for (const exercise of theirs) {
    const name = exerciseName(exercise);
    const twin =
      mine.find((other) => other.id === exercise.id && exerciseName(other) === name) ??
      mine.find((other) => name && exerciseName(other) === name);
    if (twin) {
      if (twin.id !== exercise.id) names.set(exercise.id, twin.id);
      // Added on both phones. The later one knows best what it stands in for.
      const [older, newer] = [twin, exercise].sort(
        (x, y) => at(x.addedAtISO) - at(y.addedAtISO) || canonical(without(x, ID)).localeCompare(canonical(without(y, ID)))
      );
      const known = Object.fromEntries(Object.entries(newer).filter(([, value]) => value != null));
      list[mine.indexOf(twin)] = withFields(twin, { ...older, ...known, id: twin.id });
      continue;
    }
    const clash = list.some((other) => other.id === exercise.id);
    const id = clash ? customExerciseId(exercise.name, [...taken]) : exercise.id;
    taken.add(id);
    if (clash) names.set(exercise.id, id);
    list.push(withFields(exercise, { id }));
  }

  if (names.size) {
    for (const store of ['sessionLogs', 'sets', 'media', 'maxes', 'maxHistory', 'auditLog']) {
      b.rows[store] = b.rows[store].map((row) => renamed(row, names));
    }
    for (let i = mine.length; i < list.length; i++) list[i] = withFields(list[i], { basedOn: names.get(list[i].basedOn) ?? list[i].basedOn });
  }
  return { list, added: list.length - mine.length };
}

/* ═══════════════════════════════════════════════════════════════════════
   Recognising the same record
   ═══════════════════════════════════════════════════════════════════════ */

/*
 * Two forms of operation id were never unique across databases. The first
 * builds named a session by its date, and the v3 migration numbered the sets it
 * found. Everywhere else the id carries a random part or a millisecond.
 */
const NAMED_BY_DAY = /:\d{4}-\d{2}-\d{2}$/;
const NUMBERED_BY_MIGRATION = /^migrated-v3-set-/;

const operationOf = (row, loose) => (row.operationId && !loose.test(row.operationId) ? row.operationId : null);
const logOperation = (log) => operationOf(log, NAMED_BY_DAY);
const setOperation = (set) => operationOf(set, NUMBERED_BY_MIGRATION);

/**
 * Pair the rows of two lists that share a key: each row once, in stored order.
 * A row already paired by a stronger key is left alone.
 */
function pairUp(pairs, left, right, keyOf, may = () => true) {
  const waiting = new Map();
  for (const row of left) {
    const key = pairs.a.has(row) ? null : keyOf(row, 'a');
    if (key != null) pushTo(waiting, key, row);
  }
  if (!waiting.size) return;
  for (const row of right) {
    const key = pairs.b.has(row) ? null : keyOf(row, 'b');
    const list = key == null ? null : waiting.get(key);
    const found = list ? list.findIndex((other) => may(other, row)) : -1;
    if (found < 0) continue;
    const [other] = list.splice(found, 1);
    pairs.a.set(other, row);
    pairs.b.set(row, other);
  }
}

/** What is added to the key of a set that lost its place, by a swap or by `keepUnique`. */
const PLACE_LOST = /#(displaced|merged)-.*$/;

/** Where a set sits in its workout, without the workout's own id in front. */
function placeOf(set) {
  const prefix = `${set.sessionLogId}:`;
  if (set.logicalKey == null) return `${set.slotIndex}:${set.setIndex}`;
  return String(set.logicalKey).startsWith(prefix) ? set.logicalKey.slice(prefix.length) : String(set.logicalKey);
}

const momentOf = (set) =>
  set.timestampISO ? [set.timestampISO, set.exerciseId, set.slotIndex, set.setIndex].join('|') : null;

/**
 * Fields that say where a record is filed or when it was touched, not what it
 * is. The first differ between two copies of the same record whenever a merge
 * or a restore has moved it.
 */
const FILING = Object.freeze({
  sessionLogs: new Set(['id', 'operationId', 'cycleId', 'cycleSequence', 'blockId', 'updatedAtISO']),
  sets: new Set(['id', 'operationId', 'sessionLogId', 'logicalKey', 'localDate', 'editedAtISO']),
  cycles: new Set(['id', 'sequence', 'blockId', 'type', 'effortMode', 'updatedAtISO']),
  media: new Set(['id', 'imageBytes', 'thumbBytes', 'imageBlob', 'photoFile', 'thumbFile', 'photoLeftOut']),
  maxHistory: new Set(['id', 'sourceSetId']),
  maxes: new Set(['sourceSetId']),
});

const contentOf = (store, row) => canonical(without(row, FILING[store] ?? ID));
const writtenContent = (store, row) => contentOf(store, { ...row, deletedAtISO: null });

/** Everything this entry has ever held, newest first, from what its edits replaced. */
function versionsOf(side, store, row) {
  const versions = [writtenContent(store, row)];
  const edits = trailOf(side, store, row)
    .filter((entry) => entry.previous && ['edit', 'overwrite'].includes(entry.action))
    .sort((x, y) => at(y.atISO) - at(x.atISO));
  let earlier = row;
  for (const edit of edits) {
    earlier = { ...earlier, ...edit.previous };
    versions.push(writtenContent(store, earlier));
  }
  return versions;
}

/** A photo is the file that was picked and what became of it. The rest can be edited. */
const PHOTO = ['dateISO', 'kind', 'fileRef', 'originalName', 'originalBytes', 'bytes', 'width', 'height'];

function samePicture(x, y) {
  const [one, other] = [x.imageBytes, y.imageBytes];
  // A backup without its pictures has nothing to compare, and is no reason to doubt.
  if (!one?.length || !other?.length) return true;
  return one.length === other.length && one.every((byte, i) => byte === other[i]);
}

function matchWorkouts(a, b, pairs) {
  const logs = [a.rows.sessionLogs, b.rows.sessionLogs];
  const notBothNamed = (x, y) => !(logOperation(x) && logOperation(y));

  pairUp(pairs, ...logs, logOperation);
  pairUp(pairs, ...logs, (log) => (log.startedAt ? `${planIdOf(log)}|${log.sessionId}|${log.startedAt}` : null), notBothNamed);

  /*
   * A workout whose start was corrected on one side only no longer starts at
   * the same moment, but its sets are still the same sets.
   */
  const owners = new Map();
  const nameOf = (set) => setOperation(set) ?? momentOf(set);
  for (const log of logs[0]) {
    if (!pairs.a.has(log)) for (const set of setsIn(a, log)) if (nameOf(set)) owners.set(nameOf(set), log);
  }
  for (const log of owners.size ? logs[1] : []) {
    if (pairs.b.has(log)) continue;
    const votes = new Map();
    for (const set of setsIn(b, log)) {
      const other = owners.get(nameOf(set));
      if (other && !pairs.a.has(other) && notBothNamed(other, log)) votes.set(other, (votes.get(other) ?? 0) + 1);
    }
    const [best] = [...votes].sort((x, y) => y[1] - x[1])[0] ?? [];
    if (best) {
      pairs.a.set(best, log);
      pairs.b.set(log, best);
    }
  }

  // With neither a name nor a start, only the whole of it says which it is.
  pairUp(pairs, ...logs, (log, name) => {
    if (logOperation(log) || log.startedAt) return null;
    const sets = setsIn(name === 'a' ? a : b, log).map((set) => writtenContent('sets', set)).sort();
    return `${writtenContent('sessionLogs', log)}${sets.join()}`;
  });
}

/** Weigh-ins, measurements, niggles and photos. */
function matchEntries(a, b, pairs, store) {
  const rows = [a.rows[store], b.rows[store]];
  const pictures = store === 'media' ? samePicture : undefined;
  pairUp(pairs, ...rows, (row) => (row.savedAtISO ? `${row.savedAtISO}|${row.dateISO}|${writtenContent(store, row)}` : null));
  pairUp(pairs, ...rows, (row) => (row.savedAtISO ? `${row.savedAtISO}|${row.dateISO}` : null));
  pairUp(pairs, ...rows, (row) => row.savedAtISO ?? null);
  pairUp(pairs, ...rows, (row) => (row.savedAtISO ? null : writtenContent(store, row)), pictures);
  if (store === 'media') {
    pairUp(pairs, ...rows, (row) => (row.originalBytes ? canonical(PHOTO.map((field) => row[field] ?? null)) : null), pictures);
    return;
  }

  /*
   * An entry from before entries were stamped, corrected since. There can be
   * two on a day, so the day alone does not make them the same one. That one
   * of them once held exactly what the other holds does.
   */
  const once = new Map();
  for (const row of rows[0]) {
    if (!row.savedAtISO && !pairs.a.has(row)) for (const version of versionsOf(a, store, row)) pushTo(once, version, row);
  }
  for (const row of once.size ? rows[1] : []) {
    if (row.savedAtISO || pairs.b.has(row)) continue;
    const other = versionsOf(b, store, row).flatMap((version) => once.get(version) ?? []).find((x) => !pairs.a.has(x));
    if (!other) continue;
    pairs.a.set(other, row);
    pairs.b.set(row, other);
  }
}

/**
 * Which record on one side is which record on the other, and what an id that
 * only one of them still has says about the other.
 */
function matchRecords(a, b) {
  const pairs = { a: new Map(), b: new Map() };
  matchWorkouts(a, b, pairs);

  // Sets are compared inside their own workout.
  const strays = (side) => side.rows.sets.filter((set) => !side.byId.sessionLogs.has(set.sessionLogId));
  const inWorkouts = [...pairs.a].map(([x, y]) => [setsIn(a, x), setsIn(b, y)]);
  inWorkouts.push([strays(a), strays(b)]);
  for (const [left, right] of inWorkouts) {
    pairUp(pairs, left, right, setOperation);
    // Changing one in an open session gives it a new operation id and keeps its
    // place and its moment. A swap takes the place away and leaves the moment.
    pairUp(pairs, left, right, (set) => (set.timestampISO ? `${placeOf(set)}|${set.timestampISO}` : null));
    pairUp(pairs, left, right, momentOf);
  }
  for (const store of ['daily', 'measurements', 'niggles', 'media']) matchEntries(a, b, pairs, store);
  pairUp(pairs, a.rows.maxHistory, b.rows.maxHistory, (row) =>
    [row.exerciseId, row.setAtISO, row.workingMax, row.reason].map((value) => value ?? '').join('|')
  );
  pairUp(pairs, a.rows.maxes, b.rows.maxes, (row) => row.exerciseId);

  // By its number, where that is sure to mean the same: a set that was logged
  // again and then swapped has little else left, and so has a corrected niggle.
  const numbering = compareNumbering(a, b, pairs);
  const surely = (store, row) => (numbering.surely(store, row) ? row.id : null);
  for (const [left, right] of inWorkouts) pairUp(pairs, left, right, (set) => surely('sets', set));
  for (const store of ['daily', 'measurements', 'niggles']) {
    pairUp(pairs, a.rows[store], b.rows[store], (row) => (row.savedAtISO ? null : surely(store, row)), (x, y) => x.dateISO === y.dateISO);
  }

  // Un-ticking a set and logging it again keeps its place and its exercise, and
  // the place it had can still be read when a swap has taken it away since. Of
  // several that had one place, the one with the same number first.
  const oncePlaced = (set) => `${placeOf(set).replace(PLACE_LOST, '')}|${set.exerciseId}`;
  for (const [left, right] of inWorkouts) {
    pairUp(pairs, left, right, (set) => `${oncePlaced(set)}|${set.id}`);
    pairUp(pairs, left, right, (set) => `${placeOf(set)}|${set.exerciseId}`);
    pairUp(pairs, left, right, oncePlaced);
  }
  return { pairs, sameId: numbering.sameId };
}

/** When a record was made. Photos and niggles only know their day. */
const madeAt = (row) => at(row.startedAt ?? row.savedAtISO ?? row.timestampISO ?? row.setAtISO);

/** A number can be used twice: a restored copy goes on counting from the highest one it still has. */
const isMadeAfter = (row, entry) => madeAt(row) > at(entry.atISO);

/**
 * Does an id mean the same record on both sides, even one that is gone from one
 * of them? 'surely', 'probably' or not at all.
 *
 * It can only when one log is a copy of the other with whatever happened since.
 * After a wipe the counting starts again: one record both sides have under two
 * ids says so.
 *
 * And both can have gone on after the copy was made, so that one new id stands
 * for two records. What was there before something they share was there before
 * they parted, and that is sure. For anything newer an id is taken at its word
 * only when one of the two was not used since.
 */
function compareNumbering(a, b, pairs) {
  // Which audit entry is which depends on the ids given below.
  const stores = NUMBERED.filter((store) => store !== 'auditLog');
  const highest = Object.fromEntries(stores.map((store) => [store, -Infinity]));
  let sharedUntil = -Infinity;
  let isCopy = false;
  for (const store of stores) {
    for (const row of a.rows[store]) {
      const twin = pairs.a.get(row);
      if (!twin) continue;
      if (twin.id !== row.id) return { surely: () => false, sameId: () => null };
      isCopy = true;
      highest[store] = Math.max(highest[store], row.id);
      sharedUntil = Math.max(sharedUntil, Math.min(madeAt(row), madeAt(twin)));
    }
  }

  // One entry that both have, about two numbers: an earlier merge has given one
  // of them to another record.
  const entries = new Map(b.rows.auditLog.map((entry) => [markOf(entry), entry]));
  const named = new Map();
  const apart = new Set();
  for (const entry of a.rows.auditLog) {
    const twin = entries.get(markOf(entry));
    if (!twin) continue;
    sharedUntil = Math.max(sharedUntil, at(entry.atISO));
    const [x, y] = [subjectOf(entry), subjectOf(twin)].map((subject) => subject && `${subject.store}:${subject.id}`);
    if (x && x === y) named.set(x, entry);
    else for (const name of [x, y]) if (name) apart.add(name);
  }

  const surely = (store, row) => {
    const name = `${store}:${row.id}`;
    if (!isCopy || apart.has(name)) return false;
    if (row.id < highest[store] || (madeAt(row) > -Infinity && madeAt(row) <= sharedUntil)) return true;
    return named.has(name) && !isMadeAfter(row, named.get(name));
  };

  /**
   * Was this side used after they parted? Then it has something that the other
   * neither has nor says it deleted, or knows of something done that the other
   * does not know of.
   */
  const wentOn = (side, other, paired) => {
    const known = new Set(other.rows.auditLog.map(markOf));
    // Before v2.30 a change of readiness was written over the entry with the
    // session's number.
    const isNews = (entry) => !known.has(markOf(entry)) && other.byId.auditLog.get(entry.id)?.action !== 'readiness';
    if (side.rows.auditLog.some(isNews)) return true;
    return stores.some((store) =>
      side.rows[store].some((row) => {
        // What was there before they parted says nothing about what came after.
        const made = Number.isFinite(madeAt(row)) ? madeAt(row) : at(row.dateISO);
        if (paired.has(row) || surely(store, row) || made <= sharedUntil) return false;
        // The sets of a workout go with it, and nothing is written about them.
        if (store === 'sets' && !paired.has(side.byId.sessionLogs.get(row.sessionLogId))) return false;
        return !trailOf(other, store, row).some((entry) => BINNING.includes(entry.action));
      })
    );
  };

  /** One number for two records says it of both sides at once. */
  const isUsedTwice = () =>
    stores.some((store) => a.rows[store].some((row) => b.byId[store].has(row.id) && pairs.a.get(row) !== b.byId[store].get(row.id)));

  let bothWentOn = null;
  const sameId = (store, row) => {
    if (surely(store, row)) return 'surely';
    bothWentOn ??= isUsedTwice() || (wentOn(a, b, pairs.a) && wentOn(b, a, pairs.b));
    return isCopy && !bothWentOn && !apart.has(`${store}:${row.id}`) ? 'probably' : null;
  };
  return { surely, sameId };
}

/** The last that was done about the bin, of some audit entries. */
const lastAboutBin = (entries) =>
  entries.filter((entry) => BIN.includes(entry.action)).sort((x, y) => at(y.atISO) - at(x.atISO))[0] ?? null;

/**
 * When the other side deleted this record and then emptied its bin.
 *
 * Emptying the bin removes the row and leaves the audit entry. Since v2.30 that
 * entry says which record it is about, and then its number is not asked: an
 * import gives a workout a new one, and by the number alone a workout he had
 * deleted for good was back in his log.
 *
 * An older entry has only the number. After a wipe "session 1 was deleted" is
 * about another session 1, and taking it for this one would throw away a
 * workout he never deleted. So there it is an answer only where the number
 * means the same on both sides.
 */
function purgedAt(other, store, row, sameId) {
  const name = nameOfRecord(row);
  const named = name == null || NAMED_BY_DAY.test(name) ? null : lastAboutBin(other.named.get(`${store}:${name}`) ?? []);
  if (named) return BINNING.includes(named.action) ? named.atISO : null;

  if (other.byId[store].has(row.id) || !sameId(store, row)) return null;
  const last = lastAboutBin(trailOf(other, store, row).filter((entry) => !isMadeAfter(row, entry)));
  return last && BINNING.includes(last.action) && at(last.atISO) >= at(row.dateISO) ? last.atISO : null;
}

/**
 * What an older copy of the log holds that the newer one neither has nor
 * deleted on purpose. How many of each, and whether there is any at all.
 *
 * In the bin, or emptied out of it, is deleted on purpose. A workout that is
 * there but has lost a set counts as missing: the copy has something of it that
 * the log does not.
 */
export function missingFrom(older, newer) {
  const { a, b } = openPair(older, newer);
  const { pairs, sameId } = matchRecords(a, b);
  const lost = (store, row) => !pairs.a.has(row) && purgedAt(b, store, row, sameId) == null;
  const count = (store) => a.rows[store].filter((row) => isLive(row) && lost(store, row)).length;

  const workouts = a.rows.sessionLogs.filter((log) => {
    if (!isLive(log)) return false;
    const twin = pairs.a.get(log);
    if (!twin) return lost('sessionLogs', log);
    return isLive(twin) && setsIn(a, log).some((set) => isLive(set) && lost('sets', set));
  }).length;
  const weighIns = count('daily');
  const measurements = count('measurements');
  return { workouts, weighIns, measurements, any: workouts + weighIns + measurements > 0 };
}

/* ═══════════════════════════════════════════════════════════════════════
   Which of two versions stands
   ═══════════════════════════════════════════════════════════════════════ */

const STAMPS = [
  'startedAt', 'endedAt', 'finishPressedAt', 'updatedAtISO', 'timestampISO', 'editedAtISO', 'savedAtISO', 'setAtISO',
  'startedAtISO', 'endedAtISO',
];

/** `Math.max` for a list of any length, where nothing at all is "never". */
const latestOf = (times) => times.reduce((x, y) => Math.max(x, y), -Infinity);

/**
 * When the values of a record last changed. Its own stamps are not enough:
 * correcting a weigh-in or moving a session leaves the time only in the audit
 * log. Logging a set does stamp the workout, but putting an earlier one right
 * afterwards sets that stamp back. The day is used when there is nothing better.
 */
function lastEdit(side, store, row) {
  const times = STAMPS.map((field) => at(row[field]));
  times.push(...trailOf(side, store, row).filter((entry) => !BIN.includes(entry.action)).map((entry) => at(entry.atISO)));
  if (store === 'sessionLogs') times.push(...setsIn(side, row).map((set) => at(set.timestampISO)));
  const latest = latestOf(times);
  return latest === -Infinity ? at(row.dateISO ?? row.localDate) : latest;
}

/**
 * When a record went to the bin on this side, or null.
 *
 * A session takes its sets with it, under one stamp. For those sets that is not
 * a deletion of their own: they stand or fall with the session.
 */
function deletionOf(side, store, row) {
  const deletedAtISO = row.deletedAtISO ?? null;
  if (store !== 'sets' || !deletedAtISO) return deletedAtISO;
  return side.byId.sessionLogs.get(row.sessionLogId)?.deletedAtISO === deletedAtISO ? null : deletedAtISO;
}

/**
 * When a record was last used at all, which is what a deletion has to be later
 * than. Bringing it back counts, and so does work on one of a workout's sets.
 */
function lastUse(side, store, row) {
  const trail = trailOf(side, store, row);
  const times = [lastEdit(side, store, row), ...trail.filter((entry) => entry.action === 'restore').map((entry) => at(entry.atISO))];
  // Deleted once and not any more, so he has brought it back since. The entry
  // that says so can be gone: a change of readiness is written over another one.
  if (!deletionOf(side, store, row)) times.push(...trail.filter((entry) => BINNING.includes(entry.action)).map((entry) => at(entry.atISO) + 1));
  if (store === 'sessionLogs') {
    for (const set of setsIn(side, row)) times.push(lastUse(side, 'sets', set), at(deletionOf(side, 'sets', set)));
  }
  return latestOf(times);
}

/** The record as it was before it went to the bin. */
function outOfBin(store, row) {
  if (isLive(row)) return row;
  if (store !== 'sessionLogs') return { ...row, deletedAtISO: null };
  const status = row.statusBeforeDelete ?? (row.endedAt ? 'complete' : 'active');
  return { ...row, deletedAtISO: null, status, statusBeforeDelete: null };
}

/** The same marks `softDeleteSession` and `softDeleteRow` leave, so a restore works on it. */
export const intoBin = (store, row, deletedAtISO) =>
  store === 'sessionLogs'
    ? { ...row, deletedAtISO, statusBeforeDelete: row.status ?? null, status: 'deleted' }
    : { ...row, deletedAtISO };

/**
 * Two versions changed at the same moment, which is what a note typed after the
 * last set looks like. The one that is further along stands, then the one that
 * says more. What comes after that decides nothing except that both phones
 * decide alike.
 */
function furtherAlong(store, x, y) {
  const rank = (row) => {
    const text = contentOf(store, row);
    const filled = Object.values(row).filter((value) => value != null).length;
    return [row.endedAt || row.endedAtISO ? 1 : 0, filled, text.length, text];
  };
  const [one, other] = [rank(x), rank(y)];
  for (let i = 0; i < one.length; i++) if (one[i] !== other[i]) return one[i] > other[i] ? x : y;
  return x;
}

/* ═══════════════════════════════════════════════════════════════════════
   Rotations
   ═══════════════════════════════════════════════════════════════════════ */

const planLookup = (plans) => {
  const byId = Array.isArray(plans) ? Object.fromEntries(plans.map((plan) => [plan.meta.id, plan])) : plans || {};
  return (planId) => byId[planId] ?? null;
};

const lastRotation = (plan) => plan?.meta.rotations ?? Infinity;

/** The plan a rotation pointer in settings belongs to, or null for any other setting. */
function pointerPlan(key) {
  const planId = key.includes('@') ? key.slice(key.indexOf('@') + 1) : DEFAULT_PLAN_ID;
  return Object.values(cycleSettingKeys(planId)).includes(key) ? planId : null;
}

/**
 * Every rotation one side has, with its workouts.
 *
 * By plan and number, which is how the app looks one up. The one a new database
 * starts in is stored only when it ends, so until then its workouts are all
 * there is of it. Going back to it later stores it under a second id, and the
 * workouts it had before are still its workouts.
 */
function readRotations(side) {
  const byNumber = new Map();
  const numbered = (planId, sequence) => {
    const key = `${planId}|${sequence}`;
    if (!byNumber.has(key)) byNumber.set(key, { side, planId, sequence, number: sequence, shift: 0, id: null, ids: new Set(), row: null, twin: null, place: null, workouts: [] });
    return byNumber.get(key);
  };
  const stored = new Map(side.rows.cycles.map((row) => [row.id, row]));
  for (const row of stored.values()) {
    const rotation = numbered(planIdOf(row), row.sequence);
    rotation.ids.add(row.id);
    if (!rotation.row || (!isLive(rotation.row) && isLive(row))) rotation.row = row;
  }

  side.rotationOf = new Map();
  for (const log of side.rows.sessionLogs) {
    // From before rotations were stored, a session can have only the number.
    const sequence = stored.get(log.cycleId)?.sequence ?? log.cycleSequence;
    if (sequence == null) continue;
    const rotation = numbered(planIdOf(log), sequence);
    if (log.cycleId != null) rotation.ids.add(log.cycleId);
    rotation.workouts.push(log);
    side.rotationOf.set(log, rotation);
  }
  for (const rotation of byNumber.values()) rotation.id = rotation.row?.id ?? [...rotation.ids][0] ?? null;
  side.rotations = [...byNumber.values()].sort((x, y) => x.sequence - y.sequence);
  side.planIds = [...side.rotations.map((rotation) => rotation.planId), ...[...side.settings.keys()].map(pointerPlan).filter(Boolean)];
}

const rotationsIn = (side, planId) => side.rotations.filter((rotation) => rotation.planId === planId);

/**
 * The workouts one side has in a rotation and that are there in the end: not in
 * the bin, and not moved elsewhere on the other side since.
 */
const filedIn = ({ side, workouts }) =>
  workouts.filter((log) => {
    const { deletedISO, filedBy } = side.recordOf.get(log);
    return !deletedISO && filedBy.includes(side);
  });

/** A rotation as both sides know it. */
const wholeOf = (rotation) => (rotation.twin ? [rotation, rotation.twin] : [rotation]);
const liveIn = (rotation) => wholeOf(rotation).flatMap(filedIn);

/** Trained in. One that was only opened, or holds nothing but what is in the bin, has no claim to its number. */
const isUsed = (rotation) => liveIn(rotation).length > 0;

/** When a rotation began: its first workout, or its own record when it has none. */
function beganAt(rotation) {
  const starts = liveIn(rotation).map((log) => at(log.startedAt ?? log.dateISO)).filter(Number.isFinite);
  if (!starts.length) starts.push(...wholeOf(rotation).map((each) => at(each.row?.startedAtISO)).filter(Number.isFinite));
  return starts.length ? Math.min(...starts) : Infinity;
}

/** Older first. The names settle a tie, so that both phones settle it alike. */
const namesIn = (rotation) => liveIn(rotation).map((log) => log.operationId ?? log.startedAt ?? '').sort().join();
const byAge = (x, y) => {
  const [one, other] = [beganAt(x), beganAt(y)];
  return one === other ? namesIn(x).localeCompare(namesIn(y)) : one - other;
};

/**
 * The rotation a workout was in when the two logs parted, or null when that one
 * is gone. He can have moved it on one of them since, and the other does not
 * know.
 */
function whereItWas(side, log, other, twin) {
  const known = new Set(trailOf(other, 'sessionLogs', twin).map(markOf));
  const [move] = trailOf(side, 'sessionLogs', log)
    .filter((entry) => entry.previous?.cycleSequence != null && !known.has(markOf(entry)) && !isMadeAfter(log, entry))
    .sort((x, y) => at(x.atISO) - at(y.atISO));
  if (!move) return side.rotationOf.get(log);
  return rotationsIn(side, planIdOf(log)).find((rotation) => rotation.sequence === move.previous.cycleSequence) ?? null;
}

/**
 * Can two rotations that share workouts be one? With the same number, always:
 * a row made by moving a workout carries the time of the move, so two starts say
 * little. With different numbers one of them was moved up by a merge, and that
 * keeps its start, or gives it that of its first workout when it had none.
 * Otherwise they only met where the plan ends, where several are filed together.
 */
function canBeOne(x, y) {
  const [one, other] = [x.row?.startedAtISO, y.row?.startedAtISO];
  if (x.sequence === y.sequence || one === other) return true;
  if (one && other) return false;
  return (one ? y : x).workouts.some((log) => log.startedAt === (one ?? other));
}

/**
 * Which rotation on one side is which on the other. The same start is the same
 * rotation. The first one of a database has no start and is recognised by its
 * workouts: the most shared first, and each rotation once. When none of those
 * are left, a later rotation that both have says that they parted after it.
 */
function matchRotations(a, b, pairs) {
  const couple = (x, y) => {
    if (!x || !y || x.twin || y.twin || x.planId !== y.planId) return;
    x.twin = y;
    y.twin = x;
  };
  const startOf = ({ planId, row }) => (row?.startedAtISO ? `${planId}|${row.startedAtISO}` : null);
  const byStart = new Map(a.rotations.filter(startOf).map((rotation) => [startOf(rotation), rotation]));
  for (const rotation of b.rotations) couple(byStart.get(startOf(rotation)), rotation);

  const votes = new Map();
  for (const [log, twin] of pairs.a) {
    // One that is in both bins may be filed with rotations it has nothing to do with.
    if (a.byId.sessionLogs.get(log.id) !== log || (!isLive(log) && !isLive(twin))) continue;
    const [x, y] = [whereItWas(a, log, b, twin), whereItWas(b, twin, a, log)];
    if (!x || !y) continue;
    const key = `${x.planId}|${x.sequence}|${y.sequence}`;
    if (!votes.has(key)) votes.set(key, { x, y, count: 0 });
    votes.get(key).count += 1;
  }
  const apart = ({ x, y }) => Math.abs(x.sequence - y.sequence);
  const lowest = ({ x, y }) => Math.min(x.sequence, y.sequence);
  const most = [...votes.values()].sort((p, q) => q.count - p.count || apart(p) - apart(q) || lowest(p) - lowest(q));
  for (const { x, y } of most) if (canBeOne(x, y)) couple(x, y);

  // One that was stored and never trained in may be what an earlier merge left out.
  const isFirst = (rotation) => !rotation.twin && !startOf(rotation);
  const counts = (rotation) => !rotation.row || isUsed(rotation);
  for (const x of a.rotations.filter(isFirst)) {
    const y = b.rotations.find((each) => isFirst(each) && each.planId === x.planId);
    if (!y || !a.rotations.some((each) => each.twin && each.planId === x.planId && each.sequence > x.sequence)) continue;
    if ((counts(x) && counts(y)) || (x.row && y.row && same(x.row.endedAtISO, y.row.endedAtISO))) couple(x, y);
  }
}

/**
 * Move one side's own rotations behind everything else, when one of them has a
 * number that somebody else trained under.
 *
 * In order, from the first that has to move, and each only as far as it must:
 * a rotation he numbered himself after the loss keeps its number when it can.
 * An older rotation of theirs with a higher number has to stay in front of
 * ours, so ours starts moving early enough to end up behind that one too.
 */
function moveBehind(mine, others) {
  const inOrder = [...mine].sort((x, y) => x.number - y.number);
  const used = inOrder.filter(isUsed);
  const clashes = (rotation) => others.some((other) => other.number === rotation.number);
  if (!used.some(clashes)) return;
  const overtakes = (rotation) =>
    others.some((other) => !other.twin && other.number > rotation.number && beganAt(other) < beganAt(rotation));
  const first = used.find((rotation) => clashes(rotation) || overtakes(rotation)).number;
  const staying = [...others, ...used.filter((rotation) => rotation.number < first)];
  let next = latestOf(staying.map((rotation) => rotation.number)) + 1;
  for (const rotation of inOrder) {
    if (rotation.number < first) continue;
    rotation.number = Math.max(rotation.number, next);
    next = rotation.number + 1;
  }
}

/** Give every rotation of one plan its number in the combined log. */
function numberPlan(a, b, planId, last) {
  const own = new Map();
  for (const side of [a, b]) {
    const rotations = rotationsIn(side, planId);
    const shared = rotations.filter((rotation) => rotation.twin);
    // Known to both under different numbers: an earlier merge has moved it, and
    // a merge only ever moves up.
    for (const rotation of shared) rotation.number = Math.max(rotation.sequence, rotation.twin.sequence);
    // The rest stay behind the ones they came after. One before all the shared
    // ones moves along with them, unless it was never trained in: then it was
    // left where it is when they were moved.
    rotations.forEach((rotation, i) => {
      if (rotation.twin) return;
      const [first] = shared;
      if (first && first.sequence > rotation.sequence) rotation.number = rotation.sequence + (isUsed(rotation) ? first.number - first.sequence : 0);
      else if (i > 0) rotation.number = Math.max(rotation.sequence, rotations[i - 1].number + 1);
    });
    own.set(side, rotations.filter((rotation) => !rotation.twin));
  }

  const [ownA, ownB] = [own.get(a), own.get(b)];
  const [clash] = ownA
    .filter(isUsed)
    .flatMap((x) => ownB.filter((y) => isUsed(y) && y.number === x.number).map((y) => [x, y]))
    .sort((x, y) => x[0].number - y[0].number);
  const firstOf = (rotations) => rotations.filter(isUsed).sort(byAge)[0];
  const [x, y] = clash ?? [firstOf(ownA), firstOf(ownB)];
  const [older, younger] = x && y && byAge(x, y) > 0 ? [ownB, ownA] : [ownA, ownB];

  const shared = rotationsIn(a, planId).filter((rotation) => rotation.twin);
  moveBehind(younger, [...older.filter(isUsed), ...shared]);
  moveBehind(older, [...younger.filter(isUsed), ...shared]);

  for (const rotation of [...rotationsIn(a, planId), ...rotationsIn(b, planId)]) {
    rotation.shift = rotation.number - rotation.sequence;
    rotation.number = Math.min(Math.max(1, rotation.number), last);
  }
}

/** A rotation number of one side, as it reads in the combined log. */
function carried(side, planId, number, last) {
  const rotations = rotationsIn(side, planId);
  const nearest = rotations.filter((rotation) => rotation.sequence <= number).pop() ?? rotations[0];
  return nearest ? Math.min(Math.max(1, number + nearest.shift), last) : number;
}

/** What its number says about a rotation, from the function that makes rotations. */
function saidByNumber(plan, sequence) {
  if (!plan) return {};
  const { blockId, type, effortMode } = newCycle(plan, { sequence });
  return { blockId, type, effortMode };
}

/**
 * One place for every number, and one stored rotation in it.
 *
 * Two rotations end up in one place when one of them was never trained in, or
 * when the plan has no room behind its last rotation. The workouts of both are
 * filed there. Two stored rotations with one number would leave the app to pick
 * whichever sorts first.
 */
function placeRotations(a, b, planOf) {
  const places = new Map();
  for (const rotation of [...a.rotations, ...b.rotations]) {
    const key = `${rotation.planId}|${rotation.number}`;
    if (!places.has(key)) places.set(key, { planId: rotation.planId, number: rotation.number, rotations: [], filed: [] });
    rotation.place = places.get(key);
    rotation.place.rotations.push(rotation);
  }

  const taken = new Set();
  for (const place of places.values()) {
    const [lead] = [...place.rotations].sort((x, y) => isUsed(y) - isUsed(x) || byAge(x, y));
    place.versions = lead.side === a ? wholeOf(lead) : wholeOf(lead).reverse();
    const [first] = place.rotations.flatMap(filedIn).sort((x, y) => at(x.startedAt) - at(y.startedAt));
    place.first = first ?? null;
    place.row = rowFor(place, planOf(place.planId));
    const keeper = place.versions.find((each) => each.id != null && each.sequence === place.number && !taken.has(each.id));
    place.id = keeper?.id ?? null;
    if (keeper) taken.add(keeper.id);
  }
  for (const place of places.values()) {
    if (place.id != null) continue;
    const { planId, number: sequence } = place;
    const startedAtISO = place.row?.startedAtISO ?? place.first?.startedAt;
    const wanted = newCycle(planOf(planId) ?? { meta: { id: planId }, blocks: [] }, { sequence, startedAtISO }).id;
    let id = wanted;
    for (let n = 2; taken.has(id); n++) id = `${wanted}-${n}`;
    taken.add(id);
    place.id = id;
  }
  return [...places.values()];
}

/** The stored rotation for a place: the version that changed last, under its number here. */
function rowFor(place, plan) {
  let stored = place.versions.filter((each) => each.row);
  if (!stored.length) return null;
  if (stored.length > 1 && !canBeOne(...stored)) stored = stored.filter((each) => each.sequence === place.number);
  if (!stored.length) return null;
  const [mine, theirs] = stored;
  let row = mine.row;
  if (theirs) {
    // Getting a start from a merge is not a change.
    const start = {
      startedAtISO: mine.row.startedAtISO ?? theirs.row.startedAtISO,
      localStartDate: mine.row.localStartDate ?? theirs.row.localStartDate,
    };
    const [x, y] = stored.map((each) => withFields(each.row, start));
    row = laterOf('cycles', [mine.side, x], [theirs.side, y]).row;
  }
  if (row.sequence === place.number) return row;
  return withFields(row, {
    sequence: place.number,
    ...saidByNumber(plan, place.number),
    startedAtISO: row.startedAtISO ?? place.first?.startedAt ?? null,
    localStartDate: row.localStartDate ?? (place.first && dayOf(place.first)),
  });
}

/* ═══════════════════════════════════════════════════════════════════════
   Where each plan stands
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * The plan that was active on this side at a moment. An entry about a rotation
 * does not say whose it was, so first the rotation it opened or closed is
 * looked for, and only then the switches on record.
 */
function planAt(side, entry) {
  const near = (iso) => Math.abs(at(iso) - at(entry.atISO)) < 10_000;
  const cycle = side.rows.cycles.find((row) =>
    [entry.from, entry.to].includes(row.sequence) && (near(row.startedAtISO) || near(row.endedAtISO))
  );
  if (cycle) return planIdOf(cycle);
  const switches = side.rows.auditLog
    .filter((row) => row.entity === 'plan' && row.action === 'switch')
    .sort((x, y) => at(x.atISO) - at(y.atISO));
  const before = switches.filter((row) => at(row.atISO) <= at(entry.atISO)).pop();
  return before?.to ?? switches[0]?.from ?? side.settings.get('activePlanId') ?? DEFAULT_PLAN_ID;
}

/** "Moved on to the next rotation" and "I am in rotation 7", but not the choice of a plan. */
const setsPosition = (entry) =>
  (entry.entity === 'cycle' && entry.action === 'advance') || (entry.entity === 'plan' && entry.action === 'correct');

/**
 * Where a plan stands: on the side where it was trained last, or where he last
 * said himself which rotation he is in.
 *
 * Choosing a plan on an empty phone puts it at rotation 1. He did not say that,
 * so it does not count against the other side's rotation 7.
 */
function pointerFor(a, b, planId, plan) {
  const keys = cycleSettingKeys(planId);
  const last = lastRotation(plan);
  const views = [a, b].map((side) => {
    const acts = [
      ...side.rows.sessionLogs.filter((log) => isLive(log) && planIdOf(log) === planId).map((log) => at(log.startedAt ?? log.dateISO)),
      ...side.rows.auditLog.filter((entry) => setsPosition(entry) && planAt(side, entry) === planId).map((entry) => at(entry.atISO)),
    ];
    const stored = side.settings.get(keys.sequence);
    if (stored == null && !acts.length) return null;
    const number = Number(stored ?? 1);
    return { side, number: carried(side, planId, number, last), own: number, atTime: acts.reduce((x, y) => Math.max(x, y), -Infinity) };
  });
  const [mine, theirs] = views;
  const from =
    mine && theirs
      ? [mine, theirs].sort((x, y) => (y.atTime > x.atTime) - (y.atTime < x.atTime) || y.number - x.number)[0]
      : mine ?? theirs;
  if (!from) return { planId, number: 1, settings: [], views: [], moved: false };

  const other = from.side === a ? b : a;
  const settings = [];
  if (from.number !== 1 || a.settings.has(keys.sequence) || b.settings.has(keys.sequence)) settings.push([keys.sequence, from.number]);
  for (const key of [keys.startedAtISO, keys.startedDate]) {
    const value = from.side.settings.get(key) ?? other.settings.get(key);
    if (value != null) settings.push([key, value]);
  }
  const moved = settings.some(([key, value]) => !same(a.settings.get(key) ?? (key === keys.sequence ? 1 : null), value));
  return { planId, number: from.number, settings, views: views.filter(Boolean), moved };
}

/**
 * The stored rotations of the combined log.
 *
 * A rotation somebody was in the middle of, and that the plan has now moved
 * past, has ended: when the next one began. Left open it would be a second
 * current rotation.
 */
function storedRotations(places, a, planOf, pointers) {
  const out = [];
  for (const place of places) {
    const { planId, number, filed } = place;
    const plan = planOf(planId);
    const pointer = pointers.get(planId);
    const isCurrent = pointer.number === number;
    let row = place.row;
    if (!row) {
      if (!filed.length) continue;
      // Still the rotation this phone started in and never stored. The app
      // makes it from the settings, and those are what they were.
      const asItWas = place.versions.some((each) => each.side === a && each.id === place.id);
      if (asItWas && isCurrent && !pointer.moved) continue;
      row = {
        ...newCycle(plan ?? { meta: { id: planId }, blocks: [] }, {
          id: place.id, sequence: number, startedAtISO: place.first?.startedAt, localStartDate: place.first && dayOf(place.first),
        }),
        ...(plan ? {} : { blockId: filed[0].blockId ?? null }),
      };
    }

    const wasCurrent = pointer.views.some(({ side, own }) => place.rotations.some((each) => each.side === side && each.sequence === own));
    if (row.status === 'active' && number < pointer.number && (wasCurrent || !place.row)) row = ended(row, place, places, plan);
    out.push(withFields(row, { id: place.id }));
  }
  return out;
}

function ended(row, place, places, plan) {
  const workouts = place.filed.filter(isLive);
  const [next] = places
    .filter((other) => other.planId === place.planId && other.number > place.number && other.first)
    .sort((x, y) => x.number - y.number);
  const last = [...workouts].sort((x, y) => at(x.startedAt) - at(y.startedAt)).pop();
  const byNext = next && at(next.row?.startedAtISO ?? next.first.startedAt) >= at(last?.startedAt ?? row.startedAtISO);
  const progress =
    plan && cycleProgress(plan, { ...row, id: place.id }, workouts.filter((log) => log.endedAt).map((log) => ({ ...log, cycleId: place.id })));
  return {
    ...row,
    status: progress?.finished && !progress.partial && !progress.skipped ? 'complete' : 'partial',
    endedAtISO: byNext ? next.row?.startedAtISO ?? next.first.startedAt : last?.endedAt ?? last?.startedAt ?? row.startedAtISO ?? null,
    localEndDate: byNext ? next.row?.localStartDate ?? dayOf(next.first) : (last && (last.localEndDate ?? dayOf(last))) ?? row.localStartDate ?? null,
  };
}

/* ═══════════════════════════════════════════════════════════════════════
   Settings
   ═══════════════════════════════════════════════════════════════════════ */

/*
 * What a phone has saved and sent is about that phone. The combined log is in
 * no file yet, and the other side's "last backup" must not say that it is. The
 * same goes for a warning he put away over there: here it was never shown.
 */
const ABOUT_THIS_PHONE = /^(lastBackup|lastSent|startedFresh|protectPutAway)/;

/** Each of these has a rule of its own. */
const OWN_RULE = new Set(['customExercises', 'activePlanId', 'activeSessionLogId', 'formatVersion']);

/**
 * This phone's choice stays. A new database is born with "kg" and "2.5" in it,
 * and nobody chose those, so they give way to a choice that somebody made.
 */
function pickSetting(key, mine, theirs) {
  if (ABOUT_THIS_PHONE.test(key)) return mine;
  if (mine == null) return theirs;
  return theirs != null && key in DEFAULT_SETTINGS && same(mine, DEFAULT_SETTINGS[key]) ? theirs : mine;
}

function joinSettings(a, b, { pointers, exercises, open }) {
  const values = new Map(a.settings);
  for (const [key, theirs] of b.settings) {
    if (OWN_RULE.has(key) || pointerPlan(key)) continue;
    const value = pickSetting(key, values.get(key), theirs);
    if (values.has(key) || value != null) values.set(key, value);
  }
  for (const { settings } of pointers.values()) for (const [key, value] of settings) values.set(key, value);

  const planId = a.settings.get('activePlanId') ?? b.settings.get('activePlanId');
  if (planId != null) values.set('activePlanId', planId);
  if (exercises.list.length) values.set('customExercises', exercises.list);
  if (open || a.settings.has('activeSessionLogId') || b.settings.has('activeSessionLogId')) {
    values.set('activeSessionLogId', open?.id ?? null);
  }
  const formats = [a, b].map((side) => side.settings.get('formatVersion')).filter(Number.isFinite);
  if (formats.length) values.set('formatVersion', Math.max(...formats));

  const stored = new Map(a.rows.settings.map((row) => [row.key, row]));
  return [...values].map(([key, value]) => (stored.has(key) ? withFields(stored.get(key), { value }) : { key, value }));
}

/* ═══════════════════════════════════════════════════════════════════════
   Ids
   ═══════════════════════════════════════════════════════════════════════ */

/** Every id that something points at, whether or not the record is still there. */
function referredTo(side) {
  const found = Object.fromEntries(NUMBERED.map((store) => [store, []]));
  for (const set of side.rows.sets) found.sessionLogs.push(set.sessionLogId);
  for (const row of [...side.rows.maxes, ...side.rows.maxHistory]) found.sets.push(row.sourceSetId);
  for (const entry of side.rows.auditLog) {
    const subject = subjectOf(entry);
    if (subject) found[subject.store].push(subject.id);
  }
  return found;
}

/**
 * An id for every record.
 *
 * This phone's records keep theirs. The others keep theirs where it is free,
 * and an id counts as taken when anything here still points at it: "weigh-in 5
 * was deleted" must not end up under somebody else's weigh-in 5. After the
 * first that has to change, those behind it change too: the app reads sets in
 * the order of their ids, and that is the order they were done in.
 *
 * `refer` answers what an id of one side is called now. When its record is long
 * gone it still gets a name of its own, below zero if the counter could reach
 * it, so that no record made later is mistaken for it.
 */
function giveIds(a, b, records) {
  const ids = { current: {}, incoming: {} };
  const counters = {};
  const [here, there] = [referredTo(a), referredTo(b)];
  for (const store of NUMBERED) {
    ids.current[store] = new Map();
    ids.incoming[store] = new Map();
    const mine = [...a.rows[store].map((row) => row.id), ...here[store]].filter(Number.isFinite);
    const theirs = [...b.rows[store].map((row) => row.id), ...there[store]].filter(Number.isFinite);
    const every = [...mine, ...theirs];
    counters[store] = {
      taken: new Set(mine),
      next: Math.floor(every.reduce((x, y) => Math.max(x, y), 0)) + 1,
      lowest: every.reduce((x, y) => Math.min(x, y), 0),
      last: -Infinity,
      highestRow: 0,
    };
  }

  const claim = (store, wanted) => {
    const counter = counters[store];
    const id = Number.isFinite(wanted) && wanted > counter.last && !counter.taken.has(wanted) ? wanted : counter.next++;
    counter.taken.add(id);
    counter.last = id;
    counter.highestRow = Math.max(counter.highestRow, id);
    return id;
  };

  for (const store of Object.keys(records)) {
    if (!counters[store]) continue;
    for (const record of records[store]) {
      const { x, y, wasShared } = record;
      record.id = x ? x.id : wasShared ? y.id : claim(store, y.id);
      counters[store].taken.add(record.id);
      counters[store].highestRow = Math.max(counters[store].highestRow, record.id);
      if (x) ids.current[store].set(x.id, record.id);
      if (y || wasShared) ids.incoming[store].set((y ?? x).id, record.id);
    }
  }

  const refer = (side, store, id) => {
    if (side === a || typeof id !== 'number') return id;
    const known = ids.incoming[store];
    if (!known.has(id)) {
      const counter = counters[store];
      const keeps = id > 0 && id < counter.highestRow && !counter.taken.has(id);
      known.set(id, keeps ? id : --counter.lowest);
      counter.taken.add(known.get(id));
    }
    return known.get(id);
  };
  return { ids, claim, refer };
}

/**
 * Two sets that ended up with one unique key.
 *
 * The same thing happens when a swap puts another exercise in a slot, and it is
 * answered the same way: the set that was logged last has the key, and the
 * other one keeps everything except the key.
 */
function keepUnique(records, field) {
  const holders = new Map();
  for (const record of records) if (record.out[field] != null) pushTo(holders, record.out[field], record);
  const taken = new Set(holders.keys());
  for (const [key, list] of holders) {
    if (list.length < 2) continue;
    list.sort(
      ({ out: x }, { out: y }) =>
        isLive(y) - isLive(x) || (at(y.timestampISO) > at(x.timestampISO)) - (at(y.timestampISO) < at(x.timestampISO)) ||
        contentOf('sets', x).localeCompare(contentOf('sets', y))
    );
    for (const record of list.slice(1)) {
      const wanted = `${key}#merged-${record.out.timestampISO ?? record.out.setIndex}`;
      let free = wanted;
      for (let n = 2; taken.has(free); n++) free = `${wanted}-${n}`;
      taken.add(free);
      record.out = { ...record.out, [field]: free };
    }
  }
}

/* ═══════════════════════════════════════════════════════════════════════
   The audit log
   ═══════════════════════════════════════════════════════════════════════ */

/** Both audit logs, as one. An entry is recognised by its mark and by the record it is about. */
function joinTrails(a, b, pairs, records, { ids, claim, refer }, planOf) {
  /** What the record an entry is about is called in the combined log, or null when this side no longer has it. */
  const aboutWhom = (side, entry) => {
    const { store, id } = subjectOf(entry) ?? {};
    const row = store && side.byId[store].get(id);
    // A set carries the time it was last logged, which can be after an entry about it.
    return row && (store === 'sets' || !isMadeAfter(row, entry)) ? ids[side.name][store].get(id) : null;
  };
  const both = [a.rows.auditLog, b.rows.auditLog];
  pairUp(pairs, ...both, (entry, side) => `${markOf(entry)}|${subjectOf(entry) ? aboutWhom(side === 'a' ? a : b, entry) : 'nothing'}`);
  pairUp(pairs, ...both, markOf, (x, y) => !!subjectOf(x) && !!subjectOf(y) && (aboutWhom(a, x) == null || aboutWhom(b, y) == null));

  /** The rotation an entry moved a workout out of, or the two the plan went from and to, by their numbers now. */
  const numbersIn = (side, entry) => {
    const subject = subjectOf(entry);
    const moved = subject?.store === 'sessionLogs' && entry.previous?.cycleSequence != null && side.byId.sessionLogs.get(subject.id);
    if (!moved && !setsPosition(entry)) return null;
    const planId = moved ? planIdOf(moved) : planAt(side, entry);
    const last = lastRotation(planOf(planId));
    return (moved ? [entry.previous.cycleSequence] : [entry.from, entry.to]).map((number) =>
      Number.isInteger(number) ? carried(side, planId, number, last) : number
    );
  };
  const withNumbers = (entry, numbers) => {
    if (!numbers) return {};
    const [from, to] = numbers;
    return numbers.length > 1 ? { from, to } : { previous: { ...entry.previous, cycleSequence: from } };
  };
  // Read differently from the two sides, the higher one is meant: a merge only ever moves up.
  const higher = (x, y) => (x && y ? x.map((number, i) => (Number.isInteger(number) ? Math.max(number, y[i]) : number)) : x ?? y);

  const [here, there] = [ids.current.auditLog, ids.incoming.auditLog];
  const out = both[0].map((entry) => {
    // Emptied out of the bin here, and still there: the entry follows the one that is left.
    const twin = pairs.a.get(entry);
    const entityId = twin && aboutWhom(a, entry) == null ? aboutWhom(b, twin) : null;
    const numbers = higher(numbersIn(a, entry), twin && numbersIn(b, twin));
    return withFields(entry, { ...withNumbers(entry, numbers), ...(entityId == null ? {} : { entityId }) });
  });
  for (const { id } of out) here.set(id, id);
  for (const entry of both[1]) {
    if (pairs.b.has(entry)) {
      there.set(entry.id, pairs.b.get(entry).id);
      continue;
    }
    const subject = subjectOf(entry);
    const undone = ATTEMPT_UNDONE.exec(entry.reason ?? '');
    out.push({
      ...entry,
      ...withNumbers(entry, numbersIn(b, entry)),
      ...(subject ? { entityId: refer(b, subject.store, subject.id) } : {}),
      ...(undone ? { reason: entry.reason.replace(undone[1], refer(b, 'sets', Number(undone[1]))) } : {}),
      id: claim('auditLog', entry.id),
    });
    there.set(entry.id, out[out.length - 1].id);
  }
  return [...out, ...replacedValues(a, b, records, claim)];
}

/** What he types himself. The rest of a workout or a set follows from what he did. */
const TYPED = Object.freeze({
  sessionLogs: ['dateISO', 'bodyweight', 'sessionRpe', 'note'],
  sets: ['exerciseId', 'load', 'reps', 'rpe', 'note'],
});
const NOT_TYPED = new Set([...STAMPS, 'id', 'timeZone', 'localDate']);

/**
 * What the version that did not stand had in it, as one more edit in the audit
 * log. The app keeps what every edit replaced, and this is one. Written under
 * the time of the later change, so that both phones write the same, and only
 * when no entry says it already, so that a second import adds nothing.
 */
function replacedValues(a, b, records, claim) {
  const out = [];
  for (const store of ['sessionLogs', 'sets', 'daily', 'measurements', 'niggles']) {
    for (const { id, x, y, row, lost, atTime } of records[store]) {
      if (!lost) continue;
      const trail = [...trailOf(a, store, x), ...trailOf(b, store, y)];
      const isKnown = (field) =>
        trail.some((entry) => (entry.field === field ? same(entry.from, lost[field]) : field in (entry.previous ?? {}) && same(entry.previous[field], lost[field])));
      const fields = (TYPED[store] ?? Object.keys(lost).filter((field) => !NOT_TYPED.has(field)).sort()).filter(
        (field) => lost[field] != null && !same(lost[field], row[field]) && !isKnown(field)
      );
      if (!fields.length) continue;
      out.push({
        id: claim('auditLog'),
        atISO: new Date(Number.isFinite(atTime) ? atTime : 0).toISOString(),
        entity: store,
        entityId: id,
        action: 'edit',
        fields,
        previous: Object.fromEntries(fields.map((field) => [field, lost[field]])),
        reason: 'merged',
        restorable: false,
      });
    }
  }
  return out;
}

/* ═══════════════════════════════════════════════════════════════════════
   Combining
   ═══════════════════════════════════════════════════════════════════════ */

/** The stores that have a bin. */
const BINNED = new Set(['sessionLogs', 'sets', 'daily', 'measurements', 'niggles', 'media']);

/** Of two versions, the one whose values changed last. */
function laterOf(store, [a, x], [b, y]) {
  const [one, other] = [lastEdit(a, store, x), lastEdit(b, store, y)];
  const isSame = contentOf(store, x) === contentOf(store, y);
  const first = one !== other ? one > other : isSame || furtherAlong(store, x, y) === x;
  return { side: first ? a : b, row: first ? x : y, first, isSame, isTie: isSame && one === other, atTime: Math.max(one, other) };
}

const hasPicture = (photo) => !!(photo?.imageBytes?.length || photo?.imageBlob);

/** A version without the picture never takes it away from the version that has it. See `withoutPhotoBytes`. */
function withPicture(row, { x, y }) {
  const holder = [row, x, y].find(hasPicture);
  if (!holder || holder === row) return row;
  const { photoLeftOut, ...rest } = row;
  return { ...rest, imageBytes: holder.imageBytes ?? null, thumbBytes: holder.thumbBytes ?? null, imageBlob: holder.imageBlob ?? null };
}

/**
 * The workout that is still running, if any.
 *
 * The one on this phone stays open. The other side's becomes the open one only
 * when it is the last thing he did and belongs to the plan he is on. Otherwise
 * it is closed, the way a restored one is: a workout with no end that is not
 * the open one can be neither finished nor reopened. The same goes for one that
 * was thrown away unfinished here and brought back there.
 */
function settleOpenWorkout(a, b, { sessionLogs, sets }) {
  const pointedAt = (side) => side.recordOf.get(side.byId.sessionLogs.get(side.settings.get('activeSessionLogId'))) ?? null;
  const isOpen = (record) => !!record && !record.row.endedAt && !record.deletedISO;
  const [mine, theirs] = [pointedAt(a), pointedAt(b)];

  let open = isOpen(mine) ? mine : null;
  if (!open && isOpen(theirs)) {
    const planId = a.settings.get('activePlanId') ?? b.settings.get('activePlanId') ?? DEFAULT_PLAN_ID;
    const isLast = !sessionLogs.some(({ row, deletedISO }) => !deletedISO && at(row.startedAt) > at(theirs.row.startedAt));
    if (isLast && planIdOf(theirs.row) === planId) open = theirs;
  }

  for (const record of sessionLogs) {
    if (record === open || !isOpen(record)) continue;
    const versions = [record.x, record.y].filter(Boolean);
    // One that already lay around like this is not something the merge did.
    if (record !== mine && record !== theirs && !versions.some((log) => log.endedAt || !isLive(log))) continue;
    const stamps = sets.filter((set) => set.log === record && !set.deletedISO).map((set) => set.row.timestampISO).filter(Boolean);
    const last = stamps.sort().pop() ?? record.row.startedAt ?? `${dayOf(record.row)}T12:00:00.000Z`;
    const end = versions.find((log) => log.endedAt && at(log.endedAt) >= at(last));
    record.closed = end
      ? { endedAt: end.endedAt, localEndDate: end.localEndDate ?? null, status: outOfBin('sessionLogs', end).status, isPartial: !!end.isPartial }
      : { endedAt: last, localEndDate: dayOf(record.row), status: 'partial', isPartial: true };
  }
  return open;
}

/** What a store is keyed by. */
const KEYS = Object.freeze({ settings: 'key', maxes: 'exerciseId' });

/**
 * The rows of a store as a snapshot would have them, in the order of their key.
 *
 * A row that says what the stored one says is the stored one. That is how the
 * report knows that a second import changes nothing.
 */
function asStored(store, rows, before) {
  const key = KEYS[store] ?? 'id';
  const stored = new Map(before.map((row) => [row[key], row]));
  return rows
    .map((row) => {
      const was = stored.get(row[key]);
      return was && same(was, row) && (store !== 'media' || samePicture(was, row)) ? was : row;
    })
    .sort((x, y) => (x[key] < y[key] ? -1 : x[key] > y[key] ? 1 : 0));
}

/**
 * Two logs as one.
 *
 * `combined` goes to `applyImport` as it is. It holds every store and says that
 * it is complete, so it takes the place of what is stored, in one transaction.
 * It has to be made from a snapshot taken right before that: whatever is logged
 * in between is not in it.
 *
 * `ids` says where every record of either side went: store, then old id, then
 * new.
 */
export function combine(current, incoming, { plans = {} } = {}) {
  const { a, b, exercises } = openPair(current, incoming);
  const { pairs, sameId } = matchRecords(a, b);
  const planOf = planLookup(plans);

  /* ── which version of each record stands ── */

  const settleOne = (store, side, row, other) => {
    const record = { store, x: side === a ? row : null, y: side === b ? row : null, side, row, filedBy: [side], state: side === a ? 'here' : 'added' };
    // A set that is gone with its workout stands or falls with it. An entry that
    // says it was deleted can be from before he logged it again.
    const isPartOfOne = store === 'sets' && !(side === a ? pairs.a : pairs.b).has(side.byId.sessionLogs.get(row.sessionLogId));
    const purgedISO = BINNED.has(store) && !isPartOfOne ? purgedAt(other, store, row, sameId) : null;
    // Once on the other side too, whatever became of it there. What still
    // points at it over there means this record.
    record.wasShared = NUMBERED.includes(store) && !other.byId[store].has(row.id) && sameId(store, row) === 'surely';
    record.deletedISO = deletionOf(side, store, row);
    if (purgedISO && !record.deletedISO && at(purgedISO) >= lastUse(side, store, row)) record.deletedISO = purgedISO;
    return record;
  };

  /**
   * Is there nothing about this record that the other side does not know of too?
   * Then that side is the one that went on with it. He deleted a workout on a
   * phone whose clock was behind, and by the time of day alone an older file
   * brought it back.
   */
  const isOldNews = (side, store, row, other, twin) => {
    const known = new Set(trailOf(other, store, twin).map(markOf));
    if (!trailOf(side, store, row).every((entry) => known.has(markOf(entry)))) return false;
    if (contentOf(store, outOfBin(store, row)) !== contentOf(store, outOfBin(store, twin))) return false;
    if (store !== 'sessionLogs') return true;
    const pairOf = (set) => (side === a ? pairs.a : pairs.b).get(set);
    return setsIn(side, row).every((set) => pairOf(set) && isOldNews(side, 'sets', set, other, pairOf(set)));
  };

  /** The later deletion, unless the record was used again after it on the side that still has it. */
  const settleDeletion = (store, x, y) => {
    const [mine, theirs] = [deletionOf(a, store, x), deletionOf(b, store, y)];
    if (mine && theirs) return at(mine) >= at(theirs) ? mine : theirs;
    if (!mine && !theirs) return null;
    if (mine ? isOldNews(b, store, y, a, x) : isOldNews(a, store, x, b, y)) return mine ?? theirs;
    const usedAt = mine ? lastUse(b, store, y) : lastUse(a, store, x);
    return at(mine ?? theirs) >= usedAt ? mine ?? theirs : null;
  };

  const settleBoth = (store, x, y) => {
    const deletedISO = settleDeletion(store, x, y);
    const { side, first, isSame, isTie, atTime } = laterOf(store, [a, outOfBin(store, x)], [b, outOfBin(store, y)]);
    const record = { store, x, y, deletedISO, filedBy: isTie ? [a, b] : [side] };
    if (isSame && isLive(x) === isLive(y)) return { ...record, side: a, row: x, state: 'same' };
    return { ...record, side, row: first ? x : y, lost: isSame ? null : first ? y : x, state: 'changed', atTime };
  };

  const settle = (store) => [
    ...a.rows[store].map((x) => (pairs.a.has(x) ? settleBoth(store, x, pairs.a.get(x)) : settleOne(store, a, x, b))),
    ...b.rows[store].filter((y) => !pairs.b.has(y)).map((y) => settleOne(store, b, y, a)),
  ];

  const records = Object.fromEntries(['sessionLogs', 'sets', 'daily', 'measurements', 'niggles', 'media', 'maxHistory', 'maxes'].map((store) => [store, settle(store)]));
  a.recordOf = new Map(records.sessionLogs.filter(({ x }) => x).map((record) => [record.x, record]));
  b.recordOf = new Map(records.sessionLogs.filter(({ y }) => y).map((record) => [record.y, record]));
  for (const record of records.sets) record.log = record.side.recordOf.get(record.side.byId.sessionLogs.get(record.row.sessionLogId)) ?? null;
  const open = settleOpenWorkout(a, b, records);

  /* ── the rotations, and which one each workout is filed in ── */

  for (const side of [a, b]) readRotations(side);
  matchRotations(a, b, pairs);
  const planIds = [...new Set([...a.planIds, ...b.planIds])];
  for (const planId of planIds) numberPlan(a, b, planId, lastRotation(planOf(planId)));
  const places = placeRotations(a, b, planOf);

  for (const record of records.sessionLogs) {
    const filings = [a.rotationOf.get(record.x), b.rotationOf.get(record.y)].filter(Boolean);
    if (new Set(filings.map(({ place }) => place)).size > 1) record.state = 'changed';
    // Moved by hand, the later move counts. Moved by a merge, it was moved up.
    [record.rotation] = filings.filter(({ side }) => record.filedBy.includes(side)).sort((x, y) => y.place.number - x.place.number);
  }

  /* ── the rows ── */

  const naming = giveIds(a, b, records);
  const { ids, claim, refer } = naming;
  for (const { name, rotations } of [a, b]) {
    ids[name].cycles = new Map(rotations.flatMap((each) => [...each.ids].map((id) => [id, each.place.id])));
  }

  /** The version that stands, in the bin or out of it. */
  const standing = ({ store, side, row, deletedISO }) => {
    if (deletionOf(side, store, row) === deletedISO) return row;
    return deletedISO ? intoBin(store, outOfBin(store, row), deletedISO) : outOfBin(store, row);
  };

  for (const record of records.sessionLogs) {
    const { row, rotation } = record;
    const fields = { id: record.id, ...record.closed };
    if (rotation && (row.cycleId != null || rotation.shift)) {
      const { id, planId, number } = rotation.place;
      fields.cycleId = id;
      if (number !== (row.cycleSequence ?? rotation.sequence)) {
        fields.cycleSequence = number;
        // The effort mode stays: it says how the workout was done.
        fields.blockId = saidByNumber(planOf(planId), number).blockId ?? row.blockId ?? null;
      }
    }
    record.out = withFields(standing(record), fields);
    if (record.out.cycleId != null) rotation?.place.filed.push(record.out);
  }

  for (const record of records.sets) {
    const { row, side, log, deletedISO } = record;
    const sessionLogId = log ? log.id : refer(side, 'sessionLogs', row.sessionLogId);
    const fields = { id: record.id, sessionLogId, deletedAtISO: deletedISO ?? (log ? log.out.deletedAtISO : row.deletedAtISO) ?? null };
    if (String(row.logicalKey).startsWith(`${row.sessionLogId}:`)) fields.logicalKey = `${sessionLogId}:${placeOf(row)}`;
    // Correcting the day of a workout takes its sets along, in the app too.
    const day = log && dayOf(log.out);
    if (day && row.localDate && day !== dayOf(side.byId.sessionLogs.get(row.sessionLogId))) fields.localDate = day;
    record.out = withFields(row, fields);
  }
  keepUnique(records.sets, 'logicalKey');
  keepUnique(records.sets, 'operationId');

  for (const store of ['daily', 'measurements', 'niggles', 'media']) {
    for (const record of records[store]) {
      const out = withFields(standing(record), { id: record.id });
      record.out = store === 'media' ? withPicture(out, record) : out;
    }
  }
  for (const record of [...records.maxHistory, ...records.maxes]) {
    const { row, side, id } = record;
    // The set it came from can be gone here and still be there. A max from
    // before they had a time is not known to be the same one.
    const [other, twin] = side === a ? [b, record.y] : [a, record.x];
    const isThere =
      !side.byId.sets.has(row.sourceSetId) && twin && row.setAtISO && twin.setAtISO === row.setAtISO && other.byId.sets.has(twin.sourceSetId);
    const sourceSetId = isThere ? refer(other, 'sets', twin.sourceSetId) : refer(side, 'sets', row.sourceSetId);
    record.out = withFields(row, { ...(id == null ? {} : { id }), sourceSetId });
  }

  const data = Object.fromEntries(Object.entries(records).map(([store, list]) => [store, list.map((record) => record.out)]));

  // A max that did not stand belongs in the history, like every one before it.
  for (const { lost, side } of records.maxes) {
    const isThere = (row) => ['exerciseId', 'setAtISO', 'workingMax'].every((field) => same(row[field], lost[field]));
    if (!lost || lost.workingMax == null || data.maxHistory.some(isThere)) continue;
    const sourceSetId = refer(side === a ? b : a, 'sets', lost.sourceSetId);
    data.maxHistory.push({ ...lost, sourceSetId, reason: 'merged', id: claim('maxHistory') });
  }

  const pointers = new Map(planIds.map((planId) => [planId, pointerFor(a, b, planId, planOf(planId))]));
  data.cycles = storedRotations(places, a, planOf, pointers);
  data.settings = joinSettings(a, b, { pointers, exercises, open });
  data.auditLog = joinTrails(a, b, pairs, records, naming, planOf);
  for (const store of ALL_STORES) data[store] = asStored(store, data[store], a.rows[store]);

  const combined = {
    format: FORMAT_VERSION,
    kind: 'combined',
    // Said outright, so that `importPolicy` reads it as the whole log it is.
    range: { from: null, to: null },
    partial: [],
    data: Object.fromEntries(ALL_STORES.map((store) => [store, data[store]])),
  };
  return { combined, report: reportOn(a, b, { combined, records, pairs, exercises, places, pointers, open }), ids };
}

/* ═══════════════════════════════════════════════════════════════════════
   What to tell him
   ═══════════════════════════════════════════════════════════════════════ */

/** The words a sentence uses, and the store each one counts. */
const COUNTED = Object.freeze({
  workouts: 'sessionLogs', sets: 'sets', weighIns: 'daily', measurements: 'measurements', niggles: 'niggles', photos: 'media',
});

/** The first and the last day of some records, or null when there are none. */
function spanOf(rows) {
  const days = rows.map(dayOf).filter(Boolean).sort();
  return days.length ? { from: days[0], to: days[days.length - 1] } : null;
}

/**
 * Everything a view needs for its sentences, counted.
 *
 * `added`, `staying`, `same` and `changed` count what he can see. What goes to
 * the bin is in `binned`, and what he deleted here and the other side still has
 * is in `stayBinned`, so that "69 workouts will be added" is the number he finds
 * in his Log afterwards. `changed.differing` leaves out the workouts that only
 * got more sets: nothing in those was changed twice. The sets are in `moreSets`.
 * `keeps` is the workouts in his Log now that stay in it, and how many of those
 * the other side has too. `stores` counts every stored row, for whoever checks
 * the import.
 */
function reportOn(a, b, { combined, records, pairs, exercises, places, pointers, open }) {
  const count = (test) =>
    Object.fromEntries(Object.entries(COUNTED).map(([word, store]) => [word, records[store].filter(test).length]));
  const visible = ({ out }) => isLive(out);
  const rowsWhere = (test) => Object.values(COUNTED).filter((store) => store !== 'sets').flatMap((store) => records[store].filter(test).map(({ out }) => out));
  const isAdded = (record) => record.state === 'added' && visible(record);
  const isStaying = (record) => record.state === 'here' && visible(record);
  const keeps = records.sessionLogs.filter((record) => record.x && isLive(record.x) && visible(record));

  /*
   * A workout is changed when anything in it is. "Kept" is whose version
   * stands: this phone's, or the other's.
   */
  const touched = new Map();
  for (const record of records.sets) {
    if (record.log?.x && record.log.y && record.state !== 'same') touched.set(record.log, record.side === b || touched.get(record.log) === true);
  }
  const isChanged = (record) => record.state === 'changed' || touched.has(record);
  const moreSets = records.sets.filter((record) => isAdded(record) && record.log?.x && record.log.y);
  const setChanged = new Set(records.sets.filter(({ state }) => state === 'changed').map(({ log }) => log));
  const changed = count((record) => isChanged(record) && visible(record));
  const changedRows = Object.values(COUNTED).filter((store) => store !== 'sets').flatMap((store) => records[store].filter((record) => isChanged(record) && visible(record)));
  const fromThere = (record) => (record.state === 'changed' && record.side === b) || touched.get(record) === true;
  const differing = changedRows.filter((record) => record.state === 'changed' || setChanged.has(record)).length;

  const stores = {};
  for (const store of ALL_STORES) {
    const rows = combined.data[store];
    const list = records[store];
    const before = new Set(a.rows[store]);
    const shared = b.rows[store].filter((row) => pairs.b.has(row)).length;
    const conflicts = list ? list.filter((record) => record.state === 'changed').length : 0;
    stores[store] = list || store === 'auditLog'
      ? { current: before.size, incoming: b.rows[store].length, added: rows.length - before.size, same: shared - conflicts, changed: conflicts, total: rows.length }
      : { current: before.size, incoming: b.rows[store].length, added: Math.max(0, rows.length - before.size), total: rows.length };
  }

  const rotations = places
    .flatMap((place) => place.rotations.filter((rotation) => rotation.number !== rotation.sequence && (rotation.side === a || !rotation.twin) && isUsed(rotation)))
    .map((rotation) => ({
      planId: rotation.planId,
      side: rotation.side.name,
      from: rotation.sequence,
      to: rotation.number,
      workouts: filedIn(rotation).length,
      span: spanOf(filedIn(rotation)),
    }))
    .sort((x, y) => x.planId.localeCompare(y.planId) || x.from - y.from);

  // The workout that is running here. The other side can have the end of it.
  const running = open ? null : a.recordOf.get(a.byId.sessionLogs.get(a.settings.get('activeSessionLogId')));

  const mine = a.settings.get('activePlanId') ?? null;
  const theirs = b.settings.get('activePlanId') ?? null;
  const planId = mine ?? theirs ?? DEFAULT_PLAN_ID;
  const untouched = ALL_STORES.every((store) => {
    const before = new Set(a.rows[store]);
    return combined.data[store].length === before.size && combined.data[store].every((row) => before.has(row));
  });

  return {
    nothingNew: untouched,
    added: { ...count(isAdded), exercises: exercises.added, span: spanOf(rowsWhere(isAdded)), workoutSpan: spanOf(records.sessionLogs.filter(isAdded).map(({ out }) => out)) },
    binned: count((record) => (record.x ? isLive(record.x) : record.state === 'added') && !visible(record)),
    moreSets: { sets: moreSets.length, workouts: new Set(moreSets.map(({ log }) => log)).size },
    stayBinned: count(({ x, y, out }) => x && y && !isLive(x) && isLive(y) && !isLive(out)),
    staying: { ...count(isStaying), span: spanOf(rowsWhere(isStaying)), workoutSpan: spanOf(records.sessionLogs.filter(isStaying).map(({ out }) => out)) },
    keeps: { workouts: keeps.length, inBoth: keeps.filter(({ y }) => y).length },
    same: count((record) => record.state === 'same' && !touched.has(record) && visible(record)),
    changed: { ...changed, total: changedRows.length, differing, keptCurrent: changedRows.filter((record) => !fromThere(record)).length, keptIncoming: changedRows.filter(fromThere).length },
    rotations,
    plan: {
      id: planId,
      rotation: pointers.get(planId)?.number ?? 1,
      chosenBy: mine ? 'current' : theirs ? 'incoming' : null,
      before: mine ?? DEFAULT_PLAN_ID,
    },
    openWorkout: open
      ? { side: open.x ? 'current' : 'incoming', planId: planIdOf(open.out), sessionId: open.out.sessionId, rotation: open.out.cycleSequence ?? null, dateISO: dayOf(open.out) }
      : null,
    finishedThere: !!running && !running.x.endedAt && !!running.out.endedAt && isLive(running.out),
    closedWorkouts: records.sessionLogs.filter((record) => record.closed).length,
    // Photos that were here without their picture and have it now.
    pictures: records.media.filter(({ x, out }) => x && !hasPicture(x) && hasPicture(out) && isLive(out)).length,
    // Photos that come without it, because the copy or the file left it out.
    withoutPicture: records.media.filter(({ x, out }) => !x && out.photoLeftOut && isLive(out)).length,
    stores,
  };
}
