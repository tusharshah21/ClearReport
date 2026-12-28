// Plain code, no AI: checks whether one key piece of context is missing before explaining,
// and asks AT MOST ONE short question instead of guessing.
import { canonical } from './canonical'
import type { Payload } from './privacy'

export type ContextOption = {
  value: string
  label: string
}

export type ContextQuestion = {
  id: 'glucose_fasting' | 'hemoglobin_sex' | 'hemoglobin_age'
  testIndex?: number
  question: string
  hint: string
  options: ContextOption[]
}

const AMBIGUOUS_GLUCOSE_RE =
  /^(?:blood\s+|plasma\s+|serum\s+)?(?:glucose|sugar)(?:\s*\((?:serum|plasma|blood)\))?$/i
const EXPLICIT_GLUCOSE_TIMING_RE =
  /\b(?:fasting|fbs|fpg|random|rbs|post\s*-?\s*prandial|ppbs|\bpp\b|2\s*hr|after\s+meal|hba1c|a1c|average|urine)\b/i

export function isAmbiguousGlucoseName(name: string): boolean {
  const trimmed = name.trim()
  if (!trimmed || EXPLICIT_GLUCOSE_TIMING_RE.test(trimmed)) return false
  if (canonical(trimmed) === 'fasting_glucose' || canonical(trimmed) === 'hba1c' || canonical(trimmed) === 'eag') {
    return false
  }
  return AMBIGUOUS_GLUCOSE_RE.test(trimmed)
}

// Returns at most ONE short question when key clinical-guideline context is missing from the report.
export function detectMissingContext(payload: Payload): ContextQuestion | null {
  const gluIdx = payload.tests.findIndex((t) => t.value !== null && isAmbiguousGlucoseName(t.name))
  if (gluIdx >= 0) {
    const testName = payload.tests[gluIdx].name
    return {
      id: 'glucose_fasting',
      testIndex: gluIdx,
      question: `Was "${testName}" taken after fasting (at least 8 hours without food)?`,
      hint: 'Glucose cutoffs depend on whether you fasted; we ask rather than guess.',
      options: [
        { value: 'fasting', label: 'Yes, fasting (8+ hours)' },
        { value: 'non_fasting', label: 'No, after food or random' },
        { value: 'unsure', label: 'Not sure (use lab range only)' },
      ],
    }
  }

  const hasHb = payload.tests.some((t) => t.value !== null && canonical(t.name) === 'hemoglobin')
  if (hasHb && payload.sex === null) {
    return {
      id: 'hemoglobin_sex',
      question: 'Which adult reference group applies to this report for hemoglobin?',
      hint: 'WHO 2024 hemoglobin cutoffs differ for women and men; we ask rather than guess.',
      options: [
        { value: 'Female', label: 'Female' },
        { value: 'Male', label: 'Male' },
        { value: 'skip', label: 'Skip (use lab range only)' },
      ],
    }
  }

  if (hasHb && payload.sex !== null && payload.age_band === null) {
    return {
      id: 'hemoglobin_age',
      question: 'Is this report for an adult aged 18 to 65?',
      hint: 'WHO 2024 adult hemoglobin cutoffs cover ages 15 to 65; we ask rather than guess.',
      options: [
        { value: '18-65', label: 'Yes (18 to 65)' },
        { value: '65+', label: 'Over 65 (use lab range only)' },
        { value: 'skip', label: 'Skip (use lab range only)' },
      ],
    }
  }

  return null
}

export function applyContextAnswer(
  payload: Payload,
  question: ContextQuestion,
  answerValue: string,
): Payload {
  if (question.id === 'glucose_fasting' && question.testIndex !== undefined) {
    const idx = question.testIndex
    const cur = payload.tests[idx]
    if (!cur) return payload
    if (answerValue === 'fasting') {
      const baseName = cur.name.replace(/\s*\((?:Fasting|FBS|Random|Non-fasting)\)\s*$/i, '').trim()
      return {
        ...payload,
        tests: payload.tests.map((t, i) => (i === idx ? { ...t, name: `${baseName} (FBS)` } : t)),
      }
    }
    if (answerValue === 'non_fasting') {
      const baseName = cur.name.replace(/\s*\((?:Fasting|Random|Non-fasting)\)\s*$/i, '').trim()
      return {
        ...payload,
        tests: payload.tests.map((t, i) => (i === idx ? { ...t, name: `${baseName} (Random)` } : t)),
      }
    }
    return payload
  }

  if (question.id === 'hemoglobin_sex') {
    if (answerValue === 'Female' || answerValue === 'Male') {
      return { ...payload, sex: answerValue }
    }
    return payload
  }

  if (question.id === 'hemoglobin_age') {
    if (answerValue === '18-65' || answerValue === '65+') {
      return { ...payload, age_band: answerValue }
    }
    return payload
  }

  return payload
}
