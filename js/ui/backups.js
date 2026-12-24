/**
 * ui/backups.js — everything he reads and taps about the copies of his log.
 *
 * The question when the log is gone, the one line on Train, the list in
 * Settings and in the Log, and the sheet that says what an import will do.
 *
 * What is true and what is due is worked out in backup.js, merge.js and app.js.
 * This puts it into words: short ones, without the names of the parts. He reads
 * this on the day his log is missing.
 */

import { escape, flag, openSheet, closeSheet } from './components.js';
import { count, spokenMonths } from '../backup.js';
import { isThere } from '../safety-copy.js';

const main = (text) => `<p style="text-align:center;margin:14px 0 4px;font-size:14px;color:var(--ink)">${text}</p>`;
const aside = (text) => `<p style="text-align:center;font-size:13px">${text}</p>`;
const done = (label = 'Done') => `<button class="big mt" data-act="sheet-close">${label}</button>`;

const THINGS = [
  ['workouts', 'workout', 'workouts'],
  ['weighIns', 'weigh-in', 'weigh-ins'],
  ['measurements', 'measurement', 'measurements'],
  ['niggles', 'niggle', 'niggles'],
  ['photos', 'photo', 'photos'],
];

/** A number stays on one line with what it counts: "1 workout", "24 December". */
const together = (text) => escape(text).replace(/(\d) (?=[A-Za-z])/g, '$1\u00a0');

/** "72 workouts, 40 weigh-ins and 3 photos", without the ones there are none of. */
function whatThereIs(numbers) {
  const parts = THINGS.filter(([key]) => numbers?.[key]).map(([key, one, many]) => together(count(numbers[key], one, many)));
  return parts.length < 2 ? parts.join('') : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`;
}

/** Is all of that one single thing? "1 weigh-in stays", and everything else "stay". */
const isOne = (numbers) => THINGS.reduce((sum, [key]) => sum + (numbers?.[key] || 0), 0) === 1;

/** "The picture of 1 photo is", "The pictures of 3 photos are": `verb` in both forms. */
const pictures = (n, [one, many]) => (n === 1 ? `The picture of 1 photo ${one}` : `The pictures of ${n} photos ${many}`);
const ARE = ['is', 'are'];
const WERE = ['was', 'were'];

/*
 * A slow phone takes a moment to add a year of training. The button says so,
 * and does not take a second tap meanwhile.
 */
async function whileBusy(event, label, work) {
  const button = event?.target?.closest?.('button');
  const before = button?.textContent;
  if (button) Object.assign(button, { textContent: label, disabled: true });
  try {
    return await work();
  } finally {
    if (button) Object.assign(button, { textContent: before, disabled: false });
  }
}

/* ═══════════════════════════════════════════════════════════════════════
   The question, on screen instead of the app
   ═══════════════════════════════════════════════════════════════════════ */

const GONE = `<div class="nm">Your log is gone from this phone</div>
    <p>The app didn't delete it: Chrome probably did, to free up space.</p>`;

export function questionView(state) {
  const { question } = state;

  if (question.kind === 'new') {
    return `<div class="shead">
      <div class="nm">Bulk is empty on this phone</div>
      <p>Did you use it before?</p>
      <button class="big mt" data-act="pick-import">Restore a backup</button>
      <button class="big ghost mt" data-act="new-here">I'm new here</button>
      <p class="hint">A backup is a file that starts with "bulk-". Look in the downloads on your phone.</p></div>`;
  }

  if (question.kind === 'unreadable') {
    return `<div class="shead">${GONE}
      <p>${escape(question.message)}</p>
      <button class="big mt" data-act="pick-import">Restore from a file</button>
      <button class="big ghost mt" data-act="start-empty">Start empty</button>
      <p class="hint">The copy stays on this phone. You find it in Settings, Data &amp; backups.</p></div>`;
  }

  // Found out while the page was open: it still has everything, up to now.
  const now = question.slot === 'memory';
  return `<div class="shead">${GONE}
    <p>${question.inMemoryOnly ? 'The open app still has it' : 'I kept a second copy'}: <b>${together(question.has)}</b>${
      now || !question.savedAt ? '' : `, last saved ${together(question.savedAt)}`
    }.${question.openWorkout ? ' The workout you were doing is in it too.' : ''}</p>
    ${
      question.lostTap
        ? '<p>The last thing you tapped was not saved. Put the log back, then do it again.</p>'
        : question.halfTyped
          ? '<p>The set you were typing is not saved yet. Put the log back, then open that set again.</p>'
          : ''
    }
    ${question.photosLeftOut ? `<p>${pictures(question.photosLeftOut, ARE)} not in it.</p>` : ''}
    ${question.picturesHere ? `<p>${pictures(question.picturesHere, ['comes', 'come'])} back only with "Put it back".</p>` : ''}
    ${question.older ? `<p>An older copy with ${together(question.older)} is here too. You can add it later.</p>` : ''}
    <button class="big mt" data-act="copy-put-back">Put it back</button>
    ${question.inMemoryOnly ? '' : '<button class="big ghost mt" data-act="pick-import">Restore from a file</button>'}
    <button class="big ghost mt" data-act="start-empty">Start empty</button>
    <p class="hint">${
      question.inMemoryOnly
        ? 'Do not close Bulk before you put it back. There is no second copy.'
        : 'If you start empty, the copy stays on this phone. You find it in Settings, Data &amp; backups.'
    }</p></div>`;
}

/* ═══════════════════════════════════════════════════════════════════════
   The line on Train, the list in Settings, the note after a workout
   ═══════════════════════════════════════════════════════════════════════ */

/** The button that solves each of them. */
const SOLVE = {
  'older-copy': 'data-act="older-copy-add"',
  'not-protected': 'data-act="protect"',
  'no-second-copy': 'data-act="send-copy"',
  'not-in-a-file': 'data-act="save-file"',
  'not-sent': 'data-act="send-copy"',
};

/** What is in the line now. Empty when all is well. */
export function statusLine(state) {
  const line = state.backupLine;
  if (!line) return '';
  return `<div class="flag f-warn" style="margin-bottom:12px"><i>!</i><span>${together(line.text)}${
    line.detail ? ` ${together(line.detail)}` : ''
  }
    <span class="mini" style="margin-top:8px"><button ${SOLVE[line.kind]}>${escape(line.button)}</button>${
      line.canPutAway ? '<button data-act="protect-later">Not now</button>' : ''
    }</span></span></div>`;
}

/** Its place on the page. Always there, so that it can appear and go by itself. */
export const statusPlace = (state) => `<div id="backup-line">${statusLine(state)}</div>`;

/** The word above the list. "Healthy" over a line with a warning in it was believed, and the line was not read. */
export const health = (state) =>
  state.integrity?.ok && (state.demo || (state.backupFacts || []).every((fact) => fact.ok)) ? 'Healthy' : 'Needs attention';

/** One line for each copy there is or should be, also when it is fine. */
export function factLines(state) {
  return (state.backupFacts || [])
    .map((fact) => {
      const buttons =
        fact.kind === 'older-copy'
          ? `${fact.canBeAdded ? '<button data-act="older-copy-add">Add it to my log</button>' : ''}<button data-act="older-copy-delete">Delete that copy</button>`
          : fact.kind === 'protected' && !fact.ok && state.storage.supported
            ? '<button data-act="protect">Protect it</button>'
            : '';
      return flag(
        fact.ok ? 'ok' : 'warn',
        fact.ok ? '✓' : '!',
        `${together(fact.text)}${buttons ? `<span class="mini" style="margin-top:8px">${buttons}</span>` : ''}`
      );
    })
    .join('');
}

/** The copies and what to do about them: the top half of Data & backups, in Settings and in the Log. */
export function panel(state) {
  if (state.demo) {
    return '<p class="hint" style="margin-top:0">No copies and no backup files are made of the demo, only of your real log.</p>';
  }
  const on = state.settings.backupAfterWorkout !== false;
  return `<div id="backup-facts">${factLines(state)}</div>
    <button class="big mt" data-act="send-copy">Send a copy</button>
    <p class="hint">Opens the list of your apps. Send the file to yourself, by email for example, so that your log is not
    only on this phone.</p>
    <button class="big ghost mt" data-act="save-file">Save a backup file</button>
    <div class="mt"><label>Save a backup file after every workout</label>
      <div class="seg tall">
        <button class="${on ? 'on' : ''}" data-act="file-after-workout" data-id="on">On</button>
        <button class="${on ? '' : 'on'}" data-act="file-after-workout" data-id="off">Off</button></div>
      <p class="hint">${
        on
          ? `The file goes to your downloads. A weigh-in saves one too when the last file is older than two days.
      Everything is in it except the pictures: export a zip to save those as well.`
          : 'No files are made now. Bulk reminds you when the last one is a week old.'
      }</p></div>
    <p class="hint">If Bulk does not open at the gym, wait for a signal. Do not delete anything in Chrome.</p>`;
}

/** Where a sheet says what became of the file. `sayAboutFile` in app.js writes into it. */
export const fileNote = (state) =>
  `<p id="file-note" style="text-align:center;font-size:13px;margin:6px 0 0">${escape(state.fileNote || '')}</p>`;

/** The offer after a workout, only when one is due. Every time would soon be never. */
export const sendWhenDue = (state) =>
  state.sendDue?.due
    ? `<div id="send-offer"><button class="big ghost mt" data-act="send-copy">Send a copy</button>
       <p class="hint" style="text-align:center">${
         state.sendDue.sentAtISO
           ? `The last copy was sent ${count(state.sendDue.days, 'day', 'days')} ago. Send one, so that you still have your log`
           : 'Send a copy of your log to yourself, by email for example. Then you still have it'
       } if you lose the phone.</p></div>`
    : '';

/* ═══════════════════════════════════════════════════════════════════════
   Before an import, and after it
   ═══════════════════════════════════════════════════════════════════════ */

/** What adding does, one sentence each, most important first. `adds` is the report of `combine`. */
function whatHappens(state, { copy, adds }) {
  const here = copy ? 'in the copy' : 'in the backup';
  const says = [];
  const { added, moreSets, keeps, staying, changed, binned } = adds;

  const { workouts, ...others } = added;
  if (workouts) {
    const months = spokenMonths(added.workoutSpan, state.todayISO);
    says.push(`<b>${count(workouts, 'workout', 'workouts')}</b>${months ? ` ${escape(months)}` : ''} will be added.`);
    if (whatThereIs(others)) says.push(`${whatThereIs(others)} too.`);
  } else if (whatThereIs(others)) says.push(`<b>${whatThereIs(others)}</b> will be added.`);
  else if (!moreSets.sets) says.push(`There are no new workouts or weigh-ins ${here}.${adds.pictures ? '' : ' Only small things are new, like settings.'}`);
  if (moreSets.sets) {
    says.push(`<b>${count(moreSets.sets, 'set', 'sets')}</b> will be added to ${moreSets.workouts === 1 ? 'a workout' : 'workouts'} you already have.`);
  }
  if (adds.pictures) says.push(`${pictures(adds.pictures, ['will', 'will'])} be back.`);
  if (adds.finishedThere) says.push(`Workout ${escape(state.activeLog?.sessionId)} is finished ${here}, so it will be finished here too.`);

  // Every workout he has here, in one number. With "your 1 workout stays" and
  // "4 are in both", somebody who has 5 looks for the other four.
  const mine = `Your <b>${count(keeps.workouts, 'workout', 'workouts')}</b>`;
  if (keeps.workouts && keeps.inBoth === keeps.workouts) says.push(`${mine} ${keeps.workouts === 1 ? 'is' : 'are'} ${here} too.`);
  else if (keeps.workouts) {
    const months = keeps.inBoth ? '' : spokenMonths(staying.workoutSpan, state.todayISO);
    says.push(
      `${mine}${months ? ` ${escape(months)}` : ''} ${keeps.workouts === 1 ? 'stays' : 'stay'}.${
        keeps.inBoth ? ` ${keeps.inBoth} of them ${keeps.inBoth === 1 ? 'is' : 'are'} ${here} too.` : ''
      }`
    );
  } else if (whatThereIs(staying)) says.push(`Your ${whatThereIs(staying)} ${isOne(staying) ? 'stays' : 'stay'}.`);
  if (changed.differing) {
    says.push(`${count(changed.differing, 'entry is', 'entries are')} in both, but different. The one that was changed last stays.`);
  }
  if (whatThereIs(binned)) says.push(`Deleted before, so ${isOne(binned) ? 'it goes' : 'they go'} to the bin: ${whatThereIs(binned)}.`);
  if (whatThereIs(adds.stayBinned)) says.push(`Deleted before, so ${isOne(adds.stayBinned) ? 'it stays' : 'they stay'} in the bin: ${whatThereIs(adds.stayBinned)}.`);
  if (adds.closedWorkouts) says.push(`${count(adds.closedWorkouts, 'workout was', 'workouts were')} not finished ${here}. That is added as finished.`);

  for (const move of adds.rotations.slice(0, 4)) {
    says.push(
      `${escape(state.plans?.[move.planId]?.meta.name || move.planId)}: rotation ${move.from} ${
        move.side === 'current' ? 'on this phone' : here
      } becomes rotation ${move.to}, because it came later.`
    );
  }
  const { plan } = adds;
  const planName = escape(state.plans?.[plan.id]?.meta.name || plan.id);
  if (plan.id !== state.plan.meta.id) says.push(`Your plan changes to ${planName}, rotation ${plan.rotation}.`);
  else if (plan.rotation !== state.cycle?.sequence) says.push(`After that you are in rotation ${plan.rotation} of ${planName}.`);
  if (adds.withoutPicture) says.push(`${pictures(adds.withoutPicture, ARE)} not ${here}.`);
  return says;
}

/** Nothing to add, and why not. What he deleted here is not in his log: it is in the bin, where he can take it out. */
function whyNothing({ copy, adds }) {
  const here = copy ? 'in the copy' : 'in the backup';
  const inBin = whatThereIs(adds.stayBinned);
  return inBin
    ? `${main(`Everything ${here} is in your log or in your bin. There is nothing to add.`)}
      ${aside(`In your bin: ${inBin}. To put ${isOne(adds.stayBinned) ? 'it' : 'them'} back, open <b>Log → Bin</b>.`)}`
    : main(`Everything ${here} is in your log already. There is nothing to add.`);
}

/** Nothing of his is in the log now, so adding and restoring are the same thing. */
const nothingHere = ({ adds }) =>
  !adds.changed.total && ![adds.staying, adds.same].some((numbers) => whatThereIs(numbers));

/**
 * What the import will do, in words, before anything is written.
 *
 * Adding comes first. An import used to replace, so bringing back an autumn of
 * training cost him what he had logged since.
 */
export function addSheet(state) {
  const staged = state.pendingImport;
  const { report, copy, adds, name, madeAt, finishFirst } = staged;
  const restoring = adds ? nothingHere(staged) : !!staged.isEmptyHere;
  const canReplace = !!report?.complete && !restoring;
  const cannotAdd = !!adds?.nothingNew || !!finishFirst;

  const title = `${restoring ? 'Restore' : 'Add'} ${copy ? 'that copy' : 'this backup'}?`;
  const about = copy ? `It was last saved ${escape(copy.savedAt)}.` : `${escape(name)}${madeAt ? ` · from ${escape(madeAt)}` : ''}`;

  return `<div class="ttl">${title}</div>
    <p style="text-align:center;font-size:13px;margin:10px 0 4px;overflow-wrap:anywhere">${about}</p>
    ${
      !adds
        ? main(
            restoring
              ? 'Everything in it will be put on this phone.'
              : `Bulk cannot add this ${copy ? 'copy' : 'backup'} to your log.${canReplace ? ' It can only take the place of everything.' : ' Nothing has been changed.'}`
          )
        : adds.nothingNew
          ? whyNothing(staged)
          : `<ul style="margin:12px 0 0;padding-left:20px;font-size:14px;color:var(--ink);line-height:1.6">${whatHappens(state, staged)
              .map((text) => `<li>${text}</li>`)
              .join('')}</ul>`
    }
    ${
      report && !report.complete
        ? `<div style="margin-top:12px">${flag(
            'info',
            'i',
            `This ${report.mayBeComplete ? 'may not be' : 'is not'} <b>a complete backup</b>: ${escape(report.partialBecause.join('; '))}.`
          )}</div>`
        : ''
    }
    ${report?.warnings.length ? `<p class="hint">${report.warnings.map(escape).join(' ')}</p>` : ''}
    ${!adds && restoring ? '<button class="big mt" data-act="confirm-import">Restore it</button>' : ''}
    ${finishFirst ? main(`Finish or discard workout <b>${escape(finishFirst)}</b> first. Then add this ${copy ? 'copy' : 'backup'}.`) : ''}
    ${
      !adds || cannotAdd
        ? ''
        : `<button class="big mt" data-act="add-import">${restoring ? 'Restore it' : 'Add to my log'}</button>`
    }
    ${/* With nothing to add, "Replace everything" would be the first button. */ cannotAdd ? done('Close') : ''}
    ${canReplace ? '<button class="big ghost mt" data-act="replace-everything">Replace everything</button>' : ''}
    ${copy ? '<button class="big ghost mt" data-act="older-copy-delete">Delete that copy</button>' : ''}
    ${cannotAdd ? '' : `<button class="big ghost mt" data-act="sheet-close">${copy ? 'Not now' : 'Cancel'}</button>`}`;
}

const whereHeIs = (state) =>
  `You are in rotation ${state.cycle.sequence} of ${escape(state.plan.meta.name)}.`;

/** The words for the one thing an import is checked for afterwards. */
const NOT_THE_SAME = flag(
  'warn',
  '!',
  'Bulk compared your log with it afterwards and found a difference. Look through your Log, and do not delete the file or the copy.'
);

/* ═══════════════════════════════════════════════════════════════════════
   Protection
   ═══════════════════════════════════════════════════════════════════════ */

const PROTECTED = `<div class="ttl">Your log is protected</div>
  ${main('Chrome does not delete it any more when your phone is low on space.')}
  ${aside('A lost phone or deleted browsing data can still take it. The backup files are for that.')}
  ${done()}`;

/** It said yes when he came back from Chrome. Only while the two steps are still on screen. */
export function nowProtected() {
  if (document.getElementById('protect-steps')) openSheet(PROTECTED);
}

/** It still says no. He has done both steps, so without a word it looks as if he did them wrong. */
export function stillNotProtected() {
  const note = document.getElementById('protect-note');
  if (note) note.textContent = 'Chrome still says no. Keep the star, and try again tomorrow.';
}

/** Bulk's address without what is behind it: what he opens in Chrome. */
const address = () => String(globalThis.location?.href || '').split(/[?#]/)[0];

/**
 * Something is about to go, and a file with it in was just handed to Chrome.
 *
 * Only he can see whether it arrived: Chrome can ask first, or be told never to
 * allow a download, and does not say so. So the last step is his, after he has
 * looked.
 */
export const lookFirst = ({ made, name, only, act, yes, no }) => `<div class="ttl">First, look in your downloads</div>
  ${main(made)}
  <p style="text-align:center;font-size:13px;overflow-wrap:anywhere"><b>${escape(name)}</b></p>
  ${aside(only)}
  <button class="big danger mt" data-act="${act}">${yes}</button>
  <button class="big ghost mt" data-act="sheet-close">${no}</button>`;

/** What "Start empty" did. Nothing, when another page of Bulk had put the log back already. */
const startedEmpty = (state, { isBack, waits }) =>
  isBack
    ? `<div class="ttl">Your log is back</div>
  ${main('Another open page of Bulk put it back. Nothing was emptied.')}
  ${aside(whereHeIs(state))}
  ${done()}`
    : `<div class="ttl">Bulk is empty now</div>
  ${
    waits?.ok
      ? main(`The copy with ${whatThereIs(waits)} is still on this phone. You find it in <b>Settings, Data &amp; backups</b>, and you can add it to your log at any time.`)
      : isThere(waits)
        ? main('The copy is still on this phone. You find it in <b>Settings, Data &amp; backups</b>.')
        : ''
  }
  ${done()}`;

/* ═══════════════════════════════════════════════════════════════════════
   Actions
   ═══════════════════════════════════════════════════════════════════════ */

export const actions = {
  async 'copy-put-back'(ctx, _data, event) {
    const result = await whileBusy(event, 'Putting it back…', () => ctx.putCopyBack());
    if (!result) return;
    const { state } = ctx;
    const { check, back } = result;
    openSheet(`<div class="ttl">Your log is back</div>
      ${main(`${whatThereIs(back) || escape(back.has)}.`)}
      ${aside(
        `${state.activeLog ? `Workout ${escape(state.activeLog.sessionId)} is open again. ` : ''}${whereHeIs(state)}`
      )}
      ${back.photosLeftOut ? aside(`${pictures(back.photosLeftOut, WERE)} not in the copy.`) : ''}
      ${check.ok ? '' : NOT_THE_SAME}
      ${done()}`);
  },

  async 'start-empty'(ctx, _data, event) {
    const answer = await whileBusy(event, 'One moment…', () => ctx.startEmpty());
    openSheet(
      answer.file
        ? lookFirst({
            made: 'Bulk made a file with your log:',
            name: answer.file,
            only: 'Start empty only when you see it there. There is no other copy.',
            act: 'start-empty-now',
            yes: 'It is there, start empty',
            no: 'Go back',
          })
        : startedEmpty(ctx.state, answer)
    );
  },

  async 'start-empty-now'(ctx, _data, event) {
    openSheet(startedEmpty(ctx.state, await whileBusy(event, 'One moment…', () => ctx.startEmpty({ sawTheFile: true }))));
  },

  /** Nothing to say afterwards: the app opens, and does not ask again. */
  'new-here': (ctx, _data, event) => whileBusy(event, 'One moment…', () => ctx.startEmpty()),

  /* ── the older copy ── */

  async 'older-copy-add'(ctx) {
    const copy = await ctx.stageOlderCopy();
    if (copy.ok) {
      openSheet(addSheet(ctx.state));
      return;
    }
    openSheet(`<div class="ttl">That copy cannot be added</div>
      ${main(escape(copy.message))}
      <button class="big ghost mt" data-act="older-copy-delete">Delete that copy</button>
      <button class="big ghost mt" data-act="sheet-close">Close</button>`);
  },

  'older-copy-delete'(ctx) {
    const { kept } = ctx.state.copies;
    openSheet(`<div class="ttl">Delete that copy?</div>
      ${main(kept?.ok ? `It has ${whatThereIs(kept)}.` : 'Bulk cannot read what is in it.')}
      ${kept?.ok ? aside('First it goes to your downloads as a file, in case you need it later.') : ''}
      ${
        kept?.ok
          ? '<button class="big mt" data-act="older-copy-file">Save it as a file</button>'
          : '<button class="big danger mt" data-act="older-copy-delete-confirm">Delete it</button>'
      }
      <button class="big ghost mt" data-act="sheet-close">Keep it</button>`);
  },

  async 'older-copy-file'(ctx, _data, event) {
    const name = await whileBusy(event, 'Saving…', () => ctx.saveOlderCopy());
    openSheet(
      lookFirst({
        made: 'Bulk made a file with that copy:',
        name,
        only: 'Delete the copy only when you see the file there.',
        act: 'older-copy-delete-confirm',
        yes: 'It is there, delete the copy',
        no: 'Keep the copy',
      })
    );
  },

  async 'older-copy-delete-confirm'(ctx) {
    await ctx.deleteOlderCopy();
    closeSheet();
  },

  /* ── importing ── */

  async 'add-import'(ctx, _data, event) {
    const { state } = ctx;
    const staged = state.pendingImport;
    const restoring = staged && nothingHere(staged);
    const result = await whileBusy(event, restoring ? 'Restoring…' : 'Adding…', () => ctx.addStagedImport());
    if (!result) return;
    const { report, check } = result;
    const added = whatThereIs(report.added);
    const said = report.nothingNew
      ? ['Everything was in your log already.']
      : [added && `${added}${restoring ? '' : ' added'}.`, report.pictures && `${pictures(report.pictures, ARE)} back.`].filter(Boolean);
    openSheet(`<div class="ttl">${restoring ? 'Your log is back' : 'Added to your log'}</div>
      ${main(said.join(' ') || 'It is all in your log now.')}
      ${aside(
        `${restoring || !state.logs.length ? '' : `Your log has ${count(state.logs.length, 'workout', 'workouts')} now. `}${whereHeIs(state)}`
      )}
      ${report.withoutPicture ? aside(`${pictures(report.withoutPicture, WERE)} not in the ${staged.copy ? 'copy' : 'backup'}.`) : ''}
      ${check.ok ? '' : NOT_THE_SAME}
      ${fileNote(state)}
      ${done()}`);
  },

  /* ── protection ── */

  async protect(ctx, _data, event) {
    if (await whileBusy(event, 'Asking Chrome…', () => ctx.protectStorage())) {
      openSheet(PROTECTED);
      return;
    }
    openSheet(`<div class="ttl">Two steps to protect it</div>
      <div id="protect-steps">
      ${main('Chrome said no for now. It usually says yes when Bulk is one of your bookmarks.')}
      <ol style="margin:12px 0 0;padding-left:22px;font-size:14px;color:var(--ink);line-height:1.6">
        <li>Open this address in Chrome:<br><b style="overflow-wrap:anywhere">${escape(address())}</b></li>
        <li>Tap the three dots, then the star.</li>
      </ol>
      <p id="protect-note" style="text-align:center;font-size:13px;margin-top:12px">Then open Bulk again. It asks Chrome once more.</p>
      </div>
      <button class="big mt" data-act="copy-address">Copy the address</button>
      <button class="big ghost mt" data-act="sheet-close">Close</button>`);
  },

  'protect-later': (ctx) => ctx.putProtectAway(),

  async 'copy-address'(_ctx, _data, event) {
    const button = event?.target;
    try {
      await navigator.clipboard.writeText(address());
      button.textContent = 'Copied';
    } catch {
      // It is on the screen, so he can still type it.
      button.textContent = 'Could not copy it';
    }
  },

  /* ── files ── */

  async 'save-file'(ctx, _data, event) {
    const { name } = await whileBusy(event, 'Saving…', () => ctx.saveBackupFile());
    openSheet(`<div class="ttl">Backup file made</div>
      ${main('It should be in your downloads.')}
      <p style="text-align:center;font-size:13px;overflow-wrap:anywhere">${escape(name)}</p>
      ${done()}`);
  },

  'file-after-workout': (ctx, data) => ctx.setFileAfterWorkout(data.id === 'on'),

  async 'send-copy'(ctx) {
    const { sent, cancelled, name } = await ctx.sendCopy();
    if (cancelled) return;
    const text = sent ? 'The copy was sent. Check that it arrived.' : 'The copy should be in your downloads. Send it to yourself from there.';
    // After a workout the sheet has more to offer than this, so it stays, and
    // the answer takes the place of the offer. Not of the line about the file:
    // that one can still be on its way, and would write over it.
    const offer = document.getElementById('send-offer');
    if (offer) {
      offer.innerHTML = `<div style="margin-top:12px">${aside(text)}</div>`;
      return;
    }
    openSheet(`<div class="ttl">${sent ? 'Copy sent' : 'Not sent yet'}</div>
      ${main(text)}
      ${sent ? '' : aside(`Bulk cannot hand a file to other apps here.<br><span style="overflow-wrap:anywhere">${escape(name)}</span>`)}
      ${done()}`);
  },
};
