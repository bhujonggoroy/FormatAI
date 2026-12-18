/**
 * FormatAI regression guard.  Run:  npm test
 * Locks in the invariants that keep PREVIEW == DOCX == PDF input.  Any future change that breaks
 * one of these must be fixed (not the test) unless the product rule itself intentionally changes.
 */
import fs from "node:fs";
import http from "node:http";
import JSZip from "jszip";
import { SAMPLE_NOTES } from "../src/data/samples.ts";
import { cleanClientSideNotebookLM, formatAcademicExamBankDocument } from "../src/utils/cleaner.ts";
import { wrapBareMathEnvironments } from "../src/utils/mathBlocks.ts";
import { standardizeMathToLatex, stripCitationBrackets } from "../src/utils/mathNormalize.ts";
import { skillRegistry } from "../src/skills/registry.ts";
import { formatDocument } from "../src/shared/formatDocument.ts";
import { renderDocumentBlocks } from "../src/shared/documentHtml.ts";
import { buildDocxFromModel } from "../src/server/docx/modelToDocx.ts";
import { createServerApp } from "../server.backend.ts";
import { assertSafeEndpoint } from "../src/server/ai/safeUrl.ts";
import { parseMarkdown, walk } from "../src/shared/markdown/ast.ts";

process.env.RATE_LIMIT_MAX = process.env.RATE_LIMIT_MAX || "20";
const MUTATE = process.env.REGRESSION_MUTATE === "1"; // proves the tests can fail (must NOT be used in CI)
let failures = 0;
const check = (ok: boolean, name: string, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${!ok && detail ? "  -> " + detail : ""}`);
};

// compare on lowercase letters+digits only, with math removed (math lives in OMML, text in <w:t>)
const stripMath = (s: string) => s.replace(/\$\$[\s\S]*?\$\$/g, " ").replace(/\$[^$\n]*\$/g, " ");
const decode = (s: string) => s.replace(/&apos;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const norm = (s: string) => decode(stripMath(s)).replace(/\\[a-zA-Z]+/g, "").toLowerCase().replace(/[^a-z0-9]/g, "");
async function docxText(buf: Buffer) {
  const zip = await JSZip.loadAsync(buf);
  const xml = await zip.file("word/document.xml")!.async("string");
  const text = [...xml.matchAll(/<w:t[^>]*>([^<]*)<\/w:t>/g)].map((m) => m[1]).join(" ");
  const all = [...xml.matchAll(/<(?:w|m):t[^>]*>([^<]*)<\/(?:w|m):t>/g)].map((m) => m[1]).join(" ");
  return { xml, text, all };
}

const ids = skillRegistry.getEnabledSkillIds();
for (const s of SAMPLE_NOTES) {
  const tag = `[${s.id}]`;
  const model = formatDocument(s.text, s.title);
  const preview = MUTATE ? cleanClientSideNotebookLM(s.text, "auto", ids) : model.markdown;

  check(!/\*{4,}/.test(preview), `${tag} preview has no stray ****`);
  check(wrapBareMathEnvironments(preview) === preview, `${tag} preview has no bare multi-line math environment`);
  check(formatDocument(preview, s.title).markdown === preview, `${tag} formatDocument is idempotent`);

  // Build canonical DOCX from DocumentModel
  const docxBuf = await buildDocxFromModel(model);
  check(docxBuf.subarray(0, 2).toString() === "PK", `${tag} docx is a valid zip`);
  const { xml: docxXml, text: docxPlainRaw } = await docxText(docxBuf);
  const docxPlain = norm(docxPlainRaw);

  const headings = preview.split("\n").filter((l) => /^#{1,3}\s/.test(l)).map((l) => norm(l.replace(/^#+\s*/, "")));
  const missingHeadings = headings.filter((h) => h.length > 3 && !docxPlain.includes(h.slice(0, 20)));
  check(missingHeadings.length === 0, `${tag} every preview heading is in docx`, missingHeadings.slice(0, 2).join(" | "));

  const lastLine = norm([...preview.split("\n")].reverse().find((l) => norm(l).length > 12) || "");
  check(lastLine === "" || docxPlain.includes(lastLine.slice(0, 20)), `${tag} docx is not truncated`, lastLine.slice(0, 40));

  if (/\\begin\{(b|p|v)?matrix\}/.test(preview)) {
    check(docxXml.includes("<m:m>"), `${tag} matrices are real Word matrices`);
  }
  check(!/\*{3,}|\\begin\{|\$\$/.test(docxPlainRaw), `${tag} has no raw markup leaked into docx text`);

  // Shared markdown AST & HTML verification
  let ast: ReturnType<typeof parseMarkdown> | null = null;
  let parseThrew = false;
  try {
    ast = parseMarkdown(preview);
  } catch {
    parseThrew = true;
  }
  check(!parseThrew && !!ast, `${tag} parseMarkdown(model.markdown) does not throw`);

  let astHeadings = 0;
  let astTables = 0;
  let astMath = 0;
  let inlineFromDoubleDollar = 0;
  if (ast) {
    walk(ast, (node) => {
      if (node.type === "heading") astHeadings++;
      if (node.type === "table") astTables++;
      if (node.type === "math" || node.type === "inlineMath") astMath++;
      if (node.type === "inlineMath" && (node as { position?: { start: { offset: number }; end: { offset: number } } }).position) {
        const pos = (node as { position: { start: { offset: number }; end: { offset: number } } }).position;
        const raw = preview.slice(pos.start.offset, pos.end.offset).trim();
        if (raw.startsWith("$$") && raw.endsWith("$$")) {
          inlineFromDoubleDollar++;
        }
      }
    });
  }

  const headingLines = preview.split("\n").filter((l) => l.trim().startsWith("#")).length;
  check(inlineFromDoubleDollar === 0, `${tag} contains no inlineMath whose value came from a $$ line`);
  check(astHeadings === headingLines, `${tag} heading count (${astHeadings}) equals lines starting with # (${headingLines})`);

  const html = renderDocumentBlocks(preview).join("\n");
  const htmlHeadings = (html.match(/<h[1-6]\b/g) || []).length;
  const htmlTables = (html.match(/<table\b[^>]*class="[^"]*\bdoc-table\b/g) || []).length;
  const htmlMath =
    (html.match(/class="doc-math-display"/g) || []).length +
    (html.match(/class="doc-math-inline"/g) || []).length;
  check(
    htmlHeadings === astHeadings && htmlTables === astTables && htmlMath === astMath,
    `${tag} shared HTML renderer matches AST (headings=${astHeadings}, tables=${astTables}, math=${astMath})`,
    `html(h=${htmlHeadings},t=${htmlTables},m=${htmlMath}) vs ast(h=${astHeadings},t=${astTables},m=${astMath})`
  );
}

// Negative controls: the detectors above must actually flag the exact defects this project used to have.
const badPreview = "**(a)** Given:\nA = \\begin{bmatrix}\n2 & 1 \\\\ 3 & 4\n\\end{bmatrix}\n\n****Repeated Question:** ** Identical to 2021 Q1\n";
check(/\*{4,}/.test(badPreview), "control: stray **** detector fires on known-bad text");
check(wrapBareMathEnvironments(badPreview) !== badPreview, "control: bare-math-environment detector fires on known-bad text");
check(/\$\$A = \\begin\{bmatrix\} 2 & 1 \\\\ 3 & 4 \\end\{bmatrix\}\$\$/.test(wrapBareMathEnvironments(badPreview)), "control: wrapper repairs the known-bad matrix into one $$ block");

// End-to-end through POST /api/v2/export: the markdown the client sends must come back unmodified in the docx.
const server = http.createServer(createServerApp());
await new Promise<void>((r) => server.listen(0, r));
const port = (server.address() as any).port;
const md = "## Section\n\n**(a)** Given:\n\n$$A = \\begin{bmatrix} 1 & 2 \\\\ 3 & 4 \\end{bmatrix}$$\n\n**Repeated Question:** Identical to 2021 Q1.\n\nFinal sentence here.\n";
const res = await fetch(`http://127.0.0.1:${port}/api/v2/export`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ format: "docx", markdown: md, title: "t" }),
});
const out = Buffer.from(await res.arrayBuffer());
const e2e = res.ok ? await docxText(out) : { xml: "", text: "", all: "" };
check(res.status === 200, "e2e /api/v2/export returns 200", String(res.status));
check(e2e.xml.includes("<m:m>") && /final sentence here/i.test(e2e.text), "e2e export keeps preview markdown intact (matrix + last line)");
check(!/\*{2}Repeated|\*{3,}/.test(e2e.text), "e2e export has no stray ** markers");

// SSRF assertSafeEndpoint checks
const throwsSafeEndpoint = (url: string): boolean => {
  try {
    assertSafeEndpoint(url);
    return false;
  } catch {
    return true;
  }
};
check(throwsSafeEndpoint("http://169.254.169.254/"), "assertSafeEndpoint rejects http://169.254.169.254/");
check(throwsSafeEndpoint("https://metadata.google.internal/"), "assertSafeEndpoint rejects https://metadata.google.internal/");
check(throwsSafeEndpoint("http://localhost:11434"), "assertSafeEndpoint rejects http://localhost:11434");
check(throwsSafeEndpoint("https://10.0.0.5/"), "assertSafeEndpoint rejects https://10.0.0.5/");
check(!throwsSafeEndpoint("https://api.openai.com/v1"), "assertSafeEndpoint accepts https://api.openai.com/v1");

// Rate limiting check: 40 rapid POSTs to /api/v2/export must end with a 429
let hit429 = false;
let last429Msg = "";
for (let i = 0; i < 40; i++) {
  const r = await fetch(`http://127.0.0.1:${port}/api/v2/export`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ format: "docx", markdown: md, title: "t" }),
  });
  if (r.status === 429) {
    hit429 = true;
    const body = (await r.json().catch(() => ({}))) as any;
    last429Msg = body?.error || "";
    break;
  }
}
check(hit429, "40 rapid POSTs to /api/v2/export end with a 429");
check(last429Msg === "Too many requests. Please try again later.", "rate limit 429 message matches expectation");

// AI routes return 404 by default when AI_ENABLED is not "true"
const disabledAiTestRes = await fetch(`http://127.0.0.1:${port}/api/ai/test`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ providerId: "formatai" }),
});
const disabledCleanRes = await fetch(`http://127.0.0.1:${port}/api/preview-clean`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ text: "hello" }),
});
check(
  disabledAiTestRes.status === 404 && disabledCleanRes.status === 404,
  "AI routes return 404 by default when AI_ENABLED is unset"
);

// Route table snapshot verification
function extractRoutes(app: any): string[] {
  const routes: string[] = [];
  function walkStack(stack: any[], prefix = "") {
    for (const layer of stack) {
      if (layer.route) {
        const routePath = (prefix + layer.route.path).replace(/\/+/g, "/");
        for (const method of Object.keys(layer.route.methods)) {
          routes.push(`${method.toUpperCase()} ${routePath}`);
        }
      } else if (layer.name === "router" && layer.handle?.stack) {
        let p = prefix;
        if (layer.regexp && !layer.regexp.fast_slash) {
          const match = layer.regexp.source
            .replace("^\\/", "/")
            .replace("\\/?(?=\\/|$)", "")
            .replace(/\\\//g, "/")
            .replace(/\^/g, "")
            .replace(/\$$/g, "");
          p = (prefix + match).replace(/\/+/g, "/");
        }
        walkStack(layer.handle.stack, p);
      }
    }
  }
  if (app?._router?.stack) {
    walkStack(app._router.stack);
  }
  return Array.from(new Set(routes)).sort();
}

const expectedRoutesRaw = fs.readFileSync("tests/routes.snapshot.json", "utf-8");
const expectedRoutes: string[] = JSON.parse(expectedRoutesRaw);
const actualRoutes = extractRoutes(createServerApp());
const addedRoutes = actualRoutes.filter((r) => !expectedRoutes.includes(r));
const removedRoutes = expectedRoutes.filter((r) => !actualRoutes.includes(r));
check(
  addedRoutes.length === 0 && removedRoutes.length === 0,
  "route table matches tests/routes.snapshot.json",
  addedRoutes.length > 0 || removedRoutes.length > 0
    ? `Added: [${addedRoutes.join(", ")}], Removed: [${removedRoutes.join(", ")}]`
    : ""
);

server.close();

// Exam-bank question header regression checks (leading ./)/: consumed, Bengali digits normalized)
const expectedQ1 = "### Question 1\n\nFind $\\operatorname{rank}(A)$ [5 Marks]";
const qHeaderCases: Array<[string, string]> = [
  ["Q1.", "Q1. Find rank(A) [5]"],
  ["Q1)", "Q1) Find rank(A) [5]"],
  ["Q 1.", "Q 1. Find rank(A) [5]"],
  ["Question 1.", "Question 1. Find rank(A) [5]"],
  ["Question 1:", "Question 1: Find rank(A) [5]"],
  ["Bengali প্রশ্ন ১.", "প্রশ্ন ১. Find rank(A) [5]"],
];
for (const [label, input] of qHeaderCases) {
  const outExam = cleanClientSideNotebookLM(input, "exam_bank", ids);
  const outAuto = cleanClientSideNotebookLM(input, "auto", ids);
  const outDirect = formatAcademicExamBankDocument([input]).join("\n");
  check(
    outExam === expectedQ1 && outAuto === expectedQ1 && outDirect === expectedQ1,
    `exam-bank question header [${label}] consumes delimiter cleanly`,
    `got exam=${JSON.stringify(outExam)}, auto=${JSON.stringify(outAuto)}, direct=${JSON.stringify(outDirect)}`
  );
  check(
    cleanClientSideNotebookLM(outExam, "exam_bank", ids) === outExam,
    `exam-bank question header [${label}] is idempotent`
  );
}
check(
  cleanClientSideNotebookLM("প্রশ্ন ১২. Find rank(A) [5]", "exam_bank", ids) ===
    "### Question 12\n\nFind $\\operatorname{rank}(A)$ [5 Marks]",
  "exam-bank multi-digit Bengali question header (প্রশ্ন ১২.) maps to Question 12"
);
check(
  cleanClientSideNotebookLM("1.5 is a constant", "exam_bank", ids) === "1.5 is a constant",
  "exam-bank does not misparse decimal 1.5 as Question 1"
);

// Exam-bank marks normalization regression checks (ASCII & Bengali digits, নম্বর, pts, sums)
const marksCases: Array<[string, string, string]> = [
  ["Bengali [১০]", "Question 2: Prove it [১০]", "### Question 2\n\nProve it [10 Marks]"],
  ["ASCII [5]", "Question 2: Prove it [5]", "### Question 2\n\nProve it [5 Marks]"],
  ["ASCII [5 marks]", "Question 2: Prove it [5 marks]", "### Question 2\n\nProve it [5 Marks]"],
  ["Bengali [৫ নম্বর]", "Question 2: Prove it [৫ নম্বর]", "### Question 2\n\nProve it [5 Marks]"],
  ["Sum [3+2]", "Question 2: Prove it [3+2]", "### Question 2\n\nProve it [3+2 Marks]"],
  ["Pts [5 pts]", "Question 2: Prove it [5 pts]", "### Question 2\n\nProve it [5 Marks]"],
  ["Bengali parens (১০)", "Question 2: Prove it (১০)", "### Question 2\n\nProve it [10 Marks]"],
  [
    "Multi-line sub-questions with Bengali marks",
    "Question 2:\n(a) Prove it [১০]\n(b) Derive $\\sqrt[3]{x}$ [৫ নম্বর]",
    "### Question 2\n\n**(a)** Prove it [10 Marks]\n\n**(b)** Derive $\\sqrt[3]{x}$ [5 Marks]",
  ],
];
for (const [label, input, expected] of marksCases) {
  const outExam = cleanClientSideNotebookLM(input, "exam_bank", ids);
  const outAuto = cleanClientSideNotebookLM(input, "auto", ids);
  check(
    outExam === expected && outAuto === expected,
    `exam-bank marks [${label}] kept and normalized`,
    `got exam=${JSON.stringify(outExam)}, auto=${JSON.stringify(outAuto)}`
  );
  check(
    cleanClientSideNotebookLM(outExam, "exam_bank", ids) === outExam,
    `exam-bank marks [${label}] is idempotent`
  );
}

// stripCitationBrackets / standardizeMathToLatex keep marks on question-like lines while stripping prose citations
check(
  stripCitationBrackets("Question 2: Prove it [১০]") === "Question 2: Prove it [১০]" &&
    standardizeMathToLatex("Question 2: Prove it [১০]") === "Question 2: Prove it [১০]",
  "standardizeMathToLatex & stripCitationBrackets preserve [১০] on question-like lines"
);
check(
  stripCitationBrackets("### Question 2\n\nProve it [১০]") === "### Question 2\n\nProve it [১০]",
  "stripCitationBrackets preserves [১০] inside question blocks"
);
check(
  stripCitationBrackets("See literature [15] and [২০, ২১].") === "See literature  and .",
  "stripCitationBrackets still strips prose citation brackets"
);

// Blank line / paragraph break preservation in cleanClientSideNotebookLM ("auto" mode)
const paraInput = "Title\n\nFirst paragraph.\n\nSecond paragraph.";
check(
  cleanClientSideNotebookLM(paraInput, "auto", ids) === paraInput,
  "cleanClientSideNotebookLM preserves blank lines between paragraphs in auto mode"
);
check(
  cleanClientSideNotebookLM("Intro\n\n- Item 1\n- Item 2\n\nOutro", "auto", ids) ===
    "Intro\n\n- Item 1\n- Item 2\n\nOutro",
  "cleanClientSideNotebookLM preserves blank lines around lists in auto mode"
);
check(
  cleanClientSideNotebookLM("Intro\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\nOutro", "auto", ids) ===
    "Intro\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\nOutro",
  "cleanClientSideNotebookLM preserves blank lines around tables in auto mode"
);
check(
  cleanClientSideNotebookLM("Intro\n\n$$\nx = 1\n$$\n\nOutro", "auto", ids) ===
    "Intro\n\n$$\nx = 1\n$$\n\nOutro",
  "cleanClientSideNotebookLM preserves blank lines around $$ blocks in auto mode"
);

console.log(failures === 0 ? "\nALL REGRESSION CHECKS PASSED" : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
