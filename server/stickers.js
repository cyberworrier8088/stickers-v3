// The sticker list, kept in Airtable by the team. We hold a copy so the page is quick, and so it still
// works if Airtable is down. Only the fields below are ever asked for: the table has private columns too.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const FIELDS = [
  'Sticker Name',
  'Artist',
  'Event',
  'event_URL',
  'Sheet',
  'Shiny',
  'Not a sticker',
  'image_preview',
];
const FRESH = 10 * 60_000,
  RETRY = 60_000;

export function createStickers({ config, db, fetch, root, webUrl, pictureType, log = console }) {
  const folder = join(config.dataDir, 'art');
  let list = null,
    art = new Map(),
    nextLook = 0,
    looking = null;
  const fetching = new Map();

  async function read() {
    const records = [];
    let offset = '';
    do {
      const query = new URLSearchParams([
        ['pageSize', '100'],
        ...FIELDS.map((f) => ['fields[]', f]),
        ...(offset ? [['offset', offset]] : []),
      ]);
      const res = await fetch(
        `https://api.airtable.com/v0/${config.airtable.base}/${config.airtable.table}?${query}`,
        {
          headers: { authorization: `Bearer ${config.airtable.token}` },
          signal: AbortSignal.timeout(15_000),
        }
      );
      if (!res.ok) throw new Error(`Airtable said ${res.status}`);
      const page = await res.json();
      records.push(...page.records);
      offset = page.offset || '';
    } while (offset);

    const pictures = new Map(),
      out = [];
    for (const { id, createdTime, fields: f } of records) {
      const picture = f.image_preview?.[0],
        small = picture?.thumbnails?.large?.url;
      const name = String(f['Sticker Name'] ?? '').trim();
      if (!name || !small || f['Not a sticker'] || !/^att\w+$/.test(picture.id)) continue;
      pictures.set(picture.id, small);
      const link =
        f.event_URL &&
        webUrl(/^https?:/.test(f.event_URL) ? f.event_URL : `https://${f.event_URL}`);
      out.push({
        id,
        name,
        artist: f.Artist?.trim() || null,
        event: f.Event?.trim() || null,
        link: link || null,
        sheet: Boolean(f.Sheet),
        shiny: Boolean(f.Shiny),
        src: `/art/${picture.id}`,
        added: createdTime,
      });
    }
    if (!out.length) throw new Error('Airtable sent no stickers');
    out.sort((a, b) => b.added.localeCompare(a.added) || a.name.localeCompare(b.name));
    return { out, pictures };
  }

  function refresh() {
    looking ??= read()
      .then(({ out, pictures }) => {
        list = out;
        art = pictures;
        nextLook = Date.now() + FRESH;
        db.run(
          "INSERT INTO meta (key, value) VALUES ('stickers', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
          JSON.stringify(out)
        );
      })
      .catch((e) => {
        log.error(`Sticker list: ${e.message}`);
        nextLook = Date.now() + RETRY;
      })
      .finally(() => {
        looking = null;
      });
    return looking;
  }

  /** Newest first. Falls back to our last copy, then to the stickers that come with the site. */
  async function all() {
    if (!list) {
      const saved = db.get("SELECT value FROM meta WHERE key = 'stickers'")?.value;
      if (saved) list = JSON.parse(saved);
    }
    if (config.airtable.token && Date.now() > nextLook) {
      const wait = refresh();
      if (!list) await wait; // otherwise answer now, and have the new list ready for the next person
    }
    if (list) return list;
    const bundled = JSON.parse(await readFile(join(root, 'stickers', 'manifest.json'), 'utf8'));
    return bundled.map((s) => ({
      id: s.file,
      name: s.name,
      artist: s.artist,
      event: s.event,
      link: null,
      sheet: false,
      shiny: false,
      src: `/stickers/${s.file}.webp`,
    }));
  }

  /** A sticker's picture. Airtable's links stop working after a couple of hours, so we keep the picture itself. */
  async function picture(id) {
    const path = join(folder, id);
    try {
      return await readFile(path);
    } catch {
      /* not saved yet */
    }
    if (!art.size && config.airtable.token) await refresh();
    if (!art.has(id)) return null;
    if (!fetching.has(id)) {
      fetching.set(
        id,
        (async () => {
          const get = () => fetch(art.get(id), { signal: AbortSignal.timeout(15_000) });
          let res = await get();
          if (!res.ok) {
            await refresh(); // the link has run out, so get a new one
            res = art.has(id) ? await get() : res;
          }
          if (!res.ok) return null;
          const bytes = Buffer.from(await res.arrayBuffer());
          if (!pictureType(bytes)) return null;
          await mkdir(folder, { recursive: true });
          await writeFile(path, bytes);
          return bytes;
        })()
          .catch(() => null)
          .finally(() => fetching.delete(id))
      );
    }
    return fetching.get(id);
  }
  return { all, picture };
}
