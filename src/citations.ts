// Deterministic citation gate & fallback builder for Proof #3:
// "every sentence points to a number on your report."
import { disagrees, type Check } from './guidelines'
import type { Payload } from './privacy'

export type CitedSentence = {
  text: string
  refs: string[]
}

export const testId = (index: number): string => `t${index}`

export function parseTestId(id: string, testCount: number): number | null {
  const m = id.trim().match(/^t?(\d+)$/i)
  if (!m) return null
  const idx = Number(m[1])
  return Number.isInteger(idx) && idx >= 0 && idx < testCount ? idx : null
}

export type CitationGateResult = {
  kept: CitedSentence[]
  dropped: number
  total: number
  tooManyDropped: boolean
}

const STATES_VALUE_OR_VERDICT =
  /\d|\b(?:above|below|within|inside|outside|normal|abnormal|high|low|elevated|borderline|desirable|optimal|range|limit|cutoff|guideline)\b/i
const BENIGN_DOCTOR_CLOSING = /\b(?:ask|talk|discuss|share|speak|consult|bring)\b[^.?!]*\b(?:doctor|clinician|physician)\b/i

// Drops any sentence with empty text or zero valid test refs so every sentence shown in the UI points to a test.
// A benign uncited closing line like "Ask your doctor about these results." (empty refs, no values/verdicts) is
// silently dropped without failing the whole response as long as >=1 cited sentence survives; any other uncited
// or invalid-ref sentence counts toward tooManyDropped (> 1/3).
export function applyCitationGate(
  rawSentences: unknown,
  testCount: number,
): CitationGateResult {
  if (!Array.isArray(rawSentences) || rawSentences.length === 0 || testCount <= 0) {
    return { kept: [], dropped: Array.isArray(rawSentences) ? rawSentences.length : 0, total: Array.isArray(rawSentences) ? rawSentences.length : 0, tooManyDropped: true }
  }

  const kept: CitedSentence[] = []
  let dropped = 0
  let substantiveDropped = 0

  for (const item of rawSentences) {
    if (!item || typeof item !== 'object') {
      dropped++
      substantiveDropped++
      continue
    }
    const rawText = typeof (item as { text?: unknown }).text === 'string' ? (item as { text: string }).text.trim() : ''
    const rawRefs = Array.isArray((item as { refs?: unknown }).refs) ? ((item as { refs: unknown[] }).refs) : []
    const validRefs: string[] = []
    for (const r of rawRefs) {
      if (typeof r !== 'string') continue
      for (const token of r.split(/[\s,]+/)) {
        if (!token) continue
        const idx = parseTestId(token, testCount)
        if (idx !== null) {
          const canonicalId = testId(idx)
          if (!validRefs.includes(canonicalId)) validRefs.push(canonicalId)
        }
      }
    }

    if (!rawText) {
      dropped++
      substantiveDropped++
      continue
    }

    if (validRefs.length === 0) {
      dropped++
      const isBenignDoctorNote =
        rawRefs.length === 0 && BENIGN_DOCTOR_CLOSING.test(rawText) && !STATES_VALUE_OR_VERDICT.test(rawText)
      if (!isBenignDoctorNote) {
        substantiveDropped++
      }
      continue
    }

    kept.push({ text: rawText, refs: validRefs })
  }

  const total = rawSentences.length
  const substantiveTotal = kept.length + substantiveDropped
  const tooManyDropped = kept.length === 0 || (substantiveTotal > 0 && substantiveDropped / substantiveTotal > 1 / 3)

  return { kept, dropped, total, tooManyDropped }
}

// Deterministic cited sentences used when the template fallback runs: every sentence cites exact test IDs.
export function buildTemplateSentences(p: Payload, checks: readonly Check[]): CitedSentence[] {
  const out: CitedSentence[] = []

  const aboveIdxs = p.tests
    .map((t, i) => (t.value !== null && t.ref_high !== null && t.value > t.ref_high ? i : -1))
    .filter((i) => i >= 0)
  const belowIdxs = p.tests
    .map((t, i) => (t.value !== null && t.ref_low !== null && t.value < t.ref_low ? i : -1))
    .filter((i) => i >= 0)
  const splitIdxs = p.tests
    .map((_, i) => (checks[i] && disagrees(checks[i]) ? i : -1))
    .filter((i) => i >= 0)
  const rangedIdxs = p.tests
    .map((t, i) => (t.value !== null && (t.ref_low !== null || t.ref_high !== null) ? i : -1))
    .filter((i) => i >= 0)

  if (aboveIdxs.length > 0) {
    out.push({
      text: `Above your lab's range: ${aboveIdxs.map((i) => p.tests[i].name).join(', ')}.`,
      refs: aboveIdxs.map(testId),
    })
  }
  if (belowIdxs.length > 0) {
    out.push({
      text: `Below your lab's range: ${belowIdxs.map((i) => p.tests[i].name).join(', ')}.`,
      refs: belowIdxs.map(testId),
    })
  }
  if (aboveIdxs.length === 0 && belowIdxs.length === 0 && rangedIdxs.length > 0) {
    out.push({
      text: 'All results with a printed range are inside it.',
      refs: rangedIdxs.map(testId),
    })
  }
  if (splitIdxs.length > 0) {
    out.push({
      text: `Your lab's range and a common guideline differ for: ${splitIdxs.map((i) => p.tests[i].name).join(', ')}.`,
      refs: splitIdxs.map(testId),
    })
  }
  if (out.length === 0 && p.tests.length > 0) {
    out.push({
      text: `Your report lists ${p.tests.length} test${p.tests.length === 1 ? '' : 's'} shown below.`,
      refs: p.tests.map((_, i) => testId(i)),
    })
  }

  return out
}
