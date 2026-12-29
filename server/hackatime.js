// Reads public coding stats from Hackatime. No key needed: people are looked up by Slack ID.
const API = 'https://hackatime.hackclub.com/api/v1/users';

export function createHackatime({ config, fetch }) {
  const get = (path) => fetch(`${API}/${path}`, { signal: AbortSignal.timeout(10_000) });

  /** state is ok, missing (no account), private (public stats turned off) or down */
  async function projects(slackId) {
    if (!slackId) return { state: 'missing', projects: [] };
    try {
      const since = config.programStart
        ? `?start_date=${encodeURIComponent(config.programStart)}`
        : '';
      const res = await get(`${encodeURIComponent(slackId)}/projects/details${since}`);
      if (res.status === 404) return { state: 'missing', projects: [] };
      if (res.status === 403) return { state: 'private', projects: [] };
      if (!res.ok) return { state: 'down', projects: [] };
      const { projects } = await res.json();
      // whatever they worked on last comes first
      const last = (p) => Date.parse(p.most_recent_heartbeat) || 0;
      projects.sort((a, b) => last(b) - last(a));
      return {
        state: 'ok',
        projects: projects.map((p) => ({ name: p.name, seconds: p.total_seconds || 0 })),
      };
    } catch {
      return { state: 'down', projects: [] };
    }
  }

  /** Shown to reviewers only. null if Hackatime cannot say. */
  async function trust(slackId) {
    try {
      const res = await get(`${encodeURIComponent(slackId)}/trust_factor`);
      return res.ok ? (await res.json()).trust_level : null;
    } catch {
      return null;
    }
  }
  return { projects, trust };
}
