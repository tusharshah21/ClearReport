import { ApiError, postApi } from './api'
import { isDailyLimit } from './retry'
import { contextBlocks, fixFromRow, parseRow, rowFor, skippedRows, type TextLine } from './textrows'

export type LanguageModelMonitorEvent = { loaded?: number; total?: number }
export type LanguageModelMonitor = {
  addEventListener(type: 'downloadprogress', listener: (e: LanguageModelMonitorEvent) => void): void
}
export type LanguageModelCreateOptions = {
  expectedInputs?: { type: 'text' | 'image'; languages?: string[] }[]
  expectedOutputs?: { type: 'text'; languages?: string[] }[]
  monitor?: (m: LanguageModelMonitor) => void
}
export type LanguageModelPromptInput =
  | string
  | { role: 'user'; content: ({ type: 'text'; value: string } | { type: 'image'; value: ImageBitmapSource })[] }[]
export type LanguageModelSession = {
  prompt(input: LanguageModelPromptInput, options?: { responseConstraint?: object; signal?: AbortSignal }): Promise<string>
  destroy?(): void
}
export type LanguageModelGlobal = {
  availability(options?: LanguageModelCreateOptions): Promise<string>
  create(options?: LanguageModelCreateOptions): Promise<LanguageModelSession>
}

declare global {
  interface Window {
    LanguageModel?: LanguageModelGlobal
  }
  const LanguageModel: LanguageModelGlobal | undefined
}

const num = { type: ['number', 'null'] }
const str = { type: ['string', 'null'] }
const TESTS = {
  type: 'array',
  items: {
    type: 'object',
    properties: {
      name: { type: 'string' },
      value: num,
      unit: str,
      ref_low: num,
      ref_high: num,
      ref_text: str,
      printed_flag: { type: ['string', 'null'], enum: ['H', 'L', null] },
      legible: { type: 'boolean' },
    },
    required: ['name', 'value', 'unit', 'ref_low', 'ref_high', 'ref_text', 'printed_flag', 'legible'],
  },
}
const PII = {
  type: 'object',
  properties: { patient_name: str, age: str, sex: str, patient_id: str, phone: str, doctor_name: str },
  required: ['patient_name', 'age', 'sex', 'patient_id', 'phone', 'doctor_name'],
}

// Same shape as test-data/ground-truth/*.json. "header" + "tests" is the split fallback.
export const SCHEMAS = {
  full: { type: 'object', properties: { lab_name: str, pii: PII, tests: TESTS }, required: ['lab_name', 'pii', 'tests'] },
  header: { type: 'object', properties: { lab_name: str, pii: PII }, required: ['lab_name', 'pii'] },
  tests: { type: 'object', properties: { tests: TESTS }, required: ['tests'] },
} as const
export type Part = keyof typeof SCHEMAS

const RULES = `Copy values exactly as printed. Use null for anything not printed.
name is only the test's own name as printed, without section headings or method lines.
ref_text is the reference interval exactly as printed. ref_low/ref_high are its numeric bounds ("< 200" means ref_low null, ref_high 200; "> 40" means ref_low 40, ref_high null).
printed_flag is "H" or "L" only if the report itself marks the result (H/L, High/Low, arrows), else null. Do not judge values yourself.
Numbers without thousands separators.
legible: false if ANY digit, decimal point or sign of the value or the reference interval is unclear, covered (by a stamp, watermark, fold, glare or mark) or cut off. In that case set value to null (and the affected range bound to null). Never guess or reconstruct a digit. Otherwise legible: true.`
export const PROMPTS: Record<Part, string> = {
  full: `This is a photo of a blood test report. Extract the lab name, the patient identity fields and every test row as JSON.\n${RULES}`,
  header: `This is a photo of a blood test report. Extract only the lab name and the patient identity fields (name, age, sex, patient/lab ID, phone, referring doctor) as JSON. Copy exactly as printed; null if absent.`,
  tests: `This is a photo of a blood test report. Extract every test row from the results table(s) as JSON. Ignore the patient details.\n${RULES}`,
}

export type Mode = 'device' | 'cloud'
// Shared with the availability check so it asks Chrome about exactly what extraction needs.
export const DEVICE_CREATE_OPTIONS: LanguageModelCreateOptions = {
  expectedInputs: [{ type: 'text', languages: ['en'] }, { type: 'image' }],
  expectedOutputs: [{ type: 'text', languages: ['en'] }],
}
export const TEXT_CREATE_OPTIONS: LanguageModelCreateOptions = {
  expectedInputs: [{ type: 'text', languages: ['en'] }],
  expectedOutputs: [{ type: 'text', languages: ['en'] }],
}

export const toB64 = (b: Blob) =>
  new Promise<string>((ok, fail) => {
    const r = new FileReader()
    r.onload = () => ok((r.result as string).split(',')[1])
    r.onerror = () => fail(r.error)
    r.readAsDataURL(b)
  })

async function createDeviceSession(options: LanguageModelCreateOptions, onDownload?: (v: number) => void): Promise<LanguageModelSession> {
  if (typeof LanguageModel === 'undefined') {
    throw new Error("Chrome's built-in on-device AI is not available in this browser.")
  }
  return LanguageModel.create({
    ...options,
    ...(onDownload
      ? {
          monitor(m) {
            m.addEventListener('downloadprogress', (e) => {
              const frac = typeof e.loaded === 'number' ? (e.total && e.total > 1 ? e.loaded / e.total : e.loaded) : 0
              onDownload(Math.min(1, Math.max(0, frac)))
            })
          },
        }
      : {}),
  })
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms)
    }),
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer)
  })
}

async function promptDeviceText(prompt: string, text: string, schema: object, timeoutMs: number): Promise<string> {
  const session = await createDeviceSession(TEXT_CREATE_OPTIONS)
  try {
    return await withTimeout(session.prompt([prompt, text].join('\n\n'), { responseConstraint: schema }), timeoutMs, `on-device call took over ${Math.round(timeoutMs / 1000)} s`)
  } finally {
    session.destroy?.()
  }
}

export async function initDeviceImageModel(onDownload?: (v: number) => void): Promise<void> {
  const session = await createDeviceSession(DEVICE_CREATE_OPTIONS, onDownload)
  session.destroy?.()
}

export type Call = {
  part: Part
  source: string | null
  latency_ms: number
  output_chars: number
  ok: boolean
  error?: string
  status?: number
  code?: string
  raw?: string
  retries?: number
  model?: string
}
export type Run = {
  report: string
  mode: Mode
  strategy: 'single' | 'split' | 'pages' | 'rows'
  at: string
  latency_ms: number
  output_chars: number
  ok: boolean
  calls: Call[]
  output: unknown
  page_strategies?: (string | null)[]
  skipped_pages?: number[]
  trust?: unknown[]
  sent?: string[]
}
type Image = { mimeType: string; data: string }
type Out = { lab_name?: unknown; pii?: Record<string, unknown>; tests?: unknown[] }

// Cloud pages run 3 at a time; on-device stays one at a time (one local session, and a device failure must never be hidden by parallel work).
const CONCURRENCY: Record<Mode, number> = { cloud: 3, device: 1 }

function stopSplitting(c: Call | undefined): boolean {
  if (!c) return false
  if (c.code === 'DAILY_LIMIT' || isDailyLimit(c.error)) return true
  return c.status === 422 || c.status === 429 || c.status === 413 || c.status === 403
}

// One call per page (single, then split if that fails, always the same mode), merged in page order.
// Header fields take the first non-null value across pages; test rows are concatenated.
// Pages without results are dropped by the caller before this (pdf.ts pagesWithResults). onProgress(done, total) after each page.
export async function extractDoc(report: string, mode: Mode, pages: Image[], onProgress?: (done: number, total: number) => void): Promise<Run> {
  const t0 = performance.now()
  const runs: (Run | null)[] = pages.map(() => null)
  let next = 0, done = 0, failed = false
  const worker = async () => {
    while (!failed && next < pages.length) {
      const i = next++
      let r = await extract(report, mode, 'single', pages[i])
      if (!r.ok && !stopSplitting(r.calls.at(-1))) {
        const first = r
        r = await extract(report, mode, 'split', pages[i])
        r = { ...r, calls: [...first.calls, ...r.calls], latency_ms: first.latency_ms + r.latency_ms, output_chars: first.output_chars + r.output_chars }
      }
      runs[i] = r
      if (!r.ok) failed = true
      onProgress?.(++done, pages.length)
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY[mode], pages.length) }, worker))
  if (pages.length === 1) return runs[0]!
  const ok = runs.every((r) => r?.ok)
  const outs = runs.map((r) => (r?.output ?? {}) as Out)
  const pii: Record<string, unknown> = {}
  for (const o of outs) for (const [k, v] of Object.entries(o.pii ?? {})) pii[k] ??= v ?? undefined
  return {
    report,
    mode,
    strategy: 'pages',
    at: new Date().toISOString(),
    ok,
    calls: runs.flatMap((r) => r?.calls ?? []),
    page_strategies: runs.map((r) => r?.strategy ?? null),
    latency_ms: Math.round(performance.now() - t0),
    output_chars: runs.reduce((s, r) => s + (r?.output_chars ?? 0), 0),
    output: ok
      ? {
          lab_name: outs.map((o) => o.lab_name).find((v) => v) ?? null,
          pii: Object.fromEntries(Object.entries(pii).map(([k, v]) => [k, v ?? null])),
          tests: outs.flatMap((o, i) => (o.tests ?? []).map((t) => ({ ...(t as object), page: i }))),
        }
      : null,
  }
}

type ExtractApiResponse = { json: Record<string, unknown>; model: string; output_chars: number; retries?: number }

async function call(mode: Mode, part: Part, image: Image): Promise<{ c: Call; json?: Record<string, unknown> }> {
  return callOnce(mode, part, image)
}

async function callOnce(mode: Mode, part: Part, image: Image): Promise<{ c: Call; json?: Record<string, unknown> }> {
  const t0 = performance.now()
  if (mode === 'cloud') {
    try {
      const res = await postApi<ExtractApiResponse>('/api/extract', {
        part,
        mimeType: image.mimeType,
        data: image.data,
      })
      return {
        c: {
          part,
          source: 'in_cloud',
          latency_ms: Math.round(performance.now() - t0),
          output_chars: res.output_chars,
          ok: true,
          model: res.model,
          retries: res.retries ?? 0,
        },
        json: res.json,
      }
    } catch (err) {
      const status = err instanceof ApiError ? err.status : undefined
      const code = err instanceof ApiError ? err.code : undefined
      const msg = err instanceof Error ? err.message : String(err)
      return {
        c: {
          part,
          source: null,
          latency_ms: Math.round(performance.now() - t0),
          output_chars: 0,
          ok: false,
          error: msg,
          retries: 0,
          ...(status !== undefined ? { status } : {}),
          ...(code !== undefined ? { code } : {}),
        },
      }
    }
  }

  // On-device multimodal extraction via Chrome's built-in LanguageModel API. Never touches the cloud.
  let session: LanguageModelSession | null = null
  let bitmap: ImageBitmap | null = null
  try {
    const bin = atob(image.data)
    const bytes = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
    bitmap = await createImageBitmap(new Blob([bytes], { type: image.mimeType }))
    session = await createDeviceSession(DEVICE_CREATE_OPTIONS)
    const raw = await session.prompt(
      [
        {
          role: 'user',
          content: [
            { type: 'text', value: PROMPTS[part] },
            { type: 'image', value: bitmap },
          ],
        },
      ],
      { responseConstraint: SCHEMAS[part] },
    )
    const c: Call = { part, source: 'on_device', latency_ms: Math.round(performance.now() - t0), output_chars: raw.length, ok: true, raw, retries: 0 }
    try {
      return { c, json: JSON.parse(raw) as Record<string, unknown> }
    } catch (e) {
      return { c: { ...c, ok: false, error: `JSON parse: ${(e as Error).message}` } }
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    return { c: { part, source: null, latency_ms: Math.round(performance.now() - t0), output_chars: 0, ok: false, error: msg, retries: 0 } }
  } finally {
    bitmap?.close()
    session?.destroy?.()
  }
}

export async function extract(report: string, mode: Mode, strategy: Run['strategy'], image: Image): Promise<Run> {
  // Split = two calls with the SAME mode (a device retry never touches the cloud) and the same SCHEMAS.
  const parts: Part[] = strategy === 'single' ? ['full'] : ['header', 'tests']
  const results = []
  for (const p of parts) {
    results.push(await call(mode, p, image))
    if (stopSplitting(results.at(-1)!.c)) break
  }
  const calls = results.map((r) => r.c)
  const ok = calls.every((c) => c.ok)
  return {
    report,
    mode,
    strategy,
    at: new Date().toISOString(),
    ok,
    calls,
    latency_ms: calls.reduce((s, c) => s + c.latency_ms, 0),
    output_chars: calls.reduce((s, c) => s + c.output_chars, 0),
    output: ok ? Object.assign({}, ...results.map((r) => r.json)) : null,
  }
}

// ---- Path 2 helper: the on-device model points out personal details in OCR lines that are not result rows ----
// On-device only; the OCR text never goes to the cloud. Suggestions only.
const PII_KINDS = ['patient_name', 'patient_id', 'phone', 'address', 'doctor_name', 'date_of_birth']
const PII_SCHEMA = {
  type: 'object',
  required: ['found'],
  properties: {
    found: {
      type: 'array',
      items: {
        type: 'object',
        required: ['line', 'text', 'kind'],
        properties: { line: { type: 'integer' }, text: { type: 'string' }, kind: { type: 'string', enum: PII_KINDS } },
      },
    },
  },
}
const PII_PROMPT = `Below are numbered lines from the header, footer and signature areas of a blood test report, read by OCR (expect typos).
List every piece of personal information about the patient, and the referring doctor's name, even when it has no label:
patient name, patient ID / registration / sample / UHID number, phone number, the patient's home address, doctor's name, date of birth.
Do not list the lab's own name, address, phone or website, report or collection dates, test names, results, or label words like "Name:".
For each item give the line number and the exact words as printed on that line.`

export type PiiFind = { line: number; text: string; kind: string }
export async function findPersonal(lines: string[]): Promise<{ found: PiiFind[]; calls: number; ms: number }> {
  const t0 = performance.now()
  // At most 60 lines in two calls; a page with more header/footer text than that is cut, rules still cover it.
  const take = lines.slice(0, 60)
  const size = take.length > 30 ? Math.ceil(take.length / 2) : take.length
  const found: PiiFind[] = []
  let calls = 0
  for (let i = 0; i < take.length; i += size) {
    calls++
    const numbered = take
      .slice(i, i + size)
      .map((l, k) => `${i + k + 1}. ${l}`)
      .join('\n')
    const raw = await promptDeviceText(PII_PROMPT, numbered, PII_SCHEMA, 120_000)
    found.push(...((JSON.parse(raw) as { found?: PiiFind[] }).found ?? []))
  }
  return { found, calls, ms: Math.round(performance.now() - t0) }
}

// ---- Path 1: on-device model on TEXT rows (textrows.ts removes identity text before this is called) ----
const ROWS_PROMPT = `Each line below is one row of text from a blood test report table; "|" separates columns.
Extract every test result row as JSON. Skip headings, method names, notes and comments.
${RULES.split('\nlegible:')[0]}
legible: always true (this is printed text, not a photo).`
const BLOCK_PROMPT = `Below is part of a blood test report, as lines of text in reading order; "|" separates columns.
A test's name, its value and unit, and its reference range may be on the same line or on neighbouring lines (for example the name on one line, the value under it, and "Expected: ..." under that). When tests are printed side by side, the first column of each line belongs to one test and the next column to the next test.
Extract every test result as JSON, matching each value with its own name and range. Skip headings, method names, notes and comments.
${RULES.split('\nlegible:')[0]}
legible: always true (this is printed text, not a photo).`

// Warm-up, started when the user picks Path 1 or uploads a text PDF: download if needed, then one tiny call through
// Chrome's built-in LanguageModel API so weights stay loaded in memory for the real calls. No report text is in this call.
let warm: Promise<void> | null = null
let warmSession: LanguageModelSession | null = null
export const warmText = (onDownload?: (v: number) => void) =>
  (warm ??= (async () => {
    const s = await createDeviceSession(TEXT_CREATE_OPTIONS, onDownload)
    await s.prompt('Reply with an empty list of tests.', { responseConstraint: SCHEMAS.tests })
    warmSession = s
  })().catch((e) => {
    warmSession?.destroy?.()
    warmSession = null
    warm = null
    throw e
  }))

// Path 1. The deterministic parser (textrows.ts) reads every row it is sure about; only the rest go to the on-device
// model, grouped per page, one call at a time, always on-device (never the cloud). Each test records its method.
export async function extractRows(
  report: string,
  batches: { page: number; text: string }[],
  local: { age: string | null; sex: string | null; lab_name?: string | null; lines?: TextLine[] },
  onProgress?: (done: number, total: number) => void,
  beforeModel?: () => Promise<unknown>,
  parser = true,
): Promise<Run> {
  const t0 = performance.now()
  const calls: Call[] = []
  const tests: { page: number; [k: string]: unknown }[] = []
  const left: { page: number; rows: string[] }[] = []
  for (const b of batches)
    for (const r of b.text.split('\n')) {
      const p = parser ? parseRow(r, local.sex) : null // parser = false only on the spike page, to test the model path
      if (p) tests.push({ ...p, page: b.page, method: 'parser' })
      else {
        const last = left.at(-1)
        if (last?.page === b.page && last.rows.length < 10) last.rows.push(r)
        else left.push({ page: b.page, rows: [r] })
      }
    }
  const ask = async (text: string, prompt = ROWS_PROMPT): Promise<{ name: string; [k: string]: unknown }[] | null> => {
    const t1 = performance.now()
    let c: Call
    let out: { name: string; [k: string]: unknown }[] | null = null
    try {
      const raw = await promptDeviceText(prompt, text, SCHEMAS.tests, 180_000)
      c = { part: 'tests', source: 'on_device', latency_ms: Math.round(performance.now() - t1), output_chars: raw.length, ok: true, raw }
      out = (JSON.parse(raw) as { tests?: { name: string }[] }).tests ?? []
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      c = { part: 'tests', source: null, latency_ms: Math.round(performance.now() - t1), output_chars: 0, ok: false, error: msg }
    }
    calls.push(c)
    return c.ok ? out : null
  }
  let ok = true
  if (left.length) await beforeModel?.()
  if (local.lines) {
    // Each block: the rows the parser could not read with their neighbouring lines (names above, ranges below).
    const unread = new Set(left.flatMap((b) => b.rows))
    const blocks = contextBlocks(local.lines.filter((l) => left.some((b) => b.page === l.page)), (r) => unread.has(r))
    for (const [i, b] of blocks.entries()) {
      const got = await ask(b.lines.join('\n'), BLOCK_PROMPT)
      if (!got) {
        ok = false
        break
      } // a failed private read is reported, never retried in the cloud
      tests.push(
        ...got.map((t) => ({
          ...fixFromRow(t, rowFor(t.name, b.lines), local.sex),
          printed_flag: t.printed_flag === 'H' || t.printed_flag === 'L' ? t.printed_flag : null,
          page: b.page,
          method: 'model',
        })),
      )
      onProgress?.(i + 1, blocks.length)
    }
    left.length = 0
  }
  for (const [i, b] of left.entries()) {
    const got = await ask(b.rows.join('\n'))
    if (!got) {
      ok = false
      break
    } // a failed private read is reported, never retried in the cloud
    for (const r of skippedRows(b.rows, got.map((t) => t.name))) {
      const more = (await ask(r))?.filter((t) => rowFor(t.name, [r]))
      got.push(...(more?.length ? more : [{ name: r.split(' | ')[0], value: null, unit: null, ref_low: null, ref_high: null, ref_text: null, printed_flag: null, legible: false }]))
    }
    tests.push(...got.map((t) => ({ ...fixFromRow(t, rowFor(t.name, b.rows), local.sex), page: b.page, method: 'model' })))
    onProgress?.(i + 1, left.length)
  }
  tests.sort((a, b) => a.page - b.page) // stable: parser rows keep their order, model rows follow on the same page
  return {
    report,
    mode: 'device',
    strategy: 'rows',
    at: new Date().toISOString(),
    ok,
    calls,
    latency_ms: Math.round(performance.now() - t0),
    output_chars: calls.reduce((s, c) => s + c.output_chars, 0),
    // Identity never went to the model; age and sex were read locally and only become an age band and sex later.
    output: ok ? { lab_name: local.lab_name ?? null, pii: { patient_name: null, age: local.age, sex: local.sex, patient_id: null, phone: null, doctor_name: null }, tests } : null,
  }
}
