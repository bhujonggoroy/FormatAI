import {
  Math as DocxMath,
  MathRun,
  MathFraction,
  MathRadical,
  MathSum,
  MathSuperScript,
  MathSubScript,
  MathSubSuperScript,
  MathRoundBrackets,
  MathSquareBrackets,
  XmlComponent,
} from "docx";
import { UNICODE_MATH_REPLACEMENTS } from "../utils/mathNormalize.ts";

/**
 * Real OMML matrix (<m:m><m:mr><m:e>…) — the docx library has no matrix class, so build one.
 * Word renders this as a proper aligned matrix instead of a bracket with text and "\n".
 */
export class OmmlCell extends XmlComponent {
  constructor(children: any[]) {
    super("m:e");
    const items = children.length > 0 ? children : [new MathRun(" ")];
    for (const c of items) (this as any).root.push(c);
  }
}
export class OmmlMatrixRow extends XmlComponent {
  constructor(cells: any[][]) {
    super("m:mr");
    for (const cell of cells) (this as any).root.push(new OmmlCell(cell));
  }
}
export class OmmlMatrix extends XmlComponent {
  constructor(rows: any[][][]) {
    super("m:m");
    for (const row of rows) (this as any).root.push(new OmmlMatrixRow(row));
  }
}

const STRUCTURAL_COMMANDS = new Set([
  "\\frac",
  "\\sqrt",
  "\\sum",
  "\\prod",
  "\\int",
  "\\left",
  "\\right",
]);

export function cleanMathSymbols(text: string): string {
  let s = text;

  // Strip math display control commands
  s = s.replace(/\\(?:displaystyle|textstyle|scriptstyle|scriptscriptstyle)\s*/g, "");
  s = s.replace(/\\(?:limits|nolimits)\s*/g, "");

  // Statistical operators e.g. \operatorname{Var}(X) -> Var(X)
  s = s.replace(/\\operatorname\*?\{([^}]+)\}/g, "$1");
  s = s.replace(/\\operatorname\*?\s+([a-zA-Z]+)/g, "$1");

  // Math font wrappers
  s = s.replace(/\\(?:mathrm|mathsf|mathbf|mathit|mathcal|mathbb|boldsymbol|text)\{([^}]+)\}/g, "$1");

  // Overset / Underset
  s = s.replace(/\\overset\{d\}\{(?:\\longrightarrow|\\to|->)\}/g, "⟶ᵈ");
  s = s.replace(/\\overset\{([^}]+)\}\{([^}]+)\}/g, "$2");
  s = s.replace(/\\underset\{([^}]+)\}\{([^}]+)\}/g, "$2");

  // Accents with braces
  s = s.replace(/\\hat\{([a-zA-Z0-9])\}/g, "$1̂");
  s = s.replace(/\\bar\{([a-zA-Z0-9])\}/g, "$1̄");
  s = s.replace(/\\vec\{([a-zA-Z0-9])\}/g, "$1⃗");
  s = s.replace(/\\tilde\{([a-zA-Z0-9])\}/g, "$1̃");
  s = s.replace(/\\dot\{([a-zA-Z0-9])\}/g, "$1̇");
  // Accents with space or bare variable
  s = s.replace(/\\bar\s+([a-zA-Z0-9])/g, "$1̄");
  s = s.replace(/\\hat\s+([a-zA-Z0-9])/g, "$1̂");

  // Left/Right delimiters
  s = s.replace(/\\left\./g, "");
  s = s.replace(/\\right\./g, "");
  s = s.replace(/\\left\\([{}|])/g, "$1");
  s = s.replace(/\\right\\([{}|])/g, "$1");
  s = s.replace(/\\left\s*([(\[|])/g, "$1");
  s = s.replace(/\\right\s*([)\]|])/g, "$1");

  // Replace Greek and math symbols excluding structural formulas
  for (const [cmd, sym] of Object.entries(UNICODE_MATH_REPLACEMENTS)) {
    if (!STRUCTURAL_COMMANDS.has(cmd)) {
      s = s.replaceAll(cmd, sym);
    }
  }

  // Common relational and arithmetic operators
  s = s.replace(/\\le\b/g, "≤");
  s = s.replace(/\\ge\b/g, "≥");
  s = s.replace(/\\ne\b/g, "≠");
  s = s.replace(/\\sim\b/g, "~");
  s = s.replace(/\\approx\b/g, "≈");
  s = s.replace(/\\propto\b/g, "∝");
  s = s.replace(/\\pm\b/g, "±");
  s = s.replace(/\\mp\b/g, "∓");
  s = s.replace(/\\times\b/g, "×");
  s = s.replace(/\\cdot\b/g, "·");
  s = s.replace(/\\infty\b/g, "∞");
  s = s.replace(/\\to\b/g, "→");
  s = s.replace(/\\longrightarrow\b/g, "⟶");
  s = s.replace(/\\Rightarrow\b/g, "⇒");
  s = s.replace(/\\iff\b/g, "⇔");

  // Spacing
  s = s.replace(/\\,/g, " ");
  s = s.replace(/\\;/g, " ");
  s = s.replace(/\\!/g, "");
  s = s.replace(/\\quad/g, "  ");
  s = s.replace(/\\qquad/g, "    ");
  return s;
}

/**
 * Parses LaTeX math strings recursively into native Word Docx Math objects
 * Supports fractions, radicals, summations, integrals, products, round/square brackets,
 * subscripts, superscripts, combined sub-superscripts, and Greek/statistical variables.
 */
export function parseLatexComponents(latex: string): any[] {
  const cleaned = cleanMathSymbols(latex.trim());
  const components: any[] = [];
  let i = 0;

  function readGroup(startIdx: number): { content: string; nextIdx: number } {
    if (startIdx >= cleaned.length) return { content: "", nextIdx: startIdx };
    if (cleaned[startIdx] === "{") {
      let p = startIdx + 1;
      let depth = 1;
      const start = p;
      while (p < cleaned.length && depth > 0) {
        if (cleaned[p] === "{") depth++;
        else if (cleaned[p] === "}") depth--;
        p++;
      }
      return { content: cleaned.slice(start, p - 1), nextIdx: p };
    }
    return { content: cleaned[startIdx] || "", nextIdx: startIdx + 1 };
  }

  while (i < cleaned.length) {
    // Skip extra whitespace or push as spaced run if inside equation
    if (cleaned[i] === " " || cleaned[i] === "\t") {
      let ws = "";
      while (i < cleaned.length && (cleaned[i] === " " || cleaned[i] === "\t")) {
        ws += cleaned[i];
        i++;
      }
      components.push(new MathRun(ws));
      continue;
    }

    // Fraction: \frac{num}{den}
    if (cleaned.startsWith("\\frac", i)) {
      let p = i + 5;
      while (p < cleaned.length && /\s/.test(cleaned[p])) p++;
      const numRes = readGroup(p);
      p = numRes.nextIdx;
      while (p < cleaned.length && /\s/.test(cleaned[p])) p++;
      const denRes = readGroup(p);
      i = denRes.nextIdx;

      const numComp = parseLatexComponents(numRes.content);
      const denComp = parseLatexComponents(denRes.content);
      components.push(
        new MathFraction({
          numerator: numComp.length > 0 ? numComp : [new MathRun(numRes.content)],
          denominator: denComp.length > 0 ? denComp : [new MathRun(denRes.content)],
        })
      );
      continue;
    }

    // Radical: \sqrt{inner} or \sqrt[deg]{inner}
    if (cleaned.startsWith("\\sqrt", i)) {
      let p = i + 5;
      while (p < cleaned.length && /\s/.test(cleaned[p])) p++;
      if (cleaned[p] === "[") {
        const closeB = cleaned.indexOf("]", p);
        if (closeB !== -1) p = closeB + 1;
      }
      while (p < cleaned.length && /\s/.test(cleaned[p])) p++;
      const innerRes = readGroup(p);
      i = innerRes.nextIdx;
      const innerComp = parseLatexComponents(innerRes.content);
      components.push(
        new MathRadical({
          children: innerComp.length > 0 ? innerComp : [new MathRun(innerRes.content)],
        })
      );
      continue;
    }

    // Summation / Product / Integral: \sum or \prod or \int
    if (cleaned.startsWith("\\sum", i) || cleaned.startsWith("\\prod", i) || cleaned.startsWith("\\int", i)) {
      let p = i + (cleaned.startsWith("\\sum", i) ? 4 : (cleaned.startsWith("\\prod", i) ? 5 : 4));
      let subContent = "";
      let supContent = "";

      for (let k = 0; k < 2; k++) {
        while (p < cleaned.length && /\s/.test(cleaned[p])) p++;
        if (cleaned[p] === "_") {
          p++;
          while (p < cleaned.length && /\s/.test(cleaned[p])) p++;
          const subRes = readGroup(p);
          subContent = subRes.content;
          p = subRes.nextIdx;
        } else if (cleaned[p] === "^") {
          p++;
          while (p < cleaned.length && /\s/.test(cleaned[p])) p++;
          const supRes = readGroup(p);
          supContent = supRes.content;
          p = supRes.nextIdx;
        }
      }

      i = p;
      const subComp = subContent ? parseLatexComponents(subContent) : [];
      const supComp = supContent ? parseLatexComponents(supContent) : [];
      components.push(
        new MathSum({
          subScript: subComp.length > 0 ? subComp : (subContent ? [new MathRun(subContent)] : undefined),
          superScript: supComp.length > 0 ? supComp : (supContent ? [new MathRun(supContent)] : undefined),
          children: [],
        })
      );
      continue;
    }

    // Left/Right brackets: \left( ... \right) or ( ... )
    if (cleaned.startsWith("\\left(", i) || cleaned.startsWith("(", i)) {
      const isCmd = cleaned.startsWith("\\left(", i);
      let p = i + (isCmd ? 6 : 1);
      let depth = 1;
      const start = p;
      while (p < cleaned.length && depth > 0) {
        if (isCmd) {
          if (cleaned.startsWith("\\left(", p)) { depth++; p += 6; }
          else if (cleaned.startsWith("\\right)", p)) { depth--; p += 7; }
          else { p++; }
        } else {
          if (cleaned[p] === "(") { depth++; p++; }
          else if (cleaned[p] === ")") { depth--; p++; }
          else { p++; }
        }
      }
      const inner = cleaned.slice(start, p - (isCmd ? 7 : 1));
      const innerComp = parseLatexComponents(inner);
      const bracketObj = new MathRoundBrackets({
        children: innerComp.length > 0 ? innerComp : [new MathRun(inner)],
      });

      // Check for attached superscript/subscript e.g. (...) ^ 2
      let afterP = p;
      while (afterP < cleaned.length && /\s/.test(cleaned[afterP])) afterP++;
      if (afterP < cleaned.length && cleaned[afterP] === "^") {
        afterP++;
        while (afterP < cleaned.length && /\s/.test(cleaned[afterP])) afterP++;
        const supRes = readGroup(afterP);
        afterP = supRes.nextIdx;
        const supComp = parseLatexComponents(supRes.content);
        components.push(
          new MathSuperScript({
            children: [bracketObj],
            superScript: supComp.length > 0 ? supComp : [new MathRun(supRes.content)],
          })
        );
        i = afterP;
        continue;
      }

      components.push(bracketObj);
      i = p;
      continue;
    }

    // Left/Right square brackets: \left[ ... \right] or [ ... ]
    if (cleaned.startsWith("\\left[", i) || cleaned.startsWith("[", i)) {
      const isCmd = cleaned.startsWith("\\left[", i);
      let p = i + (isCmd ? 6 : 1);
      let depth = 1;
      const start = p;
      while (p < cleaned.length && depth > 0) {
        if (isCmd) {
          if (cleaned.startsWith("\\left[", p)) { depth++; p += 6; }
          else if (cleaned.startsWith("\\right]", p)) { depth--; p += 7; }
          else { p++; }
        } else {
          if (cleaned[p] === "[") { depth++; p++; }
          else if (cleaned[p] === "]") { depth--; p++; }
          else { p++; }
        }
      }
      const inner = cleaned.slice(start, p - (isCmd ? 7 : 1));
      const innerComp = parseLatexComponents(inner);
      const bracketObj = new MathSquareBrackets({
        children: innerComp.length > 0 ? innerComp : [new MathRun(inner)],
      });

      // Check for attached superscript
      let afterP = p;
      while (afterP < cleaned.length && /\s/.test(cleaned[afterP])) afterP++;
      if (afterP < cleaned.length && cleaned[afterP] === "^") {
        afterP++;
        while (afterP < cleaned.length && /\s/.test(cleaned[afterP])) afterP++;
        const supRes = readGroup(afterP);
        afterP = supRes.nextIdx;
        const supComp = parseLatexComponents(supRes.content);
        components.push(
          new MathSuperScript({
            children: [bracketObj],
            superScript: supComp.length > 0 ? supComp : [new MathRun(supRes.content)],
          })
        );
        i = afterP;
        continue;
      }

      components.push(bracketObj);
      i = p;
      continue;
    }

    // Matrix environments: \begin{pmatrix} ... \end{pmatrix} or \begin{bmatrix} ... \end{bmatrix} or \begin{matrix} ... \end{matrix}
    const matrixMatch = cleaned.slice(i).match(/^\\begin\{(pmatrix|bmatrix|matrix|vmatrix)\}([\s\S]*?)\\end\{\1\}/);
    if (matrixMatch) {
      const type = matrixMatch[1];
      const body = matrixMatch[2];
      const rows = body.split(/\\\\/).map((r) => r.trim()).filter(Boolean);
      const rowCells: any[][][] = rows.map((r) =>
        r.split('&').map((c) => parseLatexComponents(c.trim()))
      );
      const matrixObj: any = rowCells.length > 0 ? new OmmlMatrix(rowCells) : new MathRun(body);

      const bracketed: any =
        type === "bmatrix"
          ? new MathSquareBrackets({ children: [matrixObj] })
          : type === "matrix"
            ? matrixObj
            : new MathRoundBrackets({ children: [matrixObj] });

      components.push(bracketed);
      i += matrixMatch[0].length;
      continue;
    }

    // Subscript / Superscript on single base identifier (e.g. S^2, X_i, \chi^2_\nu, \sigma_1^2, p̂, X̄)
    const baseMatch = cleaned.slice(i).match(/^([a-zA-Z0-9α-ωΑ-Ω][\u0300-\u036f]?)/);
    if (baseMatch) {
      const baseStr = baseMatch[1];
      let p = i + baseStr.length;

      let subContent = "";
      let supContent = "";

      for (let k = 0; k < 2; k++) {
        if (p < cleaned.length && cleaned[p] === "_") {
          p++;
          const subRes = readGroup(p);
          subContent = subRes.content;
          p = subRes.nextIdx;
        } else if (p < cleaned.length && cleaned[p] === "^") {
          p++;
          const supRes = readGroup(p);
          supContent = supRes.content;
          p = supRes.nextIdx;
        }
      }

      if (subContent && supContent) {
        const subComp = parseLatexComponents(subContent);
        const supComp = parseLatexComponents(supContent);
        components.push(
          new MathSubSuperScript({
            children: [new MathRun(baseStr)],
            subScript: subComp.length > 0 ? subComp : [new MathRun(subContent)],
            superScript: supComp.length > 0 ? supComp : [new MathRun(supContent)],
          })
        );
        i = p;
        continue;
      } else if (subContent) {
        const subComp = parseLatexComponents(subContent);
        components.push(
          new MathSubScript({
            children: [new MathRun(baseStr)],
            subScript: subComp.length > 0 ? subComp : [new MathRun(subContent)],
          })
        );
        i = p;
        continue;
      } else if (supContent) {
        const supComp = parseLatexComponents(supContent);
        components.push(
          new MathSuperScript({
            children: [new MathRun(baseStr)],
            superScript: supComp.length > 0 ? supComp : [new MathRun(supContent)],
          })
        );
        i = p;
        continue;
      }
    }

    // Default: one character or symbol run
    components.push(new MathRun(cleaned[i]));
    i++;
  }

  return components;
}

/**
 * Converts a LaTeX formula into native Microsoft Word Office Math (<m:oMath>)
 */
export function parseLatexToDocxMath(latex: string): DocxMath {
  const components = parseLatexComponents(latex.trim());
  return new DocxMath({
    children: components.length > 0 ? components : [new MathRun(cleanMathSymbols(latex))]
  });
}
