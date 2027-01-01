import { api, day, el } from './site.js';

export async function showActivity(queue) {
  const box = document.querySelector(`[data-activity="${queue}"]`);
  const board = el('details', { open: box.querySelector('details')?.open });
  box.replaceChildren(board);
  try {
    const { leaders, streak, today, waiting, oldest } = await api('review/activity/' + queue);
    if (!box.contains(board)) return;
    const title = queue === 'art' ? 'Art' : 'Projects';
    const medals = ['', '🥇', '🥈', '🥉'];
    board.append(
      el('summary', {}, title + ' leaderboard'),
      el(
        'p.help',
        {},
        'Top 10 by reviews, including changes and rejections. One review keeps your streak for the day (UTC). Empty days pause it.'
      ),
      leaders.length
        ? el(
            'ol.ranking',
            {},
            leaders.map(({ rank, name, total, you }) =>
              el(
                'li',
                {},
                el('span', { 'aria-label': 'Rank ' + rank }, medals[rank] || rank),
                el('span', {}, name, you ? ' (you)' : ''),
                el('b', {}, total)
              )
            )
          )
        : el('p', {}, 'No reviews yet.')
    );
    box.prepend(
      el(
        'p',
        {},
        el('strong', {}, streak + (streak === 1 ? ' day' : ' days') + ' in a row'),
        ' · ' + today + ' reviewed today'
      )
    );
    if (box.closest('#overview'))
      box.prepend(
        el(
          'a',
          { href: '/review.html#' + queue },
          title + ': ' + waiting + ' waiting' + (oldest ? ', oldest from ' + day(oldest) : '')
        )
      );
  } catch (error) {
    board.replaceWith(el('p.problem', { role: 'alert' }, error.message));
  }
}
