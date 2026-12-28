// Plain-language explanation of an APPROVED anonymous payload via /api/explain, plus Hindi translation and test meanings.
// Only allow-listed fields { lab_name, age_band, sex, tests: [{ name, value, unit, lab_range }], lang } leave the browser.
import { ApiError, postApi } from './api'
import { buildTemplateSentences, type CitedSentence } from './citations'
import { TEXT_CREATE_OPTIONS } from './extract'
import { BANNED, disagrees, type Check } from './guidelines'
import type { Payload } from './privacy'
import { fixUnitsIn, questionsFor } from './questions'
import { config } from './remote'

export type Explanation = {
  summary: string
  sentences?: CitedSentence[]
  tests: { name: string; explanation: string }[]
  questions: string[]
}
export type ExplainPath = 'first try' | 'retry' | 'template'
// limit: the free-tier daily quota was reached, so the plain-code summary is shown (and Hindi is not offered).
export type Explained = {
  en: Explanation
  hi: Explanation | null
  te?: Explanation | null
  path: ExplainPath
  hindi_note: string | null
  hindi_busy?: boolean
  hindi_limit?: boolean
  telugu_note?: string | null
  telugu_busy?: boolean
  telugu_limit?: boolean
  limit?: boolean
  busy_fallback?: boolean
  api_notice?: string
  hi_english?: string[]
  te_english?: string[]
  prompt_version: string
  model: string
  main_model: string
  used_fallback?: boolean
  hi_model?: string
  te_model?: string
}

const textOf = (e: Explanation) => [e.summary, ...e.tests.map((t) => t.explanation), ...e.questions].join('\n')
export const wordingOk = (e: Explanation) => !BANNED.test(textOf(e))

const numbers = (s: string) => new Set(s.match(/\d+(?:[.,]\d+)?/g) ?? [])
// Every number in the Hindi output must also appear in the English output (a translation must not invent or change one).
export function numbersConsistent(en: Explanation, hi: Explanation): string[] {
  const ok = numbers(textOf(en))
  return [...numbers(textOf(hi))].filter((n) => !ok.has(n))
}

// Plain template from the engine's own messages: used when the server cannot be reached or rejects/limits the request.
export function template(p: Payload, checks: Check[]): Explanation {
  const named = (f: (t: Payload['tests'][number]) => boolean) => p.tests.filter((t) => t.value !== null && f(t)).map((t) => t.name).join(', ')
  const above = named((t) => t.ref_high !== null && t.value! > t.ref_high)
  const below = named((t) => t.ref_low !== null && t.value! < t.ref_low)
  const split = p.tests.filter((_, i) => checks[i] && disagrees(checks[i])).map((t) => t.name).join(', ')
  return {
    summary: [
      `Your report lists ${p.tests.length} test${p.tests.length === 1 ? '' : 's'}.`,
      above && `Above your lab's range: ${above}.`,
      below && `Below your lab's range: ${below}.`,
      !above && !below && 'All results with a printed range are inside it.',
      split && `Your lab's range and a common guideline differ for: ${split}.`,
      "The notes below compare each result with your lab's range.",
    ].filter(Boolean).join(' '),
    sentences: buildTemplateSentences(p, checks),
    tests: p.tests.map((t, i) => ({ name: t.name, explanation: checks[i]?.message ?? '' })),
    questions: questionsFor(p, checks),
  }
}

function toExplainRequest(p: Payload, lang: 'en' | 'hi' | 'te') {
  return {
    lab_name: p.lab_name,
    age_band: p.age_band,
    sex: p.sex,
    tests: p.tests.map((t) => ({
      name: t.name,
      value: t.value,
      unit: t.unit,
      lab_range: t.ref_text,
    })),
    lang,
  }
}

type ExplainApiResponse = {
  en: Explanation
  path: ExplainPath
  model: string
  main_model: string
  used_fallback?: boolean
  busy_fallback?: boolean
  prompt_version: string
  limit?: boolean
}

// English only. Hindi is asked for only when the person taps the Hindi button (hindi(), from Explanation.tsx).
export async function explain(p: Payload, checks: Check[]): Promise<Explained> {
  const cfg = config()
  try {
    const res = await postApi<ExplainApiResponse>('/api/explain', toExplainRequest(p, 'en'))
    const en = fixUnitsIn(res.en, p) // units exactly as in the approved payload (plain code)
    console.info(`ClearReport explanation path: ${res.path}`) // logged path only, never the content
    return {
      en,
      hi: null,
      hindi_note: null,
      path: res.path,
      prompt_version: res.prompt_version || cfg.promptVersion,
      model: res.model,
      main_model: res.main_model || cfg.model,
      ...(res.used_fallback ? { used_fallback: true } : {}),
      ...(res.busy_fallback ? { busy_fallback: true } : {}),
      ...(res.limit ? { limit: true } : {}),
    }
  } catch (err) {
    console.info(`ClearReport explanation failed: ${err instanceof Error ? err.message : 'request error'}`)
    const en = fixUnitsIn(template(p, checks), p)
    if (err instanceof ApiError) {
      const isDaily = err.code === 'DAILY_LIMIT'
      const isBusyErr = isDaily || err.code === 'MODEL_BUSY' || err.status === 503 || err.status === 502 || err.status === 504
      const showNotice = err.status === 422 || err.status === 429 || err.status === 413 || err.status === 403
      return {
        en,
        hi: null,
        hindi_note: null,
        path: 'template',
        prompt_version: cfg.promptVersion,
        model: '',
        main_model: cfg.model,
        ...(isDaily ? { limit: true } : {}),
        ...(isBusyErr ? { busy_fallback: true } : {}),
        ...(showNotice && !isBusyErr ? { api_notice: err.message } : {}),
      }
    }
    return { en, hi: null, hindi_note: null, path: 'template', prompt_version: cfg.promptVersion, model: '', main_model: cfg.model, busy_fallback: true }
  }
}

export type Hindi = Pick<Explained, 'hi' | 'hindi_note' | 'hindi_busy' | 'hindi_limit' | 'hi_english' | 'hi_model'>
export const HINDI_BUSY = 'Hindi is busy right now, try again.'

export async function hindi(_en: Explanation, p: Payload): Promise<Hindi> {
  try {
    const res = await postApi<Hindi>('/api/explain', toExplainRequest(p, 'hi'))
    return { ...res, hi: res.hi ? fixUnitsIn(res.hi, p) : null }
  } catch (err) {
    if (err instanceof ApiError) {
      return {
        hi: null,
        hindi_note: err.message,
        ...((err.status === 429 || err.status === 503) && err.code !== 'DAILY_LIMIT' ? { hindi_busy: true } : {}),
        ...(err.code === 'DAILY_LIMIT' ? { hindi_limit: true } : {}),
      }
    }
    return { hi: null, hindi_note: 'The Hindi version could not be made this time.' }
  }
}

export type Telugu = Pick<Explained, 'te' | 'telugu_note' | 'telugu_busy' | 'telugu_limit' | 'te_english' | 'te_model'>
export const TELUGU_BUSY = 'Telugu is busy right now, try again.'

export async function telugu(_en: Explanation, p: Payload): Promise<Telugu> {
  try {
    const res = await postApi<Telugu>('/api/explain', toExplainRequest(p, 'te'))
    return { ...res, te: res.te ? fixUnitsIn(res.te, p) : null }
  } catch (err) {
    if (err instanceof ApiError) {
      return {
        te: null,
        telugu_note: err.message,
        ...((err.status === 429 || err.status === 503) && err.code !== 'DAILY_LIMIT' ? { telugu_busy: true } : {}),
        ...(err.code === 'DAILY_LIMIT' ? { telugu_limit: true } : {}),
      }
    }
    return { te: null, telugu_note: 'The Telugu version could not be made this time.' }
  }
}

// ---- "What does this test mean?": only the test's name is sent, never a value or anything personal. ----
// Chrome's built-in on-device model answers when available; otherwise /api/meaning answers in the cloud.
export type Meaning = { text: string; source: 'on_device' | 'in_cloud' | 'template'; model?: string }
const MEANING_SCHEMA = { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'] }
const MEANING = (name: string) =>
  `In 2-3 short, plain sentences (reading age about 12), say what the blood test "${name}" measures and why doctors commonly order it.
General information only. Do not mention any result, number, condition the reader has, medicine or advice.
Never write "you have", "you should", "take", "treat", "treatment with" or "wrong". Return JSON {"answer": "..."}.`
const MEANING_STRICTER = `\nYour previous answer broke the wording rules. Rewrite more cautiously: only describe what the test measures and why doctors commonly order it, without naming any condition the reader has or giving advice.`

const meanings = new Map<string, Promise<Meaning>>() // in memory only, per test name, for this page load

export function meaning(name: string): Promise<Meaning> {
  if (!meanings.has(name)) meanings.set(name, askMeaning(name))
  return meanings.get(name)!
}

async function askMeaning(name: string): Promise<Meaning> {
  if (typeof LanguageModel !== 'undefined') {
    try {
      const avail = await LanguageModel.availability(TEXT_CREATE_OPTIONS)
      if (avail === 'available') {
        const session = await LanguageModel.create(TEXT_CREATE_OPTIONS)
        try {
          for (const prompt of [MEANING(name), MEANING(name) + MEANING_STRICTER]) {
            const raw = await session.prompt(prompt, { responseConstraint: MEANING_SCHEMA })
            const text = String((JSON.parse(raw) as { answer?: unknown }).answer ?? '').trim()
            const strayNumber = (text.match(/\d+(?:\.\d+)?/g) ?? []).some((n) => !name.includes(n))
            if (text && !BANNED.test(text) && !strayNumber) {
              console.info('ClearReport meaning: answered on_device')
              return { text, source: 'on_device' }
            }
          }
        } finally {
          session.destroy?.()
        }
      }
    } catch (e) {
      console.info(`ClearReport on-device meaning unavailable: ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  try {
    const res = await postApi<Meaning>('/api/meaning', {
      lab_name: null,
      age_band: null,
      sex: null,
      tests: [{ name, value: null, unit: null, lab_range: null }],
      lang: 'en',
    })
    console.info(`ClearReport meaning: answered ${res.source}${res.model ? ` by ${res.model}` : ''}`)
    return res
  } catch (err) {
    console.info(`ClearReport meaning failed: ${err instanceof Error ? err.message : 'request error'}`)
    if (err instanceof ApiError && (err.status === 422 || err.status === 429)) {
      if (err.code !== 'DAILY_LIMIT') meanings.delete(name)
      return { text: err.message, source: 'template' }
    }
    meanings.delete(name) // let a later tap try again
    return {
      text: 'We could not write a careful answer this time. Your doctor or lab can explain what this test measures.',
      source: 'template',
    }
  }
}
