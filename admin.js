import { api, day, el, me, STATUS } from './site.js';
import { load as loadArt } from './artist-review.js';
import { showActivity } from './activity.js';

const $ = (selector) => document.querySelector(selector);

const filters = $('#filters');
const dialog = $('#action');
let query,
  before,
  selected,
  request = 0;

function project(p) {
  const banned = p.status === 'banned';
  return el(
    'li',
    {},
    el(
      'div.head',
      {},
      el('strong', {}, '#' + p.id + ' ' + p.name),
      el('span.status.' + p.status, {}, STATUS[p.status])
    ),
    el('p.quiet', {}, p.maker + ', shipped ' + day(p.shipped_at)),
    p.last_action &&
      el(
        'p.note',
        {},
        el(
          'strong',
          {},
          (banned ? 'Banned' : 'Restored') + ' by ' + p.acted_by + ' on ' + day(p.acted_at) + '. '
        ),
        p.reason
      ),
    el(
      'div.row',
      {},
      p.code_url &&
        el(
          'a',
          { href: p.code_url, target: '_blank', rel: 'noopener noreferrer nofollow' },
          'View code'
        ),
      p.own
        ? el('span.quiet', {}, 'Another admin must handle your project.')
        : el(
            'button.btn.plain',
            { type: 'button', onclick: () => openAction(p) },
            banned ? 'Restore project' : 'Ban project'
          )
    )
  );
}

async function listProjects(append = false) {
  const turn = ++request;
  if (!append) {
    query = new URLSearchParams(new FormData(filters));
    $('#submissions').replaceChildren();
  }
  const params = new URLSearchParams(query);
  if (append) params.set('before', before);
  $('#older').hidden = true;
  $('#result').textContent = 'Loading projects…';
  try {
    const data = await api('admin/projects?' + params);
    if (turn !== request) return;
    $('#submissions').append(...data.projects.map(project));
    before = data.next;
    $('#older').hidden = !before;
    $('#result').textContent = $('#submissions').childElementCount ? '' : 'No projects match.';
  } catch (error) {
    if (turn !== request) return;
    $('#result').textContent = error.message;
    $('#older').hidden = !append;
  }
}

function openAction(p) {
  selected = p;
  const restore = p.status === 'banned';
  $('#action-title').textContent =
    (restore ? 'Restore ' : 'Ban ') + '#' + p.id + ' ' + p.name + '?';
  $('#effect').textContent = restore
    ? 'This returns the project to its previous status. Only admins see your reason.'
    : 'The maker will see your reason. This locks the project and stops reviews. Their account and earned tokens stay the same.';
  $('#confirm').textContent = restore ? 'Restore project' : 'Ban project';
  $('#action-error').hidden = true;
  $('#reason').value = '';
  dialog.showModal();
}

$('#cancel').onclick = () => dialog.close();
dialog.oncancel = (event) => {
  if ($('#confirm').disabled) event.preventDefault();
};
dialog.querySelector('form').onsubmit = async (event) => {
  event.preventDefault();
  const { id, status, shipped_at, last_action } = selected;
  const action = status === 'banned' ? 'restore' : 'ban';
  $('#confirm').disabled = $('#cancel').disabled = true;
  try {
    await api('admin/projects/' + id, {
      method: 'POST',
      body: { action, status, shipped_at, last_action, reason: $('#reason').value },
    });
    dialog.close();
    showActivity('projects');
    await listProjects();
    $('#notice').textContent = 'Project #' + id + (action === 'ban' ? ' banned.' : ' restored.');
    $('#find').focus();
  } catch (error) {
    $('#action-error').textContent = error.message;
    $('#action-error').hidden = false;
  } finally {
    $('#confirm').disabled = $('#cancel').disabled = false;
  }
};

filters.onsubmit = (event) => {
  event.preventDefault();
  $('#notice').textContent = '';
  listProjects();
};
$('#older').onclick = () => listProjects(true);
const user = await me;
if (!user?.admin)
  $('#access').textContent = user
    ? 'Only admins can see this page.'
    : 'Sign in as an admin to see this page.';
else {
  $('#access').hidden = true;
  $('#staff').hidden = false;
  showActivity('projects');
  showActivity('art');
  await Promise.all([listProjects(), loadArt()]);
  if (['#catalog', '#moderation', '#overview'].includes(location.hash))
    $(location.hash).scrollIntoView();
}
