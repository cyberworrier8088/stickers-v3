import { api, day, el } from './site.js';
import { showActivity } from './activity.js';

const $ = (selector) => document.querySelector(selector);
let waiting = 0;
let cursor = null;
const catalog = Boolean($('#catalog'));
const queue = $(catalog ? '#queue' : '#art-queue');
const count = $(catalog ? '#count' : '#art-count');
const problem = $(catalog ? '#problem' : '#art-problem');
const path = catalog ? 'admin/artworks' : 'review/artworks';
const ai = {
  none: 'No AI used',
  ideas: 'AI helped with ideas',
  parts: 'AI helped with some of the design',
};

function link(label, href) {
  return el(
    'p',
    {},
    `${label}: `,
    el('a', { href, target: '_blank', rel: 'noopener noreferrer nofollow' }, new URL(href).hostname)
  );
}

function say() {
  if (!waiting) {
    count.textContent = catalog
      ? 'No accepted designs are waiting.'
      : 'Nothing is waiting. Nice work!';
    return;
  }
  const noun = waiting === 1 ? 'design is' : 'designs are';
  count.textContent = `${waiting} ${noun} waiting${catalog ? ' for the catalog' : ''}.`;
}

function reviewFields(form) {
  const note = el('textarea', { name: 'note', minlength: 10, maxlength: 2000, required: true });
  const choice = (value, label) =>
    el(
      'label.pick',
      {},
      el('input', { type: 'radio', name: 'decision', value, required: true }),
      el('span', {}, label)
    );
  form.append(
    el('h3', {}, 'Your decision'),
    el(
      'div.field',
      { role: 'radiogroup', 'aria-label': 'Decision' },
      choice('approved', 'Accept for the catalog'),
      choice('changes', 'Ask for changes'),
      choice('rejected', 'Reject')
    ),
    el('div.field', {}, el('label', {}, 'Note to the artist', note)),
    el('p.help', {}, 'They will get this note on Slack.')
  );
}

function catalogFields(form) {
  const record = el('input', {
    name: 'record_id',
    maxlength: 40,
    pattern: 'rec[A-Za-z0-9]{8,30}',
    required: true,
    placeholder: 'rec…',
  });
  form.append(
    el('div.field', {}, el('label', {}, 'Airtable record ID', record)),
    el(
      'p.help',
      {},
      'Check the public record matches this design. Marking it added removes the private copy.'
    )
  );
}

function decision(artwork) {
  if (artwork.own)
    return el(
      'p.quiet',
      {},
      catalog ? 'Another admin must add your design.' : 'Someone else will review your design.'
    );
  const form = el('form.artist-decision', { onsubmit: send });
  const error = el('p.problem', { role: 'alert', hidden: true });
  const button = el(
    'button.btn.red',
    { type: 'submit' },
    catalog ? 'Mark added to catalog' : 'Send review'
  );
  if (catalog) catalogFields(form);
  else reviewFields(form);
  form.append(error, button);

  async function send(event) {
    event.preventDefault();
    if (button.disabled) return;
    button.disabled = true;
    error.hidden = true;
    const body = Object.fromEntries(new FormData(form));
    if (!catalog) body.submitted_at = artwork.submitted_at;
    try {
      await api(path + '/' + artwork.id + (catalog ? '/catalog' : ''), { method: 'POST', body });
      form.closest('article').remove();
      waiting = Math.max(0, waiting - 1);
      say();
      if (!catalog) showActivity('art');
    } catch (err) {
      error.textContent = err.fields?.note || err.message;
      error.hidden = false;
      button.disabled = false;
    }
  }
  return form;
}

function card(artwork) {
  return el(
    'article.sheet artwork-row',
    {},
    el(
      'div.artist-row-head',
      {},
      el('h2', {}, artwork.title),
      el(
        'span.quiet',
        {},
        `By ${artwork.maker}, ${catalog ? 'accepted' : 'submitted'} ${day(artwork.updated_at)}`
      )
    ),
    artwork.image_url &&
      el('img.shot artwork-preview', {
        src: artwork.image_url,
        alt: `Sticker design: ${artwork.title}`,
        loading: 'lazy',
      }),
    artwork.description && el('p', {}, artwork.description),
    el('p', {}, `Credit: ${artwork.artist_credit}`),
    artwork.project_url && link('Project', artwork.project_url),
    artwork.lapse_url && link('Lapse', artwork.lapse_url),
    artwork.hackatime_url && link('Hackatime', artwork.hackatime_url),
    el('p', {}, `AI use: ${ai[artwork.ai_use] || 'Not stated'}`),
    artwork.ai_details && el('p', {}, artwork.ai_details),
    artwork.reviews.map((review) =>
      el(
        'p.note',
        {},
        el('strong', {}, `${review.reviewer}, ${day(review.created_at)}: `),
        review.note
      )
    ),
    decision(artwork)
  );
}

export async function load() {
  const more = $('#more');
  more.disabled = true;
  problem.hidden = true;
  try {
    const params = cursor ? '?cursor=' + encodeURIComponent(cursor) : '';
    const page = await api(path + params);
    queue.append(...page.artworks.map(card));
    cursor = page.next_cursor;
    waiting = page.total;
    say();
    more.hidden = !cursor;
    more.textContent = 'Load more';
  } catch (error) {
    problem.textContent = error.message;
    problem.hidden = false;
    count.textContent = 'Could not load designs.';
    more.textContent = 'Retry';
    more.hidden = false;
  } finally {
    more.disabled = false;
  }
}

$('#more').addEventListener('click', load);
