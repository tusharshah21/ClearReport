import { useState } from 'react'
import { GUIDELINE_META, GUIDELINES } from './guidelines'

type ProofId = 'privacy' | 'rules' | 'citations'

const ALLOW_LIST = `{
  lab_name,
  age_band,
  sex,
  tests: [{ name, value, unit, lab_range }],
  lang
}`

const SAMPLE_ROWS = [
  { key: 'fasting_glucose', name: 'Fasting glucose', value: '104 mg/dL', range: '70-110 mg/dL' },
  { key: 'hemoglobin', name: 'Hemoglobin', value: '14.2 g/dL', range: '13.0-17.0 g/dL' },
]

const SAMPLE_SENTENCES = [
  {
    text: 'Your fasting glucose is inside your lab range, and sits in the ADA 2026 borderline band (100-125 mg/dL).',
    refs: ['fasting_glucose'],
  },
  {
    text: 'Your hemoglobin is within both your lab range and the WHO 2024 cutoff (13.0 g/dL or higher).',
    refs: ['hemoglobin'],
  },
]

function summarizeRuleGroups() {
  const bySource = new Map<string, { label: string; rules: { id: string; test: string; band: string }[] }>()
  for (const list of Object.values(GUIDELINES)) {
    for (const g of list) {
      const meta = GUIDELINE_META[g.source]
      const label = meta ? `${meta.name} ${meta.version}` : g.source
      if (!bySource.has(g.source)) bySource.set(g.source, { label, rules: [] })
      const bucket = bySource.get(g.source)!
      const testLabel = g.sex ? `${g.label} (${g.sex})` : g.label
      for (const b of g.bands) {
        bucket.rules.push({ id: b.rule_id, test: testLabel, band: `${b.name}: ${b.text} ${g.unit}`.trim() })
      }
    }
  }
  return [...bySource.values()]
}

const RULE_GROUPS = summarizeRuleGroups()

export default function ProofStrip() {
  const [open, setOpen] = useState<ProofId | null>(null)
  const [activeRef, setActiveRef] = useState<string | null>(null)

  const toggle = (id: ProofId) => {
    setOpen((cur) => (cur === id ? null : id))
    if (id !== 'citations') setActiveRef(null)
  }

  return (
    <section className="proof-strip card" data-testid="proof-strip" aria-label="Three live proofs">
      <div className="proof-grid">
        <div className="proof-item">
          <p className="proof-claim">Your name never leaves this device</p>
          <button
            type="button"
            className="link proof-link"
            aria-expanded={open === 'privacy'}
            aria-controls="proof-panel-privacy"
            onClick={() => toggle('privacy')}
          >
            See how
          </button>
        </div>
        <div className="proof-item">
          <p className="proof-claim">Every flag comes from a cited rule</p>
          <button
            type="button"
            className="link proof-link"
            aria-expanded={open === 'rules'}
            aria-controls="proof-panel-rules"
            onClick={() => toggle('rules')}
          >
            See the rules
          </button>
        </div>
        <div className="proof-item">
          <p className="proof-claim">Every sentence points to a number on your report</p>
          <button
            type="button"
            className="link proof-link"
            aria-expanded={open === 'citations'}
            aria-controls="proof-panel-citations"
            onClick={() => toggle('citations')}
          >
            See how
          </button>
        </div>
      </div>

      {open === 'privacy' && (
        <div id="proof-panel-privacy" className="proof-panel" data-testid="proof-panel-privacy">
          <p className="proof-panel-note">
            Only this exact allow-list is permitted to leave your device after you approve it:
          </p>
          <pre className="proof-code">{ALLOW_LIST}</pre>
          <p className="muted small">
            A server-side <code>422</code> personal-info blocker rejects unexpected fields before any AI call, and the{' '}
            <b>What was sent</b> panel shows the exact request after approval.
          </p>
          <p className="proof-panel-actions">
            <a href="/#privacy">Read the privacy design</a>
          </p>
        </div>
      )}

      {open === 'rules' && (
        <div id="proof-panel-rules" className="proof-panel" data-testid="proof-panel-rules">
          <p className="proof-panel-note">
            Loaded live from <code>src/guidelines.ts</code> with zero AI tokens:
          </p>
          <div className="proof-rule-groups">
            {RULE_GROUPS.map((group) => (
              <div key={group.label} className="proof-rule-group">
                <p className="proof-rule-heading">
                  <span className="proof-source-chip">{group.label}</span>
                  <span className="muted small">{group.rules.length} rules</span>
                </p>
                <ul className="proof-rule-list">
                  {group.rules.slice(0, 4).map((r) => (
                    <li key={r.id}>
                      <code>{r.id}</code> <span>{r.test} — {r.band}</span>
                    </li>
                  ))}
                  {group.rules.length > 4 && (
                    <li className="muted small">+ {group.rules.length - 4} more {group.label} bands in code</li>
                  )}
                </ul>
              </div>
            ))}
            <div className="proof-rule-group">
              <p className="proof-rule-heading">
                <span className="proof-source-chip">Lab printed range (on report)</span>
                <span className="muted small">fallback</span>
              </p>
              <p className="muted small" style={{ margin: 0 }}>
                For any other test (such as WBC, platelets, or TSH), ClearReport compares only against the range printed on your report — zero AI.
              </p>
            </div>
          </div>
        </div>
      )}

      {open === 'citations' && (
        <div id="proof-panel-citations" className="proof-panel" data-testid="proof-panel-citations">
          <p className="proof-panel-note">
            Summary sentences follow <code>sentences[&#123; text, refs &#125;]</code>. Click a chip to highlight its report row:
          </p>
          <ul className="proof-sentences">
            {SAMPLE_SENTENCES.map((s, idx) => (
              <li key={idx}>
                {s.text}{' '}
                <span className="cite-chips">
                  {s.refs.map((ref) => (
                    <button
                      key={ref}
                      type="button"
                      className="cite-chip"
                      aria-pressed={activeRef === ref}
                      onClick={() => setActiveRef((cur) => (cur === ref ? null : ref))}
                    >
                      {ref.replace('_', ' ')}
                    </button>
                  ))}
                </span>
              </li>
            ))}
          </ul>
          <div className="proof-sample-rows" role="list" aria-label="Sample report rows">
            {SAMPLE_ROWS.map((row) => (
              <div
                key={row.key}
                role="listitem"
                className={`proof-sample-row${activeRef === row.key ? ' highlighted' : ''}`}
              >
                <span className="proof-row-name">{row.name}</span>
                <span className="proof-row-val">{row.value}</span>
                <span className="muted small">Lab range {row.range}</span>
              </div>
            ))}
          </div>
          <p className="proof-panel-actions">
            <a href="/app?sample=demo">Try it on the synthetic sample report</a>
          </p>
        </div>
      )}
    </section>
  )
}
