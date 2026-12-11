# Manga GIF

Drop a photo, get a short looping manga GIF. The app looks at the person, picks the manga character and
signature power that suit them, draws a manga portrait that stays recognisable, then animates the technique.

Runs as a Cloudflare Worker. Claude picks the character and writes the prompts; Higgsfield (through its MCP
server) draws the portrait and the GIF.

## How it works

1. The browser shrinks the photo and posts it to `POST /api/jobs`.
2. The Worker asks Claude for `{manga, character, technique, why, portrait prompt, GIF prompt}`.
3. The browser polls `GET /api/jobs/:id`. Each poll moves the job one step: upload the photo to Higgsfield,
   wait for the portrait, start the GIF, wait for the GIF. State lives in KV.
4. `/jobs/:id/portrait.png` and `/jobs/:id/result.gif` proxy the results.

The Worker talks to `https://mcp.higgsfield.ai/mcp` as an MCP client. The owner signs in to Higgsfield once
(`/admin/connect`, OAuth with PKCE); the refresh token is stored in KV.

## Deploy your own

```bash
npm install
npx wrangler kv namespace create manga-gif   # put the id in wrangler.jsonc
npx wrangler secret put ANTHROPIC_API_KEY
npx wrangler secret put ACCESS_CODE          # shared code the page asks for
npx wrangler deploy
```

Then open `https://<your-worker>/admin/connect?code=<ACCESS_CODE>` once and sign in to Higgsfield.

Settings in `wrangler.jsonc`: `MAX_PER_DAY` caps generations per day; `PUBLIC: "true"` removes the access code
on the page (anyone with the link then spends your credits).

## Run it on your own machine instead

`npm run local` starts a small server on `http://localhost:4747` that drives the Claude Code CLI and its
Higgsfield connector, with no API key. It needs `claude` and `ffmpeg` installed.
