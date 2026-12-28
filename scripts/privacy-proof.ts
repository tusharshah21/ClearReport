// Privacy proof by interception + live local /api verification:
//   - Auto-starts the local /api server (PRIVACY_PROOF_STUB=1, zero external Gemini calls) and Vite dev server
//     if APP_URL is not already running, and shuts both down cleanly in finally.
//   - Fails immediately if ANY browser request goes to firebasevertexai.googleapis.com,
//     generativelanguage.googleapis.com, *.googleapis.com, or any non-localhost host.
//   - Records every /api/* request and lets it hit the real local /api server.
//   - Verifies Path 2 (r1.png, r6-photo.jpg, demo.pdf): strict { part, mimeType, data } allow-list, solid black
//     burned mask pixels, Tesseract OCR (plain + strong contrast) finding zero ground-truth PII on sent images,
//     and Review screen [data-testid="sent-panel"] rendering [data-testid="sent-image"] + "the image you approved" + size.
//   - Verifies Path 1 (demo.pdf): zero /api/* calls before Approve, strict { lab_name, age_band, sex, tests, lang }
//     and { name, value, unit, lab_range } allow-lists on POST /api/explain with zero PII, and [data-testid="sent-body"]
//     matching the captured wire body byte-for-byte.
//   - Verifies live local /api server guardrails: 422 on extra top-level/test keys, PII patterns (phone, email,
//     Aadhaar, patient-ID codes/labels) with zero PII in responses or server logs, and disallowed MIME;
//     403 on missing/wrong Origin; 413 on >64 KB /api/explain and >5 MB /api/extract.
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { chromium, type BrowserContext, type Page } from 'playwright'
import { createWorker } from 'tesseract.js'

const EXPLAIN_TOP_KEYS = ['lab_name', 'age_band', 'sex', 'tests', 'lang']
const EXPLAIN_TEST_KEYS = ['name', 'value', 'unit', 'lab_range']
const EXTRACT_KEYS = ['part', 'mimeType', 'data']
const ALLOWED_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp'])
const ALLOWED_EXTRACT_PARTS = new Set(['full', 'header', 'tests'])

type Pii = Record<string, string | null>
type CapturedApi = { method: string; url: string; pathname: string; body: string }
type Burn = { cw: number; ch: number; x: number; y: number; w: number; h: number }
type Orig = { cw: number; ch: number; url: string }

const fails: string[] = []
const notes: string[] = []
const warns: string[] = []
const fail = (s: string) => {
  fails.push(s)
  console.log(`  LEAK/FAIL ${s}`)
}
const ok = (s: string) => {
  notes.push(s)
  console.log(`  ok ${s}`)
}

const pii = (id: string): Pii => JSON.parse(readFileSync(`test-data/ground-truth/${id}.json`, 'utf-8')).pii

// The app's own source text (prompts, labels). A synthetic name word that is also app text ("Example" in
// "Dr. Example Iyer" vs "for example" in the prompt) cannot be told apart, so only the other words are searched.
const APP_TEXT = readdirSync('src', { withFileTypes: true })
  .filter((e) => e.isFile())
  .map((e) => readFileSync(`src/${e.name}`, 'utf-8'))
  .join('\n')

// What must never appear: each name word (3+ letters, not a title), each ID, each phone (last 10 digits).
function needles(p: Pii) {
  const words = [p.patient_name, p.doctor_name]
    .flatMap((v) => String(v ?? '').split(/\s+/))
    .map((w) => w.replace(/\W/g, ''))
    .filter((w) => w.length >= 3 && !/^(mr|mrs|ms|dr)$/i.test(w) && !new RegExp(`\\b${w}\\b`, 'i').test(APP_TEXT))
  return {
    words,
    ids: [p.patient_id].filter(Boolean) as string[],
    phones: [p.phone].filter(Boolean).map((v) => v!.replace(/\D/g, '').slice(-10)),
  }
}

function visible(text: string, p: Pii) {
  const n = needles(p)
  const low = text.toLowerCase()
  const digits = text.replace(/\D/g, '')
  return [
    ...n.words.filter((w) => new RegExp(`\\b${w}\\b`, 'i').test(text)),
    ...n.ids.filter((v) => low.includes(v.toLowerCase())),
    ...n.phones.filter((v) => digits.includes(v)),
  ]
}

function scanText(text: string, p: Pii, where: string) {
  const hits = visible(text, p)
  if (hits.length) fail(`${where}: identity found: ${hits.join(', ')}`)
  return hits.length === 0
}

async function isPortFree(port: number, host = '127.0.0.1'): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const srv = net.createServer()
    srv.once('error', () => resolve(false))
    srv.listen(port, host, () => {
      srv.close(() => resolve(true))
    })
  })
}

async function pickPort(preferred: number, host = '127.0.0.1'): Promise<number> {
  if (await isPortFree(preferred, host)) return preferred
  return new Promise<number>((resolve, reject) => {
    const srv = net.createServer()
    srv.once('error', reject)
    srv.listen(0, host, () => {
      const addr = srv.address()
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('Failed to pick ephemeral port')))
        return
      }
      const chosen = addr.port
      srv.close(() => resolve(chosen))
    })
  })
}

async function probeHttpOk(url: string, timeoutMs = 1500): Promise<boolean> {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), timeoutMs)
  try {
    const res = await fetch(url, { signal: ac.signal })
    return res.ok
  } catch {
    return false
  } finally {
    clearTimeout(timer)
  }
}

async function waitForHttpOk(url: string, proc: ChildProcess | null, label: string, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (proc && proc.exitCode !== null) {
      throw new Error(`${label} exited prematurely with code ${proc.exitCode}`)
    }
    if (await probeHttpOk(url, 1500)) return
    await new Promise((r) => setTimeout(r, 250))
  }
  throw new Error(`Timed out waiting for ${label} at ${url}`)
}

async function stopChild(proc: ChildProcess | null): Promise<void> {
  if (!proc || proc.exitCode !== null) return
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      try {
        proc.kill('SIGKILL')
      } catch {
        // already exited
      }
      resolve()
    }, 5000)
    proc.once('exit', () => {
      clearTimeout(timer)
      resolve()
    })
    try {
      proc.kill('SIGTERM')
    } catch {
      clearTimeout(timer)
      resolve()
    }
  })
}

type Harness = {
  baseUrl: string
  apiUrl: string
  serverLogs: string[] | null
  cleanup: () => Promise<void>
}

async function startHarness(): Promise<Harness> {
  if (!existsSync('public/ocr/worker.min.js')) {
    await import('./copy-ocr.mjs')
  }

  const cleanEnv: NodeJS.ProcessEnv = { ...process.env }
  delete cleanEnv.GEMINI_API_KEY

  let apiProc: ChildProcess | null = null
  let viteProc: ChildProcess | null = null
  const serverLogs: string[] = []

  const spawnApiServer = async (port: number, appOrigin?: string): Promise<string> => {
    const tsxCli = path.resolve('node_modules/tsx/dist/cli.mjs')
    const serverEntry = path.resolve('server/index.ts')
    const env: NodeJS.ProcessEnv = {
      ...cleanEnv,
      PORT: String(port),
      PRIVACY_PROOF_STUB: '1',
      RATE_LIMIT_MAX: '200',
      ...(appOrigin ? { APP_ORIGIN: appOrigin } : {}),
    }
    const child = spawn(process.execPath, [tsxCli, serverEntry], {
      cwd: process.cwd(),
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    child.stdout?.on('data', (chunk: Buffer) => serverLogs.push(chunk.toString('utf-8')))
    child.stderr?.on('data', (chunk: Buffer) => serverLogs.push(chunk.toString('utf-8')))
    apiProc = child
    const url = `http://127.0.0.1:${port}`
    await waitForHttpOk(`${url}/api/health`, child, 'local /api server')
    return url
  }

  try {
    const configuredAppUrl = process.env.APP_URL?.trim()
    const defaultViteUrl = 'http://localhost:5173'

    if (configuredAppUrl || (await probeHttpOk(defaultViteUrl))) {
      const baseUrl = (configuredAppUrl || defaultViteUrl).replace(/\/+$/, '')
      const configuredApiUrl = (process.env.API_SERVER_URL?.trim() || 'http://127.0.0.1:8080').replace(/\/+$/, '')
      if (await probeHttpOk(`${configuredApiUrl}/api/health`)) {
        return {
          baseUrl,
          apiUrl: configuredApiUrl,
          serverLogs: null,
          cleanup: async () => {},
        }
      }
      const parsedApiPort = Number(new URL(configuredApiUrl).port) || 8080
      const apiUrl = await spawnApiServer(parsedApiPort, new URL(baseUrl).origin)
      return {
        baseUrl,
        apiUrl,
        serverLogs,
        cleanup: async () => {
          await stopChild(apiProc)
        },
      }
    }

    const vitePort = await pickPort(5173, '127.0.0.1')
    const baseUrl = `http://localhost:${vitePort}`
    const apiPort = await pickPort(8080, '127.0.0.1')
    const apiUrl = await spawnApiServer(apiPort, baseUrl)

    const viteCli = path.resolve('node_modules/vite/bin/vite.js')
    viteProc = spawn(process.execPath, [viteCli, '--port', String(vitePort), '--strictPort'], {
      cwd: process.cwd(),
      env: {
        ...cleanEnv,
        API_SERVER_URL: apiUrl,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    await waitForHttpOk(baseUrl, viteProc, 'Vite dev server')

    return {
      baseUrl,
      apiUrl,
      serverLogs,
      cleanup: async () => {
        await stopChild(viteProc)
        await stopChild(apiProc)
      },
    }
  } catch (err) {
    await stopChild(viteProc)
    await stopChild(apiProc)
    throw err
  }
}

async function newContext(stubAI: boolean) {
  // Installed Chrome with its built-in AI switched off, so window.LanguageModel is absent unless the stub below adds it.
  const browser = await chromium.launch({
    channel: 'chrome',
    args: ['--disable-features=AIPromptAPI,AIPromptAPIMultimodalInput,OptimizationGuideOnDeviceModel'],
  })
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } })
  // A string, not a function: tsx wraps functions in a __name() helper that does not exist in the page.
  await ctx.addInitScript(`
    // Record every solid black rectangle drawn on a canvas that is not on screen (the burn-in in reencode()).
    // Also keep the page as it was just before its first box (the control image for OCR).
    window.__name = (f) => f // the helper tsx adds to functions passed to page.evaluate
    window.__burn = []; window.__orig = []
    const fr = CanvasRenderingContext2D.prototype.fillRect
    CanvasRenderingContext2D.prototype.fillRect = function (x, y, w, h) {
      if (!this.canvas.isConnected && String(this.fillStyle).toLowerCase() === '#000000') {
        if (!this.canvas.__seen) { this.canvas.__seen = true; window.__orig.push({ cw: this.canvas.width, ch: this.canvas.height, url: this.canvas.toDataURL('image/png') }) }
        window.__burn.push({ cw: this.canvas.width, ch: this.canvas.height, x, y, w, h })
      }
      return fr.call(this, x, y, w, h)
    }
    if (${stubAI}) {
      // A stand-in on-device model: always available, answers with an empty list (demo.pdf needs no model rows).
      const session = { prompt: async () => '{"tests":[]}', promptStreaming: () => new ReadableStream({ start(c) { c.enqueue('{"tests":[]}'); c.close() } }), measureInputUsage: async () => 1, inputQuota: 100000, inputUsage: 0, destroy() {}, clone: async () => session, addEventListener() {} }
      window.LanguageModel = { availability: async () => 'available', create: async () => session, params: async () => ({ defaultTopK: 3, maxTopK: 8, defaultTemperature: 1, maxTemperature: 2 }) }
    }
  `)

  const captured: CapturedApi[] = []
  await ctx.route('**/*', (route) => {
    const r = route.request()
    const rawUrl = r.url()
    let parsed: URL
    try {
      parsed = new URL(rawUrl)
    } catch {
      fail(`Unparseable browser request URL: ${rawUrl}`)
      return route.abort()
    }

    if (parsed.protocol === 'data:' || parsed.protocol === 'blob:') {
      return route.continue()
    }

    const host = parsed.hostname.toLowerCase()
    const isLocalHost = host === 'localhost' || host === '127.0.0.1' || host === '[::1]'
    if (
      host === 'firebasevertexai.googleapis.com' ||
      host === 'generativelanguage.googleapis.com' ||
      host === 'googleapis.com' ||
      host.endsWith('.googleapis.com') ||
      !isLocalHost
    ) {
      fail(`External or googleapis browser request attempted: ${r.method()} ${rawUrl}`)
      return route.abort()
    }

    if (parsed.pathname === '/api' || parsed.pathname.startsWith('/api/')) {
      captured.push({
        method: r.method(),
        url: rawUrl,
        pathname: parsed.pathname,
        body: r.postData() ?? '',
      })
    }
    return route.continue()
  })

  return { browser, ctx, captured }
}

async function start(page: Page, baseUrl: string) {
  await page.goto(`${baseUrl}/app`)
  await page.getByRole('button', { name: 'I am 18 or older' }).click()
  await page.getByText('How should we read your report?').waitFor()
  await page.waitForFunction(() => !document.body.innerText.includes('Checking whether this device'))
}

async function checkImage(
  ctx: BrowserContext,
  baseUrl: string,
  b64: string,
  mime: string,
  burns: Burn[],
  origs: Orig[],
  p: Pii,
  where: string,
  worker: Awaited<ReturnType<typeof createWorker>>,
) {
  const page = await ctx.newPage()
  await page.goto(`${baseUrl}/favicon.svg`)
  const r = await page.evaluate(
    async ({ b64, mime, burns, origs }) => {
      // Scaled so the long side is 2000 px, as the app does before its own OCR (small text OCRs badly). strong: the
      // grayscale + contrast pass the app also uses on dim photos (r6-photo is unreadable to OCR without it).
      const big = async (src: string, strong = false) => {
        const b = await createImageBitmap(await (await fetch(src)).blob())
        const s = Math.max(1, 2000 / Math.max(b.width, b.height))
        const k = new OffscreenCanvas(Math.round(b.width * s), Math.round(b.height * s))
        const kg = k.getContext('2d')!
        if (strong) kg.filter = 'grayscale(1) contrast(2.5) brightness(1.1)'
        kg.drawImage(b, 0, 0, k.width, k.height)
        const u8 = new Uint8Array(await (await k.convertToBlob({ type: 'image/png' })).arrayBuffer())
        let bin = ''
        for (let i = 0; i < u8.length; i += 32768) bin += String.fromCharCode(...u8.subarray(i, i + 32768))
        return btoa(bin)
      }
      const bmp = await createImageBitmap(await (await fetch(`data:${mime};base64,${b64}`)).blob())
      const c = new OffscreenCanvas(bmp.width, bmp.height)
      const g = c.getContext('2d')!
      g.drawImage(bmp, 0, 0)
      const mine = burns.filter((b) => b.cw === bmp.width && b.ch === bmp.height)
      const tol = mime === 'image/png' ? 0 : 40
      const inset = mime === 'image/png' ? 0 : 3
      let bad = 0
      let total = 0
      for (const b of mine) {
        const x0 = Math.ceil(b.x) + inset
        const y0 = Math.ceil(b.y) + inset
        const x1 = Math.floor(b.x + b.w) - inset
        const y1 = Math.floor(b.y + b.h) - inset
        if (x1 <= x0 || y1 <= y0) continue
        const d = g.getImageData(x0, y0, x1 - x0, y1 - y0).data
        for (let i = 0; i < d.length; i += 4) {
          total++
          if (d[i] > tol || d[i + 1] > tol || d[i + 2] > tol) bad++
        }
      }
      const orig = origs.find((o) => o.cw === bmp.width && o.ch === bmp.height)
      return {
        w: bmp.width,
        h: bmp.height,
        boxes: mine.length,
        total,
        bad,
        sent: [await big(`data:${mime};base64,${b64}`), await big(`data:${mime};base64,${b64}`, true)],
        orig: orig ? [await big(orig.url), await big(orig.url, true)] : [],
      }
    },
    { b64, mime, burns, origs },
  )
  await page.close()

  if (!r.boxes) fail(`${where}: no burned boxes match the ${r.w}x${r.h} image sent`)
  else if (r.bad) fail(`${where}: ${r.bad} of ${r.total} pixels inside the ${r.boxes} boxes are not black`)
  else ok(`${where}: ${r.w}x${r.h} ${mime}, ${r.boxes} boxes, all ${r.total} pixels inside them solid black`)

  // Control first: what OCR can read on the same page before any box was burned. Then the exact image sent.
  const read = async (imgs: string[]) =>
    (await Promise.all(imgs.map(async (b) => (await worker.recognize(Buffer.from(b, 'base64'))).data.text))).join(' ')
  const seen = [...new Set(visible(await read(r.orig), p))]
  const text = await read(r.sent)
  if (scanText(text, p, `${where} OCR of sent image`)) {
    ok(
      `${where}: OCR (plain and strong contrast) reads ${seen.length ? seen.join(', ') : 'no identity string'} on the unmasked page, and none of it on the sent image (${text.split(/\s+/).length} words)`,
    )
  }
  if (!seen.length) {
    warns.push(
      `${where}: OCR cannot read the identity even on the unmasked page, so this image needs a look by eye (PROOF_SAVE=dir)`,
    )
    console.log(`  WARN ${warns.at(-1)}`)
  }
}

async function path2(
  baseUrl: string,
  file: string,
  id: string,
  worker: Awaited<ReturnType<typeof createWorker>>,
) {
  console.log(`Path 2 ${file}`)
  const { browser, ctx, captured } = await newContext(false)
  const page = await ctx.newPage()
  await start(page, baseUrl)
  await page.getByRole('button', { name: 'Mask my details' }).click()
  await page.setInputFiles('input[type=file]', file)
  const crop = page.getByRole('heading', { name: 'Straighten the photo' })
  const mask = page.getByRole('heading', { name: 'Cover your personal details' })
  await Promise.race([crop.waitFor({ timeout: 180_000 }), mask.waitFor({ timeout: 180_000 })])
  if (await crop.isVisible()) {
    await page.waitForTimeout(800)
    await page.getByRole('button', { name: process.env.PROOF_ASIS ? 'Use the photo as it is' : 'Straighten' }).click()
  }
  await mask.waitFor({ timeout: 180_000 })
  const note = (await page.getByTestId('suggested-note').textContent().catch(() => '')) ?? ''
  ok(`${id}: ${note.match(/\d+ suggested box(es)?/)?.[0] ?? 'no suggested boxes'}, kept as they are`)

  await page.getByRole('button', { name: 'Done masking' }).click()
  await page.getByRole('heading', { name: /exact image/ }).waitFor()
  if (captured.length) {
    fail(`${id}: ${captured.length} /api request(s) sent before clicking Send this image`)
  }
  await page.getByRole('button', { name: /^Send this image/ }).click()
  await page.getByRole('heading', { name: 'Check your results' }).waitFor({ timeout: 120_000 })

  const burns = (await page.evaluate(() => (window as unknown as { __burn: Burn[] }).__burn)) as Burn[]
  const origs = (await page.evaluate(() => (window as unknown as { __orig: Orig[] }).__orig)) as Orig[]

  const extractCalls = captured.filter((c) => c.pathname === '/api/extract' && c.method === 'POST')
  if (!extractCalls.length) {
    fail(`${id}: no POST /api/extract request was captured`)
  }
  const unexpectedCalls = captured.filter((c) => !(c.pathname === '/api/extract' && c.method === 'POST'))
  if (unexpectedCalls.length) {
    fail(`${id}: unexpected /api call(s) during extraction: ${unexpectedCalls.map((c) => `${c.method} ${c.pathname}`).join(', ')}`)
  }

  const p = pii(id)
  let firstMime = ''
  let firstData = ''

  for (const [k, c] of extractCalls.entries()) {
    let parsed: Record<string, unknown>
    try {
      parsed = JSON.parse(c.body) as Record<string, unknown>
    } catch {
      fail(`${id} /api/extract request ${k + 1}: body is not valid JSON`)
      continue
    }

    const keys = Object.keys(parsed)
    const extraKeys = keys.filter((x) => !EXTRACT_KEYS.includes(x))
    const missingKeys = EXTRACT_KEYS.filter((x) => !keys.includes(x))
    if (extraKeys.length || missingKeys.length) {
      fail(
        `${id} /api/extract request ${k + 1}: keys [${keys.join(', ')}] do not match strict { part, mimeType, data }`,
      )
    }

    const part = String(parsed.part ?? '')
    const mimeType = String(parsed.mimeType ?? '')
    const data = String(parsed.data ?? '')

    if (!ALLOWED_EXTRACT_PARTS.has(part)) {
      fail(`${id} /api/extract request ${k + 1}: unexpected part "${part}"`)
    }
    if (!ALLOWED_IMAGE_MIMES.has(mimeType)) {
      fail(`${id} /api/extract request ${k + 1}: disallowed mimeType "${mimeType}"`)
    }

    scanText(`${part}\n${mimeType}`, p, `${id} /api/extract request ${k + 1} metadata`)

    if (k === 0) {
      firstMime = mimeType
      firstData = data
      if (process.env.PROOF_SAVE) {
        writeFileSync(
          `${process.env.PROOF_SAVE}/${id}-sent-1.${mimeType.split('/')[1]}`,
          Buffer.from(data, 'base64'),
        )
      }
      await checkImage(ctx, baseUrl, data, mimeType, burns, origs, p, `${id} /api/extract image`, worker)
    }
  }

  // Verify Review screen "What was sent" panel renders thumbnail, "the image you approved", and formatted size.
  const sentPanel = page.getByTestId('sent-panel')
  await sentPanel.waitFor({ state: 'visible', timeout: 15_000 })
  const sentImg = sentPanel.getByTestId('sent-image')
  await sentImg.waitFor({ state: 'visible', timeout: 15_000 })
  const sentImgSrc = (await sentImg.getAttribute('src')) ?? ''
  const sentLabel = ((await sentPanel.getByTestId('sent-image-label').textContent()) ?? '').trim()
  const panelText = (await sentPanel.innerText()) ?? ''
  const sizeMatch = panelText.match(/\b\d+(?:\.\d+)?\s*(?:B|KB|MB)\s*·\s*image\/(?:png|jpeg|webp)\b/)

  if (sentLabel !== 'the image you approved') {
    fail(`${id} Review sent-panel: expected label "the image you approved", got "${sentLabel}"`)
  } else if (!firstData || sentImgSrc !== `data:${firstMime};base64,${firstData}`) {
    fail(`${id} Review sent-panel: [data-testid="sent-image"] src did not match exact sent image data URL`)
  } else if (!sizeMatch) {
    fail(`${id} Review sent-panel: formatted image size and MIME not found in "${panelText}"`)
  } else {
    ok(`${id} Review sent-panel: renders [data-testid="sent-image"], "${sentLabel}", and size (${sizeMatch[0]})`)
  }

  await browser.close()
}

async function path1(baseUrl: string, file: string, id: string) {
  console.log(`Path 1 ${file} (stubbed on-device model)`)
  const { browser, ctx, captured } = await newContext(true)
  const page = await ctx.newPage()
  await start(page, baseUrl)
  await page.getByRole('button', { name: 'Read it privately' }).click()
  await page.setInputFiles('input[type=file]', file)
  await page.getByRole('heading', { name: 'Check your results' }).waitFor({ timeout: 120_000 })

  if (captured.length) {
    fail(`${id}: Path 1 sent ${captured.length} /api request(s) before Approve`)
  } else if ((await page.getByTestId('sent-panel').count()) !== 0) {
    fail(`${id}: Path 1 rendered sent-panel before any /api request was made`)
  } else {
    ok(`${id}: zero /api requests while reading on device before Approve`)
  }

  await page.getByRole('button', { name: 'Approve and send these numbers' }).click()
  await page.getByRole('heading', { name: 'Summary' }).waitFor({ timeout: 120_000 })

  const explainCalls = captured.filter((c) => c.pathname === '/api/explain' && c.method === 'POST')
  if (!explainCalls.length) {
    fail(`${id}: no POST /api/explain request was captured`)
  }
  const otherCalls = captured.filter((c) => !(c.pathname === '/api/explain' && c.method === 'POST'))
  if (otherCalls.length) {
    fail(`${id}: unexpected /api call(s) after Approve: ${otherCalls.map((c) => `${c.method} ${c.pathname}`).join(', ')}`)
  }

  const p = pii(id)
  for (const [k, c] of explainCalls.entries()) {
    scanText(c.body, p, `${id} /api/explain request ${k + 1}`)
    let json: Record<string, unknown>
    try {
      json = JSON.parse(c.body) as Record<string, unknown>
    } catch {
      fail(`${id} /api/explain request ${k + 1}: body is not valid JSON`)
      continue
    }

    const badTop = Object.keys(json).filter((x) => !EXPLAIN_TOP_KEYS.includes(x))
    const tests = Array.isArray(json.tests) ? (json.tests as Record<string, unknown>[]) : []
    const badTestKeys = [
      ...new Set(
        tests.flatMap((t) => [
          ...Object.keys(t).filter((x) => !EXPLAIN_TEST_KEYS.includes(x)),
          ...EXPLAIN_TEST_KEYS.filter((x) => !Object.keys(t).includes(x)),
        ]),
      ),
    ]

    if (badTop.length || badTestKeys.length || !tests.length) {
      fail(
        `${id} /api/explain request ${k + 1}: key mismatch (top: [${badTop.join(', ')}], test: [${badTestKeys.join(', ')}])`,
      )
    } else {
      ok(
        `${id} /api/explain request ${k + 1}: only { ${Object.keys(json).join(', ')} }; tests strictly { ${EXPLAIN_TEST_KEYS.join(', ')} } (${tests.length} tests, age_band ${String(json.age_band)}, sex ${String(json.sex)})`,
      )
    }
  }

  // Verify Explanation screen [data-testid="sent-panel"] renders [data-testid="sent-body"] byte-for-byte identical to wire body.
  const sentPanel = page.getByTestId('sent-panel')
  await sentPanel.waitFor({ state: 'visible', timeout: 15_000 })
  const renderedBodies = await sentPanel.getByTestId('sent-body').allTextContents()
  if (explainCalls.length && renderedBodies[0] === explainCalls[0].body) {
    ok(`${id} Explanation sent-panel: [data-testid="sent-body"] matches captured POST /api/explain wire body byte-for-byte (${explainCalls[0].body.length} chars)`)
  } else {
    fail(`${id} Explanation sent-panel: [data-testid="sent-body"] did not match captured wire body byte-for-byte`)
  }

  // Verify M2 Rule chips with guideline + version on flagged cards and zero banned diagnosis wording in UI.
  const ruleChips = await page.getByTestId('rule-chip').allTextContents()
  const pageText = await page.locator('body').innerText()
  if (!ruleChips.length || !ruleChips.every((c) => /^Rule:\s+\S+/.test(c.trim()))) {
    fail(`${id} Explanation rule-chip: expected Rule chips with guideline & version on flagged cards, got [${ruleChips.join(', ')}]`)
  } else if (/\bdiagnos/i.test(pageText)) {
    fail(`${id} Explanation UI contains banned word matching /diagnos/i`)
  } else {
    ok(`${id} Explanation rule-chip: ${ruleChips.length} Rule chip(s) rendered (${[...new Set(ruleChips.map((c) => c.trim()))].join('; ')}) and zero banned wording`)
  }

  // Verify M3 cited sentences & clickable citation chip highlighting the matching report row.
  const firstCiteChip = page.getByTestId('cite-chip').first()
  if ((await page.getByTestId('cite-chip').count()) === 0) {
    fail(`${id} Explanation cite-chip: expected at least one [data-testid="cite-chip"] in Summary`)
  } else {
    const refAttr = (await firstCiteChip.getAttribute('data-ref')) ?? ''
    const refIdx = Number(refAttr.replace(/^t/i, ''))
    await firstCiteChip.click()
    const targetCard = page.locator(`#card-${refIdx}`)
    const isHighlighted = (await targetCard.getAttribute('data-highlighted')) === 'true'
    if (!isHighlighted) {
      fail(`${id} Explanation cite-chip: clicking chip for ${refAttr} did not set data-highlighted="true" on #card-${refIdx}`)
    } else {
      ok(`${id} Explanation cite-chip: clicking chip (${refAttr}) highlighted matching row #card-${refIdx}`)
    }
  }

  await browser.close()
}

async function runGuardrailProbes(apiUrl: string, allowedOrigin: string, serverLogs: string[] | null) {
  console.log('Live local /api server guardrail probes')

  const sendRaw = async (
    pathname: string,
    rawBody: string,
    originHeader: string | null,
  ): Promise<{ status: number; text: string; json: Record<string, unknown> | null }> => {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    if (originHeader !== null) headers.Origin = originHeader
    const res = await fetch(`${apiUrl}${pathname}`, {
      method: 'POST',
      headers,
      body: rawBody,
    })
    const text = await res.text()
    let json: Record<string, unknown> | null = null
    try {
      json = JSON.parse(text) as Record<string, unknown>
    } catch {
      json = null
    }
    return { status: res.status, text, json }
  }

  const assertCleanError = (
    label: string,
    res: { status: number; text: string; json: Record<string, unknown> | null },
    expectedStatus: number,
    forbiddenSubstrings: string[] = [],
  ): boolean => {
    if (res.status !== expectedStatus) {
      fail(`${label}: expected HTTP ${expectedStatus}, got ${res.status} (${res.text.slice(0, 200)})`)
      return false
    }
    const errMsg = typeof res.json?.error === 'string' ? res.json.error : ''
    if (!errMsg.trim()) {
      fail(`${label}: missing user-facing JSON error message`)
      return false
    }
    if (/\bat\s+\S+\s*\(/.test(res.text) || (res.json && 'stack' in res.json)) {
      fail(`${label}: response leaked a stack trace`)
      return false
    }
    if (/diagnos/i.test(res.text)) {
      fail(`${label}: response contained banned medical wording`)
      return false
    }
    for (const secret of forbiddenSubstrings) {
      if (res.text.toLowerCase().includes(secret.toLowerCase())) {
        fail(`${label}: response echoed sensitive value "${secret}"`)
        return false
      }
    }
    return true
  }

  const baseExplain = () => ({
    lab_name: 'Specimen Path Labs',
    age_band: '40-49',
    sex: 'Female',
    tests: [{ name: 'Hemoglobin', value: 13.2, unit: 'g/dL', lab_range: '12.0 - 15.0' }],
    lang: 'en',
  })

  // 1. Extra top-level key (patient_name) -> 422
  {
    const r = await sendRaw(
      '/api/explain',
      JSON.stringify({ ...baseExplain(), patient_name: 'Aarav Topkeyleak' }),
      allowedOrigin,
    )
    if (assertCleanError('extra top-level key (patient_name)', r, 422, ['Aarav', 'Topkeyleak'])) {
      ok('guardrail: extra top-level key (patient_name) -> 422 with clean user-facing message and no PII echoed')
    }
  }

  // 2. Extra test key (printed_flag) -> 422
  {
    const body = baseExplain()
    ;(body.tests[0] as Record<string, unknown>).printed_flag = 'H'
    const r = await sendRaw('/api/explain', JSON.stringify(body), allowedOrigin)
    if (assertCleanError('extra test key (printed_flag)', r, 422)) {
      ok('guardrail: extra test key (printed_flag) -> 422')
    }
  }

  // 3. Phone, email, Aadhaar-like, and patient-ID strings -> 422; server logs only reason, never PII!
  const piiCases: { label: string; mutate: (b: ReturnType<typeof baseExplain>) => void; secrets: string[]; expectedReasonPrefix: string }[] = [
    {
      label: 'phone string',
      mutate: (b) => {
        b.lab_name = 'Specimen Lab +91 98765 43210'
      },
      secrets: ['98765 43210', '9876543210', '98765'],
      expectedReasonPrefix: 'pii_pattern:phone',
    },
    {
      label: 'email string',
      mutate: (b) => {
        b.tests[0]!.lab_range = '12 - 15 leak.check@example.org'
      },
      secrets: ['leak.check@example.org', 'leak.check'],
      expectedReasonPrefix: 'pii_pattern:email',
    },
    {
      label: 'Aadhaar-like string (1234 5678 9012)',
      mutate: (b) => {
        b.tests[0]!.lab_range = '1234 5678 9012'
      },
      secrets: ['1234 5678 9012', '5678 9012'],
      expectedReasonPrefix: 'pii_pattern:aadhaar',
    },
    {
      label: 'patient-ID code (SPL/FAKE/2024/0772)',
      mutate: (b) => {
        b.lab_name = 'Specimen SPL/FAKE/2024/0772'
      },
      secrets: ['SPL/FAKE/2024/0772', '2024/0772'],
      expectedReasonPrefix: 'pii_pattern:patient_id',
    },
    {
      label: 'patient-ID label (UHID: 12345)',
      mutate: (b) => {
        b.tests[0]!.name = 'Hemoglobin UHID: 12345'
      },
      secrets: ['UHID: 12345', '12345'],
      expectedReasonPrefix: 'pii_pattern:patient_id',
    },
  ]

  for (const tc of piiCases) {
    const logOffset = serverLogs ? serverLogs.length : 0
    const body = baseExplain()
    tc.mutate(body)
    const r = await sendRaw('/api/explain', JSON.stringify(body), allowedOrigin)
    if (!assertCleanError(`PII guardrail (${tc.label})`, r, 422, tc.secrets)) continue

    if (serverLogs) {
      const recentLogs = serverLogs.slice(logOffset).join('\n')
      const leakedInLog = tc.secrets.find((s) => recentLogs.toLowerCase().includes(s.toLowerCase()))
      if (leakedInLog) {
        fail(`PII guardrail (${tc.label}): server log leaked "${leakedInLog}"`)
        continue
      }
      if (!recentLogs.includes(tc.expectedReasonPrefix)) {
        fail(`PII guardrail (${tc.label}): expected server log to record reason "${tc.expectedReasonPrefix}", got "${recentLogs.trim()}"`)
        continue
      }
    }
    ok(`guardrail: ${tc.label} -> 422 (reason logged, zero PII in response or server logs)`)
  }

  // Also check full server logs across the entire run for top-level key probe PII
  if (serverLogs) {
    const allLogs = serverLogs.join('\n')
    if (/Topkeyleak|Aarav/i.test(allLogs)) {
      fail('guardrail: server logs contained rejected patient_name value')
    }
  }

  // 4. Disallowed /api/extract MIME (application/pdf) -> 422
  {
    const r = await sendRaw(
      '/api/extract',
      JSON.stringify({
        part: 'full',
        mimeType: 'application/pdf',
        data: Buffer.from('%PDF-1.4 synthetic').toString('base64'),
      }),
      allowedOrigin,
    )
    if (assertCleanError('disallowed /api/extract MIME (application/pdf)', r, 422)) {
      ok('guardrail: disallowed /api/extract MIME (application/pdf) -> 422')
    }
  }

  // 5. Missing or wrong Origin on POST /api/explain -> 403
  {
    const rMissing = await sendRaw('/api/explain', JSON.stringify(baseExplain()), null)
    const rEvil = await sendRaw('/api/explain', JSON.stringify(baseExplain()), 'https://evil.example')
    if (
      assertCleanError('missing Origin on POST /api/explain', rMissing, 403) &&
      assertCleanError('wrong Origin (https://evil.example) on POST /api/explain', rEvil, 403)
    ) {
      ok('guardrail: missing Origin and wrong Origin (https://evil.example) on POST /api/explain -> 403')
    }
  }

  // 6. >64 KB JSON body on /api/explain -> 413; >5 MB body on /api/extract -> 413
  {
    const hugeExplain = JSON.stringify({
      ...baseExplain(),
      lab_name: 'L'.repeat(70 * 1024),
    })
    const rExplain413 = await sendRaw('/api/explain', hugeExplain, allowedOrigin)

    const hugeExtract = JSON.stringify({
      part: 'full',
      mimeType: 'image/png',
      data: 'A'.repeat(5 * 1024 * 1024 + 256 * 1024),
    })
    const rExtract413 = await sendRaw('/api/extract', hugeExtract, allowedOrigin)

    if (
      assertCleanError('>64 KB JSON body on /api/explain', rExplain413, 413) &&
      assertCleanError('>5 MB body on /api/extract', rExtract413, 413)
    ) {
      ok('guardrail: >64 KB on /api/explain -> 413 and >5 MB on /api/extract -> 413')
    }
  }
}

const harness = await startHarness()
// cachePath: tesseract.js in Node otherwise writes eng.traineddata (5 MB) into the repo root.
const worker = await createWorker('eng', 1, {
  langPath: 'node_modules/@tesseract.js-data/eng/4.0.0_best_int',
  gzip: true,
  cachePath: tmpdir(),
})
try {
  await path2(harness.baseUrl, 'test-data/reports/r1.png', 'r1', worker)
  await path2(harness.baseUrl, 'test-data/reports/r6-photo.jpg', 'r6-photo', worker)
  await path2(harness.baseUrl, 'test-data/reports/demo.pdf', 'demo', worker)
  await path1(harness.baseUrl, 'test-data/reports/demo.pdf', 'demo')
  await runGuardrailProbes(harness.apiUrl, new URL(harness.baseUrl).origin, harness.serverLogs)
} finally {
  await worker.terminate()
  await harness.cleanup()
}

mkdirSync('docs/overnight', { recursive: true })
writeFileSync(
  'docs/overnight/privacy-proof.txt',
  [...notes.map((n) => `ok ${n}`), ...warns.map((w) => `WARN ${w}`), ...fails.map((f) => `FAIL ${f}`)].join('\n') + '\n',
)
console.log(fails.length ? `privacy-proof FAILED: ${fails.length} problem(s)` : `privacy-proof ok: ${notes.length} checks`)
process.exit(fails.length ? 1 : 0)
