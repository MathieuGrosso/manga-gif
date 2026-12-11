# Manga GIF

Drop a photo, get a short looping manga GIF. The app looks at the person, picks the manga character and
signature power that suit them, draws a manga portrait that stays recognisable, then animates the technique.

Runs as a Cloudflare Worker. Claude picks the character and writes the prompts; Higgsfield (through its MCP
server) draws the portrait and the GIF.

## How it works

1. The browser shrinks the photo and posts it to `POST /api/jobs`.
2. The Worker asks a vision model (Workers AI, or Claude when a key is set) for `{manga, character, technique, why, portrait prompt, GIF prompt}`.
3. The browser polls `GET /api/jobs/:id`. Each poll moves the job one step: upload the photo to Higgsfield,
   wait for the portrait, start the GIF, wait for the GIF. State lives in KV.
4. `/jobs/:id/portrait.png` and `/jobs/:id/result.gif` proxy the results.

The Worker talks to `https://mcp.higgsfield.ai/mcp` as an MCP client. The owner signs in to Higgsfield once
(`/admin/connect`, OAuth with PKCE); the refresh token is stored in KV.

## Deploy your own

```bash
npm install
npx wrangler kv namespace create manga-gif   # put the id in wrangler.jsonc
npx wrangler deploy
```

Then open the page and click **Connecter Higgsfield** once. That is the whole setup.

Optional:

- `npx wrangler secret put ANTHROPIC_API_KEY`: Claude picks the character instead of the Workers AI vision
  model (better picks, a few cents per GIF).
- `npx wrangler secret put ACCESS_CODE`: the page asks for this code before generating, and replacing the
  linked Higgsfield account requires it.
- `MAX_PER_DAY` in `wrangler.jsonc` caps generations per day.

While the GIF renders, the page offers two small games: guess which character was picked, and catch the sparks.

## Run it on your own machine instead

`npm run local` starts a small server on `http://localhost:4747` that drives the Claude Code CLI and its
Higgsfield connector, with no API key. It needs `claude` and `ffmpeg` installed.
