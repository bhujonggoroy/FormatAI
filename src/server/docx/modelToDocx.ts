import {
  AlignmentType,
  BorderStyle,
  Document,
  ExternalHyperlink,
  Footer,
  Header,
  HeadingLevel,
  LevelFormat,
  LineRuleType,
  Math as DocxMath,
  MathRun,
  Packer,
  PageNumber,
  Paragraph,
  ShadingType,
  Table,
  TableCell,
  TableRow,
  TextRun,
  WidthType,
  type IFontAttributesProperties,
  type ILevelsOptions,
  type ParagraphChild,
} from "docx";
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
  Paragraph as MdParagraph,
  Root,
  RootContent,
  Table as MdTable,
  TableCell as MdTableCell,
  TableRow as MdTableRow,
  Text,
} from "mdast";
import {
  DOCUMENT_STYLE,
  hexWithoutHash,
  ptToHalfPt,
  ptToTwip,
} from "../../shared/documentStyle.ts";
import type { DocumentModel } from "../../shared/formatDocument.ts";
import { parseMarkdown, plainText, type InlineMathNode, type MathNode } from "../../shared/markdown/ast.ts";
import { cleanMathSymbols, parseLatexToDocxMath } from "../docxService.ts";

const MAX_TABLE_ROWS = 500;
const MAX_TABLE_COLS = 30;
const MAX_LIST_DEPTH = 12;
const WORD_MAX_LIST_LEVEL = 8;
const TWIP_PER_EIGHTH_PT_RATIO = 8;

const HEADING_LEVEL_MAP: Record<1 | 2 | 3 | 4 | 5 | 6, (typeof HeadingLevel)[keyof typeof HeadingLevel]> = {
  1: HeadingLevel.HEADING_1,
  2: HeadingLevel.HEADING_2,
  3: HeadingLevel.HEADING_3,
  4: HeadingLevel.HEADING_4,
  5: HeadingLevel.HEADING_5,
  6: HeadingLevel.HEADING_6,
};

interface RunStyleState {
  bold?: boolean;
  italics?: boolean;
  strike?: boolean;
  sizeHalfPt: number;
  color: string;
  fontFamily?: string;
}

interface NumberingConfigEntry {
  reference: string;
  levels: ILevelsOptions[];
}

interface BuildContext {
  orderedCounter: number;
  numberingConfigs: NumberingConfigEntry[];
}

function makeFontSpec(primaryFont: string): IFontAttributesProperties {
  return {
    ascii: primaryFont,
    hAnsi: primaryFont,
    cs: DOCUMENT_STYLE.fonts.bangla,
    eastAsia: primaryFont,
  };
}

function safeParseLatexToDocxMath(rawLatex: string): DocxMath {
  const normalized = rawLatex.replace(/\r?\n+/g, " ").trim() || " ";
  try {
    return parseLatexToDocxMath(normalized);
  } catch {
    const fallbackText = cleanMathSymbols(normalized).trim() || normalized;
    return new DocxMath({
      children: [new MathRun(fallbackText)],
    });
  }
}

function ptToBorderSizeEighths(pt: number): number {
  return Math.max(1, Math.round(pt * TWIP_PER_EIGHTH_PT_RATIO));
}

function isSafeHttpUrl(rawUrl: string | undefined): string | null {
  if (!rawUrl) return null;
  const trimmed = rawUrl.trim();
  if (/^https?:\/\//i.test(trimmed) || /^mailto:/i.test(trimmed)) {
    return trimmed;
  }
  return null;
}

function makeTextRunsForString(
  text: string,
  style: RunStyleState,
  fontSpec: IFontAttributesProperties
): TextRun[] {
  if (!text) return [];
  const lines = text.split("\n");
  const runs: TextRun[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (i > 0) {
      runs.push(new TextRun({ break: 1 }));
    }
    if (lines[i].length > 0) {
      runs.push(
        new TextRun({
          text: lines[i],
          font: fontSpec,
          size: style.sizeHalfPt,
          color: style.color,
          bold: style.bold,
          italics: style.italics,
          strike: style.strike,
        })
      );
    }
  }
  return runs;
}

function renderInlineNode(node: Node, style: RunStyleState): ParagraphChild[] {
  const primaryFont = style.fontFamily ?? DOCUMENT_STYLE.fonts.body;
  const bodyFontSpec = makeFontSpec(primaryFont);

  switch (node.type) {
    case "text": {
      const value = (node as Text).value ?? "";
      return makeTextRunsForString(value, style, bodyFontSpec);
    }

    case "inlineMath": {
      const expr = (node as InlineMathNode).value ?? "";
      return [safeParseLatexToDocxMath(expr)];
    }

    case "inlineCode": {
      const code = (node as InlineCode).value ?? "";
      const codeFontSpec = makeFontSpec(DOCUMENT_STYLE.fonts.code);
      return makeTextRunsForString(
        code,
        {
          ...style,
          sizeHalfPt: DOCUMENT_STYLE.code.fontSizeHalfPt,
          fontFamily: DOCUMENT_STYLE.fonts.code,
        },
        codeFontSpec
      );
    }

    case "strong": {
      const children = "children" in node && Array.isArray(node.children) ? node.children : [];
      return children.flatMap((child) =>
        renderInlineNode(child, { ...style, bold: true })
      );
    }

    case "emphasis": {
      const children = "children" in node && Array.isArray(node.children) ? node.children : [];
      return children.flatMap((child) =>
        renderInlineNode(child, { ...style, italics: true })
      );
    }

    case "delete": {
      const children = "children" in node && Array.isArray(node.children) ? node.children : [];
      return children.flatMap((child) =>
        renderInlineNode(child, { ...style, strike: true })
      );
    }

    case "link": {
      const linkNode = node as Link;
      const children = linkNode.children ?? [];
      const linkStyle: RunStyleState = {
        ...style,
        color: hexWithoutHash(DOCUMENT_STYLE.colors.accent),
      };
      const childRuns = children.flatMap((child) => renderInlineNode(child, linkStyle));
      const safeUrl = isSafeHttpUrl(linkNode.url);
      if (safeUrl && childRuns.length > 0) {
        return [
          new ExternalHyperlink({
            link: safeUrl,
            children: childRuns,
          }),
        ];
      }
      return childRuns;
    }

    case "image": {
      const img = node as Image;
      const alt = img.alt ?? "";
      return makeTextRunsForString(alt, style, bodyFontSpec);
    }

    case "break":
      return [new TextRun({ break: 1 })];

    case "html": {
      const raw = (node as Html).value ?? "";
      return makeTextRunsForString(raw, style, bodyFontSpec);
    }

    default: {
      if ("children" in node && Array.isArray(node.children)) {
        return node.children.flatMap((c) => renderInlineNode(c as Node, style));
      }
      const txt = plainText(node);
      return makeTextRunsForString(txt, style, bodyFontSpec);
    }
  }
}

function renderInlineList(nodes: Node[] | undefined, style: RunStyleState): ParagraphChild[] {
  if (!nodes || nodes.length === 0) return [];
  const children: ParagraphChild[] = [];
  for (const node of nodes) {
    children.push(...renderInlineNode(node, style));
  }
  return children;
}

function registerOrderedNumbering(ctx: BuildContext, startAt: number): string {
  ctx.orderedCounter += 1;
  const reference = `ordered-list-${ctx.orderedCounter}`;
  const levels: ILevelsOptions[] = [];

  for (let lvl = 0; lvl <= WORD_MAX_LIST_LEVEL; lvl++) {
    const formatCycle = lvl % 3;
    const format =
      formatCycle === 0
        ? LevelFormat.DECIMAL
        : formatCycle === 1
          ? LevelFormat.LOWER_LETTER
          : LevelFormat.LOWER_ROMAN;

    levels.push({
      level: lvl,
      format,
      text: `%${lvl + 1}.`,
      alignment: AlignmentType.START,
      start: lvl === 0 ? Math.max(1, startAt) : 1,
      style: {
        run: {
          font: makeFontSpec(DOCUMENT_STYLE.fonts.body),
          size: DOCUMENT_STYLE.typography.fontSizeHalfPt,
          color: hexWithoutHash(DOCUMENT_STYLE.colors.text),
        },
        paragraph: {
          indent: {
            left: DOCUMENT_STYLE.list.indentTwips * (lvl + 1),
            hanging: DOCUMENT_STYLE.list.indentTwips,
          },
          spacing: {
            line: DOCUMENT_STYLE.typography.lineSpacingDocx,
            lineRule: LineRuleType.AUTO,
            after: ptToTwip(DOCUMENT_STYLE.list.itemSpacingAfterPt),
          },
        },
      },
    });
  }

  ctx.numberingConfigs.push({ reference, levels });
  return reference;
}

function createUnorderedNumberingConfig(): NumberingConfigEntry {
  const bullets = DOCUMENT_STYLE.list.bullets;
  const levels: ILevelsOptions[] = [];

  for (let lvl = 0; lvl <= WORD_MAX_LIST_LEVEL; lvl++) {
    const bulletChar = bullets[lvl % bullets.length];
    levels.push({
      level: lvl,
      format: LevelFormat.BULLET,
      text: bulletChar,
      alignment: AlignmentType.START,
      style: {
        run: {
          font: makeFontSpec(DOCUMENT_STYLE.fonts.body),
          size: DOCUMENT_STYLE.typography.fontSizeHalfPt,
          color: hexWithoutHash(DOCUMENT_STYLE.colors.text),
        },
        paragraph: {
          indent: {
            left: DOCUMENT_STYLE.list.indentTwips * (lvl + 1),
            hanging: DOCUMENT_STYLE.list.indentTwips,
          },
          spacing: {
            line: DOCUMENT_STYLE.typography.lineSpacingDocx,
            lineRule: LineRuleType.AUTO,
            after: ptToTwip(DOCUMENT_STYLE.list.itemSpacingAfterPt),
          },
        },
      },
    });
  }

  return { reference: "unordered-list", levels };
}

function renderList(
  listNode: List,
  depth: number,
  ctx: BuildContext,
  inheritedOrderedRef?: string
): (Paragraph | Table)[] {
  const clampedDepth = Math.min(depth, MAX_LIST_DEPTH);
  const wordLevel = Math.min(WORD_MAX_LIST_LEVEL, clampedDepth);
  const isOrdered = Boolean(listNode.ordered);
  const listStart = typeof listNode.start === "number" && listNode.start > 0 ? listNode.start : 1;

  let reference: string;
  if (isOrdered) {
    if (!inheritedOrderedRef || listStart !== 1) {
      reference = registerOrderedNumbering(ctx, listStart);
    } else {
      reference = inheritedOrderedRef;
    }
  } else {
    reference = "unordered-list";
  }

  const bodyStyle: RunStyleState = {
    sizeHalfPt: DOCUMENT_STYLE.typography.fontSizeHalfPt,
    color: hexWithoutHash(DOCUMENT_STYLE.colors.text),
  };

  const out: (Paragraph | Table)[] = [];
  const items: ListItem[] = listNode.children ?? [];

  for (const item of items) {
    const itemBlocks = item.children ?? [];
    let isFirstPara = true;

    for (const block of itemBlocks) {
      if (block.type === "list") {
        const nextOrderedRef = isOrdered ? reference : undefined;
        out.push(...renderList(block as List, clampedDepth + 1, ctx, nextOrderedRef));
        continue;
      }

      if (block.type === "paragraph") {
        const runs = renderInlineList((block as MdParagraph).children, bodyStyle);
        if (isFirstPara) {
          isFirstPara = false;
          out.push(
            new Paragraph({
              numbering: {
                reference,
                level: wordLevel,
              },
              spacing: {
                line: DOCUMENT_STYLE.typography.lineSpacingDocx,
                lineRule: LineRuleType.AUTO,
                before: ptToTwip(DOCUMENT_STYLE.typography.paragraphSpacingBeforePt),
                after: ptToTwip(DOCUMENT_STYLE.list.itemSpacingAfterPt),
              },
              children: runs,
            })
          );
        } else {
          out.push(
            new Paragraph({
              indent: {
                left: DOCUMENT_STYLE.list.indentTwips * (wordLevel + 1),
              },
              spacing: {
                line: DOCUMENT_STYLE.typography.lineSpacingDocx,
                lineRule: LineRuleType.AUTO,
                before: ptToTwip(DOCUMENT_STYLE.typography.paragraphSpacingBeforePt),
                after: ptToTwip(DOCUMENT_STYLE.list.itemSpacingAfterPt),
              },
              children: runs,
            })
          );
        }
        continue;
      }

      out.push(...renderBlockNode(block as RootContent, ctx));
    }
  }

  return out;
}

function renderTable(tableNode: MdTable): (Paragraph | Table)[] {
  const allRows: MdTableRow[] = (tableNode.children ?? []).slice(0, MAX_TABLE_ROWS);
  if (allRows.length === 0) return [];

  const aligns = tableNode.align ?? [];
  const rawColCount = allRows.reduce((max, r) => Math.max(max, (r.children ?? []).length), 1);
  const colCount = Math.min(MAX_TABLE_COLS, Math.max(1, rawColCount));

  const borderSize = ptToBorderSizeEighths(DOCUMENT_STYLE.table.borderWidthPt);
  const borderColor = hexWithoutHash(DOCUMENT_STYLE.table.borderColor);
  const headerBg = hexWithoutHash(DOCUMENT_STYLE.table.headerBgColor);
  const headerTextColor = hexWithoutHash(DOCUMENT_STYLE.table.headerTextColor);
  const cellTextColor = hexWithoutHash(DOCUMENT_STYLE.colors.text);
  const cellFontSizeHalfPt = ptToHalfPt(DOCUMENT_STYLE.table.fontSizePt);

  const cellMargins = {
    top: ptToTwip(DOCUMENT_STYLE.table.cellPaddingPt.top),
    bottom: ptToTwip(DOCUMENT_STYLE.table.cellPaddingPt.bottom),
    left: ptToTwip(DOCUMENT_STYLE.table.cellPaddingPt.left),
    right: ptToTwip(DOCUMENT_STYLE.table.cellPaddingPt.right),
  };

  const docxRows: TableRow[] = allRows.map((rowNode, rowIdx) => {
    const isHeader = rowIdx === 0;
    const rawCells: MdTableCell[] = (rowNode.children ?? []).slice(0, colCount);

    const cells: TableCell[] = [];
    for (let colIdx = 0; colIdx < colCount; colIdx++) {
      const cellNode = rawCells[colIdx];
      const colAlign = aligns[colIdx];
      const alignment =
        colAlign === "center"
          ? AlignmentType.CENTER
          : colAlign === "right"
            ? AlignmentType.RIGHT
            : AlignmentType.LEFT;

      const cellRuns = cellNode
        ? renderInlineList(cellNode.children, {
            sizeHalfPt: cellFontSizeHalfPt,
            color: isHeader ? headerTextColor : cellTextColor,
            bold: isHeader,
          })
        : [];

      const shadingFill = isHeader
        ? headerBg
        : DOCUMENT_STYLE.table.zebraRows && rowIdx % 2 === 0
          ? headerBg
          : undefined;

      cells.push(
        new TableCell({
          shading: shadingFill
            ? {
                type: ShadingType.CLEAR,
                fill: shadingFill,
              }
            : undefined,
          borders: {
            top: { style: BorderStyle.SINGLE, size: borderSize, color: borderColor },
            bottom: { style: BorderStyle.SINGLE, size: borderSize, color: borderColor },
            left: { style: BorderStyle.SINGLE, size: borderSize, color: borderColor },
            right: { style: BorderStyle.SINGLE, size: borderSize, color: borderColor },
          },
          margins: cellMargins,
          children: [
            new Paragraph({
              alignment,
              spacing: {
                before: 0,
                after: 0,
                line: DOCUMENT_STYLE.typography.lineSpacingDocx,
                lineRule: LineRuleType.AUTO,
              },
              indent: { firstLine: DOCUMENT_STYLE.typography.firstLineIndentTwips },
              children: cellRuns,
            }),
          ],
        })
      );
    }

    return new TableRow({
      tableHeader: isHeader,
      cantSplit: true,
      children: cells,
    });
  });

  const table = new Table({
    width: { size: 100, type: WidthType.PERCENTAGE },
    borders: {
      top: { style: BorderStyle.SINGLE, size: borderSize, color: borderColor },
      bottom: { style: BorderStyle.SINGLE, size: borderSize, color: borderColor },
      left: { style: BorderStyle.SINGLE, size: borderSize, color: borderColor },
      right: { style: BorderStyle.SINGLE, size: borderSize, color: borderColor },
      insideHorizontal: { style: BorderStyle.SINGLE, size: borderSize, color: borderColor },
      insideVertical: { style: BorderStyle.SINGLE, size: borderSize, color: borderColor },
    },
    rows: docxRows,
  });

  return [
    table,
    new Paragraph({
      spacing: {
        before: 0,
        after: ptToTwip(DOCUMENT_STYLE.table.spacingAfterPt),
        line: DOCUMENT_STYLE.typography.lineSpacingDocx,
        lineRule: LineRuleType.AUTO,
      },
      children: [],
    }),
  ];
}

function renderCodeBlock(codeNode: Code): Paragraph[] {
  const codeText = codeNode.value ?? "";
  const codeFontSpec = makeFontSpec(DOCUMENT_STYLE.fonts.code);
  const borderSize = ptToBorderSizeEighths(DOCUMENT_STYLE.table.borderWidthPt);
  const borderColor = hexWithoutHash(DOCUMENT_STYLE.colors.border);
  const shadingFill = hexWithoutHash(DOCUMENT_STYLE.colors.codeBg);
  const runs = makeTextRunsForString(
    codeText,
    {
      sizeHalfPt: DOCUMENT_STYLE.code.fontSizeHalfPt,
      color: hexWithoutHash(DOCUMENT_STYLE.colors.text),
      fontFamily: DOCUMENT_STYLE.fonts.code,
    },
    codeFontSpec
  );

  return [
    new Paragraph({
      shading: {
        type: ShadingType.CLEAR,
        fill: shadingFill,
      },
      border: {
        top: { style: BorderStyle.SINGLE, size: borderSize, color: borderColor, space: DOCUMENT_STYLE.code.blockPaddingPt },
        bottom: { style: BorderStyle.SINGLE, size: borderSize, color: borderColor, space: DOCUMENT_STYLE.code.blockPaddingPt },
        left: { style: BorderStyle.SINGLE, size: borderSize, color: borderColor, space: DOCUMENT_STYLE.code.blockPaddingPt },
        right: { style: BorderStyle.SINGLE, size: borderSize, color: borderColor, space: DOCUMENT_STYLE.code.blockPaddingPt },
      },
      spacing: {
        before: ptToTwip(DOCUMENT_STYLE.typography.paragraphSpacingBeforePt),
        after: ptToTwip(DOCUMENT_STYLE.typography.paragraphSpacingAfterPt),
        line: DOCUMENT_STYLE.typography.lineSpacingDocx,
        lineRule: LineRuleType.AUTO,
      },
      indent: { firstLine: DOCUMENT_STYLE.typography.firstLineIndentTwips },
      children: runs,
    }),
  ];
}

function renderBlockquote(quoteNode: Blockquote, ctx: BuildContext): (Paragraph | Table)[] {
  const borderColor = hexWithoutHash(DOCUMENT_STYLE.colors.blockquoteBorder);
  const bgFill = hexWithoutHash(DOCUMENT_STYLE.colors.blockquoteBg);
  const textColor = hexWithoutHash(DOCUMENT_STYLE.colors.muted);
  const quoteBorderSize = ptToBorderSizeEighths(DOCUMENT_STYLE.table.borderWidthPt * 6);

  const out: (Paragraph | Table)[] = [];
  for (const child of quoteNode.children ?? []) {
    if (child.type === "paragraph") {
      const runs = renderInlineList((child as MdParagraph).children, {
        sizeHalfPt: DOCUMENT_STYLE.typography.fontSizeHalfPt,
        color: textColor,
      });
      out.push(
        new Paragraph({
          indent: { left: DOCUMENT_STYLE.list.indentTwips },
          shading: { type: ShadingType.CLEAR, fill: bgFill },
          border: {
            left: {
              style: BorderStyle.SINGLE,
              size: quoteBorderSize,
              color: borderColor,
              space: DOCUMENT_STYLE.table.cellPaddingPt.left,
            },
          },
          spacing: {
            before: ptToTwip(DOCUMENT_STYLE.typography.paragraphSpacingBeforePt),
            after: ptToTwip(DOCUMENT_STYLE.typography.paragraphSpacingAfterPt),
            line: DOCUMENT_STYLE.typography.lineSpacingDocx,
            lineRule: LineRuleType.AUTO,
          },
          children: runs,
        })
      );
    } else {
      out.push(...renderBlockNode(child as RootContent, ctx));
    }
  }
  return out;
}

function renderBlockNode(node: RootContent, ctx: BuildContext): (Paragraph | Table)[] {
  switch (node.type) {
    case "heading": {
      const h = node as Heading;
      const depth = Math.min(6, Math.max(1, h.depth || 1)) as 1 | 2 | 3 | 4 | 5 | 6;
      const spec = DOCUMENT_STYLE.headings[depth];
      const headingColor = hexWithoutHash(DOCUMENT_STYLE.colors.heading);
      const runs = renderInlineList(h.children, {
        sizeHalfPt: spec.fontSizeHalfPt,
        color: headingColor,
        bold: spec.bold,
        fontFamily: DOCUMENT_STYLE.fonts.heading,
      });
      return [
        new Paragraph({
          heading: HEADING_LEVEL_MAP[depth],
          keepNext: true,
          keepLines: true,
          spacing: {
            before: spec.spacingBeforeTwips,
            after: spec.spacingAfterTwips,
            line: DOCUMENT_STYLE.typography.lineSpacingDocx,
            lineRule: LineRuleType.AUTO,
          },
          indent: { firstLine: DOCUMENT_STYLE.typography.firstLineIndentTwips },
          children: runs,
        }),
      ];
    }

    case "paragraph": {
      const p = node as MdParagraph;
      const runs = renderInlineList(p.children, {
        sizeHalfPt: DOCUMENT_STYLE.typography.fontSizeHalfPt,
        color: hexWithoutHash(DOCUMENT_STYLE.colors.text),
      });
      return [
        new Paragraph({
          spacing: {
            before: ptToTwip(DOCUMENT_STYLE.typography.paragraphSpacingBeforePt),
            after: ptToTwip(DOCUMENT_STYLE.typography.paragraphSpacingAfterPt),
            line: DOCUMENT_STYLE.typography.lineSpacingDocx,
            lineRule: LineRuleType.AUTO,
          },
          indent: { firstLine: DOCUMENT_STYLE.typography.firstLineIndentTwips },
          children: runs,
        }),
      ];
    }

    case "math": {
      const m = node as MathNode;
      const alignment =
        DOCUMENT_STYLE.equations.alignment === "center"
          ? AlignmentType.CENTER
          : AlignmentType.LEFT;
      return [
        new Paragraph({
          alignment,
          spacing: {
            before: DOCUMENT_STYLE.equations.spacingBeforeTwips,
            after: DOCUMENT_STYLE.equations.spacingAfterTwips,
            line: DOCUMENT_STYLE.typography.lineSpacingDocx,
            lineRule: LineRuleType.AUTO,
          },
          children: [safeParseLatexToDocxMath(m.value ?? "")],
        }),
      ];
    }

    case "list":
      return renderList(node as List, 0, ctx);

    case "table":
      return renderTable(node as MdTable);

    case "code":
      return renderCodeBlock(node as Code);

    case "blockquote":
      return renderBlockquote(node as Blockquote, ctx);

    case "thematicBreak":
      return [
        new Paragraph({
          spacing: {
            before: ptToTwip(DOCUMENT_STYLE.typography.paragraphSpacingAfterPt),
            after: ptToTwip(DOCUMENT_STYLE.typography.paragraphSpacingAfterPt),
            line: DOCUMENT_STYLE.typography.lineSpacingDocx,
            lineRule: LineRuleType.AUTO,
          },
          border: {
            bottom: {
              style: BorderStyle.SINGLE,
              size: ptToBorderSizeEighths(DOCUMENT_STYLE.table.borderWidthPt),
              color: hexWithoutHash(DOCUMENT_STYLE.colors.border),
            },
          },
          children: [],
        }),
      ];

    case "html": {
      const raw = (node as Html).value ?? "";
      const runs = makeTextRunsForString(
        raw,
        {
          sizeHalfPt: DOCUMENT_STYLE.typography.fontSizeHalfPt,
          color: hexWithoutHash(DOCUMENT_STYLE.colors.text),
        },
        makeFontSpec(DOCUMENT_STYLE.fonts.body)
      );
      return [
        new Paragraph({
          spacing: {
            before: ptToTwip(DOCUMENT_STYLE.typography.paragraphSpacingBeforePt),
            after: ptToTwip(DOCUMENT_STYLE.typography.paragraphSpacingAfterPt),
            line: DOCUMENT_STYLE.typography.lineSpacingDocx,
            lineRule: LineRuleType.AUTO,
          },
          indent: { firstLine: DOCUMENT_STYLE.typography.firstLineIndentTwips },
          children: runs,
        }),
      ];
    }

    default: {
      if ("children" in node && Array.isArray((node as { children?: unknown[] }).children)) {
        const nested = (node as { children: RootContent[] }).children;
        return nested.flatMap((child) => renderBlockNode(child, ctx));
      }
      return [];
    }
  }
}

function buildPageNumberFooter(): Footer | undefined {
  if (!DOCUMENT_STYLE.pageNumber.enabled && !DOCUMENT_STYLE.footer.enabled) {
    return undefined;
  }

  const fontSpec = makeFontSpec(DOCUMENT_STYLE.fonts.body);
  const sizeHalfPt = ptToHalfPt(DOCUMENT_STYLE.pageNumber.fontSizePt);
  const color = hexWithoutHash(DOCUMENT_STYLE.colors.muted);
  const children: ParagraphChild[] = [];

  if (DOCUMENT_STYLE.footer.enabled && DOCUMENT_STYLE.footer.text) {
    children.push(
      new TextRun({
        text: DOCUMENT_STYLE.pageNumber.enabled
          ? `${DOCUMENT_STYLE.footer.text}   `
          : DOCUMENT_STYLE.footer.text,
        font: fontSpec,
        size: sizeHalfPt,
        color,
      })
    );
  }

  if (DOCUMENT_STYLE.pageNumber.enabled) {
    const parts = DOCUMENT_STYLE.pageNumber.format.split(/(\{page\}|\{total\})/g);
    for (const part of parts) {
      if (!part) continue;
      if (part === "{page}") {
        children.push(
          new TextRun({
            children: [PageNumber.CURRENT],
            font: fontSpec,
            size: sizeHalfPt,
            color,
          })
        );
      } else if (part === "{total}") {
        children.push(
          new TextRun({
            children: [PageNumber.TOTAL_PAGES],
            font: fontSpec,
            size: sizeHalfPt,
            color,
          })
        );
      } else {
        children.push(
          new TextRun({
            text: part,
            font: fontSpec,
            size: sizeHalfPt,
            color,
          })
        );
      }
    }
  }

  const alignment =
    DOCUMENT_STYLE.pageNumber.position === "bottom-right"
      ? AlignmentType.RIGHT
      : AlignmentType.CENTER;

  return new Footer({
    children: [
      new Paragraph({
        alignment,
        children,
      }),
    ],
  });
}

function buildOptionalHeader(): Header | undefined {
  if (!DOCUMENT_STYLE.header.enabled || !DOCUMENT_STYLE.header.text) {
    return undefined;
  }
  return new Header({
    children: [
      new Paragraph({
        alignment: AlignmentType.RIGHT,
        children: [
          new TextRun({
            text: DOCUMENT_STYLE.header.text,
            font: makeFontSpec(DOCUMENT_STYLE.fonts.body),
            size: ptToHalfPt(DOCUMENT_STYLE.pageNumber.fontSizePt),
            color: hexWithoutHash(DOCUMENT_STYLE.colors.muted),
          }),
        ],
      }),
    ],
  });
}

function buildHeadingDefaultStyle(level: 1 | 2 | 3 | 4 | 5 | 6) {
  const spec = DOCUMENT_STYLE.headings[level];
  return {
    run: {
      font: makeFontSpec(DOCUMENT_STYLE.fonts.heading),
      size: spec.fontSizeHalfPt,
      bold: spec.bold,
      color: hexWithoutHash(DOCUMENT_STYLE.colors.heading),
    },
    paragraph: {
      spacing: {
        before: spec.spacingBeforeTwips,
        after: spec.spacingAfterTwips,
        line: DOCUMENT_STYLE.typography.lineSpacingDocx,
        lineRule: LineRuleType.AUTO,
      },
      keepNext: true,
      keepLines: true,
    },
  };
}

/**
 * Renders a DocumentModel into a DOCX Buffer using the single shared AST
 * and the authoritative DOCUMENT_STYLE spec.
 */
export async function buildDocxFromModel(model: DocumentModel): Promise<Buffer> {
  const ast: Root = parseMarkdown(model.markdown);

  const ctx: BuildContext = {
    orderedCounter: 0,
    numberingConfigs: [createUnorderedNumberingConfig()],
  };

  const bodyElements: (Paragraph | Table)[] = [];
  for (const node of ast.children) {
    bodyElements.push(...renderBlockNode(node, ctx));
  }

  const defaultFooter = buildPageNumberFooter();
  const defaultHeader = buildOptionalHeader();
  const hidePageOneNumber =
    DOCUMENT_STYLE.pageNumber.enabled && !DOCUMENT_STYLE.pageNumber.showOnPageOne;

  const doc = new Document({
    title: model.title,
    numbering: {
      config: ctx.numberingConfigs,
    },
    styles: {
      default: {
        document: {
          run: {
            font: makeFontSpec(DOCUMENT_STYLE.fonts.body),
            size: DOCUMENT_STYLE.typography.fontSizeHalfPt,
            color: hexWithoutHash(DOCUMENT_STYLE.colors.text),
          },
          paragraph: {
            spacing: {
              line: DOCUMENT_STYLE.typography.lineSpacingDocx,
              lineRule: LineRuleType.AUTO,
              before: ptToTwip(DOCUMENT_STYLE.typography.paragraphSpacingBeforePt),
              after: ptToTwip(DOCUMENT_STYLE.typography.paragraphSpacingAfterPt),
            },
            indent: {
              firstLine: DOCUMENT_STYLE.typography.firstLineIndentTwips,
            },
          },
        },
        heading1: buildHeadingDefaultStyle(1),
        heading2: buildHeadingDefaultStyle(2),
        heading3: buildHeadingDefaultStyle(3),
        heading4: buildHeadingDefaultStyle(4),
        heading5: buildHeadingDefaultStyle(5),
        heading6: buildHeadingDefaultStyle(6),
      },
    },
    sections: [
      {
        properties: {
          titlePage: hidePageOneNumber || undefined,
          page: {
            size: {
              width: DOCUMENT_STYLE.page.widthTwips,
              height: DOCUMENT_STYLE.page.heightTwips,
            },
            margin: {
              top: DOCUMENT_STYLE.page.marginsTwips.top,
              bottom: DOCUMENT_STYLE.page.marginsTwips.bottom,
              left: DOCUMENT_STYLE.page.marginsTwips.left,
              right: DOCUMENT_STYLE.page.marginsTwips.right,
            },
            pageNumbers: {
              start: DOCUMENT_STYLE.pageNumber.startAt,
            },
          },
        },
        headers: defaultHeader ? { default: defaultHeader } : undefined,
        footers: defaultFooter
          ? hidePageOneNumber
            ? { default: defaultFooter, first: new Footer({ children: [] }) }
            : { default: defaultFooter }
          : undefined,
        children: bodyElements,
      },
    ],
  });

  return await Packer.toBuffer(doc);
}
