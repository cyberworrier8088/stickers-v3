const cloud = new Image();
cloud.onload = () => {
  for (const canvas of document.querySelectorAll('.clouds canvas')) {
    canvas.width = canvas.height = cloud.width * 3;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = ctx.createPattern(cloud, 'repeat');
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  }
};
cloud.src = '/baked/cloud.webp';

let dragged;
let top = 10;
document.addEventListener('pointerdown', (e) => {
  const el = e.target.closest('[data-move]');
  if (!el || (e.pointerType === 'mouse' && e.button !== 0)) return;
  e.preventDefault();
  const [x = 0, y = 0] = (el.style.translate || '0px 0px').split(/\s+/).map(Number.parseFloat);
  dragged = { el, id: e.pointerId, x, y, fromX: e.clientX, fromY: e.clientY };
  el.style.zIndex = ++top;
  el.classList.add('moving');
  el.setPointerCapture(e.pointerId);
});

document.addEventListener('pointermove', (e) => {
  if (!dragged || e.pointerId !== dragged.id) return;
  dragged.el.style.translate = `${dragged.x + e.clientX - dragged.fromX}px ${dragged.y + e.clientY - dragged.fromY}px`;
});

/** The dots ripple out from where it was stuck down, as on the home page */
function ripple(el) {
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const box = el.getBoundingClientRect(),
    ring = document.createElement('div');
  ring.className = 'ripple';
  ring.style.left = `${box.left + box.width / 2 + scrollX}px`;
  ring.style.top = `${box.top + box.height / 2 + scrollY}px`;
  ring.addEventListener('animationend', () => ring.remove());
  document.querySelector('#ripples').append(ring);
}

function drop(e) {
  if (!dragged || (e && e.pointerId !== dragged.id)) return;
  const { el } = dragged;
  el.classList.remove('moving');
  dragged = null;
  ripple(el);
}

document.addEventListener('pointerup', drop);
document.addEventListener('pointercancel', drop);
addEventListener('blur', () => drop());
