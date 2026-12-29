# ClearReport: a quick guide for judges

ClearReport explains a blood test report in plain English, Hindi or Telugu while keeping the patient's identity on their own device. Everything below uses synthetic reports only.

Demo video (2:53): https://youtu.be/9BSmEUX1kyw

## What to click first

1. Open https://clearreport-td2y3v55hq-el.a.run.app and click **Try a sample report** (or open [/app?sample=demo](https://clearreport-td2y3v55hq-el.a.run.app/app?sample=demo)). The app opens with a synthetic report (**Specimen Path Labs**, fasting glucose `104 mg/dL`, lab range `70 - 110`) already loaded.
2. Confirm you are 18 or older, inspect the three-line **Proof strip** on `/app`, then click **Read it privately** -> **Approve and send these numbers**.
3. Check the **"What was sent"** panel (exact wire JSON + model attribution), click any summary citation chip to highlight its report row, check the **`Rule:`** chips (`ADA 2026`, `NCEP ATP III 2002`, `Lab printed range (on report)`), switch to **हिन्दी** or **తెలుగు**, and open **For your doctor**.
4. Click **Try another lab** in the sample banner ([/app?sample=demo2](https://clearreport-td2y3v55hq-el.a.run.app/app?sample=demo2), **Crestline Diagnostics**, glucose `104 mg/dL`, lab range `70 - 100`) to see the lab flag flip to **Above range** while the **ADA 2026** rule verdict stays identical and the disagreement callout disappears.

## Sample reports

- Lab 1 sample: "Try a sample report" (served from `/samples/demo.pdf`, glucose range `70 - 110`).
- Lab 2 sample: "Try another lab" (served from `/samples/demo-lab2.pdf`, glucose range `70 - 100`).
- A layout the plain-code parser has never seen, read by on-device AI: [demo-unfamiliar.pdf](../test-data/reports/demo-unfamiliar.pdf).
- More synthetic reports in [test-data/reports](../test-data/reports): `r2.png` (a lab range that disagrees with a guideline), `r6-photo.jpg` (a phone photo), `p1.pdf` to `p3.pdf` (text PDFs).

## How to enable on-device AI (Path 1)

Desktop Chrome 139 or newer, with 16 GB of RAM or a graphics card with more than 4 GB of memory, and free disk space for the model.

1. Open `chrome://flags/#prompt-api-for-gemini-nano` and set it to Enabled.
2. Open `chrome://flags/#optimization-guide-on-device-model` and set it to Enabled.
3. Restart Chrome, then open `chrome://on-device-internals` to check that the model is ready.

Without it, known lab layouts are still read on the device by plain code; only unfamiliar layouts need the on-device model.

## What each path shows

- **Path 1, read on this device.** A text PDF is read in the browser (plain code, or Gemini Nano for an unfamiliar layout). Every value is checked against the PDF text, your name and IDs are removed, and only allow-listed anonymous numbers (`lab_name`, `age_band`, `sex`, `tests[{name, value, unit, lab_range}]`, `lang`) are sent to `/api/explain` on Cloud Run after you approve them.
- **Path 2, mask it yourself.** For a scan or photo. Suggested boxes over names, IDs and phone numbers are found on the device; you adjust them, they are burned in as solid black, and you see and approve the exact masked image before it is sent to `/api/extract`.
- **Path 3, full report.** Marked **Coming soon** on this build; unmasked reports are not sent.

After reading, the deterministic engine (`src/guidelines.ts`) runs first with zero tokens, Gemini (`gemini-4-hydrogen`, instant failover to `gemini-3.5-flash-lite`, `store: false`) explains via read-only function calling, and post-checks verify citations and verdict consistency.

## Known limits

- ClearReport explains; it does not give medical advice. Always discuss results with a doctor.
- **Path 3** ("Send the full report") is marked **Coming soon** and disabled on the live service.
- Guideline thresholds and plain-language test descriptions are pending review by a doctor, and cover 7 tests; every other test uses the lab's printed range only. Adult ranges only.
- Accuracy was measured on 2 real public sample reports from one lab chain and on synthetic reports; other labs' layouts may differ.
- A PDF with more than 10 pages of results is refused with a message asking for only the results pages (pages without results, such as terms or method notes, do not count).
