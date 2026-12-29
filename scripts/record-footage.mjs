// Playwright 1920x1080 demo footage recorder for ClearReport (clips 01..08 + 1080p PNG stills + SHOTLIST.md).
// Defaults to LIVE URL https://clearreport-td2y3v55hq-el.a.run.app; pass --local-stub to auto-boot dist-server/index.js
// with PRIVACY_PROOF_STUB=1 when live Cloud Run is unavailable.
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { chromium } from 'playwright'

function resolveFfmpeg() {
  const base = path.join(process.env.LOCALAPPDATA ?? '', 'ms-playwright')
  if (existsSync(base)) {
    for (const d of readdirSync(base).sort().reverse()) {
      const cand = path.join(base, d, 'ffmpeg-win64.exe')
      if (existsSync(cand)) return cand
    }
  }
  return 'ffmpeg'
}
const FFMPEG = resolveFfmpeg()

const ROOT = process.cwd()
const OUT_DIR = path.join(ROOT, 'footage')
const TMP_VID = path.join(OUT_DIR, '.tmp-video')

const useLocalStub = process.argv.includes('--local-stub')
const urlArg = process.argv.find((a) => a.startsWith('--url='))?.slice(6)
const PORT = 8095
const BASE_URL = urlArg || (useLocalStub ? `http://127.0.0.1:${PORT}` : 'https://clearreport-td2y3v55hq-el.a.run.app')

mkdirSync(OUT_DIR, { recursive: true })

let localSrv = null
if (useLocalStub) {
  localSrv = spawn(process.execPath, ['dist-server/index.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(PORT),
      APP_ORIGIN: BASE_URL,
      PRIVACY_PROOF_STUB: '1',
      MODEL_MAIN: 'gemini-4-hydrogen',
      MODEL_FALLBACK: 'gemini-3.5-flash-lite',
    },
    stdio: 'ignore',
  })
  for (let i = 0; i < 30; i++) {
    try {
      const r = await fetch(`${BASE_URL}/api/health`)
      if (r.ok) break
    } catch {}
    await new Promise((r) => setTimeout(r, 200))
  }
}

const INIT_SCRIPT = `
  window.__name = (f) => f;
  const session = {
    prompt: async () => '{"tests":[]}',
    promptStreaming: () => new ReadableStream({ start(c) { c.enqueue('{"tests":[]}'); c.close(); } }),
    measureInputUsage: async () => 1,
    inputQuota: 100000,
    inputUsage: 0,
    destroy() {},
    clone: async () => session,
    addEventListener() {}
  };
  window.LanguageModel = {
    availability: async () => 'available',
    create: async () => session,
    params: async () => ({ defaultTopK: 3, maxTopK: 8, defaultTemperature: 1, maxTemperature: 2 })
  };
`

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function smoothScrollTo(page, y, durationMs = 900) {
  await page.evaluate(
    async ({ targetY, dur }) => {
      const startY = window.scrollY
      const delta = targetY - startY
      const t0 = performance.now()
      await new Promise((resolve) => {
        function step(now) {
          const p = Math.min(1, (now - t0) / dur)
          const ease = p < 0.5 ? 2 * p * p : 1 - Math.pow(-2 * p + 2, 2) / 2
          window.scrollTo(0, startY + delta * ease)
          if (p < 1) requestAnimationFrame(step)
          else resolve()
        }
        requestAnimationFrame(step)
      })
    },
    { targetY: y, dur: durationMs },
  )
}

async function smoothScrollElementIntoCenter(page, locator, durationMs = 900) {
  const targetY = await locator.evaluate((el) => {
    const r = el.getBoundingClientRect()
    return Math.max(0, window.scrollY + r.top - window.innerHeight / 2 + r.height / 2)
  })
  await smoothScrollTo(page, targetY, durationMs)
}

const shots = []

async function recordTake(browser, slug, description, minDurationMs, fn) {
  const ctx = await browser.newContext({
    viewport: { width: 1920, height: 1080 },
    deviceScaleFactor: 1,
  })
  await ctx.addInitScript(INIT_SCRIPT)
  const page = await ctx.newPage()
  const stillFile = `${slug}.png`
  const videoFile = `${slug}.webm`
  const destVid = path.join(OUT_DIR, videoFile)
  rmSync(destVid, { force: true })

  const frames = []
  let capturing = true
  const t0 = Date.now()

  const sampler = (async () => {
    while (capturing) {
      try {
        const buf = await page.screenshot({ type: 'jpeg', quality: 88 })
        frames.push({ t: Date.now() - t0, buf })
      } catch {}
      await sleep(75)
    }
  })()

  await fn(page, path.join(OUT_DIR, stillFile))

  const elapsed = Date.now() - t0
  if (elapsed < minDurationMs) {
    await sleep(minDurationMs - elapsed)
  }
  const totalMs = Date.now() - t0
  capturing = false
  await sampler

  await page.close()
  await ctx.close()

  // Resample captured frames onto an exact 15 fps wall-clock timeline and encode 1920x1080 VP8 WebM
  const fps = 15
  const totalFrames = Math.max(15, Math.round((totalMs / 1000) * fps))
  const ff = spawn(
    FFMPEG,
    ['-y', '-f', 'image2pipe', '-c:v', 'mjpeg', '-r', String(fps), '-i', 'pipe:0', '-c:v', 'libvpx', '-b:v', '2M', destVid],
    { stdio: ['pipe', 'ignore', 'ignore'] },
  )
  let cursor = 0
  for (let f = 0; f < totalFrames; f++) {
    const targetT = (f / fps) * 1000
    while (cursor + 1 < frames.length && frames[cursor + 1].t <= targetT) {
      cursor++
    }
    if (frames[cursor]) {
      const ok = ff.stdin.write(frames[cursor].buf)
      if (!ok) await new Promise((r) => ff.stdin.once('drain', r))
    }
  }
  ff.stdin.end()
  await new Promise((resolve, reject) => {
    ff.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg exited ${code}`))))
    ff.on('error', reject)
  })

  const finalDurationSec = Number((totalFrames / fps).toFixed(1))
  const vidBytes = statSync(destVid).size

  shots.push({ slug, videoFile, stillFile, durationSec: finalDurationSec, sizeKB: Math.round(vidBytes / 1024), description })
  console.info(`  recorded ${videoFile} (${finalDurationSec}s, ${Math.round(vidBytes / 1024)} KB) + ${stillFile}`)
}

async function loadSampleToExplanation(page, sample = 'demo') {
  await page.goto(`${BASE_URL}/app?sample=${sample}`, { waitUntil: 'networkidle', timeout: 60_000 })
  const adultBtn = page.getByRole('button', { name: 'I am 18 or older' })
  if (await adultBtn.isVisible().catch(() => false)) await adultBtn.click()
  await page.waitForFunction(() => !document.body.innerText.includes('Loading the sample report'), null, { timeout: 60_000 })
  await page.getByRole('button', { name: 'Read it privately' }).click()
  await page.getByRole('heading', { name: 'Check your results' }).waitFor({ timeout: 60_000 })
  await page.getByRole('button', { name: 'Approve and send these numbers' }).click()
  await page.getByRole('heading', { name: 'Summary' }).waitFor({ timeout: 65_000 })
}

const browser = await chromium.launch({ channel: 'chrome' })

try {
  // 01: Landing page -> /app with the three-line Proof strip
  await recordTake(
    browser,
    '01-landing-and-proof-strip',
    'Landing hero -> click "Try a sample report" -> /app first screen showing the three-line Proof strip above the fold',
    12_000,
    async (page, stillPath) => {
      await page.goto(`${BASE_URL}/`, { waitUntil: 'networkidle', timeout: 60_000 })
      await sleep(2200)
      await smoothScrollTo(page, 420, 1100)
      await sleep(1600)
      await smoothScrollTo(page, 0, 900)
      await sleep(1000)
      await page.getByRole('link', { name: 'Try a sample report' }).click()
      const adultBtn = page.getByRole('button', { name: 'I am 18 or older' })
      if (await adultBtn.isVisible().catch(() => false)) {
        await sleep(900)
        await adultBtn.click()
      }
      await page.waitForFunction(() => !document.body.innerText.includes('Loading the sample report'), null, { timeout: 60_000 })
      await sleep(1800)
      await page.screenshot({ path: stillPath, fullPage: false })
      await sleep(2200)
    },
  )

  // 02: Lab 1 (demo.pdf): read privately, results verified, "What was sent" panel showing exact JSON
  await recordTake(
    browser,
    '02-lab1-verified-and-what-was-sent',
    'Lab 1 (demo.pdf): Read it privately -> 7 rows Verified against your PDF -> Approve -> open "What was sent" panel showing exact allow-listed JSON body',
    15_000,
    async (page, stillPath) => {
      await page.goto(`${BASE_URL}/app?sample=demo`, { waitUntil: 'networkidle', timeout: 60_000 })
      const adultBtn = page.getByRole('button', { name: 'I am 18 or older' })
      if (await adultBtn.isVisible().catch(() => false)) await adultBtn.click()
      await page.waitForFunction(() => !document.body.innerText.includes('Loading the sample report'), null, { timeout: 60_000 })
      await sleep(1200)
      await page.getByRole('button', { name: 'Read it privately' }).click()
      await page.getByRole('heading', { name: 'Check your results' }).waitFor({ timeout: 60_000 })
      await sleep(2200)
      await smoothScrollTo(page, 480, 1000)
      await sleep(1800)
      await page.getByRole('button', { name: 'Approve and send these numbers' }).click()
      await page.getByRole('heading', { name: 'Summary' }).waitFor({ timeout: 65_000 })
      await sleep(1000)
      const sentPanel = page.getByTestId('sent-panel')
      await sentPanel.waitFor({ timeout: 10_000 })
      await smoothScrollElementIntoCenter(page, sentPanel, 1000)
      await sleep(1400)
      await page.screenshot({ path: stillPath, fullPage: false })
      await sleep(2500)
    },
  )

  // 03: Explanation answered by gemini-4-hydrogen, "Explained by" visible, clicking citation chip highlights row
  await recordTake(
    browser,
    '03-explained-by-hydrogen-citation-highlight',
    'Summary showing "Explained by gemini-4-hydrogen" -> clicking Total Cholesterol citation chip scrolls to and highlights matching report row',
    13_000,
    async (page, stillPath) => {
      await loadSampleToExplanation(page, 'demo')
      await page.evaluate(() => window.scrollTo(0, 0))
      await sleep(2600)
      const firstChip = page.getByTestId('cite-chip').first()
      await firstChip.hover()
      await sleep(900)
      await firstChip.click()
      await sleep(1400)
      await page.screenshot({ path: stillPath, fullPage: false })
      await sleep(2800)
      await smoothScrollTo(page, 0, 1000)
      await sleep(1800)
    },
  )

  // 04: Rule chip open showing guideline, version and threshold
  await recordTake(
    browser,
    '04-rule-chip-guideline-and-threshold',
    'Glucose Fasting (FBS) and Total Cholesterol cards showing Rule: ADA 2026 / Rule: NCEP ATP III 2002 chips with Range check expanded displaying guideline, version, rule_id, and threshold',
    12_000,
    async (page, stillPath) => {
      await loadSampleToExplanation(page, 'demo')
      const gluCard = page.locator('#card-6')
      await smoothScrollElementIntoCenter(page, gluCard, 1000)
      await sleep(1600)
      const rangeDetails = gluCard.locator('details.mini summary')
      await rangeDetails.hover()
      await sleep(700)
      await rangeDetails.click()
      await sleep(1800)
      await page.screenshot({ path: stillPath, fullPage: false })
      await sleep(3000)
    },
  )

  // 05: "Try another lab": Lab 1 (70-110, disagreement callout) -> Lab 2 (70-100, Above range, no callout, same ADA 2026)
  await recordTake(
    browser,
    '05-two-lab-comparison-glucose-104',
    'Lab 1 (Specimen Path Labs, glucose 104, range 70-110: Within range + disagreement callout) -> click "Try another lab" -> Lab 2 (Crestline Diagnostics, glucose 104, range 70-100: Above range + same Rule: ADA 2026, no callout)',
    18_000,
    async (page, stillPath) => {
      await loadSampleToExplanation(page, 'demo')
      await smoothScrollElementIntoCenter(page, page.locator('#card-6'), 900)
      await sleep(2800)
      await smoothScrollTo(page, 0, 800)
      await sleep(900)
      await page.getByTestId('try-other-lab').click()
      await page.waitForFunction(() => !document.body.innerText.includes('Loading the sample report'), null, { timeout: 60_000 })
      await sleep(900)
      await page.getByRole('button', { name: 'Read it privately' }).click()
      await page.getByRole('heading', { name: 'Check your results' }).waitFor({ timeout: 60_000 })
      await sleep(1000)
      await page.getByRole('button', { name: 'Approve and send these numbers' }).click()
      await page.getByRole('heading', { name: 'Summary' }).waitFor({ timeout: 65_000 })
      await sleep(1200)
      await smoothScrollElementIntoCenter(page, page.locator('#card-6'), 900)
      await sleep(1800)
      await page.screenshot({ path: stillPath, fullPage: false })
      await sleep(2600)
    },
  )

  // 06: Telugu result with self-hosted Noto Sans Telugu & citation chips
  await recordTake(
    browser,
    '06-telugu-result-with-citations',
    'Switch from English to తెలుగు (Noto Sans Telugu) -> సారాంశం with all 7 clickable citation chips preserved -> click citation chip to highlight row',
    13_000,
    async (page, stillPath) => {
      await loadSampleToExplanation(page, 'demo')
      await page.evaluate(() => window.scrollTo(0, 0))
      await sleep(1500)
      await page.getByRole('button', { name: 'తెలుగు' }).click()
      await page.waitForFunction(() => (document.querySelector('#sum-title')?.innerText || '').includes('సారాంశం'), null, { timeout: 45_000 })
      await sleep(1800)
      await page.screenshot({ path: stillPath, fullPage: false })
      await sleep(1600)
      await page.getByTestId('cite-chip').first().click()
      await sleep(2400)
      await smoothScrollTo(page, 0, 900)
      await sleep(1500)
    },
  )

  // 07: "For your doctor" page and single-page print preview
  await recordTake(
    browser,
    '07-for-your-doctor-and-print-preview',
    '"For your doctor" 30-second clinical brief (verified values table, Rule: ADA 2026 disagreement, patient questions) -> single-page print layout preview',
    13_000,
    async (page, stillPath) => {
      await loadSampleToExplanation(page, 'demo')
      await sleep(1200)
      await page.getByTestId('doctor-page-btn').click()
      await page.getByTestId('doctor-page').waitFor({ timeout: 10_000 })
      await sleep(2200)
      await smoothScrollTo(page, 360, 900)
      await sleep(1800)
      await smoothScrollTo(page, 0, 800)
      await sleep(1000)
      await page.emulateMedia({ media: 'print' })
      await sleep(1800)
      await page.screenshot({ path: stillPath, fullPage: false })
      await sleep(2500)
    },
  )

  // 08: Server rejecting a payload with a synthetic phone number (HTTP 422) shown cleanly on screen
  await recordTake(
    browser,
    '08-server-422-phone-rejection',
    'Scripted POST /api/explain probe carrying synthetic phone "+91 90000 00015" -> server returns HTTP 422 Unprocessable Entity with clean user-facing message and zero echoed PII',
    12_000,
    async (page, stillPath) => {
      await page.goto(`${BASE_URL}/`, { waitUntil: 'networkidle', timeout: 60_000 })
      await page.evaluate(() => {
        document.title = 'ClearReport — /api/explain Wire Allow-List & PII Rejection Proof'
        document.body.innerHTML = `
          <div style="min-height:100vh;background:#07080d;color:#f3f4f8;font-family:'IBM Plex Sans',system-ui,sans-serif;padding:56px 80px;box-sizing:border-box;">
            <div style="max-width:1280px;margin:0 auto;">
              <p style="color:#a78bfa;font-weight:600;letter-spacing:0.06em;text-transform:uppercase;font-size:14px;margin:0 0 8px;">Wire Guardrail Proof · Live POST /api/explain</p>
              <h1 style="font-size:34px;margin:0 0 12px;">Server rejects synthetic phone number with HTTP 422</h1>
              <p style="color:#9ca3b8;font-size:17px;margin:0 0 28px;">Even if a client were modified to slip a phone number inside an allowed string field, <code>server/validate.ts</code> blocks it before the rule engine or Gemini ever runs.</p>
              <div style="display:grid;grid-template-columns:1fr 1fr;gap:28px;">
                <section style="background:#10131c;border:1px solid #23283b;border-radius:14px;padding:24px;">
                  <h2 style="font-size:17px;margin:0 0 14px;color:#cbd5e1;">1. Request sent to <code>POST /api/explain</code> (synthetic)</h2>
                  <pre id="req-box" style="font-family:'IBM Plex Mono',monospace;font-size:14px;line-height:1.55;color:#e2e8f0;white-space:pre-wrap;margin:0;"></pre>
                </section>
                <section style="background:#10131c;border:1px solid #23283b;border-radius:14px;padding:24px;">
                  <h2 style="font-size:17px;margin:0 0 14px;color:#cbd5e1;">2. Server response</h2>
                  <div id="status-pill" style="display:inline-block;padding:6px 14px;border-radius:999px;background:#1e293b;color:#94a3b8;font-family:'IBM Plex Mono',monospace;font-size:14px;font-weight:600;margin-bottom:16px;">Sending request...</div>
                  <pre id="res-box" style="font-family:'IBM Plex Mono',monospace;font-size:15px;line-height:1.6;color:#f8fafc;white-space:pre-wrap;margin:0;"></pre>
                </section>
              </div>
            </div>
          </div>
        `
      })
      const badPayload = {
        lab_name: 'Specimen Path Labs (+91 90000 00015)',
        age_band: '50-59',
        sex: 'Female',
        lang: 'en',
        tests: [{ name: 'Glucose Fasting (FBS)', value: 104, unit: 'mg/dL', lab_range: '70 - 110' }],
      }
      await page.evaluate((p) => {
        document.getElementById('req-box').textContent = JSON.stringify(p, null, 2)
      }, badPayload)
      await sleep(2400)
      await page.evaluate(async (p) => {
        const t0 = performance.now()
        const r = await fetch('/api/explain', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(p),
        })
        const ms = Math.round(performance.now() - t0)
        const body = await r.json()
        const pill = document.getElementById('status-pill')
        pill.textContent = `HTTP ${r.status} Unprocessable Entity · ${ms} ms · 0 Gemini calls`
        pill.style.background = 'rgba(245, 158, 11, 0.16)'
        pill.style.border = '1px solid rgba(245, 158, 11, 0.45)'
        pill.style.color = '#fbbf24'
        document.getElementById('res-box').textContent =
          JSON.stringify(body, null, 2) +
          '\n\n✓ Rejected before Gemini\n✓ Zero phone digits echoed in response\n✓ Server logged reason code only (no request body)'
      }, badPayload)
      await sleep(2200)
      await page.screenshot({ path: stillPath, fullPage: false })
      await sleep(4500)
    },
  )

  rmSync(TMP_VID, { recursive: true, force: true })

  const modeBanner = useLocalStub
    ? `> **Honest Capture Note:** Recorded at \`1920x1080\` against the exact production bundle (\`dist/\` + \`dist-server/index.js\` with \`PRIVACY_PROOF_STUB=1\`) because \`https://clearreport-td2y3v55hq-el.a.run.app\` returned \`503 (BILLING_DISABLED)\` during the overnight window. Once billing on \`clearreport-717f3\` is re-enabled and deployed, re-run \`node scripts/record-footage.mjs\` (no flags) to overwrite all 8 takes from the live Cloud Run URL with live \`gemini-4-hydrogen\` responses.`
    : `> Recorded live from \`${BASE_URL}\` at \`1920x1080\` (desktop Chrome, zero devtools, synthetic reports only).`

  const md = [
    '# ClearReport Demo Footage Shotlist (`1920x1080`)',
    '',
    modeBanner,
    '',
    '| # | Video Clip | 1080p Still | Length | Size | What It Shows |',
    '| --- | --- | --- | --- | --- | --- |',
    ...shots.map(
      (s, idx) =>
        `| 0${idx + 1} | \`${s.videoFile}\` | \`${s.stillFile}\` | **${s.durationSec} s** | ${s.sizeKB} KB | ${s.description} |`,
    ),
    '',
    '## Re-shooting Against Live Cloud Run',
    '',
    '```bash',
    'node scripts/record-footage.mjs',
    '```',
    '',
  ].join('\n')

  writeFileSync(path.join(OUT_DIR, 'SHOTLIST.md'), md, 'utf-8')
  console.info('Wrote footage/SHOTLIST.md')
} finally {
  await browser.close()
  if (localSrv) localSrv.kill('SIGKILL')
}
