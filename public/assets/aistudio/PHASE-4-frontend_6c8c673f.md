# PHASE 4: Frontend: the new interface

> You are a coding agent. The whole project brief is included below, so you need nothing else.
> Do ONLY this phase, then stop and send the report. Do not start the next phase.

## Goal
The approved interface, wired to the shared core and `/api/v2/export`. Visual reference: the owner approved a
static HTML preview with the layout below; follow this description.

## Steps
1. Add `src/next/`: `NextApp.tsx`, `DocumentPreview.tsx`, `SafeHtml.tsx`, `api.ts`, `next.css`.
   Change `src/main.tsx` to render `NextApp` by default; the old `App` loads only at `?legacy=1` (dynamic import).
2. Layout and behaviour exactly as in the brief. Details:
   - State: `raw`, `model`, `formattedRaw`. Status = "Nothing formatted yet" (empty), "Not formatted yet"
     (raw differs from what was formatted or never formatted), "Formatted".
   - **Format button** calls `formatDocument(raw)` once. Export is disabled until a model exists. Export uses
     the model's markdown (the same thing the preview shows), even if the user typed afterwards.
   - `DocumentPreview`: paginate `renderDocumentBlocks()` into A4 sheets (794 x 1123 CSS px, 96 px padding) by
     measuring blocks in an off-screen stage with the SAME `documentCss()`. A block taller than a page may
     overflow its sheet (never clip text). Scale sheets to the pane width (ResizeObserver, min 0.3).
     Each sheet shows "Page X of Y" bottom right from the spec. Show `model.warnings` under the document.
   - Export menu (docx / pdf / md): POST `{ markdown, title, format }` to `/api/v2/export`, download the blob
     using the Content-Disposition filename, show a clear error toast on failure (429 has its own message).
   - Load file: extensions `.txt .text .md .markdown .tex` only, at most 2 MB, reject files with NUL bytes,
     read with `File.text()`, put the text in the editor, then the user presses Format. Never eval.
   - Theme Light/Dark/System via `data-theme` on `<html>`; only the theme is saved in localStorage
     (try/catch). Dark palette and blue accent as in the brief.
   - Mobile <= 760px: tabs Notes / Document; Format switches to Document. Textarea font 16px (no iOS zoom).
   - No AI Polish, model selector, skills modal, diff tab or any option toggle.
3. `SafeHtml.tsx` is the ONLY file allowed to use `dangerouslySetInnerHTML`, and only for output of
   `renderDocumentBlocks()`.
4. Rewrite `index.html`: no inline scripts, no Google Fonts or other remote origins (system font stack),
   theme-color #2563EB. Move service worker registration into `main.tsx` (production only). The existing
   service worker already skips `/api`.

## Tests to add (real browser against the built server; playwright-core)
Format flow and status text; typing keeps the old preview; XSS payloads do not execute and leave no
`script/img/svg/iframe/onerror` elements in the sheet; Load file rejection rules; all three exports download
files with the right extension; Light/Dark persist; mobile: Format switches tab and the sheet fits 390 px width
with no sideways scroll; no console errors; no CSP violations.

## Done when
Tests pass in a real browser. Next line: `Read CLAUDE.md. Do Phase 5.`


---

# Brief (applies to this phase)


## What we are building
FormatAI turns raw academic notes / LaTeX into a formatted document. Target flow:

    raw notes -> Format ONCE -> one shared DocumentModel -> Preview, DOCX, PDF, MD
                                  (all four are rendered from the SAME model and the SAME style spec)

The owner's requirement: **preview and export files must be the same.** Every phase serves that.

## Fixed decisions (do not reopen, do not "improve")
- Export formats: **docx, pdf, md only.** Drop tex and txt.
- DOCX engine: the `docx` library (already in package.json).
- PDF engine: **headless Chromium** (`playwright-core`) printing the SAME HTML + CSS the preview uses.
  Do NOT use LibreOffice (it cannot render heavy math), jsPDF, html2canvas, or pdfkit for output.
- Math: LaTeX is the single source. KaTeX for preview/PDF. ONE LaTeX->OMML converter for DOCX.
- All visual values live in ONE file: `DocumentStyleSpec` (no customization UI anywhere):
  - Fonts: body/heading Times New Roman, Bangla Kalpurush, code Consolas, math Cambria Math
  - Size 12pt, line spacing 2, **first-line indent 0** (owner changed it from 0.5 inch), paper A4, margins 1 inch
  - Colors: "Classic" (headings black, accent dark gray, table header light gray, muted medium gray)
  - Table zebra rows off. Page number "Page X of Y", bottom right, starts at 1. Header and footer text off.
  - Equations mode: Word only.
  - PROVISIONAL (not in the owner's report, mark them as such, ask the owner to confirm): heading sizes
    and spacing, list indent and bullets, table borders/cell padding, space around display equations.
  - Open question for the owner: the report says "hide header/footer on page 1" but its sample shows
    "Page 1 of 2". Default: show the page number on page 1 too. Make it one boolean in the spec.
- Appearance modes: Light / Dark / System. Light accent = standard blue #2563EB. Dark palette: background
  #0C1017, card #141A25, text #E7EBF3, accent blue #2563EB (owner rejected pink-red).
- **AI is PAUSED.** No AI calls, no API keys, no AI buttons in the new flow. AI routes return 404 unless
  `AI_ENABLED=true`.
- UI (approved design): top bar (logo, document title, Light/Dark/System, Export menu docx/pdf/md);
  two panes: Source notes (Load file, Load sample, Clear, **Format button**, status "Formatted" /
  "Not formatted yet") and Document (A4 pages, "Page X of Y"). Mobile <= 760px: two tabs Notes / Document.
  No customization controls, no Split/Editor/Document switch.
- Typing only marks "Not formatted yet". Pressing Format runs formatDocument(raw) ONCE and stores the model.
  Preview and Export read ONLY that model, never the raw text.

## What exists today (verified by reading the repo)
- Parser: `src/shared/markdown/ast.ts` (`parseMarkdown`: unified + remark-parse + gfm + math). Keep.
- `src/shared/documentModel.ts` (874 lines) states "Format Once -> Render Everywhere" but **nothing imports it**.
- Preview: `src/components/FormattedPreview.tsx` (1422 lines) + `astPreviewRenderer.tsx` (1152). The default
  renderer is the "legacy" one; the AST renderer is optional.
- DOCX: `src/server/docx/astToDocx.ts` and `src/server/docxService.ts` (1232). Two paths with hard-coded sizes,
  colors (default accent navy 1A365D) and spacing. `parseLatexToDocxMath` and `parseInlineRunsAndMath` are
  exported from docxService.ts and are the LaTeX->OMML code. `src/skills/mathPipeline.ts` and a
  `pandoc-math-docx` skill are a second math path: pick ONE.
- PDF: `src/utils/pdfGenerator.ts` (1108 lines, jsPDF + html2canvas, three modes), `src/utils/pdfExport.ts`,
  and `generatePdfBuffer` (pdfkit) in `src/server/exportService.ts`. Up to four different PDF paths.
- Export route: `src/server/routes/export.ts` (`handleExport`, POST /api/export). It accepts font, accent,
  aiConfig, userProviders; falls back to AI cleaning when no cleanedMarkdown is sent; keeps an in-memory
  LRU cache of up to 50 MB of user documents. Mounted in `server.backend.ts` (`app.use(exportRouter)`).
- Cleaning exists TWICE: `src/utils/cleaner.ts` (client, `cleanClientSideNotebookLM`) and
  `src/server/services/cleanService.ts` (server).
- **`cleaner.ts` is overfitted to one document (STT251).** The blocks marked "SYSTEMATIC TABLE 1-4"
  (about lines 254, 316, 581, 604) replace the author's wording with canned definitions and invent
  sentences ("For example, for the sample mean..."). cleanService.ts has the same canned text.
  A student's notes must never be rewritten silently.
- `src/App.tsx` (2456 lines) computes `effectiveMarkdown` live from the raw text and sends export requests
  from `downloadFile` (about lines 1335-1410), including aiConfig and userProviders.
- Dependencies present: docx ^9.7, katex, unified/remark-*, jszip, helmet, express-rate-limit.
  To drop at the end: jspdf, html2canvas, html2canvas-pro, pdfkit. To add: playwright-core.
- Tests: `npm test` runs `tsx tests/regression.ts`; there are about 20 test files, including
  `tests/routes.snapshot.json`. Gating AI routes may change that snapshot: update it deliberately and report it.

## Security problems found in the current code (fix in Phase 5, do not ignore)
1. `server.backend.ts` helmet CSP allows `'unsafe-inline'` and `'unsafe-eval'` scripts, `connect-src https: http:`,
   `frame-ancestors *`, `frameguard: false`, `Cross-Origin-Resource-Policy: cross-origin`.
2. `index.html` has three inline scripts (console suppression, reload detection, service worker registration)
   and Google Fonts links. A strict CSP cannot allow inline scripts.
3. `GET /api/project-files` (src/server/routes/health.ts) returns package.json and README.md to anyone.
4. `GET /api/health` reveals whether a Gemini API key is set.
5. User API keys travel from the browser to the server inside export/clean request bodies.
6. The export LRU cache keeps user documents in server memory.
7. Chromium must not run with `--no-sandbox` in production.

## Working rules (apply to every phase)
- **Add first, switch later, delete last.** Never delete legacy files before Phase 7.
- Work on a git branch `architecture-v2`. One commit per completed step. Never push to main.
- Never lose or invent the author's words. The formatter may restructure; it must not rewrite.
- No hard-coded fonts, sizes, margins or colors outside `DocumentStyleSpec`.
- No `any` shortcuts to silence the compiler. No disabling or deleting tests to make them pass.
- Never log or store document text, titles, or markdown on the server.
- Do not add dependencies other than: playwright-core (and test-only helpers if truly needed). Say why.
- After each step run `npm run lint`, `npm run build`, `npm test` and the phase's own tests. Report the exact
  commands and results. If something fails, stop and report; do not hide it.
- Do not claim something works unless you ran it. Say "not tested" for anything you did not run.
- If a requirement is unclear or the repo contradicts this brief, STOP and ask the owner. Do not guess.
- LibreOffice cannot render OMML math. Verify DOCX by inspecting the XML (headings, `<m:oMath>` count, footer
  fields, page size) and tell the owner to open the file in real Word for the final visual check.
- Page breaks will differ slightly between the browser preview and the Chromium PDF. Content, fonts, spacing
  and equations must match; the exact line that falls on a page may not. Do not chase pixel identity.

## Report format at the end of every phase
1. Files added / changed / deleted (paths).
2. Commands run and their results (copy the summary lines).
3. What is NOT tested or not done.
4. Questions for the owner (numbered).
5. The exact line the owner should type to start the next phase.
