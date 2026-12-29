import { createReadStream, promises as fs } from 'node:fs'
import http, { type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import zlib from 'node:zlib'
import { getModels, type GeminiClientLike } from './gemini'
import { ApiRouteError, handleExplain, handleExtract, handleMeaning } from './routes'
import { ValidationError } from './validate'

const DEFAULT_DIST_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist')

const MAX_TEXT_BODY_BYTES = 64 * 1024
const MAX_IMAGE_BODY_BYTES = 5 * 1024 * 1024

export type ServerOptions = {
  rateLimitMax?: number
  rateLimitWindowMs?: number
  geminiClient?: GeminiClientLike
  retryDelaysMs?: number[]
}

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.pdf': 'application/pdf',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
  '.gz': 'application/gzip',
  '.ico': 'image/x-icon',
}

function setSecurityHeaders(res: ServerResponse): void {
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Referrer-Policy', 'no-referrer')
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()')
}

function sendJson(
  res: ServerResponse,
  method: string,
  statusCode: number,
  payload: Record<string, unknown>,
  cacheControl = 'no-store',
  extraHeaders?: Record<string, string>,
): void {
  const body = Buffer.from(JSON.stringify(payload), 'utf-8')
  setSecurityHeaders(res)
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      res.setHeader(k, v)
    }
  }
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Cache-Control', cacheControl)
  res.setHeader('Content-Length', body.byteLength)
  res.writeHead(statusCode)
  res.end(method === 'HEAD' ? undefined : body)
}

function cacheControlForPath(pathname: string, isSpaFallback: boolean): string {
  if (isSpaFallback || pathname === '/' || pathname === '/index.html' || pathname === '/app' || pathname === '/app/') {
    return 'no-cache'
  }
  if (pathname.startsWith('/assets/')) {
    return 'public, max-age=31536000, immutable'
  }
  if (pathname.startsWith('/ocr/')) {
    return 'public, max-age=604800'
  }
  return 'public, max-age=3600'
}

async function statFile(filePath: string): Promise<number | null> {
  try {
    const st = await fs.stat(filePath)
    return st.isFile() ? st.size : null
  } catch {
    return null
  }
}

function isCompressibleContentType(contentType: string): boolean {
  return (
    contentType.startsWith('text/') ||
    contentType.startsWith('application/json') ||
    contentType.startsWith('image/svg+xml') ||
    contentType.startsWith('application/wasm')
  )
}

async function serveFile(
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  filePath: string,
  contentType: string,
  cacheControl: string,
  size: number,
): Promise<void> {
  setSecurityHeaders(res)
  res.setHeader('Content-Type', contentType)
  res.setHeader('Cache-Control', cacheControl)

  const compressible = size >= 512 && isCompressibleContentType(contentType)
  const acceptEncoding = typeof req.headers['accept-encoding'] === 'string' ? req.headers['accept-encoding'] : ''
  const useGzip = compressible && /\bgzip\b/i.test(acceptEncoding)
  if (compressible) {
    res.setHeader('Vary', 'Accept-Encoding')
  }

  if (useGzip) {
    res.setHeader('Content-Encoding', 'gzip')
    res.writeHead(200)
    if (method === 'HEAD') {
      res.end()
      return
    }
    await new Promise<void>((resolve, reject) => {
      const stream = createReadStream(filePath)
      const gz = zlib.createGzip({ level: 6 })
      stream.on('error', reject)
      gz.on('error', reject)
      res.on('close', resolve)
      stream.pipe(gz).pipe(res)
    })
    return
  }

  res.setHeader('Content-Length', size)
  res.writeHead(200)
  if (method === 'HEAD') {
    res.end()
    return
  }
  await new Promise<void>((resolve, reject) => {
    const stream = createReadStream(filePath)
    stream.on('error', reject)
    res.on('close', resolve)
    stream.pipe(res)
  })
}

function extractRawPath(rawUrl: string | undefined): string {
  const value = rawUrl ?? '/'
  const qIndex = value.indexOf('?')
  const withoutQuery = qIndex >= 0 ? value.slice(0, qIndex) : value
  return withoutQuery.startsWith('/') ? withoutQuery : `/${withoutQuery}`
}

function normalizeOrigin(origin: string): string {
  return origin.trim().replace(/\/+$/, '')
}

function isAllowedOrigin(req: IncomingMessage): boolean {
  const rawOrigin = typeof req.headers.origin === 'string' ? normalizeOrigin(req.headers.origin) : ''
  if (!rawOrigin) return false

  const allowed = new Set<string>()
  if (process.env.APP_ORIGIN) {
    for (const entry of process.env.APP_ORIGIN.split(',')) {
      const cleaned = normalizeOrigin(entry)
      if (cleaned) allowed.add(cleaned)
    }
  }

  const forwardedProto =
    typeof req.headers['x-forwarded-proto'] === 'string'
      ? req.headers['x-forwarded-proto'].split(',')[0]?.trim()
      : undefined
  const proto = forwardedProto || 'http'
  const forwardedHost =
    typeof req.headers['x-forwarded-host'] === 'string'
      ? req.headers['x-forwarded-host'].split(',')[0]?.trim()
      : undefined
  const host = forwardedHost || req.headers.host?.trim()
  if (host) {
    allowed.add(normalizeOrigin(`${proto}://${host}`))
  }

  if (process.env.NODE_ENV !== 'production') {
    allowed.add('http://localhost:5173')
    allowed.add('http://127.0.0.1:5173')
  }

  return allowed.has(rawOrigin)
}

function getClientIp(req: IncomingMessage): string {
  const xff = req.headers['x-forwarded-for']
  if (typeof xff === 'string' && xff.trim() !== '') {
    return xff.split(',')[0]!.trim()
  }
  return req.socket.remoteAddress || 'unknown'
}

class PayloadTooLargeError extends Error {
  constructor() {
    super('This request is too large (max 64 KB for text, 5 MB for images).')
    this.name = 'PayloadTooLargeError'
  }
}

class InvalidJsonError extends Error {
  constructor() {
    super('Request body must be valid JSON.')
    this.name = 'InvalidJsonError'
  }
}

const HARD_ABORT_BYTES = 32 * 1024 * 1024

async function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  return new Promise<unknown>((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    let tooLarge = false
    let hardAborted = false

    const declaredLen = req.headers['content-length']
    if (declaredLen !== undefined) {
      const parsedLen = Number(declaredLen)
      if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
        tooLarge = true
        if (parsedLen > HARD_ABORT_BYTES) {
          hardAborted = true
          req.resume()
          reject(new PayloadTooLargeError())
          return
        }
      }
    }

    req.on('data', (chunk: Buffer | string) => {
      if (hardAborted) return
      const byteLen = Buffer.isBuffer(chunk) ? chunk.byteLength : Buffer.byteLength(chunk)
      total += byteLen
      if (tooLarge) {
        if (total > HARD_ABORT_BYTES) {
          hardAborted = true
          reject(new PayloadTooLargeError())
        }
        return
      }
      if (total > maxBytes) {
        tooLarge = true
        chunks.length = 0
        if (total > HARD_ABORT_BYTES) {
          hardAborted = true
          reject(new PayloadTooLargeError())
        }
        return
      }
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    })

    req.on('error', (err) => {
      if (!hardAborted) reject(err)
    })

    req.on('end', () => {
      if (hardAborted) return
      if (tooLarge) {
        reject(new PayloadTooLargeError())
        return
      }
      const raw = Buffer.concat(chunks, total).toString('utf-8')
      try {
        resolve(JSON.parse(raw))
      } catch {
        reject(new InvalidJsonError())
      }
    })
  })
}

export function createServer(distDir: string = DEFAULT_DIST_DIR, opts?: ServerOptions): Server {
  const rootDir = path.resolve(distDir)
  const rateLimitBuckets = new Map<string, number[]>()

  const getRateLimitConfig = () => ({
    max: opts?.rateLimitMax ?? (Number(process.env.RATE_LIMIT_MAX) || 20),
    windowMs: opts?.rateLimitWindowMs ?? (Number(process.env.RATE_LIMIT_WINDOW_MS) || 600_000),
  })

  function checkRateLimit(ip: string): number | null {
    const now = Date.now()
    const { max, windowMs } = getRateLimitConfig()
    const cutoff = now - windowMs
    const existing = rateLimitBuckets.get(ip)
    const active = existing ? existing.filter((t) => t > cutoff) : []

    if (active.length >= max) {
      rateLimitBuckets.set(ip, active)
      const retryAfterSec = Math.max(1, Math.ceil((active[0]! + windowMs - now) / 1000))
      return retryAfterSec
    }

    active.push(now)
    rateLimitBuckets.set(ip, active)

    if (rateLimitBuckets.size > 2000) {
      for (const [k, ts] of rateLimitBuckets) {
        if (ts.every((t) => t <= cutoff)) rateLimitBuckets.delete(k)
      }
    }
    return null
  }

  const routeDeps = {
    geminiClient: opts?.geminiClient,
    retryDelaysMs: opts?.retryDelaysMs,
  }

  return http.createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const start = performance.now()
    const method = req.method ?? 'GET'
    const rawPath = extractRawPath(req.url)
    let logPath = rawPath.replace(/[\r\n]/g, '')

    res.on('finish', () => {
      const ms = Math.round(performance.now() - start)
      console.info(`${method} ${logPath} ${res.statusCode} ${ms}ms`)
    })

    let pathname: string
    try {
      pathname = decodeURIComponent(rawPath)
    } catch {
      sendJson(res, method, 400, { error: 'Bad request' })
      return
    }

    if (pathname.includes('\0') || pathname.includes('\\')) {
      sendJson(res, method, 404, { error: 'Not found' })
      return
    }

    logPath = pathname.replace(/[\r\n]/g, '')

    if ((method === 'GET' || method === 'HEAD') && pathname === '/api/health') {
      sendJson(res, method, 200, {
        ok: true,
        status: 'ok',
        region: process.env.CLOUD_RUN_REGION || 'asia-south1',
        models: getModels(),
      })
      return
    }

    if (pathname === '/api' || pathname.startsWith('/api/')) {
      if (method === 'POST') {
        if (!isAllowedOrigin(req)) {
          sendJson(res, method, 403, {
            error: 'Requests to this API are only accepted from the ClearReport app.',
            code: 'FORBIDDEN_ORIGIN',
          })
          return
        }

        const retryAfter = checkRateLimit(getClientIp(req))
        if (retryAfter !== null) {
          sendJson(
            res,
            method,
            429,
            {
              error: 'Too many requests right now. Please wait a few minutes and try again.',
              code: 'RATE_LIMITED',
            },
            'no-store',
            { 'Retry-After': String(retryAfter) },
          )
          return
        }

        if (pathname === '/api/explain' || pathname === '/api/meaning' || pathname === '/api/extract') {
          const maxBytes = pathname === '/api/extract' ? MAX_IMAGE_BODY_BYTES : MAX_TEXT_BODY_BYTES
          try {
            const body = await readJsonBody(req, maxBytes)
            const out =
              pathname === '/api/explain'
                ? await handleExplain(body, routeDeps)
                : pathname === '/api/meaning'
                  ? await handleMeaning(body, routeDeps)
                  : await handleExtract(body, routeDeps)
            sendJson(res, method, 200, out)
          } catch (err) {
            if (err instanceof PayloadTooLargeError) {
              const closeHeaders = req.complete ? undefined : { Connection: 'close' }
              sendJson(res, method, 413, { error: err.message, code: 'PAYLOAD_TOO_LARGE' }, 'no-store', closeHeaders)
              if (!req.complete) {
                res.once('finish', () => {
                  setTimeout(() => {
                    if (!req.complete) req.destroy()
                  }, 50)
                })
              }
              return
            }
            if (err instanceof InvalidJsonError) {
              console.warn(`POST ${logPath} rejected (422): invalid_json`)
              sendJson(res, method, 422, {
                error: 'Request body could not be read as valid JSON. Nothing was sent to Gemini.',
                code: 'VALIDATION_FAILED',
                reason: 'invalid_json',
              })
              return
            }
            if (err instanceof ValidationError) {
              console.warn(`POST ${logPath} rejected (422): ${err.reason}`)
              sendJson(res, method, 422, {
                error: err.message,
                code: err.code,
                reason: err.reason,
              })
              return
            }
            if (err instanceof ApiRouteError) {
              console.warn(`POST ${logPath} upstream (${err.status}): ${err.code}`)
              sendJson(res, method, err.status, {
                error: err.message,
                code: err.code,
              })
              return
            }
            console.warn(`POST ${logPath} unexpected server error`)
            sendJson(res, method, 500, {
              error: 'Something went wrong while processing this request. Please try again.',
              code: 'INTERNAL_ERROR',
            })
          }
          return
        }
      }

      sendJson(res, method, 404, { error: 'Not found' })
      return
    }

    if (method !== 'GET' && method !== 'HEAD') {
      sendJson(res, method, 405, { error: 'Method not allowed' })
      return
    }

    const normalized = path.posix.normalize(pathname)
    if (!normalized.startsWith('/') || pathname.split('/').includes('..')) {
      sendJson(res, method, 404, { error: 'Not found' })
      return
    }

    const relativeReqPath = normalized.replace(/^\/+/, '')
    const candidate = path.resolve(rootDir, relativeReqPath)
    const rel = path.relative(rootDir, candidate)
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      sendJson(res, method, 404, { error: 'Not found' })
      return
    }

    try {
      if (relativeReqPath !== '') {
        const size = await statFile(candidate)
        if (size !== null) {
          const ext = path.extname(candidate).toLowerCase()
          const contentType = MIME_TYPES[ext] ?? 'application/octet-stream'
          await serveFile(req, res, method, candidate, contentType, cacheControlForPath(normalized, false), size)
          return
        }
      }

      const ext = path.posix.extname(normalized)
      if (ext !== '') {
        sendJson(res, method, 404, { error: 'Not found' })
        return
      }

      const indexFile = path.join(rootDir, 'index.html')
      const indexSize = await statFile(indexFile)
      if (indexSize === null) {
        sendJson(res, method, 404, { error: 'Not found' })
        return
      }

      await serveFile(req, res, method, indexFile, MIME_TYPES['.html'], cacheControlForPath(normalized, true), indexSize)
    } catch {
      if (!res.headersSent) {
        sendJson(res, method, 500, { error: 'Internal server error' })
      } else {
        res.destroy()
      }
    }
  })
}

const isMain =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))

if (isMain) {
  const port = Number(process.env.PORT) || 8080
  const server = createServer()
  server.listen(port, '0.0.0.0', () => {
    console.info(`ClearReport server listening on 0.0.0.0:${port}`)
  })

  const shutdown = (signal: string) => {
    console.info(`Received ${signal}, shutting down ClearReport server`)
    server.close(() => {
      process.exit(0)
    })
  }
  process.once('SIGTERM', () => shutdown('SIGTERM'))
  process.once('SIGINT', () => shutdown('SIGINT'))
}
