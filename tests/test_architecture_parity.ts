import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import express from "express";
import JSZip from "jszip";
import { PDFDocument } from "pdf-lib";
import * as pdfjsLib from "pdfjs-dist/legacy/build/pdf.mjs";
import { chromium } from "playwright-core";
import { createServerApp } from "../server.backend.ts";
import { DOCUMENT_STYLE } from "../src/shared/documentStyle.ts";
import { formatDocument, modelFromMarkdown } from "../src/shared/formatDocument.ts";
import { documentCss, renderDocumentBlocks } from "../src/shared/documentHtml.ts";
import { parseMarkdown, plainText } from "../src/shared/markdown/ast.ts";
import { buildDocxFromModel } from "../src/server/docx/modelToDocx.ts";
import { buildPdfFromModel, buildPrintHtml, closePdfBrowser } from "../src/server/pdfService.ts";

let passed = 0;
let failed = 0;

async function test(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    passed++;
    console.log(`PASS  ${name}`);
  } catch (err) {
    failed++;
    console.error(`FAIL  ${name}`);
    console.error(err);
  }
}

function countWords(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed
    .split(/\s+/)
    .filter((token) => /[\p{L}\p{N}]/u.test(token)).length;
}

function decodeXmlEntities(str: string): string {
  return str
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

function decodeHtmlEntities(str: string): string {
  return str
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function stripBalancedTagByClass(html: string, tagName: "span" | "div", className: string): string {
  const openTokenRe = new RegExp(`<${tagName}\\b[^>]*class="[^"]*\\b${className}\\b[^"]*"[^>]*>`, "i");
  const tagRe = new RegExp(`<(\\/)?${tagName}\\b[^>]*>`, "gi");
  let result = html;

  while (true) {
    const match = openTokenRe.exec(result);
    if (!match) break;
    const startIdx = match.index;
    tagRe.lastIndex = startIdx + match[0].length;
    let depth = 1;
    let endIdx = result.length;

    let innerMatch: RegExpExecArray | null;
    while ((innerMatch = tagRe.exec(result)) !== null) {
      if (innerMatch[1]) {
        depth -= 1;
      } else if (!innerMatch[0].endsWith("/>")) {
        depth += 1;
      }
      if (depth === 0) {
        endIdx = innerMatch.index + innerMatch[0].length;
        break;
      }
    }

    result = `${result.slice(0, startIdx)} ${result.slice(endIdx)}`;
  }

  return result;
}

function extractPreviewHtmlMetrics(blocks: string[]): {
  headings: Array<{ level: number; text: string }>;
  formulaCount: number;
  tableCount: number;
  wordCount: number;
} {
  const joined = blocks.join("\n");
  const headings: Array<{ level: number; text: string }> = [];
  for (const m of joined.matchAll(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi)) {
    const level = Number.parseInt(m[1], 10);
    const cleanInner = stripBalancedTagByClass(m[2], "span", "doc-math-inline").replace(/<[^>]+>/g, " ");
    headings.push({
      level,
      text: decodeHtmlEntities(cleanInner).replace(/\s+/g, " ").trim(),
    });
  }

  const displayCount = (joined.match(/class="doc-math-display"/g) || []).length;
  const inlineCount = (joined.match(/class="doc-math-inline"/g) || []).length;
  const tableCount = (joined.match(/<table\b[^>]*class="[^"]*\bdoc-table\b/g) || []).length;

  let textOnlyHtml = stripBalancedTagByClass(joined, "div", "doc-math-display");
  textOnlyHtml = stripBalancedTagByClass(textOnlyHtml, "span", "doc-math-inline");
  // Insert spaces around block/cell boundaries so adjacent cells/lines stay separated
  const plain = decodeHtmlEntities(
    textOnlyHtml
      .replace(/<\/(?:p|h[1-6]|li|td|th|tr|div|blockquote)>/gi, " ")
      .replace(/<br\s*\/?>/gi, " ")
      .replace(/<[^>]+>/g, "")
  );

  return {
    headings,
    formulaCount: displayCount + inlineCount,
    tableCount,
    wordCount: countWords(plain),
  };
}

function extractDocxMetrics(documentXml: string, footerXml: string) {
  const paragraphs = documentXml.match(/<w:p\b[\s\S]*?<\/w:p>/g) || [];
  const headings: Array<{ level: number; text: string }> = [];
  for (const p of paragraphs) {
    const styleMatch = p.match(/<w:pStyle\s+w:val="Heading([1-6])"\s*\/>/);
    if (!styleMatch) continue;
    const texts: string[] = [];
    for (const tm of p.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g)) {
      texts.push(decodeXmlEntities(tm[1]));
    }
    headings.push({
      level: Number.parseInt(styleMatch[1], 10),
      text: texts.join("").replace(/\s+/g, " ").trim(),
    });
  }

  const formulaCount = (documentXml.match(/<m:oMath\b/g) || []).length;
  const tableCount = (documentXml.match(/<w:tbl\b/g) || []).length;

  let wordCount = 0;
  for (const m of documentXml.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g)) {
    wordCount += countWords(decodeXmlEntities(m[1]));
  }

  const pageSizeMatch = documentXml.match(/<w:pgSz\b([^>]*)\/>/);
  const pgMarMatch = documentXml.match(/<w:pgMar\b([^>]*)\/>/);
  const lineMatch = documentXml.match(/<w:spacing\b[^>]*w:line="(\d+)"/);

  return {
    headings,
    formulaCount,
    tableCount,
    wordCount,
    hasMatrix: documentXml.includes("<m:m>"),
    pgSzAttr: pageSizeMatch?.[1] ?? "",
    pgMarAttr: pgMarMatch?.[1] ?? "",
    lineSpacingTwips: lineMatch ? Number.parseInt(lineMatch[1], 10) : 0,
    footerXml,
  };
}

interface PdfParityMetrics {
  pageCount: number;
  pageSizesPt: Array<{ width: number; height: number }>;
  pageTexts: string[];
  fullTextWithoutFooters: string;
  minXPt: number;
  maxRightPt: number;
  lineDeltasPt: number[];
  fontNames: string[];
}

async function extractPdfMetrics(pdfBuffer: Buffer): Promise<PdfParityMetrics> {
  const pdfDoc = await PDFDocument.load(pdfBuffer);
  const pageSizesPt = pdfDoc.getPages().map((p) => p.getSize());

  const loadingTask = pdfjsLib.getDocument({
    data: new Uint8Array(pdfBuffer),
    useWorkerFetch: false,
    useSystemFonts: true,
    verbosity: 0,
  });
  const doc = await loadingTask.promise;

  const pageTexts: string[] = [];
  const bodyTexts: string[] = [];
  let minXPt = Number.POSITIVE_INFINITY;
  let maxRightPt = 0;
  const lineDeltasPt: number[] = [];

  try {
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      const viewport = page.getViewport({ scale: 1 });
      const textContent = await page.getTextContent();
      const strings = textContent.items.map((item) =>
        "str" in item ? item.str + (item.hasEOL ? " " : "") : ""
      );
      const pageText = strings.join("").replace(/\s+/g, " ").trim();
      pageTexts.push(pageText);

      const footerPattern = new RegExp(`Page\\s+${i}\\s+of\\s+${doc.numPages}`, "g");
      bodyTexts.push(pageText.replace(footerPattern, " ").replace(/\s+/g, " ").trim());

      // Inspect body text coordinates (exclude bottom footer band below 1 inch margin)
      const lineYs: number[] = [];
      for (const item of textContent.items) {
        if (!("str" in item) || !item.str.trim()) continue;
        const x = item.transform[4];
        const y = item.transform[5];
        const width = item.width ?? 0;
        const isFooterBand = y < DOCUMENT_STYLE.page.marginsPt.bottom - 10;
        if (!isFooterBand && y <= viewport.height - DOCUMENT_STYLE.page.marginsPt.top + 8) {
          if (x < minXPt) minXPt = x;
          if (x + width > maxRightPt) maxRightPt = x + width;
          if (lineYs.length === 0 || Math.abs(lineYs[lineYs.length - 1] - y) > 1) {
            lineYs.push(y);
          }
        }
      }

      for (let idx = 1; idx < lineYs.length; idx++) {
        const delta = lineYs[idx - 1] - lineYs[idx];
        // Normal body line deltas (exclude jumps across headings/tables/pages)
        if (delta > 15 && delta < 40) {
          lineDeltasPt.push(delta);
        }
      }

      page.cleanup();
    }
    // Also scan raw PDF font descriptors / BaseFont entries
    const latin1 = pdfBuffer.toString("latin1");
    const fontNames = Array.from(latin1.matchAll(/\/BaseFont\s*\/([A-Za-z0-9+_-]+)/g)).map((m) => m[1]);

    return {
      pageCount: pdfDoc.getPageCount(),
      pageSizesPt,
      pageTexts,
      fullTextWithoutFooters: bodyTexts.join("\n"),
      minXPt,
      maxRightPt,
      lineDeltasPt,
      fontNames,
    };
  } finally {
    await loadingTask.destroy();
  }
}

function buildMultiPageParityFixture(): string {
  const sections: string[] = [
    "# Statistical Inference and Matrix Analysis",
    "",
    "This parity study guide combines English prose, statistical notation, Bengali commentary, tables, lists, and matrices across multiple A4 pages.",
    "",
    "বাংলা পরিসংখ্যান নোট: নমুনা গড় এবং ভেদাঙ্কের বিশ্লেষণ।",
    "",
    "## Core Definitions and Estimators",
    "",
    "Let $X_1, X_2, \\dots, X_n$ be independent random variables with population mean $\\mu$ and population variance $\\sigma^2$.",
    "",
    "$$",
    "\\bar{X} = \\frac{1}{n} \\sum_{i=1}^{n} X_i",
    "$$",
    "",
    "$$",
    "A = \\begin{bmatrix} 1 & 2 \\\\ 3 & 4 \\end{bmatrix}",
    "$$",
    "",
    "### Key Properties",
    "",
    "1. Unbiasedness holds when the expected value equals the target parameter.",
    "2. Consistency ensures convergence in probability as sample size grows.",
    "",
    "- Standard error decreases proportionally to the square root of sample size.",
    "- Finite population correction adjusts variance when sampling fraction is large.",
    "",
    "| Statistic | Symbol | Property |",
    "| :--- | :---: | ---: |",
    "| Sample Mean | $\\bar{X}$ | Unbiased |",
    "| Sample Variance | $S^2$ | Consistent |",
    "",
  ];

  for (let s = 1; s <= 10; s++) {
    sections.push(`## Section ${s}: Asymptotic Sampling Behavior`);
    sections.push("");
    sections.push(
      `In study unit ${s}, consider repeated sampling from a population of size $N$ with fixed sample size $n$. The standardized statistic $Z_${s} = \\frac{\\bar{X} - \\mu}{\\sigma / \\sqrt{n}}$ converges in distribution to a standard normal law as sample size increases without bound.`
    );
    sections.push("");
    sections.push(
      `Furthermore, paragraph ${s} explains how confidence intervals, hypothesis tests, and variance estimates remain consistent across repeated trials. Students reviewing chapter ${s} should verify both algebraic derivations and numerical summaries carefully.`
    );
    sections.push("");
  }

  return sections.join("\n");
}

async function runTests(): Promise<void> {
  const rootDir = process.cwd();
  const distDir = path.join(rootDir, "dist");
  const distIndex = path.join(distDir, "index.html");
  assert.ok(
    fs.existsSync(distIndex),
    "dist/index.html must exist before running parity tests (run `npm run build` first)"
  );

  // 1. Format ONCE into canonical DocumentModel
  const fixtureRaw = buildMultiPageParityFixture();
  const model = formatDocument(fixtureRaw, "Architecture Parity Fixture");
  const ast = parseMarkdown(model.markdown);
  const expectedHeadings = ast.children
    .filter((n) => n.type === "heading")
    .map((n) => ({
      level: "depth" in n && typeof n.depth === "number" ? n.depth : 1,
      text: plainText(n).replace(/\s+/g, " ").trim(),
    }));

  await test("Model has multi-page content, headings, formulas, tables, and zero warnings", () => {
    assert.ok(expectedHeadings.length >= 12, `Expected >= 12 headings, got ${expectedHeadings.length}`);
    assert.ok(model.stats.formulas >= 14, `Expected >= 14 formulas, got ${model.stats.formulas}`);
    assert.equal(model.stats.tables, 1, "Expected 1 table");
    assert.ok(model.stats.words > 250, `Expected > 250 words, got ${model.stats.words}`);
    assert.deepEqual(model.warnings, [], `Unexpected warnings: ${JSON.stringify(model.warnings)}`);
  });

  // 2. Preview HTML (shared renderer + CSS)
  const previewBlocks = renderDocumentBlocks(model.markdown);
  const previewHtmlMetrics = extractPreviewHtmlMetrics(previewBlocks);
  const sharedCss = documentCss();

  await test("Preview HTML matches model headings, formula count, table count, word count, A4, margins, line spacing", () => {
    assert.deepEqual(previewHtmlMetrics.headings, expectedHeadings);
    assert.equal(previewHtmlMetrics.formulaCount, model.stats.formulas);
    assert.equal(previewHtmlMetrics.tableCount, model.stats.tables);
    assert.equal(previewHtmlMetrics.wordCount, model.stats.words);

    assert.ok(
      sharedCss.includes(`size: ${DOCUMENT_STYLE.page.widthMm}mm ${DOCUMENT_STYLE.page.heightMm}mm;`),
      "Preview CSS sets A4 page size from DOCUMENT_STYLE"
    );
    assert.ok(
      sharedCss.includes(
        `margin: ${DOCUMENT_STYLE.page.marginsIn.top}in ${DOCUMENT_STYLE.page.marginsIn.right}in ${DOCUMENT_STYLE.page.marginsIn.bottom}in ${DOCUMENT_STYLE.page.marginsIn.left}in;`
      ),
      "Preview CSS sets 1in margins from DOCUMENT_STYLE"
    );
    assert.ok(
      sharedCss.includes(`line-height: ${DOCUMENT_STYLE.typography.lineSpacing};`),
      "Preview CSS sets line-height from DOCUMENT_STYLE"
    );
  });

  // 3. Build DOCX, PDF, and MD from the SAME model via /api/v2/export and direct builders
  const appRoot = express();
  appRoot.use(createServerApp());
  appRoot.use(express.static(distDir, { index: "index.html" }));
  appRoot.get(/.*/, (_req, res) => {
    res.sendFile(distIndex);
  });

  const server = http.createServer(appRoot);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  const launchArgs =
    process.env.DEV_NO_SANDBOX === "1"
      ? ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage"]
      : ["--disable-dev-shm-usage"];
  const browser = await chromium.launch({ headless: true, args: launchArgs });

  try {
    // DOCX via HTTP /api/v2/export + direct buildDocxFromModel
    const docxRes = await fetch(`${baseUrl}/api/v2/export`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        markdown: model.markdown,
        title: model.title,
        format: "docx",
      }),
    });
    assert.equal(docxRes.status, 200);
    const docxBuffer = Buffer.from(await docxRes.arrayBuffer());
    const directDocxBuffer = await buildDocxFromModel(model);
    assert.ok(docxBuffer.length > 1000 && directDocxBuffer.length > 1000);

    const zip = await JSZip.loadAsync(docxBuffer);
    const docXml = (await zip.file("word/document.xml")?.async("string")) ?? "";
    const footerXml = (await zip.file("word/footer1.xml")?.async("string")) ?? "";
    const docxMetrics = extractDocxMetrics(docXml, footerXml);

    await test("DOCX matches Preview HTML & model on headings, formulas, tables, words, A4, margins, line spacing, Page X of Y", () => {
      assert.deepEqual(docxMetrics.headings, expectedHeadings);
      assert.equal(docxMetrics.formulaCount, previewHtmlMetrics.formulaCount);
      assert.equal(docxMetrics.tableCount, previewHtmlMetrics.tableCount);
      assert.equal(docxMetrics.wordCount, previewHtmlMetrics.wordCount);
      assert.ok(docxMetrics.hasMatrix, "DOCX encodes matrix as OMML <m:m>");

      assert.ok(
        docxMetrics.pgSzAttr.includes(`w:w="${DOCUMENT_STYLE.page.widthTwips}"`) &&
          docxMetrics.pgSzAttr.includes(`w:h="${DOCUMENT_STYLE.page.heightTwips}"`),
        `DOCX page size is A4 (${DOCUMENT_STYLE.page.widthTwips}x${DOCUMENT_STYLE.page.heightTwips})`
      );
      assert.ok(
        docxMetrics.pgMarAttr.includes(`w:top="${DOCUMENT_STYLE.page.marginsTwips.top}"`) &&
          docxMetrics.pgMarAttr.includes(`w:bottom="${DOCUMENT_STYLE.page.marginsTwips.bottom}"`) &&
          docxMetrics.pgMarAttr.includes(`w:left="${DOCUMENT_STYLE.page.marginsTwips.left}"`) &&
          docxMetrics.pgMarAttr.includes(`w:right="${DOCUMENT_STYLE.page.marginsTwips.right}"`),
        "DOCX margins match 1440 twips (1 inch) on all sides"
      );
      assert.equal(
        docxMetrics.lineSpacingTwips,
        DOCUMENT_STYLE.typography.lineSpacingDocx,
        "DOCX line spacing matches DOCUMENT_STYLE.typography.lineSpacingDocx"
      );
      assert.ok(
        docxMetrics.footerXml.includes("PAGE") &&
          docxMetrics.footerXml.includes("NUMPAGES") &&
          docxMetrics.footerXml.includes("Page ") &&
          docxMetrics.footerXml.includes(" of "),
        "DOCX footer encodes Page X of Y fields"
      );
    });

    // PDF via HTTP /api/v2/export + print HTML verification
    const pdfRes = await fetch(`${baseUrl}/api/v2/export`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        markdown: model.markdown,
        title: model.title,
        format: "pdf",
      }),
    });
    assert.equal(pdfRes.status, 200);
    const pdfBuffer = Buffer.from(await pdfRes.arrayBuffer());
    const pdfMetrics = await extractPdfMetrics(pdfBuffer);
    const printHtml = buildPrintHtml(model);

    // Ensure printHtml uses exact same blocks + CSS as preview
    await test("PDF source HTML contains exact same rendered blocks & CSS and PDF matches headings, tables, A4, margins, line spacing, and Page X of Y on EVERY page", () => {
      for (const blockHtml of previewBlocks) {
        assert.ok(printHtml.includes(blockHtml), "Print HTML includes every preview block verbatim");
      }
      assert.ok(printHtml.includes(sharedCss), "Print HTML includes identical documentCss()");

      assert.ok(pdfMetrics.pageCount >= 3, `Expected multi-page PDF (>= 3 pages), got ${pdfMetrics.pageCount}`);
      for (let i = 0; i < pdfMetrics.pageCount; i++) {
        const size = pdfMetrics.pageSizesPt[i];
        assert.ok(
          Math.abs(size.width - DOCUMENT_STYLE.page.widthPt) < 2 &&
            Math.abs(size.height - DOCUMENT_STYLE.page.heightPt) < 2,
          `PDF page ${i + 1} is A4 (${size.width.toFixed(2)} x ${size.height.toFixed(2)} pt)`
        );
        const expectedFooter = `Page ${i + 1} of ${pdfMetrics.pageCount}`;
        assert.ok(
          pdfMetrics.pageTexts[i].includes(expectedFooter),
          `PDF page ${i + 1} missing "${expectedFooter}"`
        );
      }

      // Check 1-inch margins (72 pt) in PDF body coordinates
      assert.ok(
        pdfMetrics.minXPt >= DOCUMENT_STYLE.page.marginsPt.left - 3,
        `PDF left margin >= ~72pt (got ${pdfMetrics.minXPt.toFixed(2)}pt)`
      );
      assert.ok(
        pdfMetrics.maxRightPt <= DOCUMENT_STYLE.page.widthPt - DOCUMENT_STYLE.page.marginsPt.right + 3,
        `PDF right edge <= A4 width - 72pt (got ${pdfMetrics.maxRightPt.toFixed(2)}pt)`
      );

      // Check double line spacing (~24pt between 12pt lines)
      assert.ok(pdfMetrics.lineDeltasPt.length > 5, "Extracted multi-line body deltas from PDF");
      const sortedDeltas = [...pdfMetrics.lineDeltasPt].sort((a, b) => a - b);
      const medianDelta = sortedDeltas[Math.floor(sortedDeltas.length / 2)];
      const expectedLinePt = DOCUMENT_STYLE.typography.fontSizePt * DOCUMENT_STYLE.typography.lineSpacing;
      assert.ok(
        Math.abs(medianDelta - expectedLinePt) <= 3,
        `PDF median line spacing ~${expectedLinePt}pt (got ${medianDelta.toFixed(2)}pt)`
      );

      // Check every heading text appears in order in PDF text
      let searchFrom = 0;
      for (const h of expectedHeadings) {
        const foundIdx = pdfMetrics.fullTextWithoutFooters.indexOf(h.text, searchFrom);
        assert.ok(
          foundIdx >= 0,
          `PDF text missing or out-of-order heading H${h.level}: "${h.text}"`
        );
        searchFrom = foundIdx + h.text.length;
      }

      // Check table content, Bengali content, embedded fonts; no raw LaTeX leaked
      assert.ok(pdfMetrics.fullTextWithoutFooters.includes("Sample Mean"));
      assert.ok(pdfMetrics.fullTextWithoutFooters.includes("Sample Variance"));
      assert.ok(pdfMetrics.fullTextWithoutFooters.includes("বাংলা"));
      assert.ok(
        pdfMetrics.fontNames.some((n) => /NotoSansBengali/i.test(n)),
        `PDF embeds NotoSansBengali (got ${JSON.stringify(pdfMetrics.fontNames)})`
      );
      assert.ok(
        pdfMetrics.fontNames.some((n) => /KaTeX/i.test(n)),
        `PDF embeds KaTeX fonts (got ${JSON.stringify(pdfMetrics.fontNames)})`
      );
      assert.ok(!pdfMetrics.fullTextWithoutFooters.includes("\\frac"));
      assert.ok(!pdfMetrics.fullTextWithoutFooters.includes("\\begin{bmatrix}"));
    });

    // Also run direct buildPdfFromModel once to ensure direct API matches
    const directPdf = await buildPdfFromModel(model);
    assert.equal(directPdf.subarray(0, 5).toString("ascii"), "%PDF-");

    // MD via HTTP /api/v2/export
    const mdRes = await fetch(`${baseUrl}/api/v2/export`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        markdown: model.markdown,
        title: model.title,
        format: "md",
      }),
    });
    assert.equal(mdRes.status, 200);
    const mdOut = await mdRes.text();
    const reparsed = modelFromMarkdown(mdOut, model.title);

    await test("MD export matches model.markdown verbatim and re-parsing yields identical stats and headings", () => {
      assert.equal(mdOut, model.markdown);
      assert.deepEqual(reparsed.stats, model.stats);
      const reparsedHeadings = parseMarkdown(reparsed.markdown)
        .children.filter((n) => n.type === "heading")
        .map((n) => ({
          level: "depth" in n && typeof n.depth === "number" ? n.depth : 1,
          text: plainText(n).replace(/\s+/g, " ").trim(),
        }));
      assert.deepEqual(reparsedHeadings, expectedHeadings);
    });

    // Live browser Preview parity check (default UI on /)
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();
    await page.goto(baseUrl, { waitUntil: "networkidle" });
    await page.getByLabel("Source notes input").fill(fixtureRaw);
    await page.getByRole("button", { name: "Format", exact: true }).click();
    await page.waitForSelector(".doc-sheet .doc-page-number");

    const browserPreview = await page.evaluate(() => {
      const sheets = Array.from(document.querySelectorAll(".doc-sheet"));
      const sheetCount = sheets.length;
      const pageFooters = sheets.map(
        (s) => s.querySelector(".doc-page-number")?.textContent?.trim() ?? ""
      );

      const firstSheet = sheets[0] as HTMLElement | undefined;
      const sheetStyle = firstSheet ? window.getComputedStyle(firstSheet) : null;
      const firstPara = firstSheet?.querySelector(".doc-p") as HTMLElement | null;
      const paraStyle = firstPara ? window.getComputedStyle(firstPara) : null;

      const headings = Array.from(
        document.querySelectorAll(".doc-sheet :is(h1, h2, h3, h4, h5, h6)")
      ).map((el) => {
        const clone = el.cloneNode(true) as HTMLElement;
        clone.querySelectorAll(".doc-math-inline, .katex").forEach((n) => n.remove());
        return {
          level: Number.parseInt(el.tagName.slice(1), 10),
          text: (clone.textContent ?? "").replace(/\s+/g, " ").trim(),
        };
      });

      const formulaCount = document.querySelectorAll(
        ".doc-sheet .doc-math-display, .doc-sheet .doc-math-inline"
      ).length;
      const tableCount = document.querySelectorAll(".doc-sheet table.doc-table").length;

      // Extract non-math text per block
      const blockTexts = Array.from(document.querySelectorAll(".doc-sheet .doc-block")).map(
        (block) => {
          const clone = block.cloneNode(true) as HTMLElement;
          clone
            .querySelectorAll(".doc-math-display, .doc-math-inline, .katex")
            .forEach((n) => n.remove());
          clone.querySelectorAll("p, h1, h2, h3, h4, h5, h6, li, td, th, tr").forEach((el) => {
            el.appendChild(document.createTextNode(" "));
          });
          return clone.textContent ?? "";
        }
      );

      return {
        sheetCount,
        pageFooters,
        sheetWidthPx: sheetStyle ? Number.parseFloat(sheetStyle.width) : 0,
        padTopPx: sheetStyle ? Number.parseFloat(sheetStyle.paddingTop) : 0,
        padRightPx: sheetStyle ? Number.parseFloat(sheetStyle.paddingRight) : 0,
        padBottomPx: sheetStyle ? Number.parseFloat(sheetStyle.paddingBottom) : 0,
        padLeftPx: sheetStyle ? Number.parseFloat(sheetStyle.paddingLeft) : 0,
        paraFontSizePx: paraStyle ? Number.parseFloat(paraStyle.fontSize) : 0,
        paraLineHeightPx: paraStyle ? Number.parseFloat(paraStyle.lineHeight) : 0,
        headings,
        formulaCount,
        tableCount,
        combinedText: blockTexts.join(" "),
      };
    });

    await test("Live browser preview renders multi-page A4 sheets with Page X of Y on EVERY page and identical headings, formulas, tables, words, margins, line spacing", () => {
      assert.ok(
        browserPreview.sheetCount >= 3,
        `Expected >= 3 sheets in browser preview, got ${browserPreview.sheetCount}`
      );
      for (let i = 0; i < browserPreview.sheetCount; i++) {
        assert.equal(
          browserPreview.pageFooters[i],
          `Page ${i + 1} of ${browserPreview.sheetCount}`,
          `Browser preview sheet ${i + 1} footer`
        );
      }
      assert.deepEqual(browserPreview.headings, expectedHeadings);
      assert.equal(browserPreview.formulaCount, model.stats.formulas);
      assert.equal(browserPreview.tableCount, model.stats.tables);
      assert.equal(countWords(browserPreview.combinedText), model.stats.words);

      const expectedSheetW = Math.round(DOCUMENT_STYLE.page.widthIn * 96);
      const expectedPad = Math.round(DOCUMENT_STYLE.page.marginsIn.top * 96);
      assert.ok(Math.abs(browserPreview.sheetWidthPx - expectedSheetW) <= 1, "Sheet width matches A4");
      assert.ok(Math.abs(browserPreview.padTopPx - expectedPad) <= 1, "Sheet top margin matches 1in");
      assert.ok(Math.abs(browserPreview.padRightPx - expectedPad) <= 1, "Sheet right margin matches 1in");
      assert.ok(Math.abs(browserPreview.padBottomPx - expectedPad) <= 1, "Sheet bottom margin matches 1in");
      assert.ok(Math.abs(browserPreview.padLeftPx - expectedPad) <= 1, "Sheet left margin matches 1in");

      const ratio = browserPreview.paraLineHeightPx / browserPreview.paraFontSizePx;
      assert.ok(
        Math.abs(ratio - DOCUMENT_STYLE.typography.lineSpacing) < 0.05,
        `Browser line spacing ratio ${ratio.toFixed(2)} matches ${DOCUMENT_STYLE.typography.lineSpacing}`
      );
    });

    await context.close();
  } finally {
    await browser.close();
    await closePdfBrowser();
    server.close();
  }

  // 4. Static guard: NO renderer file may hard-code a font name or font size / page geometry
  await test("no renderer file hard-codes a font name or font size (only DOCUMENT_STYLE may)", () => {
    const rendererFiles = [
      "src/shared/documentHtml.ts",
      "src/server/docx/modelToDocx.ts",
      "src/server/pdfService.ts",
      "src/server/routes/exportV2.ts",
      "src/next/DocumentPreview.tsx",
      "src/next/SafeHtml.tsx",
    ];

    const forbiddenPatterns: Array<[string, RegExp]> = [
      ["Times New Roman", /Times New Roman/i],
      ["Kalpurush", /Kalpurush/i],
      ["Noto Sans Bengali", /Noto Sans Bengali/i],
      ["Consolas", /Consolas/i],
      ["Cambria Math", /Cambria Math/i],
      ["Calibri", /\bCalibri\b/i],
      ["Arial", /\bArial\b/i],
      ["Helvetica", /\bHelvetica\b/i],
      ["hard-coded font-size in pt/px", /font-size\s*:\s*\d+(?:\.\d+)?(?:pt|px)/i],
      ["hard-coded DOCX numeric font size", /(?<!width:\s*\{\s*)size\s*:\s*\d+\b/],
      ["hard-coded 210mm", /\b210mm\b/i],
      ["hard-coded 297mm", /\b297mm\b/i],
      ["hard-coded 11906", /\b11906\b/],
      ["hard-coded 16838", /\b16838\b/],
      ["hard-coded 1440", /\b1440\b/],
      ["hard-coded 480", /\b480\b/],
    ];

    for (const relPath of rendererFiles) {
      const fullPath = path.join(rootDir, relPath);
      const code = fs
        .readFileSync(fullPath, "utf-8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/^\s*\/\/.*$/gm, "");
      for (const [label, regex] of forbiddenPatterns) {
        assert.ok(!regex.test(code), `${relPath} must not contain ${label}`);
      }
    }
  });

  console.log(`\nArchitecture parity suite: ${passed}/${passed + failed} passed.`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests().catch(async (err) => {
  await closePdfBrowser();
  console.error(err);
  process.exit(1);
});
