/**
 * safety-copy.js — a second copy of the log, where Chrome does not clean up.
 *
 * Chrome deletes a site's databases when the phone is short of space, and in a
 * test it did so while the app was open. localStorage is not part of that
 * clean-up. So after every change the log is written there too: about two
 * thousand characters for each workout, where five million fit.
 *
 * It is a second copy in the same browser, not a backup. "Delete browsing data"
 * takes it, and so does losing the phone; the files in backup.js are for that.
 *
 * THE RULE. After a wipe the app used to open as if it were new, and nothing
 * said that training on in it was a mistake. A copy that simply follows the
 * database then replaces the last good log with a log of one workout. So before
 * the latest copy is replaced, it is compared with the log as it is now. If it
 * holds a workout or a weigh-in that the log neither has nor deleted on purpose,
 * it is set aside as `kept`. Nothing here overwrites or removes `kept` until he
 * has answered: put it back, or delete it.
 *
 * Nothing here throws. A second copy that fails must never be the reason a set
 * is not saved, so every answer is `ok: true`, or `ok: false` with a `reason`
 * for the code and a `message` for him.
 */

import { ALL_STORES, FORMAT_VERSION } from './db.js';
import { crc32, deflateRaw, inflateRaw, withoutPhotoBytes, withoutStraySets } from './export.js';
import { missingFrom } from './merge.js';

/** Raise it when a build could no longer read what an older one wrote, or the other way round. */
export const COPY_FORMAT = 1;

/*
 * Two places, and a mark that names the one set aside.
 *
 * Setting a copy aside only moves the mark; the copy itself stays where it is.
 * Writing it to a second place first would need room for two at the moment
 * there may be least of it, and removing it from the first place before that
 * would leave an instant with no copy at all.
 */
export const COPY_KEYS = Object.freeze({ a: 'bulk.copy.a', b: 'bulk.copy.b', kept: 'bulk.copy.kept' });

const MESSAGES = {
  none: 'There is no second copy.',
  damaged: 'The second copy is damaged and cannot be read.',
  newer: 'Bulk has a second copy, but a newer version made it. Update Bulk to read it.',
  full: 'There is no room for the second copy. Your log is fine.',
  waiting: 'An older copy is waiting for your answer. Until then the newest workouts are not in the second copy.',
  unavailable: 'This browser does not let Bulk keep a second copy.',
  failed: 'The second copy could not be made. Your log is fine.',
};
const no = (reason, more = {}) => ({ ok: false, reason, message: MESSAGES[reason], ...more });

/** Is there a copy at all, readable or not? Where the browser keeps none, there is none to talk about. */
export const isThere = (copy) => !!copy && (!!copy.ok || ['damaged', 'newer'].includes(copy.reason));

/** An error as an answer. `detail` is for whoever has to find out why, not for him. */
function failure(error, more = {}) {
  const full = ['QuotaExceededError', 'NS_ERROR_DOM_QUOTA_REACHED'].includes(error?.name);
  const reason = full ? 'full' : error?.name === 'SecurityError' ? 'unavailable' : 'failed';
  return no(reason, { detail: String(error?.message || error), ...more });
}

/** Which of the two places holds what. */
function places(storage) {
  const filled = ['a', 'b'].filter((place) => storage.getItem(COPY_KEYS[place]) != null);
  const mark = storage.getItem(COPY_KEYS.kept);
  // Two copies means that one of them was set aside, even if the mark is gone.
  const kept = filled.includes(mark) ? mark : filled.length === 2 ? 'a' : null;
  return { kept, latest: kept ? (kept === 'a' ? 'b' : 'a') : filled[0] ?? 'a' };
}

/* ═══════════════════════════════════════════════════════════════════════
   What is stored
   ═══════════════════════════════════════════════════════════════════════ */

const toBase64 = (bytes) => {
  let text = '';
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
};

const fromBase64 = (text) => {
  const raw = atob(text);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
};

const alive = (rows) => rows.filter((row) => !row.deletedAtISO);

/** Everything he puts in. A new database has settings and a rotation, and none of these. */
const LOGGED = ['sessionLogs', 'sets', 'daily', 'measurements', 'niggles', 'media', 'maxes', 'maxHistory'];

/** How many rows each store of a snapshot holds. */
export const countsIn = (data) => Object.fromEntries(ALL_STORES.map((store) => [store, data[store].length]));

/**
 * Is there nothing of his in a database with these counts?
 *
 * The one definition of an empty log: the second copy does not follow one, and
 * the app asks about one before it opens as if it were new. A count that is
 * missing is not known, and not known is not empty.
 */
export const isEmptyLog = (counts) => LOGGED.every((store) => counts?.[store] === 0);

/** The log, packed, with everything needed to say what it is and to prove it is whole. */
async function pack(snapshot, { appVersion, CompressionStream }) {
  const bare = withoutPhotoBytes(snapshot);
  const bytes = new TextEncoder().encode(JSON.stringify(bare));
  const packed = await deflateRaw(bytes, { CompressionStream });
  const workouts = alive(bare.data.sessionLogs);
  return {
    format: COPY_FORMAT,
    atISO: snapshot.takenAtISO ?? null,
    appVersion,
    counts: countsIn(bare.data),
    // These are what he is told, so without what is in the bin.
    workouts: workouts.length,
    weighIns: alive(bare.data.daily).length,
    measurements: alive(bare.data.measurements).length,
    newestWorkout: workouts.map((log) => String(log.localDate || log.dateISO || '').slice(0, 10)).sort().pop() || null,
    photosLeftOut: bare.photosLeftOut,
    setsLeftOut: bare.setsLeftOut,
    crc: crc32(bytes),
    bytes: bytes.length,
    packed: !!packed,
    payload: toBase64(packed || bytes),
  };
}

/** The bytes back out. Throws unless they are exactly the bytes that went in. */
function unpack({ payload, packed, bytes, crc }) {
  const stored = fromBase64(payload);
  const out = packed ? inflateRaw(stored, bytes) : stored;
  if (crc32(out) !== crc) throw new Error('the checksum does not match');
  return out;
}

/** What a copy says about itself, in plain values. */
const about = ({ atISO, appVersion, counts, workouts, weighIns, measurements, newestWorkout, photosLeftOut, setsLeftOut }) => ({
  atISO, appVersion, counts, workouts, weighIns, measurements, newestWorkout, photosLeftOut, setsLeftOut,
});

function envelopeIn(text) {
  if (text == null) return no('none');
  try {
    const envelope = JSON.parse(text);
    if (envelope.format > COPY_FORMAT) return no('newer');
    if (envelope.format === COPY_FORMAT && envelope.counts && envelope.payload) return { ok: true, envelope };
  } catch {
    // Half a copy, or something else entirely.
  }
  return no('damaged');
}

/** Unpack a copy and check it: the checksum, and that every store holds what it says. */
function open(text) {
  const found = envelopeIn(text);
  if (!found.ok) return found;
  const { envelope } = found;
  try {
    const snapshot = JSON.parse(new TextDecoder().decode(unpack(envelope)));
    if (snapshot.format > FORMAT_VERSION) return no('newer');
    const whole = Object.entries(envelope.counts).every(([store, count]) => snapshot.data[store].length === count);
    return whole ? { ok: true, ...about(envelope), snapshot } : no('damaged');
  } catch {
    return no('damaged');
  }
}

/* ═══════════════════════════════════════════════════════════════════════
   Writing
   ═══════════════════════════════════════════════════════════════════════ */

/*
 * One at a time, in the order they were asked for. Packing takes a moment, and
 * without this a copy started before the last set could finish after the copy
 * that has that set, and take its place.
 */
const turns = new WeakMap();
function inTurn(storage, work) {
  if (typeof storage?.getItem !== 'function') return Promise.resolve(no('unavailable'));
  const turn = (turns.get(storage) ?? Promise.resolve()).then(work).catch((error) => failure(error));
  turns.set(storage, turn);
  return turn;
}

/*
 * Opening the copy that is there costs as much as making the new one, and it
 * is nearly always the one this page wrote a few minutes ago. So one line is
 * remembered for every record it wrote that `missingFrom` could miss. While
 * each of them is still in the log, nothing can be missing. Only when one is
 * not does the copy get opened and compared properly.
 */
const lastWritten = new WeakMap();
const linesOf = (data, rowsOf) =>
  ['sessionLogs', 'sets', 'daily', 'measurements'].flatMap((store) =>
    rowsOf(data[store]).map((row) =>
      [store, row.id, row.operationId, row.startedAt, row.savedAtISO, row.dateISO].join('|')
    )
  );

/** Would replacing this copy lose something the log neither has nor deleted on purpose? */
function wouldLose(storage, text, snapshot, missing) {
  const last = lastWritten.get(storage);
  if (last?.text === text) {
    const here = new Set(linesOf(snapshot.data, (rows) => rows));
    if (last.lines.every((line) => here.has(line))) return false;
  }

  const older = open(text);
  // A damaged copy protects nothing, so a good one can take its place. One from
  // a newer version is whole, but nobody here can say what is in it.
  if (!older.ok) return older.reason === 'newer';
  try {
    return !!missing(older.snapshot, snapshot).any;
  } catch {
    // Not knowing is no reason to throw a log away.
    return true;
  }
}

/**
 * Bring the second copy up to date with the log.
 *
 * `snapshot` is what `db.snapshot()` returns or, better, a function that takes
 * one. The function is called when this write has its turn, so whatever changed
 * in the meantime — a set, an erase — is in it.
 */
export function writeCopy(storage, snapshot, { appVersion = null, missing = missingFrom, CompressionStream } = {}) {
  return inTurn(storage, async () => {
    const taken = typeof snapshot === 'function' ? await snapshot() : snapshot;
    // Part of a log is not a copy of it.
    if (!ALL_STORES.every((store) => Array.isArray(taken?.data?.[store]))) return no('failed');
    const now = withoutStraySets(taken);
    // An empty log is what a wipe looks like, and there is nothing in it to copy.
    if (isEmptyLog(countsIn(now.data))) return { ok: true, written: false, setAside: false };

    const envelope = await pack(now, { appVersion, CompressionStream });
    const text = JSON.stringify(envelope);
    // Read back with the same code that will read it on the day it is needed.
    // One that cannot be opened must not replace one that can.
    unpack(JSON.parse(text));

    /*
     * From here to the end nothing waits, so what is compared is what is
     * replaced: no other write of this page gets in between. Browsers do not
     * promise that for a second tab. One that does this at the same moment sees
     * the same good copy, moves the same mark and fills the same place.
     */
    const { latest, kept } = places(storage);
    const before = storage.getItem(COPY_KEYS[latest]);
    let place = latest;
    let setAside = false;
    if (before != null && wouldLose(storage, before, now, missing)) {
      if (kept) return no('waiting', { setAside });
      storage.setItem(COPY_KEYS.kept, latest);
      place = latest === 'a' ? 'b' : 'a';
      setAside = true;
    }

    try {
      storage.setItem(COPY_KEYS[place], text);
    } catch (error) {
      // A storage with no room refuses the new value and keeps the old one.
      return failure(error, { setAside });
    }
    lastWritten.set(storage, { text, lines: linesOf(now.data, alive) });
    return { ok: true, written: true, setAside, chars: text.length, ...about(envelope) };
  });
}

/* ═══════════════════════════════════════════════════════════════════════
   Reading, setting aside, deleting
   ═══════════════════════════════════════════════════════════════════════ */

const SLOTS = ['latest', 'kept'];

function textIn(storage, slot) {
  const at = SLOTS.includes(slot) ? places(storage)[slot] : null;
  return at ? storage.getItem(COPY_KEYS[at]) : null;
}

function reading(storage, slot, look) {
  if (typeof storage?.getItem !== 'function') return no('unavailable');
  try {
    return look(textIn(storage, slot));
  } catch (error) {
    return failure(error);
  }
}

/**
 * A copy, opened and checked. `snapshot` in the answer is what `parseImport`
 * returns for a file, so putting it back goes through the same import.
 *
 * It does not wait, so the app can ask before it draws anything.
 */
export const readCopy = (storage, slot = 'latest') => reading(storage, slot, open);

/** What a copy says about itself, without opening it: cheap enough for every start. */
export const describeCopy = (storage, slot = 'latest') =>
  reading(storage, slot, (text) => {
    const found = envelopeIn(text);
    return found.ok ? { ok: true, ...about(found.envelope) } : found;
  });

/**
 * Set the latest copy aside: "Start empty" keeps what was there.
 *
 * When an older one is already waiting for his answer both stay where they
 * are, and the answer says so. The next write will not touch either.
 */
export function keepCopy(storage) {
  return inTurn(storage, () => {
    const { latest, kept } = places(storage);
    if (storage.getItem(COPY_KEYS[latest]) == null) return kept ? { ok: true, setAside: false } : no('none');
    if (kept) return no('waiting');
    storage.setItem(COPY_KEYS.kept, latest);
    return { ok: true, setAside: true };
  });
}

/**
 * Delete a copy: 'kept' once he has answered, 'both' when he erases everything.
 *
 * It waits for a write that is under way, so an erase cannot be followed by a
 * copy of what was erased.
 */
export function dropCopy(storage, slot) {
  return inTurn(storage, () => {
    if (slot !== 'both' && !SLOTS.includes(slot)) return no('failed');
    const { latest, kept } = places(storage);
    if (slot !== 'kept') storage.removeItem(COPY_KEYS[latest]);
    if (slot !== 'latest') {
      // The copy before its mark. Stopped half way, the mark names an empty
      // place, which means the same as no mark.
      if (kept) storage.removeItem(COPY_KEYS[kept]);
      storage.removeItem(COPY_KEYS.kept);
    }
    return { ok: true };
  });
}
