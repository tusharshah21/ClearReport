import { useSentLog, type ApiCallRecord } from './api'
import { Badge } from './ui'

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function statusBadge(status: ApiCallRecord['status']) {
  if (status === 'pending') return <Badge kind="plain">Sending...</Badge>
  if (status === 'network-error') return <Badge kind="out">Network error</Badge>
  if (status >= 200 && status < 300) return <Badge kind="ok">HTTP {status}</Badge>
  return <Badge kind="out">HTTP {status}</Badge>
}

export default function SentPanel() {
  const calls = useSentLog()
  if (calls.length === 0) return null

  return (
    <section className="card sent-panel no-print" lang="en" data-testid="sent-panel" aria-labelledby="sent-title">
      <h2 id="sent-title">What was sent</h2>
      <p className="muted small">
        This panel shows every <code>/api</code> request sent from your browser for this report, exactly as it left your device.
      </p>
      {calls.map((call) => (
        <div key={call.id} className="sent-entry">
          <div className="sent-head">
            <span>
              #{call.id} POST {call.endpoint}
            </span>
            {statusBadge(call.status)}
          </div>
          {call.model && (
            <p className="muted small" data-testid="sent-model" style={{ margin: '0 0 8px' }}>
              {call.endpoint === '/api/extract' ? 'Read by ' : 'Explained by '}
              <code>{call.model}</code>
              {call.usedFallback ? ' (backup)' : ''}
              {typeof call.latencyMs === 'number' ? ` · ${(call.latencyMs / 1000).toFixed(1)} s` : ''}
            </p>
          )}
          {call.imagePreview ? (
            <div className="sent-image-row">
              <img
                className="sent-thumb"
                data-testid="sent-image"
                src={call.imagePreview.dataUrl}
                alt="The image you approved"
              />
              <div className="sent-image-info">
                <p style={{ margin: '0 0 4px' }}>
                  <b data-testid="sent-image-label">the image you approved</b>
                </p>
                <p className="muted small" style={{ margin: '0 0 8px' }}>
                  {formatBytes(call.imagePreview.imageBytes)} · {call.imagePreview.mimeType}
                </p>
                <pre className="payload" data-testid="sent-extract-meta" tabIndex={0}>
                  {JSON.stringify(
                    {
                      part: call.imagePreview.part,
                      mimeType: call.imagePreview.mimeType,
                      size_bytes: call.imagePreview.imageBytes,
                    },
                    null,
                    2,
                  )}
                </pre>
              </div>
            </div>
          ) : (
            <pre className="payload" data-testid="sent-body" tabIndex={0}>{call.rawBody}</pre>
          )}
        </div>
      ))}
    </section>
  )
}
