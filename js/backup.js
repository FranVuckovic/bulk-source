/**
 * backup.js — the file after a workout, the copy that leaves the phone, and the
 * one line that says when something about them is not right.
 *
 * The second copy in safety-copy.js survives Chrome's clean-up. It does not
 * survive "Delete browsing data" or a lost phone. These files do. But a backup
 * that has to be remembered is an old one on the day it is needed, so the app
 * makes it by itself.
 *
 * Nothing here reads a clock, a database or a setting. The time and everything
 * else is passed in; bytes, names and plain values come out. The app downloads,
 * shares and remembers.
 */

import { ALL_STORES, FORMAT_VERSION } from './db.js';
import {
  deflateRaw, importPolicy, makeZip, parseImport, validateImport, withoutPhotoBytes, withoutStraySets,
} from './export.js';
import { daysBetween, localDate, localDateOf } from './dates.js';
import { isThere } from './safety-copy.js';

const utf8 = (text) => new TextEncoder().encode(text);
const two = (n) => String(n).padStart(2, '0');

/**
 * `bulk-backup-2027-05-14-190533.zip`, in the phone's own time.
 *
 * With the time in it, because Chrome stops and asks "download again?" about a
 * name it has already saved, and a question is where an automatic backup ends.
 * With the seconds, because the file after a workout and the one he saves by
 * hand right after it are often made in the same minute.
 */
export const backupName = (now, extension) =>
  `bulk-backup-${localDate(now)}-${two(now.getHours())}${two(now.getMinutes())}${two(now.getSeconds())}.${extension}`;

/* ═══════════════════════════════════════════════════════════════════════
   The two files
   ═══════════════════════════════════════════════════════════════════════ */

/** The settings that say a complete backup was made at this moment. */
export const backupStamp = (now) => ({ lastBackupAtISO: now.toISOString(), lastBackupISO: localDate(now) });

/**
 * The snapshot with a stamp in its settings, as they will be stored.
 *
 * The date of a backup belongs in that backup. Once it was written after the
 * snapshot, and every backup failed the app's own "verify a backup restores"
 * the moment it was taken. Written to the database first, it calls a backup
 * done that may still fail. So it goes into the file first, and the app stores
 * the same values when the file is on its way.
 */
export function withStamp(snapshot, stamp) {
  const settings = [
    ...snapshot.data.settings.filter((row) => !(row.key in stamp)),
    ...Object.entries(stamp).map(([key, value]) => ({ key, value })),
  ];
  return { ...snapshot, data: { ...snapshot.data, settings } };
}

/** What both files hold: every store, whole, without the pictures. */
function contentsOf(snapshot, { now, appVersion, stamp }) {
  // One missing store makes it a partial export, and a partial export must
  // never pass for a backup.
  if (!ALL_STORES.every((store) => Array.isArray(snapshot?.data?.[store]))) {
    throw new Error('The backup was not made, because part of the log could not be read.');
  }
  const bare = withoutPhotoBytes(withoutStraySets(withStamp(snapshot, stamp)));
  const meta = {
    format: snapshot.format ?? FORMAT_VERSION,
    kind: 'backup',
    exportedAtISO: now.toISOString(),
    app: 'Bulk',
    appVersion,
    range: { from: null, to: null },
    partial: [],
    workouts: snapshot.data.sessionLogs.filter((log) => !log.deletedAtISO).length,
    photosLeftOut: bare.photosLeftOut,
    setsLeftOut: bare.setsLeftOut,
    counts: Object.fromEntries(ALL_STORES.map((store) => [store, bare.data[store].length])),
  };
  return { meta, payload: { ...meta, data: bare.data } };
}

/**
 * Would this very app take the file back? Read the way an import reads it, from
 * the bytes, checksums and all: a backup that cannot be restored is found out
 * now, not on the day it is needed.
 */
export function canBeRestored(bytes) {
  try {
    return validateImport(parseImport(bytes), { oddNumbers: 'say' }).ok;
  } catch {
    return false;
  }
}

/**
 * The file saved after a workout: a complete backup in a small zip.
 *
 * Small matters. It is written several times a week to a phone whose lack of
 * space is what deleted the log. Compressed it is about a tenth of a megabyte;
 * without CompressionStream it is bigger and just as good.
 *
 * `restorable` is false when the app itself would refuse the file. It still
 * holds everything, so it is worth having, but it does not count as a backup.
 */
export async function buildBackup(snapshot, { now, appVersion = null, CompressionStream } = {}) {
  const stamp = backupStamp(now);
  const { meta, payload } = contentsOf(snapshot, { now, appVersion, stamp });

  const files = [
    { name: 'meta.json', data: utf8(JSON.stringify(meta, null, 2)) },
    { name: 'data.json', data: utf8(JSON.stringify(payload)) },
  ];
  for (const file of files) file.packed = await deflateRaw(file.data, { CompressionStream });

  const bytes = makeZip(files, { date: now });
  return { name: backupName(now, 'zip'), type: 'application/zip', bytes, meta, stamp, restorable: canBeRestored(bytes) };
}

/**
 * The copy he sends to himself: the same contents as plain JSON, named .txt.
 *
 * Chrome on Android offers no app for a .zip or a .json and refuses to share
 * them. A .txt goes anywhere. `parseImport` reads what is in the file and does
 * not look at the name.
 */
export function buildSendCopy(snapshot, { now, appVersion = null } = {}) {
  const stamp = { lastSentAtISO: now.toISOString() };
  const { meta, payload } = contentsOf(snapshot, { now, appVersion, stamp });
  const text = JSON.stringify(payload);
  return { name: backupName(now, 'txt'), type: 'text/plain', text, meta, stamp, restorable: canBeRestored(utf8(text)) };
}

/**
 * Does an export made by hand count as a backup? `meta` is what `buildExport`
 * returns with the zip. Only when a restore would take it for a complete one:
 * the same question, so the same rule answers it.
 */
export const isFullBackup = (meta) =>
  importPolicy({ ...meta, data: Object.fromEntries(Object.keys(meta?.counts || {}).map((store) => [store, []])) }).complete;

/* ═══════════════════════════════════════════════════════════════════════
   What is due, and what to say about it
   ═══════════════════════════════════════════════════════════════════════ */

const HOUR = 3600000;
/** A copy off the phone is asked for once a week, and "not now" lasts as long. So does switching the files off. */
export const QUIET_DAYS = 7;
export const WEIGH_IN_HOURS = 48;

/*
 * A moment that is still to come was written while the phone's clock was wrong.
 * Taken at its word it would call every workout backed up until the clock gets
 * there, so it counts as unknown. A few minutes are only a clock being set.
 */
function known(iso, now) {
  const at = Date.parse(iso ?? '');
  return at <= now.getTime() + HOUR / 12 ? new Date(at).toISOString() : null;
}

const daysSince = (iso, now) => daysBetween(localDateOf(iso), localDate(now));

/** When Finish was pressed. `endedAt` can be hours before it: see `finishTimes`. */
const finishedAt = (log) => Math.max(Date.parse(log.endedAt), Date.parse(log.finishPressedAt ?? log.endedAt));

/** Workouts finished after a moment, or ever. Not the open one, nor what is in the bin. */
const finishedAfter = (logs, iso) =>
  (logs || []).filter((log) => log.endedAt && !log.deletedAtISO && finishedAt(log) > (iso ? Date.parse(iso) : 0));

/** A weigh-in alone is worth a file when the last complete one is two days old. */
export function fileDueAfterWeighIn({ now, lastBackupAtISO }) {
  const last = known(lastBackupAtISO, now);
  return !last || now.getTime() - Date.parse(last) > WEIGH_IN_HOURS * HOUR;
}

/**
 * Is it time to send a copy off the phone? When none went for a week and there
 * were workouts since the last. Never sent counts from the first workout.
 */
export function sendDue({ now, logs, lastSentAtISO }) {
  const sentAtISO = known(lastSentAtISO, now);
  const since = finishedAfter(logs, sentAtISO);
  if (!since.length) return { due: false, days: null, workouts: 0, sentAtISO };
  const from = sentAtISO ?? new Date(Math.min(...since.map(finishedAt))).toISOString();
  const days = daysSince(from, now);
  return { due: days >= QUIET_DAYS, days, workouts: since.length, sentAtISO };
}

const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December',
];

const spokenDay = (date, now) =>
  `${date.getDate()} ${MONTHS[date.getMonth()]}${date.getFullYear() === now.getFullYear() ? '' : ` ${date.getFullYear()}`}`;

/** "14 May, 19:05" in the phone's own time, with the year when it is not this one. */
export function spokenTime(iso, now) {
  const date = new Date(iso ?? NaN);
  if (Number.isNaN(date.getTime())) return '';
  return `${spokenDay(date, now)}, ${two(date.getHours())}:${two(date.getMinutes())}`;
}

/**
 * "from December" or "from August to November", with the year where it is not
 * this one. `span` is two days, `{ from, to }`, and `today` one: all YYYY-MM-DD.
 */
export function spokenMonths(span, today) {
  if (!span?.from || !span.to) return '';
  const year = (day) => day.slice(0, 4);
  const month = (day) => MONTHS[Number(day.slice(5, 7)) - 1];
  const inYear = (day) => (year(day) === year(today) ? '' : ` ${year(day)}`);
  if (span.from.slice(0, 7) === span.to.slice(0, 7)) return `from ${month(span.from)}${inYear(span.from)}`;
  // One year said once is enough for both.
  const first = year(span.from) === year(span.to) ? '' : ` ${year(span.from)}`;
  const last = first ? ` ${year(span.to)}` : inYear(span.to);
  return `from ${month(span.from)}${first} to ${month(span.to)}${last}`;
}

/**
 * No backup file is known of. An export from before v2.30 left only its day, and
 * a part of the log left the same day as all of it. So it cannot count as a
 * backup, and saying "none yet" about it is not true either.
 */
function noFile(lastBackupISO, now) {
  const day = new Date(`${lastBackupISO ?? ''}T12:00:00`);
  return Number.isNaN(day.getTime())
    ? 'No complete backup file has been made yet.'
    : `Your last export was on ${spokenDay(day, now)}. Bulk cannot tell if everything was in it.`;
}

/** "1 workout", "58 workouts". */
export const count = (n, one, many) => `${n} ${n === 1 ? one : many}`;

/** "58 workouts", or the weigh-ins when that is all there is. */
export const whatIsIn = (copy) =>
  !copy.workouts && copy.weighIns ? count(copy.weighIns, 'weigh-in', 'weigh-ins') : count(copy.workouts, 'workout', 'workouts');

/**
 * "An older copy", or "A newer copy" when its last workout is later than the last
 * one here: that is what is left behind by replacing everything with an old file,
 * and calling it older is a reason to delete it.
 */
function whichCopy(kept, logs) {
  const last = (logs || []).map((log) => String(log.localDate || log.dateISO || '').slice(0, 10)).sort().pop();
  return last && kept.newestWorkout > last ? 'A newer copy' : 'An older copy';
}

/** When a copy was made. Nothing when it does not say, rather than half a sentence. */
const lastSaved = (copy, now, before, after = '') => (copy.atISO ? `${before}${spokenTime(copy.atISO, now)}${after}` : '');

/**
 * The one thing about his backups that most needs saying, or null.
 *
 * One line at most, the most serious first. Four warnings at once are read as
 * none, and an app that always warns is not believed on the day it matters.
 *
 * `kept` is what `describeCopy(storage, 'kept')` returns and `storage` what
 * `requestPersistentStorage` does. `copyProblem` is the answer of the last write
 * of the second copy when that failed. `saving` is true while a file is being
 * made after a workout: that workout is in no file yet, and it is not a problem.
 * `filesOff` is true when he switched the file after a workout off.
 */
export function backupStatus({
  now,
  logs = [],
  kept = null,
  storage = {},
  putAwayAtISO = null,
  copyProblem = null,
  lastBackupAtISO = null,
  lastBackupISO = null,
  lastSentAtISO = null,
  saving = false,
  filesOff = false,
}) {
  // An older copy waits. First, because what is in it is missing right now.
  if (kept?.ok) {
    return {
      kind: 'older-copy',
      text: `${whichCopy(kept, logs)} with ${whatIsIn(kept)} is still here.`,
      detail: lastSaved(kept, now, 'Last saved ', '.'),
      button: 'Add it to my log',
      canPutAway: false,
      workouts: kept.workouts,
      weighIns: kept.weighIns,
      atISO: kept.atISO,
    };
  }

  // The log can be deleted. Said before there is much in it, which is when it
  // helps most; not where the browser has no way to protect it.
  const putAway = known(putAwayAtISO, now);
  if (storage.supported && !storage.persisted && !(putAway && daysSince(putAway, now) < QUIET_DAYS)) {
    return {
      kind: 'not-protected',
      text: 'Chrome may delete your log when your phone is low on space.',
      detail: '',
      button: 'Protect it',
      canPutAway: true,
    };
  }

  // He switched the files off, so a warning after every workout would only be an
  // argument with him. Once a week it is a reminder.
  const lastBackup = known(lastBackupAtISO, now);
  const unsaved = finishedAfter(logs, lastBackup).length;
  const isEnough = filesOff && lastBackup && daysSince(lastBackup, now) < QUIET_DAYS;
  if (unsaved && !saving && !isEnough) {
    return {
      kind: 'not-in-a-file',
      // On the first day nothing is wrong yet, and the line says what to do.
      text: !lastBackup
        ? filesOff
          ? noFile(lastBackupISO, now)
          : 'Save one backup file now. After that, Bulk makes one after every workout.'
        : unsaved === 1
          ? 'Your last workout is in no backup file.'
          : `Your last ${unsaved} workouts are in no backup file.`,
      detail: lastBackup ? `The last file is from ${spokenTime(lastBackup, now)}.` : '',
      button: 'Save a file',
      canPutAway: false,
      workouts: unsaved,
      atISO: lastBackup,
    };
  }

  // What brings a deleted log back by itself is missing. He cannot make room for
  // it, so what helps is a copy somewhere else, and that is good for a week. An
  // older copy that waits for his answer was the first line above, unless Bulk
  // cannot read it: then it is in the way, and nothing said so.
  const sent = known(lastSentAtISO, now);
  const isBehind = copyProblem && (copyProblem.reason !== 'waiting' || isThere(kept));
  if (isBehind && logs.length && !(sent && daysSince(sent, now) < QUIET_DAYS)) {
    return {
      kind: 'no-second-copy',
      text: copyProblem.message,
      detail: 'Send a copy to yourself, to be safe.',
      button: 'Send a copy',
      canPutAway: false,
    };
  }

  const send = sendDue({ now, logs, lastSentAtISO });
  if (send.due) {
    return {
      kind: 'not-sent',
      // Never sent, or sent before the log was lost: it cannot tell which.
      text: send.sentAtISO
        ? `No copy was sent from this phone for ${send.days} days.`
        : 'Send a copy of your log to yourself, by email for example.',
      detail: send.sentAtISO ? 'Send one to yourself, so that your log is not only on this phone.' : 'Then it is not only on this phone.',
      button: 'Send a copy',
      canPutAway: false,
      workouts: send.workouts,
      days: send.days,
      atISO: send.sentAtISO,
    };
  }
  return null;
}

/**
 * The same things for Settings, where there is room to say all of them, also
 * when they are fine. Each is one sentence or two and whether it is as it
 * should be.
 *
 * `copy` is what `describeCopy(storage, 'latest')` returns, and `copyProblem`
 * the answer of the last write when that write failed: the copy is then still
 * there, and older than the log.
 */
export function backupFacts({
  now,
  logs = [],
  storage = {},
  copy = null,
  copyProblem = null,
  kept = null,
  lastBackupAtISO = null,
  lastBackupISO = null,
  lastSentAtISO = null,
}) {
  const facts = [];

  if (isThere(kept)) {
    facts.push({
      kind: 'older-copy',
      ok: false,
      canBeAdded: kept.ok,
      text: kept.ok
        ? `${whichCopy(kept, logs)} with ${whatIsIn(kept)} is still here${lastSaved(kept, now, ', last saved ')}.`
        : kept.reason === 'newer'
          ? 'An older copy is still here, but a newer version of Bulk made it. Update Bulk to read it.'
          : 'An older copy is still here, but it is damaged. Bulk cannot read it.',
    });
  }

  facts.push({
    kind: 'protected',
    ok: !!storage.persisted,
    text: storage.persisted
      ? 'Chrome does not delete your log when your phone is low on space. A lost phone or deleted browsing data can still take it.'
      : storage.supported
        ? 'Chrome may delete your log when your phone is low on space.'
        : 'This browser cannot promise to keep your log.',
  });

  const inCopy = copy?.ok ? `The second copy in Chrome has ${whatIsIn(copy)}${lastSaved(copy, now, ', last saved ')}.` : '';
  const without = copy?.ok && copy.photosLeftOut ? ` ${count(copy.photosLeftOut, 'photo is', 'photos are')} not in it.` : '';
  facts.push({
    kind: 'second-copy',
    ok: !!copy?.ok && !copyProblem,
    text: [copyProblem?.message ?? (copy?.ok ? '' : copy?.message ?? 'There is no second copy.'), inCopy + without].filter(Boolean).join(' '),
  });

  const lastBackup = known(lastBackupAtISO, now);
  const unsaved = finishedAfter(logs, lastBackup).length;
  facts.push({
    kind: 'file',
    ok: !!lastBackup && !unsaved,
    text: lastBackup
      ? `Last backup file made: ${spokenTime(lastBackup, now)}. Look for it in your downloads.${
          unsaved ? ` ${count(unsaved, 'workout since then is', 'workouts since then are')} in no file.` : ''
        }`
      : noFile(lastBackupISO, now),
  });

  const send = sendDue({ now, logs, lastSentAtISO });
  facts.push({
    kind: 'sent',
    ok: !!send.sentAtISO && !send.due,
    text: send.sentAtISO
      ? `Last copy sent from this phone: ${spokenTime(send.sentAtISO, now)}.`
      : 'Bulk does not know of a copy that you sent to yourself.',
  });
  return facts;
}
