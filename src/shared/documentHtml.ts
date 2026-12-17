import katex from "katex";
import type {
  Blockquote,
  Code,
  Heading,
  Html,
  Image,
  InlineCode,
  Link,
  List,
  ListItem,
  Node,
  Paragraph,
  RootContent,
  Table,
  TableCell,
  TableRow,
  Text,
} from "mdast";
import { DOCUMENT_STYLE } from "./documentStyle";
import { BENGALI_FONT_DATA_URI } from "./bengaliFontDataUri";
import { parseMarkdown, plainText } from "./markdown/ast";
import type { InlineMathNode, MathNode } from "./markdown/ast";

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function sanitizeHref(rawUrl: string | null | undefined, allowMailto = true): string | null {
  if (!rawUrl) return null;
  // Strip control characters and whitespace that browsers ignore in URL schemes
  const cleaned = rawUrl.replace(/[\u0000-\u0020\u007F]/g, "").trim();
  if (!cleaned) return null;

  if (cleaned.startsWith("#")) return cleaned;
  if (cleaned.startsWith("/") && !cleaned.startsWith("//")) return cleaned;

  const schemeMatch = cleaned.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):/);
  if (schemeMatch) {
    const scheme = schemeMatch[1].toLowerCase();
    if (scheme === "http" || scheme === "https") return cleaned;
    if (allowMailto && scheme === "mailto") return cleaned;
    return null;
  }

  // Relative URL without scheme: disallow anything containing a colon before / ? #
  const beforeDelim = cleaned.split(/[/?#]/)[0];
  if (beforeDelim.includes(":")) return null;

  return cleaned;
}

function renderKatex(latex: string, displayMode: boolean): string {
  const trimmed = latex.trim();
  try {
    return katex.renderToString(trimmed, {
      displayMode,
      throwOnError: false,
      strict: "ignore",
      trust: false,
      maxSize: 500,
      maxExpand: 1000,
    });
  } catch {
    return `<span class="doc-math-error">${escapeHtml(trimmed)}</span>`;
  }
}

function renderInlineNodes(nodes: Node[] | undefined): string {
  if (!nodes || nodes.length === 0) return "";
  return nodes.map(renderInlineNode).join("");
}

function renderInlineNode(node: Node): string {
  switch (node.type) {
    case "text":
      return escapeHtml((node as Text).value ?? "");

    case "inlineMath": {
      const mathNode = node as InlineMathNode;
      return `<span class="doc-math-inline">${renderKatex(mathNode.value ?? "", false)}</span>`;
    }

    case "strong": {
      const children = "children" in node && Array.isArray(node.children) ? node.children : [];
      return `<strong>${renderInlineNodes(children)}</strong>`;
    }

    case "emphasis": {
      const children = "children" in node && Array.isArray(node.children) ? node.children : [];
      return `<em>${renderInlineNodes(children)}</em>`;
    }

    case "delete": {
      const children = "children" in node && Array.isArray(node.children) ? node.children : [];
      return `<del>${renderInlineNodes(children)}</del>`;
    }

    case "inlineCode":
      return `<code class="doc-code-inline">${escapeHtml((node as InlineCode).value ?? "")}</code>`;

    case "break":
      return "<br />";

    case "link": {
      const linkNode = node as Link;
      const safeHref = sanitizeHref(linkNode.url, true);
      const inner = renderInlineNodes(linkNode.children);
      if (!safeHref) {
        return `<span class="doc-unsafe-link">${inner}</span>`;
      }
      const titleAttr = linkNode.title ? ` title="${escapeHtml(linkNode.title)}"` : "";
      return `<a class="doc-link" href="${escapeHtml(safeHref)}" target="_blank" rel="noopener noreferrer"${titleAttr}>${inner}</a>`;
    }

    case "image": {
      const imgNode = node as Image;
      const safeSrc = sanitizeHref(imgNode.url, false);
      const altText = escapeHtml(imgNode.alt ?? "");
      if (!safeSrc) {
        return `<span class="doc-unsafe-image">${altText}</span>`;
      }
      const titleAttr = imgNode.title ? ` title="${escapeHtml(imgNode.title)}"` : "";
      return `<img class="doc-img" src="${escapeHtml(safeSrc)}" alt="${altText}"${titleAttr} />`;
    }

    case "html":
      // XSS hardening: never inject raw HTML from markdown
      return escapeHtml((node as Html).value ?? "");

    default:
      if ("children" in node && Array.isArray(node.children)) {
        return renderInlineNodes(node.children as Node[]);
      }
      return escapeHtml(plainText(node));
  }
}

const MAX_TABLE_ROWS = 500;
const MAX_TABLE_COLS = 30;
const MAX_LIST_DEPTH = 12;

function renderListItem(item: ListItem, listDepth: number): string {
  const checkbox =
    typeof item.checked === "boolean"
      ? `<input class="doc-task-checkbox" type="checkbox" disabled${item.checked ? " checked" : ""} /> `
      : "";

  const parts: string[] = [];
  for (let idx = 0; idx < item.children.length; idx++) {
    const child = item.children[idx];
    if (child.type === "paragraph") {
      const inner = renderInlineNodes(child.children);
      if (idx === 0) {
        parts.push(`<span class="doc-li-text">${checkbox}${inner}</span>`);
      } else {
        parts.push(`<p class="doc-p">${inner}</p>`);
      }
    } else if (child.type === "list") {
      parts.push(renderList(child as List, Math.min(listDepth + 1, MAX_LIST_DEPTH)));
    } else {
      parts.push(renderBlockNode(child as RootContent, listDepth));
    }
  }

  return `<li class="doc-li">${parts.join("")}</li>`;
}

function renderList(list: List, listDepth: number): string {
  const clampedDepth = Math.min(listDepth, MAX_LIST_DEPTH);
  const tag = list.ordered ? "ol" : "ul";
  const cls = list.ordered ? "doc-ol" : "doc-ul";
  const startAttr = list.ordered && list.start && list.start !== 1 ? ` start="${list.start}"` : "";
  const items = (list.children ?? [])
    .map((item) => renderListItem(item, clampedDepth))
    .join("");
  return `<${tag} class="${cls}"${startAttr}>${items}</${tag}>`;
}

function renderTable(table: Table): string {
  const align = (table.align ?? []).slice(0, MAX_TABLE_COLS);
  const rows = (table.children ?? []).slice(0, MAX_TABLE_ROWS);
  if (rows.length === 0) return '<table class="doc-table"></table>';

  const renderCells = (row: TableRow, tag: "th" | "td"): string => {
    const cells = (row.children ?? []).slice(0, MAX_TABLE_COLS);
    return cells
      .map((cell: TableCell, colIdx: number) => {
        const colAlign = align[colIdx];
        const alignAttr = colAlign ? ` style="text-align:${colAlign}"` : "";
        return `<${tag} class="doc-${tag}"${alignAttr}>${renderInlineNodes(cell.children)}</${tag}>`;
      })
      .join("");
  };

  const headRow = rows[0];
  const bodyRows = rows.slice(1);
  const thead = `<thead><tr class="doc-tr">${renderCells(headRow, "th")}</tr></thead>`;
  const tbody =
    bodyRows.length > 0
      ? `<tbody>${bodyRows.map((r) => `<tr class="doc-tr">${renderCells(r, "td")}</tr>`).join("")}</tbody>`
      : "";

  return `<table class="doc-table">${thead}${tbody}</table>`;
}

function renderBlockNode(node: RootContent, listDepth = 0): string {
  switch (node.type) {
    case "heading": {
      const h = node as Heading;
      const depth = Math.min(6, Math.max(1, h.depth)) as 1 | 2 | 3 | 4 | 5 | 6;
      return `<h${depth} class="doc-h${depth}">${renderInlineNodes(h.children)}</h${depth}>`;
    }

    case "paragraph": {
      const p = node as Paragraph;
      return `<p class="doc-p">${renderInlineNodes(p.children)}</p>`;
    }

    case "math": {
      const m = node as MathNode;
      return `<div class="doc-math-display">${renderKatex(m.value ?? "", true)}</div>`;
    }

    case "list": {
      return renderList(node as List, listDepth);
    }

    case "table":
      return renderTable(node as Table);

    case "blockquote": {
      const bq = node as Blockquote;
      const inner = (bq.children ?? []).map((c) => renderBlockNode(c as RootContent, listDepth)).join("");
      return `<blockquote class="doc-blockquote">${inner}</blockquote>`;
    }

    case "code": {
      const code = node as Code;
      const langClass = code.lang
        ? ` language-${escapeHtml(code.lang.replace(/[^a-zA-Z0-9_-]/g, ""))}`
        : "";
      return `<pre class="doc-pre"><code class="doc-code-block${langClass}">${escapeHtml(code.value ?? "")}</code></pre>`;
    }

    case "thematicBreak":
      return '<hr class="doc-hr" />';

    case "html":
      // XSS hardening: render raw HTML blocks as inert escaped text
      return `<p class="doc-p">${escapeHtml((node as Html).value ?? "")}</p>`;

    default:
      if ("children" in node && Array.isArray((node as { children?: unknown[] }).children)) {
        const inner = ((node as { children: RootContent[] }).children ?? [])
          .map((c) => renderBlockNode(c, listDepth))
          .join("");
        return `<div class="doc-block">${inner}</div>`;
      }
      return `<p class="doc-p">${escapeHtml(plainText(node))}</p>`;
  }
}

/**
 * Renders canonical markdown into one safe, XSS-escaped HTML string per top-level AST block.
 */
export function renderDocumentBlocks(markdown: string): string[] {
  if (!markdown || !markdown.trim()) return [];
  const ast = parseMarkdown(markdown);
  return ast.children.map((node) => renderBlockNode(node));
}

/**
 * Generates the single shared stylesheet used by both browser preview and Chromium PDF.
 * Every visual value is read strictly from DOCUMENT_STYLE.
 */
export function documentCss(): string {
  const s = DOCUMENT_STYLE;
  const headingRules = ([1, 2, 3, 4, 5, 6] as const)
    .map((level) => {
      const h = s.headings[level];
      return `
.doc-surface .doc-h${level} {
  font-family: ${s.fonts.headingStack};
  font-size: ${h.fontSizePt}pt;
  line-height: ${h.lineHeight};
  font-weight: ${h.bold ? 700 : 400};
  color: ${s.colors.heading};
  margin: ${h.spacingBeforePt}pt 0 ${h.spacingAfterPt}pt 0;
  break-after: avoid;
  page-break-after: avoid;
}`;
    })
    .join("\n");

  const zebraRule = s.table.zebraRows
    ? `
.doc-surface .doc-table tbody tr:nth-child(even) {
  background-color: ${s.table.headerBgColor};
}`
    : "";

  return `
@font-face {
  font-family: "${s.fonts.bangla}";
  src: url("${BENGALI_FONT_DATA_URI}") format("truetype");
  font-weight: 100 900;
  font-style: normal;
  font-display: block;
}

@page {
  size: ${s.page.widthMm}mm ${s.page.heightMm}mm;
  margin: ${s.page.marginsIn.top}in ${s.page.marginsIn.right}in ${s.page.marginsIn.bottom}in ${s.page.marginsIn.left}in;
}

.doc-surface {
  font-family: ${s.fonts.bodyStack};
  font-size: ${s.typography.fontSizePt}pt;
  line-height: ${s.typography.lineSpacing};
  color: ${s.colors.text};
  background-color: ${s.colors.paperBg};
  overflow-wrap: break-word;
  word-wrap: break-word;
}

.doc-surface > *:first-child {
  margin-top: 0;
}

.doc-surface .doc-p {
  margin: ${s.typography.paragraphSpacingBeforePt}pt 0 ${s.typography.paragraphSpacingAfterPt}pt 0;
  text-indent: ${s.typography.firstLineIndentIn}in;
}

${headingRules}

.doc-surface .doc-ul,
.doc-surface .doc-ol {
  margin: ${s.typography.paragraphSpacingBeforePt}pt 0 ${s.typography.paragraphSpacingAfterPt}pt 0;
  padding-left: ${s.list.indentIn}in;
}

.doc-surface .doc-ul {
  list-style-type: disc;
}

.doc-surface .doc-ol {
  list-style-type: decimal;
}

.doc-surface .doc-li {
  margin-bottom: ${s.list.itemSpacingAfterPt}pt;
}

.doc-surface .doc-table {
  width: 100%;
  border-collapse: collapse;
  margin: ${s.table.spacingBeforePt}pt 0 ${s.table.spacingAfterPt}pt 0;
  font-size: ${s.table.fontSizePt}pt;
  line-height: ${s.typography.lineSpacing};
}

.doc-surface .doc-th,
.doc-surface .doc-td {
  border: ${s.table.borderWidthPt}pt solid ${s.table.borderColor};
  padding: ${s.table.cellPaddingPt.top}pt ${s.table.cellPaddingPt.right}pt ${s.table.cellPaddingPt.bottom}pt ${s.table.cellPaddingPt.left}pt;
  vertical-align: top;
}

.doc-surface .doc-th {
  background-color: ${s.table.headerBgColor};
  color: ${s.table.headerTextColor};
  font-weight: 700;
  text-align: left;
}

.doc-surface .doc-tr {
  break-inside: avoid;
  page-break-inside: avoid;
}
${zebraRule}

.doc-surface .doc-math-display {
  margin: ${s.equations.spacingBeforePt}pt 0 ${s.equations.spacingAfterPt}pt 0;
  text-align: ${s.equations.alignment};
  overflow-x: auto;
  break-inside: avoid;
  page-break-inside: avoid;
}

.doc-surface .doc-math-inline {
  display: inline-block;
  vertical-align: baseline;
}

.doc-surface .katex {
  font-size: 1em;
}

.doc-surface .doc-math-error {
  font-family: ${s.fonts.codeStack};
  font-size: ${s.code.fontSizePt}pt;
  color: ${s.colors.accent};
}

.doc-surface .doc-code-inline {
  font-family: ${s.fonts.codeStack};
  font-size: ${s.code.fontSizePt}pt;
  background-color: ${s.colors.codeBg};
  padding: 1pt 3pt;
  border-radius: 2pt;
}

.doc-surface .doc-pre {
  font-family: ${s.fonts.codeStack};
  font-size: ${s.code.fontSizePt}pt;
  line-height: 1.45;
  background-color: ${s.colors.codeBg};
  border: ${s.table.borderWidthPt}pt solid ${s.colors.border};
  padding: ${s.code.blockPaddingPt}pt;
  margin: ${s.typography.paragraphSpacingBeforePt}pt 0 ${s.typography.paragraphSpacingAfterPt}pt 0;
  overflow-x: auto;
  white-space: pre-wrap;
  break-inside: avoid;
  page-break-inside: avoid;
}

.doc-surface .doc-code-block {
  font-family: ${s.fonts.codeStack};
}

.doc-surface .doc-blockquote {
  margin: ${s.typography.paragraphSpacingBeforePt}pt 0 ${s.typography.paragraphSpacingAfterPt}pt 0;
  padding: ${s.table.cellPaddingPt.top}pt ${s.table.cellPaddingPt.right}pt ${s.table.cellPaddingPt.bottom}pt ${s.table.cellPaddingPt.left}pt;
  border-left: 3pt solid ${s.colors.blockquoteBorder};
  background-color: ${s.colors.blockquoteBg};
  color: ${s.colors.muted};
}

.doc-surface .doc-hr {
  border: 0;
  border-top: ${s.table.borderWidthPt}pt solid ${s.colors.border};
  margin: ${s.typography.paragraphSpacingAfterPt}pt 0;
}

.doc-surface .doc-link {
  color: ${s.colors.accent};
  text-decoration: underline;
}

.doc-surface .doc-img {
  max-width: 100%;
  height: auto;
}
`.trim();
}
