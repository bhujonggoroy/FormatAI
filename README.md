# FormatAI — Academic Mathematical Editor, LaTeX Typesetter & Document Formatter

FormatAI transforms raw study notes, lecture summaries, exam banks, and LaTeX equations into a single canonical document model (`DocumentModel`) and exports identical formatted **DOCX**, **PDF**, and **Markdown** files without altering or inventing the author's wording.

---

## Architecture Overview ("Format Once -> Render Everywhere")

```text
raw notes ──▶ formatDocument(raw) ──▶ DocumentModel ──┬──▶ Browser Preview (React + KaTeX)
                                                      ├──▶ DOCX (docx + native Word OMML)
                                                      ├──▶ PDF (headless Chromium + KaTeX)
                                                      └──▶ MD (model.markdown verbatim)
```

- **Single Visual Spec (`src/shared/documentStyle.ts`)**: All typography, margins, A4 page size, colors, table rules, and page numbering rules (`Page X of Y`) live in `DOCUMENT_STYLE`.
- **Single Source of Truth**: Pressing **Format** runs `formatDocument(raw)` (`src/shared/formatDocument.ts`) once and stores the `DocumentModel`. Both the browser preview and `POST /api/v2/export` render strictly from that formatted model.
- **Native Word Equations (`.docx`)**: `src/server/docx/modelToDocx.ts` + `parseLatexToDocxMath` (`src/server/docxService.ts`) convert LaTeX math into editable Microsoft Word OMML (`<m:oMath>`) and OMML matrices (`<m:m>`).
- **Deterministic PDF (`.pdf`)**: `src/server/pdfService.ts` renders the exact shared HTML + CSS + KaTeX output via headless Chromium (`playwright-core`) offline with JavaScript disabled in the print frame and embedded `Noto Sans Bengali` + KaTeX WOFF2 fonts.
- **AI Paused by Default**: No AI API keys or external LLM calls are used in the formatting or export flow. Legacy AI routes return `404` unless `AI_ENABLED=true`.

See [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) for the complete architecture specification.

---

## Local Development & Verification

### Requirements
- **Node.js** `>= 20.0.0`
- **Chromium** for Playwright PDF export (`npx playwright-core install chromium`)

### Commands

```bash
# Install dependencies
npm install

# Install Playwright Chromium browser (once)
npx playwright-core install chromium

# Start development server (port 3000)
npm run dev

# Type-check
npm run lint

# Build production bundle (Vite client + esbuild server)
npm run build

# Run full regression, shared-core, DOCX/MD, PDF, frontend, security, and parity tests
npm test
```

---

## API Reference

### `POST /api/v2/export`
Exports a formatted `DocumentModel` into `docx`, `pdf`, or `md`.

**Request Body (`application/json`):**
```json
{
  "markdown": "# Title\n\n$$\n\\bar{X} = \\frac{1}{n} \\sum_{i=1}^{n} X_i\n$$",
  "title": "Sampling Distributions",
  "format": "docx"
}
```

**Allowed `format` values:** `"docx"` | `"pdf"` | `"md"`.

### `GET /api/health`
Returns `{ "status": "ok", "service": "FormatAI" }`.

---

## Open Source Heritage & Attributions

FormatAI builds upon permissive open-source rules and standards (see [`THIRD_PARTY_LICENSES.md`](THIRD_PARTY_LICENSES.md)):
- **[docx-math-skill](https://github.com/Future-3526038670/docx-math-skill)** (MIT) — Native Word OMML (`<m:oMath>`) conversion patterns.
- **[scientific-agent-skills](https://github.com/K-Dense-AI/scientific-agent-skills)** (MIT / Apache-2.0) — SI units and chemical notation formatting.
- **[academic-manuscript-skill](https://github.com/kchemorion/academic-manuscript-skill)** (MIT) — Academic manuscript sections and Booktabs tables.

---

## License

Released under the [MIT License](LICENSE).
Copyright (c) 2025–2026 **Bhujonggo Roy** and **FormatAI Contributors**.
