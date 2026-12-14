// Builds the site into _site/ from src/template.html + episodes.json.
//
// Every run it:
//   1. Looks for new "The AI Analyst" videos in Andy's YouTube channel feed
//      and the AI Analyst playlist feed (scheduled livestreams appear there
//      too) and adds any it finds to episodes.json.
//   2. Refreshes start times and live status for episodes that are new,
//      upcoming or recent.
//   3. Writes _site/index.html and copies the static files next to it.
//
// Start times come from the YouTube Data API when YOUTUBE_API_KEY is set
// (recommended: reliable from GitHub Actions). Without a key it reads the
// video pages, which YouTube often rate-limits from GitHub's servers; the
// build then falls back to the saved dates.
//
// No npm install needed: Node 22+ only.
//   node build.mjs              build into _site/
//   node build.mjs --offline    skip YouTube, build from episodes.json as-is

import { readFile, writeFile, mkdir, copyFile, cp } from 'node:fs/promises';

const ROOT = new URL('./', import.meta.url);
const DATA_FILE = new URL('episodes.json', ROOT);
const LINEUP_FILE = new URL('lineup.json', ROOT);
const TEMPLATE = new URL('src/template.html', ROOT);
const OUT_DIR = new URL('_site/', ROOT);
const STATIC = ['CNAME', 'favicon.svg', 'htsd-mark.svg', 'og-image.png', '.nojekyll'];
const STATIC_DIRS = ['guests'];

const CHANNEL_ID = 'UCqhn4yE-8QS3U1b7Jn1WItQ'; // @AndyCotgreave
const PLAYLIST = 'PLTxpUfdl7jdJm2jZ8T7VV0zCTV_ARnch9';
const SHOW = /ai analyst/i; // a video belongs to the show if its title says so
// Episodes are no longer numbered. Season comes from the air date; a video is a
// bonus if its title says "bonus" or "hands on" (or set "bonus": true by hand).
const SEASONS = [['2027-01-01', 2], ['0000-01-01', 1]];
const seasonOf = (iso) => SEASONS.find(([start]) => iso >= start)[1];
const LIVE_WINDOW = 90 * 60e3; // without fresh data, assume a stream runs this long
const OFFLINE = process.argv.includes('--offline');
const API_KEY = process.env.YOUTUBE_API_KEY;

const data = JSON.parse(await readFile(DATA_FILE, 'utf8'));
const known = new Map(data.episodes.map((e) => [e.id, e]));
const excluded = new Set(data.exclude ?? []);
const now = Date.now();

// ── YouTube helpers ────────────────────────────────────────────

async function get(url) {
  const res = await fetch(url, {
    headers: {
      'user-agent': 'Mozilla/5.0 (aianalyst.howtospeakdata.com site builder)',
      'accept-language': 'en-GB,en;q=0.9',
      cookie: 'CONSENT=YES+1',
    },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw Object.assign(new Error(`${res.status} for ${url}`), { status: res.status });
  return res.text();
}

const decode = (s) => s
  .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n)).replace(/&amp;/g, '&');

// Channel and playlist RSS: always reachable, gives id, title, description.
async function feed(param, id) {
  const xml = await get(`https://www.youtube.com/feeds/videos.xml?${param}=${id}`);
  return [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].map(([, e]) => ({
    id: e.match(/<yt:videoId>([\w-]{11})</)?.[1],
    title: decode(e.match(/<title>([^<]*)</)?.[1] ?? ''),
    description: decode(e.match(/<media:description>([\s\S]*?)<\/media:description>/)?.[1] ?? ''),
    published: e.match(/<published>([^<]*)</)?.[1],
  })).filter((v) => v.id);
}

// Pull the JSON object assigned to `name` out of a YouTube page.
function embeddedJson(html, name) {
  const start = html.indexOf(name);
  if (start < 0) return null;
  const open = html.indexOf('{', start);
  let depth = 0, inStr = false, esc = false;
  for (let i = open; i < html.length; i++) {
    const c = html[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
    } else if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return JSON.parse(html.slice(open, i + 1));
  }
  return null;
}

function liveStatus(start, end, isLive) {
  if (isLive) return 'live';
  if (end) return 'aired';
  return Date.parse(start) > now - 3 * 3600e3 ? 'upcoming' : 'aired';
}

// Details from the YouTube Data API (1 quota unit per 50 videos).
async function apiDetails(ids) {
  const out = new Map();
  for (let i = 0; i < ids.length; i += 50) {
    const url = new URL('https://www.googleapis.com/youtube/v3/videos');
    url.search = new URLSearchParams({ part: 'snippet,liveStreamingDetails', id: ids.slice(i, i + 50).join(','), key: API_KEY });
    const res = JSON.parse(await get(url));
    for (const v of res.items ?? []) {
      const l = v.liveStreamingDetails;
      const date = l ? l.actualStartTime ?? l.scheduledStartTime : v.snippet.publishedAt;
      out.set(v.id, {
        title: v.snippet.title,
        description: v.snippet.description ?? '',
        date: new Date(date).toISOString(),
        status: l ? liveStatus(date, l.actualEndTime, v.snippet.liveBroadcastContent === 'live') : 'aired',
      });
    }
  }
  return out;
}

// Details from the video pages. Polite and gives up at the first rate limit.
async function pageDetails(ids) {
  const out = new Map();
  for (const id of ids) {
    try {
      const p = embeddedJson(await get(`https://www.youtube.com/watch?v=${id}&hl=en`), 'ytInitialPlayerResponse');
      if (!p?.videoDetails) continue;
      const mf = p.microformat?.playerMicroformatRenderer ?? {};
      const l = mf.liveBroadcastDetails;
      const date = l?.startTimestamp ?? mf.publishDate;
      out.set(id, {
        title: p.videoDetails.title,
        description: p.videoDetails.shortDescription ?? '',
        date: new Date(date).toISOString(),
        status: l ? liveStatus(date, l.endTimestamp, l.isLiveNow) : 'aired',
      });
    } catch (err) {
      if (err.status === 429) {
        console.log(`::warning::YouTube rate-limited the video pages; using saved dates. Add a YOUTUBE_API_KEY secret to fix this.`);
        break;
      }
      console.log(`::warning::Couldn't read ${id}: ${err.message}`);
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
  return out;
}

// "Make with AI. Make mistakes with AI. ("The AI Analyst?" e9)" → "Make with AI. Make mistakes with AI."
function cleanTitle(t) {
  return t
    .replace(/\s*[(\[]\s*"?The AI Analyst\??"?,?\s*(?:e|ep\.?|episode)\s*\d+\s*[)\]]\s*$/i, '')
    .replace(/\s*(?:[-–|:]\s*)?(?:e|ep\.?|episode)\s*\d+\s*:?\s*"?The AI Analyst\??"?\s*$/i, '')
    .replace(/\s*[-–|:]\s*"?The AI Analyst\??"?,?\s*(?:e|ep\.?|episode)\s*\d+\s*$/i, '')
    // "Absent Data | The AI Analyst" / "The AI Analyst: Absent Data"
    .replace(/\s*[-–|:]\s*"?The AI Analyst\??"?\s*$/i, '')
    .replace(/^"?The AI Analyst\??"?\s*[-–|:]\s*/i, '')
    .trim();
}
const isBonus = (t) => /\bbonus\b|hands[ -]on/i.test(t);
function firstSentences(text, max = 220) {
  const para = text.split(/\n\s*\n/)[0].replace(/\s+/g, ' ').trim();
  if (para.length <= max) return para;
  const cut = para.slice(0, max);
  const end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('? '), cut.lastIndexOf('! '));
  return end > 60 ? cut.slice(0, end + 1) : cut.replace(/\s+\S*$/, '') + '…';
}

// ── 1 + 2: discover and refresh ────────────────────────────────

let changed = false;
const status = new Map();

if (!OFFLINE) {
  // Discover
  const found = new Map();
  const sources = await Promise.allSettled([feed('channel_id', CHANNEL_ID), feed('playlist_id', PLAYLIST)]);
  sources.forEach((r, i) => {
    if (r.status === 'rejected') return console.log(`::warning::Couldn't read a YouTube feed: ${r.reason.message}`);
    for (const v of r.value) if (i === 1 || SHOW.test(v.title)) found.set(v.id, v);
  });
  const fresh = [...found.values()].filter((v) => !known.has(v.id) && !excluded.has(v.id));

  // Which episodes need a start time / status from YouTube?
  const recent = data.episodes.filter((e) => e.dateTBC || Date.parse(e.date) > now - 2 * 86400e3).map((e) => e.id);
  const wanted = API_KEY ? [...known.keys(), ...fresh.map((v) => v.id)] : [...fresh.map((v) => v.id), ...recent];
  console.log(`Getting details for ${wanted.length} videos from ${API_KEY ? 'the YouTube Data API' : 'the video pages'}`);
  const details = wanted.length ? await (API_KEY ? apiDetails(wanted) : pageDetails([...new Set(wanted)])).catch((err) => {
    console.log(`::warning::Couldn't get video details: ${err.message}`);
    return new Map();
  }) : new Map();

  // Add new episodes
  for (const v of fresh) {
    const d = details.get(v.id);
    const added = {
      id: v.id,
      title: cleanTitle(v.title),
      ...(isBonus(v.title) && { bonus: true }),
      guests: [],
      blurb: firstSentences(d?.description || v.description),
      date: d?.date ?? new Date(v.published).toISOString(),
      ...(!d && { dateTBC: true }), // start time unknown until YouTube answers
      auto: true,
    };
    data.episodes.push(added);
    known.set(v.id, added);
    changed = true;
    console.log(`+ Added ${added.bonus ? 'bonus video' : 'episode'}: "${added.title}"${d ? ` (${d.status})` : ' (start time to follow)'}`);
  }

  // Refresh dates and status
  for (const [id, d] of details) {
    const ep = known.get(id);
    if (!ep) continue;
    status.set(id, d.status);
    if (ep.date !== d.date || ep.dateTBC) {
      ep.date = d.date;
      delete ep.dateTBC;
      changed = true;
    }
  }
}

// No fresh data: work out status from the saved start time.
for (const ep of data.episodes) {
  if (status.has(ep.id)) continue;
  const start = Date.parse(ep.date);
  if (ep.dateTBC) status.set(ep.id, now - start < 14 * 86400e3 ? 'upcoming' : 'aired');
  else status.set(ep.id, start > now ? 'upcoming' : now - start < LIVE_WINDOW ? 'live' : 'aired');
}

data.episodes.sort((a, b) => Date.parse(b.date) - Date.parse(a.date));
if (changed) {
  await writeFile(DATA_FILE, JSON.stringify(data, null, 2) + '\n');
  console.log('episodes.json updated');
}

// ── 3: render ──────────────────────────────────────────────────

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const watchUrl = (id) => `https://www.youtube.com/watch?v=${id}`;
const thumb = (id) => `https://i.ytimg.com/vi/${id}/maxresdefault.jpg`;
const fmtDate = (iso) => new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Europe/London' });
const fmtDateTime = (iso) => new Date(iso).toLocaleString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', hour: 'numeric', minute: '2-digit', timeZone: 'Europe/London', timeZoneName: 'short' });
const label = (ep) => (ep.bonus ? 'Bonus' : `Season ${ep.season ?? seasonOf(ep.date)}`);

function guestsLine(ep) {
  if (!ep.guests?.length) return '';
  const names = ep.guests.map((g) => `<strong>${esc(g.name)}</strong>`);
  const who = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0];
  const roles = [...new Set(ep.guests.map((g) => g.role).filter(Boolean))];
  return `<p class="guest">With ${who}${roles.length ? `, ${esc(roles.join('; '))}` : ''}</p>`;
}

function video(ep, { lazy = true, alt = '' } = {}) {
  return `<a class="video" href="${watchUrl(ep.id)}" target="_blank" rel="noopener" data-youtube="${ep.id}" data-title="${esc(ep.title)}">
            <img src="${thumb(ep.id)}" alt="${esc(alt)}"${lazy ? ' loading="lazy"' : ''} width="1280" height="720" onerror="this.onerror=null;this.src=this.src.replace('maxresdefault','hqdefault')">
            <span class="play" aria-hidden="true"></span>
          </a>`;
}

const upcoming = data.episodes.filter((e) => status.get(e.id) !== 'aired').sort((a, b) => Date.parse(a.date) - Date.parse(b.date));
const aired = data.episodes.filter((e) => status.get(e.id) === 'aired');
// "Latest episode" is the newest non-bonus episode; bonus videos stay in the list.
const latest = aired.find((e) => !e.bonus) ?? aired[0];
const older = aired.filter((e) => e !== latest);

const upcomingHtml = upcoming.length === 0 ? '' : `
    <section class="wrap section next" aria-labelledby="next-h">
      <div class="section-head"><h2 id="next-h">${status.get(upcoming[0].id) === 'live' ? '<span class="live-dot" aria-hidden="true"></span>Live now' : 'Next episode'}</h2></div>
${upcoming.map((ep) => {
  const live = status.get(ep.id) === 'live';
  const when = ep.dateTBC ? 'Date and time to be announced' : `<time datetime="${ep.date}" data-local>${esc(fmtDateTime(ep.date))}</time>`;
  return `      <article class="latest">
        ${video(ep, { lazy: false, alt: `${label(ep)} thumbnail: ${ep.title}` })}
        <div>
          <span class="ep-num">${label(ep)}</span>
          <p class="when">${when}</p>
          <h3>${esc(ep.title)}</h3>
          ${guestsLine(ep)}
          <p class="desc">${esc(ep.blurb)}</p>
          <a class="btn btn--primary" href="${watchUrl(ep.id)}" target="_blank" rel="noopener">${live ? 'Join the livestream' : 'Set a reminder on YouTube'}</a>
        </div>
      </article>`;
}).join('\n')}
    </section>`;

const latestHtml = !latest ? '' : `
    <section class="wrap section" aria-labelledby="latest-h">
      <div class="section-head"><h2 id="latest-h">Latest episode</h2></div>
      <article class="latest">
        ${video(latest, { lazy: false, alt: `${label(latest)} thumbnail: ${latest.title}` })}
        <div>
          <span class="ep-num">${label(latest)}</span><span class="ep-date">${fmtDate(latest.date)}</span>
          <h3>${esc(latest.title)}</h3>
          ${guestsLine(latest)}
          <p class="desc">${esc(latest.blurb)}</p>
          <a class="watch" href="${watchUrl(latest.id)}" target="_blank" rel="noopener">Watch on YouTube →</a>
        </div>
      </article>
    </section>`;

const gridHtml = older.map((ep) => `        <li class="card">
          ${video(ep)}
          <div class="row"><span class="ep-num${ep.bonus ? ' ep-num--bonus' : ''}">${label(ep)}</span><span class="ep-date">${fmtDate(ep.date)}</span></div>
          <h3>${esc(ep.title)}</h3>
          ${guestsLine(ep)}
          <p class="desc">${esc(ep.blurb)}</p>
        </li>`).join('\n');

// ── Season line-up (lineup.json) ────────────────────────────────
// A guest drops off the line-up once their date has passed, or once a
// scheduled YouTube stream with their name in the title or blurb shows up
// under "Next episode" (so they aren't listed twice).
const lineup = JSON.parse(await readFile(LINEUP_FILE, 'utf8').catch(() => '{"guests":[]}'));
const lineupGuests = (lineup.guests ?? []).filter((g) => {
  if (g.hide) return false;
  if (g.date && Date.parse(g.date) < now - LIVE_WINDOW) return false;
  const n = g.name.toLowerCase();
  return !upcoming.some((ep) => `${ep.title} ${ep.blurb} ${ep.guests?.map((x) => x.name).join(' ')}`.toLowerCase().includes(n));
}).sort((a, b) => (a.date ? Date.parse(a.date) : Infinity) - (b.date ? Date.parse(b.date) : Infinity));

const who = (g) => `<p class="who"><strong>${esc(g.name)}</strong>, ${esc(g.role)}</p>`;
const when = (g) => g.date ? `<time datetime="${g.date}" data-local>${esc(fmtDateTime(g.date))}</time>` : 'Date to be announced';
// The first guest with a date gets a featured panel with a Register button.
const [next, ...rest] = lineupGuests[0]?.date ? lineupGuests : [null, ...lineupGuests];
const lineupHtml = lineupGuests.length === 0 ? '' : `
    <section class="wrap section" id="season" aria-labelledby="season-h">
      <div class="section-head"><h2 id="season-h">Season ${esc(lineup.season)} line-up</h2></div>
      ${lineup.intro ? `<p class="lineup-intro">${lineup.intro}</p>` : ''}
${next ? `      <article class="lineup-next">
        <img src="${esc(next.photo)}" alt="${esc(next.name)}" width="112" height="112">
        <div>
          <p class="when">Next up · ${when(next)}</p>
          <h3>${esc(next.topic)}</h3>
          ${who(next)}
        </div>
        ${next.link ? `<a class="btn btn--primary" href="${esc(next.link)}" target="_blank" rel="noopener">Register →</a>` : ''}
      </article>` : ''}
${rest.length ? `      <ul class="lineup">
${rest.map((g) => `        <li>
          <img src="${esc(g.photo)}" alt="${esc(g.name)}" loading="lazy" width="56" height="56">
          <div>
            <p class="when${g.date ? '' : ' tbc'}">${when(g)}</p>
            <h3>${esc(g.topic)}</h3>
            ${who(g)}
            ${g.link ? `<a href="${esc(g.link)}" target="_blank" rel="noopener">Register →</a>` : ''}
          </div>
        </li>`).join('\n')}
      </ul>` : ''}
    </section>`;

const html = (await readFile(TEMPLATE, 'utf8'))
  .replace('{{UPCOMING}}', upcomingHtml)
  .replace('{{LINEUP}}', lineupHtml)
  .replace('{{LATEST}}', latestHtml)
  .replace('{{EPISODES}}', gridHtml);

await mkdir(OUT_DIR, { recursive: true });
await writeFile(new URL('index.html', OUT_DIR), html);
for (const f of STATIC) await copyFile(new URL(f, ROOT), new URL(f, OUT_DIR)).catch(() => {});
for (const d of STATIC_DIRS) await cp(new URL(d + '/', ROOT), new URL(d + '/', OUT_DIR), { recursive: true }).catch(() => {});

console.log(`Built _site/: ${upcoming.length} upcoming, ${lineupGuests.length} in line-up, ${aired.length} aired${latest ? `, latest "${latest.title}"` : ''}`);
