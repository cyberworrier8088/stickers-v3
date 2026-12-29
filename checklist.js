// The five first steps. The server decides what is done; this only draws it and keeps asking.
import { api, el, me, signInUrl } from './site.js';

const SLACK = 'https://hackclub.enterprise.slack.com/archives/';
const ITEMS = [
  {
    id: 'intro',
    title: 'Introduce yourself in #welcome-to-hack-club',
    text: 'Say who you are and what you like making. One or two sentences is plenty.',
    go: 'Open channel',
    href: `${SLACK}C0A9PMV58R5`,
  },
  {
    id: 'channels',
    title: 'Join 3 new channels',
    text: 'Any public channels, on top of the ones you started in. Try #code, #hardware or #ysws, or search for something you like.',
    go: 'Open Slack',
    href: 'https://hackclub.slack.com',
  },
  {
    id: 'hackatime',
    title: 'Set up Hackatime',
    text: 'Install it, then write some code so your first minutes show up.',
    go: 'Set it up',
    href: 'https://hackatime.hackclub.com/setup',
  },
  {
    id: 'project',
    title: 'Create a project',
    text: "It only needs a name for now. You can fill in the rest when it's ready to ship.",
    go: 'New project',
    href: '/project.html',
    here: true,
  },
  {
    id: 'readme',
    title: 'Read the readme',
    text: 'Have a read of readme.hackclub.com.',
    go: 'Read it',
    href: '/go/readme',
  },
];
const EVERY = 12_000;

const box = document.querySelector('[data-checklist]');
const folds = box?.dataset.checklist === 'fold'; // the dashboard shows just the titles, and each opens to show the rest
let state = new Map(),
  timer,
  asking = false;

const tickMark = () => {
  const t = document.createElement('template');
  t.innerHTML =
    '<svg viewBox="0 0 20 20" fill="none" stroke="#fff" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 10.5l4 4 8-9"/></svg>';
  return t.content.firstChild;
};
const rows = new Map(
  ITEMS.map((i) => {
    const text = el('p', {}, i.text);
    const said = el('span', { hidden: true }, ' (done)');
    const go = el(
      'a.btn.plain',
      {
        href: i.href,
        target: i.here ? undefined : '_blank',
        rel: i.here ? undefined : 'noreferrer',
        'aria-label': `${i.go}: ${i.title}`,
      },
      i.go
    );
    const mark = el('span.box', { 'aria-hidden': 'true' }, tickMark()),
      title = el('strong', {}, i.title, said);
    const li = folds
      ? el(
          'li.fold',
          {},
          el('details', {}, el('summary', {}, mark, title), el('div.more', {}, text, go))
        )
      : el('li', {}, mark, el('div', {}, title, text), go);
    return [i.id, { li, text, go, said, item: i }];
  })
);
const foot = el('p.quiet', { role: 'status' });

function draw() {
  for (const [id, r] of rows) {
    const s = state.get(id);
    r.li.classList.toggle('done', Boolean(s?.done));
    r.said.hidden = !s?.done;
    r.go.hidden = Boolean(s?.done);
    r.text.hidden = Boolean(s?.done) && !folds;
    r.text.replaceChildren(r.item.text, ...(s?.note ? [' ', el('span.missing', {}, s.note)] : []));
  }
}
const visible = () => !document.hidden && box.offsetParent;
const finished = () => state.size && [...state.values()].every((s) => s.done);

async function look() {
  clearTimeout(timer);
  if (asking || finished()) return;
  if (visible()) {
    asking = true;
    try {
      const { items } = await api('checklist');
      const ticked = state.size && items.some((i) => i.done && !state.get(i.id)?.done);
      state = new Map(items.map((i) => [i.id, i]));
      draw();
      if (ticked) dispatchEvent(new Event('checklist:ticked'));
      foot.textContent = finished() ? "All done. You're ready to ship!" : '';
    } catch (e) {
      foot.textContent =
        e.status === 401
          ? 'You have been signed out. Refresh the page to sign in again.'
          : `${e.message} We'll keep trying.`;
      if (e.status === 401) return;
    } finally {
      asking = false;
    }
  }
  timer = setTimeout(look, EVERY);
}

if (box) {
  box.append(
    el(
      'ul.checks',
      {},
      [...rows.values()].map((r) => r.li)
    )
  );
  me.then((user) => {
    if (!user)
      return box.append(
        el(
          'div.row',
          {},
          el('a.btn.red', { href: signInUrl('login') }, 'Sign in to tick these off')
        )
      );
    box.append(foot);
    look();
    document.addEventListener('visibilitychange', look);
    addEventListener('checklist:look', look); // the walkthrough reached this step
  });
}
