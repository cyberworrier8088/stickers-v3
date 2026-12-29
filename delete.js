// Asks before deleting a project, then deletes it. Used by the dashboard and the project form.
import { api, el } from './site.js';

const WHAT = {
  shipped: "It's waiting for review. Deleting it takes it out of the queue.",
  approved: 'It will disappear from your projects. You keep the tokens you earned.',
};

/** Resolves to true if it was deleted, false if they changed their mind */
export function askDelete({ id, name, status }) {
  return new Promise((done) => {
    let gone = false;
    const problem = el('p.problem', { role: 'alert', hidden: true });
    const yes = el('button.btn.red', { type: 'button' }, 'Delete it');
    const no = el(
      'button.btn.plain',
      { type: 'button', autofocus: true, onclick: () => box.close() },
      'Keep it'
    );
    const box = el(
      'dialog.sheet.ask',
      {
        'aria-labelledby': 'ask-title',
        onclose: () => {
          box.remove();
          done(gone);
        },
      },
      el('h2', { id: 'ask-title' }, `Delete ${name}?`),
      el('p', {}, WHAT[status] ? `${WHAT[status]} ` : '', "You can't undo this."),
      problem,
      el('div.row', {}, yes, no)
    );
    yes.addEventListener('click', async () => {
      yes.disabled = true;
      problem.hidden = true;
      try {
        await api(`projects/${id}`, { method: 'DELETE' });
      } catch (e) {
        if (e.status !== 404) {
          // 404: already deleted, in another tab
          problem.textContent = e.message;
          problem.hidden = false;
          yes.disabled = false;
          return;
        }
      }
      gone = true;
      if (box.open) box.close();
      else done(true);
    });
    document.querySelector('.page').append(box);
    box.showModal();
  });
}
