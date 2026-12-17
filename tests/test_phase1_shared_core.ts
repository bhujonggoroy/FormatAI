import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { DOCUMENT_STYLE, ptToTwip, inchToTwip, ptToHalfPt } from "../src/shared/documentStyle.ts";
import { formatDocument, modelFromMarkdown } from "../src/shared/formatDocument.ts";
import { renderDocumentBlocks, documentCss } from "../src/shared/documentHtml.ts";
import { parseMarkdown } from "../src/shared/markdown/ast.ts";
import { SAMPLE_NOTES } from "../src/data/samples.ts";

let passed = 0;
let failed = 0;

function test(name: string, fn: () => void): void {
  try {
    fn();
    passed++;
    console.log(`PASS  ${name}`);
  } catch (err) {
    failed++;
    console.error(`FAIL  ${name}`);
    console.error(err);
  }
}

/**
 * Extracts a bag of words (letters only, 3+ chars, LaTeX commands removed).
 */
function extractWordBag(input: string): Set<string> {
  const withoutCommands = input.replace(/\\[a-zA-Z]+/g, " ");
  const matches = withoutCommands.toLowerCase().match(/[a-z]{3,}/g) || [];
  return new Set(matches);
}

function setDifference(a: Set<string>, b: Set<string>): string[] {
  const diff: string[] = [];
  for (const item of a) {
    if (!b.has(item)) diff.push(item);
  }
  return diff.sort();
}

const rawStt251 = fs.readFileSync(
  path.join(process.cwd(), "tests/fixtures/raw-stt251.txt"),
  "utf-8"
);
const rawThermodynamics =
  SAMPLE_NOTES.find((s) => s.id === "thermodynamics")?.text || "";
assert.ok(rawThermodynamics.length > 0, "thermodynamics fixture exists");

// 1. DOCUMENT_STYLE invariants and unit helpers
test("DOCUMENT_STYLE is frozen and exposes exact fixed values & unit helpers", () => {
  assert.ok(Object.isFrozen(DOCUMENT_STYLE));
  assert.ok(Object.isFrozen(DOCUMENT_STYLE.page));
  assert.ok(Object.isFrozen(DOCUMENT_STYLE.fonts));
  assert.ok(Object.isFrozen(DOCUMENT_STYLE.colors));
  assert.equal(DOCUMENT_STYLE.page.size, "A4");
  assert.equal(DOCUMENT_STYLE.page.marginsIn.top, 1);
  assert.equal(DOCUMENT_STYLE.fonts.body, "Times New Roman");
  assert.equal(DOCUMENT_STYLE.fonts.heading, "Times New Roman");
  assert.equal(DOCUMENT_STYLE.fonts.bangla, "Noto Sans Bengali");
  assert.equal(DOCUMENT_STYLE.fonts.code, "Consolas");
  assert.equal(DOCUMENT_STYLE.fonts.math, "Cambria Math");
  assert.equal(DOCUMENT_STYLE.typography.fontSizePt, 12);
  assert.equal(DOCUMENT_STYLE.typography.lineSpacing, 2);
  assert.equal(DOCUMENT_STYLE.typography.firstLineIndentIn, 0);
  assert.equal(DOCUMENT_STYLE.table.zebraRows, false);
  assert.equal(DOCUMENT_STYLE.pageNumber.startAt, 1);
  assert.equal(DOCUMENT_STYLE.pageNumber.position, "bottom-right");
  assert.equal(DOCUMENT_STYLE.pageNumber.showOnPageOne, true);
  assert.equal(DOCUMENT_STYLE.header.enabled, false);
  assert.equal(DOCUMENT_STYLE.footer.enabled, false);
  assert.equal(DOCUMENT_STYLE.equations.mode, "word_only");
  assert.equal(ptToTwip(12), 240);
  assert.equal(inchToTwip(1), 1440);
  assert.equal(ptToHalfPt(12), 24);
});

// 2. Idempotence on two fixtures
test("formatDocument is idempotent on tests/fixtures/raw-stt251.txt", () => {
  const first = formatDocument(rawStt251);
  const second = formatDocument(first.markdown);
  assert.equal(first.version, 1);
  assert.equal(second.markdown, first.markdown);
});

test("formatDocument is idempotent on thermodynamics fixture", () => {
  const first = formatDocument(rawThermodynamics);
  const second = formatDocument(first.markdown);
  assert.equal(second.markdown, first.markdown);
});

// 3. No words lost or invented
test("no words lost or invented on raw-stt251.txt (both set diffs empty)", () => {
  const formatted = formatDocument(rawStt251);
  const rawWords = extractWordBag(rawStt251);
  const fmtWords = extractWordBag(formatted.markdown);
  const lost = setDifference(rawWords, fmtWords);
  const invented = setDifference(fmtWords, rawWords);
  assert.deepEqual(lost, [], `Lost words: ${lost.join(", ")}`);
  assert.deepEqual(invented, [], `Invented words: ${invented.join(", ")}`);
});

test("no words lost or invented on thermodynamics fixture (both set diffs empty)", () => {
  const formatted = formatDocument(rawThermodynamics);
  const rawWords = extractWordBag(rawThermodynamics);
  const fmtWords = extractWordBag(formatted.markdown);
  const lost = setDifference(rawWords, fmtWords);
  const invented = setDifference(fmtWords, rawWords);
  assert.deepEqual(lost, [], `Lost words: ${lost.join(", ")}`);
  assert.deepEqual(invented, [], `Invented words: ${invented.join(", ")}`);
});

// 4. "Term: definition" lines stay as separate paragraphs
test("Term: definition lines remain separate paragraphs in formatted AST and HTML", () => {
  const formatted = formatDocument(rawStt251);
  const ast = parseMarkdown(formatted.markdown);
  const paraTexts = ast.children
    .filter((n) => n.type === "paragraph")
    .map((p) => JSON.stringify(p));

  const hasSeparatePop = paraTexts.some((t) => t.includes("Population (N):") && !t.includes("Sample (n):"));
  const hasSeparateSample = paraTexts.some((t) => t.includes("Sample (n):") && !t.includes("Population (N):"));
  const hasSeparateStatistic = paraTexts.some((t) => t.includes("Statistic:") && !t.includes("Parameter:"));
  const hasSeparateParam = paraTexts.some((t) => t.includes("Parameter:") && !t.includes("Sampling Error:"));
  const hasSeparateError = paraTexts.some((t) => t.includes("Sampling Error:") && !t.includes("Parameter:"));

  assert.ok(hasSeparatePop, "Population (N) is its own paragraph");
  assert.ok(hasSeparateSample, "Sample (n) is its own paragraph");
  assert.ok(hasSeparateStatistic, "Statistic is its own paragraph");
  assert.ok(hasSeparateParam, "Parameter is its own paragraph");
  assert.ok(hasSeparateError, "Sampling Error is its own paragraph");
});

// 5. Warnings detection & modelFromMarkdown
test("warnings are produced for stray \\text{x}, unbalanced $, unbalanced braces, and unknown environments", () => {
  const stray = formatDocument("Result is \\text{x} here.");
  assert.ok(
    stray.warnings.some((w) => w.includes("\\text")),
    `Expected warning for stray \\text{x}, got: ${JSON.stringify(stray.warnings)}`
  );

  const sttModel = formatDocument(rawStt251);
  assert.ok(
    sttModel.warnings.some((w) => w.includes("\\text")),
    `Expected warning for \\text{Error} in raw-stt251, got: ${JSON.stringify(sttModel.warnings)}`
  );

  const unbalancedDollar = modelFromMarkdown("Broken inline $x + y math");
  assert.ok(unbalancedDollar.warnings.some((w) => w.includes("$")));

  const unbalancedBrace = modelFromMarkdown("Broken brace $\\frac{a}{b$");
  assert.ok(unbalancedBrace.warnings.some((w) => w.toLowerCase().includes("brace")));

  const unknownEnv = modelFromMarkdown("$$\n\\begin{mysteryenv} x \\end{mysteryenv}\n$$");
  assert.ok(unknownEnv.warnings.some((w) => w.includes("mysteryenv")));
});

// 6. Stats correctness (words exclude math)
test("stats counts words (excluding math), headings, paragraphs, formulas, tables, lists", () => {
  const sample = [
    "# Main Title",
    "",
    "Hello `inlineCode` world with $x^2 + y^2$.",
    "",
    "$$",
    "E = mc^2",
    "$$",
    "",
    "- Item one",
    "- Item two",
    "",
    "| A | B |",
    "| - | - |",
    "| 1 | 2 |",
  ].join("\n");

  const model = modelFromMarkdown(sample);
  assert.equal(model.title, "Main Title");
  assert.equal(model.stats.headings, 1);
  assert.equal(model.stats.paragraphs, 1);
  assert.equal(model.stats.formulas, 2);
  assert.equal(model.stats.lists, 1);
  assert.equal(model.stats.tables, 1);
  // "Main", "Title" (2) + "Hello", "inlineCode", "world", "with", "." (5? '.' is punctuation token if split by whitespace)
  assert.equal(model.stats.words, 14, `words=${model.stats.words}`);
});

// 7. XSS payloads render as inert text
test("XSS payloads in notes render as inert text", () => {
  const xssNotes = [
    "<script>alert(1)</script>",
    "",
    "<img src=x onerror=alert(2)>",
    "",
    "[x](javascript:alert(3))",
    "",
    "<svg onload=alert(4)>",
    "",
    "$\\href{javascript:alert(5)}{x}$",
  ].join("\n");

  const model = formatDocument(xssNotes);
  const blocks = renderDocumentBlocks(model.markdown);
  const joined = blocks.join("\n");

  assert.ok(!/<script\b/i.test(joined), "No <script> tag emitted");
  assert.ok(!/\bonerror\s*=/i.test(joined) || joined.includes("&lt;img"), "No active onerror attribute");
  assert.ok(!/<img\b/i.test(joined), "No raw <img> tag emitted");
  assert.ok(!/<svg\b/i.test(joined), "No raw <svg> tag emitted");
  assert.ok(!/href\s*=\s*["']\s*javascript:/i.test(joined), "No javascript: href emitted");
  assert.ok(joined.includes("&lt;script&gt;"), "Script tag escaped as inert text");
});

// 8. documentCss builds exclusively from DOCUMENT_STYLE
test("documentCss emits DOCUMENT_STYLE values", () => {
  const css = documentCss();
  assert.ok(css.includes("210mm 297mm"));
  assert.ok(css.includes("Times New Roman"));
  assert.ok(css.includes("Noto Sans Bengali"));
  assert.ok(css.includes("Consolas"));
  assert.ok(css.includes("12pt"));
  assert.ok(css.includes("line-height: 2;"));
  assert.ok(css.includes("text-indent: 0in;"));
});

// 9. Pure src/shared check: no react, express, fs, or document/window access
test("no file under src/shared imports react, express, fs, or touches document/window", () => {
  const sharedRoot = path.join(process.cwd(), "src/shared");
  const files: string[] = [];
  const walkDir = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walkDir(full);
      else if (/\.(ts|tsx|js|jsx)$/.test(entry.name)) files.push(full);
    }
  };
  walkDir(sharedRoot);
  assert.ok(files.length > 0);

  for (const file of files) {
    const content = fs.readFileSync(file, "utf-8");
    // Strip block comments and single-line comments before scanning code tokens
    const codeOnly = content
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");

    assert.ok(
      !/from\s+["'](?:react|express|fs|node:fs)["']/.test(codeOnly),
      `Forbidden import in ${file}`
    );
    assert.ok(
      !/\brequire\s*\(\s*["'](?:react|express|fs|node:fs)["']\s*\)/.test(codeOnly),
      `Forbidden require in ${file}`
    );
    assert.ok(!/\bwindow\b/.test(codeOnly), `Forbidden 'window' reference in ${file}`);
    assert.ok(!/\bdocument\s*\.\s*[a-zA-Z_$]/.test(codeOnly), `Forbidden 'document.' access in ${file}`);
    assert.ok(!/\btypeof\s+document\b/.test(codeOnly), `Forbidden 'typeof document' in ${file}`);
  }
});

console.log(`\nPhase 1 tests: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
