import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { chromium, type Browser, type BrowserContext } from "playwright-core";
import { DOCUMENT_STYLE } from "../shared/documentStyle.ts";
import { documentCss, renderDocumentBlocks } from "../shared/documentHtml.ts";
import type { DocumentModel } from "../shared/formatDocument.ts";

const require = createRequire(import.meta.url);

const MAX_PDF_PAGES = 200;
const PDF_RENDER_TIMEOUT_MS = parsePositiveInt(process.env.PDF_TIMEOUT_MS, 30_000);
const MAX_CONCURRENT_PDFS = parsePositiveInt(process.env.PDF_MAX_CONCURRENT, 2);

export class PdfPageLimitError extends Error {
  readonly statusCode = 413;
  constructor(pageCount: number) {
    super(`Document exceeds the maximum allowed limit of ${MAX_PDF_PAGES} pages (rendered ${pageCount} pages).`);
    this.name = "PdfPageLimitError";
  }
}

export class PdfChromiumMissingError extends Error {
  readonly statusCode = 503;
  constructor() {
    super("Chromium browser is unavailable for PDF rendering. Install it with: npx playwright-core install chromium");
    this.name = "PdfChromiumMissingError";
  }
}

export class PdfTimeoutError extends Error {
  readonly statusCode = 504;
  constructor() {
    super("PDF rendering timed out.");
    this.name = "PdfTimeoutError";
  }
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function escapeHtmlText(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

let cachedInlinedKatexCss: string | null = null;

function getFontMimeType(filename: string): string {
  const lower = filename.toLowerCase();
  if (lower.endsWith(".woff2")) return "font/woff2";
  if (lower.endsWith(".woff")) return "font/woff";
  if (lower.endsWith(".ttf")) return "font/ttf";
  return "application/octet-stream";
}

function getInlinedKatexCss(): string {
  if (cachedInlinedKatexCss !== null) {
    return cachedInlinedKatexCss;
  }

  const katexCssPath = require.resolve("katex/dist/katex.min.css");
  const katexDistDir = path.dirname(katexCssPath);
  const rawCss = fs.readFileSync(katexCssPath, "utf-8");

  cachedInlinedKatexCss = rawCss.replace(/url\((['"]?)fonts\/([^)'"]+)\1\)/g, (match, _quote, fontFile: string) => {
    const safeFile = path.basename(fontFile);
    const fullPath = path.join(katexDistDir, "fonts", safeFile);
    if (!fs.existsSync(fullPath)) {
      return match;
    }
    const b64 = fs.readFileSync(fullPath).toString("base64");
    const mime = getFontMimeType(safeFile);
    return `url("data:${mime};base64,${b64}")`;
  });

  return cachedInlinedKatexCss;
}

function buildHeaderTemplate(): string {
  const s = DOCUMENT_STYLE;
  if (!s.header.enabled || !s.header.text) {
    return "<span></span>";
  }
  return `<div style="width:100%;box-sizing:border-box;font-family:${s.fonts.bodyStack};font-size:${s.pageNumber.fontSizePt}pt;color:${s.colors.muted};text-align:right;padding:0 ${s.page.marginsIn.right}in 0 ${s.page.marginsIn.left}in;">${escapeHtmlText(s.header.text)}</div>`;
}

function buildFooterTemplate(): string {
  const s = DOCUMENT_STYLE;
  if (!s.pageNumber.enabled && (!s.footer.enabled || !s.footer.text)) {
    return "<span></span>";
  }

  const align = s.pageNumber.position === "bottom-right" ? "right" : "center";
  const parts: string[] = [];

  if (s.footer.enabled && s.footer.text) {
    parts.push(escapeHtmlText(s.footer.text));
  }

  if (s.pageNumber.enabled) {
    const formatted = escapeHtmlText(s.pageNumber.format)
      .replace(/\{page\}/g, '<span class="pageNumber"></span>')
      .replace(/\{total\}/g, '<span class="totalPages"></span>');
    parts.push(formatted);
  }

  return `<div style="width:100%;box-sizing:border-box;font-family:${s.fonts.bodyStack};font-size:${s.pageNumber.fontSizePt}pt;color:${s.colors.muted};text-align:${align};padding:0 ${s.page.marginsIn.right}in 0.2in ${s.page.marginsIn.left}in;">${parts.join(" &nbsp; ")}</div>`;
}

export function buildPrintHtml(model: DocumentModel): string {
  const katexCss = getInlinedKatexCss();
  const sharedCss = documentCss();
  const bodyBlocks = renderDocumentBlocks(model.markdown).join("\n");
  const safeTitle = escapeHtmlText(model.title || "Document");

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; font-src data:; img-src data:;" />
<title>${safeTitle}</title>
<style>
${katexCss}
</style>
<style>
html, body {
  margin: 0;
  padding: 0;
  background: ${DOCUMENT_STYLE.colors.paperBg};
}
${sharedCss}
</style>
</head>
<body>
<main class="doc-surface">
${bodyBlocks}
</main>
</body>
</html>`;
}

export function countPdfPagesFromBuffer(pdfBuffer: Buffer): number {
  const latin1 = pdfBuffer.toString("latin1");
  const dictMatches = latin1.match(/<<[\s\S]{0,600}?\/Type\s*\/Pages\b[\s\S]{0,600}?>>/g);
  if (dictMatches && dictMatches.length > 0) {
    let maxCount = 0;
    for (const dict of dictMatches) {
      const countMatch = dict.match(/\/Count\s+(\d+)/);
      if (countMatch) {
        const val = Number.parseInt(countMatch[1], 10);
        if (val > maxCount) maxCount = val;
      }
    }
    if (maxCount > 0) return maxCount;
  }
  const leafMatches = latin1.match(/\/Type\s*\/Page(?!s)\b/g);
  return leafMatches ? leafMatches.length : 0;
}

/**
 * FIFO semaphore capping concurrent PDF renders at MAX_CONCURRENT_PDFS (default 2).
 */
class FifoSemaphore {
  private active = 0;
  private readonly queue: Array<() => void> = [];
  constructor(private readonly limit: number) {}

  async acquire(): Promise<void> {
    if (this.active < this.limit) {
      this.active += 1;
      return;
    }
    await new Promise<void>((resolve) => {
      this.queue.push(resolve);
    });
    this.active += 1;
  }

  release(): void {
    this.active = Math.max(0, this.active - 1);
    const next = this.queue.shift();
    if (next) next();
  }
}

const pdfSemaphore = new FifoSemaphore(MAX_CONCURRENT_PDFS);

let browserPromise: Promise<Browser> | null = null;

function resolveChromiumExecutablePath(): string {
  const envPath = process.env.CHROME_PATH?.trim();
  if (envPath) {
    if (!fs.existsSync(envPath)) {
      throw new PdfChromiumMissingError();
    }
    return envPath;
  }

  let playwrightExecPath: string;
  try {
    playwrightExecPath = chromium.executablePath();
  } catch {
    throw new PdfChromiumMissingError();
  }

  if (!playwrightExecPath || !fs.existsSync(playwrightExecPath)) {
    throw new PdfChromiumMissingError();
  }
  return playwrightExecPath;
}

async function getBrowser(): Promise<Browser> {
  if (browserPromise) {
    try {
      const existing = await browserPromise;
      if (existing.isConnected()) {
        return existing;
      }
    } catch {
      browserPromise = null;
    }
    browserPromise = null;
  }

  const executablePath = resolveChromiumExecutablePath();
  const launchArgs =
    process.env.DEV_NO_SANDBOX === "1"
      ? ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage"]
      : ["--disable-dev-shm-usage"];

  browserPromise = chromium
    .launch({
      executablePath,
      headless: true,
      args: launchArgs,
    })
    .then((browser) => {
      browser.on("disconnected", () => {
        browserPromise = null;
      });
      return browser;
    })
    .catch((err) => {
      browserPromise = null;
      throw err;
    });

  return browserPromise;
}

export async function closePdfBrowser(): Promise<void> {
  const pending = browserPromise;
  browserPromise = null;
  if (!pending) return;
  try {
    const browser = await pending;
    await browser.close();
  } catch {
    // Ignore close errors during shutdown
  }
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new PdfTimeoutError()), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Renders a DocumentModel into an A4 PDF Buffer via hardened headless Chromium.
 * Uses the exact same renderDocumentBlocks() and documentCss() as the browser preview.
 */
export async function buildPdfFromModel(model: DocumentModel): Promise<Buffer> {
  await pdfSemaphore.acquire();
  let context: BrowserContext | null = null;

  try {
    return await withTimeout(
      (async () => {
        const browser = await getBrowser();
        context = await browser.newContext({
          javaScriptEnabled: false,
          acceptDownloads: false,
          serviceWorkers: "block",
          permissions: [],
          bypassCSP: false,
          offline: true,
        });

        await context.route("**/*", (route) => {
          const url = route.request().url();
          if (url.startsWith("data:") || url === "about:blank") {
            return route.continue();
          }
          return route.abort("blockedbyclient");
        });

        const page = await context.newPage();
        page.setDefaultTimeout(PDF_RENDER_TIMEOUT_MS);

        const html = buildPrintHtml(model);
        await page.setContent(html, {
          waitUntil: "load",
          timeout: PDF_RENDER_TIMEOUT_MS,
        });

        const s = DOCUMENT_STYLE;
        const pdfUint8 = await page.pdf({
          format: s.page.size,
          printBackground: true,
          margin: {
            top: `${s.page.marginsIn.top}in`,
            right: `${s.page.marginsIn.right}in`,
            bottom: `${s.page.marginsIn.bottom}in`,
            left: `${s.page.marginsIn.left}in`,
          },
          displayHeaderFooter: s.pageNumber.enabled || s.header.enabled || s.footer.enabled,
          headerTemplate: buildHeaderTemplate(),
          footerTemplate: buildFooterTemplate(),
        });

        const pdfBuffer = Buffer.from(pdfUint8);
        const pageCount = countPdfPagesFromBuffer(pdfBuffer);
        if (pageCount > MAX_PDF_PAGES) {
          throw new PdfPageLimitError(pageCount);
        }

        return pdfBuffer;
      })(),
      PDF_RENDER_TIMEOUT_MS
    );
  } finally {
    if (context) {
      await (context as BrowserContext).close().catch(() => {});
    }
    pdfSemaphore.release();
  }
}
