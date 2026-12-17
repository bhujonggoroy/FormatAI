import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import assert from "node:assert/strict";
import { PDFDocument } from "pdf-lib";
import * as pdfjsLib from "pdfjs-dist/legacy/build/pdf.mjs";
import { createServerApp } from "../server.backend.ts";
import { formatDocument, modelFromMarkdown } from "../src/shared/formatDocument.ts";
import { parseMarkdown, plainText } from "../src/shared/markdown/ast.ts";
import { buildPdfFromModel, closePdfBrowser, countPdfPagesFromBuffer } from "../src/server/pdfService.ts";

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

interface PdfInspection {
  pageCount: number;
  pageDimensionsPt: Array<{ width: number; height: number }>;
  pageTexts: string[];
  fullText: string;
  fontNames: string[];
}

async function inspectPdf(pdfBuffer: Buffer): Promise<PdfInspection> {
  const pdfDoc = await PDFDocument.load(pdfBuffer);
  const pages = pdfDoc.getPages();
  const pageDimensionsPt = pages.map((p) => p.getSize());

  const loadingTask = pdfjsLib.getDocument({
    data: new Uint8Array(pdfBuffer),
    useWorkerFetch: false,
    useSystemFonts: true,
    verbosity: 0,
  });

  const doc = await loadingTask.promise;
  const pageTexts: string[] = [];
  const fontNameSet = new Set<string>();

  try {
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      const textContent = await page.getTextContent();
      const strings = textContent.items.map((item) =>
        "str" in item ? item.str + (item.hasEOL ? " " : "") : ""
      );
      pageTexts.push(strings.join("").replace(/\s+/g, " ").trim());

      const opList = await page.getOperatorList();
      for (const arg of opList.argsArray) {
        if (Array.isArray(arg) && typeof arg[0] === "string" && page.commonObjs.has(arg[0])) {
          const obj = page.commonObjs.get(arg[0]) as { name?: string } | undefined;
          if (obj && typeof obj.name === "string" && obj.name) {
            fontNameSet.add(obj.name);
          }
        }
      }
      page.cleanup();
    }
  } finally {
    await loadingTask.destroy();
  }

  // Also scan raw PDF font descriptors / BaseFont entries as secondary confirmation
  const latin1 = pdfBuffer.toString("latin1");
  for (const m of latin1.matchAll(/\/BaseFont\s*\/([A-Za-z0-9+_-]+)/g)) {
    fontNameSet.add(m[1]);
  }

  return {
    pageCount: pdfDoc.getPageCount(),
    pageDimensionsPt,
    pageTexts,
    fullText: pageTexts.join("\n"),
    fontNames: Array.from(fontNameSet),
  };
}

async function runTests(): Promise<void> {
  const rawStt251 = fs.readFileSync(path.join(process.cwd(), "tests/fixtures/raw-stt251.txt"), "utf-8");

  const repeatedSection = Array.from({ length: 8 }, (_, idx) => {
    const n = idx + 1;
    return [
      `# Part ${n}: Statistical Notes and Probability`,
      "",
      `বাংলা পরিসংখ্যান নোট অংশ ${n} এবং নমুনা গড় বিশ্লেষণ।`,
      "",
      `For section ${n}, sample mean is $\\bar{X} = \\frac{1}{n}\\sum_{i=1}^{n} X_i$ and standard deviation is $\\sqrt{S^2}$.`,
      "",
      rawStt251,
    ].join("\n");
  }).join("\n\n");

  const multiPageModel = formatDocument(repeatedSection, "Phase 3 Multi-Page Report");
  const multiPageAst = parseMarkdown(multiPageModel.markdown);
  const expectedHeadings = multiPageAst.children
    .filter((n) => n.type === "heading")
    .map((h) => plainText(h).replace(/\s+/g, " ").trim())
    .filter(Boolean);

  const multiPdf = await buildPdfFromModel(multiPageModel);
  const inspected = await inspectPdf(multiPdf);

  await test("multi-page PDF has > 2 pages and countPdfPagesFromBuffer agrees with pdf-lib", () => {
    assert.ok(inspected.pageCount > 2, `Expected > 2 pages, got ${inspected.pageCount}`);
    assert.equal(countPdfPagesFromBuffer(multiPdf), inspected.pageCount);
  });

  await test("multi-page PDF uses A4 page size (595.28 x 841.92 pt) on every page", () => {
    for (const dim of inspected.pageDimensionsPt) {
      assert.ok(Math.abs(dim.width - 595.28) < 2, `Unexpected page width ${dim.width}`);
      assert.ok(Math.abs(dim.height - 841.92) < 2, `Unexpected page height ${dim.height}`);
    }
  });

  await test("every page contains footer text 'Page N of M'", () => {
    const total = inspected.pageCount;
    for (let i = 1; i <= total; i++) {
      const expected = `Page ${i} of ${total}`;
      assert.ok(
        inspected.pageTexts[i - 1].includes(expected),
        `Page ${i} missing "${expected}". Got: ${inspected.pageTexts[i - 1].slice(-120)}`
      );
    }
  });

  await test("every heading text from the model is present in extracted PDF text", () => {
    assert.ok(expectedHeadings.length >= 8);
    for (const heading of expectedHeadings) {
      assert.ok(
        inspected.fullText.includes(heading),
        `Missing heading in PDF text: "${heading}"`
      );
    }
  });

  await test("no raw LaTeX (\\frac, \\sqrt) leaked into PDF text and Bangla text is present", () => {
    assert.ok(!inspected.fullText.includes("\\frac"), "No raw \\frac leaked");
    assert.ok(!inspected.fullText.includes("\\sqrt"), "No raw \\sqrt leaked");
    assert.ok(inspected.fullText.includes("বাংলা"), "Bangla text present in PDF");
  });

  await test("embedded PDF fonts include KaTeX fonts and NotoSansBengali", () => {
    const hasKatex = inspected.fontNames.some((name) => /KaTeX/i.test(name));
    const hasBengali = inspected.fontNames.some((name) => /NotoSansBengali|Noto Sans Bengali/i.test(name));
    assert.ok(hasKatex, `Expected KaTeX font in ${JSON.stringify(inspected.fontNames)}`);
    assert.ok(hasBengali, `Expected NotoSansBengali font in ${JSON.stringify(inspected.fontNames)}`);
  });

  await test("hostile and broken LaTeX (\\frac{1}{, 3000 open braces) does not crash or hang", async () => {
    const brokenModel = modelFromMarkdown(
      `Broken fraction:\n\n$$\n\\frac{1}{\n$$\n\nHuge braces:\n\n$$\n${"{".repeat(3000)}\n$$`,
      "Broken Math"
    );
    const buf = await buildPdfFromModel(brokenModel);
    const parsed = await PDFDocument.load(buf);
    assert.ok(parsed.getPageCount() >= 1);
  });

  await test("<script> in notes does not run and external network requests are blocked", async () => {
    let networkHits = 0;
    const trapServer = http.createServer((_req, res) => {
      networkHits += 1;
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("leak");
    });
    await new Promise<void>((resolve) => trapServer.listen(0, "127.0.0.1", () => resolve()));
    const addr = trapServer.address();
    assert.ok(addr && typeof addr === "object");

    try {
      const hostileMd = [
        "# Security Probe",
        "",
        '<script>fetch("http://127.0.0.1:' + addr.port + '/js-leak"); const d=document.createElement("p"); d.textContent="EXECUTED" + "_BY_JS"; document.body.prepend(d);</script>',
        "",
        `<img src="http://127.0.0.1:${addr.port}/img-tag-leak.png" />`,
        "",
        `![alt](http://127.0.0.1:${addr.port}/md-img-leak.png)`,
        "",
        "Safe body paragraph.",
      ].join("\n");

      const hostileModel = modelFromMarkdown(hostileMd, "Security");
      const pdfBuf = await buildPdfFromModel(hostileModel);
      const info = await inspectPdf(pdfBuf);
      assert.equal(networkHits, 0, "Chromium aborted all external network requests");
      assert.ok(info.fullText.includes("Safe body paragraph."), "Safe content rendered");
      assert.ok(!info.fullText.includes("EXECUTED_BY_JS"), "Script did not execute");
    } finally {
      trapServer.close();
    }
  });

  await test("20 parallel buildPdfFromModel calls queue safely (max 2 concurrent) without crashing", async () => {
    const simpleModel = modelFromMarkdown("# Parallel Test\n\nEquation $E = mc^2$.", "Parallel");
    const results = await Promise.all(
      Array.from({ length: 20 }, () => buildPdfFromModel(simpleModel))
    );
    assert.equal(results.length, 20);
    for (const buf of results) {
      assert.equal(buf.subarray(0, 5).toString("ascii"), "%PDF-");
    }
  });

  await test("HTTP POST /api/v2/export enforces >200 page limit with 413 and PDF-only rate limit (15/10m)", async () => {
    const defaultApp = createServerApp();
    const server = http.createServer(defaultApp);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const url = `http://127.0.0.1:${addr.port}/api/v2/export`;

    try {
      // Invalid requests and MD/DOCX requests must NOT consume the 15-request PDF quota
      for (let i = 0; i < 4; i++) {
        const badRes = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ markdown: "", format: "pdf" }),
        });
        assert.equal(badRes.status, 400);

        const mdRes = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ markdown: "# Quota Check\n\nHello.", format: "md" }),
        });
        assert.equal(mdRes.status, 200);
      }

      // Send 15 valid PDF requests -> all 15 succeed
      for (let i = 0; i < 15; i++) {
        const pdfRes = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ markdown: `# PDF ${i + 1}\n\n$x^2$`, format: "pdf" }),
        });
        assert.equal(pdfRes.status, 200, `PDF request ${i + 1} expected 200, got ${pdfRes.status}`);
        assert.equal(pdfRes.headers.get("content-type"), "application/pdf");
      }

      // 16th PDF request hits the PDF-only rate limit (429)
      const limitedRes = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ markdown: "# PDF 16\n\n$x^2$", format: "pdf" }),
      });
      assert.equal(limitedRes.status, 429);

      // MD export still works even while PDF rate limit is active
      const mdAfterLimit = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ markdown: "# Still Works", format: "md" }),
      });
      assert.equal(mdAfterLimit.status, 200);
    } finally {
      server.close();
    }

    // Separate app instance with higher PDF_RATE_LIMIT_MAX to test 20 parallel HTTP PDF requests + >200 pages 413
    const prevPdfRate = process.env.PDF_RATE_LIMIT_MAX;
    const prevExportRate = process.env.EXPORT_RATE_LIMIT_MAX;
    process.env.PDF_RATE_LIMIT_MAX = "100";
    process.env.EXPORT_RATE_LIMIT_MAX = "100";
    const burstApp = createServerApp();
    const burstServer = http.createServer(burstApp);
    await new Promise<void>((resolve) => burstServer.listen(0, "127.0.0.1", () => resolve()));
    const burstAddr = burstServer.address();
    assert.ok(burstAddr && typeof burstAddr === "object");
    const burstUrl = `http://127.0.0.1:${burstAddr.port}/api/v2/export`;

    try {
      const parallelResponses = await Promise.all(
        Array.from({ length: 20 }, (_, idx) =>
          fetch(burstUrl, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ markdown: `# Req ${idx + 1}\n\nFormula $a + b = c$.`, format: "pdf" }),
          })
        )
      );
      for (const res of parallelResponses) {
        assert.equal(res.status, 200);
        const buf = Buffer.from(await res.arrayBuffer());
        assert.equal(buf.subarray(0, 5).toString("ascii"), "%PDF-");
      }

      // 6000 short paragraphs at 12pt double-spaced (~23 lines/page -> ~260 pages > 200 limit)
      const hugeDoc = Array.from({ length: 6000 }, (_, i) => `Paragraph line number ${i + 1} for pagination limit verification.`).join("\n\n");
      const over200Res = await fetch(burstUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ markdown: hugeDoc, format: "pdf" }),
      });
      assert.equal(over200Res.status, 413, `Expected 413 for >200 pages, got ${over200Res.status}`);
    } finally {
      burstServer.close();
      if (prevPdfRate === undefined) delete process.env.PDF_RATE_LIMIT_MAX;
      else process.env.PDF_RATE_LIMIT_MAX = prevPdfRate;
      if (prevExportRate === undefined) delete process.env.EXPORT_RATE_LIMIT_MAX;
      else process.env.EXPORT_RATE_LIMIT_MAX = prevExportRate;
    }
  });

  await test("pdfService.ts contains no hard-coded font names, 1440, or 480", () => {
    const code = fs
      .readFileSync(path.join(process.cwd(), "src/server/pdfService.ts"), "utf-8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");

    const forbidden: Array<[string, RegExp]> = [
      ["Times New Roman", /Times New Roman/i],
      ["Kalpurush", /Kalpurush/i],
      ["Noto Sans Bengali", /Noto Sans Bengali/i],
      ["Consolas", /Consolas/i],
      ["Cambria Math", /Cambria Math/i],
      ["1440", /\b1440\b/],
      ["480", /\b480\b/],
    ];
    for (const [label, regex] of forbidden) {
      assert.ok(!regex.test(code), `pdfService.ts must not contain hard-coded ${label}`);
    }
  });

  await closePdfBrowser();
  console.log(`\nPhase 3 tests: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

runTests().catch(async (err) => {
  await closePdfBrowser();
  console.error(err);
  process.exit(1);
});
