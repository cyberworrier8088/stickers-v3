import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import sharp from 'sharp';
import { activity, recordReview } from '../server/activity.js';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import { openDb } from '../server/db.js';
import { isIntro } from '../server/slack.js';
import { fakeWorld } from './fakes.js';

const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10]),
  Buffer.alloc(20),
]);
const ART_IMAGE = await sharp({
  create: { width: 32, height: 32, channels: 3, background: { r: 220, g: 40, b: 70 } },
})
  .png()
  .toBuffer();
const TOO_WIDE = await sharp({
  create: { width: 4097, height: 1, channels: 3, background: 'red' },
})
  .png()
  .toBuffer();
const quiet = { log() {}, warn() {}, error() {} };
let world, app, db, server, base, dir;

before(async () => {
  server = createServer((req, res) => app.handle(req, res));
  await new Promise((r) => server.listen(0, r));
  base = `http://localhost:${server.address().port}`;
  dir = mkdtempSync(join(tmpdir(), 'stickers-'));
});
after(() => {
  server.close();
  server.closeAllConnections();
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  world = fakeWorld();
  db?.close();
  db = openDb(':memory:');
  const config = {
    ...loadConfig({
      BASE_URL: base,
      AUTH_URL: 'https://auth.test',
      AUTH_CLIENT_ID: 'id',
      AUTH_CLIENT_SECRET: 'secret',
      SLACK_BOT_TOKEN: 'xoxb-test',
      AIRTABLE_PAT: 'pat',
      AIRTABLE_BASE_ID: 'app',
      AIRTABLE_STICKER_DB_TABLE_ID: 'tbl',
      REVIEWER_SLACK_IDS: 'UREV',
      ARTIST_REVIEWER_SLACK_IDS: 'UART',
      ADMIN_SLACK_IDS: 'UADMIN',
      DATA_DIR: dir,
    }),
    dev: false,
  };
  app = createApp({ config, db, fetch: world.fetch, log: quiet });
});

const go = (path, init = {}) => fetch(base + path, { redirect: 'manual', ...init });
async function signIn(sub, info = {}, next = '/dashboard.html') {
  world.people[sub] = {
    sub,
    given_name: sub,
    slack_id: `U${sub.toUpperCase()}`,
    verification_status: 'verified',
    ysws_eligible: true,
    ...info,
  };
  const start = await go(`/auth/login?next=${encodeURIComponent(next)}`);
  const cookie = start.headers.getSetCookie()[0].split(';')[0];
  const state = new URL(start.headers.get('location')).searchParams.get('state');
  const back = await go(`/auth/callback?code=${sub}&state=${state}`, { headers: { cookie } });
  const session = back.headers
    .getSetCookie()
    .find((c) => c.startsWith('session='))
    ?.split(';')[0];
  const call = async (path, method = 'GET', body, headers = {}) => {
    const raw = Buffer.isBuffer(body);
    const res = await go(`/api/${path}`, {
      method,
      body: body && !raw ? JSON.stringify(body) : body,
      headers: {
        cookie: session,
        origin: base,
        ...(body && !raw && { 'content-type': 'application/json' }),
        ...headers,
      },
    });
    return { status: res.status, body: await res.json() };
  };
  return { to: back.headers.get('location'), session, call };
}
const FULL = {
  name: 'Sticker catcher',
  description: 'A game where you catch falling stickers in a basket.',
  code_url: 'https://github.com/sam/game',
  demo_url: 'https://sam.github.io/game',
  hackatime: ['game'],
  ai_use: 'none',
};
async function shipped(maker, extra = {}) {
  world.hackatime.USAM = [
    ['game', 7200],
    ['other', 999],
  ];
  const { body: p } = await maker.call('projects', 'POST', { ...FULL, ...extra });
  await maker.call(`projects/${p.id}/screenshot`, 'PUT', PNG);
  return { id: p.id, res: await maker.call(`projects/${p.id}/ship`, 'POST') };
}

test('signing in comes back to where you were, and only to this site', async () => {
  assert.equal((await signIn('sam', {}, '/start.html#slack')).to, '/start.html#slack');
  for (const bad of ['https://evil.test', '//evil.test', '/\\evil.test', 'evil'])
    assert.equal((await signIn('sam', {}, bad)).to, '/dashboard.html');
});

/** Press Start, then have Auth answer the quiet "are they signed in?" check */
async function pressStart(answer, next = '/start.html') {
  const res = await go('/auth/join', {
    method: 'POST',
    body: new URLSearchParams({ email: ' sam+hi@example.com ', next }),
  });
  const look = new URL(res.headers.get('location'));
  assert.equal(look.origin + look.pathname, 'https://auth.test/oauth/authorize');
  assert.equal(look.searchParams.get('prompt'), 'none');
  assert.equal(look.searchParams.get('email'), null);
  const cookie = res.headers.getSetCookie()[0].split(';')[0];
  const back = await go(`/auth/callback?${answer}&state=${look.searchParams.get('state')}`, {
    headers: { cookie },
  });
  return {
    to: new URL(back.headers.get('location'), base),
    cookie: back.headers.getSetCookie()[0].split(';')[0],
  };
}

test('new people go to the Stickers sign-up with their email filled in, then come back', async () => {
  const { to, cookie } = await pressStart('error=login_required');
  assert.equal(to.origin + to.pathname, 'https://auth.test/join/stickers');
  assert.equal(to.searchParams.get('email'), 'sam+hi@example.com');
  const then = new URL(to.searchParams.get('return_to'), 'https://auth.test');
  assert.equal(then.pathname, '/oauth/authorize');
  assert.equal(then.searchParams.get('prompt'), null);
  assert.equal(then.searchParams.get('redirect_uri'), `${base}/auth/callback`);
  world.people.new = { sub: 'new', given_name: 'New', slack_id: 'UNEW' };
  const back = await go(`/auth/callback?code=new&state=${then.searchParams.get('state')}`, {
    headers: { cookie },
  });
  assert.equal(back.headers.get('location'), '/start.html');
});

test('people already signed in to Auth never see its sign-up page', async () => {
  world.people.old = { sub: 'old', given_name: 'Old', slack_id: 'UOLD' };
  assert.equal(
    (await pressStart('code=old')).to.pathname,
    '/start.html',
    'first time here: the walkthrough'
  );
  assert.equal(
    (await pressStart('code=old')).to.pathname,
    '/dashboard.html',
    'been before: their projects'
  );
  // signed in, but Auth has to ask if Stickers may see their details
  const ask = (await pressStart('error=consent_required')).to;
  assert.equal(ask.pathname, '/oauth/authorize');
  assert.equal(ask.searchParams.get('prompt'), null);
});

test('the Start button: new people get the walkthrough, returning people their projects', async () => {
  const press = async (answer) => {
    const res = await go('/auth/start');
    const look = new URL(res.headers.get('location'));
    assert.equal(look.searchParams.get('prompt'), 'none', 'never shows a sign-in page');
    return go(`/auth/callback?${answer}&state=${look.searchParams.get('state')}`, {
      headers: { cookie: res.headers.getSetCookie()[0].split(';')[0] },
    });
  };
  for (const error of ['login_required', 'consent_required']) {
    const res = await press(`error=${error}`);
    assert.equal(res.headers.get('location'), '/start.html');
    assert.ok(!res.headers.getSetCookie().some((c) => c.startsWith('session=')));
  }
  world.people.back = { sub: 'back', given_name: 'Back', slack_id: 'UBACK' };
  const { session } = await signIn('back');
  assert.equal((await press('code=back')).headers.get('location'), '/dashboard.html');
  assert.equal(
    (await go('/auth/start', { headers: { cookie: session } })).headers.get('location'),
    '/dashboard.html'
  );
});

test('Start skips Auth for people already signed in here', async () => {
  const { session } = await signIn('sam');
  const res = await go('/auth/join?next=/start.html', { headers: { cookie: session } });
  assert.equal(res.headers.get('location'), '/dashboard.html');
});

test('a refusal while signing in does not loop', async () => {
  const { to, cookie } = await pressStart('error=consent_required');
  const back = await go(
    `/auth/callback?error=access_denied&state=${to.searchParams.get('state')}`,
    { headers: { cookie } }
  );
  assert.match(back.headers.get('location'), /problem=cancelled/);
});

test('a callback with the wrong state, a refusal or a bad code does not sign anyone in', async () => {
  world.people.sam = { sub: 'sam' };
  const start = await go('/auth/login');
  const cookie = start.headers.getSetCookie()[0].split(';')[0];
  const state = new URL(start.headers.get('location')).searchParams.get('state');
  for (const [q, problem] of [
    ['code=sam&state=nope', 'expired'],
    ['error=access_denied', 'cancelled'],
    [`code=wrong&state=${state}`, 'failed'],
  ]) {
    const res = await go(`/auth/callback?${q}`, { headers: { cookie } });
    assert.match(res.headers.get('location'), new RegExp(`problem=${problem}`));
    assert.ok(!res.headers.getSetCookie().some((c) => c.startsWith('session=')));
  }
  assert.match((await go('/auth/callback?code=sam&state=x')).headers.get('location'), /expired/);
});

test('signing out ends the session on the server', async () => {
  const sam = await signIn('sam');
  assert.equal((await sam.call('me')).body.user.name, 'sam');
  await sam.call('logout', 'POST');
  assert.equal((await sam.call('me')).body.user, null);
});

test('old catalog links open the stickers section', async () => {
  for (const path of ['/catalog', '/catalog/']) {
    const res = await go(path);
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), '/rewards.html#stickers');
  }
  assert.match(await (await go('/rewards.html')).text(), /<section class="shelf" id="stickers">/);
});

test('only public files are served', async () => {
  for (const ok of [
    '/',
    '/start.html',
    '/artist.html',
    '/review.html',
    '/admin.html',
    '/guides/',
    '/guides/website.html',
    '/doodles/waving.svg',
    '/stickers/ship.webp',
  ])
    assert.equal((await go(ok)).status, 200, ok);
  for (const no of [
    '/.env',
    '/.git/config',
    '/server/app.js',
    '/package.json',
    '/data/stickers.db',
    '/guides/..%2f.env',
    '/guides/%2e%2e/.env',
    '/guides/..%5c.env',
    '/stickers/../server/db.js',
    '/README.md',
    '/%00',
    '/%',
  ])
    assert.equal((await go(no)).status, 404, no);
  const missing = await go('/nope/deeper', { headers: { accept: 'text/html' } });
  assert.equal(missing.status, 404);
  assert.match(await missing.text(), /not-found-page/);
  assert.equal(await (await go('/nope.png')).text(), 'Not found.');
});

test('guides include the shared sections and the tested code', async () => {
  for (const g of ['website', 'pygame', 'slack-bot']) {
    const html = await (await go(`/guides/${g}.html`)).text();
    assert.ok(!/<!-- (include|code):/.test(html), g);
    for (const id of ['editor', 'hackatime', 'github', 'readme', 'ai', 'ship'])
      assert.equal(html.split(`id="${id}"`).length, 2, `${g} ${id}`);
    for (const [, id] of html.matchAll(/<li><a href="#([\w-]+)"/g))
      assert.ok(html.includes(`id="${id}"`), `${g} #${id}`);
  }
  assert.match(await (await go('/guides/website.html')).text(), /&lt;h1&gt;Hi, I'm Sam!/);
});

test('what counts as an introduction', () => {
  const m = { type: 'message', user: 'U1', ts: '1', text: "Hi, I'm Sam and I like frogs" };
  assert.ok(isIntro(m));
  assert.ok(isIntro({ ...m, thread_ts: '1' }), 'someone replied to it');
  assert.ok(isIntro({ ...m, text: 'hi' }), 'short is fine');
  for (const no of [{ thread_ts: '0' }, { subtype: 'channel_join' }, { bot_id: 'B1' }])
    assert.ok(!isIntro({ ...m, ...no }));
});

test('the bot ticks off introductions, across pages, and says so once', async () => {
  const now = Date.now() / 1000;
  const sam = await signIn('sam');
  const intro = (user, ago, text = 'Hello everyone, I make synths!') => ({
    type: 'message',
    user,
    ts: String(now - ago),
    text,
  });
  world.messages = [
    intro('UA', 1),
    intro('UB', 2, 'hi'),
    intro('UC', 3),
    intro('UD', 4),
    intro('USAM', 5),
  ];
  await app.slack.readIntros();
  await app.slack.readIntros();
  assert.deepEqual(
    world.dms.map((d) => d.channel),
    ['USAM']
  );
  assert.ok((await sam.call('checklist')).body.items.find((i) => i.id === 'intro').done);
  // someone who said hello before signing in here still gets it
  const uc = await signIn('c');
  assert.ok((await uc.call('checklist')).body.items.find((i) => i.id === 'intro').done);
});

test('the checklist checks channels, Hackatime, projects and the readme', async () => {
  const sam = await signIn('sam');
  world.channels.USAM = ['C1FV67WVB', 'C0266FRGV', 'CNEW1', 'CNEW2'];
  const get = async () =>
    Object.fromEntries((await sam.call('checklist')).body.items.map((i) => [i.id, i]));
  let c = await get();
  assert.deepEqual([c.channels.done, c.channels.note], [false, '2 of 3 joined']);
  assert.match(c.hackatime.note, /No Hackatime account/);
  world.channels.USAM.push('CNEW3');
  world.hackatime.USAM = [['game', 60]];
  await sam.call('projects', 'POST', { name: 'An idea' });
  await go('/go/readme', { headers: { cookie: sam.session } });
  c = await get();
  assert.deepEqual(
    Object.values(c)
      .filter((i) => i.done)
      .map((i) => i.id),
    ['channels', 'hackatime', 'project', 'readme']
  );
  world.channels.USAM = [];
  assert.ok((await get()).channels.done, 'stays ticked after leaving');
});

test('a Slack ID that turns up after signing in is picked up', async () => {
  const sam = await signIn('sam', { slack_id: null });
  assert.equal((await sam.call('me')).body.user.slack, false);
  world.people.sam.slack_id = 'USAM';
  world.channels.USAM = ['C1', 'C2', 'C3'];
  assert.ok((await sam.call('checklist')).body.items.find((i) => i.id === 'channels').done);
  assert.equal((await sam.call('me')).body.user.slack, true);
});

test('Slack being down does not break or tick anything', async () => {
  const sam = await signIn('sam');
  world.slackError = 'internal_error';
  await assert.rejects(app.slack.readIntros());
  const { status, body } = await sam.call('checklist');
  assert.equal(status, 200);
  assert.match(body.items.find((i) => i.id === 'channels').note, /isn't answering/);
  world.slackError = 429;
  await assert.rejects(app.slack.readIntros(), /ratelimited/);
  const before = world.calls.length;
  await assert.rejects(app.slack.readIntros(), /ratelimited/);
  assert.equal(world.calls.length, before, 'waits instead of asking again');
});

test('a draft can be half finished, but shipping needs everything', async () => {
  const sam = await signIn('sam');
  assert.equal((await sam.call('projects', 'POST', { name: '' })).status, 422);
  assert.ok(
    (await sam.call('projects', 'POST', { name: 'x', demo_url: 'javascript:alert(1)' })).body.fields
      .demo_url
  );
  const { body: p } = await sam.call('projects', 'POST', { name: 'Idea' });
  const { status, body } = await sam.call(`projects/${p.id}/ship`, 'POST');
  assert.equal(status, 422);
  assert.deepEqual(Object.keys(body.fields).sort(), [
    'ai_use',
    'code_url',
    'demo_url',
    'description',
    'hackatime',
    'screenshot',
  ]);
});

test('saying you used AI means saying how', async () => {
  const sam = await signIn('sam');
  const { id, res } = await shipped(sam, { ai_use: 'some', ai_details: 'ChatGPT' });
  assert.deepEqual(Object.keys(res.body.fields), ['ai_details']);
  await sam.call(`projects/${id}`, 'PUT', {
    ...FULL,
    ai_use: 'some',
    ai_details: 'ChatGPT helped fix the collision bug',
  });
  assert.equal((await sam.call(`projects/${id}/ship`, 'POST')).status, 200);
});

test('repositories must be public and have a README', async () => {
  const sam = await signIn('sam');
  world.repos['sam/bare'] = false;
  assert.match(
    (await shipped(sam, { code_url: 'https://github.com/sam/hidden' })).res.body.fields.code_url,
    /public/
  );
  assert.match(
    (await shipped(sam, { code_url: 'https://github.com/sam/bare' })).res.body.fields.code_url,
    /README/
  );
});

test('shipping, review, tokens, and shipping an update', async () => {
  const sam = await signIn('sam'),
    rev = await signIn('rev');
  const { id, res } = await shipped(sam);
  assert.equal(res.body.status, 'shipped');
  assert.equal(res.body.shipped_seconds, 7200);
  assert.equal((await sam.call(`projects/${id}`, 'PUT', FULL)).status, 409, 'locked');
  assert.equal((await sam.call(`projects/${id}/ship`, 'POST')).status, 409, 'not twice');
  assert.equal((await sam.call('review')).status, 403);
  assert.equal(
    (
      await sam.call(`review/${id}`, 'POST', {
        decision: 'approved',
        hours: 2,
        tokens: 999,
        note: 'I am great at this',
      })
    ).status,
    403
  );

  assert.equal((await rev.call('review')).body.projects[0].id, id);
  assert.deepEqual(
    Object.keys(
      (
        await rev.call(`review/${id}`, 'POST', {
          decision: 'approved',
          hours: '',
          tokens: '1.5',
          note: 'ok',
        })
      ).body.fields
    ).sort(),
    ['hours', 'note', 'tokens']
  );
  const yes = {
    queued_at: res.body.shipped_at,
    decision: 'approved',
    hours: '2',
    tokens: '20',
    note: 'Lovely <!channel> game!',
  };
  assert.equal((await rev.call(`review/${id}`, 'POST', yes)).status, 200);
  assert.equal((await rev.call(`review/${id}`, 'POST', yes)).status, 409, 'only reviewed once');
  assert.equal((await sam.call('me')).body.user.tokens, 20);
  const dm = world.dms.at(-1);
  assert.equal(dm.channel, 'USAM');
  assert.ok(dm.text.includes('20 tokens') && dm.text.includes('&lt;!channel&gt;'));

  assert.equal(
    (await sam.call(`projects/${id}/ship`, 'POST')).status,
    200,
    'can ship more work later'
  );
  const update = (await rev.call('review')).body.projects[0];
  assert.equal(update.paid_hours, 2);
  await rev.call(`review/${id}`, 'POST', {
    queued_at: update.queued_at,
    decision: 'rejected',
    tokens: 50,
    note: 'Not enough was added',
  });
  assert.equal((await sam.call('me')).body.user.tokens, 20, 'rejections pay nothing');
});

test('deleting a project: unreviewed ones go for good, reviewed ones keep their tokens', async () => {
  const sam = await signIn('sam'),
    eve = await signIn('eve'),
    rev = await signIn('rev');
  const first = await shipped(sam);
  const { screenshot } = (await sam.call(`projects/${first.id}`)).body;
  assert.equal((await go(`/uploads/${screenshot}`)).status, 200);
  assert.equal((await eve.call(`projects/${first.id}`, 'DELETE')).status, 404);
  assert.equal(
    (await sam.call(`projects/${first.id}`, 'DELETE', undefined, { origin: 'https://evil.test' }))
      .status,
    403
  );
  assert.equal((await rev.call('review')).body.projects.length, 1);
  assert.equal((await sam.call(`projects/${first.id}`, 'DELETE')).status, 200);
  assert.equal((await rev.call('review')).body.projects.length, 0, 'out of the queue');
  assert.equal(
    (
      await rev.call(`review/${first.id}`, 'POST', {
        decision: 'rejected',
        note: 'Too late for this.',
      })
    ).status,
    404
  );
  assert.equal(db.get('SELECT COUNT(*) AS n FROM projects').n, 0);
  assert.equal((await go(`/uploads/${screenshot}`)).status, 404);

  const second = await shipped(sam);
  await rev.call(`review/${second.id}`, 'POST', {
    queued_at: second.res.body.shipped_at,
    decision: 'approved',
    hours: 2,
    tokens: 20,
    note: 'Lovely work, well done.',
  });
  await sam.call(`projects/${second.id}/ship`, 'POST'); // an update, waiting for review
  assert.equal((await sam.call(`projects/${second.id}`, 'DELETE')).status, 200);
  assert.equal((await rev.call('review')).body.projects.length, 0);
  assert.deepEqual((await sam.call('projects')).body.projects, []);
  for (const [path, method] of [
    ['', 'GET'],
    ['', 'DELETE'],
    ['', 'PUT'],
    ['/ship', 'POST'],
  ])
    assert.equal(
      (await sam.call(`projects/${second.id}${path}`, method, method === 'PUT' ? FULL : undefined))
        .status,
      404
    );
  assert.equal((await sam.call('me')).body.user.tokens, 20);
});

test('nobody reviews their own project', async () => {
  world.hackatime.UREV = [['game', 3600]];
  const rev = await signIn('rev');
  const { body: p } = await rev.call('projects', 'POST', FULL);
  await rev.call(`projects/${p.id}/screenshot`, 'PUT', PNG);
  await rev.call(`projects/${p.id}/ship`, 'POST');
  assert.equal(
    (
      await rev.call(`review/${p.id}`, 'POST', {
        decision: 'approved',
        hours: 1,
        tokens: 1,
        note: 'Great work, me!',
      })
    ).status,
    403
  );
});

test("other people's projects, other sites and non-pictures are refused", async () => {
  const sam = await signIn('sam'),
    eve = await signIn('eve');
  const { body: p } = await sam.call('projects', 'POST', { name: 'Mine' });
  for (const [path, method, body] of [
    ['', 'GET'],
    ['', 'PUT', { name: 'Stolen' }],
    ['/ship', 'POST'],
    ['/screenshot', 'PUT', PNG],
  ])
    assert.equal((await eve.call(`projects/${p.id}${path}`, method, body)).status, 404);
  assert.equal(
    (await sam.call('projects', 'POST', { name: 'x' }, { origin: 'https://evil.test' })).status,
    403
  );
  assert.equal(
    (await go('/api/projects', { method: 'POST', headers: { cookie: sam.session } })).status,
    403
  );
  assert.equal(
    (await sam.call(`projects/${p.id}/screenshot`, 'PUT', Buffer.from('<svg onload=alert(1)>')))
      .status,
    422
  );
  assert.equal(
    (await sam.call(`projects/${p.id}/screenshot`, 'PUT', Buffer.alloc(5 * 1024 * 1024 + 1)))
      .status,
    413
  );
  assert.equal((await go('/api/projects')).status, 401);
});

const sticker = (n, fields = {}, link = '') => ({
  id: `rec${n}`,
  createdTime: `2026-01-0${n}T00:00:00.000Z`,
  fields: {
    'Sticker Name': `Sticker ${n}`,
    image_preview: [
      { id: `att${n}`, thumbnails: { large: { url: `https://art.test/${n}${link}` } } },
    ],
    ...fields,
  },
});

test('the first request uses saved stickers while Airtable refreshes', async () => {
  const saved = [{ name: 'Saved sticker' }];
  db.run("INSERT INTO meta (key, value) VALUES ('stickers', ?)", JSON.stringify(saved));
  world.airtable = [sticker(1)];
  const first = await (await go('/api/stickers')).json();
  assert.deepEqual(first.stickers, saved);
  const next = await (await go('/api/stickers')).json();
  assert.equal(next.stickers[0].name, 'Sticker 1');
});

test('the sticker list comes from Airtable, without its private columns', async () => {
  world.airtable = [
    sticker(1, { event_URL: 'juice.hackclub.com', Event: 'Juice' }),
    sticker(2, { event_URL: 'javascript:alert(1)' }),
    sticker(3, { 'Not a sticker': true }),
    sticker(4, { 'Added By': 'staff@example.com' }),
    { id: 'rec5', createdTime: '2026-01-05', fields: { 'Sticker Name': 'No picture' } },
  ];
  const res = await (await go('/api/stickers')).text();
  const { stickers } = JSON.parse(res);
  assert.deepEqual(
    stickers.map((s) => s.name),
    ['Sticker 4', 'Sticker 2', 'Sticker 1']
  );
  assert.equal(stickers[2].link, 'https://juice.hackclub.com/');
  assert.equal(stickers[1].link, null);
  assert.ok(
    !res.includes('staff@') &&
      !world.airtableFields.some((f) => /added|owned|edited|notes/i.test(f))
  );
});

test('the sticker API can filter names', async () => {
  world.airtable = [sticker(1), sticker(2), sticker(3)];

  const found = await (await go('/api/stickers?sticker=%20iCkEr%202%20')).json();
  assert.deepEqual(
    found.stickers.map((s) => s.name),
    ['Sticker 2']
  );

  const missing = await (await go('/api/stickers?sticker=not%20here')).json();
  assert.deepEqual(missing, { stickers: [] });

  const all = await (await go('/api/stickers?sticker=%20%20')).json();
  assert.deepEqual(
    all.stickers.map((s) => s.name),
    ['Sticker 3', 'Sticker 2', 'Sticker 1']
  );
});

test('sticker pictures are kept, and expired links are renewed', async () => {
  world.airtable = [sticker(7, {}, '?old')];
  await go('/api/stickers');
  assert.equal((await go('/art/att7')).status, 404);
  world.airtable = [sticker(7)];
  assert.equal((await go('/art/att7')).status, 404, 'not a picture');
  world.art = PNG;
  assert.equal((await go('/art/att7')).headers.get('content-type'), 'image/png');
  const before = world.calls.length;
  assert.equal((await go('/art/att7')).status, 200);
  assert.equal(world.calls.length, before, 'served from our copy');
  assert.equal((await go('/art/attNOPE')).status, 404);
});

test('the sticker page still works when Airtable does not', async () => {
  world.airtable = 500;
  const { stickers } = await (await go('/api/stickers')).json();
  assert.ok(stickers.length > 100 && stickers[0].src.startsWith('/stickers/'));
});

test('the Slack tour is asked to send people back here', async () => {
  const to = new URL((await go('/tour')).headers.get('location'));
  assert.equal(to.searchParams.get('return_to'), `${base}/start.html#shipping`);
});

const ART = {
  title: 'Little red rocket',
  description: 'A hand drawn sticker for the maker who keeps trying.',
  artist_credit: 'Sam',
  project_url: 'https://github.com/sam/sticker-art',
  lapse_url: 'https://lapse.hackclub.com/timelapse/abc12345',
  hackatime_url: 'https://hackatime.hackclub.com/@sam/project/sticker-art',
  ai_use: 'none',
};

test('artist, project reviewer, art reviewer and admin permissions stay separate', async () => {
  const member = await signIn('member');
  const projectReviewer = await signIn('rev');
  const artReviewer = await signIn('art');
  const admin = await signIn('admin');

  assert.deepEqual(
    Object.fromEntries(
      Object.entries((await member.call('me')).body.user).filter(([key]) =>
        ['reviewer', 'artist_reviewer', 'admin'].includes(key)
      )
    ),
    { reviewer: false, artist_reviewer: false, admin: false }
  );
  assert.equal((await projectReviewer.call('me')).body.user.reviewer, true);
  assert.equal((await projectReviewer.call('me')).body.user.artist_reviewer, false);
  assert.equal((await artReviewer.call('me')).body.user.reviewer, false);
  assert.equal((await artReviewer.call('me')).body.user.artist_reviewer, true);
  assert.equal((await admin.call('me')).body.user.admin, true);
  assert.equal((await admin.call('me')).body.user.reviewer, true);
  assert.equal((await admin.call('me')).body.user.artist_reviewer, true);

  assert.equal((await go('/artist-review.html')).headers.get('location'), '/review.html#art');
  assert.equal((await artReviewer.call('review')).status, 403);
  assert.equal((await projectReviewer.call('review/artworks')).status, 403);
  assert.equal((await artReviewer.call('review/artworks')).status, 200);
  assert.equal((await member.call('admin/artworks')).status, 403);
  assert.equal((await artReviewer.call('admin/artworks')).status, 403);
  assert.equal((await admin.call('admin/artworks')).status, 200);
});

test('private artwork is owner-only until submission, and uploads are normalized', async () => {
  const maker = await signIn('owner');
  const other = await signIn('other');
  const reviewer = await signIn('art');
  const draft = await maker.call('artworks', 'POST', ART);
  assert.equal(draft.status, 201);
  const id = draft.body.id;

  assert.equal((await other.call(`artworks/${id}`)).status, 404);
  assert.equal((await other.call(`artworks/${id}/image`)).status, 404);
  assert.equal((await reviewer.call(`artworks/${id}/image`)).status, 404);
  assert.equal(
    (await maker.call('artworks', 'POST', ART, { origin: 'https://evil.test' })).status,
    403
  );
  assert.equal(
    (await maker.call(`artworks/${id}/image`, 'PUT', Buffer.from('<svg onload=alert(1)>'))).status,
    422
  );
  assert.equal((await maker.call(`artworks/${id}/image`, 'PUT', TOO_WIDE)).status, 422);
  assert.equal(
    (await maker.call(`artworks/${id}/image`, 'PUT', Buffer.alloc(5 * 1024 * 1024 + 1))).status,
    413
  );

  const uploaded = await maker.call(`artworks/${id}/image`, 'PUT', ART_IMAGE);
  assert.equal(uploaded.status, 200);
  const privateImage = await go(`/api/artworks/${id}/image`, {
    headers: { cookie: maker.session },
  });
  assert.equal(privateImage.headers.get('content-type'), 'image/webp');
  assert.equal(privateImage.headers.get('cache-control'), 'private, no-store');
  assert.equal((await other.call(`artworks/${id}/image`)).status, 404);
  assert.equal((await reviewer.call(`artworks/${id}/image`)).status, 404);
});

test('Lapse and Hackatime links are checked without fetching user URLs', async () => {
  const maker = await signIn('owner');
  const before = world.calls.length;
  for (const values of [
    { lapse_url: 'https://lapse.hackclub.com.evil.test/timelapse/abc12345' },
    { lapse_url: 'http://lapse.hackclub.com/timelapse/abc12345' },
    { lapse_url: 'https://lapse.hackclub.com/timelapse/abc12345/redirect' },
    { hackatime_url: 'https://127.0.0.1/project/sticker-art' },
    { hackatime_url: 'https://hackatime.hackclub.com.evil.test/@sam/project/art' },
  ]) {
    assert.equal((await maker.call('artworks', 'POST', { ...ART, ...values })).status, 422);
  }
  assert.equal(world.calls.length, before, 'validating links does not request them');
});

test('artist credit defaults to the signed-in name and project links reject unsafe schemes', async () => {
  const maker = await signIn('owner', { given_name: 'Sam Maker' });
  const draft = await maker.call('artworks', 'POST', { title: 'Sticker idea' });
  assert.equal(draft.body.artist_credit, 'Sam Maker');

  const changed = await maker.call(`artworks/${draft.body.id}`, 'PUT', {
    title: 'Sticker idea',
    artist_credit: 'Sam Art',
    project_url: 'https://github.com/sam/sticker-art',
  });
  assert.equal(changed.body.artist_credit, 'Sam Art');
  assert.equal(changed.body.project_url, 'https://github.com/sam/sticker-art');

  for (const project_url of ['javascript:alert(1)', 'file:///etc/passwd', 'not a link'])
    assert.equal((await maker.call('artworks', 'POST', { ...ART, project_url })).status, 422);
});

test('submission requires an image, a Lapse link and an honest AI disclosure', async () => {
  const maker = await signIn('owner');
  const draft = await maker.call('artworks', 'POST', { title: 'First draft', ai_use: 'none' });
  assert.equal(draft.status, 201);
  assert.equal((await maker.call(`artworks/${draft.body.id}/submit`, 'POST', {})).status, 422);

  const generated = await maker.call('artworks', 'POST', { ...ART, ai_use: 'full' });
  await maker.call(`artworks/${generated.body.id}/image`, 'PUT', ART_IMAGE);
  const blocked = await maker.call(`artworks/${generated.body.id}/submit`, 'POST', {});
  assert.equal(blocked.status, 422);
  assert.match(blocked.body.fields.ai_use, /entirely by AI/);
  assert.match(blocked.body.fields.rules_confirmed, /confirm your design/);

  const shared = await maker.call('artworks', 'POST', ART);
  await maker.call(`artworks/${shared.body.id}/image`, 'PUT', ART_IMAGE);
  const notConfirmed = await maker.call(`artworks/${shared.body.id}/submit`, 'POST', {
    rules_confirmed: false,
  });
  assert.equal(notConfirmed.status, 422);
  assert.ok(notConfirmed.body.fields.rules_confirmed);
  assert.equal(
    (await maker.call(`artworks/${shared.body.id}/submit`, 'POST', { rules_confirmed: true }))
      .status,
    200
  );
  assert.equal((await maker.call(`artworks/${shared.body.id}`)).body.status, 'submitted');
  const reviewer = await signIn('art');
  assert.equal(
    (
      await go(`/api/artworks/${shared.body.id}/image`, {
        headers: { cookie: reviewer.session },
      })
    ).status,
    200
  );
});

test('art reviewers cannot review their own design and decisions reach the artist', async () => {
  const maker = await signIn('owner');
  const reviewer = await signIn('art');
  const own = await reviewer.call('artworks', 'POST', ART);
  await reviewer.call(`artworks/${own.body.id}/image`, 'PUT', ART_IMAGE);
  await reviewer.call(`artworks/${own.body.id}/submit`, 'POST', { rules_confirmed: true });
  assert.equal(
    (
      await reviewer.call(`review/artworks/${own.body.id}`, 'POST', {
        decision: 'approved',
        note: 'I like my own design.',
      })
    ).status,
    403
  );

  const work = await maker.call('artworks', 'POST', ART);
  await maker.call(`artworks/${work.body.id}/image`, 'PUT', ART_IMAGE);
  const workSent = await maker.call(`artworks/${work.body.id}/submit`, 'POST', {
    rules_confirmed: true,
  });
  assert.equal((await reviewer.call('review/artworks')).body.artworks.length, 2);
  assert.equal(
    (
      await reviewer.call(`review/artworks/${work.body.id}`, 'POST', {
        submitted_at: workSent.body.submitted_at,
        decision: 'approved',
        note: 'Good drawing. Please keep the credit as Sam. <!here>',
      })
    ).status,
    200
  );
  assert.equal((await maker.call(`artworks/${work.body.id}`)).body.status, 'approved');
  assert.equal((await reviewer.call('review/activity/art')).body.today, 1);
  assert.ok(world.dms.some((message) => message.text.includes('accepted for the sticker catalog')));
  assert.ok(world.dms.some((message) => message.text.includes('&lt;!here&gt;')));
});

test('admin handoff waits until Airtable exposes the record and removes the private copy', async () => {
  const maker = await signIn('owner');
  const reviewer = await signIn('art');
  const admin = await signIn('admin');
  const work = await maker.call('artworks', 'POST', ART);
  await maker.call(`artworks/${work.body.id}/image`, 'PUT', ART_IMAGE);
  const workSent = await maker.call(`artworks/${work.body.id}/submit`, 'POST', {
    rules_confirmed: true,
  });
  await reviewer.call(`review/artworks/${work.body.id}`, 'POST', {
    submitted_at: workSent.body.submitted_at,
    decision: 'approved',
    note: 'Ready for catalog review.',
  });

  const adminWork = await admin.call('artworks', 'POST', ART);
  await admin.call(`artworks/${adminWork.body.id}/image`, 'PUT', ART_IMAGE);
  const adminWorkSent = await admin.call(`artworks/${adminWork.body.id}/submit`, 'POST', {
    rules_confirmed: true,
  });
  await reviewer.call(`review/artworks/${adminWork.body.id}`, 'POST', {
    submitted_at: adminWorkSent.body.submitted_at,
    decision: 'approved',
    note: 'Another admin should add this one.',
  });

  const id = work.body.id;
  const image = (account) =>
    go('/api/artworks/' + id + '/image', { headers: { cookie: account.session } });
  assert.equal((await image(reviewer)).status, 404);
  assert.equal((await image(admin)).status, 200);
  const accepted = (await admin.call('admin/artworks')).body.artworks;
  assert.equal(accepted.find((artwork) => artwork.id === id).own, false);
  assert.equal(accepted.find((artwork) => artwork.id === adminWork.body.id).own, true);
  world.airtable = [sticker('ABCDEFGH123456')];
  assert.equal(
    (
      await admin.call(`admin/artworks/${adminWork.body.id}/catalog`, 'POST', {
        record_id: 'recABCDEFGH123456',
      })
    ).status,
    403
  );
  assert.equal(
    (
      await admin.call(`admin/artworks/${id}/catalog`, 'POST', {
        record_id: 'recNOTINCATALOG1234',
      })
    ).status,
    409
  );
  assert.equal(
    (
      await admin.call(`admin/artworks/${id}/catalog`, 'POST', {
        record_id: 'recABCDEFGH123456',
      })
    ).status,
    200
  );
  const published = (await maker.call(`artworks/${id}`)).body;
  assert.equal(published.status, 'published');
  assert.equal(published.has_image, false);
  assert.equal((await maker.call(`artworks/${id}/image`)).status, 404);

  const nextMaker = await signIn('another');
  const nextWork = await nextMaker.call('artworks', 'POST', ART);
  await nextMaker.call(`artworks/${nextWork.body.id}/image`, 'PUT', ART_IMAGE);
  const nextWorkSent = await nextMaker.call(`artworks/${nextWork.body.id}/submit`, 'POST', {
    rules_confirmed: true,
  });
  await reviewer.call(`review/artworks/${nextWork.body.id}`, 'POST', {
    submitted_at: nextWorkSent.body.submitted_at,
    decision: 'approved',
    note: 'Approved for the catalog too.',
  });
  assert.equal(
    (
      await admin.call(`admin/artworks/${nextWork.body.id}/catalog`, 'POST', {
        record_id: 'recABCDEFGH123456',
      })
    ).status,
    409
  );
});

test('artist upload attempts are rate limited', async () => {
  const maker = await signIn('owner');
  const draft = await maker.call('artworks', 'POST', ART);
  const id = draft.body.id;
  for (let attempt = 0; attempt < 10; attempt++)
    assert.equal((await maker.call(`artworks/${id}/image`, 'PUT', ART_IMAGE)).status, 200);
  assert.equal((await maker.call(`artworks/${id}/image`, 'PUT', ART_IMAGE)).status, 429);
});

test('stored artwork quota is enforced', async () => {
  const maker = await signIn('owner');
  const draft = await maker.call('artworks', 'POST', ART);
  const account = db.get('SELECT id FROM users WHERE slack_id = ?', 'UOWNER');
  db.run(
    'INSERT INTO artworks (user_id, title, image_key, image_bytes, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    account.id,
    'Existing storage',
    '0'.repeat(32) + '.webp',
    50 * 1024 * 1024,
    Date.now(),
    Date.now()
  );
  assert.equal((await maker.call(`artworks/${draft.body.id}/image`, 'PUT', ART_IMAGE)).status, 409);
});

test('a maker can discard a draft and its private image', async () => {
  const maker = await signIn('owner');
  const other = await signIn('other');
  const draft = await maker.call('artworks', 'POST', ART);
  const id = draft.body.id;
  await maker.call(`artworks/${id}/image`, 'PUT', ART_IMAGE);
  const image = db.get('SELECT image_key FROM artworks WHERE id = ?', id).image_key;
  assert.ok(existsSync(join(dir, 'artist-art', image)));
  assert.equal((await other.call(`artworks/${id}`, 'DELETE')).status, 404);
  assert.equal((await maker.call(`artworks/${id}`, 'DELETE')).status, 200);
  assert.equal((await maker.call(`artworks/${id}`)).status, 404);
  assert.equal(existsSync(join(dir, 'artist-art', image)), false);
});

test('review activity is private to each team and counts a decision only once', async () => {
  const maker = await signIn('sam'),
    rev = await signIn('rev'),
    art = await signIn('art'),
    admin = await signIn('admin');
  const path = 'review/activity/projects';
  assert.equal((await go('/api/' + path)).status, 401);
  assert.equal((await maker.call(path)).status, 403);
  assert.equal((await art.call(path)).status, 403);
  assert.equal((await rev.call('review/activity/art')).status, 403);
  const { id, res } = await shipped(maker);
  assert.equal((await admin.call(path)).body.waiting, 1);
  const decide = () =>
    rev.call('review/' + id, 'POST', {
      queued_at: res.body.shipped_at,
      decision: 'changes',
      note: 'Please add a clear README.',
    });
  assert.equal((await decide()).status, 200);
  assert.equal((await decide()).status, 409);
  assert.equal((await rev.call('review/' + id + '/trust')).status, 404);
  const board = (await rev.call(path)).body;
  assert.equal(board.waiting, 0);
  assert.equal(board.today, 1);
  assert.equal(board.streak, 1);
  assert.deepEqual(board.leaders, [{ rank: 1, name: 'rev', total: 1, you: true }]);
  assert.deepEqual((await admin.call('review/activity/art')).body.leaders, []);
});

test('streaks skip empty UTC days, count each day once and break on a missed queue day', async () => {
  await signIn('art');
  await signIn('admin');
  const user = db.get("SELECT id FROM users WHERE sub='art'");
  const admin = db.get("SELECT id FROM users WHERE sub='admin'");
  const day = 86400000;
  const at = (n) => activity(db, 'art', user, n * day);
  recordReview(db, 'art', user.id, day, day);
  recordReview(db, 'art', user.id, day, day + 1);
  assert.equal(at(4).streak, 1);
  recordReview(db, 'art', user.id, 4 * day, 4 * day);
  assert.equal(at(4).streak, 2);
  recordReview(db, 'art', admin.id, 5 * day, 5 * day);
  assert.equal(at(5).streak, 2);
  assert.equal(at(6).streak, 0);
  recordReview(db, 'art', user.id, 6 * day, 6 * day);
  assert.equal(at(6).streak, 1);
  db.run(
    "INSERT INTO artworks (user_id,title,status,submitted_at,created_at,updated_at) VALUES (?, 'Test','submitted',?,?,?)",
    admin.id,
    7 * day,
    7 * day,
    7 * day
  );
  assert.equal(at(8).streak, 0);
  recordReview(db, 'art', user.id, 7 * day, 8 * day);
  assert.equal(at(8).streak, 1);
});

test('only admins can moderate submitted projects, never their own', async () => {
  const maker = await signIn('sam'),
    admin = await signIn('admin');
  const path = 'admin/projects';
  assert.equal((await go('/api/' + path)).status, 401);
  assert.equal((await go('/artist-admin.html')).headers.get('location'), '/admin.html#catalog');
  const draft = (await maker.call('projects', 'POST', { name: 'Private draft' })).body;
  const { id } = await shipped(maker);
  const [item] = (await admin.call(path)).body.projects;
  assert.equal(item.id, id);
  assert.equal(item.maker, 'sam');
  assert.equal(item.user_id, undefined);
  assert.equal(item.email, undefined);
  assert.equal((await admin.call(path + '?q=draft')).body.projects.length, 0);
  assert.equal(
    (await admin.call(path + '?q=' + encodeURIComponent("' OR 1=1 --"))).body.projects.length,
    0
  );
  assert.equal((await admin.call(path + '?status=draft')).status, 400);
  assert.equal((await admin.call(path + '?before=oops')).status, 400);
  const ban = { ...item, action: 'ban', reason: 'Please submit original work.' };
  for (const person of [maker, await signIn('rev'), await signIn('art')]) {
    assert.equal((await person.call(path)).status, 403);
    assert.equal((await person.call(path + '/' + id, 'POST', ban)).status, 403);
  }
  assert.equal(
    (await admin.call(path + '/' + id, 'POST', ban, { origin: 'https://evil.test' })).status,
    403
  );
  assert.equal((await admin.call(path + '/' + draft.id, 'POST', ban)).status, 404);
  assert.equal((await admin.call(path + '/' + id, 'POST', { ...ban, reason: ' ' })).status, 422);
  assert.equal(
    (await admin.call(path + '/' + id, 'POST', { ...ban, action: 'delete' })).status,
    422
  );
  world.hackatime.UADMIN = [['game', 3600]];
  const own = await shipped(admin);
  assert.equal(own.res.status, 200);
  assert.equal((await admin.call(path + '/' + own.id, 'POST', ban)).status, 403);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM project_actions').n, 0);
});

test('a ban locks the project, preserves tokens and can be reversed without a duplicate decision', async () => {
  const maker = await signIn('sam'),
    admin = await signIn('admin'),
    rev = await signIn('rev');
  const { id } = await shipped(maker);
  const path = 'admin/projects/' + id;
  const project = 'projects/' + id;
  const current = async () => (await admin.call('admin/projects?q=' + id)).body.projects[0];
  const ban = { ...(await current()), action: 'ban', reason: 'Please remove the copied artwork.' };
  const { screenshot } = (await maker.call(project)).body;
  const decision = {
    queued_at: ban.shipped_at,
    decision: 'approved',
    hours: 2,
    tokens: 4,
    note: 'Thanks for making this!',
  };
  assert.equal((await admin.call(path, 'POST', ban)).status, 200);
  assert.equal((await admin.call(path, 'POST', ban)).status, 409);
  assert.equal((await maker.call(project)).body.ban_reason, ban.reason);
  assert.equal((await go('/uploads/' + screenshot)).status, 404);
  assert.equal((await rev.call('review')).body.projects.length, 0);
  assert.equal((await rev.call('review/activity/projects')).body.waiting, 0);
  assert.equal((await rev.call('review/' + id + '/trust')).status, 404);
  assert.equal((await rev.call('review/' + id, 'POST', decision)).status, 409);
  assert.equal((await maker.call(project, 'PUT', FULL)).status, 409);
  assert.equal((await maker.call(project + '/screenshot', 'PUT', PNG)).status, 409);
  assert.equal((await maker.call(project + '/ship', 'POST')).status, 409);
  const restore = {
    ...(await current()),
    action: 'restore',
    reason: 'Checked the original files.',
  };
  assert.equal((await admin.call(path, 'POST', restore)).status, 200);
  assert.equal((await admin.call(path, 'POST', ban)).status, 409);
  assert.equal((await go('/uploads/' + screenshot)).status, 200);
  assert.equal((await rev.call('review/' + id, 'POST', decision)).status, 409);
  decision.queued_at = (await rev.call('review')).body.projects[0].queued_at;
  assert.equal((await rev.call('review/' + id, 'POST', decision)).status, 200);
  assert.equal(
    (await admin.call(path, 'POST', { ...(await current()), action: 'ban', reason: ban.reason }))
      .status,
    200
  );
  assert.equal((await admin.call(path, 'POST', restore)).status, 409);
  assert.equal((await maker.call('me')).body.user.tokens, 4);
  assert.equal(
    (await admin.call(path, 'POST', { ...restore, ...(await current()), reason: restore.reason }))
      .status,
    200
  );
  const result = (await maker.call(project)).body;
  assert.equal(result.status, 'approved');
  assert.equal(result.reviews.length, 1);
  assert.equal(result.ban_reason, undefined);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM project_actions').n, 4);
  assert.equal((await maker.call(project, 'DELETE')).status, 200);
  assert.equal((await admin.call(path, 'POST', ban)).status, 404);
});

test('a new sign-in without a Slack ID drops previous staff access', async () => {
  const old = await signIn('admin');
  const current = await signIn('admin', { slack_id: null });
  for (const session of [old, current]) {
    assert.equal((await session.call('admin/projects')).status, 403);
    assert.equal((await session.call('review')).status, 403);
    assert.equal((await session.call('review/artworks')).status, 403);
  }
});

test('a decision applies only to the project revision the reviewer saw', async () => {
  const maker = await signIn('sam'),
    rev = await signIn('rev');
  const { id, res } = await shipped(maker);
  const path = 'review/' + id;
  const decision = {
    queued_at: res.body.shipped_at,
    decision: 'approved',
    note: 'Nice work on the game!',
    tokens: 4,
    hours: 2,
  };
  assert.equal((await rev.call(path, 'POST', decision)).status, 200);
  const update = await maker.call('projects/' + id + '/ship', 'POST');
  assert.equal(update.status, 200);
  assert.equal((await rev.call(path, 'POST', decision)).status, 409);
  assert.equal((await maker.call('me')).body.user.tokens, 4);
  assert.equal((await rev.call('review/activity/projects')).body.today, 1);
});

test('review payouts require numbers and feedback requires text', async () => {
  const maker = await signIn('sam'),
    rev = await signIn('rev');
  const { id, res } = await shipped(maker);
  const valid = {
    queued_at: res.body.shipped_at,
    decision: 'approved',
    note: 'Nice work on the game!',
    tokens: 4,
    hours: 2,
  };
  for (const bad of [
    { hours: false },
    { tokens: null },
    { tokens: ' ' },
    { hours: [2] },
    { tokens: '0x10' },
    { note: {} },
  ]) {
    assert.equal((await rev.call('review/' + id, 'POST', { ...valid, ...bad })).status, 422);
  }
  const decide = () => rev.call('review/' + id, 'POST', valid);
  const results = await Promise.all([decide(), decide()]);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
  assert.equal((await maker.call('me')).body.user.tokens, 4);
});

test('an old review cannot approve a resubmitted design', async () => {
  const maker = await signIn('owner'),
    rev = await signIn('art');
  const { body } = await maker.call('artworks', 'POST', ART);
  const path = 'artworks/' + body.id;
  await maker.call(path + '/image', 'PUT', ART_IMAGE);
  const submit = () => maker.call(path + '/submit', 'POST', { rules_confirmed: true });
  const first = await submit();
  const note = 'Please check the outline.';
  const decision = { decision: 'changes', note, submitted_at: first.body.submitted_at };
  assert.equal((await rev.call('review/' + path, 'POST', decision)).status, 200);
  const second = await submit();
  assert.equal(second.status, 200);
  assert.equal(
    (await rev.call('review/' + path, 'POST', { ...decision, decision: 'approved' })).status,
    409
  );
  assert.equal((await rev.call('review/activity/art')).body.today, 1);
  assert.equal((await maker.call(path)).body.status, 'submitted');
});

test('queue pages keep their place when another reviewer clears the first item', async () => {
  await signIn('sam');
  const admin = await signIn('admin');
  const { id } = db.get("SELECT id FROM users WHERE sub='sam'");
  for (let i = 1; i <= 23; i++) {
    db.run(
      "INSERT INTO projects(user_id,name,status,shipped_at,created_at) VALUES (?,?,'shipped',100,100)",
      id,
      'Game ' + i
    );
    for (const status of ['submitted', 'approved'])
      db.run(
        'INSERT INTO artworks(user_id,title,status,submitted_at,created_at,updated_at) VALUES (?,?,?,100,100,100)',
        id,
        'Design ' + i,
        status
      );
  }
  for (const [path, key] of [
    ['review', 'projects'],
    ['review/artworks', 'artworks'],
    ['admin/artworks', 'artworks'],
  ]) {
    assert.equal((await admin.call(path + '?cursor=oops')).status, 400);
    const first = (await admin.call(path)).body;
    assert.equal(first.total, 23);
    assert.equal(first[key].length, 20);
    const item = first[key][0];
    if (path === 'review') db.run("UPDATE projects SET status='changes' WHERE id=?", item.id);
    else db.run("UPDATE artworks SET status='changes' WHERE id=?", item.id);
    const next = (await admin.call(path + '?cursor=' + first.next_cursor)).body;
    assert.equal(next.total, 22);
    assert.equal(next.next_cursor, null);
    assert.equal(next[key].length, 3);
    assert.equal(new Set([...first[key], ...next[key]].map((row) => row.id)).size, 23);
  }
});

test('staff endpoints reject unauthenticated, cross-origin and wrong-role decisions', async () => {
  const admin = await signIn('admin'),
    project = await signIn('rev'),
    art = await signIn('art');
  for (const [path, other] of [
    ['review/1', art],
    ['review/artworks/1', project],
    ['admin/artworks/1/catalog', art],
    ['admin/projects/1', project],
  ]) {
    assert.equal(
      (await go('/api/' + path, { method: 'POST', headers: { origin: base } })).status,
      401
    );
    assert.equal((await other.call(path, 'POST', { admin: true })).status, 403);
    assert.equal(
      (await admin.call(path, 'POST', {}, { origin: 'https://example.test' })).status,
      403
    );
  }
  db.run('UPDATE sessions SET expires_at=0');
  assert.equal((await admin.call('admin/projects')).status, 401);
  assert.equal((await admin.call('review')).status, 401);
});

test('project edits during the shipping checks must be validated again', async () => {
  const maker = await signIn('sam');
  const {
    body: { id },
  } = await maker.call('projects', 'POST', FULL);
  await maker.call('projects/' + id + '/screenshot', 'PUT', PNG);
  // Simulate the maker saving another edit while Hackatime answers.
  let edited = false;
  world.hackatime = {
    get USAM() {
      edited = true;
      db.run("UPDATE projects SET description = '' WHERE id = ?", id);
      return [['game', 7200]];
    },
  };
  const ship = await maker.call('projects/' + id + '/ship', 'POST');
  assert.ok(edited);
  assert.equal(ship.status, 409);
  assert.equal((await maker.call('projects/' + id)).body.status, 'draft');
});
