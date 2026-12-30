import './site.js';

const $ = (q) => document.querySelector(q);
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const lerp = (a, b, t) => a + (b - a) * t;
const ease = (t) => t * t * (3 - 2 * t);
const follow = (rate, dt) => 1 - Math.exp(-rate * dt);
const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
// phones get two still photos of the laptop instead of the turn, and no peeling (see the css)
const wide = matchMedia('(min-width: 761px)');

// ---------- laptop: a pre-rendered turn, scrubbed like a video by the scroll position ----------
const laptop = $('#laptop'),
  lid = $('#lid'),
  spinCanvas = $('#spin');
const spin = await (await fetch('baked/spin.json')).json(); // per frame: what part of the picture it covers, and where the lid's corners are
const END = spin.frames.length - 1;
let at = END,
  spun = true,
  spinning = false; // spun: screen towards you

/** matrix that maps a w x h box onto four points (top left, top right, bottom right, bottom left) */
function quadMatrix(w, h, q) {
  const [[x0, y0], [x1, y1], [x2, y2], [x3, y3]] = q;
  const dx1 = x1 - x2,
    dx2 = x3 - x2,
    dx3 = x0 - x1 + x2 - x3;
  const dy1 = y1 - y2,
    dy2 = y3 - y2,
    dy3 = y0 - y1 + y2 - y3;
  const det = dx1 * dy2 - dx2 * dy1;
  const g = (dx3 * dy2 - dx2 * dy3) / det,
    k = (dx1 * dy3 - dx3 * dy1) / det;
  return new DOMMatrix([
    (x1 - x0 + g * x1) / w,
    (y1 - y0 + g * y1) / w,
    0,
    g / w,
    (x3 - x0 + k * x3) / h,
    (y3 - y0 + k * y3) / h,
    0,
    k / h,
    0,
    0,
    1,
    0,
    x0,
    y0,
    0,
    1,
  ]);
}
let lidMatrix = new DOMMatrix();

function pin(el, w, h, quad) {
  el.style.visibility = quad ? 'visible' : 'hidden';
  if (!quad || !laptop.offsetWidth) return null;
  const m = quadMatrix(
    w,
    h,
    quad.map(([x, y]) => [x * laptop.offsetWidth, y * laptop.offsetHeight])
  );
  el.style.transform = m;
  return m;
}

// Every frame stays in memory as a small compressed file. Only those near the current one, plus every
// eighth as a fallback for big jumps, are kept decoded.
const files = [],
  pictures = new Map(),
  decoding = new Set();
const NEAR = 9,
  SPARSE = 8;
let ready = false,
  size = 1;
async function decode(i) {
  if (!files[i] || pictures.has(i) || decoding.has(i)) return;
  decoding.add(i);
  const w = Math.round(spin.frames[i].crop[2] * spin.width * size);
  const picture = await createImageBitmap(
    files[i],
    size < 0.95 ? { resizeWidth: w, resizeQuality: 'medium' } : {}
  );
  decoding.delete(i);
  if (i % SPARSE && Math.abs(i - at) > NEAR + 4) return picture.close(); // already moved on
  pictures.set(i, picture);
  if (i === at) paint();
}
function tend() {
  for (let d = 0; d <= NEAR; d++) {
    decode(at - d);
    decode(at + d);
  }
  for (const [i, p] of pictures) {
    if (i % SPARSE === 0 || Math.abs(i - at) <= NEAR + 4) continue;
    p.close();
    pictures.delete(i);
  }
}
function paint() {
  let best = -1;
  for (const i of pictures.keys()) if (best < 0 || Math.abs(i - at) < Math.abs(best - at)) best = i;
  if (best < 0) return;
  const c = spinCanvas.getContext('2d'),
    W = spinCanvas.width,
    H = spinCanvas.height,
    [x, y, w, h] = spin.frames[best].crop;
  c.clearRect(0, 0, W, H);
  c.drawImage(
    pictures.get(best),
    Math.round(x * W),
    Math.round(y * H),
    Math.round(w * W),
    Math.round(h * H)
  );
}
function showFrame(i) {
  at = i;
  const pose = i === 0 ? 'front' : i === END ? 'back' : 'mid';
  if (ready) tend();
  if (pose === 'mid') paint();
  if (laptop.dataset.pose !== pose) laptop.dataset.pose = pose;
  // the lid layer only matters if somebody has stuck something on it
  if (i === 0 || lid.childElementCount)
    lidMatrix = pin(lid, 900, 590, spin.frames[i].lid) ?? lidMatrix;
}

// ---------- the turn follows the scroll: 0 with the tutorial centred, 1 with the lid step centred ----------
const lidStep = document.querySelectorAll('.how article')[1];
let turn = 0,
  lastTick = 0;
const wanted = () => {
  const raw = clamp(1 - lidStep.getBoundingClientRect().top / innerHeight, 0, 1);
  // ease in and out of the turn, so it glides with the scroll and settles when the text is centred
  // rather than whipping through linearly
  const t = ease(raw);
  // rest exactly on a frame, so it is always sharp once it stops
  return calm ? Math.round(t) : Math.round(t * END) / END;
};
function setTurn(t) {
  turn = t;
  laptop.style.setProperty('--turn', t.toFixed(4));
  // until the in-between frames have arrived, just show whichever side is nearer
  const f = ready ? Math.round((1 - t) * END) : t < 0.5 ? END : 0;
  if (f === at) return;
  showFrame(f);
  spun = f !== 0;
}
// Linear interpolation towards the scroll position: each moment covers the same share of what is left, at any
// frame rate. No momentum, so it cannot drift past a resting point. Higher FOLLOW is tighter.
const FOLLOW = 14;
function chase(now) {
  const goal = wanted(),
    dt = clamp((now - lastTick) / 1000, 0, 0.05); // a frame's timestamp can predate the scroll event
  lastTick = now;
  let next = lerp(turn, goal, follow(FOLLOW, dt));
  if (calm || Math.abs(next - goal) < 0.0015) next = goal;
  setTurn(next);
  spinning = next !== goal;
  if (spinning) requestAnimationFrame(chase);
}
function onScroll() {
  if (!wide.matches || spinning || wanted() === turn) return;
  spinning = true;
  lastTick = performance.now();
  requestAnimationFrame(chase);
}
addEventListener('scroll', onScroll, { passive: true });
addEventListener('resize', () => showFrame(at));
showFrame(END);
setTurn(wanted());

// The in-between frames come after everything else, a few at a time: every eighth first, which is enough
// to start turning, then the ones that fill the gaps.
const idle = window.requestIdleCallback ?? ((f) => setTimeout(f, 300));
let loading = false;
async function loadSpin() {
  if (loading) return;
  loading = true;
  // decode no bigger than this screen can show
  size = Math.min(1, (laptop.offsetWidth * Math.min(devicePixelRatio, 2)) / spin.width);
  spinCanvas.width = Math.round(spin.width * size);
  spinCanvas.height = Math.round(spin.height * size);
  const fetchAll = async (list) => {
    const one = async () => {
      for (let i; (i = list.shift()) !== undefined;) {
        try {
          files[i] = await (await fetch(`baked/spin-${i}.webp`, { priority: 'low' })).blob();
        } catch {
          continue; // the nearest frame that did arrive is shown instead
        }
        if (i % SPARSE === 0 || (ready && Math.abs(i - at) <= NEAR)) await decode(i);
      }
    };
    await Promise.all([one(), one(), one(), one()]);
  };
  const order = Array.from({ length: END - 1 }, (_, i) => i + 1);
  await fetchAll(order.filter((i) => i % SPARSE === 0));
  ready = true;
  setTurn(wanted());
  await fetchAll([
    ...order.filter((i) => i % SPARSE && i % 4 === 0),
    ...order.filter((i) => i % 4 === 2),
    ...order.filter((i) => i % 2),
  ]);
  tend();
}
const startSpin = () => {
  if (wide.matches) {
    // straight away if they are already scrolling, otherwise once the page has gone quiet
    addEventListener('scroll', loadSpin, { once: true, passive: true });
    setTimeout(() => idle(loadSpin), 1200);
  } else wide.addEventListener('change', loadSpin, { once: true }); // e.g. a tablet turned on its side
};
if (document.readyState === 'complete') startSpin();
else addEventListener('load', startSpin);

// ---------- mailer: opens, loads, shuts, gets stamped, turns over, flies off, and a new one pops in ----------
{
  const mail = $('.mail');
  const scenes = [
    [400, 'open'],
    [1100, 'loading'],
    [4600, 'shut'],
    [5400, 'stamped'],
    [6300, 'turned'],
    [8000, 'flying'],
    [9400, 'sent'],
  ];
  let timers = [];
  const play = () => {
    timers.forEach(clearTimeout);
    mail.classList.remove(...scenes.map((s) => s[1]));
    if (calm) return mail.classList.add('shut', 'turned');
    void mail.offsetWidth; // restart the css animations
    timers = scenes.map(([ms, name]) => setTimeout(() => mail.classList.add(name), ms));
  };
  $('#resend').addEventListener('click', play);
  new IntersectionObserver(
    ([e], io) => {
      if (e.intersectionRatio < 0.83) return;
      io.disconnect();
      play();
    },
    { threshold: 0.85, rootMargin: '0px 0px -15% 0px' }
  ).observe($('.mailer')); // once the laptop is mostly gone
}

// ---------- things that are not needed at first ----------
// the stickers drifting down the background: once everything else is in
const drift = () => {
  const box = $('.falling');
  box.append(box.firstElementChild.content);
  box.classList.add('in');
};
if (document.readyState === 'complete') drift();
else addEventListener('load', drift);
// peeling: when there is a mouse, and it moves
if (wide.matches && matchMedia('(hover: hover)').matches) {
  addEventListener('pointermove', () => idle(() => import('./peel.js'), { timeout: 300 }), {
    once: true,
    passive: true,
  });
}
// the globe: when it is a couple of screens away
new IntersectionObserver(
  ([e], io) => {
    if (!e.isIntersecting) return;
    io.disconnect();
    import('./globe.js');
  },
  { rootMargin: '1800px' }
).observe($('.world'));
// who drew the stickers, and the ones along the floor: a couple of screens away too
new IntersectionObserver(
  async ([e], io) => {
    if (!e.isIntersecting) return;
    io.disconnect();
    const faq = $('.faq');
    faq.classList.add('near');
    try {
      const [{ LINKS, SAME }, { stickers }] = await Promise.all([
        import('./artists.js'),
        fetch('/api/stickers').then((res) => res.json()),
      ]);
      const names = new Map(); // some are written as "@one, @two" or "@one + @two", some without the @
      for (const { artist } of stickers)
        for (const part of (artist || '').split(/[,/&+]/)) {
          let name = part.trim().replace(/^@/, '');
          name = SAME[name.toLowerCase()] ?? name;
          // a bare Slack ID is no use to anyone reading
          if (name && !/^U[A-Z0-9]{8,}$/.test(name) && !names.has(name.toLowerCase()))
            names.set(name.toLowerCase(), name);
        }
      const sorted = [...names].sort((a, b) => a[1].localeCompare(b[1], 'en'));
      $('.artists ul').append(
        ...sorted.map(([key, name]) => {
          const li = document.createElement('li');
          const href = LINKS[key];
          li.append(
            href ? Object.assign(document.createElement('a'), { href, textContent: name }) : name
          );
          return li;
        })
      );
      faq.classList.toggle('in', sorted.length > 0);
    } catch {} // the box stays hidden
  },
  { rootMargin: '1800px' }
).observe($('.faq'));

// peel.js reads these as live bindings
export { $, clamp, lerp, ease, follow, calm, laptop, lid, spin, at, spun, spinning, lidMatrix };

// ---------- the scroll nudge: only while you are at the top ----------
{
  const nudge = () => $('.scroll-on').classList.toggle('gone', scrollY > 40);
  addEventListener('scroll', nudge, { passive: true });
  nudge();
}

// ---------- the example certificate: grows out of its thumbnail into a dialog ----------
{
  const peek = $('.cert-peek'),
    show = $('.cert-show'),
    big = show.querySelector('img');
  const still = matchMedia('(prefers-reduced-motion: reduce)');
  const load = () => {
    big.loading = 'eager';
  };
  peek.addEventListener('pointerenter', load, { once: true });
  peek.addEventListener('click', (e) => {
    if (e.ctrlKey || e.metaKey || e.shiftKey) return; // opening it in a new tab still works
    e.preventDefault();
    load();
    const from = peek.querySelector('img').getBoundingClientRect();
    show.showModal();
    if (still.matches) return;
    const to = big.getBoundingClientRect();
    const move = `translate(${from.left + from.width / 2 - to.left - to.width / 2}px, ${from.top + from.height / 2 - to.top - to.height / 2}px) scale(${from.width / to.width}) rotate(4deg)`;
    big.animate([{ transform: move }, { transform: 'none' }], {
      duration: 420,
      easing: 'cubic-bezier(0.2, 0.9, 0.3, 1)',
    });
  });
  // a click on the dark area around it closes it
  show.addEventListener('click', (e) => e.target === show && show.close());
}
