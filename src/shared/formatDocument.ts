import type { Parent, Root } from "mdast";
import { parseMarkdown, plainText, walk } from "./markdown/ast";
import { cleanClientSideNotebookLM } from "../utils/cleaner";
import { wrapBareMathEnvironments } from "../utils/mathBlocks";

export interface DocumentStats {
  words: number;
  chars: number;
  lines: number;
  formulas: number;
  headings: number;
  paragraphs: number;
  tables: number;
  lists: number;
}

export interface DocumentModel {
  version: 1;
  title: string;
  markdown: string;
  stats: DocumentStats;
  warnings: string[];
}

/**
 * Safe subset of formatting skills that normalize math/typography/tables
 * without rewriting or inventing the author's words.
 */
const PRESERVE_TEXT_SKILL_IDS = [
  "math-docx",
  "pandoc-math-docx",
  "stat-notation-docx",
  "scientific-docx",
  "chem-equation-skill",
  "academic-manuscript",
  "latex-table-formatter",
  "citation-referencing-skill",
  "markdown-cleaner-typography-skill",
];

const KNOWN_MATH_ENVIRONMENTS = new Set([
  "equation",
  "equation*",
  "align",
  "align*",
  "aligned",
  "alignat",
  "alignat*",
  "alignedat",
  "gather",
  "gather*",
  "gathered",
  "multline",
  "multline*",
  "split",
  "cases",
  "dcases",
  "rcases",
  "matrix",
  "pmatrix",
  "bmatrix",
  "Bmatrix",
  "vmatrix",
  "Vmatrix",
  "smallmatrix",
  "array",
  "subarray",
  "CD",
  "eqnarray",
  "eqnarray*",
  "flalign",
  "flalign*",
]);

function deriveTitle(ast: Root, markdown: string, explicitTitle?: string): string {
  const trimmedExplicit = explicitTitle?.trim();
  if (trimmedExplicit) return trimmedExplicit;

  for (const child of ast.children) {
    if (child.type === "heading") {
      const headingText = plainText(child).trim();
      if (headingText) return headingText.slice(0, 120);
    }
  }

  const firstNonEmpty = markdown
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  if (firstNonEmpty) {
    return firstNonEmpty.replace(/^#+\s*/, "").slice(0, 80);
  }

  return "Untitled Document";
}

function countWordsInText(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed
    .split(/\s+/)
    .filter((token) => /[\p{L}\p{N}]/u.test(token)).length;
}

function computeStats(markdown: string, ast: Root): DocumentStats {
  let words = 0;
  let formulas = 0;
  let headings = 0;
  let paragraphs = 0;
  let tables = 0;
  let lists = 0;

  walk(ast, (node, parent?: Parent) => {
    switch (node.type) {
      case "text":
      case "inlineCode":
        if ("value" in node && typeof node.value === "string") {
          words += countWordsInText(node.value);
        }
        break;
      case "math":
      case "inlineMath":
        formulas++;
        break;
      case "heading":
        headings++;
        break;
      case "paragraph":
        if (!parent || parent.type === "root" || parent.type === "blockquote") {
          paragraphs++;
        }
        break;
      case "table":
        tables++;
        break;
      case "list":
        lists++;
        break;
      default:
        break;
    }
  });

  return {
    words,
    chars: markdown.length,
    lines: markdown.length === 0 ? 0 : markdown.split("\n").length,
    formulas,
    headings,
    paragraphs,
    tables,
    lists,
  };
}

function isEscapedAt(str: string, index: number): boolean {
  let backslashes = 0;
  let i = index - 1;
  while (i >= 0 && str[i] === "\\") {
    backslashes++;
    i--;
  }
  return backslashes % 2 === 1;
}

function hasUnbalancedBraces(mathContent: string): boolean {
  let depth = 0;
  for (let i = 0; i < mathContent.length; i++) {
    const ch = mathContent[i];
    if (ch === "{" && !isEscapedAt(mathContent, i)) {
      depth++;
    } else if (ch === "}" && !isEscapedAt(mathContent, i)) {
      depth--;
      if (depth < 0) return true;
    }
  }
  return depth !== 0;
}

function stripCodeAndMathForProseScan(markdown: string): string {
  // Remove fenced code blocks, inline code, $$...$$, \[...\], \(...\), and $...$
  let s = markdown.replace(/```[\s\S]*?```/g, "\n");
  s = s.replace(/`[^`\n]+`/g, " ");
  s = s.replace(/\$\$[\s\S]*?\$\$/g, " ");
  s = s.replace(/\\\[[\s\S]*?\\\]/g, " ");
  s = s.replace(/\\\([\s\S]*?\\\)/g, " ");
  s = s.replace(/(?<!\\)\$[^$\n]+(?<!\\)\$/g, " ");
  return s;
}

function stripCodeBlocksAndInlineCode(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?```/g, (m) => m.replace(/[^\n]/g, " "))
    .replace(/`[^`\n]+`/g, (m) => " ".repeat(m.length));
}

function checkEnvironments(source: string, warningsSet: Set<string>): void {
  const tokenRe = /\\(begin|end)\{([^}\n]+)\}/g;
  const stack: string[] = [];
  let match: RegExpExecArray | null;

  while ((match = tokenRe.exec(source)) !== null) {
    const kind = match[1];
    const env = match[2].trim();

    if (!KNOWN_MATH_ENVIRONMENTS.has(env)) {
      warningsSet.add(`Unknown LaTeX environment: \\begin{${env}}`);
    }

    if (kind === "begin") {
      stack.push(env);
    } else {
      const top = stack.pop();
      if (top !== env) {
        warningsSet.add(
          top
            ? `Mismatched LaTeX environment: expected \\end{${top}}, found \\end{${env}}`
            : `Unexpected \\end{${env}} without matching \\begin{${env}}`
        );
      }
    }
  }

  for (const unclosed of stack) {
    warningsSet.add(`Unclosed LaTeX environment: \\begin{${unclosed}}`);
  }
}

export function detectDocumentWarnings(markdown: string, ast: Root): string[] {
  if (!markdown) return [];
  const warnings = new Set<string>();

  const noCode = stripCodeBlocksAndInlineCode(markdown);

  // 1. Check unbalanced $$ delimiters
  const doubleDollarMatches: number[] = [];
  for (let i = 0; i < noCode.length - 1; i++) {
    if (noCode[i] === "$" && noCode[i + 1] === "$" && !isEscapedAt(noCode, i)) {
      doubleDollarMatches.push(i);
      i++;
    }
  }
  if (doubleDollarMatches.length % 2 === 1) {
    warnings.add("Unbalanced display math delimiter ($$).");
  }

  // 2. Check unbalanced single $ per line after stripping $$...$$ blocks
  const withoutDoubleDollar = noCode.replace(/\$\$[\s\S]*?\$\$/g, (m) =>
    m.replace(/[^\n]/g, " ")
  );
  const lines = withoutDoubleDollar.split("\n");
  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const line = lines[lineIdx];
    const singleDollarPositions: number[] = [];
    for (let i = 0; i < line.length; i++) {
      if (line[i] === "$" && line[i + 1] !== "$" && !isEscapedAt(line, i)) {
        singleDollarPositions.push(i);
      }
    }
    if (singleDollarPositions.length % 2 === 1) {
      // Avoid warning on single standalone currency like "$50" with no math syntax
      const isPureCurrency =
        singleDollarPositions.length === 1 &&
        /^\$\d+(?:[.,]\d+)?(?:\s|$|[.,;:)])/.test(line.slice(singleDollarPositions[0]));
      if (!isPureCurrency) {
        warnings.add(`Unbalanced inline math delimiter ($) on line ${lineIdx + 1}.`);
      }
    }
  }

  // 3. Check unbalanced \(...\) and \[...\]
  const openParen = (noCode.match(/(?<!\\)\\\(/g) || []).length;
  const closeParen = (noCode.match(/(?<!\\)\\\)/g) || []).length;
  if (openParen !== closeParen) {
    warnings.add("Unbalanced inline math delimiter (\\( ... \\)).");
  }

  const openBracket = (noCode.match(/(?<!\\)\\\[/g) || []).length;
  const closeBracket = (noCode.match(/(?<!\\)\\\]/g) || []).length;
  if (openBracket !== closeBracket) {
    warnings.add("Unbalanced display math delimiter (\\[ ... \\]).");
  }

  // 4. Check LaTeX commands left outside math delimiters
  const proseOnly = stripCodeAndMathForProseScan(markdown);
  const strayCmdRe = /\\([a-zA-Z]{2,})(?:\{[^}\n]*\})?/g;
  let cmdMatch: RegExpExecArray | null;
  while ((cmdMatch = strayCmdRe.exec(proseOnly)) !== null) {
    warnings.add(`LaTeX command outside math delimiters: ${cmdMatch[0]}`);
  }

  // 5. Check unbalanced braces inside parsed math nodes and check environments
  walk(ast, (node) => {
    if ((node.type === "math" || node.type === "inlineMath") && "value" in node && typeof node.value === "string") {
      if (hasUnbalancedBraces(node.value)) {
        warnings.add("Unbalanced braces in math formula.");
      }
      checkEnvironments(node.value, warnings);
    }
  });

  // Also check environments left outside math delimiters
  checkEnvironments(proseOnly, warnings);

  return Array.from(warnings);
}

/**
 * Wraps an already-formatted markdown string into a DocumentModel without re-cleaning.
 */
export function modelFromMarkdown(markdown: string, title?: string): DocumentModel {
  const normalized = (markdown ?? "").replace(/\r\n?/g, "\n");
  const ast = parseMarkdown(normalized);
  return {
    version: 1,
    title: deriveTitle(ast, normalized, title),
    markdown: normalized,
    stats: computeStats(normalized, ast),
    warnings: detectDocumentWarnings(normalized, ast),
  };
}

/**
 * Formats raw notes ONCE into the canonical DocumentModel.
 * Idempotent: formatDocument(formatDocument(x).markdown).markdown === formatDocument(x).markdown
 */
export function formatDocument(raw: string, title?: string): DocumentModel {
  const normalizedRaw = (raw ?? "").replace(/\r\n?/g, "\n");
  if (!normalizedRaw.trim()) {
    return modelFromMarkdown("", title);
  }

  const cleaned = cleanClientSideNotebookLM(
    normalizedRaw,
    "study_guide",
    PRESERVE_TEXT_SKILL_IDS,
    "manual",
    { preserveText: true }
  );

  const canonical = wrapBareMathEnvironments(cleaned)
    .replace(/\r\n?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return modelFromMarkdown(canonical, title);
}
