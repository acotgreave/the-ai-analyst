// Builds the site into _site/ from src/template.html + episodes.json.
//
// Every run it:
//   1. Looks for new "The AI Analyst?" videos on YouTube (the playlist, the
//      channel's uploads and its Live tab, which is where scheduled streams
//      show up) and adds any it finds to episodes.json.
//   2. Refreshes every episode's date and status (upcoming / live / aired)
//      from its YouTube page.
//   3. Writes _site/index.html and copies the static files next to it.
//
// No npm install needed: Node 22+ only.
//   node build.mjs              build into _site/
//   node build.mjs --offline    skip YouTube, build from episodes.json as-is

import { readFile, writeFile, mkdir, copyFile } from 'node:fs/promises';

const ROOT = new URL('./', import.meta.url);
const DATA_FILE = new URL('episodes.json', ROOT);
const TEMPLATE = new URL('src/template.html', ROOT);
const OUT_DIR = new URL('_site/', ROOT);
const STATIC = ['CNAME', 'favicon.svg', 'htsd-mark.svg', 'og-image.png', '.nojekyll'];

const PLAYLIST = 'PLTxpUfdl7jdJm2jZ8T7VV0zCTV_ARnch9';
const CHANNEL_HANDLE = '@AndyCotgreave';
const SHOW = /ai analyst/i; // a video belongs to the show if its title says so
const OFFLINE = process.argv.includes('--offline');

const data = JSON.parse(await readFile(DATA_FILE, 'utf8'));
const known = new Map(data.episodes.map((e) => [e.id, e]));
const excluded = new Set(data.exclude ?? []);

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
  if (!res.ok) throw new Error(`${res.status} for ${url}`);
  return res.text();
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

const idsIn = (text) => [...new Set([...text.matchAll(/"videoId":"([\w-]{11})"/g)].map((m) => m[1]))];
const rssIds = (xml) => [...xml.matchAll(/<yt:videoId>([\w-]{11})<\/yt:videoId>/g)].map((m) => m[1]);

async function candidateIds() {
  const sources = [
    get(`https://www.youtube.com/feeds/videos.xml?playlist_id=${PLAYLIST}`).then(rssIds),
    get(`https://www.youtube.com/${CHANNEL_HANDLE}/streams`).then(idsIn),
    get(`https://www.youtube.com/${CHANNEL_HANDLE}/videos`).then(idsIn),
  ];
  const ids = new Set();
  const inPlaylist = new Set();
  const results = await Promise.allSettled(sources);
  results.forEach((r, i) => {
    if (r.status === 'rejected') return console.log(`::warning::Couldn't read a YouTube listing: ${r.reason.message}`);
    r.value.forEach((id) => { ids.add(id); if (i === 0) inPlaylist.add(id); });
  });
  return { ids, inPlaylist };
}

async function videoInfo(id) {
  const html = await get(`https://www.youtube.com/watch?v=${id}&hl=en`);
  const p = embeddedJson(html, 'ytInitialPlayerResponse');
  if (!p?.videoDetails) throw new Error('no video details on page');
  const mf = p.microformat?.playerMicroformatRenderer ?? {};
  const live = mf.liveBroadcastDetails;
  let status = 'aired';
  let date = mf.publishDate;
  if (live) {
    date = live.startTimestamp ?? date;
    if (live.isLiveNow) status = 'live';
    else if (!live.endTimestamp) status = Date.parse(live.startTimestamp) > Date.now() - 3 * 3600e3 ? 'upcoming' : 'aired';
  }
  return {
    title: p.videoDetails.title,
    description: p.videoDetails.shortDescription ?? '',
    date: new Date(date).toISOString(),
    status,
    private: p.playabilityStatus?.status === 'ERROR',
  };
}

// "Make with AI. Make mistakes with AI. ("The AI Analyst?" e9)" → "Make with AI. Make mistakes with AI."
function cleanTitle(t) {
  return t
    .replace(/\s*[(\[]\s*"?The AI Analyst\??"?,?\s*(?:e|ep\.?|episode)\s*\d+\s*[)\]]\s*$/i, '')
    .replace(/\s*(?:[-–|:]\s*)?(?:e|ep\.?|episode)\s*\d+\s*:?\s*"?The AI Analyst\??"?\s*$/i, '')
    .replace(/\s*[-–|:]\s*"?The AI Analyst\??"?,?\s*(?:e|ep\.?|episode)\s*\d+\s*$/i, '')
    .trim();
}
const episodeNumber = (t) => Number(t.match(/\b(?:e|ep\.?|episode)\s*(\d{1,3})\b/i)?.[1]) || null;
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
  const { ids, inPlaylist } = await candidateIds();
  for (const id of known.keys()) ids.add(id);

  for (const id of ids) {
    if (excluded.has(id)) continue;
    let info;
    try {
      info = await videoInfo(id);
    } catch (err) {
      if (known.has(id)) console.log(`::warning::Couldn't refresh ${id} (${err.message}); using saved date`);
      continue;
    }
    const ep = known.get(id);
    if (ep) {
      status.set(id, info.status);
      if (ep.date !== info.date) { ep.date = info.date; changed = true; }
      continue;
    }
    if (info.private || !(SHOW.test(info.title) || inPlaylist.has(id))) continue;

    // A new episode: add it with what YouTube tells us. Edit episodes.json to polish it.
    const added = {
      id,
      number: episodeNumber(info.title),
      title: cleanTitle(info.title),
      guests: [],
      blurb: firstSentences(info.description),
      date: info.date,
      auto: true,
    };
    data.episodes.push(added);
    known.set(id, added);
    status.set(id, info.status);
    changed = true;
    console.log(`+ Added ${added.number ? `episode ${added.number}` : 'bonus video'}: "${added.title}" (${info.status})`);
  }
}

// Anything we couldn't refresh: work out its status from the saved date.
for (const ep of data.episodes) {
  if (!status.has(ep.id)) status.set(ep.id, Date.parse(ep.date) > Date.now() ? 'upcoming' : 'aired');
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
const label = (ep) => (ep.number ? `Episode ${ep.number}` : 'Bonus');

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
// "Latest episode" is the newest numbered episode; bonus videos stay in the list.
const latest = aired.find((e) => e.number) ?? aired[0];
const older = aired.filter((e) => e !== latest);

const upcomingHtml = upcoming.length === 0 ? '' : `
    <section class="wrap section next" aria-labelledby="next-h">
      <div class="section-head"><h2 id="next-h">${status.get(upcoming[0].id) === 'live' ? '<span class="live-dot" aria-hidden="true"></span>Live now' : 'Next episode'}</h2></div>
${upcoming.map((ep) => {
  const live = status.get(ep.id) === 'live';
  return `      <article class="latest">
        ${video(ep, { lazy: false, alt: `${label(ep)} thumbnail: ${ep.title}` })}
        <div>
          <span class="ep-num">${label(ep)}</span>
          <p class="when"><time datetime="${ep.date}" data-local>${esc(fmtDateTime(ep.date))}</time></p>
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
          <div class="row"><span class="ep-num${ep.number ? '' : ' ep-num--bonus'}">${label(ep)}</span><span class="ep-date">${fmtDate(ep.date)}</span></div>
          <h3>${esc(ep.title)}</h3>
          ${guestsLine(ep)}
          <p class="desc">${esc(ep.blurb)}</p>
        </li>`).join('\n');

const html = (await readFile(TEMPLATE, 'utf8'))
  .replace('{{UPCOMING}}', upcomingHtml)
  .replace('{{LATEST}}', latestHtml)
  .replace('{{EPISODES}}', gridHtml);

await mkdir(OUT_DIR, { recursive: true });
await writeFile(new URL('index.html', OUT_DIR), html);
for (const f of STATIC) await copyFile(new URL(f, ROOT), new URL(f, OUT_DIR)).catch(() => {});

console.log(`Built _site/: ${upcoming.length} upcoming, ${aired.length} aired${latest ? `, latest "${latest.title}"` : ''}`);
