import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
// Fonts are self-hosted (no request to Google Fonts): IBM Plex Sans (Latin), Plex Mono for values, ranges and units,
// Plex Sans Devanagari for Hindi, and Noto Sans Telugu for Telugu. Only the subsets and weights in use.
import '@fontsource/ibm-plex-sans/latin-400.css'
import '@fontsource/ibm-plex-sans/latin-500.css'
import '@fontsource/ibm-plex-sans/latin-600.css'
import '@fontsource/ibm-plex-sans/latin-700.css'
import '@fontsource/ibm-plex-mono/latin-400.css'
import '@fontsource/ibm-plex-mono/latin-500.css'
import '@fontsource/ibm-plex-sans-devanagari/devanagari-400.css'
import '@fontsource/ibm-plex-sans-devanagari/devanagari-600.css'
import '@fontsource/noto-sans-telugu/telugu-400.css'
import '@fontsource/noto-sans-telugu/telugu-600.css'
import './index.css'

// Routes: "/" is the landing page; "/app" is the tool (zero third-party network calls on load; cloud AI goes only to /api).
// ?spike opens the dev evaluation page (synthetic reports only). It is not part of the production build.
const spike = import.meta.env.DEV && new URLSearchParams(location.search).has('spike')
const isApp = location.pathname.replace(/\/+$/, '') === '/app'
let Page: () => React.ReactNode
if (spike || isApp) {
  document.title = 'ClearReport: read your report'
  // index.html serves both routes; its canonical link names "/", which is wrong for the tool page.
  document.querySelector('link[rel=canonical]')?.setAttribute('href', `${location.origin}/app`)
  Page = spike ? (await import('./Spike')).default : (await import('./Flow')).default
} else {
  Page = (await import('./Landing')).default
}
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Page />
  </StrictMode>,
)
