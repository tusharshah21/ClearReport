# ClearReport

**Demo video:** [Watch it on YouTube (2:53)](https://youtu.be/9BSmEUX1kyw) · **Judging?** Start with the one-page [guide for judges](docs/JUDGES.md).

**Your blood test report, explained in plain English, Hindi or Telugu, with your personal details kept on your device.**

Live demo (Cloud Run, `asia-south1`): https://clearreport-td2y3v55hq-el.a.run.app (the app is at [/app](https://clearreport-td2y3v55hq-el.a.run.app/app); "Try a sample report" opens it with a synthetic report loaded).

## Gemini 4 Sprint

**"The report explainer you can audit."** ClearReport runs a hybrid architecture: the browser parses PDFs, removes identity, and handles unfamiliar layouts with on-device Gemini Nano, while a single Cloud Run service (`asia-south1`) serves the built app and a Node/TypeScript `/api` backend powered by `@google/genai` (API key in Secret Manager, `store: false` on every Gemini call, request bodies never logged). Full design: [docs/architecture.md](docs/architecture.md).

- **Live Cloud Run URL:** https://clearreport-td2y3v55hq-el.a.run.app
- **Try the two-lab demo in 30 seconds:**
  1. Open [Try a sample report](https://clearreport-td2y3v55hq-el.a.run.app/app?sample=demo) (**Specimen Path Labs** — fasting glucose `104 mg/dL`, lab range `70 - 110`). You'll see **Within range** from the lab, **Rule: ADA 2026**, and the **disagreement callout** because `104` is borderline by ADA 2026 (`100-125 mg/dL`).
  2. Click **Try another lab** (or open [demo-lab2](https://clearreport-td2y3v55hq-el.a.run.app/app?sample=demo2), **Crestline Diagnostics** — same patient profile and exact same `104 mg/dL`, lab range `70 - 100`). Now the lab flags it **Above range**, the ADA 2026 verdict stays identical, and there is no disagreement callout.
- **Three live proofs (where to see each):**
  1. **Your name never leaves this device:** Proof strip on `/app` → Review screen allow-list → **"What was sent"** panel showing the exact JSON body (or thumbnail labelled *"the image you approved"*). Server enforces `422` on extra keys or phone/email/Aadhaar-like/patient-ID patterns, `403` Origin check, `413` size caps, and `429` per-IP rate limiting.
  2. **Every flag comes from a cited rule, not the model:** `src/guidelines.ts` runs first with zero tokens; Gemini receives verdicts only via read-only function calling (`get_verdict`, `compare_lab_vs_guideline`, `get_test_info`); a post-check rejects contradictions; every flag displays a **`Rule:`** chip (`ADA 2026`, `NCEP ATP III 2002`, `WHO 2024`, or `Lab printed range (on report)`).
  3. **Every sentence points to a number on your report:** Summary sentences return structured `sentences[{ text, refs }]`. A citation gate drops uncited sentences, and each sentence renders clickable chips that scroll to and highlight the matching report row (preserved across English, Hindi and Telugu).
- **Models & fallback:** `MODEL_MAIN=gemini-4-hydrogen` (`12 s` per-attempt timeout) with instant failover to `MODEL_FALLBACK=gemini-3.5-flash-lite` (no second attempt on main; fallback passes the exact same citation gate and verdict post-check). When both models are busy or unavailable, the app serves the plain deterministic template with citation chips labelled **"Plain explanation (AI busy right now)"** instead of an error screen. The UI and **"What was sent"** panel always name the model that answered.
- **Also included:** Telugu (`Noto Sans Telugu` self-hosted) alongside English and Hindi; **"For your doctor"** single-page print brief (verified values table, lab-vs-guideline disagreements with rule citations, printable question checkboxes); one-question missing-context prompt (e.g. fasting status for ambiguous glucose).
- **How to run `privacy-proof`:**
  ```bash
  npm test            # contrast, parser, 422/429/413/403 guards, tools, post-check, citations, Telugu/Hindi refs
  npm run privacy-proof  # real headless Chrome + local /api server + OCR mask & wire-body checks
  ```
- **Limits:** ClearReport explains; it does not give medical advice. Guideline thresholds and plain-language descriptions are pending review by a doctor. Photo masking is best-effort and relies on user approval. On-device Path 1 requires desktop Chrome with built-in AI for unfamiliar PDF layouts. Upstream Gemini `503` high-demand spikes trigger the backup model or the labelled plain explanation template.

![ClearReport explaining a synthetic report, scrolling down the page: a summary that names the results above and below the lab's range, results grouped by panel, and a callout where the lab's range and a published guideline disagree](docs/screenshots/demo-scroll.gif)

## The problem

People worry about sharing medical data with AI and upload it anyway: in KFF's February 2026 survey, 77% of US adults were concerned about the privacy of medical information given to AI tools, and 41% of those who used AI for health information had uploaded results like test reports ([KFF](https://www.kff.org/public-opinion/kff-tracking-poll-on-health-information-and-trust-use-of-ai-for-health-information-and-advice/)). And the range printed on a report is not a fixed truth: a 2026 preprint across 33,244 Indian diagnostic centres found significant variation in reference ranges ([medRxiv](https://www.medrxiv.org/content/10.64898/2026.06.01.26354654v1)), so "inside the lab's range" and "fine by a published guideline" can disagree.

## What ClearReport does

1. **Keeps your identity on your device.** Personal details are removed on the device before anything is read in the cloud, or you cover them yourself. The cloud only sees an anonymous summary that you approve.
2. **Checks the lab's range against named guidelines.** Plain code (no AI) compares each result with the lab's printed range and with a named, dated guideline (ADA 2026, NCEP ATP III, WHO 2024), and says so when they disagree.

## How it works

You pick one of three paths, and a data trail beside every step shows what happens on the device and what goes to the cloud.

- **Path 1, Private:** a lab PDF is read entirely on the device (a plain-code parser, with on-device Gemini Nano for layouts it does not know). Only anonymous numbers go to `/api/explain` in the cloud, after you approve them.
- **Path 2, Mask it yourself:** for a photo or scan. On-device OCR suggests boxes over your name, ID and phone; you check them, and only the covered image (`image/png`, `image/jpeg`, or `image/webp`) goes to `/api/extract`, after you see and approve it.
- **Path 3, Full report:** marked **Coming soon** and disabled on the live service.

Every value is cross-checked against the PDF's own text ("Verified against your PDF" or "Please check this value"). The range check, guideline callouts (`Rule:` chips) and findings summary are plain code, so they are the same whatever the model writes.

## System design

ClearReport runs a hybrid browser + Cloud Run architecture with no database and no request storage: PDF parsing, identity removal, OCR masking and unfamiliar-layout extraction happen in the browser tab, while one stateless Node/TypeScript service on Google Cloud Run (`asia-south1`) serves the built app, enforces the wire allow-list, runs the deterministic rule engine first, and calls Gemini via `@google/genai` with `store: false`.

```mermaid
flowchart TB
  subgraph Browser["Browser tab: React + TypeScript"]
    UI["Flow UI: proof strip, review screen, What was sent panel, data trail"]
    PDF["pdf.js: text layer and page images"]
    PARSE["Plain-code parser, identity removal, cross-check against PDF text"]
    OCR["Tesseract OCR and label rules: suggested mask boxes"]
    NANO["On-device Gemini Nano (Chrome Prompt API): unfamiliar rows, PII scan, test meanings"]
    ALLOW["Allow-list payload or user-approved masked image"]
  end
  subgraph CloudRun["Google Cloud Run (asia-south1) · Node/TypeScript /api"]
    GATE["Wire gate: Origin (403), rate limit 20/10m (429), size caps (413), allow-list + PII regex (422)"]
    RULES["Plain-code rule engine (src/guidelines.ts, zero tokens) + read-only tools"]
    POST["Citation gate + verdict contradiction post-check"]
  end
  GEMINI["Gemini API (@google/genai, store: false): gemini-4-hydrogen -> gemini-3.5-flash-lite"]
  UI --> PDF --> PARSE
  UI --> OCR
  PARSE -->|"unreadable rows only"| NANO
  PARSE --> ALLOW
  ALLOW -->|"after user approves"| GATE
  OCR -->|"masked image user approved"| GATE
  GATE --> RULES --> GEMINI --> POST --> UI
```

| Part | Where | Role |
| --- | --- | --- |
| Reading and parsing | the browser | pdf.js, the plain-code parser, OCR and on-device Gemini Nano turn a report into rows; personal details are dropped here |
| Trust and checks | browser + server | each value is verified against the PDF text; `src/guidelines.ts` computes every verdict and `Rule:` citation with zero tokens |
| Privacy boundary | browser + `/api` | `"What was sent"` shows the exact wire payload; `server/validate.ts` rejects extra keys or phone/email/Aadhaar-like/patient-ID strings (`422`) |
| Explanation | `/api` + Gemini (`@google/genai`) | `gemini-4-hydrogen` (`12 s` timeout, instant failover to `gemini-3.5-flash-lite`, `store: false`) explains in English, Hindi or Telugu via read-only tools |
| Platform | Google Cloud Run (`asia-south1`) | Secret Manager (`gemini-api-key`), `--min-instances=0 --max-instances=2`, zero database, zero request body logging |

## Every AI call and its boundary

| Where | What it does | What data it sees | Code |
| --- | --- | --- | --- |
| On-device (`LanguageModel` / Prompt API) | Path 1: reads result rows the plain-code parser could not read, with neighbouring lines | Blocks of lines from the PDF text around those rows, with identity lines already dropped | [src/extract.ts](src/extract.ts) |
| On-device (`LanguageModel` / Prompt API) | Path 2, optional "Look for more personal details": finds names, IDs and phone numbers in OCR text so they can be boxed | The page's OCR text, which never leaves the device | [src/extract.ts](src/extract.ts) |
| On-device first, `/api/meaning` fallback | "What does this test mean?" | The test's name only, never a value | [src/explain.ts](src/explain.ts), [server/routes.ts](server/routes.ts) |
| Cloud (`POST /api/extract`) | Path 2: reads the results from the covered image | Only `{ part, mimeType, data }` for the exact masked image the user approved (<= 5 MB `png`/`jpeg`/`webp`) | [server/routes.ts](server/routes.ts), [server/validate.ts](server/validate.ts) |
| Cloud (`POST /api/explain`) | Writes the cited explanation (`sentences[{ text, refs }]`) and Hindi or Telugu translation | Strictly `{ lab_name, age_band, sex, tests[{ name, value, unit, lab_range }], lang }`; verdicts fetched via read-only tools | [server/routes.ts](server/routes.ts), [src/tools.ts](src/tools.ts) |

Path 1 never falls back to the cloud for reading the PDF: if the device cannot run the on-device model on an unfamiliar layout, the app says so and offers Path 2. On `/api/explain`, `gemini-4-hydrogen` runs with a `12 s` timeout and switches straight to `gemini-3.5-flash-lite` on timeout or `503`; if both models are busy, ClearReport serves the plain deterministic explanation with citation chips (`Plain explanation (AI busy right now)`).

**Design principle:** plain code where rules must be auditable, on-device AI where data is private, cloud AI (`store: false`) only after user approval.

## Results

- **Synthetic reports:** 100% of values, units, ranges and flags read across clean images and phone photos, plus two-lab comparison (`demo.pdf` vs `demo-lab2.pdf`).
- **Dr Lal PathLabs public sample PDFs:** Path 1 reads them on the device with the plain-code parser, 32 of 32 and 54 of 54 rows, with no model call.
- **Unfamiliar layouts:** on a layout the parser has never seen (`demo-unfamiliar.pdf`), Gemini Nano on the device returned all 10 results in one call, and every row verifies against the PDF text.
- **Automated privacy & rule verification:** `npm test` verifies contrast, parser, 422/429/413/403 guards, read-only tools, verdict contradiction post-check, citation gate, and Hindi/Telugu citation preservation. `npm run privacy-proof` runs 27 end-to-end browser + OCR + wire-body checks.

## Limitations

- ClearReport explains; it does not give medical advice. Guideline thresholds and plain-language descriptions are pending review by a doctor, and cover 7 tests; every other test uses the lab's printed range only.
- Path 1 needs desktop Chrome with built-in AI only for unfamiliar PDF layouts (known layouts use plain code); photos and scans go through Path 2.
- Accuracy was measured on 2 real sample reports from one lab chain and on synthetic reports. Adult ranges only.

## Try it

Open https://clearreport-td2y3v55hq-el.a.run.app and click **Try a sample report** (`demo.pdf`) or **Try another lab** (`demo-lab2.pdf`). More synthetic reports are in [test-data/reports](test-data/reports): `demo-unfamiliar.pdf` (a layout the parser does not know), `r6-photo.jpg` (a phone photo) and `r2.png`.

**To use Path 1 on-device AI for unfamiliar layouts** you need desktop Chrome 139 or newer with 16 GB of RAM or a graphics card with more than 4 GB of memory. Set `chrome://flags/#prompt-api-for-gemini-nano` and `chrome://flags/#optimization-guide-on-device-model` to Enabled, restart Chrome, and check `chrome://on-device-internals` for the model status.

## Run locally

Needs Node.js 22+ and a Gemini API key (`GEMINI_API_KEY` in environment for the local `/api` server, or `PRIVACY_PROOF_STUB=1` for offline deterministic testing).

```bash
cp .env.example .env      # optional: configure GEMINI_API_KEY, MODEL_MAIN, MODEL_FALLBACK, APP_ORIGIN
npm install
npm run build             # build client bundle into dist/ and run check-dist
npm run build:server      # build Node/TypeScript /api + static server into dist-server/
npm start                 # serve dist/ + /api on http://localhost:8080
npm test                  # contrast, parser, server guards, tools, post-check, citations, translations
npm run privacy-proof     # 27 browser + OCR + wire-body privacy checks
```

## Built during the submission period

All of it, from scratch, starting 21 November 2026: the three paths, the on-device PDF reader and parser, the masking tool, identity removal, the PDF cross-check, the guideline range check, the explanation screen with Hindi, the data trail, and the test and evaluation harness.

## License

[Apache-2.0](LICENSE)
