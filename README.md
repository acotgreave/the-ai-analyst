# The AI Analyst? — home page

Static site for **https://aianalyst.howtospeakdata.com**, built and deployed by GitHub Actions to GitHub Pages.

## It updates itself

Every hour, `.github/workflows/deploy.yml` runs `node build.mjs`, which:

- **Finds new episodes.** Any video on YouTube (@AndyCotgreave uploads, the Live tab, or the AI Analyst playlist) whose title contains "AI Analyst" is added to `episodes.json`. The episode number comes from the title ("e10", "Episode 10"); with no number it's shown as a "Bonus".
- **Shows what's coming.** A scheduled YouTube livestream appears as **Next episode**, with its start time in the visitor's own time zone and a "Set a reminder" button. While it's live it says **Live now**. Once it's over it becomes **Latest episode**.

So the only thing you need to do for a new episode is schedule it on YouTube with "AI Analyst" in the title.

## Polishing an episode (optional)

Auto-added episodes get YouTube's title and the first sentence of its description, but no guest line. To tidy one up, edit its entry in `episodes.json`:

```json
{
  "id": "aMdYwUuIvX8",
  "number": 10,
  "title": "Data analytics in 2027: what's in store?",
  "guests": [{ "name": "Kirk Munroe", "role": "CEO, Paint With Data" }],
  "blurb": "One or two sentences about the episode.",
  "date": "2026-12-03T16:00:00.000Z"
}
```

Delete `"auto": true` once you've edited it (it's only a marker). The build keeps your text and only refreshes `date` from YouTube.

To hide a video that matched by mistake, add its ID to `"exclude"` at the top of `episodes.json`.

## Running it locally

```bash
node build.mjs
python -m http.server 8765 --directory _site
```

`node build.mjs --offline` builds from `episodes.json` without contacting YouTube.

## Files

- `src/template.html` — the page. `{{UPCOMING}}`, `{{LATEST}}` and `{{EPISODES}}` are filled in by the build.
- `episodes.json` — every episode, newest first.
- `CNAME` — the custom domain. Don't delete it.
- `og-image.png` — the social share card (1200×630).
- `htsd-mark.svg`, `favicon.svg` — How To Speak Data mark.
