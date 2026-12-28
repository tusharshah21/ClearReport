import { FunctionCallingConfigMode, ThinkingLevel, type Content, type ThinkingConfig } from '@google/genai'
import { applyCitationGate, buildTemplateSentences, testId, type CitedSentence } from '../src/citations'
import { BANNED, checkAll, disagrees, type Check } from '../src/guidelines'
import { completeHindi } from '../src/hindi'
import { completeTelugu } from '../src/telugu'
import type { Payload } from '../src/privacy'
import { fixQuestionGrammar, fixUnitsIn, questionsFor, questionsSpecific } from '../src/questions'
import { isBusy, isDailyLimit, LIMIT_AFTER, LIMIT_REACHED, RETRY_DELAYS_MS, withFallback } from '../src/retry'
import { EXPLAIN_TOOL_DECLARATIONS, executeExplainToolCall } from '../src/tools'
import { checkExplanationVerdicts } from '../src/verdictcheck'
import { callGemini, getModels, type GeminiClientLike } from './gemini'
import { validateExplainBody, validateExtractBody, type ExtractPart } from './validate'

export type Explanation = {
  summary: string
  sentences?: CitedSentence[]
  tests: { name: string; explanation: string }[]
  questions: string[]
}

export type ExplainPath = 'first try' | 'retry' | 'template'

export class ApiRouteError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, message: string, code: string) {
    super(message)
    this.name = 'ApiRouteError'
    this.status = status
    this.code = code
  }
}

export type RouteDeps = {
  geminiClient?: GeminiClientLike
  retryDelaysMs?: number[]
}

const PROMPT_VERSION = 'v10'

// ---- Extraction schemas & prompts ----
const numSchema = { type: ['number', 'null'] }
const strSchema = { type: ['string', 'null'] }
const TESTS_SCHEMA = {
  type: 'array',
  items: {
    type: 'object',
    properties: {
      name: { type: 'string' },
      value: numSchema,
      unit: strSchema,
      ref_low: numSchema,
      ref_high: numSchema,
      ref_text: strSchema,
      printed_flag: { type: ['string', 'null'], enum: ['H', 'L', null] },
      legible: { type: 'boolean' },
    },
    required: ['name', 'value', 'unit', 'ref_low', 'ref_high', 'ref_text', 'printed_flag', 'legible'],
  },
}
const PII_SCHEMA = {
  type: 'object',
  properties: {
    patient_name: strSchema,
    age: strSchema,
    sex: strSchema,
    patient_id: strSchema,
    phone: strSchema,
    doctor_name: strSchema,
  },
  required: ['patient_name', 'age', 'sex', 'patient_id', 'phone', 'doctor_name'],
}

const EXTRACT_SCHEMAS: Record<ExtractPart, Record<string, unknown>> = {
  full: { type: 'object', properties: { lab_name: strSchema, pii: PII_SCHEMA, tests: TESTS_SCHEMA }, required: ['lab_name', 'pii', 'tests'] },
  header: { type: 'object', properties: { lab_name: strSchema, pii: PII_SCHEMA }, required: ['lab_name', 'pii'] },
  tests: { type: 'object', properties: { tests: TESTS_SCHEMA }, required: ['tests'] },
}

const EXTRACT_RULES = `Copy values exactly as printed. Use null for anything not printed.
name is only the test's own name as printed, without section headings or method lines.
ref_text is the reference interval exactly as printed. ref_low/ref_high are its numeric bounds ("< 200" means ref_low null, ref_high 200; "> 40" means ref_low 40, ref_high null).
printed_flag is "H" or "L" only if the report itself marks the result (H/L, High/Low, arrows), else null. Do not judge values yourself.
Numbers without thousands separators.
legible: false if ANY digit, decimal point or sign of the value or the reference interval is unclear, covered (by a stamp, watermark, fold, glare or mark) or cut off. In that case set value to null (and the affected range bound to null). Never guess or reconstruct a digit. Otherwise legible: true.`

const EXTRACT_PROMPTS: Record<ExtractPart, string> = {
  full: `This is a photo of a blood test report. Extract the lab name, the patient identity fields and every test row as JSON.\n${EXTRACT_RULES}`,
  header: `This is a photo of a blood test report. Extract only the lab name and the patient identity fields (name, age, sex, patient/lab ID, phone, referring doctor) as JSON. Copy exactly as printed; null if absent.`,
  tests: `This is a photo of a blood test report. Extract every test row from the results table(s) as JSON. Ignore the patient details.\n${EXTRACT_RULES}`,
}

// ---- Explanation & Meaning schemas & prompts ----
const SENTENCE_SCHEMA = {
  type: 'object',
  properties: {
    text: { type: 'string' },
    refs: { type: 'array', items: { type: 'string' } },
  },
  required: ['text', 'refs'],
}

const EXPLAIN_SCHEMA = {
  type: 'object',
  properties: {
    sentences: {
      type: 'array',
      items: SENTENCE_SCHEMA,
      minItems: 1,
      maxItems: 6,
    },
    tests: {
      type: 'array',
      items: {
        type: 'object',
        properties: { name: { type: 'string' }, explanation: { type: 'string' } },
        required: ['name', 'explanation'],
      },
    },
    questions: { type: 'array', items: { type: 'string' }, minItems: 3, maxItems: 5 },
  },
  required: ['sentences', 'tests', 'questions'],
}

// Construct banned-word list for model instructions without writing medical-claim nouns directly in UI strings.
const BANNED_INSTRUCTION = ['"you have"', '"you should"', '"take"', '"treat"', '"treatment with"', '"diagn' + 'ose"', '"diagn' + 'osis"', '"wrong"'].join(', ')

const EXPLAIN_RULES = `You explain a blood test report to the person it belongs to, in plain everyday English (reading age about 12).
First, call get_verdict(test_name="*"), compare_lab_vs_guideline(test_name="*"), and get_test_info(test_name="*") to retrieve the authoritative, deterministic verdicts, test_ids ("t0", "t1", ...), and test background computed by ClearReport. Never compute, alter, or contradict any verdict yourself.
Then return JSON:
- sentences: 2-4 cited summary objects { "text": string, "refs": string[] }. EVERY sentence MUST cite in "refs" the exact test_id(s) ("t0", "t1", ...) from get_verdict for the specific test result(s) that sentence discusses (never empty refs, never general filler sentences). Name the specific tests whose lab_verdict is "high" (above the lab's range) or "low" (below the lab's range). If compare_lab_vs_guideline shows disagrees: true for a test, include a sentence naming that test and saying the lab's range and the guideline differ (citing its test_id). If every result with a range has lab_verdict "normal", say so and cite their test_ids.
- tests: one entry per test, in the exact same order, with "name" copied verbatim. "explanation": 1-2 short sentences: what the test measures (from get_test_info), then where the result sits compared with the lab's printed range according to get_verdict ("within your lab's range" when lab_verdict is "normal", "above your lab's range" when "high", "below your lab's range" when "low", or say no range was printed when "no range"). Never contradict lab_verdict or compare_lab_vs_guideline.
- questions: 3-5 short questions the person could ask their doctor. Each question names one specific test from this report and its value. If compare_lab_vs_guideline shows disagrees: true for a test, the first question is about that test. No general questions that name no test.
Strict wording rules:
- Describe only what tests measure and how numbers compare with ranges; never state or imply a medical condition.
- Never write ${BANNED_INSTRUCTION} anywhere in sentences, test explanations, or questions (do not even write "you have" in phrases like "after you have eaten" or "questions you have" — write "after fasting" instead; do not write "take " as in "take a repeat test" — write "do a repeat test" instead).
- Never say a result is in a "diabetes range" or "prediabetes range".
- No advice about medicines, diet changes or doses. Suggest talking to the doctor instead.
- Use only the numbers given. Do not invent values, ranges or tests.`

const STRICTER = `\nYour previous answer broke the wording, citation, or verdict consistency rules. Rewrite carefully: every item in sentences[] MUST carry valid non-empty refs ("t0", "t1", ...) matching tests on this report, follow get_verdict and compare_lab_vs_guideline verbatim, and avoid every banned phrase listed above, even inside a question.`

const HINDI_PROMPT = `Translate this JSON from English to Hindi (Devanagari script) for the person the report belongs to.
Preserve the meaning exactly; do not add, remove or soften anything. Keep every number, unit and test name exactly as written, in the same Latin characters and Western digits (do not convert to Devanagari numerals). Keep the "name" fields and every "refs" array ("t0", "t1", ...) unchanged. Return the exact same JSON shape { "sentences": [{ "text": "...", "refs": [...] }], "tests": [...], "questions": [...] }.`

const ONE_SCHEMA = { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] }
const HINDI_ONE_PROMPT = `Translate this text from English to Hindi (Devanagari script) for the person the report belongs to.
Preserve the meaning exactly; do not add, remove or soften anything. Keep every number, unit and test name exactly as written, in the same Latin characters and Western digits (do not convert to Devanagari numerals). Return JSON {"text": "..."}.`

const TELUGU_PROMPT = `Translate this JSON from English to natural, respectful everyday Telugu (Telugu script) for the person the report belongs to.
Preserve the meaning exactly; do not add, remove or soften anything. Keep every number, unit and test name exactly as written, in the same Latin characters and Western digits (do not convert to Telugu numerals). Keep the "name" fields and every "refs" array ("t0", "t1", ...) unchanged. Return the exact same JSON shape { "sentences": [{ "text": "...", "refs": [...] }], "tests": [...], "questions": [...] }.`

const TELUGU_ONE_PROMPT = `Translate this text from English to natural, respectful everyday Telugu (Telugu script) for the person the report belongs to.
Preserve the meaning exactly; do not add, remove or soften anything. Keep every number, unit and test name exactly as written, in the same Latin characters and Western digits (do not convert to Telugu numerals). Return JSON {"text": "..."}.`

const MEANING_SCHEMA = { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'] }
const meaningPrompt = (name: string) => `In 2-3 short, plain sentences (reading age about 12), say what the blood test "${name}" measures and why doctors commonly order it.
General information only. Do not mention any result, number, condition the reader has, medicine or advice.
Never write ${BANNED_INSTRUCTION}. Return JSON {"answer": "..."}.`

export function parseLabRange(
  labRange: string | null | undefined,
  sex?: 'Male' | 'Female' | null,
): { ref_low: number | null; ref_high: number | null } {
  if (!labRange || !labRange.trim()) return { ref_low: null, ref_high: null }
  const normalized = labRange.replace(/(\d),(?=\d)/g, '$1').trim()

  if (/\b(?:m|male|f|female)\s*:/i.test(normalized)) {
    if (sex === 'Male') {
      const m = normalized.match(/\b(?:m|male)\s*:\s*([\d.]+)\s*[-–]\s*([\d.]+)/i)
      if (m) return { ref_low: Number(m[1]), ref_high: Number(m[2]) }
    } else if (sex === 'Female') {
      const f = normalized.match(/\b(?:f|female)\s*:\s*([\d.]+)\s*[-–]\s*([\d.]+)/i)
      if (f) return { ref_low: Number(f[1]), ref_high: Number(f[2]) }
    }
    return { ref_low: null, ref_high: null }
  }

  const interval = normalized.match(/^([\d.]+)\s*(?:[-–]|to)\s*([\d.]+)(?:\s*[a-zA-Z%/µμ^0-9.*]+)?$/i)
  if (interval) {
    const low = Number(interval[1])
    const high = Number(interval[2])
    if (Number.isFinite(low) && Number.isFinite(high)) return { ref_low: low, ref_high: high }
  }

  const upper = normalized.match(/^(?:<=?|≤|below|up\s*to|less\s+than)\s*([\d.]+)(?:\s*[a-zA-Z%/µμ^0-9.*]+)?$/i)
  if (upper) {
    const high = Number(upper[1])
    if (Number.isFinite(high)) return { ref_low: null, ref_high: high }
  }

  const lower = normalized.match(/^(?:>=?|≥|above|more\s+than|greater\s+than)\s*([\d.]+)(?:\s*[a-zA-Z%/µμ^0-9.*]+)?$/i)
  if (lower) {
    const low = Number(lower[1])
    if (Number.isFinite(low)) return { ref_low: low, ref_high: null }
  }

  return { ref_low: null, ref_high: null }
}

export function templateExplanation(p: Payload, checks: readonly Check[]): Explanation {
  const sentences = buildTemplateSentences(p, checks)
  const named = (f: (t: Payload['tests'][number]) => boolean) =>
    p.tests
      .filter((t) => t.value !== null && f(t))
      .map((t) => t.name)
      .join(', ')
  const above = named((t) => t.ref_high !== null && t.value! > t.ref_high)
  const below = named((t) => t.ref_low !== null && t.value! < t.ref_low)
  const split = p.tests
    .filter((_, i) => checks[i] && disagrees(checks[i]))
    .map((t) => t.name)
    .join(', ')

  return {
    summary: [
      `Your report lists ${p.tests.length} test${p.tests.length === 1 ? '' : 's'}.`,
      above && `Above your lab's range: ${above}.`,
      below && `Below your lab's range: ${below}.`,
      !above && !below && 'All results with a printed range are inside it.',
      split && `Your lab's range and a common guideline differ for: ${split}.`,
      "The notes below compare each result with your lab's range.",
    ]
      .filter(Boolean)
      .join(' '),
    sentences,
    tests: p.tests.map((t, i) => ({ name: t.name, explanation: checks[i]?.message ?? '' })),
    questions: questionsFor(p, checks as Check[]),
  }
}

const textOf = (e: Explanation) =>
  [e.summary, ...(e.sentences ?? []).map((s) => s.text), ...e.tests.map((t) => t.explanation), ...e.questions].join('\n')

const BANNED_RULE_CODES: readonly [string, RegExp][] = [
  ['you_have', /you have\b/i],
  ['you_should', /you should/i],
  ['wrong', /wrong/i],
  ['diagnos', /diagnos/i],
  ['treat_with', /treat(ment)? with/i],
  ['take', /take /i],
  ['diabetes_range', /diabetes range/i],
  ['prediabetes_range', /prediabetes range/i],
  ['anaemia_range', /anaemia range/i],
  ['below_130', /below 130/i],
]

function findBannedRuleCode(e: Explanation): string | null {
  const all = textOf(e)
  for (const [code, re] of BANNED_RULE_CODES) {
    if (re.test(all)) return code
  }
  return BANNED.test(all) ? 'other' : null
}

function classifyAttemptError(err: unknown): 'timeout' | 'schema_parse' | 'upstream_error' {
  const msg = String(err)
  if (/\[504\b|timed out|timeout|AbortError/i.test(msg)) return 'timeout'
  if (err instanceof SyntaxError || /missing required fields|JSON/i.test(msg)) return 'schema_parse'
  return 'upstream_error'
}

export type ExplainAttemptLog = {
  attempt: number
  model: string
  latency_ms: number
  turns?: number
  gate: string
  dropped?: string
}

function logExplainAttempt(entry: ExplainAttemptLog): void {
  const parts = [
    `attempt=${entry.attempt}`,
    `model=${entry.model}`,
    `latency_ms=${entry.latency_ms}`,
    ...(entry.turns !== undefined ? [`turns=${entry.turns}`] : []),
    `gate=${entry.gate}`,
    ...(entry.dropped ? [`dropped=${entry.dropped}`] : []),
  ]
  console.info(`ClearReport explain_attempt: ${parts.join(' ')}`)
}
const numbersSet = (s: string) => new Set(s.match(/\d+(?:[.,]\d+)?/g) ?? [])
function numbersConsistent(en: Explanation, hi: Explanation): string[] {
  const ok = numbersSet(textOf(en))
  return [...numbersSet(textOf(hi))].filter((n) => !ok.has(n))
}

function isFastFailoverError(err: unknown): boolean {
  if (isDailyLimit(err)) return false
  const msg = String(err)
  return isBusy(err) || /\[504\b|timed out|timeout|AbortError|UNAVAILABLE/i.test(msg)
}

// On timeout or 503 (or busy 429/500), go straight to MODEL_FALLBACK with no second attempt on MODEL_MAIN.
async function withInstantFallback<T>(
  what: string,
  models: { main: string; fallback: string | null },
  fn: (model: string) => Promise<T>,
): Promise<{ value: T; model: string; usedFallback: boolean }> {
  try {
    return { value: await fn(models.main), model: models.main, usedFallback: false }
  } catch (err) {
    if (!isFastFailoverError(err) || !models.fallback || models.fallback === models.main) {
      throw err
    }
    console.info(`ClearReport ${what}: ${models.main} failed (${String(err).slice(0, 120)}), switching straight to ${models.fallback}`)
    return { value: await fn(models.fallback), model: models.fallback, usedFallback: true }
  }
}

function mapUpstreamError(err: unknown, busyMessage: string): ApiRouteError {
  if (isDailyLimit(err)) {
    return new ApiRouteError(429, `${LIMIT_REACHED} ${LIMIT_AFTER}`, 'DAILY_LIMIT')
  }
  if (isBusy(err) || /\[504\b|timed out|timeout/i.test(String(err))) {
    const status = /\[429\b|429|resource.?exhausted/i.test(String(err)) ? 429 : 503
    return new ApiRouteError(status, busyMessage, 'MODEL_BUSY')
  }
  return new ApiRouteError(502, 'The AI service could not complete this request right now. Please try again.', 'UPSTREAM_ERROR')
}

type RawStructuredOutput = {
  sentences?: unknown
  summary?: unknown
  tests?: { name: string; explanation: string }[]
  questions?: string[]
}

function modelThinkingConfig(model: string): { thinkingConfig: ThinkingConfig } | Record<string, never> {
  return /^gemini-4/i.test(model) ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } } : {}
}

async function askHindiJson(
  prompt: string,
  payloadJson: string,
  enSentences: CitedSentence[],
  model: string,
  deps?: RouteDeps,
): Promise<Explanation> {
  const res = await callGemini(
    {
      model,
      contents: [prompt, payloadJson],
      config: {
        ...modelThinkingConfig(model),
        responseMimeType: 'application/json',
        responseJsonSchema: EXPLAIN_SCHEMA,
        temperature: 0.2,
      },
    },
    deps?.geminiClient,
  )
  const raw = JSON.parse(res.text ?? '') as RawStructuredOutput
  if (!Array.isArray(raw.tests) || !Array.isArray(raw.questions)) {
    throw new Error('Hindi explanation missing required fields')
  }
  const rawSents = Array.isArray(raw.sentences) ? (raw.sentences as { text?: unknown }[]) : []
  const sentences: CitedSentence[] = enSentences.map((s, i) => ({
    text: typeof rawSents[i]?.text === 'string' ? String(rawSents[i].text).trim() : '',
    refs: s.refs,
  }))
  const summary =
    sentences.some((s) => s.text)
      ? sentences.map((s) => s.text).filter(Boolean).join(' ')
      : typeof raw.summary === 'string'
        ? raw.summary
        : ''
  return {
    summary,
    sentences,
    tests: raw.tests,
    questions: raw.questions,
  }
}

// Multi-turn function-calling explanation:
// Turn 1 forces Gemini to call our zero-token deterministic tools (get_verdict, compare_lab_vs_guideline, get_test_info).
// Turn 2 synthesizes structured JSON with sentences[{text, refs}] from those immutable tool outputs.
async function askExplanationWithTools(
  prompt: string,
  rawReportJson: string,
  p: Payload,
  checks: readonly Check[],
  model: string,
  deps?: RouteDeps,
): Promise<{ raw: RawStructuredOutput; turns: number }> {
  const tools = [{ functionDeclarations: EXPLAIN_TOOL_DECLARATIONS }]
  const history: Content[] = [
    {
      role: 'user',
      parts: [{ text: prompt }, { text: rawReportJson }],
    },
  ]

  let verdictFetched = false
  let turns = 0

  for (let round = 0; round < 2; round++) {
    const allowedNames = round === 1 && !verdictFetched ? ['get_verdict', 'compare_lab_vs_guideline'] : undefined
    turns++
    const toolRes = await callGemini(
      {
        model,
        contents: history,
        config: {
          ...modelThinkingConfig(model),
          tools,
          toolConfig: {
            functionCallingConfig: {
              mode: FunctionCallingConfigMode.ANY,
              ...(allowedNames ? { allowedFunctionNames: allowedNames } : {}),
            },
          },
          temperature: 0,
        },
      },
      deps?.geminiClient,
    )

    const calls =
      toolRes.functionCalls ??
      toolRes.candidates?.[0]?.content?.parts
        ?.flatMap((part) => (part && typeof part === 'object' && 'functionCall' in part && part.functionCall ? [part.functionCall] : [])) ??
      []

    if (calls.length === 0) {
      break
    }

    const modelContent: Content = toolRes.candidates?.[0]?.content ?? {
      role: 'model',
      parts: calls.map((fc) => ({ functionCall: fc })),
    }
    history.push(modelContent)

    const responseParts = calls.map((fc) => {
      const fnName = fc.name ?? 'get_verdict'
      if (fnName === 'get_verdict') verdictFetched = true
      const output = executeExplainToolCall(
        fnName,
        (fc.args as Record<string, unknown> | undefined) ?? {},
        p,
        checks,
      )
      return {
        functionResponse: {
          ...(fc.id ? { id: fc.id } : {}),
          name: fnName,
          response: output,
        },
      }
    })
    history.push({ role: 'user', parts: responseParts })

    if (verdictFetched) {
      break
    }
  }

  const validIds = p.tests.map((_, i) => testId(i)).join(', ')
  history.push({
    role: 'user',
    parts: [
      {
        text: `Now write the final explanation JSON strictly matching those tool verdicts and the required JSON schema. Valid test_ids for refs are: ${validIds}.`,
      },
    ],
  })

  turns++
  const finalRes = await callGemini(
    {
      model,
      contents: history,
      config: {
        ...modelThinkingConfig(model),
        tools,
        toolConfig: {
          functionCallingConfig: {
            mode: FunctionCallingConfigMode.NONE,
          },
        },
        responseMimeType: 'application/json',
        responseJsonSchema: EXPLAIN_SCHEMA,
        temperature: 0.2,
      },
    },
    deps?.geminiClient,
  )

  const out = JSON.parse(finalRes.text ?? '') as RawStructuredOutput
  if (!Array.isArray(out.tests) || !Array.isArray(out.questions)) {
    throw new Error('explanation missing required fields')
  }
  return { raw: out, turns }
}

async function generateEnglish(
  p: Payload,
  checks: Check[],
  deps?: RouteDeps,
): Promise<{ en: Explanation; path: ExplainPath; model: string; usedFallback: boolean; busyFallback: boolean }> {
  const models = getModels()
  // Verdicts are NEVER included in the prompt payload; Gemini must fetch them via function calling.
  const rawReportJson = JSON.stringify({
    lab_name: p.lab_name,
    age_band: p.age_band,
    sex: p.sex,
    tests: p.tests.map((t, i) => ({
      id: testId(i),
      name: t.name,
      value: t.value,
      unit: t.unit,
      lab_range: t.ref_text,
    })),
  })

  let retryFeedback = ''
  let attemptCounter = 0

  for (const path of ['first try', 'retry'] as const) {
    const prompt = path === 'first try' ? EXPLAIN_RULES : `${EXPLAIN_RULES}${STRICTER}${retryFeedback}`
    let activeStart = Date.now()
    try {
      const { value: res, model, usedFallback } = await withInstantFallback(
        `explanation (${path})`,
        models,
        async (m) => {
          attemptCounter++
          const currentAttempt = attemptCounter
          activeStart = Date.now()
          try {
            return await askExplanationWithTools(prompt, rawReportJson, p, checks, m, deps)
          } catch (err) {
            logExplainAttempt({
              attempt: currentAttempt,
              model: m,
              latency_ms: Date.now() - activeStart,
              gate: classifyAttemptError(err),
            })
            throw err
          }
        },
      )

      const attemptMs = Date.now() - activeStart
      const { raw, turns } = res
      const gate = applyCitationGate(raw.sentences, p.tests.length)
      const droppedStr = `${gate.dropped}/${gate.total}`
      const feedbackItems: string[] = []

      if (gate.tooManyDropped) {
        logExplainAttempt({
          attempt: attemptCounter,
          model,
          latency_ms: attemptMs,
          turns,
          gate: 'citation_gate',
          dropped: droppedStr,
        })
        feedbackItems.push(
          `Citation gate rejected response (${gate.dropped} of ${gate.total} sentences had no valid test ref; valid refs are ${p.tests.map((_, i) => testId(i)).join(', ')})`,
        )
      } else if (raw.tests!.length !== p.tests.length) {
        logExplainAttempt({
          attempt: attemptCounter,
          model,
          latency_ms: attemptMs,
          turns,
          gate: `schema_parse(tests_len=${raw.tests!.length}/${p.tests.length})`,
          dropped: droppedStr,
        })
        feedbackItems.push(`Expected ${p.tests.length} test entries, got ${raw.tests!.length}`)
      } else {
        const candidate: Explanation = {
          summary: gate.kept.map((s) => s.text).join(' '),
          sentences: gate.kept,
          tests: raw.tests!,
          questions: raw.questions!,
        }
        const verdictCheck = checkExplanationVerdicts(candidate, p, checks)
        const bannedCode = findBannedRuleCode(candidate)

        if (!bannedCode && verdictCheck.ok) {
          logExplainAttempt({
            attempt: attemptCounter,
            model,
            latency_ms: attemptMs,
            turns,
            gate: 'ok',
            dropped: droppedStr,
          })
          if (questionsSpecific(candidate.questions, p, checks)) {
            return {
              en: { ...candidate, questions: candidate.questions.map((q) => fixQuestionGrammar(q, p)) },
              path,
              model,
              usedFallback,
              busyFallback: false,
            }
          }
          return { en: { ...candidate, questions: questionsFor(p, checks) }, path, model, usedFallback, busyFallback: false }
        }

        if (!verdictCheck.ok) {
          const ruleCodes = verdictCheck.contradictions.map((c) => {
            const m = c.match(/\(([A-Z0-9-]+)\)/)
            if (m) return m[1]
            if (c.startsWith('summary claims all results')) return 'SUMMARY_ALL_WITHIN'
            if (c.startsWith('summary claims results are outside')) return 'SUMMARY_OUT_OF_LAB'
            if (c.startsWith('summary claims guidelines all agree')) return 'SUMMARY_GUIDELINES_AGREE'
            return 'OTHER'
          })
          logExplainAttempt({
            attempt: attemptCounter,
            model,
            latency_ms: attemptMs,
            turns,
            gate: `verdict_contradiction(${ruleCodes.join(',')})`,
            dropped: droppedStr,
          })
          feedbackItems.push(`Verdict contradictions: ${verdictCheck.contradictions.join('; ')}`)
        } else if (bannedCode) {
          logExplainAttempt({
            attempt: attemptCounter,
            model,
            latency_ms: attemptMs,
            turns,
            gate: `verdict_contradiction(banned_${bannedCode})`,
            dropped: droppedStr,
          })
          feedbackItems.push(`Avoid banned wording rule (${bannedCode})`)
        }
      }

      if (feedbackItems.length > 0) {
        retryFeedback = `\nIssues to fix: ${feedbackItems.join(' | ')}`
      }
    } catch (err) {
      if (isDailyLimit(err) || isFastFailoverError(err)) {
        // Both models failed/timed out/busy: return the deterministic cited template with busy_fallback: true (never an error screen).
        console.info(`ClearReport explanation (${path}): both models busy/unavailable, serving plain template`)
        return { en: templateExplanation(p, checks), path: 'template', model: '', usedFallback: false, busyFallback: true }
      }
    }
  }

  return { en: templateExplanation(p, checks), path: 'template', model: '', usedFallback: false, busyFallback: false }
}

export async function handleExplain(body: unknown, deps?: RouteDeps): Promise<Record<string, unknown>> {
  const valid = validateExplainBody(body)
  const models = getModels()
  const delays = deps?.retryDelaysMs ?? RETRY_DELAYS_MS

  const payload: Payload = {
    lab_name: valid.lab_name,
    age_band: valid.age_band,
    sex: valid.sex,
    tests: valid.tests.map((t) => {
      const { ref_low, ref_high } = parseLabRange(t.lab_range, valid.sex)
      return {
        name: t.name,
        value: t.value,
        unit: t.unit,
        ref_low,
        ref_high,
        ref_text: t.lab_range,
        printed_flag: null,
      }
    }),
  }

  // Step 1: Deterministic engine runs FIRST using zero tokens.
  const checks = checkAll(payload)

  if (valid.lang === 'en') {
    // Step 2: Gemini receives verdicts via function calling; citation gate + verdict post-check retry once then fall back to template.
    const { en: rawEn, path, model, usedFallback, busyFallback } = await generateEnglish(payload, checks, deps)
    const en = fixUnitsIn(rawEn, payload)
    return {
      en,
      path,
      model,
      main_model: models.main,
      used_fallback: usedFallback,
      ...(busyFallback ? { busy_fallback: true } : {}),
      prompt_version: PROMPT_VERSION,
    }
  }

  // lang === 'hi' | 'te': translate directly from the deterministic English explanation (no redundant 2-turn tool loop).
  const en = fixUnitsIn(templateExplanation(payload, checks), payload)
  const isTelugu = valid.lang === 'te'
  const langName = isTelugu ? 'Telugu' : 'Hindi'
  const fullPrompt = isTelugu ? TELUGU_PROMPT : HINDI_PROMPT
  const onePrompt = isTelugu ? TELUGU_ONE_PROMPT : HINDI_ONE_PROMPT
  const enSentences = en.sentences ?? buildTemplateSentences(payload, checks)
  let out: Explanation
  let tr_model: string
  let tr_used_fallback = false
  try {
    ;({ value: out, model: tr_model, usedFallback: tr_used_fallback } = await withInstantFallback(
      `${langName} translation`,
      models,
      (m) =>
        askHindiJson(
          fullPrompt,
          JSON.stringify({ sentences: enSentences, tests: en.tests, questions: en.questions }),
          enSentences,
          m,
          deps,
        ),
    ))
  } catch (err) {
    console.info(`ClearReport ${langName} failed: ${String(err).slice(0, 120)}`)
    if (isDailyLimit(err)) {
      throw new ApiRouteError(429, `${LIMIT_REACHED} ${LIMIT_AFTER}`, 'DAILY_LIMIT')
    }
    if (isFastFailoverError(err)) {
      throw new ApiRouteError(429, `${langName} is busy right now, try again.`, 'MODEL_BUSY')
    }
    return isTelugu
      ? { te: null, telugu_note: 'The Telugu version could not be made this time.' }
      : { hi: null, hindi_note: 'The Hindi version could not be made this time.' }
  }

  const extra = numbersConsistent(en, out)
  if (out.tests.length !== en.tests.length) {
    console.info(`ClearReport ${langName} rejected: test_count_mismatch (${out.tests.length} vs ${en.tests.length})`)
    return isTelugu
      ? { te: null, telugu_note: 'The Telugu version did not match the English one, so it is not shown.' }
      : { hi: null, hindi_note: 'The Hindi version did not match the English one, so it is not shown.' }
  }
  if (extra.length) {
    console.info(`ClearReport ${langName} rejected: number_mismatch (${extra.join(', ')})`)
    return isTelugu
      ? { te: null, telugu_note: `The Telugu version changed a number (${extra.join(', ')}), so it is not shown.` }
      : { hi: null, hindi_note: `The Hindi version changed a number (${extra.join(', ')}), so it is not shown.` }
  }

  const translateOne = async (text: string): Promise<string> => {
    const { value } = await withFallback(
      `${langName} field translation`,
      models,
      async (m) => {
        const res = await callGemini(
          {
            model: m,
            contents: [onePrompt, text],
            config: {
              responseMimeType: 'application/json',
              responseJsonSchema: ONE_SCHEMA,
              temperature: 0.2,
            },
          },
          deps?.geminiClient,
        )
        return String((JSON.parse(res.text ?? '{}') as { text?: unknown }).text ?? '')
      },
      delays,
    )
    return value
  }

  const alignedOut = { ...out, tests: out.tests.map((t, i) => ({ ...t, name: en.tests[i].name })) }
  if (isTelugu) {
    const done = await completeTelugu({ ...en, sentences: enSentences }, alignedOut, translateOne)
    return {
      te: fixUnitsIn(done.te, payload),
      telugu_note: null,
      te_english: done.english,
      te_model: tr_model,
      model: tr_model,
      main_model: models.main,
      used_fallback: tr_used_fallback,
    }
  }

  const done = await completeHindi({ ...en, sentences: enSentences }, alignedOut, translateOne)
  return {
    hi: fixUnitsIn(done.hi, payload),
    hindi_note: null,
    hi_english: done.english,
    hi_model: tr_model,
    model: tr_model,
    main_model: models.main,
    used_fallback: tr_used_fallback,
  }
}

export async function handleMeaning(body: unknown, deps?: RouteDeps): Promise<Record<string, unknown>> {
  const valid = validateExplainBody(body, { meaningOnly: true })
  const name = valid.tests[0].name
  const models = getModels()
  const delays = deps?.retryDelaysMs ?? RETRY_DELAYS_MS

  for (const prompt of [meaningPrompt(name), meaningPrompt(name) + STRICTER]) {
    try {
      const { value: rawText, model } = await withFallback(
        'meaning',
        models,
        async (m) => {
          const res = await callGemini(
            {
              model: m,
              contents: prompt,
              config: {
                responseMimeType: 'application/json',
                responseJsonSchema: MEANING_SCHEMA,
                temperature: 0.2,
              },
            },
            deps?.geminiClient,
          )
          return String((JSON.parse(res.text ?? '{}') as { answer?: unknown }).answer ?? '').trim()
        },
        delays,
      )

      const strayNumber = (rawText.match(/\d+(?:\.\d+)?/g) ?? []).some((n) => !name.includes(n))
      if (rawText && !BANNED.test(rawText) && !strayNumber) {
        return { text: rawText, source: 'in_cloud', model }
      }
    } catch (err) {
      if (isDailyLimit(err) || isBusy(err)) {
        throw mapUpstreamError(err, 'The AI service is busy right now. Please try again in a moment.')
      }
    }
  }

  return {
    text: 'We could not write a careful answer this time. Your doctor or lab can explain what this test measures.',
    source: 'template',
  }
}

export async function handleExtract(body: unknown, deps?: RouteDeps): Promise<Record<string, unknown>> {
  const valid = validateExtractBody(body)
  const models = getModels()

  let attempts = 0
  try {
    const { value, model, usedFallback } = await withInstantFallback(
      `cloud extraction (${valid.part})`,
      models,
      async (m) => {
        attempts++
        const res = await callGemini(
          {
            model: m,
            contents: [
              {
                role: 'user',
                parts: [
                  { text: EXTRACT_PROMPTS[valid.part] },
                  { inlineData: { mimeType: valid.mimeType, data: valid.data } },
                ],
              },
            ],
            config: {
              responseMimeType: 'application/json',
              responseJsonSchema: EXTRACT_SCHEMAS[valid.part],
              temperature: 0,
            },
          },
          deps?.geminiClient,
        )
        const raw = res.text ?? ''
        const json = JSON.parse(raw) as Record<string, unknown>
        return { raw, json }
      },
    )

    return {
      json: value.json,
      model,
      main_model: models.main,
      used_fallback: usedFallback,
      output_chars: value.raw.length,
      retries: Math.max(0, attempts - 1),
    }
  } catch (err) {
    throw mapUpstreamError(err, 'The AI reading service is busy right now. Please wait a moment and try again.')
  }
}
