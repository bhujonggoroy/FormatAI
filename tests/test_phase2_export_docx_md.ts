import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import assert from "node:assert/strict";
import JSZip from "jszip";
import { createServerApp } from "../server.backend.ts";
import { modelFromMarkdown } from "../src/shared/formatDocument.ts";
import { buildDocxFromModel } from "../src/server/docx/modelToDocx.ts";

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

function decodeXmlEntities(str: string): string {
  return str
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

function countWordsInXmlWT(documentXml: string): number {
  const matches = documentXml.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g);
  let count = 0;
  for (const m of matches) {
    const text = decodeXmlEntities(m[1]).trim();
    if (!text) continue;
    const words = text.split(/\s+/).filter((token) => /[\p{L}\p{N}]/u.test(token));
    count += words.length;
  }
  return count;
}

function extractHeadingsFromXml(documentXml: string): Array<{ style: string; text: string }> {
  const paragraphs = documentXml.match(/<w:p\b[\s\S]*?<\/w:p>/g) || [];
  const headings: Array<{ style: string; text: string }> = [];
  for (const p of paragraphs) {
    const styleMatch = p.match(/<w:pStyle\s+w:val="(Heading[1-6])"\s*\/>/);
    if (!styleMatch) continue;
    const texts: string[] = [];
    for (const tm of p.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g)) {
      texts.push(decodeXmlEntities(tm[1]));
    }
    headings.push({ style: styleMatch[1], text: texts.join("").trim() });
  }
  return headings;
}

async function runTests(): Promise<void> {
  // 1. Unzip DOCX & verify OOXML structure against DocumentModel and DOCUMENT_STYLE
  const richMarkdown = [
    "# Statistical Inference Summary",
    "",
    "Population mean is $\\mu$ and sample variance is $S^2$ with **bold emphasis**.",
    "",
    "বাংলা নোটস এবং পরিসংখ্যান পরীক্ষা।",
    "",
    "## Distribution & Matrix",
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
    "1. First ordered item",
    "2. Second ordered item",
    "",
    "Intervening paragraph before second ordered list.",
    "",
    "1. Restarted ordered item one",
    "2. Restarted ordered item two",
    "",
    "- Bullet item alpha",
    "- Bullet item beta",
    "",
    "| Metric | Formula | Value |",
    "| :--- | :---: | ---: |",
    "| Mean | $\\bar{X}$ | 10.5 |",
    "| Variance | $S^2$ | 2.25 |",
  ].join("\n");

  const model = modelFromMarkdown(richMarkdown, "STT251 Summary");
  const docxBuffer = await buildDocxFromModel(model);
  const zip = await JSZip.loadAsync(docxBuffer);

  const documentXml = await zip.file("word/document.xml")?.async("string");
  const footerXml = await zip.file("word/footer1.xml")?.async("string");
  const numberingXml = await zip.file("word/numbering.xml")?.async("string");

  await test("DOCX zip contains document.xml, footer1.xml, and numbering.xml", () => {
    assert.ok(documentXml && documentXml.length > 0, "word/document.xml exists");
    assert.ok(footerXml && footerXml.length > 0, "word/footer1.xml exists");
    assert.ok(numberingXml && numberingXml.length > 0, "word/numbering.xml exists");
  });

  await test("word/document.xml heading levels and texts equal the model", () => {
    const headings = extractHeadingsFromXml(documentXml!);
    assert.deepEqual(headings, [
      { style: "Heading1", text: "Statistical Inference Summary" },
      { style: "Heading2", text: "Distribution & Matrix" },
      { style: "Heading3", text: "Key Properties" },
    ]);
    assert.equal(headings.length, model.stats.headings);
  });

  await test("word/document.xml <m:oMath> count equals model.stats.formulas and emits real OMML matrix", () => {
    const omathCount = (documentXml!.match(/<m:oMath\b/g) || []).length;
    assert.equal(omathCount, model.stats.formulas, `oMath=${omathCount}, formulas=${model.stats.formulas}`);
    assert.ok(documentXml!.includes("<m:m>"), "matrix exported as native OMML <m:m>");
  });

  await test("word/document.xml <w:t> word count equals model.stats.words", () => {
    const xmlWords = countWordsInXmlWT(documentXml!);
    assert.equal(xmlWords, model.stats.words, `xmlWords=${xmlWords}, modelWords=${model.stats.words}`);
  });

  await test("word/document.xml table count equals model.stats.tables, header repeats, rows do not split", () => {
    const tblCount = (documentXml!.match(/<w:tbl\b/g) || []).length;
    assert.equal(tblCount, model.stats.tables);
    assert.ok(documentXml!.includes("<w:tblHeader/>"), "table header row marked with <w:tblHeader/>");
    assert.ok(documentXml!.includes("<w:cantSplit/>"), "table rows marked with <w:cantSplit/>");
  });

  await test("word/document.xml geometry: A4 11906 x 16838, margins 1440, line 480, Kalpurush cs font", () => {
    assert.ok(
      /<w:pgSz\b[^>]*w:w="11906"[^>]*w:h="16838"/.test(documentXml!) ||
        /<w:pgSz\b[^>]*w:h="16838"[^>]*w:w="11906"/.test(documentXml!),
      "w:pgSz is A4 (11906 x 16838 twips)"
    );
    assert.ok(
      /<w:pgMar\b[^>]*w:top="1440"[^>]*w:right="1440"[^>]*w:bottom="1440"[^>]*w:left="1440"/.test(documentXml!) ||
        (documentXml!.includes('w:top="1440"') &&
          documentXml!.includes('w:bottom="1440"') &&
          documentXml!.includes('w:left="1440"') &&
          documentXml!.includes('w:right="1440"')),
      "w:pgMar has 1440 twips margins"
    );
    assert.ok(documentXml!.includes('w:line="480"'), 'w:line="480" present');
    assert.ok(documentXml!.includes('w:cs="Noto Sans Bengali"'), 'complex-script font Noto Sans Bengali present');
  });

  await test("footer contains PAGE, NUMPAGES, 'Page ... of ...', and right alignment", () => {
    assert.ok(footerXml!.includes("PAGE"), "footer contains PAGE field");
    assert.ok(footerXml!.includes("NUMPAGES"), "footer contains NUMPAGES field");
    assert.ok(footerXml!.includes("Page "), "footer contains 'Page '");
    assert.ok(footerXml!.includes(" of "), "footer contains ' of '");
    assert.ok(/<w:jc\s+w:val="right"\s*\/>/.test(footerXml!), "footer is right aligned");
  });

  await test("each ordered list receives its own numbering reference so numbering restarts", () => {
    const numIds = Array.from(numberingXml!.matchAll(/<w:num\s+w:numId="(\d+)"/g)).map((m) => m[1]);
    // 1 unordered + 2 separate ordered lists = at least 3 num instances
    assert.ok(numIds.length >= 3, `Expected >= 3 numbering instances, got ${numIds.length}`);
  });

  await test("deeply nested list (depth 10) renders cleanly in DOCX without crashing", async () => {
    const nestedLines: string[] = [];
    for (let d = 0; d < 10; d++) {
      nestedLines.push(`${"  ".repeat(d)}- Level ${d + 1} item`);
    }
    const nestedModel = modelFromMarkdown(nestedLines.join("\n"), "Nested");
    const buf = await buildDocxFromModel(nestedModel);
    const z = await JSZip.loadAsync(buf);
    const xml = await z.file("word/document.xml")?.async("string");
    assert.ok(xml && xml.includes("Level 10 item"), "Deeply nested level 10 text preserved");
  });

  // 2. HTTP Route Tests for POST /api/v2/export
  const app = createServerApp();
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    await test("POST /api/v2/export returns 415 when Content-Type is not application/json", async () => {
      const res = await fetch(`${baseUrl}/api/v2/export`, {
        method: "POST",
        headers: { "Content-Type": "text/plain" },
        body: JSON.stringify({ markdown: "Hello", format: "md" }),
      });
      assert.equal(res.status, 415);
      const data = (await res.json()) as { error?: string };
      assert.ok(typeof data.error === "string");
    });

    await test("POST /api/v2/export rejects unknown fields (font, accent, aiConfig, userProviders) with 400", async () => {
      for (const extraField of ["font", "accent", "aiConfig", "userProviders", "extra"]) {
        const res = await fetch(`${baseUrl}/api/v2/export`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ markdown: "Hello", format: "md", [extraField]: "x" }),
        });
        assert.equal(res.status, 400, `Expected 400 for field ${extraField}, got ${res.status}`);
      }
    });

    await test("POST /api/v2/export rejects invalid format (tex, txt) with 400", async () => {
      for (const badFormat of ["tex", "txt", "html", 123]) {
        const res = await fetch(`${baseUrl}/api/v2/export`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ markdown: "Hello", format: badFormat }),
        });
        assert.equal(res.status, 400, `Expected 400 for format ${String(badFormat)}`);
      }
    });

    await test("POST /api/v2/export rejects __proto__ and constructor (format and key) with 400", async () => {
      for (const dangerous of ["__proto__", "constructor", "toString"]) {
        const resFormat = await fetch(`${baseUrl}/api/v2/export`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ markdown: "Hello", format: dangerous }),
        });
        assert.equal(resFormat.status, 400, `Expected 400 for format=${dangerous}`);
      }

      // Raw JSON payload containing "__proto__" key
      const protoRes = await fetch(`${baseUrl}/api/v2/export`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: '{"__proto__":{"polluted":true},"markdown":"Hello","format":"md"}',
      });
      assert.equal(protoRes.status, 400, "Expected 400 when __proto__ key is present in body");

      const ctorRes = await fetch(`${baseUrl}/api/v2/export`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: '{"constructor":{},"markdown":"Hello","format":"md"}',
      });
      assert.equal(ctorRes.status, 400, "Expected 400 when constructor key is present in body");
    });

    await test("POST /api/v2/export rejects empty/whitespace markdown and >200 char title with 400", async () => {
      for (const badMd of ["", "   \n  ", null]) {
        const res = await fetch(`${baseUrl}/api/v2/export`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ markdown: badMd, format: "md" }),
        });
        assert.equal(res.status, 400);
      }

      const longTitleRes = await fetch(`${baseUrl}/api/v2/export`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          markdown: "Valid text",
          title: "A".repeat(201),
          format: "md",
        }),
      });
      assert.equal(longTitleRes.status, 400);
    });

    await test("POST /api/v2/export rejects > 2,000,000 chars (2 MB+) with 413", async () => {
      const oversized = "a".repeat(2_000_001);
      const res = await fetch(`${baseUrl}/api/v2/export`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ markdown: oversized, format: "md" }),
      });
      assert.equal(res.status, 413);
    });

    await test("POST /api/v2/export rejects > 2000 formulas with 413", async () => {
      const manyFormulas = Array.from({ length: 2001 }, () => "$x$").join(" ");
      const res = await fetch(`${baseUrl}/api/v2/export`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ markdown: manyFormulas, format: "md" }),
      });
      assert.equal(res.status, 413);
    });

    await test("POST /api/v2/export md returns model.markdown unchanged with headers", async () => {
      const mdInput = "# Notes\n\nFor sample mean, $p$ and \\begin{bmatrix}1 & 2\\\\3 & 4\\end{bmatrix}.";
      const res = await fetch(`${baseUrl}/api/v2/export`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ markdown: mdInput, title: "বাংলা নোট", format: "md" }),
      });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("cache-control"), "no-store");
      const disp = res.headers.get("content-disposition") || "";
      assert.ok(disp.includes('filename="'), "Content-Disposition has ASCII filename");
      assert.ok(disp.includes("filename*=UTF-8''"), "Content-Disposition has UTF-8 filename*");
      const returned = await res.text();
      assert.equal(returned, mdInput, "md export returns model.markdown unchanged");
    });

    await test("POST /api/v2/export docx handles deeply nested list and returns valid DOCX zip", async () => {
      const nested = Array.from({ length: 12 }, (_, i) => `${"  ".repeat(i)}1. Depth ${i + 1}`).join("\n");
      const res = await fetch(`${baseUrl}/api/v2/export`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ markdown: nested, format: "docx" }),
      });
      assert.equal(res.status, 200);
      assert.equal(
        res.headers.get("content-type"),
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
      );
      const buf = Buffer.from(await res.arrayBuffer());
      const z = await JSZip.loadAsync(buf);
      const xml = await z.file("word/document.xml")?.async("string");
      assert.ok(xml && xml.includes("Depth 12"), "Nested item 12 rendered in DOCX");
    });

    await test("Legacy POST /api/export continues to work untouched", async () => {
      const res = await fetch(`${baseUrl}/api/export`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          text: "# Legacy Check\n\nBody text.",
          cleanedMarkdown: "# Legacy Check\n\nBody text.",
          format: "md",
        }),
      });
      assert.equal(res.status, 200);
      const bodyText = await res.text();
      assert.ok(bodyText.includes("Legacy Check"));
    });
  } finally {
    server.close();
  }

  // 3. Static enforcement: no renderer file contains hard-coded font name, 1440, or 480
  await test("no new renderer file contains hard-coded font names, 1440, or 480", () => {
    const rendererFiles = [
      "src/shared/documentHtml.ts",
      "src/server/docx/modelToDocx.ts",
      "src/server/routes/exportV2.ts",
    ];
    const forbiddenPatterns: Array<[string, RegExp]> = [
      ["Times New Roman", /Times New Roman/i],
      ["Kalpurush", /Kalpurush/i],
      ["Consolas", /Consolas/i],
      ["Cambria Math", /Cambria Math/i],
      ["1440", /\b1440\b/],
      ["480", /\b480\b/],
    ];
    for (const relPath of rendererFiles) {
      const fullPath = path.join(process.cwd(), relPath);
      const code = fs
        .readFileSync(fullPath, "utf-8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/^\s*\/\/.*$/gm, "");
      for (const [label, regex] of forbiddenPatterns) {
        assert.ok(!regex.test(code), `${relPath} must not contain hard-coded ${label}`);
      }
    }
  });

  console.log(`\nPhase 2 tests: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
