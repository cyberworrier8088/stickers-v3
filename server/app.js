import { createHash, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { join, normalize, sep } from 'node:path';
import sharp from 'sharp';
import { activity, recordReview } from './activity.js';
import { createSlack, escapeSlack } from './slack.js';
import { createHackatime } from './hackatime.js';
import { createChecklist } from './checklist.js';
import { createStickers } from './stickers.js';

const ROOT = join(import.meta.dirname, '..');
const DAY = 24 * 3600 * 1000;
const SESSION_DAYS = 30;
const MAX_SHOT = 5 * 1024 * 1024;
const MAX_ARTWORK = 5 * 1024 * 1024;
const MAX_ARTIST_STORAGE = 50 * 1024 * 1024;
const MAX_ART_STORAGE = 2 * 1024 * 1024 * 1024;
const MAX_ART_PIXELS = 4096 * 4096;
const UPLOAD_WINDOW = 60 * 60 * 1000;
const MAX_UPLOADS_PER_HOUR = 10;

// Only these are ever served. Everything else in the repo (server code, .env, the database) stays private.
const PUBLIC_DIRS = new Set(['baked', 'doodles', 'fonts', 'guides', 'mail', 'slides', 'stickers']);
const PUBLIC_FILES = /^(rewards\.json|[\w-]+\.(html|css|js|svg|png|webp))$/;
const TYPES = {
  html: 'text/html; charset=utf-8',
  css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  json: 'application/json',
  svg: 'image/svg+xml',
  py: 'text/plain; charset=utf-8',
  png: 'image/png',
  jpg: 'image/jpeg',
  webp: 'image/webp',
  woff2: 'font/woff2',
  bin: 'application/octet-stream',
};

class Oops extends Error {
  constructor(status, message, fields) {
    super(message);
    Object.assign(this, { status, fields });
  }
}
const hash = (s) => createHash('sha256').update(s).digest('hex');
const localPath = (p) =>
  typeof p === 'string' && /^\/(?![/\\])[^\s\\]*$/.test(p) ? p : '/dashboard.html';

function webUrl(s) {
  try {
    const u = new URL(s);
    return ['http:', 'https:'].includes(u.protocol) && u.hostname.includes('.') ? u.href : null;
  } catch {
    return null;
  }
}

/** Works out the picture type from the bytes, not from what the browser claims */
function pictureType(b) {
  if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10]))) return 'png';
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpg';
  if (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP')
    return 'webp';
  return null;
}

async function readBody(req, limit) {
  const parts = [];
  let size = 0;
  for await (const part of req) {
    size += part.length;
    if (size > limit) throw new Oops(413, 'That is too big.');
    parts.push(part);
  }
  return Buffer.concat(parts);
}
async function readJson(req) {
  if (!req.headers['content-type']?.startsWith('application/json'))
    throw new Oops(415, 'Expected JSON.');
  try {
    const v = JSON.parse(await readBody(req, 100_000));
    if (v && typeof v === 'object' && !Array.isArray(v)) return v;
  } catch (e) {
    if (e instanceof Oops) throw e;
  }
  throw new Oops(400, 'That was not valid JSON.');
}

export function createApp({ config, db, fetch = globalThis.fetch, log = console }) {
  const hackatime = createHackatime({ config, fetch });
  let checklist;
  const slack = createSlack({ config, db, fetch, log, onIntro: (id) => checklist.onIntro(id) });
  checklist = createChecklist({ config, db, slack, hackatime });
  const stickers = createStickers({ config, db, fetch, root: ROOT, webUrl, pictureType, log });
  const uploads = join(config.dataDir, 'uploads');
  const artistArt = join(config.dataDir, 'artist-art');
  const secure = config.baseUrl.startsWith('https:') ? '; Secure' : '';
  const attempts = new Map();

  // ---------- who is asking ----------
  const cookies = (req) =>
    Object.fromEntries(
      (req.headers.cookie || '')
        .split(/;\s*/)
        .filter(Boolean)
        .map((c) => [c.slice(0, c.indexOf('=')), c.slice(c.indexOf('=') + 1)])
    );
  const setCookie = (name, value, age) =>
    `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${age}${secure}`;
  const isAdmin = (user) => Boolean(user.slack_id && config.admins.includes(user.slack_id));
  const isReviewer = (user) =>
    Boolean(user.slack_id && (config.reviewers.includes(user.slack_id) || isAdmin(user)));
  const isArtistReviewer = (user) =>
    Boolean(user.slack_id && (config.artistReviewers.includes(user.slack_id) || isAdmin(user)));

  async function whoIs(req) {
    const token = cookies(req).session;
    if (!token) return null;
    const user = db.get(
      'SELECT users.* FROM sessions JOIN users ON users.id = user_id WHERE token_hash = ? AND expires_at > ?',
      hash(token),
      Date.now()
    );
    return user ?? null;
  }
  async function needUser(req) {
    const user = await whoIs(req);
    if (!user) throw new Oops(401, 'You need to sign in first.');
    return user;
  }
  async function needReviewer(req) {
    const user = await needUser(req);
    if (!isReviewer(user)) throw new Oops(403, 'Only reviewers can do that.');
    return user;
  }
  async function needArtistReviewer(req) {
    const user = await needUser(req);
    if (!isArtistReviewer(user)) throw new Oops(403, 'Only art reviewers can do that.');
    return user;
  }
  async function needAdmin(req) {
    const user = await needUser(req);
    if (!isAdmin(user)) throw new Oops(403, 'Only admins can do that.');
    return user;
  }

  function limitAction(userId, action, limit = MAX_UPLOADS_PER_HOUR) {
    const now = Date.now();
    const key = `${userId}:${action}`;
    const recent = (attempts.get(key) || []).filter((time) => now - time < UPLOAD_WINDOW);
    if (recent.length >= limit) throw new Oops(429, 'Too many requests. Try again in an hour.');
    recent.push(now);
    attempts.set(key, recent);
    if (attempts.size > 1000) {
      for (const [id, times] of attempts) {
        if (!times.some((time) => now - time < UPLOAD_WINDOW) || attempts.size > 1500)
          attempts.delete(id);
      }
    }
  }

  // ---------- Hack Club Auth ----------
  const redirectUri = `${config.baseUrl}/auth/callback`;
  const authPath = (state) =>
    `/oauth/authorize?${new URLSearchParams({ client_id: config.clientId, redirect_uri: redirectUri, response_type: 'code', scope: 'openid profile email slack_id verification_status', state })}`;

  // Signing in can take two trips. Auth's sign-up page turns away anyone who is already signed in there, and
  // doesn't send them back. So "join" first asks quietly whether they are ('look'): if so they come straight
  // back, and only people who aren't go to the sign-up page. The cookie remembers which trip this is.
  const packed = (text) => Buffer.from(text).toString('base64url');
  const unpacked = (text) => Buffer.from(text || '', 'base64url').toString();

  function goToAuth(res, trip, next, email = '') {
    if (!config.clientId) throw new Oops(503, 'Sign-in is not set up yet.');
    const state = randomBytes(16).toString('hex');
    res.setHeader(
      'set-cookie',
      setCookie('signin', [state, packed(next), trip, packed(email)].join('.'), 3600)
    );
    const path = {
      peek: () => `${authPath(state)}&prompt=none`,
      look: () => `${authPath(state)}&prompt=none`,
      login: () => authPath(state),
      // The Stickers sign-up also makes their Slack account and joins the sticker channels
      join: () =>
        `/join/stickers?${new URLSearchParams({ ...(email && { email }), return_to: authPath(state) })}`,
    }[trip]();
    redirect(res, config.authUrl + path);
  }
  async function startSignIn(req, res, params, join) {
    const next = localPath(params.get('next'));
    if (join && (await whoIs(req)))
      return redirect(res, next === '/start.html' ? '/dashboard.html' : next);
    goToAuth(res, join ? 'look' : 'login', next, (params.get('email') || '').trim().slice(0, 254));
  }

  /** The Start button. People who have been before go to their projects, everyone else to the walkthrough */
  async function start(req, res) {
    if (await whoIs(req)) return redirect(res, '/dashboard.html');
    if (!config.clientId) return redirect(res, '/start.html');
    goToAuth(res, 'peek', '/start.html');
  }

  async function userInfo(accessToken) {
    const res = await fetch(`${config.authUrl}/oauth/userinfo`, {
      headers: { authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`userinfo said ${res.status}`);
    return res.json();
  }

  async function finishSignIn(req, res, url) {
    const [state, packedNext, trip, email] = (cookies(req).signin || '').split('.');
    const next = localPath(unpacked(packedNext));
    const clear = setCookie('signin', '', 0);
    const error = url.searchParams.get('error');
    if (error && trip === 'look' && state === url.searchParams.get('state')) {
      // not signed in there, or signed in but Auth needs to ask them something first
      return goToAuth(res, error === 'login_required' ? 'join' : 'login', next, unpacked(email));
    }
    if (error && trip === 'peek' && state === url.searchParams.get('state')) {
      // they pressed Start and aren't signed in: that's fine, the walkthrough has a step for it
      res.setHeader('set-cookie', clear);
      return redirect(res, next);
    }
    if (error) {
      res.setHeader('set-cookie', clear);
      return redirect(res, '/start.html?problem=cancelled#profile');
    }
    if (!state || state !== url.searchParams.get('state') || !url.searchParams.get('code')) {
      res.setHeader('set-cookie', clear);
      return redirect(res, '/start.html?problem=expired#profile');
    }
    let info, token;
    try {
      const r = await fetch(`${config.authUrl}/oauth/token`, {
        method: 'POST',
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code: url.searchParams.get('code'),
          redirect_uri: redirectUri,
          client_id: config.clientId,
          client_secret: config.clientSecret,
        }),
        signal: AbortSignal.timeout(10_000),
      });
      const body = await r.json();
      if (!r.ok) throw new Error(`token request said ${body.error || r.status}`);
      token = body.access_token;
      info = await userInfo(token);
      if (!info.sub) throw new Error('userinfo had no sub');
    } catch (e) {
      log.error(`Sign-in failed: ${e.message}`);
      res.setHeader('set-cookie', clear);
      return redirect(res, '/start.html?problem=failed#profile');
    }
    const slackId = info.slack_id || config.devSlackId || null;
    const beenBefore = Boolean(db.get('SELECT 1 FROM users WHERE sub = ?', info.sub));
    const user = db.get(
      `INSERT INTO users (sub, name, email, slack_id, verification, eligible, access_token, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (sub) DO UPDATE SET name = excluded.name, email = excluded.email, slack_id = excluded.slack_id,
         verification = excluded.verification, eligible = excluded.eligible, access_token = excluded.access_token
       RETURNING *`,
      info.sub,
      info.given_name || info.name || 'Hack Clubber',
      info.email ?? null,
      slackId,
      info.verification_status ?? null,
      info.ysws_eligible == null ? null : Number(info.ysws_eligible),
      slackId ? null : token,
      Date.now()
    );
    const session = randomBytes(32).toString('base64url');
    db.run('DELETE FROM sessions WHERE expires_at < ?', Date.now());
    db.run(
      'INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)',
      hash(session),
      user.id,
      Date.now() + SESSION_DAYS * DAY
    );
    res.setHeader('set-cookie', [clear, setCookie('session', session, SESSION_DAYS * 24 * 3600)]);
    // the walkthrough is for new people. Anyone else pressing Start goes to their projects
    redirect(res, beenBefore && next === '/start.html' ? '/dashboard.html' : next);
  }

  /** Slack accounts can appear a moment after signing up, so look again if we did not get one */
  async function withSlack(user) {
    if (user.slack_id || !user.access_token) return user;
    try {
      const { slack_id: id } = await userInfo(user.access_token);
      if (
        id &&
        db.run(
          'UPDATE users SET slack_id = ?, access_token = NULL WHERE id = ? AND access_token = ?',
          id,
          user.id,
          user.access_token
        ).changes
      ) {
        return { ...user, slack_id: id, access_token: null };
      }
    } catch {
      /* try again next time */
    }
    return user;
  }

  // ---------- projects ----------
  const reviewsOf = (id) =>
    db.all(
      'SELECT decision, hours, tokens, note, reviews.created_at, users.name AS reviewer FROM reviews JOIN users ON users.id = reviewer_id WHERE project_id = ? ORDER BY reviews.id DESC',
      id
    );
  const show = ({ user_id, deleted_at, hackatime: h, ...p }) => ({
    ...p,
    hackatime: JSON.parse(h),
    reviews: reviewsOf(p.id),
    ...(p.status === 'banned' && {
      ban_reason: db.get(
        'SELECT reason FROM project_actions WHERE project_id = ? ORDER BY id DESC LIMIT 1',
        p.id
      )?.reason,
    }),
  });
  const balance = (user) =>
    db.get(
      "SELECT COALESCE(SUM(tokens), 0) AS n FROM reviews JOIN projects ON projects.id = project_id WHERE user_id = ? AND decision = 'approved'",
      user.id
    ).n;

  function ownProject(user, id) {
    const p = db.get(
      'SELECT * FROM projects WHERE id = ? AND user_id = ? AND deleted_at IS NULL',
      id,
      user.id
    );
    if (!p) throw new Oops(404, "We can't find that project.");
    return p;
  }
  function editable(user, id) {
    const p = ownProject(user, id);
    if (p.status === 'banned')
      throw new Oops(
        409,
        'An admin banned this project. Ask in #stickers-help if you think this was a mistake.'
      );
    if (p.status === 'shipped')
      throw new Oops(
        409,
        'This project is waiting for review, so it is locked until a reviewer has looked at it.'
      );
    if (p.status === 'rejected')
      throw new Oops(
        409,
        'This project was rejected, so it cannot be changed. Ask in #stickers-help if you think that is a mistake.'
      );
    return p;
  }

  // Keep the history for reviewed or moderated projects.
  async function remove(user, id) {
    const p = ownProject(user, id);
    if (
      db.get('SELECT 1 FROM reviews WHERE project_id = ?', id) ||
      db.get('SELECT 1 FROM project_actions WHERE project_id = ?', id)
    ) {
      db.run('UPDATE projects SET deleted_at = ? WHERE id = ?', Date.now(), id);
      return;
    }
    db.run('DELETE FROM projects WHERE id = ?', id);
    if (p.screenshot) await unlink(join(uploads, p.screenshot)).catch(() => {});
  }

  /** Drafts can be saved half finished. Only what has been filled in is checked here. */
  function cleanProject(input) {
    const text = (k, max) =>
      String(input[k] ?? '')
        .trim()
        .slice(0, max);
    const fields = {};
    const out = {
      name: text('name', 80),
      description: text('description', 2000),
      ai_details: text('ai_details', 2000),
    };
    if (!out.name) fields.name = 'Give your project a name.';
    for (const k of ['code_url', 'demo_url']) {
      const raw = text(k, 500);
      out[k] = raw && webUrl(raw);
      if (raw && !out[k]) fields[k] = 'That needs to be a full link, starting with https://';
    }
    out.ai_use = ['none', 'some', 'most'].includes(input.ai_use) ? input.ai_use : '';
    if (out.ai_use === 'none') out.ai_details = '';
    out.hackatime = JSON.stringify(
      [
        ...new Set(
          (Array.isArray(input.hackatime) ? input.hackatime : [])
            .filter((n) => typeof n === 'string' && n)
            .map((n) => n.slice(0, 200))
        ),
      ].slice(0, 20)
    );
    if (Object.keys(fields).length) throw new Oops(422, 'A few things need fixing.', fields);
    return out;
  }

  /** Is this a public GitHub repo with a README? Says yes if GitHub cannot tell us, as a person checks too. */
  async function repoProblem(url) {
    const u = new URL(url);
    if (!/^(www\.)?github\.com$/.test(u.hostname)) return null;
    const [owner, repo] = u.pathname.split('/').filter(Boolean);
    if (!owner || !repo)
      return 'Link to the repository itself, like https://github.com/you/your-project';
    const api = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo.replace(/\.git$/, ''))}`;
    const ask = async (path) => {
      try {
        return (
          await fetch(api + path, {
            headers: { 'user-agent': 'stickers', accept: 'application/vnd.github+json' },
            signal: AbortSignal.timeout(8000),
          })
        ).status;
      } catch {
        return 0;
      }
    };
    if ((await ask('')) === 404)
      return "We can't open that repository. Check the link, and make sure it is public.";
    if ((await ask('/readme')) === 404)
      return 'That repository has no README yet. Add one, then ship again.';
    return null;
  }

  async function ship(user, id) {
    const p = editable(user, id);
    const fields = {};
    if (p.description.length < 30)
      fields.description =
        'Tell us a bit more: what it does and why you made it (30 characters or more).';
    if (!p.code_url) fields.code_url = 'Add the link to your code.';
    if (!p.demo_url) fields.demo_url = 'Add a link where someone can try it.';
    if (!p.screenshot) fields.screenshot = 'Add a screenshot.';
    if (!p.ai_use)
      fields.ai_use = 'Tell us whether you used AI. Any answer is fine, as long as it is true.';
    if (['some', 'most'].includes(p.ai_use) && p.ai_details.length < 20)
      fields.ai_details = 'Say which tools you used and what for (20 characters or more).';
    const names = JSON.parse(p.hackatime);
    if (!names.length) fields.hackatime = 'Pick the Hackatime project that goes with this.';
    let seconds = 0;
    if (names.length) {
      const h = await hackatime.projects(user.slack_id);
      if (h.state !== 'ok')
        fields.hackatime =
          h.state === 'down'
            ? "Hackatime isn't answering right now. Try again in a few minutes."
            : "We can't read your Hackatime stats. Check your account is set up and your stats are public.";
      else {
        seconds = h.projects
          .filter((x) => names.includes(x.name))
          .reduce((a, x) => a + x.seconds, 0);
        if (!seconds) fields.hackatime = 'Those Hackatime projects have no time on them yet.';
      }
    }
    if (p.code_url && !fields.code_url) {
      const problem = await repoProblem(p.code_url);
      if (problem) fields.code_url = problem;
    }
    if (Object.keys(fields).length)
      throw new Oops(422, 'Nearly there! A few things need fixing before you can ship.', fields);
    // Check the same draft again after waiting on Hackatime and GitHub.
    const current = ownProject(user, id);
    if (Object.keys(p).some((key) => p[key] !== current[key]))
      throw new Oops(409, 'This project changed. Refresh before shipping.');
    const { changes } = db.run(
      "UPDATE projects SET status = 'shipped', shipped_at = ?, shipped_seconds = ? WHERE id = ? AND deleted_at IS NULL AND status IN ('draft', 'changes', 'approved')",
      Math.max(Date.now(), (p.shipped_at ?? 0) + 1),
      Math.round(seconds),
      p.id
    );
    if (!changes) throw new Oops(409, 'This project changed. Refresh to see its status.');
    await slack.dm(
      user.slack_id,
      `:ship: *${escapeSlack(p.name)}* is shipped! A reviewer will look at it. We look at thousands of projects, so it might take around a week. I'll message you when it's done.`
    );
    return show(ownProject(user, id));
  }

  // ---------- admin ----------
  function adminProjects(admin, params) {
    const q = (params.get('q') || '').trim();
    const before = params.get('before') || '';
    const status = params.get('status') || '';
    if (
      q.length > 80 ||
      (before && !/^\d{1,15}$/.test(before)) ||
      !['', 'shipped', 'approved', 'changes', 'rejected', 'banned'].includes(status)
    )
      throw new Oops(400, 'Check the project filters.');
    const rows = db.all(
      `SELECT p.id, p.name, p.status, p.shipped_at, CASE WHEN p.status = 'shipped' THEN p.code_url END AS code_url, u.name AS maker,
         p.user_id = ? AS own, a.id AS last_action, a.reason, a.created_at AS acted_at, staff.name AS acted_by
       FROM projects p JOIN users u ON u.id = p.user_id
       LEFT JOIN project_actions a ON a.id = (
         SELECT id FROM project_actions WHERE project_id = p.id ORDER BY id DESC LIMIT 1
       )
       LEFT JOIN users staff ON staff.id = a.admin_id
       WHERE p.deleted_at IS NULL AND p.shipped_at IS NOT NULL AND p.status <> 'draft'
         AND p.id < ? AND (? = '' OR p.status = ?)
         AND (instr(lower(p.name), lower(?)) OR instr(lower(u.name), lower(?)) OR CAST(p.id AS TEXT) = ?)
       ORDER BY p.id DESC LIMIT 26`,
      admin.id,
      before ? Number(before) : Number.MAX_SAFE_INTEGER,
      status,
      status,
      q,
      q,
      q
    );
    return { projects: rows.slice(0, 25), next: rows.length > 25 ? rows[24].id : null };
  }

  function moderate(admin, id, input) {
    const { action } = input;
    const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
    if (!['ban', 'restore'].includes(action) || reason.length < 10 || reason.length > 500)
      throw new Oops(422, 'Choose an action and give a reason in 10 to 500 characters.');
    db.tx(() => {
      const p = db.get(
        "SELECT user_id, status, shipped_at FROM projects WHERE id = ? AND deleted_at IS NULL AND shipped_at IS NOT NULL AND status <> 'draft'",
        id
      );
      if (!p) throw new Oops(404, 'No submitted project found.');
      if (p.user_id === admin.id)
        throw new Oops(403, 'Another admin must handle your own project.');
      const last = db.get(
        'SELECT id, previous_status FROM project_actions WHERE project_id = ? ORDER BY id DESC LIMIT 1',
        id
      );
      if (
        input.status !== p.status ||
        input.shipped_at !== p.shipped_at ||
        input.last_action !== (last?.id ?? null) ||
        (action === 'restore') !== (p.status === 'banned')
      )
        throw new Oops(409, 'This project changed. Refresh the list and try again.');
      const status = action === 'ban' ? 'banned' : last.previous_status;
      db.run('UPDATE projects SET status = ? WHERE id = ?', status, id);
      db.run(
        'INSERT INTO project_actions (project_id, admin_id, action, previous_status, reason, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        id,
        admin.id,
        action,
        p.status,
        reason,
        Date.now()
      );
    });
    return { ok: true };
  }

  // ---------- reviewing ----------
  // Another reviewer can clear earlier cards while this page is open.
  const pageSize = 20;
  function after(params) {
    const cursor = params.get('cursor');
    if (cursor === null) return [0, 0];
    if (!/^\d{1,15}:\d{1,15}$/.test(cursor)) throw new Oops(400, 'Invalid queue page.');
    return cursor.split(':').map(Number);
  }

  function nextCursor(rows) {
    if (rows.length <= pageSize) return null;
    rows.pop();
    const last = rows.at(-1);
    return `${last.queued_at}:${last.id}`;
  }

  function queue(params, reviewer) {
    const rows = db.all(
      `SELECT p.*, w.queued_at, u.name AS maker, u.slack_id AS maker_slack, u.eligible,
        (SELECT COALESCE(SUM(hours), 0) FROM reviews WHERE project_id = p.id AND decision = 'approved') AS paid_hours
       FROM waiting_projects w JOIN projects p ON p.id = w.id JOIN users u ON u.id = p.user_id
       WHERE (w.queued_at, w.id) > (?, ?) ORDER BY w.queued_at, w.id LIMIT ?`,
      ...after(params),
      pageSize + 1
    );
    const next_cursor = nextCursor(rows);
    return {
      projects: rows.map((row) => ({ ...show(row), own: row.user_id === reviewer.id })),
      total: db.get('SELECT COUNT(*) AS n FROM waiting_projects').n,
      next_cursor,
      tokens_per_hour: config.tokensPerHour,
    };
  }

  async function review(reviewer, id, input) {
    const p = db.get(
      `SELECT projects.*, users.slack_id AS maker_slack, waiting_projects.queued_at
       FROM projects JOIN users ON users.id = user_id LEFT JOIN waiting_projects ON waiting_projects.id = projects.id
       WHERE projects.id = ? AND deleted_at IS NULL`,
      id
    );
    if (!p) throw new Oops(404, "We can't find that project. Its maker may have deleted it.");
    if (p.user_id === reviewer.id)
      throw new Oops(403, 'Someone else has to review your own project.');
    const fields = {};
    const { decision } = input;
    if (!['approved', 'changes', 'rejected'].includes(decision))
      fields.decision = 'Choose a decision.';
    const note = typeof input.note === 'string' ? input.note.trim().slice(0, 2000) : '';
    if (note.length < 10) fields.note = 'Leave the maker a note. They will read it.';
    const pays = decision === 'approved';
    const amount = (value) =>
      typeof value === 'number' || (typeof value === 'string' && /^\d*\.?\d+$/.test(value.trim()))
        ? Number(value)
        : NaN;
    const hours = pays ? amount(input.hours) : 0,
      tokens = pays ? amount(input.tokens) : 0;
    if (pays && !(hours >= 0 && hours <= 1000)) fields.hours = 'Enter the hours you are approving.';
    if (pays && !(Number.isInteger(tokens) && tokens >= 0 && tokens <= 100_000))
      fields.tokens = 'Enter a whole number of tokens.';
    if (Object.keys(fields).length) throw new Oops(422, 'A few things need fixing.', fields);
    db.tx(() => {
      if (
        !db.run(
          'UPDATE projects SET status = ? WHERE id = (SELECT id FROM waiting_projects WHERE id = ? AND queued_at = ?)',
          decision,
          id,
          Number.isSafeInteger(input.queued_at) ? input.queued_at : null
        ).changes
      )
        throw new Oops(409, 'This project changed. Refresh the queue before reviewing it.');
      const now = Date.now();
      recordReview(db, 'projects', reviewer.id, p.queued_at, now);
      db.run(
        'INSERT INTO reviews (project_id, reviewer_id, decision, hours, tokens, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        id,
        reviewer.id,
        decision,
        hours,
        tokens,
        note,
        now
      );
    });
    const says = {
      approved: `is approved! You earned *${tokens} tokens*.`,
      changes: 'needs a few changes before it can be approved.',
      rejected: 'was rejected.',
    }[decision];
    await slack.dm(
      p.maker_slack,
      `*${escapeSlack(p.name)}* ${says}\n>${escapeSlack(note).replace(/\n/g, '\n>')}\n${config.baseUrl}/dashboard.html`
    );
    return { ok: true };
  }

  // ---------- artist submissions ----------
  function lapseUrl(value) {
    try {
      const url = new URL(value);
      if (
        url.protocol !== 'https:' ||
        url.host !== 'lapse.hackclub.com' ||
        url.username ||
        url.password ||
        !/^\/timelapse\/[A-Za-z0-9_-]{6,64}\/?$/.test(url.pathname)
      )
        return null;
      return `${url.origin}${url.pathname.replace(/\/$/, '')}`;
    } catch {
      return null;
    }
  }

  function hackatimeUrl(value) {
    try {
      const url = new URL(value);
      const path = url.pathname;
      if (
        url.protocol !== 'https:' ||
        url.host !== 'hackatime.hackclub.com' ||
        url.username ||
        url.password ||
        !/^\/(?:@[A-Za-z0-9_-]+|users\/[A-Za-z0-9_-]+)\/project\/.+/.test(path)
      )
        return null;
      return url.href;
    } catch {
      return null;
    }
  }

  function projectUrl(value) {
    try {
      const url = new URL(value);
      if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return null;
      return url.href;
    } catch {
      return null;
    }
  }

  function cleanArtwork(input, defaultCredit = '') {
    const text = (key, max) =>
      (typeof input[key] === 'string' ? input[key] : '').trim().slice(0, max);
    const fields = {};
    const title = text('title', 80);
    const description = text('description', 1500);
    const artist_credit = text('artist_credit', 80) || defaultCredit.trim().slice(0, 80);
    const project = text('project_url', 500);
    const lapse = text('lapse_url', 500);
    const hackatime = text('hackatime_url', 500);
    const project_url = project ? projectUrl(project) : '';
    const ai_use = ['none', 'ideas', 'parts', 'full'].includes(input.ai_use) ? input.ai_use : '';
    const ai_details = ai_use === 'none' ? '' : text('ai_details', 2000);
    const lapse_url = lapse ? lapseUrl(lapse) : '';
    const hackatime_url = hackatime ? hackatimeUrl(hackatime) : '';

    if (!title) fields.title = 'Give your design a name.';
    if (project && !project_url) fields.project_url = 'Use a complete http or https project link.';
    if (lapse && !lapse_url) fields.lapse_url = 'Add a Lapse timelapse link.';
    if (hackatime && !hackatime_url) fields.hackatime_url = 'Add a shared Hackatime project link.';
    if (input.ai_use && !ai_use) fields.ai_use = 'Choose how you used AI.';
    if (Object.keys(fields).length) throw new Oops(422, 'A few things need fixing.', fields);
    return {
      title,
      description,
      artist_credit,
      project_url,
      lapse_url,
      hackatime_url,
      ai_use,
      ai_details,
    };
  }

  const artworkReviews = (id) =>
    db.all(
      'SELECT decision, note, artwork_reviews.created_at, users.name AS reviewer FROM artwork_reviews JOIN users ON users.id = reviewer_id WHERE artwork_id = ? ORDER BY artwork_reviews.id DESC',
      id
    );

  function showArtwork(row) {
    const { user_id, image_key, image_bytes, catalog_record_id, published_by, ...artwork } = row;
    return {
      ...artwork,
      has_image: Boolean(image_key),
      image_url: image_key ? `/api/artworks/${artwork.id}/image` : null,
      reviews: artworkReviews(artwork.id),
    };
  }

  function ownArtwork(user, id) {
    const artwork = db.get('SELECT * FROM artworks WHERE id = ? AND user_id = ?', id, user.id);
    if (!artwork) throw new Oops(404, "We can't find that design.");
    return artwork;
  }

  function editableArtwork(user, id) {
    const artwork = ownArtwork(user, id);
    if (!['draft', 'changes'].includes(artwork.status))
      throw new Oops(409, 'This design is locked while it is being reviewed.');
    return artwork;
  }

  function validateArtworkForSubmit(artwork, input) {
    const fields = {};
    if (!artwork.artist_credit)
      fields.artist_credit = 'Add the name or handle you want us to credit.';
    if (input.rules_confirmed !== true)
      fields.rules_confirmed = 'Read the submission rules and confirm your design follows them.';
    if (!artwork.lapse_url) fields.lapse_url = 'Add a Lapse link showing how you made it.';
    if (!artwork.image_key) fields.image = 'Upload your design first.';
    if (!artwork.ai_use) fields.ai_use = 'Tell us whether you used AI.';
    if (artwork.ai_use === 'full')
      fields.ai_use = "Sorry, we can't accept designs generated entirely by AI.";
    if (['ideas', 'parts'].includes(artwork.ai_use) && artwork.ai_details.length < 10)
      fields.ai_details = 'Say which tool you used and what it helped with.';
    if (Object.keys(fields).length) throw new Oops(422, 'A few things need fixing.', fields);
  }

  async function saveArtworkImage(user, id, bytes) {
    let metadata, normalized;
    try {
      metadata = await sharp(bytes, {
        limitInputPixels: MAX_ART_PIXELS,
        failOn: 'error',
      }).metadata();
      if (
        !['png', 'jpeg', 'webp'].includes(metadata.format) ||
        !metadata.width ||
        !metadata.height ||
        metadata.width > 4096 ||
        metadata.height > 4096 ||
        (metadata.pages ?? 1) > 1
      )
        throw new Oops(422, 'Use one PNG, JPEG or WebP image up to 4096 pixels wide and tall.');
      normalized = await sharp(bytes, { limitInputPixels: MAX_ART_PIXELS, failOn: 'error' })
        .rotate()
        .webp({ lossless: true, effort: 4 })
        .toBuffer();
    } catch (error) {
      if (error instanceof Oops) throw error;
      throw new Oops(422, 'That image could not be opened. Try exporting it as PNG, JPEG or WebP.');
    }
    if (normalized.length > MAX_ARTWORK)
      throw new Oops(413, 'The cleaned image is over 5 MB. Export a smaller image and try again.');

    const key = `${randomBytes(16).toString('hex')}.webp`;
    const path = join(artistArt, key);
    await mkdir(artistArt, { recursive: true, mode: 0o700 });
    await writeFile(path, normalized, { flag: 'wx', mode: 0o600 });
    let oldKey;
    try {
      db.tx(() => {
        const current = editableArtwork(user, id);
        const account = db.get(
          'SELECT COALESCE(SUM(image_bytes), 0) AS bytes FROM artworks WHERE user_id = ?',
          user.id
        ).bytes;
        const total = db.get('SELECT COALESCE(SUM(image_bytes), 0) AS bytes FROM artworks').bytes;
        const increase = normalized.length - current.image_bytes;
        if (account + increase > MAX_ARTIST_STORAGE)
          throw new Oops(409, 'Your saved designs have reached the 50 MB storage limit.');
        if (total + increase > MAX_ART_STORAGE)
          throw new Oops(503, 'The art upload space is full. Ask an admin for help.');
        oldKey = current.image_key;
        db.run(
          "UPDATE artworks SET image_key = ?, image_bytes = ?, updated_at = ? WHERE id = ? AND user_id = ? AND status IN ('draft', 'changes')",
          key,
          normalized.length,
          Date.now(),
          id,
          user.id
        );
      });
    } catch (error) {
      await unlink(path).catch(() => {});
      throw error;
    }
    if (oldKey) await unlink(join(artistArt, oldKey)).catch(() => {});
    return { has_image: true };
  }

  async function reviewArtwork(reviewer, id, input) {
    const artwork = db.get(
      'SELECT artworks.*, users.slack_id AS maker_slack FROM artworks JOIN users ON users.id = user_id WHERE artworks.id = ?',
      id
    );
    if (!artwork) throw new Oops(404, "We can't find that design.");
    if (artwork.user_id === reviewer.id)
      throw new Oops(403, 'Someone else has to review your design.');
    const decision = input.decision;
    const note = (typeof input.note === 'string' ? input.note : '').trim().slice(0, 2000);
    const fields = {};
    if (!['approved', 'changes', 'rejected'].includes(decision))
      fields.decision = 'Choose a decision.';
    if (note.length < 10) fields.note = 'Leave the artist a useful note.';
    if (Object.keys(fields).length) throw new Oops(422, 'A few things need fixing.', fields);
    db.tx(() => {
      if (
        !db.run(
          "UPDATE artworks SET status = ?, updated_at = ? WHERE id = ? AND status = 'submitted' AND submitted_at = ?",
          decision,
          Date.now(),
          id,
          Number.isSafeInteger(input.submitted_at) ? input.submitted_at : null
        ).changes
      )
        throw new Oops(409, 'This design changed. Refresh the queue before reviewing it.');
      const now = Date.now();
      recordReview(db, 'art', reviewer.id, artwork.submitted_at, now);
      db.run(
        'INSERT INTO artwork_reviews (artwork_id, reviewer_id, decision, note, created_at) VALUES (?, ?, ?, ?, ?)',
        id,
        reviewer.id,
        decision,
        note,
        now
      );
    });
    if (artwork.maker_slack) {
      const says = {
        approved: 'was accepted for the sticker catalog.',
        changes: 'needs a few changes before another review.',
        rejected: 'was not accepted for the sticker catalog.',
      }[decision];
      await slack.dm(
        artwork.maker_slack,
        `Your sticker design *${escapeSlack(artwork.title)}* ${says}\n>${escapeSlack(note).replace(/\n/g, '\n>')}\n${config.baseUrl}/artist.html`
      );
    }
    return { ok: true };
  }

  function artworkPage(params, user, status) {
    const rows = db.all(
      `SELECT a.*, u.name AS maker, a.updated_at AS queued_at
       FROM artworks a JOIN users u ON u.id = a.user_id
       WHERE a.status = ? AND (a.updated_at, a.id) > (?, ?)
       ORDER BY a.updated_at, a.id LIMIT ?`,
      status,
      ...after(params),
      pageSize + 1
    );
    const next_cursor = nextCursor(rows);
    return {
      artworks: rows.map((row) => ({
        ...showArtwork(row),
        own: row.user_id === user.id,
      })),
      total: db.get('SELECT COUNT(*) AS n FROM artworks WHERE status = ?', status).n,
      next_cursor,
    };
  }

  async function publishArtwork(admin, id, input) {
    const recordId = typeof input.record_id === 'string' ? input.record_id.trim() : '';
    if (!/^rec[A-Za-z0-9]{8,30}$/.test(recordId))
      throw new Oops(422, 'Enter the Airtable record ID that was created for this design.', {
        record_id: 'Airtable record IDs start with rec.',
      });
    const pending = db.get('SELECT * FROM artworks WHERE id = ?', id);
    if (!pending) throw new Oops(404, "We can't find that design.");
    if (pending.user_id === admin.id)
      throw new Oops(403, 'Another admin has to add your own design to the catalog.');
    if (pending.status !== 'approved')
      throw new Oops(409, 'This design is no longer waiting for the catalog.');
    if (!(await stickers.all()).some((sticker) => sticker.id === recordId))
      throw new Oops(
        409,
        'That record is not in the public sticker list yet. Check the Airtable entry and try again after the catalog refreshes.'
      );
    let artwork;
    db.tx(() => {
      artwork = db.get('SELECT * FROM artworks WHERE id = ?', id);
      if (!artwork) throw new Oops(404, "We can't find that design.");
      if (artwork.user_id === admin.id)
        throw new Oops(403, 'Another admin has to add your own design to the catalog.');
      if (db.get('SELECT 1 FROM artworks WHERE catalog_record_id = ? AND id <> ?', recordId, id))
        throw new Oops(409, 'That Airtable record is already linked to another design.');
      if (
        !db.run(
          "UPDATE artworks SET status = 'published', catalog_record_id = ?, published_at = ?, published_by = ?, image_key = NULL, image_bytes = 0, updated_at = ? WHERE id = ? AND status = 'approved'",
          recordId,
          Date.now(),
          admin.id,
          Date.now(),
          id
        ).changes
      )
        throw new Oops(409, 'This design is no longer waiting for the catalog.');
    });
    if (artwork.image_key) await unlink(join(artistArt, artwork.image_key)).catch(() => {});
    return { ok: true };
  }

  // ---------- answering ----------
  function redirect(res, to) {
    res.writeHead(302, { location: to, 'cache-control': 'no-store' }).end();
  }
  function json(res, body, status = 200) {
    res
      .writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      .end(JSON.stringify(body));
  }

  async function sendFile(req, res, path, cache) {
    let info;
    try {
      info = await stat(path);
    } catch {
      /* not there */
    }
    if (!info?.isFile()) throw new Oops(404, 'Not found.');
    const etag = `"${info.size.toString(36)}-${Math.round(info.mtimeMs).toString(36)}"`;
    const headers = { etag, 'cache-control': cache };
    if (req.headers['if-none-match'] === etag) return res.writeHead(304, headers).end();
    res.writeHead(200, {
      ...headers,
      'content-type': TYPES[path.split('.').pop()] || 'application/octet-stream',
      'content-length': info.size,
    });
    if (req.method === 'HEAD') return res.end();
    createReadStream(path)
      .on('error', () => res.destroy())
      .pipe(res);
  }

  /** The not-found page, for people. Missing pictures and scripts just get a line of text. */
  async function sendMissing(req, res) {
    const page = await readFile(join(ROOT, '404.html')).catch(() => 'Not found.');
    res
      .writeHead(404, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      .end(req.method === 'HEAD' ? undefined : page);
  }

  /** Guides share sections, and show code straight from the files in guides/code, so the code is what we test */
  async function sendGuide(req, res, path) {
    const guides = join(ROOT, 'guides');
    const fill = async (text, folder, pattern, make) => {
      const found = [...text.matchAll(pattern)];
      const parts = await Promise.all(
        found.map(async (m) => make(await readFile(join(guides, folder, m[1]), 'utf8')))
      );
      return text.replace(pattern, () => parts.shift());
    };
    let page;
    try {
      page = await readFile(path, 'utf8');
    } catch {
      throw new Oops(404, 'Not found.');
    }
    page = await fill(page, '.', /<!-- include: ([\w-]+\.part) -->\r?\n?/g, (t) => t);
    page = await fill(page, 'code', /<!-- code: ([\w./-]+) -->/g, (t) =>
      t.trimEnd().replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    );
    const etag = `"${hash(page).slice(0, 20)}"`;
    const headers = { etag, 'cache-control': 'no-cache' };
    if (req.headers['if-none-match'] === etag) return res.writeHead(304, headers).end();
    res
      .writeHead(200, { ...headers, 'content-type': TYPES.html })
      .end(req.method === 'HEAD' ? undefined : page);
  }

  function publicPath(pathname) {
    let p;
    try {
      p = decodeURIComponent(pathname).slice(1);
    } catch {
      return null;
    }
    if (p === '') p = 'index.html';
    if (p === 'guides/') p = 'guides/index.html';
    const clean = normalize(p).split(sep).join('/');
    if (clean !== p || clean.includes('\0') || clean.split('/').some((s) => s.startsWith('.')))
      return null;
    const ok = clean.includes('/')
      ? PUBLIC_DIRS.has(clean.split('/')[0])
      : PUBLIC_FILES.test(clean);
    return ok ? join(ROOT, clean) : null;
  }

  async function route(req, res) {
    const url = new URL(req.url, config.baseUrl);
    const { pathname } = url;
    const is = (method, path) => req.method === method && pathname === path;
    let m;

    if (pathname === '/artist-admin.html') return redirect(res, '/admin.html#catalog');
    if (pathname === '/artist-review.html') return redirect(res, '/review.html#art');
    if (pathname === '/guides') return redirect(res, '/guides/');
    if (pathname === '/catalog' || pathname === '/catalog/')
      return redirect(res, '/rewards.html#stickers');
    if (pathname === '/healthz') return json(res, { ok: true });
    if (is('GET', '/auth/start')) return start(req, res);
    if (is('GET', '/auth/login')) return startSignIn(req, res, url.searchParams, false);
    if (is('GET', '/auth/join')) return startSignIn(req, res, url.searchParams, true);
    // the form on the home page. Posted, so the email address stays out of our own links and logs
    if (is('POST', '/auth/join'))
      return startSignIn(req, res, new URLSearchParams(String(await readBody(req, 5000))), true);
    if (is('GET', '/auth/callback')) return finishSignIn(req, res, url);
    if (is('GET', '/tour')) {
      const to = new URL(config.tourUrl);
      to.searchParams.set('return_to', `${config.baseUrl}/start.html#shipping`);
      return redirect(res, to.href);
    }
    if (is('GET', '/go/readme')) {
      const user = await whoIs(req);
      if (user) checklist.tick(user, 'readme');
      return redirect(res, 'https://readme.hackclub.com');
    }
    if (
      (m = pathname.match(/^\/uploads\/([a-f0-9]{32}\.(?:png|jpg|webp))$/)) &&
      ['GET', 'HEAD'].includes(req.method)
    ) {
      if (db.get("SELECT 1 FROM projects WHERE screenshot = ? AND status = 'banned'", m[1]))
        throw new Oops(404, 'Not found.');
      return sendFile(req, res, join(uploads, m[1]), 'no-cache');
    }

    if ((m = pathname.match(/^\/art\/(att\w{1,40})$/)) && ['GET', 'HEAD'].includes(req.method)) {
      const bytes = await stickers.picture(m[1]);
      if (!bytes) throw new Oops(404, 'Not found.');
      res.writeHead(200, {
        'content-type': TYPES[pictureType(bytes)],
        'content-length': bytes.length,
        'cache-control': 'public, max-age=31536000, immutable',
      });
      return res.end(req.method === 'HEAD' ? undefined : bytes);
    }

    if (pathname.startsWith('/api/')) {
      // Anything that changes something must come from our own pages
      if (req.method !== 'GET' && req.headers.origin !== new URL(config.baseUrl).origin)
        throw new Oops(403, 'That request did not come from this site.');

      if (is('GET', '/api/me')) {
        const user = await whoIs(req);
        return json(res, {
          user: user && {
            name: user.name,
            slack: Boolean(user.slack_id),
            reviewer: isReviewer(user),
            artist_reviewer: isArtistReviewer(user),
            admin: isAdmin(user),
            verified: user.verification === 'verified',
            tokens: balance(user),
          },
        });
      }
      if (is('POST', '/api/logout')) {
        db.run('DELETE FROM sessions WHERE token_hash = ?', hash(cookies(req).session || ''));
        res.setHeader('set-cookie', setCookie('session', '', 0));
        return json(res, { ok: true });
      }
      if (is('GET', '/api/stickers')) {
        const all = await stickers.all();
        const name = url.searchParams.get('sticker')?.trim().toLowerCase();
        return json(res, {
          stickers: name ? all.filter((sticker) => sticker.name.toLowerCase().includes(name)) : all,
        });
      }
      if (is('GET', '/api/checklist'))
        return json(res, { items: await checklist.status(await withSlack(await needUser(req))) });
      if (is('GET', '/api/hackatime'))
        return json(res, await hackatime.projects((await withSlack(await needUser(req))).slack_id));

      if (is('GET', '/api/projects')) {
        const user = await needUser(req);
        return json(res, {
          projects: db
            .all(
              'SELECT * FROM projects WHERE user_id = ? AND deleted_at IS NULL ORDER BY id DESC',
              user.id
            )
            .map(show),
        });
      }
      if (is('POST', '/api/projects')) {
        const user = await needUser(req);
        const p = cleanProject(await readJson(req));
        if (db.get('SELECT COUNT(*) AS n FROM projects WHERE user_id = ?', user.id).n >= 100)
          throw new Oops(409, 'That is a lot of projects! Ask in #stickers-help to add more.');
        const { lastInsertRowid } = db.run(
          'INSERT INTO projects (user_id, name, description, code_url, demo_url, hackatime, ai_use, ai_details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
          user.id,
          p.name,
          p.description,
          p.code_url,
          p.demo_url,
          p.hackatime,
          p.ai_use,
          p.ai_details,
          Date.now()
        );
        checklist.tick(user, 'project');
        return json(res, show(ownProject(user, lastInsertRowid)), 201);
      }

      if (is('GET', '/api/artworks')) {
        const user = await needUser(req);
        return json(res, {
          artworks: db
            .all('SELECT * FROM artworks WHERE user_id = ? ORDER BY id DESC', user.id)
            .map(showArtwork),
        });
      }
      if (is('POST', '/api/artworks')) {
        const user = await needUser(req);
        limitAction(user.id, 'create');
        const artwork = cleanArtwork(await readJson(req), user.name);
        if (db.get('SELECT COUNT(*) AS n FROM artworks WHERE user_id = ?', user.id).n >= 100)
          throw new Oops(
            409,
            'That is a lot of saved designs. Delete an old draft before making another.'
          );
        const now = Date.now();
        const { lastInsertRowid } = db.run(
          'INSERT INTO artworks (user_id, title, description, artist_credit, project_url, lapse_url, hackatime_url, ai_use, ai_details, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          user.id,
          artwork.title,
          artwork.description,
          artwork.artist_credit,
          artwork.project_url,
          artwork.lapse_url,
          artwork.hackatime_url,
          artwork.ai_use,
          artwork.ai_details,
          now,
          now
        );
        return json(res, showArtwork(ownArtwork(user, lastInsertRowid)), 201);
      }
      if ((m = pathname.match(/^\/api\/artworks\/(\d{1,15})\/image$/)) && req.method === 'GET') {
        const user = await needUser(req);
        const artwork = db.get('SELECT * FROM artworks WHERE id = ?', Number(m[1]));
        if (!artwork) throw new Oops(404, "We can't find that design.");
        if (
          artwork.user_id !== user.id &&
          !(isArtistReviewer(user) && artwork.status === 'submitted') &&
          !(isAdmin(user) && artwork.status === 'approved')
        )
          throw new Oops(404, "We can't find that design.");
        if (!/^[a-f0-9]{32}\.webp$/.test(artwork.image_key || ''))
          throw new Oops(404, 'That image is no longer available.');
        let bytes;
        try {
          bytes = await readFile(join(artistArt, artwork.image_key));
        } catch {
          throw new Oops(404, 'That image is no longer available.');
        }
        res.writeHead(200, {
          'content-type': 'image/webp',
          'content-length': bytes.length,
          'cache-control': 'private, no-store',
          'cross-origin-resource-policy': 'same-origin',
          'content-disposition': 'inline',
        });
        return res.end(bytes);
      }
      if ((m = pathname.match(/^\/api\/artworks\/(\d{1,15})$/))) {
        const user = await needUser(req);
        const id = Number(m[1]);
        if (req.method === 'GET') return json(res, showArtwork(ownArtwork(user, id)));
        if (req.method === 'PUT') {
          const artwork = cleanArtwork(await readJson(req), user.name);
          editableArtwork(user, id);
          db.run(
            "UPDATE artworks SET title = ?, description = ?, artist_credit = ?, project_url = ?, lapse_url = ?, hackatime_url = ?, ai_use = ?, ai_details = ?, updated_at = ? WHERE id = ? AND user_id = ? AND status IN ('draft', 'changes')",
            artwork.title,
            artwork.description,
            artwork.artist_credit,
            artwork.project_url,
            artwork.lapse_url,
            artwork.hackatime_url,
            artwork.ai_use,
            artwork.ai_details,
            Date.now(),
            id,
            user.id
          );
          return json(res, showArtwork(ownArtwork(user, id)));
        }
        if (req.method === 'DELETE') {
          const artwork = editableArtwork(user, id);
          db.run('DELETE FROM artworks WHERE id = ? AND user_id = ?', id, user.id);
          if (artwork.image_key) await unlink(join(artistArt, artwork.image_key)).catch(() => {});
          return json(res, { ok: true });
        }
      }
      if ((m = pathname.match(/^\/api\/artworks\/(\d{1,15})\/image$/)) && req.method === 'PUT') {
        const user = await needUser(req);
        const id = Number(m[1]);
        editableArtwork(user, id);
        limitAction(user.id, 'upload');
        const bytes = await readBody(req, MAX_ARTWORK);
        return json(res, await saveArtworkImage(user, id, bytes));
      }
      if ((m = pathname.match(/^\/api\/artworks\/(\d{1,15})\/submit$/)) && req.method === 'POST') {
        const user = await needUser(req);
        const id = Number(m[1]);
        const input = await readJson(req);
        const artwork = editableArtwork(user, id);
        validateArtworkForSubmit(artwork, input);
        const now = Math.max(Date.now(), (artwork.submitted_at ?? 0) + 1);
        if (
          !db.run(
            "UPDATE artworks SET status = 'submitted', submitted_at = ?, updated_at = ? WHERE id = ? AND user_id = ? AND status IN ('draft', 'changes') AND image_key IS NOT NULL",
            now,
            now,
            id,
            user.id
          ).changes
        )
          throw new Oops(
            409,
            'This design changed while you were submitting it. Refresh and try again.'
          );
        return json(res, showArtwork(ownArtwork(user, id)));
      }

      if (is('GET', '/api/review/artworks')) {
        const reviewer = await needArtistReviewer(req);
        return json(res, artworkPage(url.searchParams, reviewer, 'submitted'));
      }
      if ((m = pathname.match(/^\/api\/review\/artworks\/(\d{1,15})$/)) && req.method === 'POST') {
        const reviewer = await needArtistReviewer(req);
        limitAction(reviewer.id, 'review', 100);
        return json(res, await reviewArtwork(reviewer, Number(m[1]), await readJson(req)));
      }
      if (is('GET', '/api/admin/projects'))
        return json(res, adminProjects(await needAdmin(req), url.searchParams));
      if ((m = pathname.match(/^\/api\/admin\/projects\/(\d{1,15})$/)) && req.method === 'POST') {
        const admin = await needAdmin(req);
        limitAction(admin.id, 'moderate', 60);
        return json(res, moderate(admin, Number(m[1]), await readJson(req)));
      }
      if (is('GET', '/api/admin/artworks')) {
        const admin = await needAdmin(req);
        return json(res, artworkPage(url.searchParams, admin, 'approved'));
      }
      if (
        (m = pathname.match(/^\/api\/admin\/artworks\/(\d{1,15})\/catalog$/)) &&
        req.method === 'POST'
      ) {
        const admin = await needAdmin(req);
        limitAction(admin.id, 'catalog', 100);
        return json(res, await publishArtwork(admin, Number(m[1]), await readJson(req)));
      }
      if ((m = pathname.match(/^\/api\/projects\/(\d{1,15})(\/ship|\/screenshot)?$/))) {
        const user = await needUser(req),
          id = Number(m[1]);
        if (!m[2] && req.method === 'GET') return json(res, show(ownProject(user, id)));
        if (!m[2] && req.method === 'DELETE') {
          await remove(user, id);
          return json(res, { ok: true });
        }
        if (!m[2] && req.method === 'PUT') {
          const p = cleanProject(await readJson(req));
          editable(user, id); // after reading, so a slow request cannot edit something shipped meanwhile
          db.run(
            'UPDATE projects SET name = ?, description = ?, code_url = ?, demo_url = ?, hackatime = ?, ai_use = ?, ai_details = ? WHERE id = ?',
            p.name,
            p.description,
            p.code_url,
            p.demo_url,
            p.hackatime,
            p.ai_use,
            p.ai_details,
            id
          );
          return json(res, show(ownProject(user, id)));
        }
        if (m[2] === '/screenshot' && req.method === 'PUT') {
          editable(user, id);
          const bytes = await readBody(req, MAX_SHOT);
          const type = pictureType(bytes);
          if (!type)
            throw new Oops(422, 'Screenshots need to be PNG, JPEG or WebP.', {
              screenshot: 'Screenshots need to be PNG, JPEG or WebP.',
            });
          const name = `${randomBytes(16).toString('hex')}.${type}`;
          await mkdir(uploads, { recursive: true });
          await writeFile(join(uploads, name), bytes);
          let old;
          try {
            old = editable(user, id).screenshot;
          } catch (e) {
            await unlink(join(uploads, name));
            throw e;
          }
          db.run('UPDATE projects SET screenshot = ? WHERE id = ?', name, id);
          if (old) await unlink(join(uploads, old)).catch(() => {});
          return json(res, show(ownProject(user, id)));
        }
        if (m[2] === '/ship' && req.method === 'POST')
          return json(res, await ship(await withSlack(user), id));
      }

      if (is('GET', '/api/review/activity/projects'))
        return json(res, activity(db, 'projects', await needReviewer(req)));
      if (is('GET', '/api/review/activity/art'))
        return json(res, activity(db, 'art', await needArtistReviewer(req)));
      if (is('GET', '/api/review')) {
        return json(res, queue(url.searchParams, await needReviewer(req)));
      }
      if ((m = pathname.match(/^\/api\/review\/(\d{1,15})(\/trust)?$/))) {
        const reviewer = await needReviewer(req),
          id = Number(m[1]);
        if (m[2] && req.method === 'GET') {
          const maker = db.get(
            "SELECT slack_id FROM projects JOIN users ON users.id = user_id WHERE projects.id = ? AND status = 'shipped' AND deleted_at IS NULL",
            id
          );
          if (!maker) throw new Oops(404, 'That project is not waiting for review.');
          return json(res, {
            trust: maker.slack_id ? await hackatime.trust(maker.slack_id) : null,
          });
        }
        if (!m[2] && req.method === 'POST') {
          limitAction(reviewer.id, 'project-review', 100);
          return json(res, await review(reviewer, id, await readJson(req)));
        }
      }
      throw new Oops(404, 'Not found.');
    }

    if (!['GET', 'HEAD'].includes(req.method)) throw new Oops(405, 'Not allowed.');
    const file = publicPath(pathname);
    if (!file) throw new Oops(404, 'Not found.');
    if (/^\/guides\/[\w-]+\.html$/.test(pathname)) return sendGuide(req, res, file);
    return sendFile(req, res, file, 'no-cache');
  }

  async function handle(req, res) {
    // The site lives at start.hack.club; stickers.hackclub.com is kept only to send old links there.
    const host = (req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
    if (host === 'stickers.hackclub.com') {
      res.writeHead(308, { location: `https://start.hack.club${req.url}` }).end();
      return;
    }
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('x-frame-options', 'DENY');
    res.setHeader('referrer-policy', 'strict-origin-when-cross-origin');
    try {
      await route(req, res);
    } catch (e) {
      if (!(e instanceof Oops)) log.error(e);
      if (res.headersSent) return res.destroy();
      const status = e.status || 500,
        message =
          e instanceof Oops ? e.message : 'Something broke on our end. Try again in a minute.';
      if (status === 413) res.setHeader('connection', 'close');
      if (req.url.startsWith('/api/')) json(res, { error: message, fields: e.fields }, status);
      else if (status === 404 && req.headers.accept?.includes('text/html'))
        await sendMissing(req, res);
      else res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' }).end(message);
    }
  }
  return { handle, slack, checklist };
}
