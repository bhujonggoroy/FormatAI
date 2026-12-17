/**
 * Single authoritative visual specification for FormatAI documents.
 *
 * Pure TypeScript: no DOM, no React, no Express, no fs.
 * Every renderer (browser preview, DOCX, Chromium PDF) MUST read all
 * typography, page geometry, colors, and spacing from DOCUMENT_STYLE.
 */

export function ptToTwip(pt: number): number {
  return Math.round(pt * 20);
}

export function inchToTwip(inch: number): number {
  return Math.round(inch * 1440);
}

export function mmToTwip(mm: number): number {
  return Math.round((mm / 25.4) * 1440);
}

export function inchToPt(inch: number): number {
  return inch * 72;
}

export function mmToPt(mm: number): number {
  return (mm / 25.4) * 72;
}

export function ptToHalfPt(pt: number): number {
  return Math.round(pt * 2);
}

export function hexWithoutHash(hex: string): string {
  return hex.replace(/^#/, "");
}

function deepFreeze<T>(obj: T): Readonly<T> {
  if (obj && typeof obj === "object" && !Object.isFrozen(obj)) {
    Object.freeze(obj);
    for (const key of Object.keys(obj) as Array<keyof T>) {
      deepFreeze(obj[key]);
    }
  }
  return obj;
}

const RAW_DOCUMENT_STYLE = {
  page: {
    size: "A4" as const,
    widthMm: 210,
    heightMm: 297,
    widthIn: 210 / 25.4,
    heightIn: 297 / 25.4,
    widthPt: Number(mmToPt(210).toFixed(2)),
    heightPt: Number(mmToPt(297).toFixed(2)),
    widthTwips: mmToTwip(210),
    heightTwips: mmToTwip(297),
    marginsIn: {
      top: 1,
      bottom: 1,
      left: 1,
      right: 1,
    },
    marginsPt: {
      top: inchToPt(1),
      bottom: inchToPt(1),
      left: inchToPt(1),
      right: inchToPt(1),
    },
    marginsTwips: {
      top: inchToTwip(1),
      bottom: inchToTwip(1),
      left: inchToTwip(1),
      right: inchToTwip(1),
    },
  },
  fonts: {
    body: "Times New Roman",
    heading: "Times New Roman",
    bangla: "Noto Sans Bengali",
    code: "Consolas",
    math: "Cambria Math",
    bodyStack: '"Times New Roman", "Noto Sans Bengali", Times, serif',
    headingStack: '"Times New Roman", "Noto Sans Bengali", Times, serif',
    codeStack: '"Consolas", "Courier New", monospace',
    mathStack: '"Cambria Math", "Times New Roman", serif',
  },
  typography: {
    fontSizePt: 12,
    fontSizeHalfPt: ptToHalfPt(12),
    lineSpacing: 2,
    lineSpacingDocx: 480, // 2 * 240 twips-based line rule
    firstLineIndentIn: 0, // Owner decision: 0 (changed from 0.5 inch)
    firstLineIndentPt: 0,
    firstLineIndentTwips: 0,
    /* PROVISIONAL: confirm with owner */
    paragraphSpacingBeforePt: 0,
    /* PROVISIONAL: confirm with owner */
    paragraphSpacingAfterPt: 6,
  },
  colors: {
    // "Classic" palette
    heading: "#000000",
    text: "#000000",
    accent: "#374151", // dark gray
    tableHeaderBg: "#F3F4F6", // light gray
    tableHeaderText: "#000000",
    muted: "#6B7280", // medium gray
    paperBg: "#FFFFFF",
    /* PROVISIONAL: confirm with owner */
    border: "#D1D5DB",
    /* PROVISIONAL: confirm with owner */
    codeBg: "#F3F4F6",
    /* PROVISIONAL: confirm with owner */
    blockquoteBg: "#F9FAFB",
    /* PROVISIONAL: confirm with owner */
    blockquoteBorder: "#374151",
  },
  /* PROVISIONAL: heading sizes and spacing — confirm with owner */
  headings: {
    1: {
      fontSizePt: 18,
      fontSizeHalfPt: ptToHalfPt(18),
      lineHeight: 1.3,
      spacingBeforePt: 14,
      spacingAfterPt: 6,
      spacingBeforeTwips: ptToTwip(14),
      spacingAfterTwips: ptToTwip(6),
      bold: true,
    },
    2: {
      fontSizePt: 15,
      fontSizeHalfPt: ptToHalfPt(15),
      lineHeight: 1.35,
      spacingBeforePt: 12,
      spacingAfterPt: 4,
      spacingBeforeTwips: ptToTwip(12),
      spacingAfterTwips: ptToTwip(4),
      bold: true,
    },
    3: {
      fontSizePt: 13,
      fontSizeHalfPt: ptToHalfPt(13),
      lineHeight: 1.4,
      spacingBeforePt: 10,
      spacingAfterPt: 4,
      spacingBeforeTwips: ptToTwip(10),
      spacingAfterTwips: ptToTwip(4),
      bold: true,
    },
    4: {
      fontSizePt: 12,
      fontSizeHalfPt: ptToHalfPt(12),
      lineHeight: 1.5,
      spacingBeforePt: 8,
      spacingAfterPt: 3,
      spacingBeforeTwips: ptToTwip(8),
      spacingAfterTwips: ptToTwip(3),
      bold: true,
    },
    5: {
      fontSizePt: 12,
      fontSizeHalfPt: ptToHalfPt(12),
      lineHeight: 1.5,
      spacingBeforePt: 6,
      spacingAfterPt: 2,
      spacingBeforeTwips: ptToTwip(6),
      spacingAfterTwips: ptToTwip(2),
      bold: true,
    },
    6: {
      fontSizePt: 12,
      fontSizeHalfPt: ptToHalfPt(12),
      lineHeight: 1.5,
      spacingBeforePt: 6,
      spacingAfterPt: 2,
      spacingBeforeTwips: ptToTwip(6),
      spacingAfterTwips: ptToTwip(2),
      bold: true,
    },
  },
  table: {
    zebraRows: false,
    headerBgColor: "#F3F4F6",
    headerTextColor: "#000000",
    /* PROVISIONAL: confirm with owner */
    borderColor: "#D1D5DB",
    /* PROVISIONAL: confirm with owner */
    borderWidthPt: 0.5,
    /* PROVISIONAL: confirm with owner */
    cellPaddingPt: {
      top: 4,
      right: 6,
      bottom: 4,
      left: 6,
    },
    /* PROVISIONAL: confirm with owner */
    fontSizePt: 11,
    /* PROVISIONAL: confirm with owner */
    spacingBeforePt: 6,
    /* PROVISIONAL: confirm with owner */
    spacingAfterPt: 8,
  },
  /* PROVISIONAL: list indent and bullets — confirm with owner */
  list: {
    indentIn: 0.25,
    indentPt: inchToPt(0.25),
    indentTwips: inchToTwip(0.25),
    itemSpacingAfterPt: 2,
    bullets: ["•", "◦", "▪"] as const,
  },
  equations: {
    mode: "word_only" as const,
    alignment: "center" as const,
    /* PROVISIONAL: space around display equations — confirm with owner */
    spacingBeforePt: 8,
    /* PROVISIONAL: space around display equations — confirm with owner */
    spacingAfterPt: 8,
    spacingBeforeTwips: ptToTwip(8),
    spacingAfterTwips: ptToTwip(8),
  },
  code: {
    /* PROVISIONAL: confirm with owner */
    fontSizePt: 10.5,
    fontSizeHalfPt: ptToHalfPt(10.5),
    /* PROVISIONAL: confirm with owner */
    blockPaddingPt: 8,
  },
  pageNumber: {
    enabled: true,
    format: "Page {page} of {total}",
    position: "bottom-right" as const,
    startAt: 1,
    /**
     * Open question for owner: report text mentions hiding header/footer on page 1,
     * while the sample shows "Page 1 of 2". Default true; single boolean toggle.
     */
    showOnPageOne: true,
    /* PROVISIONAL: confirm with owner */
    fontSizePt: 10,
  },
  header: {
    enabled: false,
    text: "",
  },
  footer: {
    enabled: false,
    text: "",
  },
  ui: {
    lightAccent: "#2563EB",
    darkBackground: "#0C1017",
    darkCard: "#141A25",
    darkText: "#E7EBF3",
    darkAccent: "#2563EB",
  },
} as const;

export const DOCUMENT_STYLE = deepFreeze(RAW_DOCUMENT_STYLE);

export type DocumentStyleSpec = typeof DOCUMENT_STYLE;
