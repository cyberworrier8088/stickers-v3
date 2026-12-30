import { api, el } from './site.js';

const $ = (q) => document.querySelector(q);

// ---------- things to get you started: edit rewards.json ----------
fetch('/rewards.json')
  .then((r) => r.json())
  .then((items) => {
    $('#kit').append(
      ...items.map((i) =>
        el(
          'li.sheet',
          {},
          el('img', { src: `/stickers/${i.art}.webp`, alt: '' }),
          el('h3', {}, i.name),
          el('p', {}, i.text),
          el('p.price', {}, i.tokens === null ? 'Token price coming soon' : `${i.tokens} tokens`)
        )
      )
    );
  })
  .catch(() => {
    $('#kit').replaceWith(
      el('p.problem', {}, "We couldn't load these. Refresh the page to try again.")
    );
  })
  .finally(() => {
    if ($('#stickers:target')) $('#stickers').scrollIntoView({ behavior: 'instant' });
  });

// ---------- stickers, from Airtable by way of our server ----------
const search = $('#search'),
  events = $('#event'),
  count = $('#count'),
  wall = $('#wall');
let shown = [];

function card(s) {
  const event =
    s.event &&
    (s.link
      ? el('a', { href: s.link, target: '_blank', rel: 'noopener noreferrer' }, s.event)
      : s.event);
  const node = el(
    'li',
    {},
    el('img', {
      loading: 'lazy',
      decoding: 'async',
      width: 180,
      height: 150,
      alt: '',
      src: s.src,
      onerror: () => {
        node.classList.add('no-art');
      },
    }),
    el('strong', {}, s.name),
    s.artist && el('span', {}, `by ${s.artist}`),
    event && el('span', {}, event),
    (s.shiny || s.sheet) &&
      el('span.kinds', {}, s.shiny && el('b', {}, 'Shiny'), s.sheet && el('b', {}, 'Sheet'))
  );
  return {
    node,
    event: s.event || '',
    words: [s.name, s.artist, s.event, s.shiny && 'shiny', s.sheet && 'sheet']
      .filter(Boolean)
      .join(' ')
      .toLowerCase(),
  };
}
function filter() {
  const words = search.value.toLowerCase().split(/\s+/).filter(Boolean);
  let n = 0;
  for (const c of shown) {
    const yes =
      (!events.value || c.event === events.value) && words.every((w) => c.words.includes(w));
    c.node.hidden = !yes;
    n += yes;
  }
  count.textContent = n
    ? `${n} ${n === 1 ? 'sticker' : 'stickers'}`
    : 'No stickers match that. Try another word.';
}
try {
  const { stickers } = await api('stickers');
  shown = stickers.map(card);
  events.append(
    ...[...new Set(stickers.map((s) => s.event).filter(Boolean))]
      .sort((a, b) => a.localeCompare(b))
      .map((e) => el('option', { value: e }, e))
  );
  wall.append(...shown.map((c) => c.node));
  filter();
  search.addEventListener('input', filter);
  events.addEventListener('change', filter);
} catch (e) {
  count.textContent = e.message;
}
