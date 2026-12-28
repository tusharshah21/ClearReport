// Runtime Firebase client SDK calls are removed: all cloud AI requests go through the same-origin /api server,
// and on-device AI uses Chrome's built-in window.LanguageModel API directly. Zero requests go to *.googleapis.com.
export const firebaseConfigured = false

export type Status = { auth: 'ok' | string; appCheck: 'ok' | string }
export async function startSession(): Promise<Status> {
  return { auth: 'disabled', appCheck: 'disabled' }
}
