/**
 * What he does with the app, and what is on his phone afterwards.
 *
 * For tests that go the whole way: from a tap, through the real `app.js`, to
 * what is stored. See `app.js` beside this for the phone itself.
 */

import { createPhone, openApp, rowsOf } from './app.js';
import { ALL_STORES } from '../../js/db.js';
import { describeCopy } from '../../js/safety-copy.js';

/* ── what he does ─────────────────────────────────────────────────────── */

/** A phone with the app open and past the first question. */
export async function newPhone(options) {
  const phone = createPhone();
  // Most of these are not about the warning that the log can be deleted.
  phone.keeps = true;
  const app = await openApp(phone, options);
  app.tap('new-here');
  await app.until(() => app.has('tick'), 'the app opens');
  return { phone, app };
}

/** Open a set, put a load in it and tap "Log this set". `at` is the exercise and the set, from 0. */
export function tapSet(app, load, at) {
  const [si, i] = at.split(':');
  if (!app.has('open-step', { si, i })) app.tap('toggle-ex', { si });
  app.tap('open-step', { si, i });
  app.type('field-load', load);
  app.tap('save-step');
}

export async function logSet(app, load = 40, at = '0:0') {
  const before = (await rowsOf(app.phone, 'sets')).length;
  tapSet(app, load, at);
  await app.until(async () => (await rowsOf(app.phone, 'sets')).length > before && !app.sheet(), `set ${at} is stored`);
}

export async function finish(app) {
  app.tap('finish');
  if (app.has('do-finish')) app.tap('do-finish');
  await app.until(() => /Session saved/.test(app.sheet()), 'the workout is finished');
}

/** A whole workout, and its file. */
export async function train(app, load = 40) {
  await logSet(app, load);
  await finish(app);
  await app.until(() => /in your downloads/.test(app.sheet()), 'the file is made');
  app.tap('sheet-close');
}

export async function weighIn(app, kg) {
  const before = (await rowsOf(app.phone, 'daily')).length;
  app.goTo('body');
  app.type('bodyweight', kg);
  app.tap('save-daily');
  if (app.has('confirm-body-save')) app.tap('confirm-body-save');
  await app.until(async () => (await rowsOf(app.phone, 'daily')).length > before, 'the weigh-in is stored');
  await app.until(() => /Weigh-in saved/.test(app.sheet()), 'he is told');
}

/** Put the app away. The second copy is written at that moment. */
export async function putAway(app) {
  app.leave();
  await app.settle();
  await app.close();
}

/** Bring a file in, as far as the sheet that says what will happen. */
export async function choose(app, name, bytes) {
  app.tap('pick-import');
  app.choose(name, bytes);
  await app.until(() => app.sheet(), 'the sheet about the file');
}

/* ── what is stored ───────────────────────────────────────────────────── */

/** Every row, as a file would hold it. */
export const everything = async (phone) =>
  JSON.parse(JSON.stringify(Object.fromEntries(await Promise.all(ALL_STORES.map(async (store) => [store, await rowsOf(phone, store)])))));

export const copyOn = (phone, slot) => describeCopy(phone.localStorage, slot);
export const bytesOf = async (file) => new Uint8Array(await file.blob.arrayBuffer());
export const loadsOf = (sets) => sets.map((set) => set.load).sort((a, b) => a - b);
