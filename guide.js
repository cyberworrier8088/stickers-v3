// Guides: copy buttons on the code, and the contents list follows along.
import { el } from './site.js';

for (const pre of document.querySelectorAll('.codebox pre')) {
  const button = el(
    'button',
    {
      type: 'button',
      onclick: async () => {
        try {
          await navigator.clipboard.writeText(pre.textContent);
          button.textContent = 'Copied';
        } catch {
          getSelection().selectAllChildren(pre);
          button.textContent = 'Selected, now copy';
        }
        setTimeout(() => {
          button.textContent = 'Copy';
        }, 1800);
      },
    },
    'Copy'
  );
  pre.after(button);
}
const links = new Map(
  [...document.querySelectorAll('.guide > nav a')].map((a) => [a.hash.slice(1), a])
);
const sections = [...links.keys()].map((id) => document.getElementById(id));
const follow = () => {
  const now =
    sections.findLast((s) => s.getBoundingClientRect().top < innerHeight * 0.35) ?? sections[0];
  for (const [id, a] of links) a.classList.toggle('here', id === now.id);
};
addEventListener('scroll', follow, { passive: true });
follow();
