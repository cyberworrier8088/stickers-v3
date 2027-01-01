import { DatabaseSync } from 'node:sqlite';

export function openDb(path) {
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 3000;

    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY,
      sub TEXT NOT NULL UNIQUE,          -- Hack Club Auth's id for this person
      name TEXT NOT NULL,
      email TEXT,
      slack_id TEXT,
      verification TEXT,
      eligible INTEGER,
      access_token TEXT,                 -- only kept while we are waiting for a Slack ID to appear
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id),
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS projects (
      id INTEGER PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id),
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      code_url TEXT NOT NULL DEFAULT '',
      demo_url TEXT NOT NULL DEFAULT '',
      hackatime TEXT NOT NULL DEFAULT '[]', -- JSON list of Hackatime project names
      ai_use TEXT NOT NULL DEFAULT '',      -- '', none, some or most
      ai_details TEXT NOT NULL DEFAULT '',
      screenshot TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'draft', -- draft, shipped, changes, approved, rejected or banned
      shipped_seconds INTEGER,              -- Hackatime total when it was last shipped
      shipped_at INTEGER,
      created_at INTEGER NOT NULL,
      deleted_at INTEGER                    -- hidden, but reviews, tokens and moderation history are kept
    );
    CREATE INDEX IF NOT EXISTS projects_by_user ON projects (user_id);
    CREATE INDEX IF NOT EXISTS banned_screenshots ON projects (screenshot) WHERE status = 'banned';
    CREATE INDEX IF NOT EXISTS projects_by_status ON projects (status, shipped_at);
    CREATE TABLE IF NOT EXISTS project_actions (
      id INTEGER PRIMARY KEY,
      project_id INTEGER NOT NULL REFERENCES projects(id),
      admin_id INTEGER NOT NULL REFERENCES users(id),
      action TEXT NOT NULL CHECK (action IN ('ban', 'restore')),
      previous_status TEXT NOT NULL,
      reason TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS actions_by_project ON project_actions (project_id, id DESC);
    CREATE VIEW IF NOT EXISTS waiting_projects AS
      SELECT p.id, MAX(p.shipped_at, COALESCE((
        SELECT a.created_at FROM project_actions a WHERE a.project_id = p.id
        ORDER BY a.id DESC LIMIT 1
      ), 0)) AS queued_at
      FROM projects p WHERE p.status = 'shipped' AND p.deleted_at IS NULL;
    CREATE TABLE IF NOT EXISTS reviews (
      id INTEGER PRIMARY KEY,
      project_id INTEGER NOT NULL REFERENCES projects(id),
      reviewer_id INTEGER NOT NULL REFERENCES users(id),
      decision TEXT NOT NULL,               -- approved, changes or rejected
      hours REAL NOT NULL DEFAULT 0,
      tokens INTEGER NOT NULL DEFAULT 0,
      note TEXT NOT NULL,                   -- the maker sees this
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS reviews_by_project ON reviews (project_id, id);
    CREATE TABLE IF NOT EXISTS artworks (
      id INTEGER PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id),
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      artist_credit TEXT NOT NULL DEFAULT '',
      project_url TEXT NOT NULL DEFAULT '',
      lapse_url TEXT NOT NULL DEFAULT '',
      hackatime_url TEXT NOT NULL DEFAULT '',
      ai_use TEXT NOT NULL DEFAULT '',
      ai_details TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'draft',
      image_key TEXT,
      image_bytes INTEGER NOT NULL DEFAULT 0,
      submitted_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      catalog_record_id TEXT,
      published_at INTEGER,
      published_by INTEGER REFERENCES users(id)
    );
    CREATE INDEX IF NOT EXISTS artworks_by_user ON artworks (user_id, id DESC);
    CREATE INDEX IF NOT EXISTS artworks_by_queue ON artworks (status, updated_at, id);
    CREATE UNIQUE INDEX IF NOT EXISTS artworks_by_catalog_record ON artworks (catalog_record_id) WHERE catalog_record_id IS NOT NULL;
    CREATE TABLE IF NOT EXISTS artwork_reviews (
      id INTEGER PRIMARY KEY,
      artwork_id INTEGER NOT NULL REFERENCES artworks(id) ON DELETE CASCADE,
      reviewer_id INTEGER NOT NULL REFERENCES users(id),
      decision TEXT NOT NULL,
      note TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS artwork_reviews_by_artwork ON artwork_reviews (artwork_id, id DESC);
    CREATE TABLE IF NOT EXISTS review_days (
      queue TEXT NOT NULL,
      day INTEGER NOT NULL,
      reviewer_id INTEGER NOT NULL REFERENCES users(id),
      oldest INTEGER NOT NULL,
      decisions INTEGER NOT NULL,
      PRIMARY KEY (queue, day, reviewer_id)
    );
    CREATE TABLE IF NOT EXISTS checklist (
      user_id INTEGER NOT NULL REFERENCES users(id),
      item TEXT NOT NULL,
      done_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, item)
    );
    -- who has introduced themselves: member id and message time only, never the message
    CREATE TABLE IF NOT EXISTS intros (slack_id TEXT PRIMARY KEY, ts TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `);
  // databases made before projects could be deleted
  if (
    !db
      .prepare('PRAGMA table_info(projects)')
      .all()
      .some((c) => c.name === 'deleted_at')
  )
    db.exec('ALTER TABLE projects ADD COLUMN deleted_at INTEGER');
  if (
    !db
      .prepare('PRAGMA table_info(artworks)')
      .all()
      .some((c) => c.name === 'project_url')
  )
    db.exec("ALTER TABLE artworks ADD COLUMN project_url TEXT NOT NULL DEFAULT ''");
  // Older reviews only tell us the decision day, not when each revision arrived.
  if (!db.prepare("SELECT 1 FROM meta WHERE key = 'review_days'").get())
    db.exec(`
      BEGIN IMMEDIATE;
      INSERT OR IGNORE INTO review_days
        SELECT 'projects', created_at / 86400000, reviewer_id, created_at / 86400000, COUNT(*)
        FROM reviews GROUP BY 2, 3;
      INSERT OR IGNORE INTO review_days
        SELECT 'art', created_at / 86400000, reviewer_id, created_at / 86400000, COUNT(*)
        FROM artwork_reviews GROUP BY 2, 3;
      INSERT OR IGNORE INTO meta VALUES ('review_days', '1');
      COMMIT;
    `);
  // small helpers, with prepared statements reused
  const cache = new Map();
  const q = (sql) => cache.get(sql) ?? cache.set(sql, db.prepare(sql)).get(sql);
  return {
    get: (sql, ...a) => q(sql).get(...a),
    all: (sql, ...a) => q(sql).all(...a),
    run: (sql, ...a) => q(sql).run(...a),
    tx(fn) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const out = fn();
        db.exec('COMMIT');
        return out;
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    },
    close: () => db.close(),
  };
}
