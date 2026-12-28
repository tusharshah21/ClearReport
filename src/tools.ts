// Deterministic, zero-token read-only tools exposed to Gemini via function calling.
// Gemini receives verdicts exclusively through these functions and cannot modify them.
import type { FunctionDeclaration } from '@google/genai'
import { canonical, displayName } from './canonical'
import { disagrees, GUIDELINES, NOT_INCLUDED, type Check } from './guidelines'
import type { Payload } from './privacy'

type TestCatalogEntry = {
  panel: string
  what_it_measures: string
}

const TEST_INFO: Record<string, TestCatalogEntry> = {
  hemoglobin: { panel: 'Blood count', what_it_measures: 'Measures the oxygen-carrying protein inside red blood cells.' },
  rbc: { panel: 'Blood count', what_it_measures: 'Counts red blood cells, which carry oxygen from the lungs to the rest of the body.' },
  pcv: { panel: 'Blood count', what_it_measures: 'Measures the share of your blood volume made up of red blood cells.' },
  mcv: { panel: 'Blood count', what_it_measures: 'Measures the average size of your red blood cells.' },
  mch: { panel: 'Blood count', what_it_measures: 'Measures the average amount of hemoglobin inside a single red blood cell.' },
  mchc: { panel: 'Blood count', what_it_measures: 'Measures the average concentration of hemoglobin packed into red blood cells.' },
  rdw: { panel: 'Blood count', what_it_measures: 'Measures how much your red blood cells vary in size.' },
  wbc: { panel: 'Blood count', what_it_measures: 'Counts white blood cells, which help the body respond to infections and inflammation.' },
  neutrophils: { panel: 'Blood count', what_it_measures: 'Measures a major type of white blood cell that responds early to infections.' },
  lymphocytes: { panel: 'Blood count', what_it_measures: 'Measures a type of white blood cell involved in immune defence.' },
  monocytes: { panel: 'Blood count', what_it_measures: 'Measures white blood cells that clear cellular debris and support immune response.' },
  eosinophils: { panel: 'Blood count', what_it_measures: 'Measures white blood cells often involved in allergic and immune responses.' },
  basophils: { panel: 'Blood count', what_it_measures: 'Measures a small group of white blood cells involved in inflammatory signals.' },
  platelets: { panel: 'Blood count', what_it_measures: 'Counts tiny cell fragments that help blood clot when a blood vessel is injured.' },
  mpv: { panel: 'Blood count', what_it_measures: 'Measures the average size of platelets in your blood.' },
  total_cholesterol: { panel: 'Cholesterol', what_it_measures: 'Measures the combined amount of cholesterol carried in your blood.' },
  triglycerides: { panel: 'Cholesterol', what_it_measures: 'Measures a type of fat in the blood that the body uses and stores for energy.' },
  hdl: { panel: 'Cholesterol', what_it_measures: 'Measures high-density lipoprotein cholesterol, which helps carry extra cholesterol back to the liver.' },
  ldl: { panel: 'Cholesterol', what_it_measures: 'Measures low-density lipoprotein cholesterol, which can build up along blood vessel walls.' },
  vldl: { panel: 'Cholesterol', what_it_measures: 'Measures very-low-density lipoprotein, a particle that carries triglycerides in the blood.' },
  non_hdl: { panel: 'Cholesterol', what_it_measures: 'Measures total cholesterol minus HDL cholesterol.' },
  tc_hdl_ratio: { panel: 'Cholesterol', what_it_measures: 'Compares total cholesterol with HDL cholesterol as a single ratio.' },
  fasting_glucose: { panel: 'Blood sugar', what_it_measures: 'Measures the amount of sugar in your blood after fasting (not eating for several hours).' },
  hba1c: { panel: 'Blood sugar', what_it_measures: 'Measures the share of hemoglobin coated with sugar, reflecting average blood sugar over the past 2 to 3 months.' },
  eag: { panel: 'Blood sugar', what_it_measures: 'Estimates average daily blood sugar from your HbA1c result.' },
  t3: { panel: 'Thyroid', what_it_measures: 'Measures triiodothyronine, one of the hormones made by the thyroid gland to regulate energy use.' },
  t4: { panel: 'Thyroid', what_it_measures: 'Measures thyroxine, the main hormone released by the thyroid gland.' },
  tsh: { panel: 'Thyroid', what_it_measures: 'Measures a pituitary hormone that signals the thyroid gland to make more or less thyroid hormone.' },
  creatinine: { panel: 'Kidney and metabolic', what_it_measures: 'Measures a waste product from normal muscle activity that healthy kidneys filter out of the blood.' },
  egfr: { panel: 'Kidney and metabolic', what_it_measures: 'Estimates how much blood the kidneys filter each minute.' },
  urea: { panel: 'Kidney and metabolic', what_it_measures: 'Measures a waste product formed when the body breaks down protein and filtered by the kidneys.' },
  bun: { panel: 'Kidney and metabolic', what_it_measures: 'Measures the nitrogen part of urea in the blood, filtered by the kidneys.' },
  bun_creatinine_ratio: { panel: 'Kidney and metabolic', what_it_measures: 'Compares blood urea nitrogen with creatinine.' },
  uric_acid: { panel: 'Kidney and metabolic', what_it_measures: 'Measures a substance made when the body breaks down purines found in cells and foods.' },
  ast: { panel: 'Liver', what_it_measures: 'Measures an enzyme found in the liver, muscles and other tissues.' },
  alt: { panel: 'Liver', what_it_measures: 'Measures an enzyme found mainly inside liver cells.' },
  ggt: { panel: 'Liver', what_it_measures: 'Measures an enzyme found in the liver and bile ducts.' },
  alp: { panel: 'Liver', what_it_measures: 'Measures an enzyme found mainly in the liver and bones.' },
  bilirubin_total: { panel: 'Liver', what_it_measures: 'Measures a yellow pigment made when old red blood cells break down and processed by the liver.' },
  bilirubin_direct: { panel: 'Liver', what_it_measures: 'Measures the form of bilirubin that the liver has processed for removal.' },
  bilirubin_indirect: { panel: 'Liver', what_it_measures: 'Measures the form of bilirubin travelling in the blood before the liver processes it.' },
  total_protein: { panel: 'Liver', what_it_measures: 'Measures the combined amount of albumin and globulin proteins in the blood.' },
  albumin: { panel: 'Liver', what_it_measures: 'Measures the main protein made by the liver to keep fluid balanced and carry substances in blood.' },
  globulin: { panel: 'Liver', what_it_measures: 'Measures a group of blood proteins involved in transport and immune function.' },
  ag_ratio: { panel: 'Liver', what_it_measures: 'Compares albumin with globulin levels in the blood.' },
  calcium: { panel: 'Minerals and electrolytes', what_it_measures: 'Measures calcium in the blood, used by bones, nerves and muscles.' },
  phosphorus: { panel: 'Minerals and electrolytes', what_it_measures: 'Measures phosphorus in the blood, used alongside calcium in bones and cells.' },
  sodium: { panel: 'Minerals and electrolytes', what_it_measures: 'Measures sodium, an electrolyte that helps balance fluid and nerve signals.' },
  potassium: { panel: 'Minerals and electrolytes', what_it_measures: 'Measures potassium, an electrolyte important for nerve and muscle cells.' },
  chloride: { panel: 'Minerals and electrolytes', what_it_measures: 'Measures chloride, an electrolyte that helps maintain fluid and acid-base balance.' },
}

export const EXPLAIN_TOOL_DECLARATIONS: FunctionDeclaration[] = [
  {
    name: 'get_verdict',
    description:
      'Returns the deterministic, read-only range-check verdict computed by ClearReport plain code (rule_id, lab_verdict, guideline_name, guideline_version, threshold, outcome, and message) for a test on the report, or for all tests when test_name is "*". Verdicts cannot be modified.',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        test_name: {
          type: 'string',
          description: 'Exact printed test name from the report, or "*" to fetch verdicts for every test on the report at once.',
        },
      },
      required: ['test_name'],
    },
  },
  {
    name: 'compare_lab_vs_guideline',
    description:
      'Compares the lab printed reference interval against the published clinical guideline for a test (or "*" for all tests), returning whether they disagree, the range_note, callout, rule_id, and source citation.',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        test_name: {
          type: 'string',
          description: 'Exact printed test name from the report, or "*" to compare every test on the report.',
        },
      },
      required: ['test_name'],
    },
  },
  {
    name: 'get_test_info',
    description:
      'Returns plain-language background information on what a blood test measures (or "*" for all tests on the report) and whether ClearReport includes a clinical guideline for it.',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        test_name: {
          type: 'string',
          description: 'Test name, or "*" for every test on the report.',
        },
      },
      required: ['test_name'],
    },
  },
]

function matchIndices(query: string, payload: Payload): number[] {
  const q = query.trim()
  if (!q || q === '*' || q.toLowerCase() === 'all') {
    return payload.tests.map((_, i) => i)
  }
  const idMatch = q.match(/^t(\d+)$/i)
  if (idMatch) {
    const idx = Number(idMatch[1])
    if (idx >= 0 && idx < payload.tests.length) return [idx]
  }
  const exact = payload.tests
    .map((t, i) => (t.name.toLowerCase() === q.toLowerCase() ? i : -1))
    .filter((i) => i >= 0)
  if (exact.length > 0) return exact

  const key = canonical(q)
  if (key && !key.startsWith('?')) {
    const byKey = payload.tests.map((t, i) => (canonical(t.name) === key ? i : -1)).filter((i) => i >= 0)
    if (byKey.length > 0) return byKey
  }
  return []
}

function buildVerdictRecord(index: number, t: Payload['tests'][number], c: Check) {
  return {
    test_id: `t${index}`,
    test: t.name,
    canonical_key: c.key,
    value: c.value,
    lab_verdict: c.lab,
    lab_range: t.ref_text,
    guideline_verdict: c.guideline,
    guideline_dir: c.guideline_dir,
    rule_id: c.rule_id,
    guideline_name: c.guideline_name,
    guideline_version: c.guideline_version,
    threshold: c.threshold,
    outcome: c.outcome,
    disagrees: disagrees(c),
    engine_message: c.message,
  }
}

function buildComparisonRecord(index: number, t: Payload['tests'][number], c: Check) {
  const gList = GUIDELINES[c.key]
  return {
    test_id: `t${index}`,
    test: t.name,
    canonical_key: c.key,
    disagrees: disagrees(c),
    outcome: c.outcome,
    lab_verdict: c.lab,
    lab_range: t.ref_text,
    guideline_name: c.guideline_name,
    guideline_version: c.guideline_version,
    guideline_normal_text: gList?.[0]?.normal.text ?? null,
    matched_rule_id: c.rule_id,
    matched_threshold: c.threshold,
    range_note: c.range_note,
    callout: c.callout,
    source_citation: c.source,
    not_included_note: NOT_INCLUDED[c.key] ?? null,
  }
}

export function getTestInfo(testName: string) {
  const key = canonical(testName)
  const clean = displayName(testName)
  const entry = TEST_INFO[key]
  return {
    test: clean,
    canonical_key: key,
    panel: entry?.panel ?? 'Other tests',
    what_it_measures:
      entry?.what_it_measures ??
      `Measures ${clean} in a blood sample so your doctor can read it alongside your report's printed reference range.`,
    has_clinical_guideline: Boolean(GUIDELINES[key]),
    not_included_note: NOT_INCLUDED[key] ?? null,
  }
}

export function executeExplainToolCall(
  toolName: string,
  args: Record<string, unknown> | undefined,
  payload: Payload,
  checks: readonly Check[],
): Record<string, unknown> {
  const rawName = typeof args?.test_name === 'string' ? args.test_name : '*'
  const idxs = matchIndices(rawName, payload)

  if (toolName === 'get_verdict') {
    if (idxs.length === 0) {
      return { found: false, requested: rawName, verdicts: [] }
    }
    const verdicts = idxs.map((i) => buildVerdictRecord(i, payload.tests[i], checks[i]))
    return rawName.trim() === '*' || verdicts.length > 1
      ? { found: true, count: verdicts.length, verdicts }
      : { found: true, verdict: verdicts[0] }
  }

  if (toolName === 'compare_lab_vs_guideline') {
    if (idxs.length === 0) {
      return { found: false, requested: rawName, comparisons: [] }
    }
    const comparisons = idxs.map((i) => buildComparisonRecord(i, payload.tests[i], checks[i]))
    return rawName.trim() === '*' || comparisons.length > 1
      ? { found: true, count: comparisons.length, comparisons }
      : { found: true, comparison: comparisons[0] }
  }

  if (toolName === 'get_test_info') {
    if (rawName.trim() === '*' || rawName.trim().toLowerCase() === 'all') {
      const info = payload.tests.map((t, i) => ({ test_id: `t${i}`, ...getTestInfo(t.name) }))
      return { found: true, count: info.length, tests: info }
    }
    if (idxs.length > 0) {
      const info = idxs.map((i) => ({ test_id: `t${i}`, ...getTestInfo(payload.tests[i].name) }))
      return info.length > 1 ? { found: true, count: info.length, tests: info } : { found: true, info: info[0] }
    }
    return { found: true, info: getTestInfo(rawName) }
  }

  return { error: `Unknown tool: ${toolName}` }
}
