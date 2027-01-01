const utcDay = (time) => Math.floor(time / 86400000);

// Called inside the decision transaction, even when a design may later be withdrawn.
export function recordReview(db, queue, reviewer, queued, now) {
  db.run(
    `INSERT INTO review_days VALUES (?, ?, ?, ?, 1)
     ON CONFLICT(queue, day, reviewer_id) DO UPDATE SET
       decisions = decisions + 1, oldest = MIN(oldest, excluded.oldest)`,
    queue,
    utcDay(now),
    reviewer,
    utcDay(queued ?? now)
  );
}

export function activity(db, queue, user, now = Date.now()) {
  const today = utcDay(now);
  const pending = db.get(
    queue === 'art'
      ? "SELECT COUNT(*) AS waiting, MIN(submitted_at) AS oldest FROM artworks WHERE status = 'submitted'"
      : 'SELECT COUNT(*) AS waiting, MIN(queued_at) AS oldest FROM waiting_projects'
  );
  const leaders = db.all(
    `SELECT reviewer_id, users.name, SUM(decisions) AS total FROM review_days
     JOIN users ON users.id = reviewer_id WHERE queue = ?
     GROUP BY reviewer_id ORDER BY total DESC, reviewer_id LIMIT 10`,
    queue
  );
  const days = db.all(
    `SELECT day, MIN(oldest) AS first, SUM(CASE WHEN reviewer_id = ? THEN decisions ELSE 0 END) AS mine
     FROM review_days WHERE queue = ? GROUP BY day ORDER BY day DESC`,
    user.id,
    queue
  );
  // Skip empty gaps. A gap with a waiting submission ends the streak.
  let from = pending.oldest == null ? today : utcDay(pending.oldest);
  let previous = today;
  let streak = 0;
  for (const { day, first, mine } of days) {
    if (day < previous - 1 && from < previous) break;
    if (mine) streak++;
    else if (day < today) break;
    from = Math.min(from, first);
    previous = day;
  }
  let rank = 0;
  return {
    ...pending,
    streak,
    today: days[0]?.day === today ? days[0].mine : 0,
    leaders: leaders.map(({ reviewer_id, name, total }, i) => {
      if (!i || total !== leaders[i - 1].total) rank = i + 1;
      return { name, total, rank, you: reviewer_id === user.id };
    }),
  };
}
