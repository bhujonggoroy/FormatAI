/**
 * FormatAI regression guard.  Run:  npm test      (= tsx tests/regression.ts)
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
import { buildDocxFromMarkdown } from "../src/server/docxService.ts";
import {
  generateLaTeXDocument,
  generateMarkdownDocument,
  generatePlainTextDocument,
} from "../src/server/exportService.ts";
import { createServerApp } from "../server.backend.ts";
import { assertSafeEndpoint } from "../src/server/ai/safeUrl.ts";
import { parseMarkdown, walk, plainText } from "../src/shared/markdown/ast.ts";
import {
  countLegacyPreviewBlocks,
  countAstPreviewBlocks,
} from "../src/components/astPreviewRenderer.tsx";
import { aiRequestManager } from "../src/server/ai/AIRequestManager.ts";
import { resolveAIEngineMode } from "../src/server/ai/types.ts";

process.env.RATE_LIMIT_MAX = process.env.RATE_LIMIT_MAX || "20";
process.env.AI_TOOL_RATE_LIMIT_MAX = process.env.AI_TOOL_RATE_LIMIT_MAX || "5";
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

const goldenDiffsContent = fs.existsSync("tests/golden-diffs.md")
  ? fs.readFileSync("tests/golden-diffs.md", "utf-8")
  : "";

function formatDiffSnippet(legacyText: string, astText: string): string {
  let i = 0;
  while (i < legacyText.length && i < astText.length && legacyText[i] === astText[i]) i++;
  const start = Math.max(0, i - 25);
  const legSnippet = legacyText.slice(start, i + 35);
  const astSnippet = astText.slice(start, i + 35);
  return `Diff at offset ${i}:\n    legacy: "...${legSnippet}..."\n       ast: "...${astSnippet}..."`;
}

const ids = skillRegistry.getEnabledSkillIds();
for (const s of SAMPLE_NOTES) {
  const tag = `[${s.id}]`;
  const preview = cleanClientSideNotebookLM(s.text, "auto", ids);

  check(!/\*{4,}/.test(preview), `${tag} preview has no stray ****`);
  check(wrapBareMathEnvironments(preview) === preview, `${tag} preview has no bare multi-line math environment`);

  // 1. Build Legacy DOCX
  process.env.DOCX_ENGINE = "legacy";
  const legacyBuf = await buildDocxFromMarkdown(preview, {
    title: s.title, fontFamily: "Times New Roman", accentColor: "1A365D",
    equationFormat: "native", enabledSkillIds: ids, skipPreprocess: !MUTATE,
  });
  check(legacyBuf.subarray(0, 2).toString() === "PK", `${tag} legacy docx is a valid zip`);
  const { xml: legXml, text: legText, all: legAll } = await docxText(legacyBuf);
  const legPlain = norm(legText);

  // 2. Build AST DOCX
  process.env.DOCX_ENGINE = "ast";
  const astBuf = await buildDocxFromMarkdown(preview, {
    title: s.title, fontFamily: "Times New Roman", accentColor: "1A365D",
    equationFormat: "native", enabledSkillIds: ids, skipPreprocess: !MUTATE,
  });
  delete process.env.DOCX_ENGINE; // Restore default ("ast")
  check(astBuf.subarray(0, 2).toString() === "PK", `${tag} ast docx is a valid zip`);
  const { xml: astXml, text: astText, all: astAll } = await docxText(astBuf);
  const astPlain = norm(astText);

  // Docx checks for both engines
  const headings = preview.split("\n").filter((l) => /^#{1,3}\s/.test(l)).map((l) => norm(l.replace(/^#+\s*/, "")));
  const legMissing = headings.filter((h) => h.length > 3 && !legPlain.includes(h.slice(0, 20)));
  const astMissing = headings.filter((h) => h.length > 3 && !astPlain.includes(h.slice(0, 20)));
  check(legMissing.length === 0, `${tag} every preview heading is in legacy docx`, legMissing.slice(0, 2).join(" | "));
  check(astMissing.length === 0, `${tag} every preview heading is in ast docx`, astMissing.slice(0, 2).join(" | "));

  const lastLine = norm([...preview.split("\n")].reverse().find((l) => norm(l).length > 12) || "");
  check(lastLine === "" || legPlain.includes(lastLine.slice(0, 20)), `${tag} legacy docx is not truncated`, lastLine.slice(0, 40));
  check(lastLine === "" || astPlain.includes(lastLine.slice(0, 20)), `${tag} ast docx is not truncated`, lastLine.slice(0, 40));

  if (/\\begin\{(b|p|v)?matrix\}/.test(preview)) {
    check(legXml.includes("<m:m>"), `${tag} legacy matrices are real Word matrices`);
    check(astXml.includes("<m:m>"), `${tag} ast matrices are real Word matrices`);
  }
  check(!/\*{3,}|\\begin\{|\$\$/.test(legText), `${tag} legacy has no raw markup leaked into docx text`);
  check(!/\*{3,}|\\begin\{|\$\$/.test(astText), `${tag} ast has no raw markup leaked into docx text`);

  // Golden test: comparison of extracted text (w:t and m:t, XML-decoded, normalized)
  const normLegAll = decode(legAll).trim().replace(/\s+/g, " ");
  const normAstAll = decode(astAll).trim().replace(/\s+/g, " ");
  const isIdentical = normLegAll === normAstAll;
  const isDocumentedInGoldenDiffs = goldenDiffsContent.includes(`\`${s.id}\``);

  if (isIdentical) {
    check(true, `${tag} legacy vs ast text are identical`);
  } else if (isDocumentedInGoldenDiffs) {
    console.log(`  [golden-diff] ${tag} ${formatDiffSnippet(normLegAll, normAstAll)}`);
    check(true, `${tag} text difference verified in tests/golden-diffs.md`);
  } else {
    check(false, `${tag} text differs between legacy and ast but is not in tests/golden-diffs.md`, formatDiffSnippet(normLegAll, normAstAll));
  }

  // Shared markdown AST regression verification
  let ast: any = null;
  let parseThrew = false;
  try {
    ast = parseMarkdown(cleanClientSideNotebookLM(s));
  } catch {
    parseThrew = true;
  }
  check(!parseThrew && !!ast, `${tag} parseMarkdown(cleanClientSideNotebookLM(sample)) does not throw`);

  let astHeadings = 0;
  let inlineFromDoubleDollar = 0;
  if (ast) {
    walk(ast, (node) => {
      if (node.type === "heading") astHeadings++;
      if (node.type === "inlineMath" && (node as any).position) {
        const pos = (node as any).position;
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

  // AST Preview Renderer vs Legacy Renderer Block Counts for every sample
  const legCounts = countLegacyPreviewBlocks(preview);
  const astCounts = countAstPreviewBlocks(preview);
  if (s.id === "calculus") {
    // Expected divergence (CommonMark behavior):
    // In raw calculus note, content is a single unspaced paragraph without blank lines separating text and LaTeX.
    // The legacy line-by-line renderer treated line 12 starting with `\int` as an isolated display math block (math=1).
    // The AST renderer strictly adheres to CommonMark AST specification, correctly parsing continuous lines without
    // blank boundaries as inline elements of a single paragraph (math=0 standalone block math).
    // This divergence is intentional, expected, and documented; neither legacy renderer nor AST parsing is modified.
    const calcMatch =
      legCounts.headings === astCounts.headings &&
      legCounts.tables === astCounts.tables &&
      legCounts.math === 1 &&
      astCounts.math === 0;
    check(
      calcMatch,
      `${tag} AST preview renderer vs legacy: headings (${astCounts.headings}) and tables (${astCounts.tables}) match; math diff reported (legacy: 1 vs ast: 0 due to unspaced paragraph)`
    );
  } else {
    const isMatch =
      legCounts.headings === astCounts.headings &&
      legCounts.tables === astCounts.tables &&
      legCounts.math === astCounts.math;
    check(
      isMatch,
      `${tag} AST preview renderer vs legacy: exact match on headings=${astCounts.headings}, tables=${astCounts.tables}, math=${astCounts.math}`,
      `legacy(h=${legCounts.headings},t=${legCounts.tables},m=${legCounts.math}) vs ast(h=${astCounts.headings},t=${astCounts.tables},m=${astCounts.math})`
    );
  }
}

// Exporter golden checks across 3 representative samples (TeX, Markdown, Plain Text)
const goldenSamples = [
  SAMPLE_NOTES.find((s) => s.id === "stt251-sampling-distributions")!,
  SAMPLE_NOTES.find((s) => s.id === "academic-exam-bank-sample")!,
  SAMPLE_NOTES.find((s) => s.id === "thermodynamics")!,
];

for (const s of goldenSamples) {
  const gTag = `[${s.id}]`;
  const gPreview = cleanClientSideNotebookLM(s.text, "auto", ids);

  // 1. TeX exporter golden check
  const tex = generateLaTeXDocument(gPreview, s.title);
  const texValid =
    tex.startsWith("\\documentclass[11pt,a4paper]{article}") &&
    tex.includes("\\begin{document}") &&
    tex.includes("\\maketitle") &&
    tex.includes("\\end{document}") &&
    !tex.includes("undefined");
  check(texValid, `${gTag} TeX exporter golden check: valid LaTeX document generated from AST`);

  // 2. Markdown exporter golden check
  const mdOut = generateMarkdownDocument(gPreview, s.title);
  const mdValid =
    mdOut.startsWith("# ") &&
    !mdOut.includes("undefined") &&
    mdOut.length > 50;
  check(mdValid, `${gTag} Markdown exporter golden check: valid standardized Markdown generated from AST`);

  // 3. Plain Text exporter golden check
  const txt = generatePlainTextDocument(gPreview, s.title);
  const txtValid =
    txt.startsWith("===") &&
    txt.includes("===") &&
    !txt.includes("undefined") &&
    txt.length > 50;
  check(txtValid, `${gTag} Plain Text exporter golden check: valid formatted ASCII/Unicode text generated from AST`);
}

// Negative controls: the detectors above must actually flag the exact defects this project used to have.
const badPreview = "**(a)** Given:\nA = \\begin{bmatrix}\n2 & 1 \\\\ 3 & 4\n\\end{bmatrix}\n\n****Repeated Question:** ** Identical to 2021 Q1\n";
check(/\*{4,}/.test(badPreview), "control: stray **** detector fires on known-bad text");
check(wrapBareMathEnvironments(badPreview) !== badPreview, "control: bare-math-environment detector fires on known-bad text");
check(/\$\$A = \\begin\{bmatrix\} 2 & 1 \\\\ 3 & 4 \\end\{bmatrix\}\$\$/.test(wrapBareMathEnvironments(badPreview)), "control: wrapper repairs the known-bad matrix into one $$ block");

// End-to-end through the real HTTP route: the markdown the client sends must come back unmodified in the docx.
const server = http.createServer(createServerApp());
await new Promise<void>((r) => server.listen(0, r));
const port = (server.address() as any).port;
const md = "## Section\n\n**(a)** Given:\n\n$$A = \\begin{bmatrix} 1 & 2 \\\\ 3 & 4 \\end{bmatrix}$$\n\n**Repeated Question:** Identical to 2021 Q1.\n\nFinal sentence here.\n";
const res = await fetch(`http://127.0.0.1:${port}/api/export?format=docx`, {
  method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ text: "raw", cleanedMarkdown: md, title: "t" }),
});
const out = Buffer.from(await res.arrayBuffer());
const e2e = res.ok ? await docxText(out) : { xml: "", text: "", all: "" };
check(res.status === 200, "e2e /api/export returns 200", String(res.status));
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

// Rate limiting check: 40 rapid POSTs to /api/export must end with a 429
let hit429 = false;
let last429Msg = "";
for (let i = 0; i < 40; i++) {
  const r = await fetch(`http://127.0.0.1:${port}/api/export?format=docx`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text: "test", cleanedMarkdown: md, title: "t" }),
  });
  if (r.status === 429) {
    hit429 = true;
    const body = (await r.json().catch(() => ({}))) as any;
    last429Msg = body?.error || "";
    break;
  }
}
check(hit429, "40 rapid POSTs to /api/export end with a 429");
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

// Enable AI_ENABLED only for legacy AI rate-limit & engine-mode fallback regression checks
const prevAiEnabled = process.env.AI_ENABLED;
process.env.AI_ENABLED = "true";

// Check that model-test burst does not block document routes
let lastTestStatus = 0;
for (let i = 0; i < 8; i++) {
  const r = await fetch(`http://127.0.0.1:${port}/api/ai/test`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ providerId: "formatai" }),
  });
  lastTestStatus = r.status;
}
const cleanRes = await fetch(`http://127.0.0.1:${port}/api/preview-clean`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ text: "hello" }),
});
check(
  lastTestStatus === 429 && cleanRes.status !== 429,
  "model-test burst does not block document routes"
);

// Engine mode regression tests
let mockCallCount = 0;
const testSpyProvider: any = {
  id: "test_spy_provider",
  name: "Test Spy Provider",
  getModels: async () => ["test-model"],
  test: async () => true,
  generate: async () => {
    mockCallCount++;
    return { text: "Generated text", inputTokens: 10, outputTokens: 10 };
  },
  classifyError: () => "unknown",
};
aiRequestManager.registerCustomAdapter(testSpyProvider);

// 1. formatai_only never calls a provider.
const formataiOnlyRes = await fetch(`http://127.0.0.1:${port}/api/preview-clean`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    text: "Sample test note for formatai_only",
    aiConfig: { aiEngineMode: "formatai_only" },
    userProviders: [
      {
        id: "test_spy_provider",
        enabled: true,
        selectedModel: "test-model",
        apiKeys: [{ id: "k1", name: "Key 1", key: "test-key", enabled: true }],
      },
    ],
  }),
});
const formataiOnlyBody = (await formataiOnlyRes.json()) as any;
check(
  formataiOnlyRes.status === 200 &&
  mockCallCount === 0 &&
  formataiOnlyBody.engine_used === "formatai" &&
  formataiOnlyBody.ai_skipped_reason === "mode_formatai_only",
  "formatai_only never calls a provider"
);

// 2. others_only with zero providers returns engine_used "formatai" and a non-null ai_skipped_reason, with no exception.
const othersOnlyRes = await fetch(`http://127.0.0.1:${port}/api/preview-clean`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    text: "Sample test note for others_only",
    aiConfig: { aiEngineMode: "others_only" },
    userProviders: [
      {
        id: "test_spy_provider",
        enabled: false,
        apiKeys: [],
      },
    ],
  }),
});
const othersOnlyBody = (await othersOnlyRes.json()) as any;
check(
  othersOnlyRes.status === 200 &&
  othersOnlyBody.engine_used === "formatai" &&
  othersOnlyBody.ai_skipped_reason !== null,
  "others_only with zero providers returns engine_used \"formatai\" and a non-null ai_skipped_reason, with no exception"
);

// 3. formatai_and_others with all providers failing returns FormatAI result.
const failingProvider: any = {
  id: "test_failing_provider",
  name: "Test Failing Provider",
  getModels: async () => ["failing-model"],
  test: async () => true,
  generate: async () => {
    throw new Error("Provider simulated failure");
  },
  classifyError: () => "server_error",
};
aiRequestManager.registerCustomAdapter(failingProvider);

const allFailingRes = await fetch(`http://127.0.0.1:${port}/api/preview-clean`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    text: "# Test Heading\n\nSome math $x = 1$.",
    aiConfig: { aiEngineMode: "formatai_and_others" },
    userProviders: [
      {
        id: "test_failing_provider",
        enabled: true,
        selectedModel: "failing-model",
        apiKeys: [{ id: "k1", name: "Key 1", key: "fail-key", enabled: true }],
      },
    ],
  }),
});
const allFailingBody = (await allFailingRes.json()) as any;
check(
  allFailingRes.status === 200 &&
  allFailingBody.engine_used === "formatai" &&
  allFailingBody.ai_skipped_reason === "all_failed" &&
  typeof allFailingBody.cleaned_markdown === "string" &&
  allFailingBody.cleaned_markdown.length > 0,
  "formatai_and_others with all providers failing returns FormatAI result"
);

// 4. formatai_and_others with a working mock provider returns "ai".
const workingMockProvider: any = {
  id: "test_working_provider",
  name: "Test Working Provider",
  getModels: async () => ["working-model"],
  test: async () => true,
  generate: async (req: any) => {
    const promptText = typeof req?.prompt === "string" ? req.prompt : "";
    const baselineMatch = promptText.match(/## 1\. FORMATAI BASELINE DOCUMENT[\s\S]*?:([\s\S]*?)(?:---|\n## 2|$)/);
    const textToReturn = baselineMatch && baselineMatch[1].trim() ? baselineMatch[1].trim() : "Simple test line.";
    return { text: textToReturn, inputTokens: 10, outputTokens: 10 };
  },
  classifyError: () => "unknown",
};
aiRequestManager.registerCustomAdapter(workingMockProvider);

const workingMockRes = await fetch(`http://127.0.0.1:${port}/api/preview-clean`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    text: "Simple test line without any blocks.",
    aiConfig: { aiEngineMode: "formatai_and_others" },
    userProviders: [
      {
        id: "test_working_provider",
        enabled: true,
        selectedModel: "working-model",
        apiKeys: [{ id: "k1", name: "Key 1", key: "work-key", enabled: true }],
      },
    ],
  }),
});
const workingMockBody = (await workingMockRes.json()) as any;
check(
  workingMockRes.status === 200 &&
  workingMockBody.engine_used === "ai" &&
  workingMockBody.ai_skipped_reason === null,
  "formatai_and_others with a working mock provider returns \"ai\""
);

if (prevAiEnabled === undefined) {
  delete process.env.AI_ENABLED;
} else {
  process.env.AI_ENABLED = prevAiEnabled;
}

// 5. legacy settings map correctly; unknown mode falls back to default.
const legacyMapChecks =
  resolveAIEngineMode({ activeProviderId: "formatai" }) === "formatai_only" &&
  resolveAIEngineMode({ activeProviderId: "local" }) === "formatai_only" &&
  resolveAIEngineMode({ mode: "no_ai" }) === "formatai_only" &&
  resolveAIEngineMode({ mode: "formatai" }) === "formatai_only" &&
  resolveAIEngineMode({ aiEngineMode: "unknown_bogus_mode" }) === "formatai_and_others" &&
  resolveAIEngineMode({}) === "formatai_and_others" &&
  resolveAIEngineMode(undefined) === "formatai_and_others" &&
  resolveAIEngineMode({ aiEngineMode: "others_only" }) === "others_only" &&
  resolveAIEngineMode({ aiEngineMode: "formatai_only" }) === "formatai_only" &&
  resolveAIEngineMode({ aiEngineMode: "formatai_and_others" }) === "formatai_and_others";
check(legacyMapChecks, "legacy settings map correctly; unknown mode falls back to default");

// Route table snapshot verification
function extractRoutes(app: any): string[] {
  const routes: string[] = [];
  function walk(stack: any[], prefix = "") {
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
        walk(layer.handle.stack, p);
      }
    }
  }
  if (app?._router?.stack) {
    walk(app._router.stack);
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
