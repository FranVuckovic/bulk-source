/**
 * export.js — the zip, written by hand.
 *
 * One zip holds CSVs for reading, JSON for restoring losslessly, and the photos
 * as files. A store-only zip is about sixty lines of header writing, which is a
 * far better trade than a dependency this app would have to carry for years.
 *
 * Data outlives the app. That is the whole reason this file exists: CSV so you,
 * Excel and any future tool can read it; JSON so a restore is exact; a format
 * version so a later version knows what it is looking at.
 */

import { ALL_STORES, FORMAT_VERSION } from './db.js';
import { DEFAULT_PLAN_ID, cycleSettingKeys } from './plans.js';
import { formatLong } from './dates.js';

/* ═══════════════════════════════════════════════════════════════════════
   The zip
   ═══════════════════════════════════════════════════════════════════════ */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** MS-DOS date and time, which is what a zip header wants. */
function dosStamp(date) {
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | (Math.floor(date.getSeconds() / 2) & 0x1f);
  const day = ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  return { time, day };
}

const utf8 = (text) => new TextEncoder().encode(text);

/**
 * Build a zip from [{ name, data }] where data is a Uint8Array. Stored, not
 * deflated — the CSVs are small and a compressor is another thing to get wrong.
 *
 * An entry can bring `packed`, the same data already run through `deflateRaw`,
 * and is then written compressed. The file saved after every workout does:
 * it is written several times a week to a phone that is short of space, and
 * short of space is how the log was lost. The checksum is always of the
 * unpacked data, so a wrong unpacking is refused whichever way it was written.
 */
export function makeZip(files, { date = new Date() } = {}) {
  const { time, day } = dosStamp(date);
  const chunks = [];
  const central = [];
  let offset = 0;

  for (const file of files) {
    const nameBytes = utf8(file.name);
    const crc = crc32(file.data);
    const size = file.data.length;
    const method = file.packed ? 8 : 0;
    const body = file.packed || file.data;

    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true); // local file header
    local.setUint16(4, 20, true); // version needed
    local.setUint16(6, 0x0800, true); // UTF-8 names
    local.setUint16(8, method, true); // 0 stored, 8 deflated
    local.setUint16(10, time, true);
    local.setUint16(12, day, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, body.length, true); // in the file
    local.setUint32(22, size, true); // unpacked
    local.setUint16(26, nameBytes.length, true);
    local.setUint16(28, 0, true);

    chunks.push(new Uint8Array(local.buffer), nameBytes, body);

    const entry = new DataView(new ArrayBuffer(46));
    entry.setUint32(0, 0x02014b50, true); // central directory header
    entry.setUint16(4, 20, true);
    entry.setUint16(6, 20, true);
    entry.setUint16(8, 0x0800, true);
    entry.setUint16(10, method, true);
    entry.setUint16(12, time, true);
    entry.setUint16(14, day, true);
    entry.setUint32(16, crc, true);
    entry.setUint32(20, body.length, true);
    entry.setUint32(24, size, true);
    entry.setUint16(28, nameBytes.length, true);
    entry.setUint32(42, offset, true);
    central.push(new Uint8Array(entry.buffer), nameBytes);

    offset += 30 + nameBytes.length + body.length;
  }

  const centralSize = central.reduce((sum, part) => sum + part.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); // end of central directory
  end.setUint16(8, files.length, true);
  end.setUint16(10, files.length, true);
  end.setUint32(12, centralSize, true);
  end.setUint32(16, offset, true);

  const all = [...chunks, ...central, new Uint8Array(end.buffer)];
  const total = all.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let cursor = 0;
  for (const part of all) {
    out.set(part, cursor);
    cursor += part.length;
  }
  return out;
}

/** Years of training take under a second. After this the browser is not going to answer. */
const PACKING_TAKES_AT_MOST = 20000;

/**
 * Compress, with what the browser has. `null` when it cannot, and the caller
 * then writes the bytes as they are: a bigger backup is still a backup.
 *
 * Backups wait for each other, so one that is never done would be the last one
 * this page makes, and nothing would say so.
 */
export async function deflateRaw(bytes, { CompressionStream = globalThis.CompressionStream } = {}) {
  let timer;
  try {
    const packing = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate-raw'));
    const tooLong = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('The browser does not answer')), PACKING_TAKES_AT_MOST);
    });
    return new Uint8Array(await Promise.race([new Response(packing).arrayBuffer(), tooLong]));
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/*
 * Undoing it is written out by hand (RFC 1951), and is synchronous on purpose.
 *
 * The browser has DecompressionStream, but it only answers later. `readZip`,
 * `parseImport` and everything that calls them would have to wait for it, and
 * a caller that forgot one `await` would hold a promise where it expects a
 * backup — which `importPolicy` reads as an archive with nothing in it. It
 * would also tie reading a backup to whichever browser is at hand on the day
 * the phone is lost. This needs nothing but the bytes, and takes a few
 * milliseconds for years of training.
 *
 * A mistake here cannot pass as data: the length is known beforehand, and both
 * callers check the checksum of what comes out.
 */
const LENGTHS = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LENGTH_BITS = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DISTANCES = [
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145,
  8193, 12289, 16385, 24577,
];
const DISTANCE_BITS = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CODE_LENGTH_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

/** A Huffman code from the length of each symbol's code, which is all deflate stores of it. */
function codeFrom(lengths) {
  const count = new Uint16Array(16);
  for (const length of lengths) if (length) count[length] += 1;
  const next = new Uint16Array(17);
  for (let length = 1; length <= 15; length++) next[length + 1] = next[length] + count[length];
  const symbols = new Uint16Array(lengths.length);
  lengths.forEach((length, symbol) => {
    if (length) symbols[next[length]++] = symbol;
  });
  return { count, symbols };
}

const FIXED_CODES = [
  codeFrom([...Array(144).fill(8), ...Array(112).fill(9), ...Array(24).fill(7), ...Array(8).fill(8)]),
  codeFrom(Array(30).fill(5)),
];

/** Unpack deflated bytes that hold exactly `size` bytes. Throws on anything else. */
export function inflateRaw(bytes, size) {
  const refuse = () => {
    throw new Error('the compressed data is damaged');
  };
  // Deflate cannot shrink anything below 1/1032. A damaged header can claim
  // four gigabytes, and asking for that much memory fails in stranger ways.
  if (!(size >= 0 && size <= bytes.length * 1032)) refuse();

  const out = new Uint8Array(size);
  let end = 0;
  let at = 0;
  let hold = 0;
  let held = 0;

  const bits = (need) => {
    while (held < need) {
      if (at >= bytes.length) refuse();
      hold |= bytes[at++] << held;
      held += 8;
    }
    const value = hold & ((1 << need) - 1);
    hold >>>= need;
    held -= need;
    return value;
  };

  const symbolIn = ({ count, symbols }) => {
    let code = 0;
    let first = 0;
    let index = 0;
    for (let length = 1; length <= 15; length++) {
      code |= bits(1);
      if (code - first < count[length]) return symbols[index + code - first];
      index += count[length];
      first = (first + count[length]) << 1;
      code <<= 1;
    }
    return refuse();
  };

  const codesInBlock = () => {
    const literals = bits(5) + 257;
    const distances = bits(5) + 1;
    const given = bits(4) + 4;
    const forLengths = new Uint8Array(19);
    for (let i = 0; i < given; i++) forLengths[CODE_LENGTH_ORDER[i]] = bits(3);
    const lengthCode = codeFrom(forLengths);

    const lengths = new Uint8Array(literals + distances);
    for (let i = 0; i < lengths.length; ) {
      const symbol = symbolIn(lengthCode);
      if (symbol < 16) {
        lengths[i++] = symbol;
        continue;
      }
      if (symbol === 16 && !i) refuse();
      const value = symbol === 16 ? lengths[i - 1] : 0;
      const times = symbol === 16 ? 3 + bits(2) : symbol === 17 ? 3 + bits(3) : 11 + bits(7);
      if (i + times > lengths.length) refuse();
      lengths.fill(value, i, i + times);
      i += times;
    }
    return [codeFrom(lengths.subarray(0, literals)), codeFrom(lengths.subarray(literals))];
  };

  for (let last = 0; !last; ) {
    last = bits(1);
    const kind = bits(2);
    if (kind === 3) refuse();

    if (kind === 0) {
      // Not compressed. It starts at the next whole byte, and its length is
      // written twice, the second time inverted.
      hold = 0;
      held = 0;
      const length = bits(16);
      if (bits(16) !== (length ^ 0xffff) || at + length > bytes.length || end + length > size) refuse();
      out.set(bytes.subarray(at, at + length), end);
      at += length;
      end += length;
      continue;
    }

    const [literalCode, distanceCode] = kind === 1 ? FIXED_CODES : codesInBlock();
    for (;;) {
      const symbol = symbolIn(literalCode);
      if (symbol === 256) break;
      if (symbol < 256) {
        if (end >= size) refuse();
        out[end++] = symbol;
        continue;
      }
      if (symbol > 285) refuse();
      const length = LENGTHS[symbol - 257] + bits(LENGTH_BITS[symbol - 257]);
      const far = symbolIn(distanceCode);
      if (far > 29) refuse();
      const distance = DISTANCES[far] + bits(DISTANCE_BITS[far]);
      if (distance > end || end + length > size) refuse();
      // Byte by byte: a run can reach into the bytes it is itself writing.
      for (const stop = end + length; end < stop; end++) out[end] = out[end - distance];
    }
  }
  if (end !== size) refuse();
  return out;
}

/** The zip is broken. Which part of it, and how, is for whoever looks into it: see `parseImport`. */
const damage = (what) => Object.assign(new Error(what), { isDamage: true });

/**
 * Read a zip back into { name → Uint8Array }, verifying each entry.
 *
 * The CRC in the local header is checked against the bytes actually read. A
 * truncated or altered archive fails here rather than restoring silently
 * corrupted training history.
 */
export function readZip(bytes, { verify = true } = {}) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const files = {};
  let cursor = 0;

  while (cursor + 4 <= bytes.length && view.getUint32(cursor, true) === 0x04034b50) {
    if (cursor + 30 > bytes.length) throw new Error('That zip is cut off. It was not downloaded or copied completely.');
    const flags = view.getUint16(cursor + 6, true);
    const method = view.getUint16(cursor + 8, true);
    const stored = view.getUint32(cursor + 18, true);
    const size = view.getUint32(cursor + 22, true);
    const nameLength = view.getUint16(cursor + 26, true);
    const extraLength = view.getUint16(cursor + 28, true);
    const nameStart = cursor + 30;
    const name = new TextDecoder().decode(bytes.subarray(nameStart, nameStart + nameLength));
    const dataStart = nameStart + nameLength + extraLength;

    // Bit 3: the sizes come after the data, so this header says zero. Reading
    // on would find an empty file and call it intact. Bulk never writes it; a
    // zip packed again on a computer can have it.
    if (flags & 8 || (method !== 0 && method !== 8)) {
      throw new Error('Another program packed that zip, in a way Bulk cannot read. Unpack it and choose the file data.json instead.');
    }
    if (dataStart + stored > bytes.length) throw damage(`${name} runs past the end of the archive`);

    let content = bytes.slice(dataStart, dataStart + stored);
    if (method === 8) {
      try {
        content = inflateRaw(content, size);
      } catch {
        throw damage(`${name} is corrupted — it cannot be unpacked`);
      }
    }
    if (verify) {
      const declared = view.getUint32(cursor + 14, true);
      const actual = crc32(content);
      if (declared !== actual) throw damage(`${name} is corrupted — its checksum does not match`);
    }
    files[name] = content;
    cursor = dataStart + stored;
  }
  return files;
}

/* ═══════════════════════════════════════════════════════════════════════
   CSV
   ═══════════════════════════════════════════════════════════════════════ */

/*
 * A blank cell is blank. It is never 0 and never the string "null" — the whole
 * point of storing blanks as blanks is that they survive the round trip out to
 * a spreadsheet and back.
 */
const cell = (value) => {
  if (value == null) return '';
  // An object goes out as JSON, and JSON is full of commas and quotes. It used
  // to be written unquoted, so `{"a":1,"b":2}` split into two columns and every
  // cell after it on that row moved one to the right.
  const text = typeof value === 'object' ? JSON.stringify(value) : String(value);
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

export function toCsv(rows, columns) {
  const header = columns.join(',');
  const body = rows.map((row) => columns.map((column) => cell(row[column])).join(','));
  return [header, ...body].join('\n') + '\n';
}

export const CSV_COLUMNS = Object.freeze({
  /*
   * `deletedAtISO` is on every store that has a bin. The CSVs carry binned and
   * swap-displaced rows as well as live ones — they are a copy of what is
   * stored — and without the column a spreadsheet counted every binned set as
   * work done. Filter on an empty `deletedAtISO` to get what the app shows.
   * New columns go on the end, so a sheet built on the old layout still lines up.
   */
  sessionLogs: ['id', 'dateISO', 'startedAt', 'endedAt', 'planId', 'sessionId', 'blockId', 'rotationIndex', 'bodyweight', 'sessionRpe', 'note', 'isPartial', 'timingReliable', 'status', 'cycleSequence', 'rotationPosition', 'deletedAtISO'],
  sets: ['id', 'sessionLogId', 'exerciseId', 'slotIndex', 'setIndex', 'load', 'bodyweightUsed', 'reps', 'rpe', 'rir', 'toFailure', 'isAmrap', 'formBreakdown', 'attemptResult', 'isIndexSet', 'isMyoRep', 'velocity', 'note', 'wasPrescribed', 'prescribedLoad', 'timestampISO', 'gripWidth', 'variantUsed', 'pauseStyle', 'deletedAtISO'],
  daily: ['dateISO', 'savedAtISO', 'bodyweight', 'scale', 'scaleNote', 'bodyfatPct', 'sleepHours', 'steps', 'mood', 'caffeine', 'note', 'deletedAtISO'],
  /*
   * Every measurement site, in the order the Body screen shows them, plus the
   * columns around them. Sites are only ever added; a row written before a site
   * existed simply has no value for it and the cell comes out empty, which is
   * what a CSV of an optional reading should look like.
   *
   * `test/measurements.test.js` asserts this list covers every site the app
   * offers, so adding one to the screen and forgetting it here is a failing
   * test rather than a column that silently vanishes from your backups.
   */
  measurements: [
    'dateISO',
    'savedAtISO',
    'timeOfDay',
    'timeOfDayNote',
    'waist',
    'chest',
    'shoulders',
    'armL',
    'armR',
    'armLFlex',
    'armRFlex',
    'forearmL',
    'forearmR',
    'quadL',
    'quadR',
    'neck',
    'note',
    'deletedAtISO',
  ],
  niggles: ['id', 'dateISO', 'site', 'severity', 'context', 'note', 'deletedAtISO'],
  media: ['id', 'dateISO', 'kind', 'exerciseId', 'load', 'reps', 'note', 'fileRef', 'deletedAtISO'],
  maxes: ['exerciseId', 'workingMax', 'conf', 'setAtISO', 'sourceSetId', 'blockId'],
  maxHistory: ['id', 'exerciseId', 'workingMax', 'conf', 'setAtISO', 'blockId', 'reason'],
});

/* ═══════════════════════════════════════════════════════════════════════
   Building and restoring
   ═══════════════════════════════════════════════════════════════════════ */

/** The stores a date range filters; everything else always travels whole. */
const DATED_STORES = Object.freeze(['sessionLogs', 'sets', 'daily', 'measurements', 'niggles', 'media']);

/** Export checkbox → the stores it covers. */
const CATEGORY_STORES = Object.freeze({
  sets: ['sessionLogs', 'sets'],
  daily: ['daily'],
  measurements: ['measurements'],
  niggles: ['niggles'],
  media: ['media'],
  maxes: ['maxes', 'maxHistory'],
});

const inRange = (dateISO, from, to) => {
  const day = (dateISO || '').slice(0, 10);
  if (from && day < from) return false;
  if (to && day > to) return false;
  return true;
};

/**
 * Everything selected, as a zip.
 *
 * `data` is the snapshot from db.snapshot(). Filtering happens here rather than
 * in the query so that a session and its sets can never be separated by a date
 * boundary — the sets go wherever their session goes.
 */
export function buildExport(snapshot, plan, { from = null, to = null, include = {} } = {}) {
  const want = {
    sets: true, daily: true, measurements: true, niggles: true,
    media: true, maxes: true, plan: true, ...include,
  };
  const data = snapshot.data;

  const logs = (data.sessionLogs || []).filter((log) => inRange(log.dateISO, from, to));
  const logIds = new Set(logs.map((log) => log.id));
  const sets = (data.sets || []).filter((set) => logIds.has(set.sessionLogId));
  const dated = (store) => (data[store] || []).filter((row) => inRange(row.dateISO, from, to));

  /*
   * A category that is not ticked is left OUT of the archive, not written as an
   * empty list. An empty list is a statement — "there are no sessions" — and a
   * restore believes it: unticking "Sets & sessions" produced a zip that, when
   * imported, deleted every session and set in the database.
   */
  const selected = {
    ...(want.sets ? { sessionLogs: logs, sets } : {}),
    ...(want.daily ? { daily: dated('daily') } : {}),
    ...(want.measurements ? { measurements: dated('measurements') } : {}),
    ...(want.niggles ? { niggles: dated('niggles') } : {}),
    ...(want.media ? { media: dated('media') } : {}),
    ...(want.maxes ? { maxes: data.maxes || [], maxHistory: data.maxHistory || [] } : {}),
    settings: data.settings || [],

    /*
     * Always, and never filtered by date.
     *
     * `cycles` is where you are in the 33 rotations. Without it a backup
     * restored onto a new phone has every session you have ever logged and no
     * idea which rotation you are on, so the plan starts again at 1.
     *
     * `auditLog` is the record of what was deleted and what a save replaced —
     * including the tape readings a wrongly dated write overwrote. Leaving it
     * out meant the one copy of a destroyed value lived only in the database it
     * was destroyed in.
     *
     * Both are small, and neither means anything sliced to a date range.
     */
    cycles: data.cycles || [],
    auditLog: data.auditLog || [],
  };

  /*
   * Which stores the archive holds only PART of, because the date range left
   * rows out. A restore merges these instead of replacing them, so a backup of
   * August cannot delete July. Worked out from what was actually dropped, not
   * from whether a range was typed: a range that happens to cover everything is
   * a complete backup and restores like one.
   */
  const partial = Object.keys(selected).filter(
    (store) => DATED_STORES.includes(store) && selected[store].length < (data[store] || []).length
  );

  const meta = {
    format: FORMAT_VERSION,
    exportedAtISO: new Date().toISOString(),
    app: 'Bulk',
    range: { from, to },
    included: want,
    partial,
    counts: Object.fromEntries(Object.entries(selected).map(([name, rows]) => [name, rows.length])),
  };

  /*
   * Photos are stored as bytes, never as a Blob: a Blob serialises to `{}` in
   * JSON, so v1's export dropped every image silently while reporting success.
   * The bytes become real files in the archive and data.json keeps only the
   * filename, which also keeps the JSON readable.
   */
  const photoFiles = [];
  const mediaForJson = (selected.media || []).map((item) => {
    const bytes = item.imageBytes instanceof Uint8Array ? item.imageBytes : null;
    const thumb = item.thumbBytes instanceof Uint8Array ? item.thumbBytes : null;
    const { imageBytes, imageBlob, thumbBytes, ...rest } = item;

    // The thumbnail is a separate file for the same reason as the full image:
    // a Uint8Array in JSON becomes {"0":255,"1":216,…}, which is roughly six
    // times the size and is not a JPEG when it comes back.
    const extension = (item.imageType || 'image/jpeg').includes('png') ? 'png' : 'jpg';
    let thumbFile = item.thumbFile ?? null;
    if (thumb) {
      thumbFile = `photos/${item.dateISO}-${item.id}-thumb.jpg`;
      photoFiles.push({ name: thumbFile, data: thumb });
    }

    if (!bytes) return { ...rest, photoFile: item.photoFile ?? null, thumbFile };

    const name = `photos/${item.dateISO}-${item.id}.${extension}`;
    photoFiles.push({ name, data: bytes });
    return { ...rest, photoFile: name, thumbFile };
  });

  const payload = { ...meta, data: { ...selected, ...(selected.media ? { media: mediaForJson } : {}) } };

  const files = [
    { name: 'meta.json', data: utf8(JSON.stringify(meta, null, 2)) },
    // The lossless copy. The CSVs are for reading; this is what a restore uses.
    { name: 'data.json', data: utf8(JSON.stringify(payload, null, 2)) },
    ...photoFiles,
  ];

  if (want.plan && plan) files.push({ name: 'plan.json', data: utf8(JSON.stringify(plan, null, 2)) });

  for (const [store, columns] of Object.entries(CSV_COLUMNS)) {
    if (!selected[store]?.length) continue;
    files.push({ name: `${store}.csv`, data: utf8(toCsv(selected[store], columns)) });
  }

  return { zip: makeZip(files), meta, files: files.map((f) => f.name), photos: photoFiles.length };
}

/**
 * The same snapshot without the pictures themselves. `photosLeftOut` on it says
 * how many.
 *
 * A photo is about a quarter of a megabyte. The second copy inside the browser
 * has room for a few megabytes in all, and a file after every workout that
 * carried every photo again would fill the phone it is there to protect. What
 * is known about each photo — its day, its note, its size — stays, marked
 * `photoLeftOut`, so that a restore can tell "the picture is not in this file"
 * from "there was never a picture". `applyImport` and `verifyAgainst` rely on
 * the mark; anything that joins two logs has to as well, or a row without its
 * picture replaces the row that has it.
 *
 * `photoFile` and `thumbFile` go too. A photo restored from a zip still carries
 * the names it had in there, and `parseImport` refuses a backup that names a
 * file it does not hold.
 */
export function withoutPhotoBytes(snapshot) {
  if (!Array.isArray(snapshot.data.media)) return { ...snapshot, photosLeftOut: 0 };
  let photosLeftOut = 0;
  const media = snapshot.data.media.map((row) => {
    const { imageBytes, thumbBytes, imageBlob, photoFile, thumbFile, ...rest } = row;
    if (!imageBytes?.length && !imageBlob) return rest;
    // Photos in the bin are not counted: he deleted them, so he is not told
    // that they are missing.
    if (!row.deletedAtISO) photosLeftOut += 1;
    return { ...rest, photoLeftOut: true };
  });
  return { ...snapshot, photosLeftOut, data: { ...snapshot.data, media } };
}

/**
 * The same snapshot without sets whose workout is not in it. `setsLeftOut` on
 * it says how many.
 *
 * `validateImport` refuses a whole log because of one such set, and that would
 * be found out on the day the backup is needed. There are two ways to get one.
 * The database was deleted under an open page, and the set logged next landed
 * alone in the new one. Or it came with a file from before v2.30, when
 * `snapshot` read the stores one after the other: a workout started in between
 * had its first set in the file and was not there itself. The app shows such a
 * set nowhere, so without it the backup holds everything he can see.
 */
export function withoutStraySets(snapshot) {
  const logs = new Set(snapshot.data.sessionLogs.map((log) => log.id));
  const sets = snapshot.data.sets.filter((set) => logs.has(set.sessionLogId));
  return { ...snapshot, setsLeftOut: snapshot.data.sets.length - sets.length, data: { ...snapshot.data, sets } };
}

/*
 * A Uint8Array written with JSON.stringify comes out as {"0":255,"1":216,…}.
 * That is what the plain JSON backup holds for every photo, so reading one back
 * turns that shape into bytes again rather than storing an object where the
 * app expects an image.
 */
const BYTE_FIELDS = ['imageBytes', 'thumbBytes'];
function reviveBytes(value) {
  if (!value || typeof value !== 'object' || value instanceof Uint8Array || Array.isArray(value)) return value;
  const keys = Object.keys(value);
  if (!keys.length || !keys.every((key, index) => key === String(index))) return value;
  return Uint8Array.from(keys.map((key) => value[key]));
}

/**
 * The plain JSON backup — `db.snapshot()` written as a file.
 *
 * It is what the app downloads before an import, before an erase, and from
 * every "Export a backup first" button. Until it could be read here, the one
 * file taken to protect against a bad restore was a file the restore refused.
 */
const DAMAGED = 'That file is damaged, or it was not downloaded completely. Nothing could be read from it.';

function parseJsonSnapshot(bytes) {
  let parsed;
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    // It starts like a backup, so the likely reason is half a file: a download
    // that stopped, or a copy that ran out of room.
    throw new Error(DAMAGED);
  }
  if (!parsed || typeof parsed !== 'object' || !parsed.data) {
    throw new Error('That JSON file has no data in it — it was not exported by Bulk.');
  }
  for (const rows of Object.values(parsed.data)) {
    if (!Array.isArray(rows)) continue;
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      for (const field of BYTE_FIELDS) if (field in row) row[field] = reviveBytes(row[field]);
    }
  }
  return parsed;
}

/**
 * Pull the lossless payload back out of a zip, or out of a plain JSON backup.
 *
 * What the file holds decides, never its name. The copy he sends off the phone
 * is the plain JSON in a file called .txt, because Chrome on Android refuses to
 * share a .json or a .zip.
 */
export function parseImport(bytes) {
  // A zip starts with "PK"; the JSON backup starts with "{" (after any
  // whitespace or a byte-order mark).
  const first = [...bytes.subarray(0, 8)].find((byte) => ![0x20, 0x09, 0x0a, 0x0d, 0xef, 0xbb, 0xbf].includes(byte));
  if (first === 0x7b) {
    const parsed = parseJsonSnapshot(bytes);
    if (parsed.format > FORMAT_VERSION) {
      throw new Error(`This backup came from a newer version of the app (format ${parsed.format}).`);
    }
    return parsed;
  }

  if (bytes[0] !== 0x50 || bytes[1] !== 0x4b) {
    throw new Error('That file is not a Bulk backup. The name of a backup starts with "bulk-".');
  }

  let files;
  try {
    files = readZip(bytes);
  } catch (error) {
    throw error.isDamage ? new Error(DAMAGED, { cause: error }) : error;
  }
  const payload = files['data.json'];
  if (!payload) throw new Error('This zip has no data.json — it was not exported by Bulk.');

  const parsed = JSON.parse(new TextDecoder().decode(payload));
  if (!parsed.data) throw new Error('data.json has no data in it.');
  if (parsed.format > FORMAT_VERSION) {
    throw new Error(`This export came from a newer version of the app (format ${parsed.format}).`);
  }

  // Put the photo bytes back on their records, so a restore is byte-for-byte.
  // Only when the archive carries photos at all: an absent store stays absent.
  if (!Array.isArray(parsed.data.media)) return parsed;
  parsed.data.media = parsed.data.media.map((item) => {
    const restored = { ...item };
    if (item.photoFile) {
      const bytes = files[item.photoFile];
      if (!bytes) throw new Error(`${item.photoFile} is referenced by the data but missing from the archive.`);
      restored.imageBytes = bytes;
    }
    if (item.thumbFile) {
      const bytes = files[item.thumbFile];
      if (!bytes) throw new Error(`${item.thumbFile} is referenced by the data but missing from the archive.`);
      restored.thumbBytes = bytes;
    }
    return restored;
  });

  return parsed;
}

/**
 * Restore into a database without a transaction, store by store. The app
 * restores through `applyImport`; this is the same policy for callers that
 * have no transaction, and it does not read the stored settings, so it applies
 * the backup's settings as they are. See THE IMPORT POLICY.
 */
export async function restore(db, parsed, { put, clearStore }) {
  const restored = {};
  const modes = importModes(parsed);
  for (const store of ALL_STORES) {
    const rows = parsed.data[store];
    if (!rows || !modes[store]) continue;
    if (modes[store] === 'replace') await clearStore(db, store);
    for (const row of rows) await put(db, store, row);
    restored[store] = rows.length;
  }
  return restored;
}

/*
 * THE IMPORT POLICY. The preview in ui/settings.js says the same thing in
 * words; change one and change the other.
 *
 * A backup is COMPLETE when it holds every category, every store, and nothing
 * was left out by a date range. Restoring it is a true restore: after the
 * safety copy, every store is emptied and refilled from the backup — sessions,
 * sets, body entries, maxes, rotations, settings, the open-session pointer, the
 * audit log. Whatever was logged after it was taken is gone (it is in the
 * safety copy). This is what a new phone, or an erase, needs.
 *
 * Anything else is PARTIAL — a category unticked, a range that left rows out,
 * or an archive written before archives said whether their range left anything
 * out (those carry `range` but no `partial`, so completeness cannot be shown,
 * and merging never loses anything). A partial backup is MERGED: every row it
 * holds lands over the same key and nothing else is touched. No store is
 * emptied. Its cycles are merged rather than replacing yours, and from its
 * settings everything is taken EXCEPT the pointers to where you are now —
 * which plan is active, which rotation each plan is on and when it started,
 * and which session is open — which keep their current values wherever this
 * database has them. Restoring an older partial backup over newer training
 * used to replace cycles and settings while merging sessions: rotation 7's
 * cycle vanished under its own open session, the chip went back to rotation
 * 6, and the open session lost its pointer.
 *
 * A backup that left the pictures out (`withoutPhotoBytes`) is still complete.
 * It says of every photo that it exists, and does not hold it. So a restore
 * keeps the picture this phone has wherever it is the same photo: "replace"
 * must not mean that last night's automatic backup empties the gallery.
 *
 * Either way, custom exercises are MERGED, never replaced: the backup's list
 * plus every one this database has that the backup does not. A set on an
 * exercise added since the backup otherwise came back as a raw id and dropped
 * out of the volume count.
 */

/** Settings that say where you are now, rather than how the app is set up. */
const POINTER_SETTINGS = new Set(['activePlanId', 'activeSessionLogId']);
export function isPointerSetting(key) {
  if (POINTER_SETTINGS.has(key)) return true;
  const planId = String(key).includes('@') ? String(key).split('@')[1] : DEFAULT_PLAN_ID;
  return Object.values(cycleSettingKeys(planId)).includes(key);
}

/** The backup's custom exercises, plus every current one it does not have. */
export function mergeCustomExercises(incoming, current) {
  const theirs = Array.isArray(incoming) ? incoming : [];
  const ids = new Set(theirs.map((x) => x?.id));
  return [...theirs, ...(Array.isArray(current) ? current : []).filter((x) => x && !ids.has(x.id))];
}

/**
 * The settings rows a restore writes, given what is stored now. `mode` is the
 * settings store's mode: `replace` writes these after emptying the store,
 * `merge` writes them over the rows already there.
 */
export function settingsForImport(incoming, current, mode) {
  const now = new Map((current || []).map((row) => [row.key, row]));
  const rows = (incoming || []).filter(
    (row) => row.key !== 'customExercises' && !(mode === 'merge' && isPointerSetting(row.key) && now.has(row.key))
  );
  const theirs = (incoming || []).find((row) => row.key === 'customExercises');
  const ours = now.get('customExercises');
  if (theirs || ours) rows.push({ key: 'customExercises', value: mergeCustomExercises(theirs?.value, ours?.value) });
  return rows;
}

/** "from 1 Mar 2027 to 30 Apr 2027", with one of the two left out when it is open. */
const spokenRange = ({ from, to }) => [from && `from ${formatLong(from)}`, to && `to ${formatLong(to)}`].filter(Boolean).join(' ');

/**
 * Whether an archive is a complete backup, and why not when it is not.
 * See THE IMPORT POLICY above.
 *
 * `mayBeComplete`: an export from an older version has a range, and does not say
 * if that left anything out. Untouched, its range was every day he had. It is
 * merged to be safe, and it is not called incomplete, because nobody knows.
 */
export function importPolicy(parsed) {
  const data = parsed?.data || {};
  const included = parsed?.included || {};
  const reasons = [];

  const skippedCategories = Object.keys(CATEGORY_STORES).filter((category) => included[category] === false);
  // An unticked category in an older archive was written as an empty list
  // beside `included: { sets: false }`; that list is ignored, not believed.
  const skipped = new Set(skippedCategories.flatMap((category) => CATEGORY_STORES[category]));
  if (skippedCategories.length) reasons.push(`it leaves out ${skippedCategories.join(', ')}`);

  const missing = ALL_STORES.filter((store) => !Array.isArray(data[store]) && !skipped.has(store));
  if (missing.length) reasons.push(`it has no ${missing.join(', ')}`);

  const ranged = parsed?.range?.from || parsed?.range?.to;
  const mayBeComplete = !!ranged && !Array.isArray(parsed?.partial) && !reasons.length;
  if (Array.isArray(parsed?.partial)) {
    if (parsed.partial.length) reasons.push(`its date range${ranged ? ` (${spokenRange(parsed.range)})` : ''} left out older or newer entries`);
  } else if (ranged) {
    reasons.push(`it has the days ${spokenRange(parsed.range)}`);
  }

  const complete = reasons.length === 0;
  const modes = {};
  for (const store of ALL_STORES) {
    if (!Array.isArray(data[store]) || skipped.has(store)) continue;
    modes[store] = complete ? 'replace' : 'merge';
  }
  return { complete, mayBeComplete, reasons, modes };
}

/**
 * What a restore does to each store the archive carries: `replace` (empty it
 * and refill from the archive) or `merge` (write the archive's rows over the
 * same keys and leave every other row alone). A store missing from the result
 * is not touched at all.
 */
export function importModes(parsed) {
  return importPolicy(parsed).modes;
}

/* ═══════════════════════════════════════════════════════════════════════
   Staged restore
   ═══════════════════════════════════════════════════════════════════════ */

/*
 * v1 restored the moment a file was chosen: each store was cleared and
 * repopulated one at a time, with no validation, no preview and no way back.
 * Importing into a populated database silently replaced settings and any store
 * the archive happened to contain, and a failure part-way through left some
 * stores emptied and others untouched.
 *
 * Restoring is now four separate steps — parse, validate, preview, apply — and
 * the apply step is one transaction across every store.
 */

/** Rows the app knows how to store, with the shape each one must have. */
const REQUIRED_FIELDS = {
  sessionLogs: ['dateISO'],
  sets: ['sessionLogId'],
  daily: ['dateISO'],
  measurements: ['dateISO'],
  niggles: ['dateISO'],
  media: ['dateISO'],
  maxes: ['exerciseId'],
  settings: ['key'],
  maxHistory: ['exerciseId'],
  cycles: ['sequence'],
  auditLog: [],
};

const isFiniteOrNull = (value) => value == null || (typeof value === 'number' && Number.isFinite(value));

/**
 * Check an archive before anything is written.
 *
 * Returns what would change and everything wrong with it. Nothing here touches
 * the database.
 *
 * `oddNumbers` is what to do about a number nobody can lift, weigh or sleep. A
 * file is refused for one, unless the caller says 'say'. The app does: it asks
 * about such a number and then saves what he typed, so "75 hours of sleep" can
 * be in his log. Refused here, it made every backup from that day on a file
 * that could not be restored, and nothing said so. It comes in as it is, he is
 * told, and the trends leave it out as they did before.
 */
export function validateImport(parsed, { current = {}, oddNumbers = 'refuse' } = {}) {
  const problems = [];
  const warnings = [];

  if (!parsed || typeof parsed !== 'object') return { ok: false, problems: ['That file is not a Bulk export.'] };
  if (parsed.format > FORMAT_VERSION) {
    problems.push(`Exported by a newer version of the app (format ${parsed.format} against ${FORMAT_VERSION}).`);
  }

  const data = parsed.data || {};
  for (const store of Object.keys(data)) {
    if (!ALL_STORES.includes(store)) {
      warnings.push(`"${store}" is not a store this version knows about; it will be ignored.`);
      continue;
    }
    const rows = data[store];
    if (!Array.isArray(rows)) {
      problems.push(`${store} is not a list of records.`);
      continue;
    }
    for (const [index, row] of rows.entries()) {
      if (!row || typeof row !== 'object') {
        problems.push(`${store}[${index}] is not a record.`);
        continue;
      }
      for (const field of REQUIRED_FIELDS[store] || []) {
        if (row[field] == null) problems.push(`${store}[${index}] has no ${field}.`);
      }
    }
  }

  // What is no record at all has been named above, and has nothing to look at.
  const recordsIn = (store) => (Array.isArray(data[store]) ? [...data[store].entries()] : []).filter(([, row]) => row && typeof row === 'object');

  // Ranges, so a corrupt or hand-edited file cannot poison the maths.
  const odd = [];
  for (const [index, set] of recordsIn('sets')) {
    if (!isFiniteOrNull(set.load)) problems.push(`sets[${index}] has an impossible load.`);
    else if (set.load != null && set.load < 0) odd.push(`sets[${index}] has an impossible load.`);
    if (!isFiniteOrNull(set.reps)) problems.push(`sets[${index}] has an impossible rep count.`);
    else if (set.reps != null && (set.reps < 0 || set.reps > 200)) odd.push(`sets[${index}] has an impossible rep count.`);
    if (set.rpe != null && (set.rpe < 1 || set.rpe > 10)) odd.push(`sets[${index}] has an RPE outside 1–10.`);
  }
  for (const [index, day] of recordsIn('daily')) {
    if (day.bodyweight != null && (day.bodyweight <= 0 || day.bodyweight > 400)) odd.push(`daily[${index}] has an impossible bodyweight.`);
    if (day.sleepHours != null && (day.sleepHours < 0 || day.sleepHours > 24)) odd.push(`daily[${index}] has impossible sleep hours.`);
  }
  if (oddNumbers !== 'say') problems.push(...odd);
  else if (odd.length) {
    warnings.push(
      odd.length === 1
        ? '1 number in it looks like a typing mistake. It stays as it is. You can correct it in the Log.'
        : `${odd.length} numbers in it look like typing mistakes. They stay as they are. You can correct them in the Log.`
    );
  }

  // Referential integrity: a set must belong to a session in the same archive.
  const logIds = new Set(recordsIn('sessionLogs').map(([, log]) => log.id));
  const orphans = recordsIn('sets').filter(([, set]) => !logIds.has(set.sessionLogId));
  if (orphans.length) problems.push(`${orphans.length} sets refer to a session the archive does not contain.`);

  // Duplicate logical sets would breach the unique index on apply.
  const keys = new Set();
  for (const [, set] of recordsIn('sets')) {
    const key = set.logicalKey ?? `${set.sessionLogId}:${set.slotIndex}:${set.setIndex}`;
    if (keys.has(key)) problems.push(`The archive contains two copies of set ${key}.`);
    keys.add(key);
  }

  const policy = importPolicy(parsed);
  const modes = policy.modes;
  const preview = ALL_STORES.map((store) => ({
    store,
    incoming: modes[store] ? data[store].length : null,
    existing: current[store] ?? 0,
    mode: modes[store] ?? null,
  })).filter((row) => row.incoming != null || row.existing);

  return {
    ok: problems.length === 0,
    problems,
    warnings,
    preview,
    modes,
    takenAtISO: parsed.takenAtISO ?? parsed.exportedAtISO ?? null,
    format: parsed.format,
    range: parsed.range ?? null,
    complete: policy.complete,
    mayBeComplete: policy.mayBeComplete,
    partialBecause: policy.reasons,
    photosLeftOut: parsed.photosLeftOut ?? 0,
    replaces: preview.filter((row) => row.mode === 'replace' && row.existing).map((row) => row.store),
    merges: preview.filter((row) => row.mode === 'merge').map((row) => row.store),
  };
}

/** What makes two rows the same photo. The note can be edited; these cannot. */
const PHOTO_MARKS = ['dateISO', 'kind', 'originalName', 'originalBytes', 'bytes', 'width', 'height'];

/** The incoming photo rows, each with the picture this phone already has for it. */
function keepPictures(incoming, current) {
  const marksOf = (row) => JSON.stringify(PHOTO_MARKS.map((field) => row[field] ?? null));
  const here = new Map(current.filter((row) => row.imageBytes?.length).map((row) => [marksOf(row), row]));
  return incoming.map((row) => {
    const same = row.photoLeftOut ? here.get(marksOf(row)) : null;
    if (!same) return row;
    const { photoLeftOut, ...rest } = row;
    return { ...rest, imageBytes: same.imageBytes, thumbBytes: same.thumbBytes ?? null };
  });
}

/**
 * Apply a validated archive in one transaction across every affected store.
 *
 * Either the whole restore lands or the database is untouched. Photos come back
 * as real bytes; settings are restored too, because a backup that silently
 * dropped your unit and increment is not a backup.
 */
export function applyImport(db, parsed, { withTransaction, request, stores = ALL_STORES }) {
  const data = parsed.data || {};
  const modes = importModes(parsed);
  const affected = stores.filter((store) => modes[store]);
  if (!affected.length) return Promise.resolve({});

  return withTransaction(db, affected, 'readwrite', async (handles) => {
    const list = [].concat(handles);
    const restored = {};

    for (const [index, store] of affected.entries()) {
      const handle = list[index];
      // A store the archive holds only part of is merged: its rows land over
      // the same keys and nothing outside them is touched. See importModes.
      // Settings are read first: the pointers a merge keeps, and the custom
      // exercises either kind of restore merges, are the ones stored now.
      // So are the photos, when the backup left their pictures out.
      const current =
        store === 'settings' || (store === 'media' && data.media.some((row) => row.photoLeftOut))
          ? await request(handle.getAll())
          : null;
      const rows =
        store === 'settings'
          ? settingsForImport(data.settings, current, modes.settings)
          : current
            ? keepPictures(data.media, current)
            : data[store];
      if (modes[store] === 'replace') await request(handle.clear());
      // All rows at once. One after the other, a year of training took sixteen
      // seconds on a slow phone, and he may well close the app before it is
      // done. Photos do go one by one: all their bytes together may not fit.
      if (store === 'media') for (const row of rows) await request(handle.put(row));
      else await Promise.all(rows.map(async (row) => request(handle.put(row))));
      restored[store] = data[store].length;
    }
    return restored;
  });
}

/**
 * Compare an archive against what is stored, by content rather than by count.
 *
 * v1 compared row counts only, so a backup with the same number of sets but
 * altered loads, reps or dates passed verification. This hashes the canonical
 * form of every record.
 */
export function verifyAgainst(parsed, snapshot) {
  const problems = [];

  /*
   * Image bytes are compared by length and checksum, not by their JSON — a
   * Uint8Array stringifies to {"0":255,"1":216,…}, which would make the
   * comparison both enormous and, once the archive's own bookkeeping keys are
   * added, always unequal. The bookkeeping keys are dropped for the same
   * reason: photoFile exists only inside the zip.
   */
  const IGNORED = new Set(['imageBlob', 'photoFile', 'thumbFile']);
  const digest = (bytes) => (bytes?.length ? `bytes:${bytes.length}:${crc32(bytes)}` : null);

  /*
   * A row whose picture was left out of the backup is compared without it, and
   * so is its row here. The picture is not in the file to be compared, and a
   * check that fails every backup the app makes by itself is one he learns to
   * ignore.
   */
  const BYTES = ['imageBytes', 'thumbBytes'];
  const bare = ({ imageBytes, thumbBytes, photoLeftOut, ...rest }) => `without its picture ${canonical(rest)}`;
  const inBackup = (row) => (row.photoLeftOut ? bare(row) : canonical(row));

  const canonical = (row) => {
    const flat = {};
    for (const [key, value] of Object.entries(row)) {
      if (IGNORED.has(key)) continue;
      flat[key] =
        value instanceof Uint8Array ? digest(value) : ArrayBuffer.isView(value) ? digest(new Uint8Array(value.buffer)) : value;
    }
    // Both byte fields are always present, whether or not the record has them.
    // A stored `imageBytes: null` against a backup that simply omits the key is
    // the same record, and reporting it as a difference would train you to
    // ignore the one time the verification is right.
    for (const key of BYTES) {
      if (flat[key] == null) flat[key] = null;
    }
    return JSON.stringify(flat, Object.keys(flat).sort());
  };

  const modes = importModes(parsed);
  for (const store of ALL_STORES) {
    const backup = parsed.data?.[store];
    const live = snapshot.data?.[store];
    if (!backup || !modes[store]) continue;
    if (!live) {
      problems.push(`${store} is in the backup but not in the database.`);
      continue;
    }

    // A ranged backup holds part of a store by design. Every row it has must
    // be here; the rows outside its range are not its business.
    const leftOut = backup.some((row) => row.photoLeftOut);
    if (modes[store] === 'merge') {
      const liveRows = new Set(live.flatMap((row) => (leftOut ? [canonical(row), bare(row)] : [canonical(row)])));
      const missing = backup.filter((row) => !liveRows.has(inBackup(row)));
      if (missing.length) problems.push(`${store}: ${missing.length} records in the backup are not stored as they are there.`);
      continue;
    }

    if (backup.length !== live.length) {
      problems.push(`${store}: ${backup.length} records in the backup against ${live.length} stored.`);
      continue;
    }

    const backupRows = new Set(backup.map(inBackup));
    const different = live.filter((row) => !backupRows.has(canonical(row)) && !(leftOut && backupRows.has(bare(row))));
    if (different.length) problems.push(`${store}: ${different.length} records differ in their contents.`);
  }

  return { ok: problems.length === 0, problems };
}
