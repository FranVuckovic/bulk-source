/**
 * The whole app under node:test, without a browser.
 *
 * js/app.js starts itself when it is imported, so its wiring was only ever
 * tested by reading its text. That shows that a function is mentioned. It does
 * not show that a tap reaches it, or that what it does survives a database that
 * is suddenly gone. This starts the real thing: the real modules, the real
 * plans, on the fake IndexedDB, with a page that is just enough to tap on.
 *
 * A `phone` is what stays when the app is closed: the databases, localStorage
 * and the files in the downloads. An `app` is one visit. Elements are looked up
 * in the HTML the app wrote, so a button that is not on the screen cannot be
 * tapped.
 *
 * No layout, no styles, no focus. Those are looked at in a real browser.
 */

import { readFile } from 'node:fs/promises';
import { FakeIndexedDB, FakeIDBKeyRange } from './fake-indexeddb.js';

const ROOT = new URL('../../', import.meta.url);
const PAGE = await readFile(new URL('index.html', ROOT), 'utf8');

/* ═══════════════════════════════════════════════════════════════════════
   The phone
   ═══════════════════════════════════════════════════════════════════════ */

class FakeStorage {
  constructor() {
    this.map = new Map();
    this.writes = 0;
    this.room = Infinity;
  }
  get length() {
    return this.map.size;
  }
  getItem(key) {
    return this.map.has(key) ? this.map.get(key) : null;
  }
  setItem(key, value) {
    const used = [...this.map].filter(([k]) => k !== key).reduce((sum, [k, v]) => sum + k.length + v.length, 0);
    if (used + key.length + String(value).length > this.room) {
      const error = new Error('The quota has been exceeded.');
      error.name = 'QuotaExceededError';
      throw error;
    }
    this.writes += 1;
    this.map.set(key, String(value));
  }
  removeItem(key) {
    this.map.delete(key);
  }
}

/**
 * The offline worker as a page sees it: who controls the page, being told when
 * that changes, and what the worker says. A page asks for it with `?sw=1`, as on
 * localhost.
 */
class FakeWorkers {
  constructor(phone) {
    this.phone = phone;
    this.controller = phone.hasWorker ? this.worker() : null;
    this.waiting = phone.newerBuild ? this.worker() : null;
    /** How often the page asked for it to be installed. */
    this.registered = 0;
    this.changed = [];
    this.listening = [];
  }
  worker() {
    return { state: 'installed', postMessage() {} };
  }
  addEventListener(type, handler) {
    if (type === 'controllerchange') this.changed.push(handler);
    if (type === 'message') this.listening.push(handler);
  }
  async register() {
    this.registered += 1;
    return this.getRegistration();
  }
  async getRegistration() {
    return { waiting: this.waiting, installing: null, addEventListener() {}, update: async () => {} };
  }
  /** The worker says something, like the version it serves. The page is drawn again. */
  say(data) {
    for (const hear of this.listening) hear({ data });
  }
  /** Chrome's clean-up deletes it, and the page that had it is told. */
  evict() {
    this.phone.hasWorker = false;
    this.controller = null;
    this.waiting = null;
    for (const tell of this.changed) tell({});
  }
  /** One that has just been installed takes the page over, or the one that waited. */
  takeOver() {
    this.phone.hasWorker = true;
    this.controller = this.worker();
    this.waiting = null;
    for (const tell of this.changed) tell({});
  }
}

export function createPhone() {
  const channels = new Set();
  /** How the pages of one app on one phone hear of each other. A test can be the other page. */
  class BroadcastChannel {
    constructor(name) {
      this.name = name;
      channels.add(this);
    }
    postMessage(data) {
      for (const other of channels) if (other !== this && other.name === this.name) later(() => other.onmessage?.({ data }), 0);
    }
    close() {
      channels.delete(this);
    }
  }
  return {
    BroadcastChannel,
    indexedDB: new FakeIndexedDB(),
    localStorage: new FakeStorage(),
    /** What the browser says when it is asked to keep the log, and how often it was. */
    keeps: false,
    askedToKeep: 0,
    downloads: [],
    downloadsWork: true,
    /** What happens to a shared file: null when no app takes files, or a function that gets it. */
    share: null,
    clipboard: '',
    /** Is the offline worker installed? Only a visit with `?sw=1` has to do with it. */
    hasWorker: false,
    /** And does a newer build wait beside it until he taps "Update now"? */
    newerBuild: false,
  };
}

/* ═══════════════════════════════════════════════════════════════════════
   A page made of strings
   ═══════════════════════════════════════════════════════════════════════ */

const unescape = (text) =>
  text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&minus;/g, '-').replace(/&amp;/g, '&');

const attributesOf = (tag) =>
  Object.fromEntries([...tag.matchAll(/([\w-]+)(?:="([^"]*)")?/g)].slice(1).map(([, name, value]) => [name, unescape(value ?? '')]));

const camel = (name) => name.replace(/-(\w)/g, (_, letter) => letter.toUpperCase());

/** What he would read: the text of some HTML, in one line. */
export const textOf = (html) =>
  unescape(html.replace(/<(style|svg)[\s\S]*?<\/\1>/g, '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').replace(/ ([.,:?])/g, '$1').trim();

/** Where the content of an element starts and ends. `tag` is its opening tag, or part of it. */
function insideOf(html, tag) {
  const open = new RegExp(`<(\\w+)[^>]*${tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[^>]*>`).exec(html);
  if (!open) return null;
  const from = open.index + open[0].length;
  const tags = new RegExp(`<(/?)${open[1]}\\b[^>]*>`, 'g');
  tags.lastIndex = from;
  for (let depth = 1, next; (next = tags.exec(html)); ) {
    depth += next[1] ? -1 : 1;
    if (!depth) return { from, to: next.index };
  }
  return { from, to: from };
}

class FakeElement {
  constructor(tag, attributes = {}, page = null) {
    this.tagName = tag.toUpperCase();
    this.attributes = attributes;
    this.page = page;
    this.id = attributes.id ?? '';
    this.dataset = Object.fromEntries(
      Object.entries(attributes).filter(([name]) => name.startsWith('data-')).map(([name, value]) => [camel(name.slice(5)), value])
    );
    this.value = attributes.value ?? '';
    this.checked = 'checked' in attributes;
    this.multiple = 'multiple' in attributes;
    this.disabled = 'disabled' in attributes;
    this.style = { setProperty() {} };
    const classes = new Set((attributes.class ?? '').split(/\s+/).filter(Boolean));
    this.classList = {
      add: (...names) => names.forEach((name) => classes.add(name)),
      remove: (...names) => names.forEach((name) => classes.delete(name)),
      contains: (name) => classes.has(name),
      toggle: (name, on = !classes.has(name)) => (on ? classes.add(name) : classes.delete(name), on),
    };
    this.html = '';
    this.children = new Map();
  }
  /** For the parts of a screen that are drawn again by themselves. */
  get innerHTML() {
    return this.holder ? this.holder.html.slice(this.inside().from, this.inside().to) : this.html;
  }
  set innerHTML(html) {
    if (this.holder) {
      const { from, to } = this.inside();
      this.holder.html = this.holder.html.slice(0, from) + html + this.holder.html.slice(to);
      return;
    }
    this.html = String(html);
    this.children = new Map();
  }
  inside() {
    return insideOf(this.holder.html, `id="${this.id}"`) ?? { from: 0, to: 0 };
  }
  get textContent() {
    return textOf(this.innerHTML);
  }
  set textContent(text) {
    this.innerHTML = String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;');
  }
  closest(selector) {
    if (/^\w+$/.test(selector)) return this.tagName === selector.toUpperCase() ? this : null;
    const name = /^\[([\w-]+)\]$/.exec(selector)?.[1];
    return name && name in this.attributes ? this : null;
  }
  click() {
    this.page?.onClick(this);
  }
  appendChild() {}
  remove() {}
  focus() {}
  addEventListener() {}
  querySelector() {
    return null;
  }
  querySelectorAll() {
    return [];
  }
  getBoundingClientRect() {
    return { top: 0, left: 0, width: 0, height: 0 };
  }
}

function createPage(phone, blobs) {
  const listeners = {};
  const listen = (type, handler) => (listeners[type] ??= []).push(handler);
  const page = {
    listeners,
    fixed: new Map(),
    hidden: false,
    /** An `<a download>` that is clicked is a file in the downloads; a file input opens the picker. */
    onClick(element) {
      if (element.tagName === 'A' && element.download) phone.downloads.push({ name: element.download, blob: blobs.get(element.href) });
      if (element.attributes.type === 'file') page.pickerFor = element;
    },
  };
  for (const [, tag, rest] of PAGE.matchAll(/<(\w+)([^>]*\bid="[^>]*)>/g)) {
    const attributes = attributesOf(`<${tag}${rest}`);
    page.fixed.set(attributes.id, new FakeElement(tag, attributes, page));
  }
  const body = new FakeElement('body', {}, page);
  page.document = {
    body,
    documentElement: new FakeElement('html', {}, page),
    get hidden() {
      return page.hidden;
    },
    getElementById(id) {
      if (page.fixed.has(id)) return page.fixed.get(id);
      for (const holder of page.holders()) {
        if (holder.children.has(id)) return holder.children.get(id);
        const found = new RegExp(`<(\\w+)([^>]*\\bid="${id}"[^>]*)>`).exec(holder.html);
        if (!found) continue;
        const element = new FakeElement(found[1], attributesOf(`<${found[1]}${found[2]}`), page);
        element.holder = holder;
        holder.children.set(id, element);
        return element;
      }
      return null;
    },
    createElement: (tag) => new FakeElement(tag, {}, page),
    querySelectorAll: () => [],
    querySelector: () => null,
    addEventListener: listen,
    removeEventListener() {},
  };
  page.window = {
    addEventListener: listen,
    removeEventListener() {},
    scrollTo() {},
    scrollY: 0,
    innerWidth: 360,
    innerHeight: 740,
    history: { state: null, pushState() {}, replaceState() {}, back() {} },
  };
  page.sheetIsOn = () => page.fixed.get('sheet').classList.contains('on');
  page.holders = () => [...(page.sheetIsOn() ? [page.fixed.get('pan')] : []), page.fixed.get('view')];
  return page;
}

/* ═══════════════════════════════════════════════════════════════════════
   One visit
   ═══════════════════════════════════════════════════════════════════════ */

const later = globalThis.setTimeout;
const never = globalThis.clearTimeout;
let visits = 0;

const wait = (ms) => new Promise((resolve) => later(resolve, ms));

/** The visit that is open. There is one screen, so there is one at a time. */
let current = null;

/** Read what the phone has stored, past the app. Looking must not create what is not there. */
export async function rowsOf(phone, store, name = 'bulk') {
  if (!phone.indexedDB.databases.has(name)) return [];
  const db = await new Promise((resolve, reject) => {
    const open = phone.indexedDB.open(name);
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  const tx = db.transaction([store], 'readonly');
  const rows = await new Promise((resolve) => {
    const all = tx.objectStore(store).getAll();
    all.onsuccess = () => resolve(all.result);
  });
  db.close();
  return rows;
}

export const settingOf = async (phone, key) => (await rowsOf(phone, 'settings')).find((row) => row.key === key)?.value;

/**
 * Open the app on a phone.
 *
 * Waits of half a second and more run fifty times as fast, so the second copy
 * is there after a moment. `at` sets the clock for a visit: a date, or nothing
 * for now.
 */
export async function openApp(phone = createPhone(), { at = null, search = '' } = {}) {
  await current?.close();
  const blobs = new Map();
  const page = createPage(phone, blobs);
  const { listeners } = page;
  const every = [];
  const timers = new Set();
  const errors = [];
  /** Android has stopped the page: what was waiting for its time is not run any more. */
  let stopped = false;

  const define = (name, value) => Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  define('document', page.document);
  define('window', page.window);
  define('location', {
    protocol: 'http:', hostname: 'localhost', search, href: `http://localhost/bulk/${search}`,
    reload() { page.reloaded = true; },
  });
  define('localStorage', phone.localStorage);
  define('indexedDB', phone.indexedDB);
  define('IDBKeyRange', FakeIDBKeyRange);
  define('HTMLInputElement', FakeElement);
  define('BroadcastChannel', phone.BroadcastChannel);
  define('requestAnimationFrame', (work) => later(work, 0));
  define('setInterval', (work) => every.push(work));
  define('clearInterval', () => {});
  define('setTimeout', (work, ms = 0, ...rest) => {
    if (ms < 500) return later(work, ms, ...rest);
    const timer = later(() => stopped || work(...rest), ms / 50);
    timers.add(timer);
    return timer;
  });
  define('navigator', {
    storage: {
      persisted: async () => phone.keeps,
      persist: async () => ((phone.askedToKeep += 1), phone.keeps),
      estimate: async () => ({ usage: 1000000, quota: 5000000000 }),
    },
    canShare: () => !!phone.share,
    share: async ({ files }) => phone.share(files[0]),
    clipboard: { writeText: async (text) => { phone.clipboard = text; } },
    ...(search.includes('sw=1') ? { serviceWorker: (page.workers = new FakeWorkers(phone)) } : {}),
  });
  define('fetch', async (url) => {
    const text = await readFile(new URL(String(url).replace(/^\.\//, ''), ROOT), 'utf8');
    return { ok: true, status: 200, statusText: 'OK', json: async () => JSON.parse(text) };
  });
  URL.createObjectURL = (blob) => {
    if (!phone.downloadsWork) throw new Error('no downloads here');
    const url = `blob:test/${blobs.size + 1}`;
    blobs.set(url, blob);
    return url;
  };
  URL.revokeObjectURL = () => {};

  const RealDate = globalThis.Date;
  let ahead = at ? RealDate.parse(at) - RealDate.now() : 0;
  if (at) {
    define('Date', class extends RealDate {
      constructor(...args) {
        super(...(args.length ? args : [RealDate.now() + ahead]));
      }
      static now() {
        return RealDate.now() + ahead;
      }
    });
  }

  const consoleError = console.error;
  const consoleWarn = console.warn;
  console.error = (...args) => errors.push(args[0]);
  console.warn = (...args) => errors.push(args[0]);

  const dispatch = (type, event = {}) => {
    for (const handler of listeners[type] ?? []) handler(event);
  };

  const app = {
    phone,
    page,
    errors,
    /** The screen, as text, and the sheet over it ('' when there is none). */
    screen: () => textOf(page.fixed.get('view').html),
    sheet: () => (page.sheetIsOn() ? textOf(page.fixed.get('pan').html) : ''),
    html: () => page.holders().map((holder) => holder.html).join('\n'),

    /** Wait until something is so. What takes longer than this does not happen. */
    async until(test, what) {
      for (let i = 0; i < 300; i++) {
        if (await test()) return;
        await wait(10);
      }
      throw new Error(`${what || test} did not happen.\n  screen: ${app.screen().slice(0, 400)}\n  sheet: ${app.sheet().slice(0, 600)}\n  errors: ${errors.join(' | ')}`);
    },
    /** Long enough for everything that is going to happen. */
    settle: (ms = 150) => wait(ms),

    has: (act, data = {}) => !!app.find(act, data),
    find(act, data = {}) {
      // Behind an open sheet nothing can be tapped.
      const holder = page.fixed.get(page.sheetIsOn() ? 'pan' : 'view');
      for (const [, tag, rest] of holder.html.matchAll(/<(\w+)([^>]*\bdata-act="[^>]*)>/g)) {
        const attributes = attributesOf(`<${tag}${rest}`);
        if (attributes['data-act'] !== act) continue;
        if (Object.entries(data).every(([key, value]) => attributes[`data-${key}`] === String(value))) {
          return new FakeElement(tag, attributes, page);
        }
      }
      return null;
    },
    /** Tap a button that is on the screen. */
    tap(act, data = {}) {
      const element = app.find(act, data);
      if (!element) throw new Error(`there is no "${act}" ${JSON.stringify(data)} to tap.\n  screen: ${app.screen().slice(0, 400)}\n  sheet: ${app.sheet().slice(0, 400)}`);
      dispatch('click', { target: element, preventDefault() {}, stopPropagation() {} });
      return element;
    },
    /** A tab at the bottom, which is part of the page itself. */
    goTo(tab) {
      dispatch('click', { target: new FakeElement('button', { 'data-act': 'tab', 'data-tab': tab }, page) });
    },
    openSettings() {
      dispatch('click', { target: new FakeElement('button', { 'data-act': 'settings' }, page) });
    },
    /** Type into a field: its id, or the name of what it is bound to. */
    type(name, value) {
      let element = page.document.getElementById(name);
      for (const holder of page.holders()) {
        const found = new RegExp(`<(\\w+)([^>]*\\bdata-(?:act-input|body-field|bind)="${name}"[^>]*)>`).exec(holder.html);
        if (!element && found) {
          const attributes = attributesOf(`<${found[1]}${found[2]}`);
          element = (attributes.id && page.document.getElementById(attributes.id)) || new FakeElement(found[1], attributes, page);
        }
      }
      if (!element) throw new Error(`there is no field "${name}"`);
      element.value = String(value);
      dispatch('input', { target: element });
      return element;
    },
    /**
     * Choose a file in the picker that is open. When the field it was opened from
     * has been drawn again meanwhile, the page never hears of the choice.
     */
    choose(name, bytes) {
      const element = page.pickerFor;
      if (!element) throw new Error('no picker is open');
      const isOnThePage = page.fixed.get(element.id) === element || element.holder?.children.get(element.id) === element;
      if (!isOnThePage) return;
      element.files = [{ name, arrayBuffer: async () => new Uint8Array(bytes).buffer }];
      dispatch('change', { target: element });
    },
    /** Leave the app without closing it, and come back. Android can stop the page in between. */
    leave({ andStop = false } = {}) {
      page.hidden = true;
      dispatch('visibilitychange');
      stopped = andStop;
    },
    comeBack() {
      page.hidden = false;
      stopped = false;
      dispatch('visibilitychange');
      dispatch('focus');
    },
    /** The phone has a signal again. */
    online: () => dispatch('online'),
    /** What runs every minute. */
    minute: () => every.forEach((work) => work()),
    /** Hours go by while the page stays open. Only in a visit that has a clock (`at`). */
    pass(hours) {
      ahead += hours * 3600000;
    },
    /** Close the page. What it had begun comes to its end first, and nothing of it runs after. */
    async close() {
      if (current !== app) return;
      current = null;
      dispatch('pagehide');
      stopped = true;
      await wait(100);
      for (const timer of timers) never(timer);
      for (const type of Object.keys(listeners)) delete listeners[type];
      // The page is gone, and its connections with it. Nobody is told.
      for (const db of phone.indexedDB.connections) Object.assign(db, { closed: true, onclose: null, onversionchange: null });
      console.error = consoleError;
      console.warn = consoleWarn;
      if (at) define('Date', RealDate);
    },
  };
  current = app;

  // The question mark makes it a new module: js/app.js starts when it is first
  // imported, and every visit is a first time.
  visits += 1;
  // A start that failed says so on the screen, and then lets the error go to the
  // browser's console. For the test runner that would be a failed test.
  const runner = process.listeners('unhandledRejection');
  const letGo = (error, ...rest) =>
    /Could not start/.test(app.screen()) ? errors.push(error) : runner.forEach((listener) => listener(error, ...rest));
  process.removeAllListeners('unhandledRejection').on('unhandledRejection', letGo);
  try {
    await import(`../../js/app.js?visit=${visits}`);
    await app.until(() => page.fixed.get('view').html, 'the first screen');
    await app.until(() => phone.askedToKeep > 0 || errors.length > 0 && /Could not start/.test(app.screen()), 'the end of the start');
  } catch (error) {
    await app.close();
    throw error;
  } finally {
    process.off('unhandledRejection', letGo);
    for (const listener of runner) process.on('unhandledRejection', listener);
  }
  return app;
}
