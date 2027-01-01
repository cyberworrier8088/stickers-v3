import { api, me } from './site.js';
import { load as loadArt } from './artist-review.js';

const $ = (selector) => document.querySelector(selector);

const user = await me;
if (!user?.admin)
  $('#access').textContent = user
    ? 'Only admins can see this page.'
    : 'Sign in as an admin to see this page.';
else {
  $('#access').hidden = true;
  $('#staff').hidden = false;
  await loadArt();
  if (location.hash === '#catalog') $(location.hash).scrollIntoView();
}
