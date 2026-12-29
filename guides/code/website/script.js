const wall = document.querySelector('#wall');
const count = document.querySelector('#count');
const clear = document.querySelector('#clear');

const stickers = ['🐸', '🎹', '🌱', '⭐', '🍄'];
let total = 0;

wall.addEventListener('click', (event) => {
  const box = wall.getBoundingClientRect();
  const sticker = document.createElement('span');

  // pick a random sticker, and put it where you clicked
  sticker.className = 'sticker';
  sticker.textContent = stickers[Math.floor(Math.random() * stickers.length)];
  sticker.style.left = event.clientX - box.left + 'px';
  sticker.style.top = event.clientY - box.top + 'px';
  wall.append(sticker);

  total = total + 1;
  count.textContent = total;
});

clear.addEventListener('click', () => {
  wall.replaceChildren();
  total = 0;
  count.textContent = total;
});
