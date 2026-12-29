// The walkthrough shows one step at a time and keeps the step in the address, so Back and links work.
// Without javascript every step is simply shown, one under the other.
import { me } from './site.js';
import './checklist.js';
import { sweep } from './dots.js';

const steps = [...document.querySelectorAll('.step')];
const links = [...document.querySelectorAll('.trail a')];
const back = document.querySelector('#back'), next = document.querySelector('#next');
document.documentElement.classList.add('js');
document.querySelector('#move').hidden = false;

function show(focus) {
  const at = Math.max(0, steps.findIndex((s) => `#${s.id}` === location.hash));
  steps.forEach((s, i) => {
    s.hidden = i !== at;
    s.classList.toggle('now', i === at);
  });
  links.forEach((a, i) => {
    a.classList.toggle('past', i < at);
    if (i === at) a.setAttribute('aria-current', 'step');
    else a.removeAttribute('aria-current');
  });
  back.style.visibility = at ? 'visible' : 'hidden';
  if (at) back.href = `#${steps[at - 1].id}`;
  const last = at === steps.length - 1;
  next.href = last ? '/dashboard.html' : `#${steps[at + 1].id}`;
  next.textContent = last ? 'Go to your projects' : 'Next';
  if (focus) {
    const h = steps[at].querySelector('h2');
    h.tabIndex = -1;
    h.focus({ preventScroll: true });
    scrollTo({ top: 0, behavior: 'instant' });
  }
  dispatchEvent(new Event('checklist:look'));
}

// ---------- moving between steps ----------
const where = () => steps.findIndex((s) => s.classList.contains('now'));
addEventListener('hashchange', () => {
  const was = where();
  show(true);
  if (where() !== was) sweep(where() > was ? 1 : -1);
});
show(false);
scrollTo(0, 0);

// ---------- coming back from Hack Club Auth ----------
const problem = { cancelled: "You didn't finish signing in. No worries, try again whenever you like.", expired: 'That sign-in took too long or was opened in another browser. Try again.', failed: "Hack Club Auth didn't answer properly. Try again in a minute, or ask in #stickers-help." }[new URLSearchParams(location.search).get('problem')];
if (problem) {
  const p = document.querySelector('#problem');
  p.textContent = problem;
  p.hidden = false;
}
me.then((user) => {
  if (!user) return;
  document.querySelector('#join').hidden = true;
  document.querySelector('#problem').hidden = true;
  const p = document.querySelector('#joined');
  p.textContent = `You're signed in, ${user.name}. That's this step done!`;
  p.hidden = false;
});

// ---------- the stopwatch: runs while you type, stops shortly after you do ----------
{
  const box = document.querySelector('#stopwatch'), time = box.querySelector('.time'), state = box.querySelector('.state');
  const PAUSE = 1500;
  let total = 0, last = 0, tick = null;
  box.hidden = false;
  box.querySelector('output').setAttribute('aria-live', 'off');
  const draw = () => {
    const s = Math.floor(total / 1000);
    time.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  };
  box.querySelector('textarea').addEventListener('input', () => {
    last = performance.now();
    if (tick) return;
    let then = last;
    state.textContent = 'Counting';
    state.classList.add('on');
    tick = setInterval(() => {
      const now = performance.now();
      if (now - last > PAUSE) {
        clearInterval(tick);
        tick = null;
        state.textContent = 'Paused, because you stopped';
        state.classList.remove('on');
        return;
      }
      total += now - then;
      then = now;
      draw();
    }, 100);
  });
}
