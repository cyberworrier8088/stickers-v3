// The Slack bot. It has two jobs: notice when people do the checklist, and send them a DM.
//
// It reads #welcome-to-hack-club by asking for new messages every few seconds, rather than having Slack
// push events. That needs one token, no public URL, and picks up anything posted while it was off.

const FIRST_LOOK_BACK = 60 * 24 * 3600; // seconds of history to read the first time it runs

/** Any new top-level message written by a person, however short */
export function isIntro(m) {
  if (m.type !== 'message' || !m.user || m.bot_id) return false;
  if (m.subtype && m.subtype !== 'file_share') return false; // joins, topic changes, edits...
  return !m.thread_ts || m.thread_ts === m.ts; // not a reply to someone else
}

export function createSlack({ config, db, fetch, log = console, onIntro = () => {} }) {
  const on = Boolean(config.slackToken);
  let timer,
    stopped = false,
    joined = false,
    quietUntil = 0;

  async function api(method, params = {}) {
    if (!on) throw new Error('SLACK_BOT_TOKEN is not set');
    if (Date.now() < quietUntil) throw new Error('ratelimited');
    const res = await fetch(`https://slack.com/api/${method}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${config.slackToken}` },
      body: new URLSearchParams(params),
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status === 429) {
      quietUntil = Date.now() + (Number(res.headers.get('retry-after')) || 30) * 1000;
      throw new Error('ratelimited');
    }
    const body = await res.json();
    if (!body.ok)
      throw new Error(`${method}: ${body.error}${body.needed ? ` (needs ${body.needed})` : ''}`);
    return body;
  }

  /** Reads everything in the welcome channel since last time, and remembers who introduced themselves */
  async function readIntros() {
    if (!joined) {
      await api('conversations.join', { channel: config.introChannel });
      joined = true;
    }
    const since =
      db.get("SELECT value FROM meta WHERE key = 'intros_read_to'")?.value ??
      String(Date.now() / 1000 - FIRST_LOOK_BACK);
    let cursor = '',
      newest = since;
    const found = [];
    do {
      const page = await api('conversations.history', {
        channel: config.introChannel,
        oldest: since,
        limit: '200',
        ...(cursor && { cursor }),
      });
      for (const m of page.messages) {
        if (Number(m.ts) > Number(newest)) newest = m.ts;
        if (isIntro(m)) found.push(m);
      }
      cursor = page.has_more ? page.response_metadata?.next_cursor || '' : '';
    } while (cursor);
    // saved together at the end, so a failure half way just means reading it again
    const fresh = db.tx(() => {
      const added = found.filter(
        (m) =>
          db.run('INSERT OR IGNORE INTO intros (slack_id, ts) VALUES (?, ?)', m.user, m.ts).changes
      );
      db.run(
        "INSERT INTO meta (key, value) VALUES ('intros_read_to', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
        newest
      );
      return added;
    });
    for (const m of fresh) await onIntro(m.user);
  }

  /** How many public channels someone chose to join, beyond the ones they were put in */
  async function extraChannels(slackId) {
    let cursor = '',
      count = 0;
    do {
      const page = await api('users.conversations', {
        user: slackId,
        types: 'public_channel',
        exclude_archived: 'true',
        limit: '200',
        ...(cursor && { cursor }),
      });
      count += page.channels.filter((c) => !config.autoChannels.has(c.id)).length;
      cursor = page.response_metadata?.next_cursor || '';
    } while (cursor && count < config.channelsWanted);
    return count;
  }

  /** Never throws: a DM that fails should not break whatever caused it */
  async function dm(slackId, text) {
    if (!on || !slackId) return;
    try {
      await api('chat.postMessage', { channel: slackId, text, unfurl_links: 'false' });
    } catch (e) {
      log.error(`Slack DM failed: ${e.message}`);
    }
  }

  async function loop() {
    let wait = 15_000;
    try {
      await readIntros();
    } catch (e) {
      log.error(`Slack bot: ${e.message}`);
      wait = 60_000;
    }
    if (!stopped) timer = setTimeout(loop, wait).unref();
  }

  return {
    on,
    readIntros,
    extraChannels,
    dm,
    async start() {
      if (!on)
        return log.warn(
          'Slack bot is off: set SLACK_BOT_TOKEN to check introductions and channels'
        );
      try {
        const me = await api('auth.test');
        log.log(`Slack bot running as @${me.user} in ${me.team}`);
      } catch (e) {
        log.error(`Slack bot: ${e.message}`);
      }
      loop();
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
  };
}

/** Text from people goes into DMs, so keep it from turning into pings or links */
export const escapeSlack = (s) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
