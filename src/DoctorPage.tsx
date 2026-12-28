import { DISCLAIMER, disagrees, ruleChipLabel, type Check } from './guidelines'
import type { Payload, Test } from './privacy'
import type { Badge as TrustBadge } from './trust'
import './doctor.css'

type LabStatus = 'Within' | 'Above' | 'Below' | 'No range' | 'Needs check'

function labStatusOf(t: Test, badge: TrustBadge | undefined, isConfirmed: boolean): LabStatus {
  if (t.value === null || (badge === 'check' && !isConfirmed)) return 'Needs check'
  if (t.ref_low === null && t.ref_high === null) return 'No range'
  if (t.ref_high !== null && t.value > t.ref_high) return 'Above'
  if (t.ref_low !== null && t.value < t.ref_low) return 'Below'
  return 'Within'
}

function sourceCheckOf(badge: TrustBadge | undefined, isConfirmed: boolean): string {
  if (badge === 'verified') return 'Verified against PDF'
  if (isConfirmed) return 'Checked by patient'
  if (badge === 'image') return 'From masked image'
  return 'Please check'
}

function formatValue(t: Test): string {
  if (t.value === null) return '—'
  if (!t.unit) return String(t.value)
  return t.unit === '%' ? `${t.value}%` : `${t.value} ${t.unit}`
}

function formatLabRange(t: Test): string {
  if (t.ref_text && t.ref_text.trim()) return t.ref_text.trim()
  if (t.ref_low !== null && t.ref_high !== null) return `${t.ref_low}-${t.ref_high}`
  if (t.ref_high !== null) return `< ${t.ref_high}`
  if (t.ref_low !== null) return `> ${t.ref_low}`
  return 'Not printed'
}

export default function DoctorPage({
  payload,
  checks,
  badges,
  confirmed,
  questions,
  onBack,
}: {
  payload: Payload
  checks: Check[]
  badges: TrustBadge[]
  confirmed: boolean[]
  questions: string[]
  onBack: () => void
}) {
  const rows = payload.tests.map((test, i) => {
    const badge = badges[i]
    const isConfirmed = !!confirmed[i]
    const status = labStatusOf(test, badge, isConfirmed)
    const isOut = status === 'Above' || status === 'Below'
    return {
      test,
      i,
      check: checks[i],
      status,
      isOut,
      sourceCheck: sourceCheckOf(badge, isConfirmed),
    }
  })

  const disagreements = checks
    .map((check, i) => ({ check, test: payload.tests[i] }))
    .filter(({ check }) => check && disagrees(check))

  const visibleQuestions = questions.filter((q) => q.trim().length > 0)

  return (
    <section className="doctor-page" data-testid="doctor-page" lang="en" aria-labelledby="doc-title">
      <div className="doc-actions no-print">
        <button type="button" className="quiet" onClick={onBack}>
          Back to explanation
        </button>
        <button type="button" className="primary" onClick={() => window.print()}>
          Print / Save as PDF
        </button>
      </div>

      <article className="doc-sheet">
        <header className="doc-header">
          <div className="doc-title-row">
            <h1 id="doc-title">For your doctor</h1>
            <span className="doc-brand">ClearReport clinical brief</span>
          </div>
          <dl className="doc-meta" aria-label="Report metadata">
            <div>
              <dt>Lab</dt>
              <dd>{payload.lab_name ?? 'Not printed'}</dd>
            </div>
            <div>
              <dt>Age band</dt>
              <dd>{payload.age_band ?? 'Not read'}</dd>
            </div>
            <div>
              <dt>Sex</dt>
              <dd>{payload.sex ?? 'Not read'}</dd>
            </div>
          </dl>
          <p className="doc-disclaimer">{DISCLAIMER}</p>
        </header>

        <section className="doc-section" aria-labelledby="doc-values-title">
          <h2 id="doc-values-title">1. Verified values</h2>
          <div className="doc-table-wrap">
            <table className="doc-table">
              <thead>
                <tr>
                  <th scope="col">Test</th>
                  <th scope="col">Value</th>
                  <th scope="col">Lab range</th>
                  <th scope="col">Lab status</th>
                  <th scope="col">Source check</th>
                </tr>
              </thead>
              <tbody>
                {rows.map(({ test, i, status, isOut, sourceCheck }) => (
                  <tr key={`${test.name}-${i}`} className={isOut ? 'doc-row-out' : undefined}>
                    <td className="doc-test-name">{test.name}</td>
                    <td className="doc-mono">{formatValue(test)}</td>
                    <td className="doc-mono">{formatLabRange(test)}</td>
                    <td>
                      <span className={`doc-status doc-status-${status.toLowerCase().replace(/\s+/g, '-')}`}>
                        {status}
                      </span>
                    </td>
                    <td className="doc-source">{sourceCheck}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        <section className="doc-section" aria-labelledby="doc-disagree-title">
          <h2 id="doc-disagree-title">2. Lab vs guideline disagreements</h2>
          {disagreements.length === 0 ? (
            <p className="doc-note">
              No lab-vs-guideline disagreements among the guidelines included in ClearReport (ADA 2026, NCEP ATP III 2002, WHO 2024).
            </p>
          ) : (
            <ul className="doc-disagree-list">
              {disagreements.map(({ check, test }, idx) => {
                const label = ruleChipLabel(check)
                const labRange = test ? formatLabRange(test) : 'Not printed'
                return (
                  <li key={`${check.rule_id}-${idx}`} className="doc-disagree-item">
                    <div className="doc-disagree-head">
                      <strong>{check.test}</strong>
                      <span className="doc-mono">{check.value}</span>
                      <span className="doc-disagree-range">Lab range: <span className="doc-mono">{labRange}</span></span>
                      {label && (
                        <span className="doc-rule-chip" data-testid="doctor-rule-chip">
                          Rule: {label}
                        </span>
                      )}
                    </div>
                    <p className="doc-disagree-meta doc-mono">
                      {check.rule_id}
                      {check.threshold ? ` · threshold: ${check.threshold}` : ''}
                    </p>
                    {check.callout && <p className="doc-disagree-callout">{check.callout}</p>}
                  </li>
                )
              })}
            </ul>
          )}
        </section>

        <section className="doc-section" aria-labelledby="doc-questions-title">
          <h2 id="doc-questions-title">3. Patient&apos;s questions</h2>
          {visibleQuestions.length > 0 ? (
            <ul className="doc-questions">
              {visibleQuestions.map((q, i) => (
                <li key={i}>
                  <span className="doc-checkbox" aria-hidden="true">□</span>
                  <span>{q}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="doc-note">No questions listed.</p>
          )}
        </section>

        <footer className="doc-footer">
          Generated client-side from the patient&apos;s report. No personal details stored. Guideline thresholds are pending review by a doctor.
        </footer>
      </article>
    </section>
  )
}
