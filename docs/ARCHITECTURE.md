# FormatAI Architecture (v2)

## 1. Document Flow ("Format Once -> Render Everywhere")

```text
raw notes ──▶ formatDocument(raw) ──▶ DocumentModel ──┬──▶ Browser Preview (React + KaTeX)
                                                      ├──▶ DOCX (docx + OMML)
                                                      ├──▶ PDF (headless Chromium + KaTeX)
                                                      └──▶ MD (model.markdown verbatim)
```

- **Formatting (`src/shared/formatDocument.ts`)**: Clicking **Format** runs `formatDocument(raw)` once to produce an immutable `DocumentModel` (`{ version: 1, title, markdown, stats, warnings }`) using `parseMarkdown` (`src/shared/markdown/ast.ts`) and text-preserving cleanup (`PRESERVE_TEXT_SKILL_IDS`, `preserveText: true`).
- **Strict Separation**: Typing in the editor only marks status `"Not formatted yet"`. Preview (`src/next/DocumentPreview.tsx`) and Export (`POST /api/v2/export` in `src/server/routes/exportV2.ts`) read **only** the formatted `DocumentModel`, never raw editor text.
- **No AI / No Server State**: AI routes return `404` unless `AI_ENABLED=true`. Documents and titles are never cached, persisted, or logged on the server.
- **UI Entry (`src/main.tsx`)**: Renders `src/next/NextApp.tsx` directly with no legacy fallback UI.

---

## 2. Where Every Value Lives

All document typography, page geometry, colors, and UI palette tokens live in **one** frozen file: **`src/shared/documentStyle.ts` (`DOCUMENT_STYLE`)**. Renderers must never hard-code fonts, sizes, margins, or colors.

| Concern | Authoritative Source | Consumers |
|---|---|---|
| Page size (A4), 1 in margins, line spacing 2, first-line indent 0 | `DOCUMENT_STYLE.page`, `DOCUMENT_STYLE.typography` | `documentHtml.ts`, `DocumentPreview.tsx`, `modelToDocx.ts`, `pdfService.ts` |
| Fonts (`Times New Roman`, `Noto Sans Bengali`, `Consolas`, `Cambria Math`) | `DOCUMENT_STYLE.fonts` + `src/shared/bengaliFontDataUri.ts` | `documentHtml.ts`, `modelToDocx.ts`, `pdfService.ts` |
| Classic colors, heading sizes/spacing, table, list, equation, code styles | `DOCUMENT_STYLE.colors`, `headings`, `table`, `list`, `equations`, `code` | `documentHtml.ts`, `modelToDocx.ts` |
| Page numbers (`Page {page} of {total}`, bottom-right, starts at 1, `showOnPageOne`) | `DOCUMENT_STYLE.pageNumber`, `header`, `footer` | `DocumentPreview.tsx`, `modelToDocx.ts`, `pdfService.ts` |
| Light / Dark / System UI palette (`#2563EB`, `#0C1017`, `#141A25`, `#E7EBF3`) | `DOCUMENT_STYLE.ui` | `NextApp.tsx` -> CSS variables in `src/next/next.css` |
| HTML & CSS shared renderer (XSS-escaped, KaTeX, no raw HTML) | `src/shared/documentHtml.ts` (`renderDocumentBlocks`, `documentCss`) | `DocumentPreview.tsx` (via `SafeHtml.tsx`) and `pdfService.ts` (`buildPrintHtml`) |
| DOCX & OMML math builder | `src/server/docx/modelToDocx.ts` + `parseLatexToDocxMath` (`docxService.ts`) | `exportV2.ts` |
| PDF headless Chromium renderer (offline, JS disabled, rate-limited) | `src/server/pdfService.ts` | `exportV2.ts` |
| Security headers (strict CSP `script-src 'self'`), AI gate | `src/server/middleware/security.ts` | `server.backend.ts` |

---

## 3. How to Add a New Block Type

1. **AST (`src/shared/markdown/ast.ts`)**: Ensure `parseMarkdown` emits the mdast node type (register a remark plugin only if GFM + `remark-math` does not already parse it).
2. **Model Stats & Warnings (`src/shared/formatDocument.ts`)**: Handle the node in `computeStats` (and `detectDocumentWarnings` if validation warnings apply).
3. **Style Spec (`src/shared/documentStyle.ts`)**: Add any needed spacing, borders, colors, or font sizes to `RAW_DOCUMENT_STYLE`.
4. **Shared HTML & CSS (`src/shared/documentHtml.ts`)**: Add the node case to `renderBlockNode` (escaping untrusted text with `escapeHtml` and validating URLs with `sanitizeHref`) and add `.doc-*` rules in `documentCss()`. Both Preview and PDF inherit this automatically.
5. **DOCX (`src/server/docx/modelToDocx.ts`)**: Add the node case to `renderBlockNode` reading all geometry and styling from `DOCUMENT_STYLE`.
6. **Parity Verification (`tests/test_architecture_parity.ts`)**: Include the new block in the parity fixture and assertions, then run `npm run lint && npm run build && npm test`.
