// Deterministic post-check: rejects any AI explanation that contradicts the engine's verdicts.
// Runs in plain code (zero tokens).
import { disagrees, type Check } from './guidelines'
import type { Payload } from './privacy'

export type ExplanationLike = {
  summary: string
  tests: { name: string; explanation: string }[]
  questions: string[]
}

export type VerdictCheckResult = {
  ok: boolean
  contradictions: string[]
}

// Positive claims about where the person's result sits relative to the lab's printed range,
// avoiding negated forms ("not within", "not above", "not below", "outside").
const CLAIMS_WITHIN_LAB =
  /\b(?<!not\s)(?<!never\s)(?:within|inside)\s+(?:your\s+|the\s+)?(?:lab(?:'s)?\s+)?(?:printed\s+|reference\s+)?range\b|\b(?<!not\s)in\s+range\b/i
const CLAIMS_OUTSIDE_LAB =
  /\b(?<!not\s)(?<!never\s)outside\s+(?:your\s+|the\s+)?(?:lab(?:'s)?\s+)?(?:printed\s+|reference\s+)?range\b/i
const CLAIMS_ABOVE_LAB =
  /\b(?<!not\s)(?<!never\s)(?<!neither\s)(?:above|over|higher\s+than|exceeds?)\s+(?:your\s+|the\s+|its\s+)?(?:lab(?:'s)?\s+)?(?:printed\s+|reference\s+|upper\s+)?(?:range|limit)\b/i
const CLAIMS_BELOW_LAB =
  /\b(?<!not\s)(?<!never\s)(?<!neither\s)(?:below|under|lower\s+than)\s+(?:your\s+|the\s+|its\s+)?(?:lab(?:'s)?\s+)?(?:printed\s+|reference\s+|lower\s+)?(?:range|limit)\b/i

const CLAIMS_GUIDELINE_NORMAL =
  /\bguideline[^.?!]*\b(?<!not\s)(?:treats?|calls?|considers?|marks?)\s+(?:this|it|your\s+result)\s+(?:as\s+)?(?:normal|desirable|optimal|within\s+range|in\s+range)\b/i
const CLAIMS_GUIDELINE_ABNORMAL =
  /\bguideline[^.?!]*\b(?<!not\s)(?:treats?|calls?|considers?|marks?|would\s+be)\s+(?:this\s+result\s+|it\s+)?(?:as\s+)?(?:borderline|high|very\s+high|low|below\s+that\s+cutoff)\b/i

const SUMMARY_ALL_WITHIN =
  /\b(?:all|every)\b[^.?!]{0,60}\b(?:results?|values?|tests?)\b[^.?!]{0,50}\b(?<!not\s)(?:within|inside|in)\b[^.?!]{0,30}\b(?:range|it)\b/i
const SUMMARY_CLAIMS_OUT_OF_LAB =
  /\b(?<!no\s+results?\s+are\s)(?<!none\s+are\s)(?:above|below|outside)\s+(?:your\s+|the\s+)?lab(?:'s)?\s+(?:printed\s+)?range\b/i
const SUMMARY_CLAIMS_GUIDELINES_ALL_AGREE =
  /\b(?:all|every)[^.?!]*\bguideline[s]?\s+agree\b|\bno\s+disagreement[s]?\s+with\s+(?:any\s+)?guideline/i

export function checkExplanationVerdicts(
  en: ExplanationLike,
  p: Payload,
  checks: readonly Check[],
): VerdictCheckResult {
  const contradictions: string[] = []

  if (en.tests.length !== p.tests.length) {
    contradictions.push(`expected ${p.tests.length} test explanations, got ${en.tests.length}`)
    return { ok: false, contradictions }
  }

  for (let i = 0; i < p.tests.length; i++) {
    const t = p.tests[i]
    const c = checks[i]
    const text = en.tests[i]?.explanation ?? ''
    if (!c) continue

    if (c.lab === 'high') {
      if (CLAIMS_WITHIN_LAB.test(text) && !CLAIMS_OUTSIDE_LAB.test(text)) {
        contradictions.push(`${t.name}: engine verdict is lab='high' (${c.rule_id}), but explanation says within range`)
      }
      if (CLAIMS_BELOW_LAB.test(text)) {
        contradictions.push(`${t.name}: engine verdict is lab='high' (${c.rule_id}), but explanation says below range`)
      }
    } else if (c.lab === 'low') {
      if (CLAIMS_WITHIN_LAB.test(text) && !CLAIMS_OUTSIDE_LAB.test(text)) {
        contradictions.push(`${t.name}: engine verdict is lab='low' (${c.rule_id}), but explanation says within range`)
      }
      if (CLAIMS_ABOVE_LAB.test(text)) {
        contradictions.push(`${t.name}: engine verdict is lab='low' (${c.rule_id}), but explanation says above range`)
      }
    } else if (c.lab === 'normal' && !disagrees(c)) {
      if (CLAIMS_OUTSIDE_LAB.test(text) || CLAIMS_ABOVE_LAB.test(text) || CLAIMS_BELOW_LAB.test(text)) {
        contradictions.push(`${t.name}: engine verdict is lab='normal' (${c.rule_id}), but explanation says outside/above/below lab range`)
      }
    } else if (c.lab === 'normal' && disagrees(c)) {
      if (CLAIMS_OUTSIDE_LAB.test(text) || CLAIMS_ABOVE_LAB.test(text) || CLAIMS_BELOW_LAB.test(text)) {
        contradictions.push(`${t.name}: engine verdict is lab='normal' (guideline disagrees: ${c.rule_id}), but explanation says outside lab range`)
      }
      if (c.guideline_dir && c.guideline_dir !== 'normal' && CLAIMS_GUIDELINE_NORMAL.test(text)) {
        contradictions.push(`${t.name}: guideline verdict is '${c.guideline_dir}' (${c.rule_id}), but explanation says guideline treats it as normal`)
      }
    } else if (c.outcome === 'lab says abnormal, guideline says normal') {
      if (CLAIMS_GUIDELINE_ABNORMAL.test(text)) {
        contradictions.push(`${t.name}: guideline verdict is 'normal' (${c.rule_id}), but explanation says guideline flags it`)
      }
    } else if (c.lab === 'no range') {
      if (CLAIMS_WITHIN_LAB.test(text) || CLAIMS_OUTSIDE_LAB.test(text) || CLAIMS_ABOVE_LAB.test(text) || CLAIMS_BELOW_LAB.test(text)) {
        contradictions.push(`${t.name}: engine verdict is 'no range' (${c.rule_id}), but explanation compares against a printed lab range`)
      }
    }
  }

  const anyLabAbnormal = checks.some((c) => c.lab === 'high' || c.lab === 'low')
  const anyWithRange = checks.some((c) => c.lab === 'normal' || c.lab === 'high' || c.lab === 'low')
  const anyDisagrees = checks.some((c) => disagrees(c))

  if (anyLabAbnormal && SUMMARY_ALL_WITHIN.test(en.summary)) {
    contradictions.push('summary claims all results are within range, but at least one test is outside the lab range')
  }
  if (anyWithRange && !anyLabAbnormal && !anyDisagrees && SUMMARY_CLAIMS_OUT_OF_LAB.test(en.summary)) {
    contradictions.push('summary claims results are outside the lab range, but every ranged test is normal')
  }
  if (anyDisagrees && SUMMARY_CLAIMS_GUIDELINES_ALL_AGREE.test(en.summary)) {
    contradictions.push('summary claims guidelines all agree, but at least one test has a lab-vs-guideline disagreement')
  }

  return { ok: contradictions.length === 0, contradictions }
}
