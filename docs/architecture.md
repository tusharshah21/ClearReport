# ClearReport: architecture overview

**The report explainer you can audit.** ClearReport explains an Indian blood test report in plain language. Identity stays on the device, a rule engine decides every flag, and Gemini only explains.

![ClearReport architecture](architecture.png)

## The flow

1. **On the device (Chrome).** pdf.js reads the report's text layer. Plain code extracts each test, value, unit and the lab's printed range, and removes the name, patient ID, phone and address by position. When the layout is unfamiliar, Chrome's built-in Gemini Nano (Prompt API) reads it on the device and never falls back to the cloud. For photos, the user masks personal details with suggested boxes, and nothing is sent until they approve the exact image.
2. **What leaves the device.** Only an allow-listed JSON payload (`lab_name`, `age_band`, `sex`, `tests[{name, value, unit, lab_range}]`, `lang`) or the masked image the user approved. The "What was sent" panel shows the exact body of every request.
3. **Cloud Run (asia-south1), Node/TypeScript API.**
   - **Gate (zero tokens):** origin check, per-IP rate limit (20 requests per 10 minutes), size caps (64 KB JSON, 5 MB image), and an allow-list validator that rejects unknown keys and phone, email, Aadhaar-like or patient-ID patterns with HTTP 422. Request bodies are never logged.
   - **Rule engine (zero tokens):** deterministic verdicts, each with a `rule_id`, guideline name and version (ADA 2026, WHO 2024, NCEP ATP III) and threshold. It flags when the lab's printed range and a named guideline disagree.
   - **Agent with read-only tools:** Gemini calls `get_verdict`, `compare_lab_vs_guideline` and `get_test_info`. The tool results come from the rule engine and cannot be changed by the model.
   - **Post-check:** any explanation that contradicts a verdict is rejected, retried once, then replaced by a plain template.
4. **Gemini API.** Gemini 4 writes the plain-language explanation and translation from anonymous numbers. Every call goes through one helper that sets `store: false`. Model IDs are pinned through environment variables. The API key lives in Secret Manager, never in the browser.

## Why it is built this way

- **Privacy by architecture, not by policy.** Other report explainers receive the full report and promise to protect it. ClearReport never sends the identity, and the server refuses requests that look like it.
- **The model never decides what is abnormal.** Studies of LLMs reading lab results report fabrications and reference-range errors. Here the rules decide and the model explains, and the post-check enforces it.
- **Lab ranges differ.** The same value can be "normal" at one lab and flagged at another. ClearReport shows the lab's range beside a named guideline so the user knows what to ask their doctor.
- **Cheap and safe to run.** Most of the work costs zero tokens. Cloud Run scales from 0 to 2 instances.

## How to verify

- `npm run privacy-proof` drives the app in a real browser, intercepts every request and checks that no personal details leave the device (27 checks).
- `npm test` covers the rule engine, the 422/429/413/403 responses, the post-check and that no request body reaches the logs.

## Limits

ClearReport explains; it does not give medical advice or identify medical conditions. Photo masking is best-effort and relies on the user's approval. The guideline table is sourced but still needs review by a doctor.
