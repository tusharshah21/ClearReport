// Standalone post-auth verification script: reads gemini-api-key from Secret Manager into memory only,
// lists available Gemini models via @google/genai, and checks whether pinned models are available.
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { GoogleGenAI } from '@google/genai'

const PROJECT_ID = 'clearreport-717f3'
const SECRET_NAME = 'gemini-api-key'
const TARGET_MODELS = ['gemini-4-hydrogen', 'gemini-4-neon'] as const

function resolveGcloud(): string {
  const candidates: string[] = []
  if (process.platform === 'win32') {
    for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
      if (!dir) continue
      candidates.push(path.join(dir, 'gcloud.cmd'), path.join(dir, 'gcloud.exe'))
    }
    for (const root of [process.env.LOCALAPPDATA, process.env.ProgramFiles, process.env['ProgramFiles(x86)']]) {
      if (root) {
        candidates.push(path.join(root, 'Google', 'Cloud SDK', 'google-cloud-sdk', 'bin', 'gcloud.cmd'))
      }
    }
  } else {
    for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
      if (dir) candidates.push(path.join(dir, 'gcloud'))
    }
    candidates.push('/usr/bin/gcloud', '/usr/local/bin/gcloud')
  }

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  throw new Error(
    'gcloud CLI was not found on PATH or standard Google Cloud SDK locations. Install Google Cloud SDK and run `gcloud auth login` first.',
  )
}

function runGcloudSecretAccess(gcloudPath: string): string {
  const args = [
    'secrets',
    'versions',
    'access',
    'latest',
    `--secret=${SECRET_NAME}`,
    `--project=${PROJECT_ID}`,
    '--quiet',
  ]

  try {
    let output: string
    if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(gcloudPath)) {
      const comspec = process.env.ComSpec || 'cmd.exe'
      output = execFileSync(comspec, ['/d', '/s', '/c', `""${gcloudPath}" ${args.join(' ')}"`], {
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsVerbatimArguments: true,
      })
    } else {
      output = execFileSync(gcloudPath, args, {
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    }
    const secret = output.trim()
    if (!secret) {
      throw new Error(`Secret "${SECRET_NAME}" in project "${PROJECT_ID}" returned empty output.`)
    }
    return secret
  } catch (err) {
    const stderr =
      err && typeof err === 'object' && 'stderr' in err && err.stderr
        ? String(err.stderr).trim()
        : err instanceof Error
          ? err.message
          : 'unknown error'
    throw new Error(
      `Failed to read secret "${SECRET_NAME}" from project "${PROJECT_ID}". Ensure \`gcloud auth login\` and Secret Manager access are configured.\n${stderr}`,
    )
  }
}

async function main(): Promise<void> {
  const gcloudPath = resolveGcloud()
  console.info(`Using gcloud: ${gcloudPath}`)
  console.info(`Reading secret "${SECRET_NAME}" from project "${PROJECT_ID}" into memory...`)

  const apiKey = runGcloudSecretAccess(gcloudPath)
  const ai = new GoogleGenAI({ apiKey })

  const geminiModels: string[] = []
  const pager = await ai.models.list()
  for await (const model of pager) {
    const rawName = model.name ?? ''
    if (rawName.toLowerCase().includes('gemini')) {
      geminiModels.push(rawName)
    }
  }

  geminiModels.sort()
  console.info(`Found ${geminiModels.length} Gemini model(s):`)
  for (const name of geminiModels) {
    console.info(`  - ${name}`)
  }

  const normalizedSet = new Set(geminiModels.map((n) => n.replace(/^models\//, '')))
  console.info('\nPinned model availability:')
  for (const target of TARGET_MODELS) {
    const available = normalizedSet.has(target)
    console.info(`  ${target}: ${available ? 'AVAILABLE' : 'NOT AVAILABLE'}`)
  }
}

await main()
