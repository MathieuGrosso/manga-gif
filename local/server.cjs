const http = require("node:http")
const fs = require("node:fs")
const path = require("node:path")
const os = require("node:os")
const crypto = require("node:crypto")
const { spawn, execFile } = require("node:child_process")

const PORT = Number(process.env.PORT || 4747)
const ROOT = path.join(__dirname, "..")
const JOBS = path.join(__dirname, "jobs")
const MAX_PHOTO_BYTES = 15 * 1024 * 1024
const JOB_TIMEOUT_MS = 15 * 60 * 1000
const HF = "mcp__claude_ai_Higgsfield__"
const ALLOWED_TOOLS = [
  "Read",
  "Write",
  "ToolSearch",
  "Bash(curl:*)",
  `${HF}media_upload`,
  `${HF}media_confirm`,
  `${HF}generate_image`,
  `${HF}jobs_wait`,
].join(",")

const jobs = new Map()

function findClaude() {
  if (process.env.CLAUDE_BIN) return process.env.CLAUDE_BIN
  const nodeDir = path.join(os.homedir(), ".local/share/mise/installs/node")
  const candidates = [
    path.join(os.homedir(), ".claude/local/claude"),
    path.join(os.homedir(), ".local/bin/claude"),
    "/opt/homebrew/bin/claude",
    "/usr/local/bin/claude",
  ]
  if (fs.existsSync(nodeDir)) {
    for (const v of fs.readdirSync(nodeDir).sort().reverse()) candidates.push(path.join(nodeDir, v, "bin/claude"))
  }
  return candidates.find((c) => fs.existsSync(c)) || "claude"
}

const CLAUDE = findClaude()

function buildPrompt(photo, ext, hint) {
  const mime = ext === "png" ? "image/png" : ext === "webp" ? "image/webp" : "image/jpeg"
  return `You turn a photo of a person into a short looping manga GIF. Work alone, never ask questions, never stop before the end. All files live in the current directory.

Higgsfield tools are named ${HF}<tool>. If their schemas are deferred, load the four you need in ONE ToolSearch call: select:${HF}media_upload,${HF}media_confirm,${HF}generate_image,${HF}jobs_wait

STEP 1 - LOOK AND CHOOSE
Read the photo at ${photo}. Note the person's real traits: hair colour, length and texture, eye colour, eyebrows, face shape, skin tone, facial hair, glasses, jewellery, headwear. Use neutral wording ("they") unless the photo makes it obvious.
Then choose YOURSELF one manga or anime character and one signature power or technique that fits this person: their look, build, expression, outfit, accessories, vibe. Any well-known manga is allowed (shonen, seinen, classics, recent hits). Be inventive and specific, do not default to the most famous pick. Variety seed: ${hint}.
The technique must read well in a 2 second head-and-shoulders loop (hands, energy, an object, light on the face).
Immediately write choice.json with exactly these keys, values in French:
{"manga": "...", "personnage": "...", "technique": "...", "pourquoi": "one short sentence on why it fits this person"}

STEP 2 - UPLOAD THE PHOTO
Call media_upload for the photo, then run: curl -s -X PUT -H "Content-Type: ${mime}" --data-binary @${photo} '<upload_url>'
Then media_confirm. Keep the media id.

STEP 3 - STILL PORTRAIT
generate_image with model "auto", aspect_ratio "1:1", count 1, the photo as image_references, and this prompt completed in English:
"Manga / TV anime portrait of the person in the attached photo. They must be clearly recognizable: keep their real <hair> (NOT the character's hair), their real <eye colour> eyes (NOT the character's eyes), eyebrows, face shape, skin tone and <distinctive details>. Soft shonen TV-anime drawing style, normal head proportions (not chibi), simple rounded manga features, medium round eyes, simple small nose, flat cel colours with a single shadow tone, thin clean ink lines, no blush marks. Do NOT make them more handsome, more chiselled or more realistic. Expression: serious and focused, calm confident look straight at the camera, mouth closed with a very slight determined smirk. Costume only inspired by <character>: <their signature clothes and accessories, described generically>. Head and shoulders, face centred, plain warm cream background, no text, no border."
Wait with jobs_wait (15 seconds maximum per call, repeat until done). Then: curl -s -o portrait.png '<result_url>'

STEP 4 - GIF
generate_image with model "gpt_image_2_6", output_format "gif", size "512x512", frame_count 20, frame_duration_ms 110, aspect_ratio "1:1", count 1, the portrait job id as image_references, and this prompt completed in English:
"Looping animated GIF of exactly this manga character, same drawing style, same framing, same solid opaque warm cream background on every frame edge to edge (no white, no transparency). They keep exactly the same face, hair, <distinctive details> and costume as the reference in every frame, serious focused expression, mouth closed. IMPORTANT: the hair keeps exactly the same length, volume and silhouette on every frame; only the tips sway very slightly. Clothes stay the same size. Animation: <the technique described gesture by gesture: hand position, colours and shape of the energy or object, light cast on the face>; then the effect shrinks and fades and they return to the starting pose. Flat cel colours, clean ink lines, smooth loop, face consistent across frames, no text, no border."
Wait with jobs_wait the same way. Then: curl -s -o raw.gif '<result_url>'

RULES
- Never use video generation and never switch model to get around a refusal. If a generation is refused, reword the costume or technique more generically and retry once.
- If something fails for good, write error.txt with one French sentence saying what failed, then stop.
- Finish with one line: DONE.`
}

function log(job, line) {
  fs.appendFile(path.join(job.dir, "agent.log"), line + "\n", () => {})
}

function flatten(job) {
  const out = path.join(job.dir, "result.gif")
  const args = [
    "-v", "error", "-y",
    "-f", "lavfi", "-i", "color=c=0xFCECD2:s=512x512:r=100/11",
    "-i", path.join(job.dir, "raw.gif"),
    "-filter_complex",
    "[0][1]overlay=shortest=1,fps=100/11,split[a][b];[a]palettegen=stats_mode=full[p];[b][p]paletteuse=dither=sierra2_4a",
    "-loop", "0", out,
  ]
  execFile("ffmpeg", args, (err) => {
    if (err) fs.copyFileSync(path.join(job.dir, "raw.gif"), out)
    job.state = "done"
  })
}

function startJob(buffer, ext) {
  const id = crypto.randomBytes(6).toString("hex")
  const dir = path.join(JOBS, id)
  fs.mkdirSync(dir, { recursive: true })
  const photo = `photo.${ext}`
  fs.writeFileSync(path.join(dir, photo), buffer)
  const job = { id, dir, state: "running", startedAt: Date.now(), error: null }
  jobs.set(id, job)

  const child = spawn(
    CLAUDE,
    ["-p", buildPrompt(photo, ext, crypto.randomInt(1, 100000)), "--allowedTools", ALLOWED_TOOLS, "--output-format", "stream-json", "--verbose"],
    { cwd: dir, stdio: ["ignore", "pipe", "pipe"] },
  )
  child.stdout.on("data", (d) => log(job, d.toString().trimEnd()))
  child.stderr.on("data", (d) => log(job, "[stderr] " + d.toString().trimEnd()))
  const timer = setTimeout(() => child.kill("SIGTERM"), JOB_TIMEOUT_MS)
  child.on("error", (e) => {
    clearTimeout(timer)
    job.state = "error"
    job.error = `Impossible de lancer Claude (${e.message}).`
  })
  child.on("close", () => {
    clearTimeout(timer)
    if (job.state !== "running") return
    if (fs.existsSync(path.join(dir, "raw.gif")) && fs.statSync(path.join(dir, "raw.gif")).size > 1000) return flatten(job)
    job.state = "error"
    const errFile = path.join(dir, "error.txt")
    job.error = fs.existsSync(errFile) ? fs.readFileSync(errFile, "utf8").trim() : "La génération s'est arrêtée avant le GIF."
  })
  return job
}

function readChoice(job) {
  try {
    return JSON.parse(fs.readFileSync(path.join(job.dir, "choice.json"), "utf8"))
  } catch {
    return null
  }
}

function status(job) {
  const has = (f) => fs.existsSync(path.join(job.dir, f))
  const choice = readChoice(job)
  let step = "analyse"
  if (choice) step = "portrait"
  if (has("portrait.png")) step = "gif"
  if (job.state === "done") step = "done"
  return {
    id: job.id,
    state: job.state,
    step,
    choice,
    portrait: has("portrait.png") ? `/jobs/${job.id}/portrait.png` : null,
    gif: job.state === "done" ? `/jobs/${job.id}/result.gif` : null,
    error: job.error,
    seconds: Math.round((Date.now() - job.startedAt) / 1000),
  }
}

function send(res, code, body, type = "application/json") {
  res.writeHead(code, { "Content-Type": type, "Cache-Control": "no-store" })
  res.end(type === "application/json" ? JSON.stringify(body) : body)
}

const EXT = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" }
const SERVED = { "portrait.png": "image/png", "result.gif": "image/gif" }

const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://localhost")

  if (req.method === "GET" && url.pathname === "/") {
    return send(res, 200, fs.readFileSync(path.join(ROOT, "public/index.html")), "text/html; charset=utf-8")
  }

  if (req.method === "GET" && url.pathname === "/api/config") return send(res, 200, { needsCode: false, connected: true })

  if (req.method === "POST" && url.pathname === "/api/jobs") {
    const ext = EXT[(req.headers["content-type"] || "").split(";")[0]]
    if (!ext) return send(res, 415, { error: "Envoie une photo JPEG, PNG ou WebP." })
    const chunks = []
    let size = 0
    req.on("data", (c) => {
      size += c.length
      if (size > MAX_PHOTO_BYTES) {
        send(res, 413, { error: "Photo trop lourde (15 Mo maximum)." })
        req.destroy()
        return
      }
      chunks.push(c)
    })
    req.on("end", () => {
      if (res.writableEnded) return
      send(res, 201, status(startJob(Buffer.concat(chunks), ext)))
    })
    return
  }

  const api = url.pathname.match(/^\/api\/jobs\/([a-f0-9]{12})$/)
  if (req.method === "GET" && api) {
    const job = jobs.get(api[1])
    return job ? send(res, 200, status(job)) : send(res, 404, { error: "Génération introuvable." })
  }

  const file = url.pathname.match(/^\/jobs\/([a-f0-9]{12})\/(portrait\.png|result\.gif)$/)
  if (req.method === "GET" && file) {
    const p = path.join(JOBS, file[1], file[2])
    if (!fs.existsSync(p)) return send(res, 404, { error: "Fichier introuvable." })
    return send(res, 200, fs.readFileSync(p), SERVED[file[2]])
  }

  send(res, 404, { error: "Introuvable." })
})

server.listen(PORT, "127.0.0.1", () => {
  console.log(`Manga GIF: http://localhost:${PORT}  (claude: ${CLAUDE})`)
})
