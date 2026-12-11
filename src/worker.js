import Anthropic from "@anthropic-ai/sdk"
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod"
import { z } from "zod"
import { DurableObject } from "cloudflare:workers"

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

async function chooseTechnique(env, photo, mime, brief) {
  const seed = `Variety seed: ${crypto.getRandomValues(new Uint32Array(1))[0] % 100000}. ${brief}`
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

// One instance per counter name; a Durable Object runs one call at a time, so the cap cannot be raced.
export class DailyCounter extends DurableObject {
  async take(cap) {
    const day = new Date().toISOString().slice(0, 10)
    const saved = await this.ctx.storage.get("count")
    const count = saved?.day === day ? saved : { day, used: 0 }
    if (count.used >= cap) return false
    count.used += 1
    await this.ctx.storage.put("count", count)
    return true
  }

  async spend(cap) {
    const used = (await this.ctx.storage.get("total")) || 0
    if (used >= cap) return false
    await this.ctx.storage.put("total", used + 1)
    return true
  }

  async refund() {
    const used = (await this.ctx.storage.get("total")) || 0
    if (used > 0) await this.ctx.storage.put("total", used - 1)
  }

  async total() {
    return (await this.ctx.storage.get("total")) || 0
  }
}

// ---------- Invitation codes ----------

const INVITE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"
const inviteStub = (env, code) => env.COUNTER.get(env.COUNTER.idFromName(`invite:${code}`))

function requireOwner(env, request) {
  if (!env.ACCESS_CODE) throw new HttpError(503, "Pose d'abord ACCESS_CODE : c'est le code propriétaire qui gère les invitations.")
  if (!sameCode(request.headers.get("X-Access-Code") || "", env.ACCESS_CODE)) throw new HttpError(401, "Code propriétaire incorrect.")
}

async function createInvite(env, request) {
  const body = await request.json().catch(() => ({}))
  const uses = Math.min(100, Math.max(1, Math.round(Number(body.uses) || 3)))
  const code = [...crypto.getRandomValues(new Uint8Array(8))].map((b) => INVITE_ALPHABET[b % INVITE_ALPHABET.length]).join("")
  const invite = { code, label: String(body.label || "").slice(0, 60), uses, createdAt: Date.now() }
  await env.KV.put(`invite:${code}`, JSON.stringify(invite))
  return { ...invite, used: 0 }
}

async function listInvites(env) {
  const { keys } = await env.KV.list({ prefix: "invite:", limit: 200 })
  const invites = await Promise.all(keys.map((k) => env.KV.get(k.name, "json")))
  return Promise.all(invites.filter(Boolean).map(async (i) => ({ ...i, used: await inviteStub(env, i.code).total() })))
}

// Returns a refund callback: a generation that fails before starting gives the use back.
async function takeAccess(env, token) {
  const none = async () => {}
  if (!env.ACCESS_CODE || sameCode(token, env.ACCESS_CODE)) return none
  const code = token.trim().toUpperCase()
  const invite = /^[A-Z0-9]{8}$/.test(code) ? await env.KV.get(`invite:${code}`, "json") : null
  if (!invite) throw new HttpError(401, "Code d'accès incorrect.")
  if (!(await inviteStub(env, code).spend(invite.uses))) throw new HttpError(401, "Ce code d'invitation est épuisé.")
  return () => inviteStub(env, code).refund()
}

// ---------- Stored media (R2 when bound, KV otherwise) ----------

const mediaKey = (id, kind) => `media/${id}/${kind}`

async function keepMedia(env, id, kind, sourceUrl) {
  const res = await fetch(sourceUrl)
  if (!res.ok) return false
  const bytes = await res.arrayBuffer()
  if (env.GIFS) await env.GIFS.put(mediaKey(id, kind), bytes)
  else await env.KV.put(mediaKey(id, kind), bytes)
  return true
}

async function readMedia(env, id, kind) {
  if (env.GIFS) return (await env.GIFS.get(mediaKey(id, kind)))?.body || null
  return env.KV.get(mediaKey(id, kind), "stream")
}

function takeSlot(env, name, cap) {
  return env.COUNTER.get(env.COUNTER.idFromName(name)).take(cap)
}

async function underDailyCap(env, ip) {
  if (!(await takeSlot(env, `ip:${ip}`, Number(env.MAX_PER_IP_PER_DAY || 5)))) return false
  return takeSlot(env, "all", Number(env.MAX_PER_DAY || 40))
}

function authorOf(request) {
  try {
    return decodeURIComponent(request.headers.get("X-Author") || "").replace(/\s+/g, " ").trim().slice(0, 40)
  } catch {
    return ""
  }
}

const MAX_REROLLS = 3

const picked = (choice) => ({
  choice: { manga: choice.manga, personnage: choice.personnage, technique: choice.technique, pourquoi: choice.pourquoi },
  options: shuffled([choice, ...choice.leurres].map((c) => `${c.personnage} · ${c.manga}`)),
  answer: `${choice.personnage} · ${choice.manga}`,
  portraitPrompt: choice.portrait_prompt,
  gifPrompt: choice.gif_prompt,
})

async function ownedProposal(env, id, request) {
  const job = await env.KV.get(jobKey(id), "json")
  if (!job) throw new HttpError(404, "Génération introuvable.")
  if (!job.ownerKey || !sameCode(request.headers.get("X-Owner-Key") || "", job.ownerKey)) throw new HttpError(403, "Ce GIF n'est pas le tien.")
  if (job.stage !== "proposal") throw new HttpError(409, "Le rendu est déjà lancé.")
  return job
}

async function confirmJob(env, id, request) {
  const job = await ownedProposal(env, id, request)
  job.stage = "upload"
  job.startedAt = Date.now()
  await saveJob(env, job)
  return publicStatus(job)
}

async function rerollJob(env, id, request) {
  const job = await ownedProposal(env, id, request)
  if (!job.rerollsLeft) throw new HttpError(429, "Plus de tirage pour cette photo : lance le GIF ou change de photo.")
  const photo = await env.KV.get(`photo:${job.id}`, "arrayBuffer")
  if (!photo) throw new HttpError(410, "La photo a expiré, redépose-la.")
  job.seen = [...(job.seen || []), job.answer]
  const brief = `${job.brief || ""} Already proposed and refused, pick someone clearly different: ${job.seen.join("; ")}.`
  Object.assign(job, picked(await chooseTechnique(env, photo, job.mime, brief)))
  job.rerollsLeft -= 1
  await saveJob(env, job)
  return publicStatus(job)
}

async function createJob(env, request, ip) {
  const mime = (request.headers.get("Content-Type") || "").split(";")[0]
  if (!MIME[mime]) throw new HttpError(415, "Envoie une photo JPEG, PNG ou WebP.")
  const photo = await request.arrayBuffer()
  if (photo.byteLength > MAX_PHOTO_BYTES) throw new HttpError(413, "Photo trop lourde.")
  if (!(await env.KV.get("oauth:tokens"))) throw new HttpError(503, "L'app n'est pas encore reliée à Higgsfield.")
  if (!(await underDailyCap(env, ip))) throw new HttpError(429, "Limite du jour atteinte, reviens demain.")

  const brief = modeBrief(request)
  const choice = await chooseTechnique(env, photo, mime, brief)
  const job = {
    id: randomId(6),
    state: "running",
    // The render is what spends credits: a person gets to accept or redraw the pick first.
    stage: request.headers.get("X-Auto") === "1" ? "upload" : "proposal",
    brief,
    rerollsLeft: MAX_REROLLS,
    startedAt: Date.now(),
    mime,
    ownerKey: randomId(16),
    author: authorOf(request),
    shared: false,
    ...picked(choice),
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
    job.portraitStored = await keepMedia(env, job.id, "portrait.png", result.result_url).catch(() => false)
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
    job.gifStored = await keepMedia(env, job.id, "result.gif", result.result_url).catch(() => false)
    job.stage = "done"
    job.state = "done"
    job.finishedAt = Date.now()
  }
}

function publicStatus(job) {
  const step = { proposal: "choix", upload: "portrait", portrait: "portrait", gif: "gif", done: "done" }[job.stage]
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
    shared: Boolean(job.shared),
    gallery: Boolean(job.galleryKey),
    author: job.author || "",
    rerollsLeft: job.rerollsLeft || 0,
    seconds: Math.round(((job.finishedAt || Date.now()) - job.startedAt) / 1000),
  }
}

async function pollJob(env, id) {
  const job = await env.KV.get(jobKey(id), "json")
  if (!job) throw new HttpError(404, "Génération introuvable.")
  if (job.state !== "running" || job.stage === "proposal") return publicStatus(job)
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

// Jobs made before owner keys existed stay readable by id.
function canSee(job, key) {
  return !job.ownerKey || job.shared || sameCode(key || "", job.ownerKey)
}

async function serveMedia(env, id, kind, url) {
  const job = await env.KV.get(jobKey(id), "json")
  const source = kind === "result.gif" ? job?.gifUrl : job?.portraitUrl
  if (!source || !canSee(job, url.searchParams.get("k"))) return json({ error: "Fichier introuvable." }, 404)
  const stored = (kind === "result.gif" ? job.gifStored : job.portraitStored) ? await readMedia(env, id, kind) : null
  const upstream = stored ? null : await fetch(source)
  if (upstream && !upstream.ok) return json({ error: "Ce fichier n'est plus disponible." }, 410)
  const headers = {
    "Content-Type": kind === "result.gif" ? "image/gif" : "image/png",
    "Cache-Control": job.shared ? "public, max-age=300" : "private, max-age=86400",
  }
  if (url.searchParams.has("dl")) headers["Content-Disposition"] = `attachment; filename="manga-${id}.gif"`
  return new Response(stored || upstream.body, { headers })
}

async function setShared(env, id, request) {
  const job = await env.KV.get(jobKey(id), "json")
  if (!job) throw new HttpError(404, "Génération introuvable.")
  if (!job.ownerKey || !sameCode(request.headers.get("X-Owner-Key") || "", job.ownerKey)) {
    throw new HttpError(403, "Seul l'appareil qui a créé ce GIF peut gérer son partage.")
  }
  if (job.state !== "done") throw new HttpError(409, "Le GIF n'est pas encore prêt.")
  const body = await request.json().catch(() => ({}))
  job.shared = body.shared === true
  const wantsGallery = job.shared && body.gallery === true
  if (job.galleryKey && !wantsGallery) {
    await env.KV.delete(job.galleryKey)
    delete job.galleryKey
  } else if (wantsGallery && !job.galleryKey) {
    job.galleryKey = `gallery:${1e13 - Date.now()}:${job.id}`
    await env.KV.put(job.galleryKey, "1", { metadata: galleryEntry(job) })
  }
  await saveJob(env, job)
  return publicStatus(job)
}

const galleryEntry = (job) => ({
  id: job.id,
  author: job.author || "",
  personnage: (job.choice?.personnage || "").slice(0, 80),
  manga: (job.choice?.manga || "").slice(0, 80),
  technique: (job.choice?.technique || "").slice(0, 80),
})

async function listGallery(env, origin) {
  const { keys } = await env.KV.list({ prefix: "gallery:", limit: 60 })
  return keys.filter((k) => k.metadata?.id).map((k) => ({ ...k.metadata, gif: `${origin}/jobs/${k.metadata.id}/result.gif`, page: `${origin}/g/${k.metadata.id}` }))
}

// ---------- MCP server (streamable HTTP, stateless) ----------

const MCP_TOOLS = [
  {
    name: "create_manga_gif",
    description:
      "Start a manga GIF from a portrait photo. The app picks the manga character and signature technique that suit the person, draws a manga portrait, then animates it. Takes 2 to 4 minutes: call get_manga_gif with the returned id every 10 seconds until state is done. Spends the owner's credits, so call it once per photo.",
    inputSchema: {
      type: "object",
      properties: {
        photo_url: { type: "string", description: "Public https URL of a JPEG, PNG or WebP portrait (max 4 MB)." },
        photo_base64: { type: "string", description: "The photo as base64, when there is no URL. Give mime_type with it." },
        mime_type: { type: "string", enum: Object.keys(MIME) },
        author: { type: "string", description: "Name shown with the GIF on its share page and in the gallery (max 40 characters)." },
        mode: { type: "string", enum: ["auto", "mashup"], description: "mashup crosses two mangas: one character's costume, another's technique." },
      },
    },
  },
  {
    name: "get_manga_gif",
    description: "Advance and read a generation started with create_manga_gif. Returns state (running, done, error), the chosen character and, when done, gif_url and portrait_url.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" }, key: { type: "string", description: "The key returned by create_manga_gif." } },
      required: ["id", "key"],
    },
  },
  {
    name: "share_manga_gif",
    description: "Make a finished GIF public (share page) or private again, and optionally list it in the public gallery.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" }, key: { type: "string" }, shared: { type: "boolean" }, gallery: { type: "boolean" } },
      required: ["id", "key", "shared"],
    },
  },
  { name: "list_gallery", description: "List the GIFs their authors put in the public gallery, newest first.", inputSchema: { type: "object", properties: {} } },
]

function mcpStatus(status, key, origin) {
  const withKey = (path) => (path ? `${origin}${path}?k=${key}` : null)
  return {
    id: status.id,
    state: status.state,
    step: status.step,
    character: status.choice,
    author: status.author,
    error: status.error,
    shared: status.shared,
    gif_url: withKey(status.gif),
    portrait_url: withKey(status.portrait),
    share_page: status.shared ? `${origin}/g/${status.id}` : null,
  }
}

async function mcpPhoto(args) {
  if (args.photo_url) {
    const target = new URL(args.photo_url)
    if (target.protocol !== "https:") throw new HttpError(400, "photo_url must be https.")
    const res = await fetch(target, { redirect: "follow" })
    if (!res.ok) throw new HttpError(400, `Could not fetch photo_url (${res.status}).`)
    return { bytes: await res.arrayBuffer(), mime: (res.headers.get("Content-Type") || "").split(";")[0] }
  }
  if (!args.photo_base64) throw new HttpError(400, "Give photo_url or photo_base64.")
  const binary = atob(args.photo_base64.replace(/^data:[^,]+,/, ""))
  return { bytes: Uint8Array.from(binary, (c) => c.charCodeAt(0)).buffer, mime: args.mime_type || "image/jpeg" }
}

async function mcpCall(env, request, name, args, origin) {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown"
  if (name === "create_manga_gif") {
    const token = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "")
    const refund = await takeAccess(env, token)
    try {
      const { bytes, mime } = await mcpPhoto(args)
      const inner = new Request(`${origin}/api/jobs`, { method: "POST", headers: { "Content-Type": mime, "X-Mode": args.mode || "auto", "X-Auto": "1", "X-Author": encodeURIComponent(args.author || "") }, body: bytes })
      const job = await createJob(env, inner, ip)
      return { ...mcpStatus(publicStatus(job), job.ownerKey, origin), key: job.ownerKey, next: "Call get_manga_gif with id and key every 10 seconds until state is done." }
    } catch (e) {
      await refund()
      throw e
    }
  }
  if (name === "list_gallery") return { gifs: await listGallery(env, origin) }
  if (!/^[a-f0-9]{12}$/.test(args.id || "")) throw new HttpError(400, "Unknown id.")
  const job = await env.KV.get(jobKey(args.id), "json")
  if (!job || !job.ownerKey || !sameCode(args.key || "", job.ownerKey)) throw new HttpError(403, "Unknown id or wrong key.")
  if (name === "get_manga_gif") return mcpStatus(await pollJob(env, args.id), job.ownerKey, origin)
  if (name === "share_manga_gif") {
    const inner = new Request(origin, { method: "POST", headers: { "X-Owner-Key": job.ownerKey }, body: JSON.stringify({ shared: args.shared, gallery: args.gallery }) })
    return mcpStatus(await setShared(env, args.id, inner), job.ownerKey, origin)
  }
  throw new HttpError(400, `Unknown tool ${name}.`)
}

async function mcpEndpoint(env, request, url) {
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } })
  const msg = await request.json().catch(() => null)
  if (!msg || Array.isArray(msg)) return json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Send one JSON-RPC message." } }, 400)
  if (msg.id === undefined) return new Response(null, { status: 202 })
  const reply = (result) => json({ jsonrpc: "2.0", id: msg.id, result })
  if (msg.method === "initialize") {
    return reply({
      protocolVersion: msg.params?.protocolVersion || "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: "manga-gif", version: "1.0.0" },
      instructions: "Turns a portrait photo into a looping manga GIF. create_manga_gif starts it, get_manga_gif polls it. Send the access or invitation code as a Bearer token when the app asks for one.",
    })
  }
  if (msg.method === "ping") return reply({})
  if (msg.method === "tools/list") return reply({ tools: MCP_TOOLS })
  if (msg.method === "tools/call") {
    try {
      const out = await mcpCall(env, request, msg.params?.name, msg.params?.arguments || {}, url.origin)
      return reply({ content: [{ type: "text", text: JSON.stringify(out) }], structuredContent: out })
    } catch (e) {
      if (!(e instanceof HttpError)) console.error(e)
      return reply({ content: [{ type: "text", text: e instanceof HttpError ? e.message : "Internal error." }], isError: true })
    }
  }
  return json({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found." } })
}

const escapeHtml = (text) => String(text).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

async function sharePage(env, id, url) {
  const job = await env.KV.get(jobKey(id), "json")
  const html = (body, status, head = "") =>
    new Response(
      `<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
        `<title>Manga GIF</title>${head}<link href="https://fonts.googleapis.com/css2?family=Dela+Gothic+One&family=Zen+Kaku+Gothic+New:wght@500;700&display=swap" rel="stylesheet">` +
        `<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#fcecd2;background-image:radial-gradient(rgba(22,19,15,.13) 1.2px,transparent 1.3px);` +
        `background-size:9px 9px;color:#16130f;font-family:"Zen Kaku Gothic New",system-ui,sans-serif;text-align:center;padding:24px;box-sizing:border-box}` +
        `img{width:min(512px,100%);border:3px solid #16130f;box-shadow:8px 8px 0 #16130f;display:block;margin:0 auto 22px;background:#fcecd2}` +
        `h1{font-family:"Dela Gothic One",sans-serif;font-weight:400;font-size:24px;line-height:1.15;margin:0 0 6px}p{margin:0 0 20px;color:#6d6252;font-weight:500}` +
        `a{display:inline-block;border:3px solid #16130f;background:#d8321f;color:#fff;font-family:"Dela Gothic One",sans-serif;padding:12px 16px;text-decoration:none;box-shadow:4px 4px 0 #16130f;margin:0 6px 10px}` +
        `a.ghost{background:#fffaf0;color:#16130f}</style>` +
        `</head><body><main>${body}</main></body></html>`,
      { status, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } },
    )
  if (!job?.shared || !job.gifUrl) {
    return html(`<h1>Ce GIF n'est pas partagé</h1><p>Son auteur a retiré le lien, ou il a expiré.</p><a href="/">Créer le mien</a>`, 404)
  }
  const gif = `${url.origin}/jobs/${id}/result.gif`
  const title = escapeHtml([job.choice?.personnage, job.choice?.technique].filter(Boolean).join(" · ") || "GIF manga")
  const head =
    `<meta property="og:title" content="${title}"><meta property="og:image" content="${gif}">` +
    `<meta property="og:type" content="website"><meta name="twitter:card" content="summary_large_image">`
  return html(`<img src="${gif}" alt="${title}"><h1>${title}</h1><p>${escapeHtml([job.choice?.manga, job.author && `par ${job.author}`].filter(Boolean).join(" · "))}</p><a href="/">Créer le mien</a><a class="ghost" href="/galerie">Voir la galerie</a>`, 200, head)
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
    const refund = await takeAccess(env, request.headers.get("X-Access-Code") || "")
    try {
      const job = await createJob(env, request, request.headers.get("CF-Connecting-IP") || "unknown")
      return json({ ...publicStatus(job), ownerKey: job.ownerKey }, 201)
    } catch (e) {
      await refund()
      throw e
    }
  }

  if (pathname === "/mcp") return mcpEndpoint(env, request, url)
  if (pathname === "/api/gallery" && request.method === "GET") {
    // Public list, read by other sites' pages.
    const listed = json({ gifs: await listGallery(env, url.origin) })
    listed.headers.set("Access-Control-Allow-Origin", "*")
    return listed
  }

  if (pathname === "/api/invites") {
    requireOwner(env, request)
    if (request.method === "POST") return json(await createInvite(env, request), 201)
    return json({ invites: await listInvites(env) })
  }
  const invite = pathname.match(/^\/api\/invites\/([A-Z0-9]{8})$/)
  if (invite && request.method === "DELETE") {
    requireOwner(env, request)
    await env.KV.delete(`invite:${invite[1]}`)
    return json({ ok: true })
  }

  const poll = pathname.match(/^\/api\/jobs\/([a-f0-9]{12})$/)
  if (poll && request.method === "GET") return json(await pollJob(env, poll[1]))

  const media = pathname.match(/^\/jobs\/([a-f0-9]{12})\/(portrait\.png|result\.gif)$/)
  if (media && request.method === "GET") return serveMedia(env, media[1], media[2], url)

  const decide = pathname.match(/^\/api\/jobs\/([a-f0-9]{12})\/(confirm|reroll)$/)
  if (decide && request.method === "POST") {
    return json(await (decide[2] === "confirm" ? confirmJob : rerollJob)(env, decide[1], request))
  }

  const share = pathname.match(/^\/api\/jobs\/([a-f0-9]{12})\/share$/)
  if (share && request.method === "POST") return json(await setShared(env, share[1], request))

  const page = pathname.match(/^\/g\/([a-f0-9]{12})$/)
  if (page && request.method === "GET") return sharePage(env, page[1], url)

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
