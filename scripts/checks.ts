// Plain assert checks for the no-AI code paths. Run: npm test
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { canonical, displayName } from '../src/canonical'
import { ageBand, toPayload } from '../src/privacy'
import { normalize } from '../src/units'
import { apply, homography } from '../src/crop'
import { BANNED, checkAll, checkTest, disagrees, farOutOfRange } from '../src/guidelines'
import type { Test } from '../src/privacy'
import { trustOf } from '../src/trust'
import { completeHindi, sameNumbers, untranslated } from '../src/hindi'
import { isBusy, isDailyLimit, withFallback } from '../src/retry'
import { fixQuestionGrammar, fixUnits, fixUnitsIn, questionsFor, questionsSpecific } from '../src/questions'
import { fileError, NO_RESULTS } from '../src/fileerror'

// Every ground-truth name resolves to a known key, and no report has two tests with the same key.
for (const f of readdirSync('test-data/ground-truth')) {
  const keys = JSON.parse(readFileSync(`test-data/ground-truth/${f}`, 'utf-8')).tests.map((t: { name: string }) => canonical(t.name))
  assert.ok(keys.every((k: string) => !k.startsWith('?')), `${f}: unknown name ${keys.find((k: string) => k.startsWith('?'))}`)
  // Synthetic reports have one row per test. Real ones can repeat a name (WM15: Neutrophils as % and as a count).
  if (f.startsWith('r')) assert.equal(new Set(keys).size, keys.length, `${f}: duplicate canonical keys`)
}
// Spelling variants and names a model is likely to emit instead of the printed one.
const same: [string, string][] = [
  ['Haemoglobin', 'Hemoglobin'], ['Hb', 'Haemoglobin'], ['TSH (Ultrasensitive)', 'Thyroid Stimulating Hormone'],
  ['PCV (Haematocrit)', 'Hematocrit'], ['HbA1c (Glycosylated Haemoglobin)', 'Glycated Hemoglobin (HbA1c)'],
  ['Glucose Fasting (FBS)', 'Fasting Blood Sugar'], ['Total WBC Count', 'Total Leucocyte Count (TLC)'],
  ['LDL Cholesterol', 'LDL-C'], ['Total Cholesterol / HDL Ratio', 'TC/HDL Ratio'],
]
same.push(['Differential Leucocyte Count (DLC)\n(VCS Technology)\nLymphocytes', 'Lymphocytes'], ['Absolute Leucocyte Count\n(Calculated)\nBasophils', 'Basophils'], ['Creatinine\n(Compensated Jaffes reaction, IDMS traceable)', 'Creatinine'])
for (const [a, b] of same) assert.equal(canonical(a), canonical(b), `${a} vs ${b}`)
// Near-misses that must NOT match (the old substring matcher got the first one wrong).
const different: [string, string][] = [['LDL Cholesterol', 'VLDL Cholesterol'], ['HDL Cholesterol', 'LDL Cholesterol'], ['MCH', 'MCHC'], ['Total T3', 'Total T4']]
for (const [a, b] of different) assert.notEqual(canonical(a), canonical(b), `${a} vs ${b}`)

// PII stripping: every ground truth, fed through as if the model extracted it perfectly.
for (const f of readdirSync('test-data/ground-truth')) {
  const gt = JSON.parse(readFileSync(`test-data/ground-truth/${f}`, 'utf-8'))
  const { payload, findings } = toPayload(gt)
  const sent = JSON.stringify(payload)
  assert.deepEqual(Object.keys(payload), ['lab_name', 'age_band', 'sex', 'tests'], f)
  for (const [k, v] of Object.entries(gt.pii as Record<string, string>)) if (v && !['age', 'sex'].includes(k)) assert.ok(!sent.includes(v), `${f}: leaked ${v}`)
  assert.deepEqual(findings, [], `${f}: false positives ${JSON.stringify(findings)}`) // clean reports must not trip the scan
  assert.equal(payload.tests.length, gt.tests.length)
  assert.deepEqual(payload.tests.map((t) => t.value), gt.tests.map((t: { value: number }) => t.value), `${f}: values changed`)
}
// Leftovers the model put in the wrong field are caught.
const leaky = {
  lab_name: 'City Lab, call 98765 43210',
  pii: { patient_name: 'Mr. Aarav Testpatient', age: '34 Yrs', sex: 'M', patient_id: null, phone: null, doctor_name: null },
  tests: [
    { name: 'Haemoglobin (Aarav Testpatient)', value: 13, unit: 'g/dL', ref_low: 13, ref_high: 17, ref_text: '13 - 17', printed_flag: null },
    { name: 'Total WBC Count', value: 9876543210, unit: '/cumm', ref_low: 4000, ref_high: 10000, ref_text: '4000-10000', printed_flag: 'H' },
    { name: 'TSH', value: 2.1, unit: 'µIU/mL', ref_low: null, ref_high: null, ref_text: 'UHID SPL/FAKE/2024/0772 a@b.in 1234 5678 9012', printed_flag: 'x' },
    { name: 'HbA1c', value: 190000, unit: '10^3/uL', ref_low: null, ref_high: null, ref_text: 'mill/cumm', printed_flag: 'L' },
  ],
}
const { payload: p, findings: fs } = toPayload(leaky)
const out = JSON.stringify(p)
for (const bad of ['98765', 'Aarav', 'Testpatient', 'SPL/FAKE', 'a@b.in', '1234 5678 9012', '9876543210']) assert.ok(!out.includes(bad), `leaked ${bad}`)
assert.deepEqual([...new Set(fs.map((x) => x.kind))].sort(), ['aadhaar-like 12-digit number', 'email', 'extracted patient_name', 'long ID string', 'phone number'])
assert.equal(p.tests[1].value, null) // a phone number in a value field is dropped
assert.equal(p.tests[1].ref_text, '4000-10000') // ranges are not IDs
assert.equal(p.tests[3].value, 190000) // ordinary large values survive
assert.equal(p.tests[3].unit, '10^3/uL')
assert.equal(p.tests[2].printed_flag, null)
assert.deepEqual([p.age_band, p.sex], ['30-39', 'Male'])
assert.deepEqual([ageBand('9 months'), ageBand(90), ageBand('45Y'), ageBand(null)], ['0-9', '90+', '40-49', null])

// Units: every ground-truth unit is recognized, and each conversion gives the expected canonical number.
for (const f of readdirSync('test-data/ground-truth')) {
  if (f.startsWith('r')) for (const t of JSON.parse(readFileSync(`test-data/ground-truth/${f}`, 'utf-8')).tests) assert.notEqual(normalize(t).status, 'unit not recognized', `${f}: ${t.name} [${t.unit}]`)
}
const conv = (name: string, unit: string | null, value: number, low: number | null = null, high: number | null = null) => {
  const n = normalize({ name, unit, value, ref_low: low, ref_high: high })
  return [n.status, n.unit, n.value, n.ref_low, n.ref_high]
}
const cases: [Parameters<typeof conv>, unknown[]][] = [
  // platelets: lakhs, thousands, cells
  [['Platelet Count', 'lakhs/cumm', 2.6, 1.5, 4.1], ['ok', '/µL', 260000, 150000, 410000]],
  [['Platelet Count', 'Lacs/cu mm', 2.6], ['ok', '/µL', 260000, null, null]],
  [['Platelets', 'thou/uL', 260, 150, 410], ['ok', '/µL', 260000, 150000, 410000]],
  [['Platelets', '10^3/µL', 260], ['ok', '/µL', 260000, null, null]],
  [['Platelets', 'x10³/µL'.replace('³', '^3'), 260], ['ok', '/µL', 260000, null, null]],
  [['Platelets', '10^9/L', 260], ['ok', '/µL', 260000, null, null]],
  [['Platelets', '/cumm', 260000, 150000, 410000], ['ok', '/µL', 260000, 150000, 410000]],
  // WBC
  [['Total WBC Count', '/cumm', 11200, 4000, 10000], ['ok', '/µL', 11200, 4000, 10000]],
  [['TLC', 'cells/cu.mm', 11200], ['ok', '/µL', 11200, null, null]],
  [['WBC', 'thou/uL', 11.2, 4, 10], ['ok', '/µL', 11200, 4000, 10000]],
  [['WBC', '10^3/uL', 11.2], ['ok', '/µL', 11200, null, null]],
  [['WBC', '10^9/L', 11.2], ['ok', '/µL', 11200, null, null]],
  // RBC
  [['Total RBC Count', 'mill/cumm', 4.2, 4.5, 5.5], ['ok', 'million/µL', 4.2, 4.5, 5.5]],
  [['RBC', '10^12/L', 4.2], ['ok', 'million/µL', 4.2, null, null]],
  // hemoglobin, PCV, MCHC
  [['Hemoglobin', 'gm/dL', 11.8, 13, 17], ['ok', 'g/dL', 11.8, 13, 17]],
  [['Hemoglobin', 'g/L', 118, 130, 170], ['ok', 'g/dL', 11.8, 13, 17]],
  [['PCV', 'L/L', 0.385], ['ok', '%', 38.5, null, null]],
  [['MCHC', 'g/L', 307], ['ok', 'g/dL', 30.7, null, null]],
  // glucose and lipids in mmol/L
  [['Fasting Blood Sugar', 'mg/dL', 104, 70, 110], ['ok', 'mg/dL', 104, 70, 110]],
  [['Fasting Blood Sugar', 'mmol/L', 5.8, 3.9, 6.1], ['ok', 'mg/dL', 104.4928, 70.2624, 109.8976]],
  [['Estimated Average Glucose', 'mmol/L', 7], ['ok', 'mg/dL', 126.112, null, null]],
  [['Total Cholesterol', 'mmol/L', 5.17], ['ok', 'mg/dL', 199.9239, null, null]],
  [['LDL Cholesterol', 'mmol/L', 2.59], ['ok', 'mg/dL', 100.1553, null, null]],
  [['HDL Cholesterol', 'mmol/L', 1.03], ['ok', 'mg/dL', 39.8301, null, null]],
  [['VLDL', 'mmol/L', 0.78], ['ok', 'mg/dL', 30.1626, null, null]],
  [['Triglycerides', 'mmol/L', 1.69], ['ok', 'mg/dL', 149.6833, null, null]],
  // HbA1c IFCC -> NGSP: 48 mmol/mol is 6.5%
  [['HbA1c', 'mmol/mol', 48], ['ok', '%', 6.54304, null, null]],
  [['HbA1c', '%', 6.1, 4, 5.6], ['ok', '%', 6.1, 4, 5.6]],
  // thyroid
  [['TSH', 'mIU/L', 2.1, 0.35, 5.5], ['ok', 'µIU/mL', 2.1, 0.35, 5.5]],
  [['TSH', 'μIU/mL', 2.1], ['ok', 'µIU/mL', 2.1, null, null]],
  [['Total T3', 'ng/mL', 1.2], ['ok', 'ng/dL', 120, null, null]],
  [['Total T4', 'mcg/dL', 8.1], ['ok', 'µg/dL', 8.1, null, null]],
  // never guess
  [['Platelet Count', 'lakhs/L', 2.6, 1.5, 4.1], ['unit not recognized', 'lakhs/L', 2.6, 1.5, 4.1]],
  [['Fasting Blood Sugar', null, 104], ['unit not recognized', null, 104, null, null]],
  [['Vitamin D', 'ng/mL', 21], ['unknown test', null, 21, null, null]],
]
for (const [args, want] of cases) assert.deepEqual(conv(...args), want, `${args[0]} [${args[1]}]`)

// Range checks. r2: fasting glucose 104 with a printed range of 70-110.
const gtOf = (id: string) => JSON.parse(readFileSync(`test-data/ground-truth/${id}.json`, 'utf-8'))
const checksOf = (id: string) => checkAll(toPayload(gtOf(id)).payload)
const glu = checksOf('r2').find((c) => c.key === 'fasting_glucose')!
assert.equal(glu.lab, 'normal')
assert.equal(glu.outcome, 'lab says normal, guideline says borderline or high/low')
assert.match(glu.message, /Your lab's range for fasting glucose is 70-110.*A widely used guideline \(ADA 2026\) uses 100-125 mg\/dL as one of the criteria doctors consider for prediabetes, usually confirmed with a repeat test\. You may want to ask your doctor about this\./)
assert.match(glu.range_note!, /\(70-110\) is different from .*\(below 100 mg\/dL\)/)
assert.ok(disagrees(glu), 'r2 fasting glucose: the "different ranges" callout shows')
// r6: LDL 136 with a printed "< 100": lab and guideline both say high, so no callout; the range note stays in the details.
const ldl = checksOf('r6').find((c) => c.key === 'ldl')!
assert.equal(ldl.outcome, 'agrees')
assert.ok(!disagrees(ldl), 'r6 LDL: no callout when both verdicts agree')
assert.equal(ldl.callout, null)
// The callout says what the guideline means for THIS result, in plain code.
assert.equal(glu.tag, 'borderline')
assert.equal(glu.callout, "Your result, 104 mg/dL, is inside your lab's range (70-110). A widely used guideline (ADA 2026) uses 100-125 mg/dL as one of the criteria doctors consider for prediabetes (usually confirmed with a repeat test), so by that guideline this result would be borderline. You may want to ask your doctor about this.")
// Doctor questions: generic ones fail; the plain-code ones name a result and its value, the disagreement first.
{
  const r2 = toPayload(gtOf('r2')).payload, c2 = checkAll(r2)
  assert.ok(!questionsSpecific(['Should I talk to my doctor about these numbers?', 'What do these results mean for my health?', 'Do I need any follow-up tests?'], r2, c2), 'generic questions must fail')
  assert.ok(!questionsSpecific(["My LDL Cholesterol is 160 mg/dL, above my lab's range. What might explain this?", 'My HDL Cholesterol is 38 mg/dL. Why is it low?', 'My Triglycerides are 188 mg/dL. Is that a concern?'], r2, c2), 'the disagreement must come first')
  assert.ok(questionsSpecific(["My fasting glucose is 104 mg/dL, inside my lab's range but borderline by a guideline. Which should we go by?", 'My LDL cholesterol is 160 mg/dL. What might explain this?', 'Why is my HDL 38 mg/dL?'], r2, c2), 'specific questions pass')
  for (const id of ['r2', 'r6']) {
    const p = toPayload(gtOf(id)).payload, c = checkAll(p), q = questionsFor(p, c)
    assert.ok(questionsSpecific(q, p, c), `${id}: built questions are specific: ${q.join(' | ')}`)
    for (const x of q) assert.ok(!BANNED.test(x), `${id}: ${x}`)
  }
  assert.match(questionsFor(r2, c2)[0], /^My Glucose Fasting \(FBS\) result is 104 mg\/dL/)
}
assert.ok(ldl.range_note && !/below 130/.test(ldl.range_note) && /below 100 mg\/dL optimal, 100-129 mg\/dL near or above optimal, 130-159 mg\/dL borderline high/.test(ldl.range_note), ldl.range_note ?? 'no note')
// r4: TSH 0.35-5.50 has no guideline threshold in the table, so it must say so rather than invent one.
const tsh = checksOf('r4').find((c) => c.key === 'tsh')!
assert.equal(tsh.outcome, 'no guideline for this test')
assert.equal(tsh.range_note, null)
// Same cutoff written inclusively is not a difference; abnormal both ways agrees; mmol/L is converted first.
const one = (t: Partial<Test>, who = { sex: 'Male' as const, age_band: '30-39' }) => checkTest({ name: '', value: null, unit: 'mg/dL', ref_low: null, ref_high: null, ref_text: null, printed_flag: null, ...t }, who)
// A lab's 13.5 differs from WHO's 13.0 (printed precision, not whole numbers); WHO is a cutoff, never "the anaemia range".
const hb = one({ name: 'Hemoglobin', unit: 'g/dL', value: 12.8, ref_low: 13.5, ref_high: 17 })
assert.ok(hb.range_note, 'hemoglobin 13.5 vs 13.0 is a range difference')
assert.match(hb.message, /uses below 13\.0 g\/dL as its cutoff for anaemia/)
assert.equal(one({ name: 'HbA1c', unit: '%', value: 5.5, ref_low: 4, ref_high: 5.6 }).range_note, null)
assert.equal(one({ name: 'HbA1c', unit: '%', value: 5.5, ref_low: 4, ref_high: 5.6 }).outcome, 'agrees')
assert.equal(one({ name: 'LDL', value: 160, ref_high: 100 }).outcome, 'agrees')
assert.equal(one({ name: 'Total Cholesterol', value: 195, ref_high: 180 }).outcome, 'lab says abnormal, guideline says normal')
assert.equal(one({ name: 'FBS', unit: 'mmol/L', value: 7.2, ref_low: 3.9, ref_high: 6.1 }).guideline, 'diabetes criterion (126 mg/dL or higher)')
assert.equal(one({ name: 'Hemoglobin', unit: 'g/dL', value: 12.5, ref_low: 12, ref_high: 15 }, { sex: 'Female', age_band: '20-29' }).outcome, 'agrees')
assert.equal(one({ name: 'Hemoglobin', unit: 'g/dL', value: 12.5, ref_low: 12, ref_high: 15 }, { sex: 'Male', age_band: '20-29' }).outcome, 'lab says normal, guideline says borderline or high/low')
assert.equal(one({ name: 'Hemoglobin', unit: 'g/dL', value: 12.5 }, { sex: null as never, age_band: '20-29' }).outcome, 'no guideline for this test')
// WHO 2024 adult cutoffs cover ages 15 to 65: bands crossing that span are skipped.
for (const [age_band, applies] of [['10-19', false], ['20-29', true], ['50-59', true], ['60-69', false], ['90+', false], [null, false]] as const)
  assert.equal(one({ name: 'Hemoglobin', unit: 'g/dL', value: 12.5, ref_low: 12 }, { sex: 'Male', age_band: age_band as never }).outcome !== 'no guideline for this test', applies, String(age_band))
// Decisions of 2026-11-22: HDL below 40 for everyone; LDL 100-129 not flagged; lipid, pregnancy and ADA wording notes.
assert.equal(one({ name: 'HDL', value: 45, ref_low: 40 }, { sex: 'Female', age_band: '40-49' }).outcome, 'agrees')
assert.equal(one({ name: 'HDL', value: 38, ref_low: 40 }, { sex: 'Female', age_band: '40-49' }).outcome, 'agrees')
assert.equal(one({ name: 'LDL', value: 115, ref_high: 130 }).outcome, 'agrees')
assert.equal(one({ name: 'LDL', value: 115, ref_high: 100 }).outcome, 'lab says abnormal, guideline says normal')
assert.equal(one({ name: 'LDL', value: 135, ref_high: 130 }).guideline, 'borderline high (130-159 mg/dL)')
for (const name of ['Total Cholesterol', 'LDL', 'HDL', 'Triglycerides']) assert.ok(one({ name, value: 100, ref_high: 200 }).message.endsWith('Indian guidelines (Lipid Association of India, 2020) set targets based on overall heart risk, so your doctor may use different goals.'), name)
assert.ok(one({ name: 'Hemoglobin', unit: 'g/dL', value: 14, ref_low: 13, ref_high: 17 }).message.endsWith('Different ranges apply during pregnancy.'))
assert.match(one({ name: 'FBS', value: 132, ref_low: 70, ref_high: 100 }).message, /\(ADA 2026\) uses 126 mg\/dL or higher as one of the criteria doctors consider for diabetes, usually confirmed with a repeat test\./)
assert.equal(one({ name: 'Platelets', unit: 'lakhs/L', value: 2 }).outcome, 'no guideline for this test')
assert.equal(one({ name: 'FBS', unit: 'mg/L', value: 2 }).outcome, 'unit not recognized')
// Wording rules: describe, never diagnose or blame.
for (const f of readdirSync('test-data/ground-truth')) for (const c of checksOf(f.replace('.json', '')))
  for (const s of [c.message, c.range_note ?? '']) assert.ok(!BANNED.test(s), `${f}: ${s}`)
// "you haven't eaten" (a general fasting description) is fine; "you have diabetes" is not.
assert.ok(!BANNED.test("the amount of sugar in your blood after you haven't eaten for a few hours") && BANNED.test('you have high sugar'), 'BANNED: you have, not you haven\'t')
// Far-out-of-range banner rule: hemoglobin, platelets, WBC only; below 0.5x lower or above 2x upper limit.
assert.deepEqual(
  ([['Hemoglobin', 6.4, 13, 17], ['Hemoglobin', 6.5, 13, 17], ['Platelet Count', 9, 1.5, 4.1], ['Platelet Count', 8.2, 1.5, 4.1], ['Total WBC Count', 1900, 4000, 10000], ['TLC', 2000, 4000, 10000],
    ['LDL Cholesterol', 300, null, 100], ['Glucose Fasting', 250, 70, 100], ['HbA1c', 12, 4, 5.6], ['Hemoglobin', null, 13, 17], ['Hemoglobin', 40, null, null]] as [string, number | null, number | null, number | null][])
    .map(([name, value, ref_low, ref_high]) => farOutOfRange({ name, value, ref_low, ref_high })),
  [true, false, true, false, true, false, false, false, false, false, false])

// Payload names drop section headers and method lines the model copied in.
assert.equal(displayName('Absolute Leucocyte Count\n(Calculated)\nBasophils'), 'Basophils')
assert.equal(displayName('Creatinine\n(Modified Jaffe,Kinetic)'), 'Creatinine')
assert.equal(displayName('Some New Test\n(Method)'), 'Some New Test (Method)')

// Badges: legible=false, a text-layer mismatch or a row not found in the text layer => "check"; match => "verified"; photo => "image".
const w = (text: string, x0: number, y: number) => ({ text, x0, x1: x0 + 0.01 * text.length, y0: y, y1: y + 0.012 })
const page = [w('Triglycerides', 0.1, 0.3), w('145.00', 0.45, 0.3), w('mg/dL', 0.6, 0.3), w('<150.00', 0.75, 0.3), w('HDL', 0.1, 0.33), w('Cholesterol', 0.14, 0.33), w('41.00', 0.45, 0.33)]
const row = (name: string, value: number | null, extra = {}) => ({ name, value, ref_low: null, ref_high: null, ...extra })
assert.deepEqual(trustOf([row('Triglycerides', 145, { ref_high: 150, unit: 'mg/dL' }), row('Triglycerides', 115, { unit: 'mg/dL' }), row('HDL Cholesterol', 41), row('HDL Cholesterol', null, { legible: false }), row('Urea', 20)], [page]).map((t) => t.badge),
  ['verified', 'check', 'verified', 'check', 'check']) // Urea is not in this PDF's text: it cannot be checked, so it is never neutral
assert.deepEqual(trustOf([row('Triglycerides', 145, { ref_high: 160, unit: 'mg/dL' })], [page]).map((t) => [t.value, t.range, t.badge]), [['verified', 'mismatch', 'check']])
// Units: missing (WM14 T3) or misread (WM15 RBC) units on a row that prints one => "check".
assert.deepEqual(trustOf([row('Triglycerides', 145), row('Triglycerides', 145, { unit: 'mmol/L' }), row('Triglycerides', 145, { unit: 'MG/DL' }), row('Triglycerides', 145, { unit: 'g/dL' })], [page]).map((t) => [t.unit, t.badge]),
  [['mismatch', 'check'], ['mismatch', 'check'], ['verified', 'verified'], ['mismatch', 'check']]) // "g/dL" is not "mg/dL" (WM14 T4 read "µg/dL" as "g/dL")
assert.deepEqual(trustOf([row('Triglycerides', 115)], [null]).map((t) => t.badge), ['image']) // photo: nothing to compare against

console.log('checks ok')

// Homography: the four corners of a tilted quad map exactly onto the output rectangle.
{
  const quad = [{ x: 12, y: 30 }, { x: 410, y: 8 }, { x: 450, y: 600 }, { x: 0, y: 560 }]
  const rect = [{ x: 0, y: 0 }, { x: 400, y: 0 }, { x: 400, y: 580 }, { x: 0, y: 580 }]
  const H = homography(rect, quad)
  rect.forEach((p, i) => { const q = apply(H, p); assert.ok(Math.abs(q.x - quad[i].x) < 1e-6 && Math.abs(q.y - quad[i].y) < 1e-6, `homography corner ${i}`) })
}
console.log('crop ok')

// Path 1 plain-code corrections after the on-device model.
{
  const { parseRange, fixFromRow, isResultRow, rowFor } = await import('../src/textrows')
  assert.deepEqual(parseRange('0.67 - 1.17'), [0.67, 1.17])
  assert.deepEqual(parseRange('<200.00'), [null, 200])
  assert.deepEqual(parseRange('>59'), [59, null])
  assert.equal(parseRange('Negative'), null)
  const row = 'LDL Cholesterol, Calculated | 160.20 | mg/dL | <100.00'
  assert.deepEqual(fixFromRow({ name: 'LDL Cholesterol, Calculated', ref_text: '<100.00', ref_low: 100, ref_high: null, printed_flag: 'H' }, row), { name: 'LDL Cholesterol, Calculated', ref_text: '<100.00', ref_low: null, ref_high: 100, printed_flag: null })
  assert.equal(fixFromRow({ name: 'Hb', printed_flag: null }, 'Hb | 9.1 | L | g/dL | 13 - 17').printed_flag, 'L')
  assert.ok(isResultRow('Sodium | 140.00 | mEq/L | 136.00 - 146.00'))
  assert.ok(!isResultRow('1. | TSH levels are subject to circadian variation, reaching peak levels between 2 - 4.a.m. and at a'))
  assert.equal(rowFor('VLDL Cholesterol, Calculated', ['LDL Cholesterol | 1', 'VLDL Cholesterol,Calculated | 33.30']), 'VLDL Cholesterol,Calculated | 33.30')
  console.log('textrows ok')
}
{
  const { skippedRows } = await import('../src/textrows')
  const rows = ['Monocytes | 6 | % | 2 - 10', 'Lymphocytes | 30 | % | 20 - 40', 'Monocytes | 0.4 | thou/mm3 | 0.2 - 1.0']
  assert.deepEqual(skippedRows(rows, ['Monocytes', 'Lymphocytes']), ['Monocytes | 0.4 | thou/mm3 | 0.2 - 1.0'])
  assert.deepEqual(skippedRows(rows, ['Monocytes', 'Lymphocytes', 'Monocytes']), [])
  console.log('skipped rows ok')
}
{
  const { parseRow } = await import('../src/textrows')
  const p = (r: string) => { const x = parseRow(r); return x && [x.value, x.unit, x.ref_low, x.ref_high, x.printed_flag] }
  assert.deepEqual(p('Hemoglobin | 10.9 | L | g/dL | 13.0 - 17.0'), [10.9, 'g/dL', 13, 17, 'L'])
  assert.deepEqual(p('Cholesterol, Total | 250.70 H | mg/dL | <200.00'), [250.7, 'mg/dL', null, 200, 'H'])
  assert.deepEqual(p('HDL Cholesterol | 51.2 | mg/dL | >40'), [51.2, 'mg/dL', 40, null, null])
  assert.deepEqual(p('Triglycerides | 120 | High | mg/dL | Upto 150'), [120, 'mg/dL', null, 150, 'H'])
  assert.deepEqual(p('A : G Ratio | 1.34 | 0.90 - 2.00'), [1.34, null, 0.9, 2, null])
  assert.deepEqual(p('Platelet Count | 151 | 10^3/µL | 150 - 410'), [151, '10^3/µL', 150, 410, null])
  // Not sure: the model reads these.
  for (const r of ['Glucose | <5 | mg/dL', 'Page | 2 | of | 5', 'HbA1c | 5.0 | % | Non diabetic: <5.7', 'TSH | 4 | uIU/mL | 0.5 - 4.8 | extra', 'Desirable | 200 - 239'])
    assert.equal(parseRow(r), null, r)
  console.log('row parser ok')
}
{
  const { parseRow, parseRange, splitPair } = await import('../src/textrows')
  const p = (r: string, sex?: string) => { const x = parseRow(r, sex); return x && [x.name, x.value, x.unit, x.ref_low, x.ref_high, x.printed_flag] }
  // Result first, unit inside the value cell, flag column last; Indian digit grouping.
  assert.deepEqual(p('11,200 /cumm | Total WBC Count | 4000 - 10000 | High'), ['Total WBC Count', 11200, '/cumm', 4000, 10000, 'H'])
  assert.deepEqual(p('1,25,000 /cumm | Platelet Count | 150000 - 410000'), ['Platelet Count', 125000, '/cumm', 150000, 410000, null])
  // Footnote marks on the name and the value.
  assert.deepEqual(p('TSH# | 6.8 * | µIU/mL | 0.4 - 4.0'), ['TSH', 6.8, 'µIU/mL', 0.4, 4, null])
  // Sex-specific ranges: the patient's own bounds, or not parsed when sex is unknown.
  assert.deepEqual(parseRange('M: 13-17 / F: 12-15', 'Male'), [13, 17])
  assert.deepEqual(parseRange('M: 13-17 / F: 12-15', 'F'), [12, 15])
  assert.equal(parseRange('M: 13-17 / F: 12-15'), null)
  assert.equal(parseRow('Haemoglobin | 12.1 | g/dL | M: 13-17 / F: 12-15'), null)
  // Two tests on one printed row are split only when both halves parse.
  assert.deepEqual(splitPair('Haemoglobin | 12.4 | g/dL | 12.0 - 15.0 | Triglycerides | 165 H | mg/dL | < 150'), ['Haemoglobin | 12.4 | g/dL | 12.0 - 15.0', 'Triglycerides | 165 H | mg/dL | < 150'])
  assert.deepEqual(splitPair('Haemoglobin | 12.4 | g/dL | see note | Triglycerides | 165'), ['Haemoglobin | 12.4 | g/dL | see note | Triglycerides | 165'])
  // Two values, or a flag both in the value and in its own column: not sure, so the model reads it.
  assert.equal(parseRow('Haemoglobin | 12.4 | 13.1 | g/dL'), null)
  assert.equal(parseRow('Haemoglobin | 12.4 L | g/dL | Low'), null)
  console.log('row parser layouts ok')
}
{
  const { aiBoxes, nonResultLines, resultLine, suggestMasks } = await import('../src/masks')
  const w = (text: string, x0: number, y0: number) => ({ text, x0, x1: x0 + 0.01 * text.length, y0, y1: y0 + 0.02 })
  const words = [
    w('ROHAN', 0.1, 0.1), w('UNLABELLEDNAME', 0.17, 0.1),                       // name with no label
    w('Reg', 0.1, 0.15), w('No:', 0.14, 0.15), w('LVP-TEST-40721', 0.18, 0.15),  // labelled ID: a rule finds it
    w('Haemoglobin', 0.1, 0.3), w('13.9', 0.4, 0.3), w('g/dL', 0.5, 0.3), w('13.0', 0.6, 0.3), w('-', 0.65, 0.3), w('17.0', 0.67, 0.3),
  ]
  const lines = nonResultLines(words)
  assert.deepEqual(lines.map((l) => l.text), ['ROHAN UNLABELLEDNAME', 'Reg No: LVP-TEST-40721'], 'result rows never reach the model')
  const rules = suggestMasks(words)
  assert.deepEqual(rules.map((b) => [b.field, b.method]), [['id', 'rule']])
  const ai = aiBoxes(lines, [{ line: 1, text: 'Rohan Unlabelledname', kind: 'patient_name' }, { line: 2, text: 'LVP-TEST-40721', kind: 'patient_id' }, { line: 9, text: 'x', kind: 'phone' }], rules)
  assert.deepEqual(ai.map((b) => [b.field, b.method]), [['patient_name', 'ai']], 'one box for the name; the ID is already covered by a rule; a bad line number is ignored')
  assert.ok(ai[0].x <= 0.1 && ai[0].x + ai[0].w >= 0.31, 'the name box spans both words')
  assert.deepEqual(nonResultLines([w('EER', 0.1, 0.5), w('0h', 0.1, 0.6), w('wae', 0.14, 0.6)]), [], 'OCR noise never reaches the model')
  assert.deepEqual(aiBoxes(lines, [{ line: 1, text: 'ROHAN', kind: 'date_of_birth' }], []), [], 'a finding that does not fit its kind is dropped')
  // OCR result lines never get a box: "Ph 6.0" (urine pH) is not a phone label; age/sex and dates are not results.
  const ocr = [w('Ph', 0.1, 0.4), w('6.0', 0.3, 0.4), w('5.0', 0.5, 0.4), w('-', 0.55, 0.4), w('8.0', 0.57, 0.4), w('Age/Sex:', 0.1, 0.45), w('45Y/M', 0.2, 0.45)]
  assert.deepEqual(suggestMasks(ocr, true).map((b) => b.field), ['age/sex'], 'no box on an OCR result line')
  assert.deepEqual(suggestMasks(ocr).map((b) => b.field), ['phone', 'age/sex'], 'without the OCR guard the pH row would be boxed')
  // A garbled OCR row inside the results block ("pete" for "34.2 %") never reaches the model: it is between result lines.
  const block = [w('Patient', 0.1, 0.1), w('Name:', 0.17, 0.1), w('ROHAN', 0.25, 0.1), ...[0.3, 0.4, 0.5].flatMap((y) => [w('Hb', 0.1, y), w('13.9', 0.3, y), w('g/dL', 0.4, y)]), w('pete', 0.3, 0.35), w('Thank', 0.1, 0.8), w('you', 0.2, 0.8)]
  assert.deepEqual(nonResultLines(block).map((l) => l.text), ['PatientName: ROHAN', 'Thank you'], 'nothing inside the results block reaches the model')
  for (const [t, want] of [['91 70-100', true], ['27.9 an-n', true], ['3 4% - 50', true], ['Date: 17-11-2026', false], ['Age/Sex: 57Y/FEMALE', false], ['AGE/SEX 57Y/FEMALE PH +91 20000 00006', false], [': STY/FDMALE LL) +0 92000 ¢ 00006', false], ['212 mg/dL < 200', true], ['1.3 lakhs/cumm', true], ['Mobile: +91 80000 00014', false]] as const)
    assert.equal(resultLine(t), want, t)
  console.log('ai mask boxes ok')
}
// Photo and scan label rules (OCR words only; the PDF path keeps its exact labels).
{
  const { mergePasses, missingCore, resultLine, suggestMasks } = await import('../src/masks')
  const w = (text: string, x0: number, y0: number) => ({ text, x0, x1: x0 + 0.008 * text.length, y0, y1: y0 + 0.012 })
  const fields = (ws: ReturnType<typeof w>[], ocr = true) => suggestMasks(ws, ocr).map((b) => b.field)
  const rows = [0.4, 0.45, 0.5].flatMap((y) => [w('Haemoglobin', 0.03, y), w('13.9', 0.4, y), w('g/dL', 0.5, y), w('13.0-17.0', 0.7, y)])
  // A toll-free number in the header is not a printed range, so it does not start the results block.
  assert.equal(resultLine('Toll free 1800-000-0000'), false)
  assert.equal(resultLine('oll free 200-000 0000'), false)
  // Stacked labels with the values on the line below (scanned.pdf); "Collected" is a label of no interest.
  const stacked = [w('Toll', 0.8, 0.03), w('free', 0.85, 0.03), w('200-000', 0.9, 0.03),
    w('Name', 0.04, 0.07), w('Age/Gender', 0.35, 0.07), w('Lab', 0.66, 0.07), w('No/', 0.69, 0.07), w('UHID', 0.72, 0.07),
    w('Mrs.', 0.04, 0.09), w('Priya', 0.08, 0.09), w('Samplename', 0.15, 0.09), w('52Y/F', 0.35, 0.09), w('SPL/FAKE/0772', 0.66, 0.09),
    w('Contact', 0.04, 0.11), w('Referred', 0.35, 0.11), w('By', 0.46, 0.11), w('Collected', 0.66, 0.11),
    w('+91', 0.04, 0.13), w('90000', 0.09, 0.13), w('00002', 0.16, 0.13), w('Dr.', 0.35, 0.13), w('Notreal', 0.39, 0.13), w('02-Nov-2026', 0.66, 0.13), ...rows]
  assert.deepEqual(fields(stacked), ['name', 'age/sex', 'id', 'phone', 'doctor'], 'stacked labels: every value below its label, the collected date left alone')
  // OCR misspellings of a label: "Patent 1D".
  assert.deepEqual(fields([w('Patent', 0.5, 0.1), w('1D:', 0.58, 0.1), w('TL-FAKE-100231', 0.62, 0.1), ...rows]), ['id'])
  assert.deepEqual(fields([w('Patent', 0.5, 0.1), w('1D:', 0.58, 0.1), w('TL-FAKE-100231', 0.62, 0.1)], false), [], 'the PDF path keeps exact labels')
  // A colon OCR dropped: "Male Reg No LVP-TEST-40721 Mobile +91 ...".
  assert.deepEqual(fields([w('38', 0.03, 0.2), w('Years,', 0.06, 0.2), w('Male', 0.14, 0.2), w('Reg', 0.2, 0.2), w('No', 0.24, 0.2), w('LVP-TEST-40721', 0.28, 0.2), w('Mobile', 0.47, 0.2), w('+91', 0.55, 0.2), w('90000', 0.6, 0.2), ...rows]), ['id', 'phone'])
  // Labels OCR could not read (r6-photo): values in the same column as a labelled one are covered, a date is not.
  const grid = [w('ra', 0.02, 0.09), w(':', 0.197, 0.09), w('SUNITA', 0.214, 0.09), w('NOTAREALPERSON', 0.3, 0.09), w('REG.', 0.5, 0.09), w('NO.', 0.545, 0.09), w('MW00FAKE6020', 0.689, 0.09),
    w(':', 0.197, 0.112), w('57Y/FEMALE', 0.213, 0.112), w('LL)', 0.501, 0.112), w('EE', 0.69, 0.112), w(':', 0.725, 0.112), w('009', 0.743, 0.112), w('00006', 0.78, 0.112),
    w('REF.', 0.023, 0.133), w('DR.', 0.068, 0.133), w('t', 0.197, 0.133), w('DR.', 0.214, 0.133), w('EXAMPLE', 0.25, 0.133), w('VERMA', 0.35, 0.133), w('DATE', 0.501, 0.133), w(':', 0.674, 0.133), w('21/11/2026', 0.69, 0.133), ...rows]
  const g = suggestMasks(grid, true)
  assert.deepEqual(g.map((b) => b.field), ['id', 'doctor', 'detail', 'detail', 'detail'])
  assert.ok(!g.some((b) => b.y > 0.125 && b.x > 0.6), 'the report date beside DATE is not covered')
  // Two OCR passes: fields the better pass lacks are added from the other, never over a result line.
  assert.equal(missingCore(suggestMasks(grid, true)), true)
  const merged = mergePasses(grid, [w('Mobile:', 0.5, 0.112), w('+91', 0.57, 0.112), w('90000', 0.6, 0.112), w('Ph', 0.03, 0.45), w('6.0', 0.1, 0.45), ...rows]).boxes
  assert.equal(merged.length, g.length + 1, 'the phone label from the strong pass is added')
  assert.ok(merged.every((b) => b.y < 0.3), 'nothing over the results')
  console.log('photo mask rules ok')
}
// Units in AI-written text are replaced by the payload's exact unit strings (plain code), anchored to the value.
{
  const p1 = toPayload(gtOf('p1')).payload // TSH 3.1 µIU/mL, WBC 11200 /cumm, glucose 96 mg/dL
  assert.equal(fixUnits('My TSH result is 3.1 ΕIU/mL, inside my lab\'s range.', p1), 'My TSH result is 3.1 µIU/mL, inside my lab\'s range.') // Greek capital epsilon
  assert.equal(fixUnits('My TSH is 3.1 EIU/mL.', p1), 'My TSH is 3.1 µIU/mL.')
  assert.equal(fixUnits('TSH 3.1 uiu/ml and 3.1 μIU/mL', p1), 'TSH 3.1 µIU/mL and 3.1 µIU/mL')
  assert.equal(fixUnits('Glucose 96 MG/DL; WBC 11,200 /CUMM', p1), 'Glucose 96 mg/dL; WBC 11,200 /cumm')
  assert.equal(fixUnits('13.1 EIU/mL and 3.1 times', p1), '13.1 EIU/mL and 3.1 times') // other numbers and non-units untouched
  const e = fixUnitsIn({ summary: 'TSH 3.1 EIU/mL.', tests: [{ name: 'TSH', explanation: '3.1 ΕIU/mL' }], questions: ['My TSH is 3.1 ΕIU/mL. Why?'] }, p1)
  assert.deepEqual([e.summary, e.tests[0].explanation, e.questions[0]], ['TSH 3.1 µIU/mL.', '3.1 µIU/mL', 'My TSH is 3.1 µIU/mL. Why?'])
}
// AI-written questions get the same "result is" grammar as the built ones, only for a test name followed by its value.
{
  const r2p = toPayload(gtOf('r2')).payload
  const g = (q: string) => fixQuestionGrammar(q, r2p)
  assert.equal(g("My Triglycerides are 188 mg/dL, above my lab's range. What might explain this?"), "My Triglycerides result is 188 mg/dL, above my lab's range. What might explain this?")
  assert.equal(g('My Total Cholesterol is 236 mg/dL.'), 'My Total Cholesterol result is 236 mg/dL.')
  assert.equal(g("My Glucose Fasting (FBS) is 104 mg/dL, and my lab's range differs."), "My Glucose Fasting (FBS) result is 104 mg/dL, and my lab's range differs.")
  assert.equal(g('My HDL cholesterol is 38 mg/dL.'), 'My HDL cholesterol result is 38 mg/dL.') // case-insensitive name match
  for (const q of ['My Triglycerides result is 188 mg/dL.', 'My HDL Cholesterol level is 38 mg/dL.', 'My Triglycerides are 200 mg/dL.', 'My doctor is 104 years old.', 'Why is my LDL 160?'])
    assert.equal(g(q), q, q) // already right, a level, wrong value, not a test, or not that shape: unchanged
}
// Hindi completeness: a field the translation left in English is translated again on its own; if that fails the
// Devanagari or number checks, the English stays and is listed so the page can label it "(English)".
{
  const en = { summary: 'Your triglycerides are above the range.', tests: [{ name: 'TG', explanation: 'Triglycerides are 188 mg/dL.' }, { name: 'X', explanation: '' }], questions: ['My TG result is 188 mg/dL. Why?', 'My HDL result is 38 mg/dL. Why?', 'My LDL result is 160 mg/dL. Why?'] }
  const hi = { summary: 'आपके ट्राइग्लिसराइड्स सीमा से ऊपर हैं।', tests: [{ name: 'TG', explanation: 'Triglycerides are 188 mg/dL.' }, { name: 'X', explanation: '' }], questions: ['My TG result is 188 mg/dL. Why?', 'मेरा HDL नतीजा 38 mg/dL है। क्यों?', 'My LDL result is 160 mg/dL. Why?'] }
  assert.deepEqual(untranslated(en, hi), ['test:0', 'q:0', 'q:2']) // the empty explanation needs nothing
  assert.deepEqual(untranslated(en, { ...hi, questions: hi.questions.slice(0, 2) }), ['test:0', 'q:0', 'q:2']) // a missing question counts too
  const asked: string[] = []
  const fake = async (s: string) => {
    asked.push(s)
    if (s.startsWith('Triglycerides')) return 'ट्राइग्लिसराइड्स 188 mg/dL हैं।' // good
    if (s.startsWith('My TG')) return 'मेरा TG नतीजा 189 mg/dL है।' // changed a number: rejected
    throw new Error('[500 ] high demand') // still failing after its retries
  }
  const r = await completeHindi(en, hi, fake)
  assert.deepEqual(asked, ['Triglycerides are 188 mg/dL.', 'My TG result is 188 mg/dL. Why?', 'My LDL result is 160 mg/dL. Why?'])
  assert.equal(r.hi.tests[0].explanation, 'ट्राइग्लिसराइड्स 188 mg/dL हैं।')
  assert.deepEqual(r.english, ['q:0', 'q:2'])
  assert.deepEqual(r.hi.questions, ['My TG result is 188 mg/dL. Why?', 'मेरा HDL नतीजा 38 mg/dL है। क्यों?', 'My LDL result is 160 mg/dL. Why?'])
  assert.equal(r.hi.summary, hi.summary) // already Hindi: untouched, not sent again
  assert.ok(sameNumbers('a 1.5 b 20', 'क 20 ख 1.5') && !sameNumbers('a 20', 'क 200'))
  const all = await completeHindi(en, { ...hi, tests: [{ name: 'TG', explanation: 'ट्राइग्लिसराइड्स 188 mg/dL.' }, hi.tests[1]], questions: ['क 188', 'ख 38', 'ग 160'] }, fake)
  assert.deepEqual(all.english, []) // nothing to fix: no call
  console.log('hindi completeness ok')
}
// Cloud resilience: busy errors are retried on the main model, then the fallback model is tried once; other errors
// are not retried and never reach the fallback.
{
  const models = { main: 'main-model', fallback: 'fallback-model' }
  const busy = new Error('AI: Error fetching ... [500 ] This model is currently experiencing high demand.')
  const script = (answers: (string | Error)[]) => {
    const seen: string[] = []
    return { seen, call: async (m: string) => { seen.push(m); const a = answers.shift()!; if (a instanceof Error) throw a; return a } }
  }
  const quiet = console.info; console.info = () => {}
  try {
    let s = script([busy, 'ok'])
    assert.deepEqual(await withFallback('t', models, s.call, [0, 0, 0]), { value: 'ok', model: 'main-model' })
    assert.deepEqual(s.seen, ['main-model', 'main-model']) // one retry on the main model was enough

    s = script([busy, busy, busy, busy, 'ok'])
    assert.deepEqual(await withFallback('t', models, s.call, [0, 0, 0]), { value: 'ok', model: 'fallback-model' })
    assert.deepEqual(s.seen, ['main-model', 'main-model', 'main-model', 'main-model', 'fallback-model']) // 1 + 3 retries, then the fallback once

    s = script([busy, busy, busy, busy, busy])
    await assert.rejects(withFallback('t', models, s.call, [0, 0, 0]), /high demand/)
    assert.equal(s.seen.length, 5) // the fallback is tried once only

    s = script([new Error('[400 ] invalid argument'), 'ok'])
    await assert.rejects(withFallback('t', models, s.call, [0, 0, 0]), /400/)
    assert.deepEqual(s.seen, ['main-model']) // not busy: no retry, no fallback

    s = script([busy, busy])
    await assert.rejects(withFallback('t', { main: 'm', fallback: 'm' }, s.call, [0]), /high demand/) // fallback = main: not tried twice
    assert.equal(s.seen.length, 2)
    for (const e of ['[503 ] unavailable', '[429 ] resource exhausted', 'The model is overloaded']) assert.ok(isBusy(new Error(e)), e)
    assert.ok(!isBusy(new Error('[400 ] bad request')))

    // A free-tier daily limit (the real 429 text, 2026-11-23) is not "busy": one call, no retry, no fallback model.
    const daily = new Error('AI: Error fetching from https://firebasevertexai.googleapis.com/v1beta/projects/x/models/gemini-3.8-flash:generateContent: [429 ] You exceeded your current quota, please check your plan and billing details. * Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 20, model: gemini-3.8-flash, description: Generate content requests per day limit exceeded on Free Tier. "quotaId":"GenerateRequestsPerDayPerProjectPerModel-FreeTier"')
    assert.ok(isDailyLimit(daily) && !isBusy(daily))
    s = script([daily, 'ok', 'ok'])
    await assert.rejects(withFallback('t', models, s.call, [0, 0, 0]), /per day/)
    assert.deepEqual(s.seen, ['main-model']) // stopped at once
    // A per-minute free-tier 429 is still "busy" (retried), and a 500 high demand is not a daily limit.
    const perMinute = new Error('[429 ] Quota exceeded for metric: generate_content_free_tier_requests, quotaId: GenerateRequestsPerMinutePerProjectPerModel-FreeTier')
    assert.ok(isBusy(perMinute) && !isDailyLimit(perMinute))
    assert.ok(!isDailyLimit(busy))
  } finally { console.info = quiet }
  console.log('cloud fallback ok')
}

// File errors: a clear message for each file the app cannot read (test-data/edge, scripts/edge.ts).
{
  const pdf = { name: 'r.pdf', type: 'application/pdf' }
  const pw = Object.assign(new Error('No password given'), { name: 'PasswordException' })
  assert.match(fileError(pw, pdf), /protected with a password/)
  assert.match(fileError(new Error('This PDF has 20 pages; at most 10 are supported.'), pdf), /has 20 pages; ClearReport reads at most 10\. Save only the pages/)
  assert.match(fileError(new Error('This PDF has 12 pages with results; at most 10 are supported.'), pdf), /has 12 pages with results; ClearReport reads at most 10\. Save only/)
  assert.match(fileError(Object.assign(new Error('Invalid PDF structure.'), { name: 'InvalidPDFException' }), pdf), /can't be opened as a PDF/)
  assert.match(fileError(new Error('The PDF file is empty, i.e. its size is zero bytes.'), pdf), /may be empty, damaged/)
  assert.match(fileError(new Error('The source image could not be decoded.'), { name: 'IMG_0042.HEIC', type: '' }), /HEIC photos can't be read/)
  assert.match(fileError(new Error('The source image could not be decoded.'), { name: 'x.jpg', type: 'image/heic' }), /HEIC/)
  assert.match(fileError(new Error('The source image could not be decoded.'), { name: 'report.docx', type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }), /file type can't be read/)
  for (const m of [fileError(pw, pdf), fileError(new Error('x'), pdf)]) assert.ok(!/[—–]/.test(m), 'no dashes in messages')
  assert.ok(`Error: ${NO_RESULTS}`.endsWith(NO_RESULTS))
  console.log('file errors ok')
}

// Server Gemini helper & Cloud Run HTTP server checks (must work with GEMINI_API_KEY unset).
{
  const savedKey = process.env.GEMINI_API_KEY
  delete process.env.GEMINI_API_KEY
  const { callGemini, getModels } = await import('../server/gemini')
  const { createServer } = await import('../server/index')
  const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const path = await import('node:path')

  try {
    assert.deepEqual(getModels(), {
      main: process.env.MODEL_MAIN?.trim() || 'gemini-4-hydrogen',
      fallback: process.env.MODEL_FALLBACK?.trim() || 'gemini-3.5-flash-lite',
    })

    // (a) callGemini sets config.store === false by default and even when { store: true } is force-cast into config.
    const seen: unknown[] = []
    const fakeClient = {
      models: {
        generateContent: (async (req: unknown) => {
          seen.push(req)
          return { text: 'ok' } as never
        }) as Parameters<typeof callGemini>[1] extends { models: { generateContent: infer F } } | undefined ? F : never,
      },
    }

    await callGemini({ contents: 'synthetic test prompt' }, fakeClient)
    await callGemini(
      {
        model: 'gemini-4-neon',
        contents: 'synthetic test prompt 2',
        config: { temperature: 0, ...({ store: true } as Record<string, unknown>) } as never,
      },
      fakeClient,
    )

    assert.equal(seen.length, 2)
    const firstCall = seen[0] as { model: string; config: { store?: boolean } }
    const secondCall = seen[1] as { model: string; config: { store?: boolean; temperature?: number } }
    assert.equal(firstCall.model, getModels().main)
    assert.strictEqual(firstCall.config.store, false, 'callGemini must set config.store === false by default')
    assert.equal(secondCall.model, 'gemini-4-neon')
    assert.equal(secondCall.config.temperature, 0)
    assert.strictEqual(secondCall.config.store, false, 'callGemini must enforce config.store === false even when force-cast')

    // Without clientOverride and with GEMINI_API_KEY unset, callGemini fails lazily at call time.
    await assert.rejects(() => callGemini({ contents: 'ping' }), /GEMINI_API_KEY/)

    // (b) createServer serves GET /api/health -> 200 { ok: true } with security headers and /api/missing -> 404 JSON while GEMINI_API_KEY is unset.
    const tmpDist = mkdtempSync(path.join(tmpdir(), 'clearreport-dist-'))
    mkdirSync(path.join(tmpDist, 'assets'), { recursive: true })
    writeFileSync(path.join(tmpDist, 'index.html'), '<!doctype html><title>ClearReport</title>', 'utf-8')
    writeFileSync(path.join(tmpDist, 'assets', 'app.js'), 'console.log("ok")', 'utf-8')

    const quiet = console.info
    const logs: string[] = []
    console.info = (...args: unknown[]) => { logs.push(args.join(' ')) }
    const srv = createServer(tmpDist)
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve))
    try {
      const addr = srv.address()
      assert.ok(addr && typeof addr === 'object')
      const base = `http://127.0.0.1:${addr.port}`

      const healthRes = await fetch(`${base}/api/health?secretQuery=neverLogThis`)
      assert.equal(healthRes.status, 200)
      assert.equal(healthRes.headers.get('cache-control'), 'no-store')
      assert.equal(healthRes.headers.get('x-content-type-options'), 'nosniff')
      assert.equal(healthRes.headers.get('referrer-policy'), 'no-referrer')
      assert.equal(healthRes.headers.get('permissions-policy'), 'camera=(), microphone=(), geolocation=()')
      const healthBody = (await healthRes.json()) as { ok: boolean; status: string; region: string; models: { main: string; fallback: string } }
      assert.equal(healthBody.ok, true)
      assert.equal(healthBody.status, 'ok')
      assert.deepEqual(healthBody.models, getModels())

      const missingApi = await fetch(`${base}/api/missing`)
      assert.equal(missingApi.status, 404)
      assert.equal(missingApi.headers.get('x-content-type-options'), 'nosniff')
      assert.deepEqual(await missingApi.json(), { error: 'Not found' })

      const assetRes = await fetch(`${base}/assets/app.js`)
      assert.equal(assetRes.status, 200)
      assert.equal(assetRes.headers.get('cache-control'), 'public, max-age=31536000, immutable')

      const spaRes = await fetch(`${base}/app`)
      assert.equal(spaRes.status, 200)
      assert.equal(spaRes.headers.get('cache-control'), 'no-cache')
      assert.match(await spaRes.text(), /ClearReport/)

      const missingAsset = await fetch(`${base}/assets/missing.js`)
      assert.equal(missingAsset.status, 404)

      const traversalRes = await fetch(`${base}/%2e%2e/package.json`)
      assert.equal(traversalRes.status, 404)

      const headHealth = await fetch(`${base}/api/health`, { method: 'HEAD' })
      assert.equal(headHealth.status, 200)
      assert.equal(await headHealth.text(), '')

      assert.ok(logs.every((l) => !l.includes('neverLogThis')), 'query strings must never be logged')
    } finally {
      console.info = quiet
      await new Promise<void>((resolve) => srv.close(() => resolve()))
      rmSync(tmpDist, { recursive: true, force: true })
    }
  } finally {
    if (savedKey !== undefined) process.env.GEMINI_API_KEY = savedKey
  }
  console.log('server & gemini helper ok')
}

// Task M1: Allow-list + PII validator (422), Origin (403), Body size caps (413), Rate limit (429), and /api routes.
{
  const savedKey = process.env.GEMINI_API_KEY
  const savedStub = process.env.PRIVACY_PROOF_STUB
  delete process.env.GEMINI_API_KEY
  process.env.PRIVACY_PROOF_STUB = '1'

  const { validateExplainBody, validateExtractBody, ValidationError } = await import('../server/validate')
  const { parseLabRange } = await import('../server/routes')
  const { createServer } = await import('../server/index')
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const path = await import('node:path')

  // Minimal valid magic-byte images: PNG, JPEG, WEBP
  const validPngB64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x00]).toString('base64')
  const validJpegB64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]).toString('base64')
  const validWebpB64 = Buffer.concat([Buffer.from('RIFF', 'ascii'), Buffer.alloc(4), Buffer.from('WEBP', 'ascii')]).toString('base64')

  try {
    // 1. Every ground-truth report converted to /api/explain shape passes validateExplainBody (0 false positives).
    for (const f of readdirSync('test-data/ground-truth')) {
      const gt = JSON.parse(readFileSync(`test-data/ground-truth/${f}`, 'utf-8'))
      const { payload } = toPayload(gt)
      const wire = {
        lab_name: payload.lab_name,
        age_band: payload.age_band,
        sex: payload.sex,
        tests: payload.tests.map((t) => ({ name: t.name, value: t.value, unit: t.unit, lab_range: t.ref_text })),
        lang: 'en' as const,
      }
      const res = validateExplainBody(wire)
      assert.equal(res.tests.length, payload.tests.length, `${f}: ground-truth must pass validator`)
    }

    // Valid units with mixed case / digits must pass without triggering patient-ID regex.
    const trickyUnits = validateExplainBody({
      lab_name: 'City Lab',
      age_band: '40-49',
      sex: 'Female',
      tests: [
        { name: 'eGFR', value: 88, unit: 'mL/min/1.73m2', lab_range: '> 60' },
        { name: 'TLC', value: 6.2, unit: 'thou/mm3', lab_range: '4.0 - 10.0' },
        { name: 'Platelets', value: 250, unit: '10^3/uL', lab_range: '150 - 410' },
      ],
    })
    assert.equal(trickyUnits.tests.length, 3)

    // parseLabRange checks
    assert.deepEqual(parseLabRange('70 - 110'), { ref_low: 70, ref_high: 110 })
    assert.deepEqual(parseLabRange('< 200'), { ref_low: null, ref_high: 200 })
    assert.deepEqual(parseLabRange('below 200'), { ref_low: null, ref_high: 200 })
    assert.deepEqual(parseLabRange('> 40'), { ref_low: 40, ref_high: null })
    assert.deepEqual(parseLabRange('above 40'), { ref_low: 40, ref_high: null })
    assert.deepEqual(parseLabRange('M: 13-17 / F: 12-15', 'Male'), { ref_low: 13, ref_high: 17 })
    assert.deepEqual(parseLabRange('M: 13-17 / F: 12-15', 'Female'), { ref_low: 12, ref_high: 15 })

    // Direct validator checks for /api/extract magic bytes
    assert.equal(validateExtractBody({ part: 'full', mimeType: 'image/png', data: validPngB64 }).mimeType, 'image/png')
    assert.equal(validateExtractBody({ part: 'header', mimeType: 'image/jpeg', data: validJpegB64 }).mimeType, 'image/jpeg')
    assert.equal(validateExtractBody({ part: 'tests', mimeType: 'image/webp', data: validWebpB64 }).mimeType, 'image/webp')
    assert.throws(() => validateExtractBody({ part: 'full', mimeType: 'image/png', data: validJpegB64 }), ValidationError)

    // 2. Live HTTP server middleware & validator probes
    const tmpDist = mkdtempSync(path.join(tmpdir(), 'clearreport-m1-'))
    writeFileSync(path.join(tmpDist, 'index.html'), '<!doctype html><title>ClearReport</title>', 'utf-8')

    const origInfo = console.info
    const origWarn = console.warn
    const infoLogs: string[] = []
    const warnLogs: string[] = []
    console.info = (...args: unknown[]) => { infoLogs.push(args.join(' ')) }
    console.warn = (...args: unknown[]) => { warnLogs.push(args.join(' ')) }

    const srv = createServer(tmpDist, { rateLimitMax: 25, rateLimitWindowMs: 60_000, retryDelaysMs: [0] })
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve))
    try {
      const addr = srv.address()
      assert.ok(addr && typeof addr === 'object')
      const origin = `http://127.0.0.1:${addr.port}`

      const postJson = async (endpoint: string, body: unknown, customOrigin?: string | null) => {
        const headers: Record<string, string> = { 'Content-Type': 'application/json' }
        if (customOrigin !== null) headers.Origin = customOrigin ?? origin
        const res = await fetch(`${origin}${endpoint}`, {
          method: 'POST',
          headers,
          body: typeof body === 'string' ? body : JSON.stringify(body),
        })
        const text = await res.text()
        assert.ok(!/\bat\s+\S+\s*\(/.test(text), `stack trace leaked on ${endpoint}: ${text}`)
        assert.ok(!/diagnos/i.test(text), `banned word leaked on ${endpoint}: ${text}`)
        return { status: res.status, headers: res.headers, json: JSON.parse(text) as Record<string, unknown> }
      }

      // 403 on missing Origin & evil Origin
      const noOrigin = await postJson('/api/explain', { tests: [{ name: 'Hb', value: 13, unit: 'g/dL', lab_range: '12-15' }] }, null)
      assert.equal(noOrigin.status, 403)
      assert.equal(noOrigin.json.code, 'FORBIDDEN_ORIGIN')

      const badOrigin = await postJson('/api/explain', { tests: [{ name: 'Hb', value: 13, unit: 'g/dL', lab_range: '12-15' }] }, 'https://evil.example')
      assert.equal(badOrigin.status, 403)
      assert.equal(badOrigin.json.code, 'FORBIDDEN_ORIGIN')

      // 422 on extra top-level key (patient_name)
      const extraTop = await postJson('/api/explain', {
        patient_name: 'Aarav Secretname',
        lab_name: 'City Lab',
        age_band: '30-39',
        sex: 'Male',
        tests: [{ name: 'Hb', value: 13, unit: 'g/dL', lab_range: '13-17' }],
      })
      assert.equal(extraTop.status, 422)
      assert.equal(extraTop.json.reason, 'unexpected_key:patient_name')

      // 422 on extra test key (printed_flag)
      const extraTest = await postJson('/api/explain', {
        lab_name: 'City Lab',
        age_band: '30-39',
        sex: 'Male',
        tests: [{ name: 'Hb', value: 13, unit: 'g/dL', lab_range: '13-17', printed_flag: 'L' }],
      })
      assert.equal(extraTest.status, 422)
      assert.equal(extraTest.json.reason, 'unexpected_test_key:printed_flag')

      // 422 on phone, email, Aadhaar, patient-ID (code & label), numeric phone
      const piiProbes: [string, Record<string, unknown>, RegExp][] = [
        ['phone', { lab_name: 'Call +91 98765 43210', tests: [{ name: 'Hb', value: 13, unit: 'g/dL', lab_range: '13-17' }] }, /^pii_pattern:phone/],
        ['email', { lab_name: 'City Lab', tests: [{ name: 'Hb', value: 13, unit: 'g/dL', lab_range: 'patient.secret@example.com' }] }, /^pii_pattern:email/],
        ['aadhaar', { lab_name: 'City Lab', tests: [{ name: 'Hb', value: 13, unit: 'g/dL', lab_range: '1234 5678 9012' }] }, /^pii_pattern:aadhaar/],
        ['id_code', { lab_name: 'City Lab', tests: [{ name: 'Hb SPL/FAKE/2024/0772', value: 13, unit: 'g/dL', lab_range: '13-17' }] }, /^pii_pattern:patient_id/],
        ['id_label', { lab_name: 'UHID: 554433', tests: [{ name: 'Hb', value: 13, unit: 'g/dL', lab_range: '13-17' }] }, /^pii_pattern:patient_id/],
        ['num_phone', { lab_name: 'City Lab', tests: [{ name: 'Hb', value: 9876543210, unit: 'g/dL', lab_range: '13-17' }] }, /^pii_pattern:phone/],
      ]
      for (const [label, payloadObj, wantReason] of piiProbes) {
        const r = await postJson('/api/explain', payloadObj)
        assert.equal(r.status, 422, `${label} must be 422`)
        assert.match(String(r.json.reason), wantReason, `${label} reason`)
      }

      // 422 on bad MIME & magic mismatch in /api/extract
      const badMime = await postJson('/api/extract', { part: 'full', mimeType: 'application/pdf', data: validPngB64 })
      assert.equal(badMime.status, 422)
      assert.equal(badMime.json.reason, 'unsupported_mime_type')

      const badMagic = await postJson('/api/extract', { part: 'full', mimeType: 'image/png', data: Buffer.from('not-an-image!!').toString('base64') })
      assert.equal(badMagic.status, 422)
      assert.equal(badMagic.json.reason, 'image_magic_mismatch')

      // Verify console.warn & console.info NEVER logged any PII value!
      const allLogs = [...infoLogs, ...warnLogs].join('\n')
      for (const secret of ['Secretname', '98765', '43210', 'patient.secret@example.com', '1234 5678 9012', 'SPL/FAKE/2024/0772', '554433']) {
        assert.ok(!allLogs.includes(secret), `server logs leaked PII "${secret}"`)
      }
      assert.ok(warnLogs.some((l) => l.includes('rejected (422): pii_pattern:phone')), 'reason logged on 422')

      // 413 on >64 KB JSON body to /api/explain and >5 MB body to /api/extract
      const hugeExplain = JSON.stringify({ lab_name: 'x'.repeat(70 * 1024), tests: [{ name: 'Hb', value: 13, unit: 'g/dL', lab_range: '13-17' }] })
      const over64k = await postJson('/api/explain', hugeExplain)
      assert.equal(over64k.status, 413)
      assert.equal(over64k.json.code, 'PAYLOAD_TOO_LARGE')

      const hugeExtract = JSON.stringify({ part: 'full', mimeType: 'image/png', data: 'A'.repeat(5 * 1024 * 1024 + 4096) })
      const over5m = await postJson('/api/extract', hugeExtract)
      assert.equal(over5m.status, 413)
      assert.equal(over5m.json.code, 'PAYLOAD_TOO_LARGE')

      // Valid 200 calls with PRIVACY_PROOF_STUB=1: /api/explain (en + hi), /api/meaning, /api/extract
      const okEn = await postJson('/api/explain', {
        lab_name: 'Specimen Path Labs',
        age_band: '50-59',
        sex: 'Female',
        tests: [
          { name: 'Glucose Fasting (FBS)', value: 104, unit: 'mg/dL', lab_range: '70 - 110' },
          { name: 'LDL Cholesterol', value: 160, unit: 'mg/dL', lab_range: '< 100' },
          { name: 'HDL Cholesterol', value: 38, unit: 'mg/dL', lab_range: '> 40' },
        ],
        lang: 'en',
      })
      assert.equal(okEn.status, 200)
      assert.equal(okEn.json.prompt_version, 'v10')
      assert.equal(((okEn.json.en as { tests: unknown[] }).tests).length, 3)

      const okHi = await postJson('/api/explain', {
        lab_name: 'Specimen Path Labs',
        age_band: '50-59',
        sex: 'Female',
        tests: [{ name: 'Hemoglobin', value: 13.2, unit: 'g/dL', lab_range: '12.0 - 15.0' }],
        lang: 'hi',
      })
      assert.equal(okHi.status, 200)
      assert.ok(okHi.json.hi, 'Hindi stub response present')

      const okMeaning = await postJson('/api/meaning', {
        lab_name: null,
        age_band: null,
        sex: null,
        tests: [{ name: 'HbA1c', value: null, unit: null, lab_range: null }],
        lang: 'en',
      })
      assert.equal(okMeaning.status, 200)
      assert.equal(okMeaning.json.source, 'in_cloud')

      const okExtract = await postJson('/api/extract', { part: 'full', mimeType: 'image/png', data: validPngB64 })
      assert.equal(okExtract.status, 200)
      assert.ok(okExtract.json.json && typeof okExtract.json.json === 'object')
    } finally {
      console.info = origInfo
      console.warn = origWarn
      await new Promise<void>((resolve) => srv.close(() => resolve()))
    }

    // 3. Rate limit check (429 + Retry-After) on a server with rateLimitMax = 2
    const rlOrigInfo = console.info
    console.info = () => {}
    const rlSrv = createServer(tmpDist, { rateLimitMax: 2, rateLimitWindowMs: 60_000 })
    await new Promise<void>((resolve) => rlSrv.listen(0, '127.0.0.1', resolve))
    try {
      const addr = rlSrv.address()
      assert.ok(addr && typeof addr === 'object')
      const origin = `http://127.0.0.1:${addr.port}`
      const reqBody = JSON.stringify({
        lab_name: null,
        age_band: null,
        sex: null,
        tests: [{ name: 'TSH', value: null, unit: null, lab_range: null }],
        lang: 'en',
      })
      const r1 = await fetch(`${origin}/api/meaning`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: reqBody })
      const r2 = await fetch(`${origin}/api/meaning`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: reqBody })
      const r3 = await fetch(`${origin}/api/meaning`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: reqBody })
      assert.equal(r1.status, 200)
      assert.equal(r2.status, 200)
      assert.equal(r3.status, 429)
      assert.ok(Number(r3.headers.get('retry-after')) >= 1)
      const r3Body = (await r3.json()) as { code?: string; error?: string }
      assert.equal(r3Body.code, 'RATE_LIMITED')
    } finally {
      console.info = rlOrigInfo
      await new Promise<void>((resolve) => rlSrv.close(() => resolve()))
      rmSync(tmpDist, { recursive: true, force: true })
    }
  } finally {
    if (savedKey !== undefined) process.env.GEMINI_API_KEY = savedKey
    else delete process.env.GEMINI_API_KEY
    if (savedStub !== undefined) process.env.PRIVACY_PROOF_STUB = savedStub
    else delete process.env.PRIVACY_PROOF_STUB
  }
  console.log('m1 validator, middleware & api routes ok')
}

// ---- M2: Deterministic rule_id/version verdicts, read-only function calling & contradiction post-check ----
{
  const { ruleChipLabel } = await import('../src/guidelines')
  const { EXPLAIN_TOOL_DECLARATIONS, executeExplainToolCall, getTestInfo } = await import('../src/tools')
  const { checkExplanationVerdicts } = await import('../src/verdictcheck')
  const { handleExplain, templateExplanation } = await import('../server/routes')
  const { FunctionCallingConfigMode } = await import('@google/genai')

  // 1. Zero-token structured rule metadata on every guideline & printed-range check
  assert.equal(glu.rule_id, 'ADA-2026-FBS-BORDERLINE')
  assert.equal(glu.guideline_name, 'ADA')
  assert.equal(glu.guideline_version, '2026')
  assert.equal(glu.threshold, '100-125 mg/dL')
  assert.equal(glu.guideline_dir, 'high')
  assert.equal(ruleChipLabel(glu), 'ADA 2026')

  assert.equal(ldl.rule_id, 'ATP3-2002-LDL-BORDERLINE')
  assert.equal(ldl.guideline_name, 'NCEP ATP III')
  assert.equal(ldl.guideline_version, '2002')
  assert.equal(ruleChipLabel(ldl), 'NCEP ATP III 2002')

  assert.equal(hb.rule_id, 'WHO-2024-HB-M-LOW')
  assert.equal(hb.guideline_name, 'WHO')
  assert.equal(hb.guideline_version, '2024')
  assert.equal(hb.threshold, 'below 13.0 g/dL')
  assert.equal(ruleChipLabel(hb), 'WHO 2024')

  assert.equal(tsh.rule_id, 'LAB-PRINTED-NORMAL')
  assert.equal(tsh.guideline_name, 'Lab printed range')
  assert.equal(tsh.guideline_version, 'on report')
  assert.equal(ruleChipLabel(tsh), 'Lab printed range (on report)')

  const highWbc = one({ name: 'Total WBC Count', unit: '/cumm', value: 12400, ref_low: 4000, ref_high: 10000 })
  assert.equal(highWbc.lab, 'high')
  assert.equal(highWbc.rule_id, 'LAB-PRINTED-HIGH')
  assert.equal(ruleChipLabel(highWbc), 'Lab printed range (on report)')

  // 2. Read-only function declarations & immutability
  assert.deepEqual(
    EXPLAIN_TOOL_DECLARATIONS.map((d) => d.name),
    ['get_verdict', 'compare_lab_vs_guideline', 'get_test_info'],
  )
  const r2Payload = toPayload(gtOf('r2')).payload
  const r2Checks = checkAll(r2Payload)
  const vOut = executeExplainToolCall('get_verdict', { test_name: 'Glucose Fasting (FBS)' }, r2Payload, r2Checks) as {
    found: boolean
    verdict: Record<string, unknown>
  }
  assert.equal(vOut.found, true)
  assert.equal(vOut.verdict.rule_id, 'ADA-2026-FBS-BORDERLINE')
  vOut.verdict.rule_id = 'MUTATED'
  assert.equal(r2Checks.find((c) => c.key === 'fasting_glucose')!.rule_id, 'ADA-2026-FBS-BORDERLINE', 'tool output cannot mutate engine checks')

  const cmpOut = executeExplainToolCall('compare_lab_vs_guideline', { test_name: 'Glucose Fasting (FBS)' }, r2Payload, r2Checks) as {
    found: boolean
    comparison: Record<string, unknown>
  }
  assert.equal(cmpOut.comparison.disagrees, true)
  assert.equal(cmpOut.comparison.matched_rule_id, 'ADA-2026-FBS-BORDERLINE')

  const infoOut = getTestInfo('HbA1c')
  assert.equal(infoOut.canonical_key, 'hba1c')
  assert.equal(infoOut.has_clinical_guideline, true)
  assert.ok(!BANNED.test(infoOut.what_it_measures))

  // 3. Verdict contradiction post-check: every ground-truth template passes; contradictions are rejected
  for (const f of readdirSync('test-data/ground-truth')) {
    const pGt = toPayload(gtOf(f.replace('.json', ''))).payload
    const cGt = checkAll(pGt)
    const tmpl = templateExplanation(pGt, cGt)
    const res = checkExplanationVerdicts(tmpl, pGt, cGt)
    assert.ok(res.ok, `${f} template explanation failed verdict check: ${res.contradictions.join('; ')}`)
  }

  const validSample = templateExplanation(r2Payload, r2Checks)
  const ldlIdx = r2Payload.tests.findIndex((t) => canonical(t.name) === 'ldl')
  assert.ok(ldlIdx >= 0 && r2Checks[ldlIdx].lab === 'high')

  const badWithin = {
    ...validSample,
    tests: validSample.tests.map((t, i) => (i === ldlIdx ? { ...t, explanation: "LDL cholesterol is within your lab's range." } : t)),
  }
  assert.equal(checkExplanationVerdicts(badWithin, r2Payload, r2Checks).ok, false, 'high result called within range must fail')

  const badSummary = {
    ...validSample,
    summary: "All results on your report are within your lab's range.",
  }
  assert.equal(checkExplanationVerdicts(badSummary, r2Payload, r2Checks).ok, false, 'summary claiming all within range when LDL is high must fail')

  // 4. Multi-turn function-calling loop + 1 retry on contradiction -> template fallback
  const reqInput = {
    lab_name: 'Demo Lab',
    age_band: '50-59',
    sex: 'Male' as const,
    tests: [
      { name: 'Glucose Fasting (FBS)', value: 104, unit: 'mg/dL', lab_range: '70 - 110' },
      { name: 'LDL Cholesterol', value: 160, unit: 'mg/dL', lab_range: '< 100' },
    ],
    lang: 'en' as const,
  }

  // Case A: 1st attempt contradicts LDL (high -> "within your lab's range"), 2nd attempt fixes it -> path === 'retry'
  let explainJsonTurn = 0
  const capturedConfigs: Record<string, unknown>[] = []
  const capturedInitialTexts: string[] = []
  const retryMockClient = {
    models: {
      generateContent: (async (req: { contents: unknown; config?: Record<string, unknown> }) => {
        capturedConfigs.push(req.config ?? {})
        const fcMode = (req.config?.toolConfig as { functionCallingConfig?: { mode?: string } } | undefined)?.functionCallingConfig?.mode
        if (fcMode === FunctionCallingConfigMode.ANY) {
          const arr = req.contents as { parts?: { text?: string }[] }[]
          if (arr.length === 1) {
            capturedInitialTexts.push((arr[0].parts ?? []).map((pt) => pt.text ?? '').join('\n'))
          }
          const fcs = [
            { id: 'c1', name: 'get_verdict', args: { test_name: '*' } },
            { id: 'c2', name: 'compare_lab_vs_guideline', args: { test_name: '*' } },
            { id: 'c3', name: 'get_test_info', args: { test_name: '*' } },
          ]
          return {
            text: '',
            functionCalls: fcs,
            candidates: [{ content: { role: 'model', parts: fcs.map((fc) => ({ functionCall: fc })) } }],
          }
        }
        explainJsonTurn++
        const contradicting = explainJsonTurn === 1
        const body = JSON.stringify({
          sentences: [
            { text: "Your LDL Cholesterol is above your lab's range.", refs: ['t1'] },
            { text: "Your lab's range and a published guideline differ for Glucose Fasting (FBS).", refs: ['t0'] },
          ],
          tests: [
            { name: 'Glucose Fasting (FBS)', explanation: "Measures blood sugar after fasting, and your result of 104 mg/dL is within your lab's range." },
            {
              name: 'LDL Cholesterol',
              explanation: contradicting
                ? "Measures LDL cholesterol, and your result of 160 mg/dL is within your lab's range."
                : "Measures LDL cholesterol, and your result of 160 mg/dL is above your lab's range.",
            },
          ],
          questions: [
            "My Glucose Fasting (FBS) is 104 mg/dL, inside my lab's range but borderline by a guideline. How should we read this?",
            'My LDL Cholesterol is 160 mg/dL. What might explain this result?',
            'Should we repeat Glucose Fasting (FBS) at 104 mg/dL later?',
          ],
        })
        return { text: body, candidates: [{ content: { role: 'model', parts: [{ text: body }] } }] }
      }) as never,
    },
  }

  const retryOut = await handleExplain(reqInput, { geminiClient: retryMockClient, retryDelaysMs: [1] })
  assert.equal(retryOut.path, 'retry', 'contradictory 1st attempt + valid 2nd attempt must resolve as retry')
  assert.equal(explainJsonTurn, 2, 'exactly one retry after contradiction')
  assert.ok(capturedConfigs.every((cfg) => cfg.store === false), 'every function-calling and synthesis turn must enforce store: false')
  assert.ok(
    capturedInitialTexts.every((txt) => !txt.includes('ADA-2026') && !txt.includes('"range_check"')),
    'initial user prompt must not pre-fill verdicts',
  )

  // Case B: BOTH attempts contradict -> falls back to plain deterministic template ('template')
  let alwaysBadTurns = 0
  const fallbackMockClient = {
    models: {
      generateContent: (async (req: { config?: Record<string, unknown> }) => {
        const fcMode = (req.config?.toolConfig as { functionCallingConfig?: { mode?: string } } | undefined)?.functionCallingConfig?.mode
        if (fcMode === FunctionCallingConfigMode.ANY) {
          const fcs = [{ id: 'c1', name: 'get_verdict', args: { test_name: '*' } }]
          return {
            text: '',
            functionCalls: fcs,
            candidates: [{ content: { role: 'model', parts: [{ functionCall: fcs[0] }] } }],
          }
        }
        alwaysBadTurns++
        const badBody = JSON.stringify({
          sentences: [{ text: "All results are within your lab's range.", refs: ['t0', 't1'] }],
          tests: [
            { name: 'Glucose Fasting (FBS)', explanation: "Within your lab's range." },
            { name: 'LDL Cholesterol', explanation: "Within your lab's range." },
          ],
          questions: [
            'My Glucose Fasting (FBS) is 104 mg/dL. How should we read it?',
            'My LDL Cholesterol is 160 mg/dL. How should we read it?',
            'Should we repeat LDL Cholesterol at 160 mg/dL?',
          ],
        })
        return { text: badBody, candidates: [{ content: { role: 'model', parts: [{ text: badBody }] } }] }
      }) as never,
    },
  }

  const fallbackOut = await handleExplain(reqInput, { geminiClient: fallbackMockClient, retryDelaysMs: [1] })
  assert.equal(fallbackOut.path, 'template', 'second contradiction must fall back to deterministic template')
  assert.equal(alwaysBadTurns, 2, 'tried initial + 1 retry before template fallback')
  assert.match((fallbackOut.en as { summary: string }).summary, /Above your lab's range: LDL Cholesterol\./)

  console.log('m2 rule_id, function calling & contradiction post-check ok')
}

// ---- M3: Cited sentences[{text, refs}], citation gate (drop & retry once -> template), and 1-question missing context ----
{
  const { applyCitationGate, buildTemplateSentences } = await import('../src/citations')
  const { applyContextAnswer, detectMissingContext } = await import('../src/context')
  const { handleExplain } = await import('../server/routes')
  const { FunctionCallingConfigMode } = await import('@google/genai')

  // 1. Citation gate: drops uncited/out-of-bounds sentences; passes when <= 1/3 drop, fails when > 1/3 or all drop
  const gatePass = applyCitationGate(
    [
      { text: 'First cited sentence.', refs: ['t0'] },
      { text: 'Second cited sentence.', refs: ['t1', 't0', 't99'] },
      { text: 'Uncited filler sentence.', refs: [] },
    ],
    2,
  )
  assert.equal(gatePass.tooManyDropped, false, '1 of 3 dropped (33.3%) passes gate')
  assert.equal(gatePass.dropped, 1)
  assert.deepEqual(gatePass.kept, [
    { text: 'First cited sentence.', refs: ['t0'] },
    { text: 'Second cited sentence.', refs: ['t1', 't0'] },
  ])

  const gateFailHalf = applyCitationGate(
    [
      { text: 'Cited sentence.', refs: ['t0'] },
      { text: 'Uncited sentence.', refs: ['t99'] },
    ],
    2,
  )
  assert.equal(gateFailHalf.tooManyDropped, true, '1 of 2 dropped (50%) triggers retry')
  assert.equal(applyCitationGate([], 2).tooManyDropped, true, 'empty sentences triggers retry')

  // Template sentences always pass the citation gate for every ground-truth report
  for (const f of readdirSync('test-data/ground-truth')) {
    const pGt = toPayload(gtOf(f.replace('.json', ''))).payload
    const cGt = checkAll(pGt)
    const sents = buildTemplateSentences(pGt, cGt)
    const g = applyCitationGate(sents, pGt.tests.length)
    assert.equal(g.tooManyDropped, false, `${f} template sentences pass citation gate`)
    assert.equal(g.dropped, 0, `${f} zero template sentences dropped`)
  }

  // 2. End-to-end citation gate retry -> pass on 2nd try, and fallback on 2nd failure
  const m3Input = {
    lab_name: 'Demo Lab',
    age_band: '40-49',
    sex: 'Female' as const,
    tests: [
      { name: 'Total Cholesterol', value: 215, unit: 'mg/dL', lab_range: '< 200' },
      { name: 'HDL Cholesterol', value: 48, unit: 'mg/dL', lab_range: '> 40' },
    ],
    lang: 'en' as const,
  }

  let citeTurn = 0
  const citeRetryClient = {
    models: {
      generateContent: (async (req: { config?: Record<string, unknown> }) => {
        const fcMode = (req.config?.toolConfig as { functionCallingConfig?: { mode?: string } } | undefined)?.functionCallingConfig?.mode
        if (fcMode === FunctionCallingConfigMode.ANY) {
          const fcs = [{ id: 'c1', name: 'get_verdict', args: { test_name: '*' } }]
          return { text: '', functionCalls: fcs, candidates: [{ content: { role: 'model', parts: [{ functionCall: fcs[0] }] } }] }
        }
        citeTurn++
        const body =
          citeTurn === 1
            ? JSON.stringify({
                sentences: [
                  { text: 'Here is a general overview with no test citation.', refs: [] },
                  { text: 'Another uncited sentence.', refs: ['invalid'] },
                ],
                tests: [
                  { name: 'Total Cholesterol', explanation: "Your result of 215 mg/dL is above your lab's range." },
                  { name: 'HDL Cholesterol', explanation: "Your result of 48 mg/dL is within your lab's range." },
                ],
                questions: [
                  'My Total Cholesterol is 215 mg/dL. How should we read this?',
                  'My HDL Cholesterol is 48 mg/dL. Is this steady?',
                  'Should we recheck Total Cholesterol at 215 mg/dL?',
                ],
              })
            : JSON.stringify({
                sentences: [
                  { text: "Your Total Cholesterol result of 215 mg/dL is above your lab's range.", refs: ['t0'] },
                  { text: "Your HDL Cholesterol result of 48 mg/dL is within your lab's range.", refs: ['t1'] },
                  { text: 'Uncited trailing note.', refs: [] },
                ],
                tests: [
                  { name: 'Total Cholesterol', explanation: "Your result of 215 mg/dL is above your lab's range." },
                  { name: 'HDL Cholesterol', explanation: "Your result of 48 mg/dL is within your lab's range." },
                ],
                questions: [
                  'My Total Cholesterol is 215 mg/dL. How should we read this?',
                  'My HDL Cholesterol is 48 mg/dL. Is this steady?',
                  'Should we recheck Total Cholesterol at 215 mg/dL?',
                ],
              })
        return { text: body, candidates: [{ content: { role: 'model', parts: [{ text: body }] } }] }
      }) as never,
    },
  }

  const citeRes = await handleExplain(m3Input, { geminiClient: citeRetryClient, retryDelaysMs: [1] })
  assert.equal(citeRes.path, 'retry', 'uncited 1st attempt must retry once')
  assert.equal(citeTurn, 2)
  const keptSents = (citeRes.en as { sentences: { text: string; refs: string[] }[] }).sentences
  assert.equal(keptSents.length, 2, 'dropped the 1 uncited trailing sentence and kept the 2 valid-ref sentences')
  assert.deepEqual(keptSents.map((s) => s.refs), [['t0'], ['t1']])

  // 3. Missing context question: asks ONE short question for ambiguous Glucose (never guesses), none when already explicit
  const ambigPayload = {
    lab_name: 'City Lab',
    age_band: null,
    sex: null,
    tests: [
      { name: 'Blood Glucose', value: 108, unit: 'mg/dL', ref_low: 70, ref_high: 110, ref_text: '70-110', printed_flag: null },
      { name: 'Hemoglobin', value: 12.4, unit: 'g/dL', ref_low: 12, ref_high: 16, ref_text: '12-16', printed_flag: null },
    ],
  }
  // Before answering: ambiguous "Blood Glucose" does NOT guess ADA fasting borderline
  assert.equal(checkTest(ambigPayload.tests[0], ambigPayload).outcome, 'no guideline for this test')
  const q1 = detectMissingContext(ambigPayload)
  assert.ok(q1 && q1.id === 'glucose_fasting', 'asks one short fasting question first')

  const afterFasting = applyContextAnswer(ambigPayload, q1, 'fasting')
  assert.equal(afterFasting.tests[0].name, 'Blood Glucose (FBS)')
  assert.equal(checkTest(afterFasting.tests[0], afterFasting).rule_id, 'ADA-2026-FBS-BORDERLINE')

  const afterRandom = applyContextAnswer(ambigPayload, q1, 'non_fasting')
  assert.equal(afterRandom.tests[0].name, 'Blood Glucose (Random)')
  assert.equal(checkTest(afterRandom.tests[0], afterRandom).outcome, 'no guideline for this test', 'non-fasting glucose never applies fasting thresholds')

  // Explicit "Glucose Fasting (FBS)" + known sex & age asks ZERO questions
  const r2Full = toPayload(gtOf('r2')).payload
  assert.equal(detectMissingContext(r2Full), null)

  // Missing sex with Hemoglobin only -> asks 1 short sex question
  const hbMissingSex = {
    lab_name: 'City Lab',
    age_band: '30-39',
    sex: null,
    tests: [{ name: 'Hemoglobin', value: 12.4, unit: 'g/dL', ref_low: 12, ref_high: 16, ref_text: '12-16', printed_flag: null }],
  }
  const qSex = detectMissingContext(hbMissingSex)
  assert.ok(qSex && qSex.id === 'hemoglobin_sex')
  const hbMale = applyContextAnswer(hbMissingSex, qSex, 'Male')
  assert.equal(checkTest(hbMale.tests[0], hbMale).rule_id, 'WHO-2024-HB-M-LOW')

  console.log('m3 cited sentences, citation gate & context question ok')
}

// ---- Instant failover (12s timeout / 503 -> straight to fallback model, no 2nd attempt on main) ----
{
  const { getModels } = await import('../server/gemini')
  const { handleExplain } = await import('../server/routes')
  const { FunctionCallingConfigMode } = await import('@google/genai')

  const savedMain = process.env.MODEL_MAIN
  const savedFb = process.env.MODEL_FALLBACK
  delete process.env.MODEL_MAIN
  delete process.env.MODEL_FALLBACK
  try {
    assert.deepEqual(getModels(), { main: 'gemini-4-hydrogen', fallback: 'gemini-3.5-flash-lite' })

    const callsByModel: string[] = []
    const failoverClient = {
      models: {
        generateContent: (async (req: { model: string; config?: Record<string, unknown> }) => {
          callsByModel.push(req.model)
          if (req.model === 'gemini-4-hydrogen') {
            throw new Error('ApiError: {"error":{"code":503,"message":"high demand","status":"UNAVAILABLE"}}')
          }
          const fcMode = (req.config?.toolConfig as { functionCallingConfig?: { mode?: string } } | undefined)?.functionCallingConfig?.mode
          if (fcMode === FunctionCallingConfigMode.ANY) {
            const fcs = [{ id: 'f1', name: 'get_verdict', args: { test_name: '*' } }]
            return { text: '', functionCalls: fcs, candidates: [{ content: { role: 'model', parts: [{ functionCall: fcs[0] }] } }] }
          }
          const body = JSON.stringify({
            sentences: [{ text: "Your LDL Cholesterol result of 160 mg/dL is above your lab's range.", refs: ['t0'] }],
            tests: [{ name: 'LDL Cholesterol', explanation: "Your result of 160 mg/dL is above your lab's range." }],
            questions: [
              'My LDL Cholesterol is 160 mg/dL. What might explain this?',
              'Should we repeat LDL Cholesterol at 160 mg/dL?',
              'How should we read LDL Cholesterol at 160 mg/dL?',
            ],
          })
          return { text: body, candidates: [{ content: { role: 'model', parts: [{ text: body }] } }] }
        }) as never,
      },
    }

    const res = await handleExplain({
      lab_name: 'Demo Lab',
      age_band: '40-49',
      sex: 'Male',
      tests: [{ name: 'LDL Cholesterol', value: 160, unit: 'mg/dL', lab_range: '< 100' }],
      lang: 'en',
    }, { geminiClient: failoverClient })
    assert.equal(callsByModel.filter((m) => m === 'gemini-4-hydrogen').length, 1, 'no 2nd attempt on main model after 503')
    assert.equal(res.model, 'gemini-3.5-flash-lite')
    assert.equal(res.used_fallback, true)
    assert.equal(res.path, 'first try')
  } finally {
    if (savedMain !== undefined) process.env.MODEL_MAIN = savedMain
    if (savedFb !== undefined) process.env.MODEL_FALLBACK = savedFb
  }
  console.log('instant failover (503/timeout -> fallback) ok')
}

// ---- M4: Telugu validation, completeness, and PRIVACY_PROOF_STUB handleExplain ----
{
  const { validateExplainBody, ValidationError } = await import('../server/validate')
  const { completeTelugu, TELUGU, sameNumbers: teSameNumbers, untranslated: teUntranslated } = await import('../src/telugu')
  const { handleExplain } = await import('../server/routes')

  // 1. validateExplainBody accepts lang: 'te' and still rejects lang: 'fr' (422)
  const baseBody = {
    lab_name: 'City Lab',
    age_band: '40-49',
    sex: 'Male',
    tests: [{ name: 'LDL Cholesterol', value: 160, unit: 'mg/dL', lab_range: '< 100' }],
  }
  const okTe = validateExplainBody({ ...baseBody, lang: 'te' })
  assert.equal(okTe.lang, 'te')
  assert.throws(
    () => validateExplainBody({ ...baseBody, lang: 'fr' }),
    (err: unknown) => err instanceof ValidationError && err.status === 422 && err.reason === 'invalid_lang',
  )

  // 2. completeTelugu detects missing Telugu script, falls back to English cleanly, preserves Western numbers
  const enObj = {
    summary: 'Your LDL is 160 mg/dL.',
    sentences: [
      { text: 'Your LDL is 160 mg/dL.', refs: ['t0'] },
      { text: 'Your HDL is 42 mg/dL.', refs: ['t1'] },
    ],
    tests: [{ name: 'LDL Cholesterol', explanation: 'LDL is 160 mg/dL.' }],
    questions: ['My LDL is 160 mg/dL. Why?', 'My HDL is 42 mg/dL. Why?'],
  }
  const partialTe = {
    summary: 'Your LDL is 160 mg/dL.',
    sentences: [
      { text: 'మీ LDL ఫలితం 160 mg/dL ఉంది.', refs: ['t0'] },
      { text: 'Your HDL is 42 mg/dL.', refs: ['t1'] },
    ],
    tests: [{ name: 'LDL Cholesterol', explanation: 'LDL is 160 mg/dL.' }],
    questions: ['My LDL is 160 mg/dL. Why?', 'నా HDL 42 mg/dL గురించి ఏమిటి?'],
  }
  assert.deepEqual(teUntranslated(enObj, partialTe), ['summary', 'sent:1', 'test:0', 'q:0'])
  assert.ok(teSameNumbers('a 160 b 42.5', 'ఫలితం 160 మరియు 42.5'))
  assert.ok(!teSameNumbers('a 160', 'ఫలితం 161'))
  const teCalls: string[] = []
  const teDone = await completeTelugu(enObj, partialTe, async (src) => {
    teCalls.push(src)
    if (src.startsWith('Your HDL')) return 'మీ HDL ఫలితం 42 mg/dL ఉంది.' // valid Telugu + exact number
    if (src.startsWith('LDL is')) return 'మీ LDL ఫలితం 999 mg/dL ఉంది.' // altered number -> must fall back
    if (src.startsWith('My LDL')) throw new Error('[500] high demand') // error -> must fall back
    return 'మీ LDL ఫలితం 160 mg/dL ఉంది.'
  })
  assert.equal(teDone.te.sentences?.[1].text, 'మీ HDL ఫలితం 42 mg/dL ఉంది.')
  assert.deepEqual(teDone.te.sentences?.map((s) => s.refs), [['t0'], ['t1']])
  assert.equal(teDone.te.tests[0].explanation, 'LDL is 160 mg/dL.')
  assert.equal(teDone.te.questions[0], 'My LDL is 160 mg/dL. Why?')
  assert.deepEqual(teDone.english, ['test:0', 'q:0'])
  assert.ok(teCalls.length >= 3)

  // 3. handleExplain with PRIVACY_PROOF_STUB=1 and lang: 'te' returns valid Telugu with refs preserved
  const savedStub = process.env.PRIVACY_PROOF_STUB
  process.env.PRIVACY_PROOF_STUB = '1'
  try {
    const enRes = await handleExplain({
      lab_name: 'Demo Lab',
      age_band: '40-49',
      sex: 'Male',
      tests: [
        { name: 'Total Cholesterol', value: 215, unit: 'mg/dL', lab_range: '< 200' },
        { name: 'HDL Cholesterol', value: 48, unit: 'mg/dL', lab_range: '> 40' },
      ],
      lang: 'en',
    })
    const teRes = await handleExplain({
      lab_name: 'Demo Lab',
      age_band: '40-49',
      sex: 'Male',
      tests: [
        { name: 'Total Cholesterol', value: 215, unit: 'mg/dL', lab_range: '< 200' },
        { name: 'HDL Cholesterol', value: 48, unit: 'mg/dL', lab_range: '> 40' },
      ],
      lang: 'te',
    })
    const enSents = (enRes.en as { sentences: { text: string; refs: string[] }[] }).sentences
    const teSents = (teRes.te as { sentences: { text: string; refs: string[] }[] }).sentences
    assert.ok(enSents.length > 0 && teSents.length === enSents.length, 'Telugu sentence count must match English')
    for (let i = 0; i < enSents.length; i++) {
      assert.ok(TELUGU.test(teSents[i].text), `Telugu sentence ${i} must contain Telugu script`)
      assert.deepEqual(teSents[i].refs, enSents[i].refs, `Telugu sentence ${i} refs must match English`)
    }
  } finally {
    if (savedStub === undefined) delete process.env.PRIVACY_PROOF_STUB
    else process.env.PRIVACY_PROOF_STUB = savedStub
  }

  console.log('m4 telugu validation, completeness & stub ok')
}

// ---- M5: Two-lab demo (same value 104, 70-110 vs 70-100), HI/TE citation refs preservation, and busy fallback ----
{
  const { completeHindi } = await import('../src/hindi')
  const { completeTelugu } = await import('../src/telugu')
  const { handleExplain } = await import('../server/routes')
  const { disagrees } = await import('../src/guidelines')

  // 1. Two-lab demo: identical glucose value (104), different lab flags, same ADA 2026 verdict, disagreement on lab 1 only
  const d1 = toPayload(gtOf('demo')).payload
  const d2 = toPayload(gtOf('demo-lab2')).payload
  assert.notEqual(d1.lab_name, d2.lab_name)
  assert.equal(d1.age_band, d2.age_band)
  assert.equal(d1.sex, d2.sex)
  const g1 = checkAll(d1).find((c) => c.key === 'fasting_glucose')!
  const g2 = checkAll(d2).find((c) => c.key === 'fasting_glucose')!
  assert.equal(g1.value, '104 mg/dL')
  assert.equal(g2.value, '104 mg/dL')
  assert.equal(g1.lab, 'normal')
  assert.equal(g2.lab, 'high')
  assert.equal(g1.rule_id, 'ADA-2026-FBS-BORDERLINE')
  assert.equal(g2.rule_id, 'ADA-2026-FBS-BORDERLINE')
  assert.equal(disagrees(g1), true, 'demo.pdf (70-110) shows disagreement callout')
  assert.equal(disagrees(g2), false, 'demo-lab2.pdf (70-100) agrees with ADA 2026 — no callout')

  // 2. Hindi and Telugu preserve exact citation refs even when translated model output omits them
  const enBase = {
    summary: 'Your LDL Cholesterol is above range.',
    sentences: [
      { text: 'Your LDL Cholesterol is 160 mg/dL.', refs: ['t3'] },
      { text: 'Your Glucose Fasting is 104 mg/dL.', refs: ['t6'] },
    ],
    tests: [{ name: 'LDL Cholesterol', explanation: 'Above range.' }],
    questions: ['My LDL is 160 mg/dL. What should I ask?'],
  }
  const hiDone = await completeHindi(
    enBase,
    { summary: 'सारांश', sentences: [{ text: 'आपका LDL 160 mg/dL है।', refs: [] }, { text: 'आपका Glucose 104 mg/dL है।', refs: [] }], tests: [{ name: 'LDL Cholesterol', explanation: 'सीमा से ज़्यादा।' }], questions: ['मेरा LDL 160 mg/dL है?'] },
    async (s) => s,
  )
  assert.deepEqual(hiDone.hi.sentences?.map((s) => s.refs), [['t3'], ['t6']], 'Hindi keeps every citation ref')
  const teDone = await completeTelugu(
    enBase,
    { summary: 'సారాంశం', sentences: [{ text: 'మీ LDL 160 mg/dL ఉంది.', refs: [] }, { text: 'మీ Glucose 104 mg/dL ఉంది.', refs: [] }], tests: [{ name: 'LDL Cholesterol', explanation: 'పరిధి కంటే ఎక్కువ.' }], questions: ['నా LDL 160 mg/dL గురించి అడగాలి?'] },
    async (s) => s,
  )
  assert.deepEqual(teDone.te.sentences?.map((s) => s.refs), [['t3'], ['t6']], 'Telugu keeps every citation ref')

  // 3. Busy fallback: when both models fail with 503/timeout, handleExplain returns 200 template with citation chips & busy_fallback: true
  const alwaysBusy = {
    models: {
      generateContent: (async () => {
        throw new Error('ApiError: {"error":{"code":503,"message":"high demand","status":"UNAVAILABLE"}}')
      }) as never,
    },
  }
  const busyRes = await handleExplain(
    {
      lab_name: 'Demo Lab',
      age_band: '50-59',
      sex: 'Female',
      tests: [
        { name: 'LDL Cholesterol', value: 160, unit: 'mg/dL', lab_range: '< 100' },
        { name: 'Glucose Fasting (FBS)', value: 104, unit: 'mg/dL', lab_range: '70 - 110' },
      ],
      lang: 'en',
    },
    { geminiClient: alwaysBusy },
  )
  assert.equal(busyRes.path, 'template')
  assert.equal(busyRes.busy_fallback, true)
  const busyEn = busyRes.en as { sentences: { text: string; refs: string[] }[] }
  assert.ok(busyEn.sentences.length >= 2 && busyEn.sentences.every((s) => s.refs.length > 0), 'busy fallback includes cited sentences')
  console.log('m5 two-lab demo, hi/te citation refs & busy fallback ok')
}

// ---- Overnight Task 1: Tool output BANNED hygiene, benign doctor-note citation gate, thinkingConfig & reason-code logs ----
{
  const { applyCitationGate } = await import('../src/citations')
  const { executeExplainToolCall, getTestInfo } = await import('../src/tools')
  const { handleExplain } = await import('../server/routes')
  const { FunctionCallingConfigMode, ThinkingLevel } = await import('@google/genai')

  // 1. Every tool output (get_verdict, compare_lab_vs_guideline, get_test_info) for demo & demo-lab2 must not feed BANNED phrases like "you have"
  for (const id of ['demo', 'demo-lab2']) {
    const p = toPayload(gtOf(id)).payload
    const checks = checkAll(p)
    const infoOut = JSON.stringify(executeExplainToolCall('get_test_info', { test_name: '*' }, p, checks))
    const verdictOut = JSON.stringify(executeExplainToolCall('get_verdict', { test_name: '*' }, p, checks))
    assert.ok(!/you have\b|you should|treat(ment)? with|take /i.test(infoOut), `${id} get_test_info must not contain banned wording`)
    assert.ok(!/you have\b|you should|treat(ment)? with|take /i.test(verdictOut), `${id} get_verdict must not contain banned wording`)
  }
  assert.ok(!BANNED.test(getTestInfo('Glucose Fasting (FBS)').what_it_measures), 'fasting_glucose info must not trigger BANNED')

  // 2. Citation gate: benign uncited doctor closing note is dropped from UI without failing response,
  //    while an uncited value/verdict claim still triggers tooManyDropped
  const benignClose = applyCitationGate(
    [
      { text: "Above your lab's range: LDL Cholesterol.", refs: ['t0, t1'] },
      { text: 'Ask your doctor about these results.', refs: [] },
    ],
    2,
  )
  assert.equal(benignClose.tooManyDropped, false, 'benign uncited doctor note should not reject valid cited sentence')
  assert.equal(benignClose.kept.length, 1, 'uncited doctor note is still excluded from UI sentences')
  assert.deepEqual(benignClose.kept[0].refs, ['t0', 't1'], 'comma-separated refs are normalized')

  const substantiveUncited = applyCitationGate(
    [
      { text: "Above your lab's range: LDL Cholesterol.", refs: ['t0'] },
      { text: "Glucose is 104 mg/dL and within your lab's range.", refs: [] },
    ],
    2,
  )
  assert.equal(substantiveUncited.tooManyDropped, true, 'uncited sentence stating value/verdict must still reject (50% > 1/3)')

  // 3. Reason-code logging (zero content) + ThinkingLevel.LOW on gemini-4-* only
  const capturedLogs: string[] = []
  const origInfo = console.info
  console.info = (...args: unknown[]) => {
    capturedLogs.push(args.map(String).join(' '))
  }
  const seenThinking: { model: string; thinking: unknown }[] = []
  try {
    let attempt = 0
    const mockClient = {
      models: {
        generateContent: (async (req: { model: string; config?: Record<string, unknown> }) => {
          seenThinking.push({ model: req.model, thinking: req.config?.thinkingConfig ?? null })
          const fcMode = (req.config?.toolConfig as { functionCallingConfig?: { mode?: string } } | undefined)?.functionCallingConfig?.mode
          if (fcMode === FunctionCallingConfigMode.ANY) {
            const fcs = [{ id: 'c1', name: 'get_verdict', args: { test_name: '*' } }]
            return { text: '', functionCalls: fcs, candidates: [{ content: { role: 'model', parts: [{ functionCall: fcs[0] }] } }] }
          }
          attempt++
          if (attempt === 1) {
            // Trigger banned_you_have on attempt 1 (must log reason code without logging text)
            const bad = JSON.stringify({
              sentences: [{ text: "Your LDL Cholesterol is above your lab's range.", refs: ['t0'] }],
              tests: [{ name: 'LDL Cholesterol', explanation: "Measures cholesterol after you have eaten; above your lab's range." }],
              questions: [
                'My LDL Cholesterol is 160 mg/dL. How should we read this?',
                'Should we recheck LDL Cholesterol at 160 mg/dL?',
                'What affects LDL Cholesterol at 160 mg/dL?',
              ],
            })
            return { text: bad, candidates: [{ content: { role: 'model', parts: [{ text: bad }] } }] }
          }
          const good = JSON.stringify({
            sentences: [{ text: "Your LDL Cholesterol is above your lab's range.", refs: ['t0'] }],
            tests: [{ name: 'LDL Cholesterol', explanation: "Measures LDL cholesterol, and your result of 160 mg/dL is above your lab's range." }],
            questions: [
              'My LDL Cholesterol is 160 mg/dL. How should we read this?',
              'Should we recheck LDL Cholesterol at 160 mg/dL?',
              'What affects LDL Cholesterol at 160 mg/dL?',
            ],
          })
          return { text: good, candidates: [{ content: { role: 'model', parts: [{ text: good }] } }] }
        }) as never,
      },
    }

    const out = await handleExplain(
      {
        lab_name: 'SecretSpecimenLab',
        age_band: '50-59',
        sex: 'Female',
        tests: [{ name: 'LDL Cholesterol', value: 160, unit: 'mg/dL', lab_range: '< 100' }],
        lang: 'en',
      },
      { geminiClient: mockClient },
    )
    assert.equal(out.path, 'retry')
    assert.equal(out.model, 'gemini-4-hydrogen')
  } finally {
    console.info = origInfo
  }

  const attemptLogs = capturedLogs.filter((l) => l.startsWith('ClearReport explain_attempt:'))
  assert.equal(attemptLogs.length, 2, 'logged one explain_attempt line per attempt')
  assert.match(attemptLogs[0], /attempt=1 model=gemini-4-hydrogen latency_ms=\d+ turns=2 gate=verdict_contradiction\(banned_you_have\) dropped=0\/1/)
  assert.match(attemptLogs[1], /attempt=2 model=gemini-4-hydrogen latency_ms=\d+ turns=2 gate=ok dropped=0\/1/)
  assert.ok(attemptLogs.every((l) => !l.includes('SecretSpecimenLab') && !l.includes('160')), 'attempt logs must never include report content')
  assert.ok(
    seenThinking.every((s) => (s.thinking as { thinkingLevel?: string } | null)?.thinkingLevel === ThinkingLevel.LOW),
    'gemini-4-hydrogen calls must attach ThinkingLevel.LOW',
  )
  console.log('overnight task 1 gates, thinkingLevel & reason-code logs ok')
}
