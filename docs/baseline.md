# Architecture v2 Baseline (`PHASE 0`)

Date: 2026-12-17
Branch: `architecture-v2` (branched from `main` at `cfc6377`, initialized because `.git` did not exist in the workspace)
Runtime: Node `v22.24.0`, npm `10.9.9`
OS: `Linux localhost 4.19.0-gvisor #1 SMP Sun Jan 10 15:06:54 PST 2016 x86_64 GNU/Linux` (`Debian GNU/Linux 12 (bookworm)`)

---

## 1. Baseline Command Results (Before Changes)

| Command | Status | Summary |
|---|---|---|
| `npm install` | PASS (exit 0) | `up to date, audited 354 packages in 2s` (1 warning: `EBADENGINE` for `html2canvas-pro@2.5.2` requiring `node >=24.0.0`) |
| `npm run lint` (`tsc --noEmit`) | PASS (exit 0) | Clean, no TypeScript errors |
| `npm run build` (`vite build && esbuild server.backend.ts ...`) | PASS (exit 0) | Vite built 2122 modules in 3.68s; `esbuild` emitted `dist/server.mjs` (503.1kb) in 105ms. Warning: chunks `index-BhUQ9rin.js` (639.41 kB) and `vendor-pdf-CQ4m2PRa.js` (809.33 kB) exceed 500 kB. |
| `npm test` (`tsx tests/regression.ts`) | PASS (exit 0) | `205` `PASS` checks, `0` `FAIL` checks; ended with `ALL REGRESSION CHECKS PASSED`. |

### Failing Tests
- **None** in `npm test` (`tests/regression.ts`).
- Note: `tests/` contains 18 other `test_*.ts` files (`test_academic_workflow.ts`, `test_ai_manager.ts`, `test_ai_validation_and_chunking.ts`, `test_block_integrity_audit.ts`, `test_connection_architecture.ts`, `test_fallback_chain_aggregate_error.ts`, `test_fragment_repair.ts`, `test_large_document_proof.ts`, `test_pdf_export.ts`, `test_phase6_comprehensive.ts`, `test_preview_100_paragraphs.ts`, `test_provider_interface.ts`, `test_provider_registry.ts`, `test_pwa.ts`, `test_skills_modes.ts`, `test_targeted_flagged_repair.ts`, `test_universal_model_tester.ts`, `test_use_model_tester.ts`) that are **not** invoked by `npm test` (`tsx tests/regression.ts`) and were **not** run separately in Phase 0.

---

## 2. Chromium / Playwright Verification (`playwright-core`)

- Installed `playwright-core@^1.66.0` (only allowed dependency addition in Phase 0; updated `package.json`, `package-lock.json`, `bun.lock`).
- Command: `npx playwright-core install chromium`
  - Result: **PASS** (exit 0) — downloaded Chrome for Testing `160.0.8195.19` (`chromium-1259`), FFmpeg (`ffmpeg-1013`), and Chrome Headless Shell (`chromium_headless_shell-1259`) to `/ms-playwright/`.
- Command: `node -e "import('playwright-core').then(async ({chromium}) => { const b = await chromium.launch(); console.log('Launched:', b.version()); await b.close(); })"`
  - Result: **PASS** (exit 0) — output: `Launched: 160.0.8195.19` (launched cleanly with default sandbox settings, without `--no-sandbox`).

---

## 3. Phase 7 Removal / Refactor Import Inventory

Every file in the repository referencing or importing `jspdf`, `html2canvas`, `html2canvas-pro`, `pdfkit`, `cleanService`, `FormattedPreview`, `astPreviewRenderer`, `documentModel`, or any `/api/ai`, `/api/polish`, `/api/preview-clean`, `/api/repair-*` route (excluding `node_modules/`, `dist/`, `.git/`, `public/assets/`):

### A. PDF Libraries (`jspdf`, `html2canvas`, `html2canvas-pro`, `pdfkit`) & Legacy PDF Wrappers
- `package.json` — lists `jspdf`, `html2canvas`, `html2canvas-pro`, `pdfkit`, `@types/html2canvas`, `@types/pdfkit`
- `vite.config.ts` — manualChunks rule checks `id.includes('jspdf') || id.includes('html2canvas')`
- `src/utils/pdfGenerator.ts` — imports `{ jsPDF } from "jspdf"` and `html2canvas from "html2canvas-pro"`
- `src/utils/pdfExport.ts` — re-exports `*` and `default` from `./pdfGenerator.ts`
- `src/App.tsx` — dynamically imports `./utils/pdfGenerator` (`downloadPreviewAsPdf`) at lines 1347, 1352
- `src/server/exportService.ts` — imports `PDFDocument from "pdfkit"`
- `src/server/routes/export.ts` — imports PDF/text/LaTeX exporters from `../exportService.ts`
- `tests/regression.ts` — imports `generateLaTeXDocument`, `generateMarkdownDocument`, `generatePlainTextDocument` from `../src/server/exportService.ts`
- `tests/test_pdf_export.ts` — dynamically imports `../src/utils/pdfGenerator.ts`

### B. `cleanService`
- `src/server/routes/clean.ts` — imports `cleanNotesWithMultiProviderAI` from `../services/cleanService.ts`
- `src/server/routes/export.ts` — imports `cleanNotesWithMultiProviderAI` from `../services/cleanService.ts`

### C. `FormattedPreview` and `astPreviewRenderer`
- `src/components/FormattedPreview.tsx` — defines `FormattedPreview`; imports `renderAstDocument` from `./astPreviewRenderer`
- `src/components/astPreviewRenderer.tsx` — defines AST preview renderer (`renderAstDocument`, `countLegacyPreviewBlocks`, `countAstPreviewBlocks`)
- `src/App.tsx` — imports `FormattedPreview` from `./components/FormattedPreview` (used at lines 2032, 2182)
- `tests/regression.ts` — imports `countLegacyPreviewBlocks`, `countAstPreviewBlocks` from `../src/components/astPreviewRenderer.tsx`
- `src/server/exportService.ts` — comment reference only (`FormattedPreview` at line 707)

### D. `documentModel`
- `src/shared/documentModel.ts` — defines the module; **nothing imports it** (comment reference to `FormattedPreview` and `pdfGenerator / exportService` inside header)

### E. AI / Polish / Preview-Clean / Repair Routes (`/api/ai*`, `/api/polish`, `/api/preview-clean`, `/api/repair-*`)
- **Server route definitions & mounts**:
  - `server.backend.ts` — imports & mounts `aiConfigRouter`, `cleanRouter`, `polishRouter`, `repairRouter`
  - `src/server/routes/aiConfig.ts` — defines `GET/POST /api/ai/config`, `POST /api/ai/providers/:id`, `POST /api/ai/providers/:id/keys`, `PATCH/DELETE /api/ai/providers/:id/keys/:keyId`, `POST /api/ai/models`, `POST /api/ai/test`, `POST /api/ai/providers/:id/test`, `POST /api/ai/test-all`, `POST /api/ai/save`, `GET /api/ai/stats`, `GET /api/ai/logs`, `POST /api/ai/reorder`, `POST /api/ai/reset`
  - `src/server/routes/clean.ts` — defines `POST /api/preview-clean`
  - `src/server/routes/polish.ts` — defines `POST /api/polish`
  - `src/server/routes/repair.ts` — defines `POST /api/repair-block`, `POST /api/repair-fragment`
  - `src/server/middleware/rateLimit.ts` — references `AI_TOOL_PATHS` (`/api/ai/test`, `/api/ai/test-all`, `/api/ai/models`, `/api/ai/providers/:id/test`) and `AI_WORK_PATHS` (`/api/polish`, `/api/preview-clean`, `/api/repair-block`, `/api/repair-fragment`)
- **Client callers & references**:
  - `src/App.tsx` — fetches `/api/ai/config`, `/api/preview-clean`, `/api/repair-block`
  - `src/components/AISettingsModal.tsx` — fetches `/api/ai/config`, `/api/ai/models`, `/api/ai/test`, `/api/ai/test-all`
  - `src/services/UniversalModelTester.ts` — fetches `/api/ai/test`, `/api/ai/models`
  - `src/services/localAISettings.ts` — comment reference to `/api/preview-clean`
- **Docs & tests**:
  - `README.md` — documents `POST /api/preview-clean`
  - `tests/routes.snapshot.json` — snapshots all `/api/ai/*`, `/api/polish`, `/api/preview-clean`, `/api/repair-block`, `/api/repair-fragment` routes
  - `tests/regression.ts` — calls `/api/ai/test` and `/api/preview-clean`
  - `tests/test_targeted_flagged_repair.ts` — calls `/api/repair-block`
