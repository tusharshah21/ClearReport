// Strict allow-list + PII pattern validator for all ClearReport /api POST bodies.
// Rejects with HTTP 422 before any call to Gemini can occur. Never includes matched PII in errors or logs.

export const VALIDATION_USER_MESSAGE =
  'We stopped this request because it contained unexpected fields or text that looked like personal details (such as a phone number, email or ID). Nothing was sent to Gemini.'

export class ValidationError extends Error {
  readonly status = 422
  readonly code = 'VALIDATION_FAILED'
  readonly reason: string

  constructor(reason: string) {
    super(VALIDATION_USER_MESSAGE)
    this.name = 'ValidationError'
    this.reason = reason
  }
}

export type ValidTestItem = {
  name: string
  value: number | null
  unit: string | null
  lab_range: string | null
}

export type ValidExplainBody = {
  lab_name: string | null
  age_band: string | null
  sex: 'Male' | 'Female' | null
  tests: ValidTestItem[]
  lang: 'en' | 'hi' | 'te'
}

export type ExtractPart = 'full' | 'header' | 'tests'
export type AllowedImageMime = 'image/png' | 'image/jpeg' | 'image/webp'

export type ValidExtractBody = {
  part: ExtractPart
  mimeType: AllowedImageMime
  data: string
  byteLength: number
}

const ALLOWED_EXPLAIN_KEYS = new Set(['lab_name', 'age_band', 'sex', 'tests', 'lang'])
const ALLOWED_TEST_KEYS = new Set(['name', 'value', 'unit', 'lab_range'])
const ALLOWED_EXTRACT_KEYS = new Set(['part', 'mimeType', 'data'])
const ALLOWED_PARTS = new Set<ExtractPart>(['full', 'header', 'tests'])
const ALLOWED_MIMES = new Set<AllowedImageMime>(['image/png', 'image/jpeg', 'image/webp'])

const MAX_IMAGE_BYTES = 5 * 1024 * 1024

const EMAIL_RE = /[\w.+-]+@[\w-]+\.[\w.-]+/
const PHONE_IN_RE = /(?:\+?91[\s.-]?)?\b[6-9]\d{4}[\s.-]?\d{5}\b/
const PHONE_INTL_RE = /\+\d{1,3}[\s.-]?(?:\(?\d{2,4}\)?[\s.-]?\d{3,4}[\s.-]?\d{4}|\d{4,5}[\s.-]?\d{5})\b/
const AADHAAR_RE = /\b\d{4}[\s-]?\d{4}[\s-]?\d{4}\b/
// Case-sensitive: units such as mL/min/1.73m2, thou/mm3, 10^3/uL must pass.
const PATIENT_ID_CODE_RE = /\b(?=[A-Z0-9/-]*[A-Z])(?=[A-Z0-9/-]*\d)[A-Z0-9][A-Z0-9/-]{7,}/
const PATIENT_ID_LABEL_RE = /\b(uhid|mrn|patient[\s_-]*id|reg(?:istration)?[\s_.-]*(?:no|id)|sample[\s_-]*id)\b/i

const AGE_BAND_RE = /^(\d{1,2}-\d{1,2}|(?:65|90)\+)$/

function safeKey(key: string): string {
  const cleaned = key.replace(/[^a-zA-Z0-9_.-]/g, '').slice(0, 32)
  return cleaned || 'invalid'
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false
  const proto = Object.getPrototypeOf(v)
  return proto === Object.prototype || proto === null
}

function checkPiiString(value: string, fieldPath: string): void {
  if (EMAIL_RE.test(value)) {
    throw new ValidationError(`pii_pattern:email in ${fieldPath}`)
  }
  if (PHONE_IN_RE.test(value) || PHONE_INTL_RE.test(value)) {
    throw new ValidationError(`pii_pattern:phone in ${fieldPath}`)
  }
  if (AADHAAR_RE.test(value)) {
    throw new ValidationError(`pii_pattern:aadhaar in ${fieldPath}`)
  }
  if (PATIENT_ID_CODE_RE.test(value) || PATIENT_ID_LABEL_RE.test(value)) {
    throw new ValidationError(`pii_pattern:patient_id in ${fieldPath}`)
  }
}

function checkPiiNumber(value: number, fieldPath: string): void {
  const asText = String(value)
  if (PHONE_IN_RE.test(asText) || PHONE_INTL_RE.test(asText)) {
    throw new ValidationError(`pii_pattern:phone in ${fieldPath}`)
  }
  if (AADHAAR_RE.test(asText)) {
    throw new ValidationError(`pii_pattern:aadhaar in ${fieldPath}`)
  }
}

export function validateExplainBody(body: unknown, opts?: { meaningOnly?: boolean }): ValidExplainBody {
  if (!isPlainObject(body)) {
    throw new ValidationError('invalid_body_type')
  }
  if (Object.hasOwn(body, '__proto__')) {
    throw new ValidationError('unexpected_key:__proto__')
  }

  for (const key of Object.keys(body)) {
    if (!ALLOWED_EXPLAIN_KEYS.has(key)) {
      throw new ValidationError(`unexpected_key:${safeKey(key)}`)
    }
  }

  let lang: 'en' | 'hi' | 'te' = 'en'
  if (body.lang !== undefined) {
    if (body.lang !== 'en' && body.lang !== 'hi' && body.lang !== 'te') {
      throw new ValidationError('invalid_lang')
    }
    lang = body.lang
  }

  let lab_name: string | null = null
  if (body.lab_name !== undefined && body.lab_name !== null) {
    if (typeof body.lab_name !== 'string' || body.lab_name.length > 300) {
      throw new ValidationError('invalid_lab_name')
    }
    checkPiiString(body.lab_name, 'lab_name')
    lab_name = body.lab_name.trim() || null
  }

  let age_band: string | null = null
  if (body.age_band !== undefined && body.age_band !== null) {
    if (typeof body.age_band !== 'string') {
      throw new ValidationError('invalid_age_band')
    }
    checkPiiString(body.age_band, 'age_band')
    const trimmedAge = body.age_band.trim()
    if (trimmedAge !== '') {
      if (!AGE_BAND_RE.test(trimmedAge)) {
        throw new ValidationError('invalid_age_band')
      }
      age_band = trimmedAge
    }
  }

  let sex: 'Male' | 'Female' | null = null
  if (body.sex !== undefined && body.sex !== null) {
    if (body.sex !== 'Male' && body.sex !== 'Female') {
      throw new ValidationError('invalid_sex')
    }
    sex = body.sex
  }

  if (!Array.isArray(body.tests) || body.tests.length < 1 || body.tests.length > 200) {
    throw new ValidationError('invalid_tests')
  }

  if (opts?.meaningOnly && body.tests.length !== 1) {
    throw new ValidationError('meaning_requires_single_test')
  }

  const tests: ValidTestItem[] = body.tests.map((raw, i) => {
    const itemPath = `tests[${i}]`
    if (!isPlainObject(raw)) {
      throw new ValidationError(`invalid_test_item:${itemPath}`)
    }
    if (Object.hasOwn(raw, '__proto__')) {
      throw new ValidationError('unexpected_test_key:__proto__')
    }
    for (const tk of Object.keys(raw)) {
      if (!ALLOWED_TEST_KEYS.has(tk)) {
        throw new ValidationError(`unexpected_test_key:${safeKey(tk)}`)
      }
    }

    if (typeof raw.name !== 'string' || raw.name.trim() === '' || raw.name.length > 200) {
      throw new ValidationError(`invalid_test_name:${itemPath}.name`)
    }
    checkPiiString(raw.name, `${itemPath}.name`)

    if (raw.value !== null && (typeof raw.value !== 'number' || !Number.isFinite(raw.value))) {
      throw new ValidationError(`invalid_test_value:${itemPath}.value`)
    }
    if (opts?.meaningOnly && raw.value !== null) {
      throw new ValidationError('meaning_requires_null_value')
    }
    if (raw.value !== null) {
      checkPiiNumber(raw.value, `${itemPath}.value`)
    }

    let unit: string | null = null
    if (raw.unit !== undefined && raw.unit !== null) {
      if (typeof raw.unit !== 'string' || raw.unit.length > 64) {
        throw new ValidationError(`invalid_test_unit:${itemPath}.unit`)
      }
      checkPiiString(raw.unit, `${itemPath}.unit`)
      unit = raw.unit.trim() || null
    }

    let lab_range: string | null = null
    if (raw.lab_range !== undefined && raw.lab_range !== null) {
      if (typeof raw.lab_range !== 'string' || raw.lab_range.length > 160) {
        throw new ValidationError(`invalid_test_range:${itemPath}.lab_range`)
      }
      checkPiiString(raw.lab_range, `${itemPath}.lab_range`)
      lab_range = raw.lab_range.trim() || null
    }

    return {
      name: raw.name.trim(),
      value: raw.value,
      unit,
      lab_range,
    }
  })

  return { lab_name, age_band, sex, tests, lang }
}

function matchesMagicBytes(buf: Buffer, mimeType: AllowedImageMime): boolean {
  if (mimeType === 'image/png') {
    return buf.byteLength >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
  }
  if (mimeType === 'image/jpeg') {
    return buf.byteLength >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff
  }
  // image/webp: "RIFF" .... "WEBP"
  return (
    buf.byteLength >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  )
}

export function validateExtractBody(body: unknown): ValidExtractBody {
  if (!isPlainObject(body)) {
    throw new ValidationError('invalid_body_type')
  }
  if (Object.hasOwn(body, '__proto__')) {
    throw new ValidationError('unexpected_key:__proto__')
  }

  for (const key of Object.keys(body)) {
    if (!ALLOWED_EXTRACT_KEYS.has(key)) {
      throw new ValidationError(`unexpected_key:${safeKey(key)}`)
    }
  }

  if (typeof body.part !== 'string' || !ALLOWED_PARTS.has(body.part as ExtractPart)) {
    throw new ValidationError('invalid_part')
  }

  if (typeof body.mimeType !== 'string' || !ALLOWED_MIMES.has(body.mimeType as AllowedImageMime)) {
    throw new ValidationError('unsupported_mime_type')
  }

  if (typeof body.data !== 'string' || body.data.trim() === '') {
    throw new ValidationError('invalid_base64')
  }

  const cleaned = body.data.replace(/\s+/g, '')
  if (cleaned.length === 0 || cleaned.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) {
    throw new ValidationError('invalid_base64')
  }

  const approxBytes = Math.floor((cleaned.length * 3) / 4) - (cleaned.endsWith('==') ? 2 : cleaned.endsWith('=') ? 1 : 0)
  if (approxBytes <= 0 || approxBytes > MAX_IMAGE_BYTES) {
    throw new ValidationError('invalid_image_size')
  }

  const buf = Buffer.from(cleaned, 'base64')
  if (buf.byteLength <= 0 || buf.byteLength > MAX_IMAGE_BYTES) {
    throw new ValidationError('invalid_image_size')
  }

  const mimeType = body.mimeType as AllowedImageMime
  if (!matchesMagicBytes(buf, mimeType)) {
    throw new ValidationError('image_magic_mismatch')
  }

  return {
    part: body.part as ExtractPart,
    mimeType,
    data: cleaned,
    byteLength: buf.byteLength,
  }
}
