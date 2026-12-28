import { useSyncExternalStore } from 'react'

export type ApiImagePreview = {
  dataUrl: string
  mimeType: string
  imageBytes: number
  part: string
}

export type ApiCallRecord = {
  id: number
  endpoint: string
  status: number | 'pending' | 'network-error'
  rawBody: string
  byteLength: number
  model?: string
  usedFallback?: boolean
  latencyMs?: number
  imagePreview?: ApiImagePreview
}

export type ApiEndpoint = '/api/explain' | '/api/meaning' | '/api/extract'

export class ApiError extends Error {
  status: number
  code?: string

  constructor(message: string, status: number, code?: string) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    if (code !== undefined) this.code = code
  }

  override toString(): string {
    return this.message
  }
}

let calls: ApiCallRecord[] = []
let nextId = 1
const listeners = new Set<() => void>()

function emit(): void {
  for (const listener of listeners) listener()
}

export function subscribeSentLog(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function getSentLog(): ApiCallRecord[] {
  return calls
}

export function useSentLog(): ApiCallRecord[] {
  return useSyncExternalStore(subscribeSentLog, getSentLog, getSentLog)
}

export function clearSentLog(): void {
  if (calls.length === 0 && nextId === 1) return
  calls = []
  nextId = 1
  emit()
}

function defaultMessageForStatus(status: number): string {
  switch (status) {
    case 422:
      return 'We stopped this request because it contained unexpected fields or text that looked like personal details. Nothing was sent to Gemini.'
    case 429:
      return 'Too many requests right now. Please wait a few minutes and try again.'
    case 413:
      return 'This request is too large (max 64 KB for text, 5 MB for images).'
    case 403:
      return 'Requests to this API are only accepted from the ClearReport app.'
    case 503:
      return 'The AI service is busy right now. Please try again in a moment.'
    default:
      return 'Request could not be completed.'
  }
}

function updateCall(id: number, patch: Partial<ApiCallRecord>): void {
  calls = calls.map((c) => (c.id === id ? { ...c, ...patch } : c))
  emit()
}

// Serializes the payload once and sends the exact string on the wire, recording it in memory for "What was sent".
// Never logs request bodies or report content.
export async function postApi<T>(endpoint: ApiEndpoint, bodyObj: Record<string, unknown>): Promise<T> {
  const rawBody = JSON.stringify(bodyObj, null, 2)
  const byteLength = new TextEncoder().encode(rawBody).byteLength

  let imagePreview: ApiImagePreview | undefined
  if (endpoint === '/api/extract') {
    const b64 = String(bodyObj.data ?? '')
    const pad = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0
    const imageBytes = Math.max(0, Math.floor((b64.length * 3) / 4) - pad)
    imagePreview = {
      dataUrl: `data:${String(bodyObj.mimeType)};base64,${b64}`,
      mimeType: String(bodyObj.mimeType),
      imageBytes,
      part: String(bodyObj.part),
    }
  }

  const id = nextId++
  const record: ApiCallRecord = {
    id,
    endpoint,
    status: 'pending',
    rawBody,
    byteLength,
    ...(imagePreview ? { imagePreview } : {}),
  }
  calls = [...calls, record]
  emit()

  const t0 = performance.now()
  let res: Response
  try {
    res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: rawBody,
    })
  } catch {
    updateCall(id, { status: 'network-error', latencyMs: Math.round(performance.now() - t0) })
    throw new ApiError('Could not reach the ClearReport server. Check your connection and try again.', 0, 'NETWORK_ERROR')
  }

  const latencyMs = Math.round(performance.now() - t0)

  if (!res.ok) {
    updateCall(id, { status: res.status, latencyMs })
    let parsed: { error?: unknown; code?: unknown } = {}
    try {
      parsed = (await res.json()) as { error?: unknown; code?: unknown }
    } catch {
      // Non-JSON upstream/proxy response: fall back to status-based message below.
    }
    const message = typeof parsed.error === 'string' && parsed.error.trim() ? parsed.error.trim() : defaultMessageForStatus(res.status)
    const code = typeof parsed.code === 'string' ? parsed.code : undefined
    throw new ApiError(message, res.status, code)
  }

  const data = (await res.json()) as Record<string, unknown>
  const responseModel =
    typeof data.model === 'string' && data.model.trim()
      ? data.model.trim()
      : typeof data.hi_model === 'string' && data.hi_model.trim()
        ? data.hi_model.trim()
        : undefined
  const usedFallback = typeof data.used_fallback === 'boolean' ? data.used_fallback : undefined
  updateCall(id, {
    status: res.status,
    latencyMs,
    ...(responseModel ? { model: responseModel } : {}),
    ...(usedFallback !== undefined ? { usedFallback } : {}),
  })
  return data as T
}
