// The reviewers' queue, oldest first.
import { api, day, el, hours, me } from './site.js';
import { showActivity } from './activity.js';
import { load as loadArt } from './artist-review.js';

const $ = (q) => document.querySelector(q);
const AI = { none: 'None', some: 'Some of it', most: 'Most of it' };
let left = 0,
  rate = null;
const say = (n) => {
  $('#count').textContent = n
    ? `${n} ${n === 1 ? 'project is' : 'projects are'} waiting, oldest first.`
    : 'Nothing is waiting. Nice work!';
  $('#rest').hidden = n > 0;
};

// links come from the maker, and the server only lets http and https through
const link = (href) =>
  el('a', { href, target: '_blank', rel: 'noopener noreferrer nofollow' }, href);

const observer =
  typeof IntersectionObserver === 'undefined'
    ? null
    : new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            observer.unobserve(entry.target);
            checkTrust(entry.target);
          }
        },
        { rootMargin: '300px' }
      );

async function checkTrust(node) {
  try {
    const { trust } = await api('review/' + node.dataset.project + '/trust');
    node.textContent =
      {
        red: 'Banned (red)',
        yellow: 'Suspicious (yellow)',
        green: 'Trusted (green)',
        blue: 'Not scored (blue)',
      }[trust] ??
      trust ??
      'Unknown';
  } catch {
    node.textContent = 'Unknown';
  }
}

function card(p) {
  const total = p.shipped_seconds / 3600;
  const fresh = Math.max(0, Math.round((total - p.paid_hours) * 10) / 10);
  const trust = el('dd', { 'data-project': p.id }, 'Checking...');
  if (!p.own) {
    if (observer) observer.observe(trust);
    else checkTrust(trust);
  }
  const fact = (k, v) => [
    el('dt', {}, k),
    v instanceof Node && v.tagName === 'DD' ? v : el('dd', {}, v),
  ];

  const hoursIn = el('input', {
    type: 'number',
    name: 'hours',
    min: 0,
    step: 0.1,
    value: String(fresh),
  });
  const tokensIn = el('input', {
    type: 'number',
    name: 'tokens',
    min: 0,
    step: 1,
    value: rate ? String(Math.round(fresh * rate)) : '',
  });
  hoursIn.addEventListener('input', () => {
    if (rate) tokensIn.value = Math.round(hoursIn.value * rate);
  });
  const field = (name, label, input, help) =>
    el(
      'div.field',
      { 'data-field': name },
      el('label', {}, label, input),
      help && el('p.help', {}, help)
    );
  const pays = el(
    'div.pair',
    { hidden: true },
    field('hours', 'Hours approved', hoursIn),
    field('tokens', 'Tokens', tokensIn)
  );
  const problem = el('p.problem', { role: 'alert', hidden: true });
  const button = el('button.btn.red', { type: 'submit' }, 'Send review');
  const choice = (value, text) =>
    el(
      'label.pick',
      {},
      el('input', {
        type: 'radio',
        name: 'decision',
        value,
        onchange: () => {
          pays.hidden = value !== 'approved';
        },
      }),
      el('span', {}, text)
    );

  const form = el(
    'form',
    { noValidate: true, onsubmit: send },
    el('h3', {}, 'Your decision'),
    el(
      'div.field',
      { 'data-field': 'decision', role: 'radiogroup', 'aria-label': 'Decision' },
      choice('approved', 'Approve'),
      choice('changes', 'Ask for changes'),
      choice('rejected', 'Reject')
    ),
    pays,
    field(
      'note',
      'Note to the maker',
      el('textarea', { name: 'note', maxLength: 2000 }),
      'They get this on Slack.'
    ),
    problem,
    el('div.row', {}, button)
  );

  async function send(e) {
    e.preventDefault();
    if (button.disabled) return;
    button.disabled = true;
    problem.hidden = true;
    form.querySelectorAll('.error').forEach((x) => x.remove());
    try {
      await api(`review/${p.id}`, {
        method: 'POST',
        body: { ...Object.fromEntries(new FormData(form)), queued_at: p.queued_at },
      });
      observer?.unobserve(trust);
      sheet.remove();
      left = Math.max(0, left - 1);
      say(left);
      showActivity('projects');
    } catch (err) {
      for (const [k, text] of Object.entries(err.fields ?? {}))
        form.querySelector(`[data-field=${k}]`)?.append(el('p.error', {}, text));
      problem.textContent = err.message;
      problem.hidden = false;
      button.disabled = false;
    }
  }

  const sheet = el(
    'article.sheet',
    {},
    el(
      'div',
      {},
      el('h2', {}, p.name),
      el(
        'p.quiet',
        { style: 'margin-top:0.3rem' },
        `By ${p.maker}${p.maker_slack ? ` (${p.maker_slack})` : ''}, shipped ${day(p.shipped_at)}`
      ),
      el('p.note', {}, p.description),
      p.screenshot &&
        el(
          'a',
          { href: `/uploads/${p.screenshot}`, target: '_blank' },
          el('img.shot', {
            src: `/uploads/${p.screenshot}`,
            alt: `Screenshot of ${p.name}`,
            loading: 'lazy',
          })
        ),
      el(
        'dl.facts',
        {},
        fact('Try it', link(p.demo_url)),
        fact('Code', link(p.code_url)),
        fact('Hackatime', `${hours(p.shipped_seconds)} on ${p.hackatime.join(', ')}`),
        p.paid_hours > 0 && fact('Already paid', `${p.paid_hours} hours`),
        !p.own && fact('Trust', trust),
        fact(
          'Age check',
          p.eligible === null ? 'Not checked yet' : p.eligible ? 'Eligible' : 'Not eligible'
        ),
        fact('AI use', AI[p.ai_use]),
        p.ai_details && fact('AI details', p.ai_details)
      ),
      p.reviews.length > 0 && el('h3', { style: 'margin-top:1.5rem' }, 'Earlier reviews'),
      p.reviews.map((r) =>
        el(
          'p.note',
          {},
          el('strong', {}, `${r.reviewer}, ${day(r.created_at)}, ${r.decision}: `),
          r.note
        )
      )
    ),
    p.own ? el('p.quiet', {}, 'Someone else will review your project.') : form
  );
  return sheet;
}

const more = $('#more-projects');
let cursor = null;
more.onclick = loadProjects;
async function loadProjects() {
  more.disabled = true;
  more.textContent = 'Loading…';
  try {
    const r = await api(cursor ? 'review?cursor=' + encodeURIComponent(cursor) : 'review');
    cursor = r.next_cursor;
    more.hidden = !cursor;
    more.textContent = 'Load more';
    left = r.total;
    rate = r.tokens_per_hour;
    say(left);
    $('#queue').append(...r.projects.map(card));
  } catch (e) {
    more.hidden = false;
    more.textContent = 'Retry';
    $('#count').textContent = e.message;
  } finally {
    more.disabled = false;
  }
}

const user = await me;
const tabs = $('.review-switch');
const loaded = new Set();

function selectQueue() {
  const art =
    location.hash === '#art' ||
    (location.hash !== '#projects' && !user?.reviewer && user?.artist_reviewer);
  const key = art ? 'art' : 'projects';
  const allowed = art ? user?.artist_reviewer : user?.reviewer;
  tabs.hidden = !user || !(user.reviewer || user.artist_reviewer);
  for (const tab of tabs.children) {
    const selected = tab.hash === '#' + key;
    if (selected) tab.setAttribute('aria-current', 'page');
    else tab.removeAttribute('aria-current');
    $('#panel-' + tab.hash.slice(1)).hidden = !selected || !allowed;
  }
  $('#access').hidden = allowed || false;
  if (!allowed) {
    $('#access').textContent = user
      ? 'You don’t have access to this queue. Contact an admin to request access.'
      : 'Sign in as a reviewer to see this queue.';
    return;
  }
  showActivity(key);
  if (loaded.has(key)) return;
  loaded.add(key);
  if (art) loadArt();
  else loadProjects();
}
// Start swipes on the switch so scrolling a long review never changes queues.
let start;
tabs.addEventListener(
  'touchstart',
  (event) => {
    start = event.touches.length === 1 ? event.touches[0] : null;
  },
  { passive: true }
);
tabs.addEventListener('touchend', (event) => {
  if (!start) return;
  const end = event.changedTouches[0];
  const dx = end.clientX - start.clientX;
  if (Math.abs(dx) > 45 && Math.abs(dx) > 2 * Math.abs(end.clientY - start.clientY))
    location.hash = dx < 0 ? 'art' : 'projects';
  start = null;
});
window.addEventListener('hashchange', selectQueue);
selectQueue();
