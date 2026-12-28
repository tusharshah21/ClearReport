import {
  FunctionCallingConfigMode,
  GoogleGenAI,
  type ContentListUnion,
  type FunctionCall,
  type GenerateContentConfig,
  type GenerateContentResponse,
} from '@google/genai'

export type GeminiModels = {
  main: string
  fallback: string
}

export type GeminiClientLike = {
  models: {
    generateContent: GoogleGenAI['models']['generateContent']
  }
}

export type CallGeminiParams = {
  model?: string
  contents: ContentListUnion
  config?: Omit<GenerateContentConfig, 'store'>
  timeoutMs?: number
}

let cachedClient: GoogleGenAI | null = null

function getClient(): GoogleGenAI {
  if (cachedClient) return cachedClient
  const apiKey = process.env.GEMINI_API_KEY?.trim()
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY environment variable is not configured')
  }
  cachedClient = new GoogleGenAI({ apiKey })
  return cachedClient
}

export const DEFAULT_TIMEOUT_MS = 12_000

export function getModels(): GeminiModels {
  return {
    main: process.env.MODEL_MAIN?.trim() || 'gemini-4-hydrogen',
    fallback: process.env.MODEL_FALLBACK?.trim() || 'gemini-3.5-flash-lite',
  }
}

function extractTextParts(contents: ContentListUnion): string[] {
  if (typeof contents === 'string') return [contents]
  if (Array.isArray(contents)) {
    return contents.flatMap((item) => {
      if (typeof item === 'string') return [item]
      if (item && typeof item === 'object') {
        if ('text' in item && typeof item.text === 'string') return [item.text]
        if ('parts' in item && Array.isArray(item.parts)) {
          return item.parts.flatMap((p) => (p && typeof p === 'object' && 'text' in p && typeof p.text === 'string' ? [p.text] : []))
        }
      }
      return []
    })
  }
  if (contents && typeof contents === 'object') {
    if ('text' in contents && typeof contents.text === 'string') return [contents.text]
    if ('parts' in contents && Array.isArray(contents.parts)) {
      return contents.parts.flatMap((p) => (p && typeof p === 'object' && 'text' in p && typeof p.text === 'string' ? [p.text] : []))
    }
  }
  return []
}

type StubVerdictItem = {
  test_id?: string
  test?: string
  value?: string
  lab_verdict?: 'normal' | 'high' | 'low' | 'no range' | null
  disagrees?: boolean
}

function extractFunctionVerdicts(contents: ContentListUnion): StubVerdictItem[] {
  if (!Array.isArray(contents)) return []
  const out: StubVerdictItem[] = []
  for (const item of contents) {
    if (!item || typeof item !== 'object' || !('parts' in item) || !Array.isArray(item.parts)) continue
    for (const part of item.parts) {
      if (!part || typeof part !== 'object' || !('functionResponse' in part) || !part.functionResponse) continue
      const fnResp = part.functionResponse as { name?: string; response?: Record<string, unknown> }
      if (fnResp.name !== 'get_verdict' || !fnResp.response) continue
      if (Array.isArray(fnResp.response.verdicts)) {
        out.push(...(fnResp.response.verdicts as StubVerdictItem[]))
      } else if (fnResp.response.verdict && typeof fnResp.response.verdict === 'object') {
        out.push(fnResp.response.verdict as StubVerdictItem)
      }
    }
  }
  return out
}

function buildPrivacyProofStub(contents: ContentListUnion, config: GenerateContentConfig): GenerateContentResponse {
  // Turn 1 of function calling: request verdicts, guideline comparisons, and test info via read-only tools.
  if (config.toolConfig?.functionCallingConfig?.mode === FunctionCallingConfigMode.ANY) {
    const functionCalls: FunctionCall[] = [
      { id: 'stub-call-1', name: 'get_verdict', args: { test_name: '*' } },
      { id: 'stub-call-2', name: 'compare_lab_vs_guideline', args: { test_name: '*' } },
      { id: 'stub-call-3', name: 'get_test_info', args: { test_name: '*' } },
    ]
    return {
      text: '',
      functionCalls,
      candidates: [
        {
          content: {
            role: 'model',
            parts: functionCalls.map((fc) => ({ functionCall: fc })),
          },
        },
      ],
    } as unknown as GenerateContentResponse
  }

  const schema = (config.responseJsonSchema ?? {}) as { properties?: Record<string, unknown> }
  const props = schema.properties ?? {}
  const texts = extractTextParts(contents)
  const joinedPrompt = texts.join('\n')

  let text = '{}'

  if ('answer' in props) {
    text = JSON.stringify({
      answer: 'Measures levels in a blood sample and helps your doctor understand overall health.',
    })
  } else if ('text' in props && !('sentences' in props) && !('summary' in props)) {
    const src = texts.at(-1) ?? ''
    const nums = src.match(/\d+(?:[.,]\d+)?/g) ?? []
    text = JSON.stringify({
      text: (joinedPrompt.includes('Telugu')
        ? `ఈ పరీక్ష ఫలితం ${nums.join(' ')} సరళమైన తెలుగులో చూపబడింది.`
        : `यह जाँच परिणाम ${nums.join(' ')} को सरल हिंदी में दर्शाती है।`
      ).replace(/\s+/g, ' ').trim(),
    })
  } else if (('sentences' in props || 'summary' in props) && 'questions' in props) {
    if (joinedPrompt.includes('Devanagari') || joinedPrompt.includes('Telugu')) {
      const isTelugu = joinedPrompt.includes('Telugu')
      const rawPayload = texts.at(-1) ?? '{}'
      let parsed: Record<string, unknown> = {}
      try {
        parsed = JSON.parse(rawPayload) as Record<string, unknown>
      } catch {
        parsed = {}
      }
      const enSentences = Array.isArray(parsed.sentences)
        ? (parsed.sentences as { text?: string; refs?: string[] }[])
        : []
      const enTests = Array.isArray(parsed.tests) ? (parsed.tests as { name?: string }[]) : []
      const enQuestions = Array.isArray(parsed.questions) ? (parsed.questions as string[]) : []
      text = JSON.stringify({
        sentences: enSentences.map((s) => {
          const nums = (s.text ?? '').match(/\d+(?:[.,]\d+)?/g) ?? []
          return {
            text: (isTelugu
              ? `మీ రిపోర్ట్‌లోని ఈ ఫలితం ${nums.join(' ')} మీ ల్యాబ్ పరిధితో చూపబడింది.`
              : `आपकी रिपोर्ट का यह परिणाम ${nums.join(' ')} आपकी प्रयोगशाला की सीमा के साथ दिखाया गया है।`
            )
              .replace(/\s+/g, ' ')
              .trim(),
            refs: Array.isArray(s.refs) ? s.refs : ['t0'],
          }
        }),
        tests: enTests.map((t) => ({
          name: String(t.name ?? ''),
          explanation: isTelugu
            ? `${String(t.name ?? '')} ఫలితం మీ ల్యాబ్ పరిధితో కింద చూపబడింది.`
            : `${String(t.name ?? '')} का परिणाम आपकी प्रयोगशाला की सीमा के साथ नीचे दिखाया गया है।`,
        })),
        questions: enQuestions.map((q) => {
          const nums = q.match(/\d+(?:[.,]\d+)?/g) ?? []
          return (isTelugu
            ? `నా ${nums.join(' ')} ఫలితం గురించి నేను ఏమి తెలుసుకోవాలి?`
            : `मेरा ${nums.join(' ')} परिणाम मेरे लिए क्या मायने रखता है?`
          ).replace(/\s+/g, ' ').trim()
        }),
      })
    } else {
      const jsonReportStr = texts.find((s) => s.trim().startsWith('{') && s.includes('"tests"')) ?? '{}'
      let parsed: Record<string, unknown> = {}
      try {
        parsed = JSON.parse(jsonReportStr) as Record<string, unknown>
      } catch {
        parsed = {}
      }
      const inTests = Array.isArray(parsed.tests)
        ? (parsed.tests as { id?: string; name?: string; value?: number | null; unit?: string | null }[])
        : []
      const verdicts = extractFunctionVerdicts(contents)

      const highItems = verdicts.filter((v) => v.lab_verdict === 'high')
      const lowItems = verdicts.filter((v) => v.lab_verdict === 'low')
      const splitItems = verdicts.filter((v) => v.disagrees)

      const sentences: { text: string; refs: string[] }[] = []
      if (highItems.length > 0) {
        sentences.push({
          text: `Above your lab's range: ${highItems.map((v) => v.test).join(', ')}.`,
          refs: highItems.map((v, idx) => v.test_id ?? `t${idx}`),
        })
      }
      if (lowItems.length > 0) {
        sentences.push({
          text: `Below your lab's range: ${lowItems.map((v) => v.test).join(', ')}.`,
          refs: lowItems.map((v, idx) => v.test_id ?? `t${idx}`),
        })
      }
      if (highItems.length === 0 && lowItems.length === 0 && inTests.length > 0) {
        sentences.push({
          text: "Every result with a printed range is inside your lab's range.",
          refs: inTests.map((t, idx) => t.id ?? `t${idx}`),
        })
      }
      if (splitItems.length > 0) {
        sentences.push({
          text: `Your lab's range and a published guideline differ for ${splitItems.map((v) => v.test).join(', ')}.`,
          refs: splitItems.map((v, idx) => v.test_id ?? `t${idx}`),
        })
      }

      const orderedForQuestions = [
        ...inTests.filter((_, i) => verdicts[i]?.disagrees),
        ...inTests.filter((_, i) => !verdicts[i]?.disagrees && (verdicts[i]?.lab_verdict === 'high' || verdicts[i]?.lab_verdict === 'low')),
        ...inTests.filter((_, i) => !verdicts[i]?.disagrees && verdicts[i]?.lab_verdict !== 'high' && verdicts[i]?.lab_verdict !== 'low'),
      ]

      const questions = orderedForQuestions
        .filter((t) => t.value !== null && t.value !== undefined)
        .slice(0, 3)
        .map((t) => `My ${String(t.name)} result is ${String(t.value)}${t.unit ? ` ${t.unit}` : ''}. How should we read this result?`)
      while (questions.length < 3) {
        const fallbackName = String(inTests[0]?.name ?? 'Hemoglobin')
        const fallbackVal = inTests[0]?.value ?? 13
        questions.push(`My ${fallbackName} result is ${String(fallbackVal)}. Should we check this again later?`)
      }

      text = JSON.stringify({
        sentences,
        tests: inTests.map((t, i) => {
          const lv = verdicts[i]?.lab_verdict
          const whereClause =
            lv === 'high'
              ? "above your lab's range"
              : lv === 'low'
                ? "below your lab's range"
                : lv === 'normal'
                  ? "within your lab's range"
                  : 'shown with no printed lab range'
          return {
            name: String(t.name ?? ''),
            explanation: `${String(t.name ?? '')} measures a blood marker, and your result${t.value !== null && t.value !== undefined ? ` of ${String(t.value)}${t.unit ? ` ${t.unit}` : ''}` : ''} is ${whereClause}.`,
          }
        }),
        questions,
      })
    }
  } else if ('pii' in props && 'tests' in props) {
    text = JSON.stringify({
      lab_name: 'Specimen Path Labs',
      pii: {
        patient_name: null,
        age: '45',
        sex: 'Female',
        patient_id: null,
        phone: null,
        doctor_name: null,
      },
      tests: [
        {
          name: 'Hemoglobin',
          value: 13.4,
          unit: 'g/dL',
          ref_low: 12,
          ref_high: 15,
          ref_text: '12.0 - 15.0',
          printed_flag: null,
          legible: true,
        },
      ],
    })
  } else if ('pii' in props) {
    text = JSON.stringify({
      lab_name: 'Specimen Path Labs',
      pii: {
        patient_name: null,
        age: '45',
        sex: 'Female',
        patient_id: null,
        phone: null,
        doctor_name: null,
      },
    })
  } else if ('tests' in props) {
    text = JSON.stringify({
      tests: [
        {
          name: 'Hemoglobin',
          value: 13.4,
          unit: 'g/dL',
          ref_low: 12,
          ref_high: 15,
          ref_text: '12.0 - 15.0',
          printed_flag: null,
          legible: true,
        },
      ],
    })
  }

  return {
    text,
    candidates: [{ content: { role: 'model', parts: [{ text }] } }],
  } as unknown as GenerateContentResponse
}

export async function callGemini(
  params: CallGeminiParams,
  clientOverride?: GeminiClientLike,
): Promise<GenerateContentResponse> {
  const model = params.model || getModels().main
  const timeoutMs = params.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const controller = new AbortController()
  const config: GenerateContentConfig = {
    ...params.config,
    abortSignal: controller.signal,
    httpOptions: {
      ...params.config?.httpOptions,
      timeout: timeoutMs,
    },
    store: false,
  }
  if (!clientOverride && process.env.FORCE_BUSY_FALLBACK === '1') {
    throw new Error('[503] Model busy (forced via FORCE_BUSY_FALLBACK)')
  }
  if (!clientOverride && process.env.PRIVACY_PROOF_STUB === '1') {
    return buildPrivacyProofStub(params.contents, config)
  }
  const client = clientOverride ?? getClient()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      client.models.generateContent({
        model,
        contents: params.contents,
        config,
      }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort()
          reject(new Error(`[504] Gemini request timed out after ${timeoutMs}ms`))
        }, timeoutMs)
      }),
    ])
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error(`[504] Gemini request timed out after ${timeoutMs}ms`)
    }
    throw err
  } finally {
    if (timer) clearTimeout(timer)
  }
}
