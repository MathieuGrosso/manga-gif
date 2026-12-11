import Anthropic from "@anthropic-ai/sdk"
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod"
import { z } from "zod"

const MCP_URL = "https://mcp.higgsfield.ai/mcp"
const OAUTH_METADATA_URL = "https://mcp.higgsfield.ai/.well-known/oauth-authorization-server"
const OAUTH_SCOPE = "openid email offline_access"
const MAX_PHOTO_BYTES = 4 * 1024 * 1024
const JOB_TTL_SECONDS = 30 * 24 * 3600
const MIME = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" }

const Choice = z.object({
  manga: z.string(),
  personnage: z.string(),
  technique: z.string(),
  pourquoi: z.string(),
  portrait_prompt: z.string(),
  gif_prompt: z.string(),
  leurres: z.array(z.object({ personnage: z.string(), manga: z.string() })).default([]),
})

const VISION_MODEL = "@cf/google/gemma-4-26b-a4b-it"
const CHOICE_JSON_SCHEMA = {
  type: "object",
  properties: {
    manga: { type: "string" },
    personnage: { type: "string" },
    technique: { type: "string" },
    pourquoi: { type: "string" },
    portrait_prompt: { type: "string" },
    gif_prompt: { type: "string" },
    leurres: {
      type: "array",
      items: {
        type: "object",
        properties: { personnage: { type: "string" }, manga: { type: "string" } },
        required: ["personnage", "manga"],
      },
    },
  },
  required: ["manga", "personnage", "technique", "pourquoi", "portrait_prompt", "gif_prompt", "leurres"],
}

const CHOOSER_PROMPT = `You design a short looping manga GIF from a photo of a person.

1. Look at the photo. Note the person's real visible traits: hair colour, length and texture, eye colour, eyebrows, face shape, skin tone, facial hair, glasses, jewellery, headwear. Never guess who they are. Use "they" unless the photo makes it obvious.
2. Choose ONE manga or anime character and ONE signature power or technique that fits this person: look, build, expression, outfit, accessories, vibe. Any well-known manga is allowed (shonen, seinen, classics, recent hits). Be inventive and specific, avoid the most famous default pick. The technique must read well in a 2 second head-and-shoulders loop (hands, energy, an object, light on the face).
3. Fill the fields:
- manga, personnage, technique: in French, short.
- pourquoi: one short French sentence on why it fits this person.
- leurres: exactly 2 OTHER characters (personnage, manga) from other mangas that could plausibly have been picked for this person. They are decoys for a guessing game, so make them credible.
- portrait_prompt: in English, this template completed:
"Manga / TV anime portrait of the person in the attached photo. They must be clearly recognizable: keep their real <hair> (NOT the character's hair), their real <eye colour> eyes (NOT the character's eyes), eyebrows, face shape, skin tone and <distinctive details>. Soft shonen TV-anime drawing style, normal head proportions (not chibi), simple rounded manga features, medium round eyes, simple small nose, flat cel colours with a single shadow tone, thin clean ink lines, no blush marks. Do NOT make them more handsome, more chiselled or more realistic. Expression: serious and focused, calm confident look straight at the camera, mouth closed with a very slight determined smirk. Costume only inspired by the character: <their signature clothes and accessories, described generically, without naming the character or the manga>. Head and shoulders, face centred, plain warm cream background, no text, no border."
- gif_prompt: in English, this template completed:
"Looping animated GIF of exactly this manga character, same drawing style, same framing, same solid opaque warm cream background on every frame edge to edge (no white, no transparency). They keep exactly the same face, hair, <distinctive details> and costume as the reference in every frame, serious focused expression, mouth closed. IMPORTANT: the hair keeps exactly the same length, volume and silhouette on every frame; only the tips sway very slightly. Clothes stay the same size. Animation: <the technique described gesture by gesture, without naming the character or the manga: hand position, colours and shape of the energy or object, light cast on the face>; then the effect shrinks and fades and they return to the starting pose. Flat cel colours, clean ink lines, smooth loop, face consistent across frames, no text, no border."`

class HttpError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  })

const b64url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
const randomId = (n) => [...crypto.getRandomValues(new Uint8Array(n))].map((b) => b.toString(16).padStart(2, "0")).join("")

function toBase64(buffer) {
  const bytes = new Uint8Array(buffer)
  let out = ""
  for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(out)
}

function sameCode(a, b) {
  if (!a || !b || a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

// ---------- Higgsfield OAuth ----------

async function oauthMetadata() {
  const res = await fetch(OAUTH_METADATA_URL)
  if (!res.ok) throw new HttpError(502, "Higgsfield ne répond pas (configuration OAuth).")
  return res.json()
}

async function oauthClient(env, meta, redirectUri) {
  const saved = await env.KV.get("oauth:client", "json")
  if (saved?.redirectUri === redirectUri) return saved.clientId
  const res = await fetch(meta.registration_endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "Manga GIF",
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      scope: OAUTH_SCOPE,
    }),
  })
  if (!res.ok) throw new HttpError(502, `Enregistrement refusé par Higgsfield (${res.status}).`)
  const { client_id: clientId } = await res.json()
  await env.KV.put("oauth:client", JSON.stringify({ clientId, redirectUri }))
  return clientId
}

async function startConnect(env, url) {
  const meta = await oauthMetadata()
  const redirectUri = `${url.origin}/admin/callback`
  const clientId = await oauthClient(env, meta, redirectUri)
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)))
  const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)))
  const state = randomId(16)
  await env.KV.put(`oauth:state:${state}`, JSON.stringify({ verifier, redirectUri, clientId }), { expirationTtl: 600 })
  const auth = new URL(meta.authorization_endpoint)
  auth.search = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    scope: OAUTH_SCOPE,
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: MCP_URL,
  }).toString()
  return Response.redirect(auth.toString(), 302)
}

async function tokenRequest(meta, params) {
  const res = await fetch(meta.token_endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams(params),
  })
  if (!res.ok) throw new HttpError(502, `Higgsfield a refusé la connexion (${res.status}).`)
  return res.json()
}

async function saveTokens(env, clientId, tokens, previousRefresh) {
  await env.KV.put(
    "oauth:tokens",
    JSON.stringify({
      clientId,
      access: tokens.access_token,
      refresh: tokens.refresh_token || previousRefresh,
      expiresAt: Date.now() + (tokens.expires_in || 3600) * 1000,
    }),
  )
}

async function finishConnect(env, url) {
  const state = url.searchParams.get("state") || ""
  const saved = await env.KV.get(`oauth:state:${state}`, "json")
  const code = url.searchParams.get("code")
  if (!saved || !code) throw new HttpError(400, "Connexion expirée, recommence depuis la page.")
  await env.KV.delete(`oauth:state:${state}`)
  const tokens = await tokenRequest(await oauthMetadata(), {
    grant_type: "authorization_code",
    code,
    redirect_uri: saved.redirectUri,
    client_id: saved.clientId,
    code_verifier: saved.verifier,
    resource: MCP_URL,
  })
  await saveTokens(env, saved.clientId, tokens)
  return Response.redirect(`${url.origin}/#connecte`, 302)
}

async function accessToken(env, forceRefresh = false) {
  const t = await env.KV.get("oauth:tokens", "json")
  if (!t) throw new HttpError(503, "L'app n'est pas encore reliée à Higgsfield.")
  if (!forceRefresh && t.expiresAt - Date.now() > 60_000) return t.access
  if (!t.refresh) throw new HttpError(503, "La connexion Higgsfield a expiré, il faut la refaire.")
  const tokens = await tokenRequest(await oauthMetadata(), {
    grant_type: "refresh_token",
    refresh_token: t.refresh,
    client_id: t.clientId,
    resource: MCP_URL,
  })
  await saveTokens(env, t.clientId, tokens, t.refresh)
  return tokens.access_token
}

// ---------- Higgsfield MCP client ----------

class Higgsfield {
  constructor(env) {
    this.env = env
    this.nextId = 1
  }

  async post(body) {
    const headers = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${this.token}`,
    }
    if (this.session) headers["Mcp-Session-Id"] = this.session
    if (this.protocol) headers["MCP-Protocol-Version"] = this.protocol
    return fetch(MCP_URL, { method: "POST", headers, body: JSON.stringify(body) })
  }

  async rpc(method, params) {
    const id = this.nextId++
    const res = await this.post({ jsonrpc: "2.0", id, method, params })
    if (res.status === 401) throw new HttpError(401, "unauthorized")
    if (!res.ok) throw new HttpError(502, `Higgsfield a répondu ${res.status}.`)
    this.session = res.headers.get("Mcp-Session-Id") || this.session
    const text = await res.text()
    let message
    if ((res.headers.get("Content-Type") || "").includes("text/event-stream")) {
      for (const line of text.split("\n")) {
        if (!line.startsWith("data:")) continue
        const parsed = JSON.parse(line.slice(5))
        if (parsed.id === id) message = parsed
      }
    } else {
      message = JSON.parse(text)
    }
    if (!message) throw new HttpError(502, "Réponse Higgsfield illisible.")
    if (message.error) throw new HttpError(502, message.error.message || "Erreur Higgsfield.")
    return message.result
  }

  async open(forceRefresh = false) {
    this.token = await accessToken(this.env, forceRefresh)
    this.session = null
    this.protocol = null
    const init = await this.rpc("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "manga-gif", version: "1.0.0" },
    })
    this.protocol = init.protocolVersion
    await this.post({ jsonrpc: "2.0", method: "notifications/initialized" })
  }

  async call(name, args) {
    if (!this.token) {
      try {
        await this.open()
      } catch (e) {
        if (e.status !== 401) throw e
        await this.open(true)
      }
    }
    const result = await this.rpc("tools/call", { name, arguments: args })
    const text = (result.content || []).find((c) => c.type === "text")?.text || ""
    if (result.isError) throw new HttpError(502, text.slice(0, 300) || `Higgsfield a refusé ${name}.`)
    if (result.structuredContent) return result.structuredContent
    try {
      return JSON.parse(text)
    } catch {
      throw new HttpError(502, text.slice(0, 300) || "Réponse Higgsfield illisible.")
    }
  }

  async generate(params) {
    const out = await this.call("generate_image_batch", {
      context: "Turning a portrait photo into a short manga-style animated GIF.",
      requests: [{ index: 0, params }],
    })
    const job = out.jobs?.[0]
    if (!job?.job_id) throw new HttpError(502, "Higgsfield n'a pas lancé la génération.")
    return job.job_id
  }

  async wait(jobId) {
    const out = await this.call("jobs_wait", { jobs: [{ index: 0, job_id: jobId }], timeout_seconds: 10 })
    return out.jobs?.[0] || { status: "pending" }
  }
}

// ---------- Jobs ----------

const jobKey = (id) => `job:${id}`
const saveJob = (env, job) => env.KV.put(jobKey(job.id), JSON.stringify(job), { expirationTtl: JOB_TTL_SECONDS })

async function chooseWithClaude(env, photo, mime, seed) {
  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY })
  const response = await client.messages.parse({
    model: "claude-opus-5-5",
    max_tokens: 16000,
    system: CHOOSER_PROMPT,
    messages: [
      {
        role: "user",
        content: [
          { type: "image", source: { type: "base64", media_type: mime, data: toBase64(photo) } },
          { type: "text", text: seed },
        ],
      },
    ],
    output_config: { effort: "low", format: zodOutputFormat(Choice) },
  })
  return response.stop_reason === "refusal" ? null : response.parsed_output
}

async function chooseWithWorkersAi(env, photo, mime, seed) {
  const out = await env.AI.run(env.VISION_MODEL || VISION_MODEL, {
    messages: [
      { role: "system", content: CHOOSER_PROMPT },
      {
        role: "user",
        content: [
          { type: "text", text: `${seed} Answer with the JSON object only.` },
          { type: "image_url", image_url: { url: `data:${mime};base64,${toBase64(photo)}` } },
        ],
      },
    ],
    response_format: { type: "json_schema", json_schema: CHOICE_JSON_SCHEMA },
    max_tokens: 4000,
    temperature: 0.9,
  })
  const raw = out?.response ?? out?.choices?.[0]?.message?.content ?? out
  const value = typeof raw === "string" ? JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1)) : raw
  const parsed = Choice.safeParse(value)
  if (!parsed.success) console.error("chooser output rejected", JSON.stringify(out).slice(0, 1500))
  return parsed.success ? parsed.data : null
}

const QUIZ_LABELS = { vibe: "temperament", arme: "favourite way to fight", univers: "favourite kind of world" }

function modeBrief(request) {
  const mode = request.headers.get("X-Mode")
  if (mode === "mashup") {
    return "MASHUP MODE: cross two different mangas. Take the costume from one character and the signature technique from a character of ANOTHER manga. Set personnage to 'A × B' and manga to 'Manga A × Manga B'; the prompts must describe both clearly."
  }
  if (mode === "quiz") {
    let answers = {}
    try {
      answers = JSON.parse(decodeURIComponent(request.headers.get("X-Quiz") || "{}"))
    } catch {}
    const lines = Object.entries(QUIZ_LABELS)
      .filter(([key]) => typeof answers[key] === "string")
      .map(([key, label]) => `${label}: ${answers[key].slice(0, 40)}`)
    if (lines.length) return `QUIZ MODE: the person answered a quiz (${lines.join("; ")}). Pick the character that fits these answers first, their looks second, and mention the answers in pourquoi.`
  }
  return ""
}

async function chooseTechnique(env, photo, mime, request) {
  const seed = `Variety seed: ${crypto.getRandomValues(new Uint32Array(1))[0] % 100000}. ${modeBrief(request)}`
  const run = env.ANTHROPIC_API_KEY ? chooseWithClaude : chooseWithWorkersAi
  let choice = null
  for (let attempt = 0; attempt < 2 && !choice; attempt++) {
    try {
      choice = await run(env, photo, mime, seed)
    } catch (e) {
      console.error("chooser failed", e?.message || e)
    }
  }
  if (!choice) throw new HttpError(422, "Impossible de lire cette photo. Essaie avec un portrait net, de face.")
  choice.leurres = choice.leurres.slice(0, 2)
  return choice
}

function shuffled(list) {
  const out = [...list]
  for (let i = out.length - 1; i > 0; i--) {
    const j = crypto.getRandomValues(new Uint32Array(1))[0] % (i + 1)
    ;[out[i], out[j]] = [out[j], out[i]]
  }
  return out
}

async function underDailyCap(env) {
  const cap = Number(env.MAX_PER_DAY || 40)
  const key = `count:${new Date().toISOString().slice(0, 10)}`
  const used = Number((await env.KV.get(key)) || 0)
  if (used >= cap) return false
  await env.KV.put(key, String(used + 1), { expirationTtl: 2 * 24 * 3600 })
  return true
}

async function createJob(env, request) {
  const mime = (request.headers.get("Content-Type") || "").split(";")[0]
  if (!MIME[mime]) throw new HttpError(415, "Envoie une photo JPEG, PNG ou WebP.")
  const photo = await request.arrayBuffer()
  if (photo.byteLength > MAX_PHOTO_BYTES) throw new HttpError(413, "Photo trop lourde.")
  if (!(await env.KV.get("oauth:tokens"))) throw new HttpError(503, "L'app n'est pas encore reliée à Higgsfield.")
  if (!(await underDailyCap(env))) throw new HttpError(429, "Limite du jour atteinte, reviens demain.")

  const choice = await chooseTechnique(env, photo, mime, request)
  const job = {
    id: randomId(6),
    state: "running",
    stage: "upload",
    startedAt: Date.now(),
    mime,
    choice: { manga: choice.manga, personnage: choice.personnage, technique: choice.technique, pourquoi: choice.pourquoi },
    options: shuffled([choice, ...choice.leurres].map((c) => `${c.personnage} · ${c.manga}`)),
    answer: `${choice.personnage} · ${choice.manga}`,
    portraitPrompt: choice.portrait_prompt,
    gifPrompt: choice.gif_prompt,
  }
  await env.KV.put(`photo:${job.id}`, photo, { expirationTtl: 3600 })
  await saveJob(env, job)
  return job
}

async function advance(env, job) {
  const hf = new Higgsfield(env)

  if (job.stage === "upload") {
    const photo = await env.KV.get(`photo:${job.id}`, "arrayBuffer")
    if (!photo) throw new HttpError(410, "La photo a expiré, relance.")
    const { uploads } = await hf.call("media_upload", { filename: `photo.${MIME[job.mime]}`, content_type: job.mime })
    const put = await fetch(uploads[0].upload_url, { method: "PUT", headers: { "Content-Type": job.mime }, body: photo })
    if (!put.ok) throw new HttpError(502, "L'envoi de la photo à Higgsfield a échoué.")
    await hf.call("media_confirm", { type: "image", media_id: uploads[0].media_id })
    job.portraitJob = await hf.generate({
      model: "auto",
      aspect_ratio: "1:1",
      prompt: job.portraitPrompt,
      medias: [{ value: uploads[0].media_id, role: "image_references" }],
    })
    job.stage = "portrait"
    await env.KV.delete(`photo:${job.id}`)
    return
  }

  const current = job.stage === "portrait" ? job.portraitJob : job.gifJob
  const result = await hf.wait(current)
  if (["failed", "nsfw", "ip_detected", "canceled"].includes(result.status)) {
    throw new HttpError(502, result.error || "Higgsfield a refusé cette génération. Relance pour un autre pouvoir.")
  }
  if (result.status !== "completed") return

  if (job.stage === "portrait") {
    job.portraitUrl = result.result_url
    job.gifJob = await hf.generate({
      model: "gpt_image_2_6",
      output_format: "gif",
      size: "512x512",
      frame_count: 20,
      frame_duration_ms: 110,
      aspect_ratio: "1:1",
      prompt: job.gifPrompt,
      medias: [{ value: job.portraitJob, role: "image_references" }],
    })
    job.stage = "gif"
  } else {
    job.gifUrl = result.result_url
    job.stage = "done"
    job.state = "done"
    job.finishedAt = Date.now()
  }
}

function publicStatus(job) {
  const step = { upload: "portrait", portrait: "portrait", gif: "gif", done: "done" }[job.stage]
  return {
    id: job.id,
    state: job.state,
    step,
    choice: job.choice,
    options: job.options || null,
    answer: job.answer || null,
    portrait: job.portraitUrl ? `/jobs/${job.id}/portrait.png` : null,
    gif: job.gifUrl ? `/jobs/${job.id}/result.gif` : null,
    error: job.error || null,
    seconds: Math.round(((job.finishedAt || Date.now()) - job.startedAt) / 1000),
  }
}

async function pollJob(env, id) {
  const job = await env.KV.get(jobKey(id), "json")
  if (!job) throw new HttpError(404, "Génération introuvable.")
  if (job.state !== "running") return publicStatus(job)
  try {
    await advance(env, job)
  } catch (e) {
    job.state = "error"
    job.error = e instanceof HttpError && e.status !== 401 ? e.message : "La génération a échoué, relance."
    job.finishedAt = Date.now()
  }
  await saveJob(env, job)
  return publicStatus(job)
}

async function serveMedia(env, id, kind, download) {
  const job = await env.KV.get(jobKey(id), "json")
  const source = kind === "result.gif" ? job?.gifUrl : job?.portraitUrl
  if (!source) return json({ error: "Fichier introuvable." }, 404)
  const upstream = await fetch(source)
  if (!upstream.ok) return json({ error: "Ce fichier n'est plus disponible." }, 410)
  const headers = {
    "Content-Type": kind === "result.gif" ? "image/gif" : "image/png",
    "Cache-Control": "public, max-age=86400",
  }
  if (download) headers["Content-Disposition"] = `attachment; filename="manga-${id}.gif"`
  return new Response(upstream.body, { headers })
}

// ---------- Router ----------

async function route(request, env) {
  const url = new URL(request.url)
  const { pathname } = url
  const code = env.ACCESS_CODE

  if (pathname === "/api/config") {
    return json({ needsCode: Boolean(code), connected: Boolean(await env.KV.get("oauth:tokens")) })
  }

  if (pathname === "/admin/connect") {
    // First connection is open; replacing an existing one needs the access code.
    if (await env.KV.get("oauth:tokens")) {
      if (!code) throw new HttpError(403, "Déjà relié à Higgsfield. Configure ACCESS_CODE pour changer de compte.")
      if (!sameCode(url.searchParams.get("code") || "", code)) throw new HttpError(401, "Code d'accès incorrect.")
    }
    return startConnect(env, url)
  }
  if (pathname === "/admin/callback") return finishConnect(env, url)

  if (pathname === "/api/jobs" && request.method === "POST") {
    if (code && !sameCode(request.headers.get("X-Access-Code") || "", code)) throw new HttpError(401, "Code d'accès incorrect.")
    return json(publicStatus(await createJob(env, request)), 201)
  }

  const poll = pathname.match(/^\/api\/jobs\/([a-f0-9]{12})$/)
  if (poll && request.method === "GET") return json(await pollJob(env, poll[1]))

  const media = pathname.match(/^\/jobs\/([a-f0-9]{12})\/(portrait\.png|result\.gif)$/)
  if (media && request.method === "GET") return serveMedia(env, media[1], media[2], url.searchParams.has("dl"))

  return env.ASSETS.fetch(request)
}

export default {
  async fetch(request, env) {
    try {
      return await route(request, env)
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.message }, e.status)
      console.error(e)
      return json({ error: "Erreur interne." }, 500)
    }
  },
}
