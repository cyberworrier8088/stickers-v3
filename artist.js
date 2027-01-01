import { api, day, el, me } from './site.js';

const $ = (selector) => document.querySelector(selector);
const form = $('#form');
const status = {
  draft: 'Draft',
  submitted: 'Waiting for review',
  changes: 'Needs changes',
  approved: 'Accepted for the catalog',
  rejected: 'Not accepted',
  published: 'In the catalog',
};
let editing = null;
let previewUrl = '';
let currentUser = null;

function setProblem(node, message, fields = {}) {
  form.querySelectorAll('.error').forEach((error) => error.remove());
  for (const [name, text] of Object.entries(fields)) {
    const field = form.querySelector(`[data-field="${name}"]`);
    field?.append(el('p.error', {}, text));
  }
  node.textContent = message;
  node.hidden = !message;
}

function reviewNote(review) {
  return el(
    'p.note',
    {},
    el('strong', {}, `${review.reviewer}, ${day(review.created_at)}: `),
    review.note
  );
}

function row(artwork) {
  const editable = ['draft', 'changes'].includes(artwork.status);
  const actions = editable
    ? el(
        'div.row',
        {},
        el('button.btn.plain', { type: 'button', onclick: () => edit(artwork) }, 'Edit design'),
        el('button.delete', { type: 'button', onclick: () => discard(artwork) }, 'Delete draft')
      )
    : null;
  return el(
    'article.sheet artwork-row',
    {},
    el(
      'div.artist-row-head',
      {},
      el('h3', {}, artwork.title),
      el(`span.status.${artwork.status}`, {}, status[artwork.status] || artwork.status)
    ),
    artwork.has_image &&
      el('img.shot artwork-preview', {
        src: artwork.image_url,
        alt: `Sticker design: ${artwork.title}`,
        loading: 'lazy',
      }),
    artwork.description && el('p', {}, artwork.description),
    artwork.artist_credit && el('p.quiet', {}, `Credit: ${artwork.artist_credit}`),
    artwork.project_url &&
      el(
        'p',
        {},
        'Project: ',
        el(
          'a',
          { href: artwork.project_url, target: '_blank', rel: 'noopener noreferrer nofollow' },
          'Open link'
        )
      ),
    artwork.status === 'submitted' &&
      el(
        'p.quiet',
        {},
        'It is in the art review queue. We’ll message you on Slack after a decision.'
      ),
    artwork.status === 'approved' &&
      el('p.quiet', {}, 'An admin will check the catalog details before adding it.'),
    artwork.status === 'published' &&
      el('p.quiet', {}, 'It has been added to the public sticker catalog.'),
    artwork.reviews.map(reviewNote),
    actions
  );
}

function discard(artwork) {
  const problem = el('p.problem', { role: 'alert', hidden: true });
  const yes = el('button.btn.red', { type: 'button' }, 'Delete draft');
  const dialog = el(
    'dialog.sheet.ask',
    {
      'aria-labelledby': 'discard-title',
      onclose: () => dialog.remove(),
    },
    el('h2', { id: 'discard-title' }, `Delete ${artwork.title}?`),
    el('p', {}, 'This removes the draft and its private image. You can’t undo it.'),
    problem,
    el(
      'div.row',
      {},
      yes,
      el('button.btn.plain', { type: 'button', onclick: () => dialog.close() }, 'Keep it')
    )
  );
  yes.addEventListener('click', async () => {
    yes.disabled = true;
    problem.hidden = true;
    try {
      await api(`artworks/${artwork.id}`, { method: 'DELETE' });
      dialog.close();
      await refresh();
    } catch (error) {
      problem.textContent = error.message;
      problem.hidden = false;
      yes.disabled = false;
    }
  });
  document.querySelector('.page').append(dialog);
  dialog.showModal();
}

async function refresh() {
  const { artworks } = await api('artworks');
  $('#designs').replaceChildren(...artworks.map(row));
  $('#empty').hidden = artworks.length > 0;
}

function edit(artwork = null) {
  if (previewUrl) URL.revokeObjectURL(previewUrl);
  previewUrl = '';
  editing = artwork;
  form.reset();
  form.querySelectorAll('.error').forEach((error) => error.remove());
  setProblem($('#form-problem'), '');
  $('#form-title').textContent = artwork ? 'Edit your design' : 'New design';
  $('#title').value = artwork?.title || '';
  $('#description').value = artwork?.description || '';
  $('#artist_credit').value = artwork?.artist_credit || currentUser?.name || '';
  $('#project_url').value = artwork?.project_url || '';
  $('#lapse_url').value = artwork?.lapse_url || '';
  $('#hackatime_url').value = artwork?.hackatime_url || '';
  $('#ai_details').value = artwork?.ai_details || '';
  const choice = form.querySelector(`[name="ai_use"][value="${artwork?.ai_use || ''}"]`);
  if (choice) choice.checked = true;
  $('#ai-more').hidden = !artwork?.ai_use || artwork.ai_use === 'none';
  $('#preview').hidden = !artwork?.image_url;
  $('#preview').src = artwork?.image_url || '';
  $('#image').value = '';
  $('#submit').hidden = artwork?.status === 'published';
  form.hidden = false;
  form.scrollIntoView({
    behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth',
    block: 'start',
  });
  $('#title').focus({ preventScroll: true });
}

$('#new').addEventListener('click', () => edit());
$('#cancel').addEventListener('click', () => {
  form.hidden = true;
  editing = null;
});
form.querySelectorAll('[name="ai_use"]').forEach((input) =>
  input.addEventListener('change', () => {
    $('#ai-more').hidden = input.value === 'none';
  })
);
$('#image').addEventListener('change', () => {
  const file = $('#image').files[0];
  if (!file) return;
  if (previewUrl) URL.revokeObjectURL(previewUrl);
  previewUrl = URL.createObjectURL(file);
  $('#preview').src = previewUrl;
  $('#preview').hidden = false;
});

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  const action = event.submitter?.value || 'save';
  const buttons = [...form.querySelectorAll('button')];
  buttons.forEach((button) => (button.disabled = true));
  $('#saved').textContent = action === 'submit' ? 'Sending for review…' : 'Saving draft…';
  setProblem($('#form-problem'), '');
  try {
    const data = Object.fromEntries(new FormData(form));
    const image = $('#image').files[0];
    if (action === 'submit' && !data.rules_confirmed)
      throw Object.assign(new Error('Please confirm your design follows the submission rules.'), {
        fields: { rules_confirmed: 'Read the rules and check this box before sending.' },
      });
    if (action === 'submit' && data.ai_use === 'full')
      throw Object.assign(new Error('Fully AI-made designs cannot be sent for review.'), {
        fields: {
          ai_use: 'Choose a different answer only if it accurately describes your design.',
        },
      });
    if (editing) {
      await api(`artworks/${editing.id}`, { method: 'PUT', body: data });
    } else {
      editing = await api('artworks', { method: 'POST', body: data });
    }
    if (image) await api(`artworks/${editing.id}/image`, { method: 'PUT', body: image });
    if (action === 'submit')
      await api(`artworks/${editing.id}/submit`, {
        method: 'POST',
        body: { rules_confirmed: Boolean(data.rules_confirmed) },
      });
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    previewUrl = '';
    form.hidden = true;
    editing = null;
    await refresh();
  } catch (error) {
    setProblem($('#form-problem'), error.message, error.fields);
  } finally {
    $('#saved').textContent = '';
    buttons.forEach((button) => (button.disabled = false));
  }
});

const user = await me;
currentUser = user;
if (!user) $('#signed-out').hidden = false;
else {
  $('#signed-in').hidden = false;
  try {
    await refresh();
  } catch (error) {
    $('#problem').textContent = error.message;
    $('#problem').hidden = false;
  }
}
