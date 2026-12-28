// Synchronous in-code configuration defaults. Zero remote network calls are made on page load.
export const DEFAULTS = {
  cloud_model: 'gemini-4-hydrogen',
  cloud_model_fallback: 'gemini-3.5-flash-lite',
  prompt_version: 'v10',
  hindi_enabled: true,
  path3_enabled: false,
}
export type Config = { model: string; fallback: string | null; promptVersion: string; hindi: boolean; path3: boolean }

const current: Config = {
  model: DEFAULTS.cloud_model,
  fallback: DEFAULTS.cloud_model_fallback || null,
  promptVersion: DEFAULTS.prompt_version,
  hindi: DEFAULTS.hindi_enabled,
  path3: DEFAULTS.path3_enabled,
}

export const config = (): Config => current

export async function loadConfig(): Promise<Config> {
  return current
}
