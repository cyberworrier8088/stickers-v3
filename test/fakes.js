// Stand-ins for Hack Club Auth, Slack, Hackatime and GitHub, so tests never touch the real ones.
export function fakeWorld() {
  const w = {
    people: {}, // code -> userinfo
    messages: [], // newest first, like Slack
    channels: {}, // slack id -> channel ids
    hackatime: {}, // slack id -> projects, or a status number
    repos: { 'sam/game': true }, // true: has a README, false: does not
    airtable: [],
    art: Buffer.from('<svg/>'),
    dms: [],
    calls: [],
    slackError: null,
  };
  const json = (body, status = 200, headers) =>
    new Response(JSON.stringify(body), { status, headers });
  w.fetch = async (input, init = {}) => {
    const url = new URL(input),
      p = url.pathname,
      body = init.body instanceof URLSearchParams ? Object.fromEntries(init.body) : {};
    w.calls.push(p);
    if (p === '/oauth/token')
      return body.client_secret === 'secret' && w.people[body.code]
        ? json({ access_token: body.code })
        : json({ error: 'invalid_grant' }, 400);
    if (p === '/oauth/userinfo') return json(w.people[init.headers.authorization.slice(7)]);
    if (url.hostname === 'slack.com') {
      if (w.slackError)
        return w.slackError === 429
          ? json({}, 429, { 'retry-after': '1' })
          : json({ ok: false, error: w.slackError });
      const method = p.split('/').pop();
      if (method === 'conversations.history') {
        const all = w.messages.filter((m) => Number(m.ts) > Number(body.oldest)),
          at = Number(body.cursor || 0);
        return json({
          ok: true,
          messages: all.slice(at, at + 2),
          has_more: at + 2 < all.length,
          response_metadata: { next_cursor: String(at + 2) },
        });
      }
      if (method === 'users.conversations')
        return json({
          ok: true,
          channels: (w.channels[body.user] || []).map((id) => ({ id })),
          response_metadata: { next_cursor: '' },
        });
      if (method === 'chat.postMessage') w.dms.push(body);
      return json({ ok: true, user: 'stickers', team: 'test' });
    }
    if (url.hostname === 'hackatime.hackclub.com') {
      const [, , , , id, what] = p.split('/');
      if (what === 'trust_factor') return json({ trust_level: 'green' });
      const h = w.hackatime[id] ?? 404;
      return typeof h === 'number'
        ? json({}, h)
        : json({ projects: h.map(([name, total_seconds]) => ({ name, total_seconds })) });
    }
    if (url.hostname === 'api.github.com') {
      const [, , owner, repo, readme] = p.split('/'),
        r = w.repos[`${owner}/${repo}`];
      return json({}, r === undefined || (readme && !r) ? 404 : 200);
    }
    if (url.hostname === 'api.airtable.com') {
      if (typeof w.airtable === 'number') return json({}, w.airtable);
      w.airtableFields = url.searchParams.getAll('fields[]');
      const at = Number(url.searchParams.get('offset') || 0);
      return json({
        records: w.airtable.slice(at, at + 2),
        ...(at + 2 < w.airtable.length && { offset: String(at + 2) }),
      });
    }
    if (url.hostname === 'art.test')
      return url.searchParams.has('old') ? json({}, 410) : new Response(w.art);
    throw new Error(`Unexpected request to ${url}`);
  };
  return w;
}
