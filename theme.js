// Read the saved theme before the page is drawn.
{
  const root = document.documentElement;
  const system = matchMedia('(prefers-color-scheme: dark)');
  const bar = document.createElement('meta');
  bar.name = 'theme-color';
  document.head.append(bar);

  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'theme';
  button.innerHTML = `<svg viewBox="0 0 44 44" aria-hidden="true" stroke-linejoin="round" stroke-linecap="round">
    <g class="moon">
      <path fill="#8195ee" stroke="white" stroke-width="3" d="M29 5a18 18 0 1 0 10 25A16 16 0 0 1 29 5Z"/>
      <path fill="none" stroke="#171b2a" stroke-width="2" d="M10 21q2 3 4 0m3 0q2 3 4 0m-8 6q3 3 6 0"/>
    </g>
    <g class="sun">
      <path fill="#ffca40" stroke="white" stroke-width="3" d="M22 2l5 8 9-2-2 9 8 5-8 5 2 9-9-2-5 8-5-8-9 2 2-9-8-5 8-5-2-9 9 2Z"/>
      <path fill="none" stroke="#48250b" stroke-width="2.5" d="M17 19v2m10-2v2m-9 5q4 4 8 0"/>
    </g>
  </svg>`;

  function apply(dark) {
    root.classList.toggle('dark', dark);
    bar.content = dark ? '#1b202a' : '#dfe3e8';
    button.title = dark ? 'Switch to day mode' : 'Switch to night mode';
    button.setAttribute('aria-label', button.title);
  }
  function sync() {
    let choice;
    try {
      choice = localStorage.getItem('theme');
    } catch {} // storage is turned off
    apply(choice ? choice === 'dark' : system.matches);
  }
  sync();
  system.addEventListener('change', sync);
  button.onclick = () => {
    const dark = !root.classList.contains('dark');
    apply(dark);
    try {
      localStorage.setItem('theme', dark ? 'dark' : 'light');
    } catch {} // the switch still works on this page
  };
  addEventListener('storage', (event) => {
    if (event.key === 'theme' || event.key === null) sync();
  });
  addEventListener('pageshow', (event) => {
    if (event.persisted) sync();
  });
  document.addEventListener('DOMContentLoaded', () => {
    document.querySelector('header, .cert-actions').append(button);
  });
}
