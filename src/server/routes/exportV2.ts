import express from "express";
import rateLimit from "express-rate-limit";
import { modelFromMarkdown, type DocumentModel } from "../../shared/formatDocument.ts";
import { cleanFilename } from "../../utils/filename.ts";
import { buildDocxFromModel } from "../docx/modelToDocx.ts";
import {
  buildPdfFromModel,
  PdfChromiumMissingError,
  PdfPageLimitError,
  PdfTimeoutError,
} from "../pdfService.ts";

const MAX_MARKDOWN_CHARS = 2_000_000;
const MAX_TITLE_CHARS = 200;
const MAX_FORMULAS = 2000;

type ExportV2Format = "docx" | "pdf" | "md";

const ALLOWED_FORMATS: Record<ExportV2Format, true> = {
  docx: true,
  pdf: true,
  md: true,
};

const ALLOWED_BODY_KEYS: Record<string, true> = Object.assign(Object.create(null), {
  markdown: true,
  title: true,
  format: true,
});

function hasOwn<T extends object>(obj: T, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function buildContentDisposition(baseName: string, format: ExportV2Format): string {
  const utf8Filename = `${baseName}.${format}`;
  const encodedFilename = encodeURIComponent(utf8Filename);
  const asciiRaw = baseName.replace(/[^a-zA-Z0-9._-]/g, "_").replace(/^_+|_+$/g, "");
  const asciiBase = asciiRaw || "FormatAI_Document";
  const asciiFallback = `${asciiBase}.${format}`;
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodedFilename}`;
}

interface ValidatedExportV2Request {
  format: ExportV2Format;
  model: DocumentModel;
}

function validateExportV2Middleware(
  req: express.Request,
  res: express.Response,
  next: express.NextFunction
) {
  res.setHeader("Cache-Control", "no-store");

  if (!req.is("application/json")) {
    return res.status(415).json({ error: "Content-Type must be application/json." });
  }

  const body = req.body as unknown;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return res.status(400).json({ error: "Request body must be a JSON object." });
  }

  const ownKeys = Object.getOwnPropertyNames(body);
  for (const key of ownKeys) {
    if (!hasOwn(ALLOWED_BODY_KEYS, key)) {
      return res.status(400).json({ error: `Unknown field '${key}'.` });
    }
  }

  const payload = body as Record<string, unknown>;

  if (typeof payload.format !== "string") {
    return res.status(400).json({ error: "Invalid export format. Allowed formats: docx, pdf, md." });
  }
  const normalizedFormat = payload.format.trim().toLowerCase();
  if (!hasOwn(ALLOWED_FORMATS, normalizedFormat)) {
    return res.status(400).json({ error: "Invalid export format. Allowed formats: docx, pdf, md." });
  }
  const format = normalizedFormat as ExportV2Format;

  if (typeof payload.markdown !== "string" || payload.markdown.trim().length === 0) {
    return res.status(400).json({ error: "Field 'markdown' must be a non-empty string." });
  }
  if (payload.markdown.length > MAX_MARKDOWN_CHARS) {
    return res.status(413).json({ error: "Markdown exceeds maximum allowed size." });
  }

  let title: string | undefined;
  if (payload.title !== undefined) {
    if (typeof payload.title !== "string" || payload.title.length > MAX_TITLE_CHARS) {
      return res.status(400).json({ error: "Field 'title' must be a string of at most 200 characters." });
    }
    title = payload.title;
  }

  const model = modelFromMarkdown(payload.markdown, title);
  if (model.stats.formulas > MAX_FORMULAS) {
    return res.status(413).json({ error: "Document exceeds maximum allowed formula count." });
  }

  res.locals.exportV2 = { format, model } satisfies ValidatedExportV2Request;
  return next();
}

export const handleExportV2 = async (_req: express.Request, res: express.Response) => {
  const startMs = Date.now();
  const validated = res.locals.exportV2 as ValidatedExportV2Request | undefined;
  if (!validated) {
    return res.status(400).json({ error: "Invalid export request." });
  }

  const { format, model } = validated;

  try {
    let outBuffer: Buffer;
    let contentType: string;

    if (format === "docx") {
      outBuffer = await buildDocxFromModel(model);
      contentType = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
    } else if (format === "pdf") {
      outBuffer = await buildPdfFromModel(model);
      contentType = "application/pdf";
    } else {
      outBuffer = Buffer.from(model.markdown, "utf-8");
      contentType = "text/markdown; charset=utf-8";
    }

    const safeBase = cleanFilename(model.title, "FormatAI_Document");
    const contentDisposition = buildContentDisposition(safeBase, format);
    const durationMs = Date.now() - startMs;

    console.info(
      JSON.stringify({
        event: "export_v2",
        format,
        bytes: outBuffer.length,
        durationMs,
      })
    );

    res.setHeader("Content-Type", contentType);
    res.setHeader("Content-Disposition", contentDisposition);
    res.setHeader("Content-Length", String(outBuffer.length));
    res.setHeader("Cache-Control", "no-store");
    return res.status(200).end(outBuffer);
  } catch (err: unknown) {
    console.error(
      JSON.stringify({
        event: "export_v2_error",
        format,
        durationMs: Date.now() - startMs,
      })
    );

    if (err instanceof PdfPageLimitError) {
      return res.status(413).json({ error: err.message });
    }
    if (err instanceof PdfChromiumMissingError) {
      return res.status(503).json({ error: err.message });
    }
    if (err instanceof PdfTimeoutError) {
      return res.status(504).json({ error: err.message });
    }
    return res.status(500).json({ error: "Failed to export document." });
  }
};

export function createExportV2Router(): express.Router {
  const router = express.Router();

  const windowMs = parsePositiveInt(
    process.env.PDF_RATE_LIMIT_WINDOW_MS ?? process.env.RATE_LIMIT_WINDOW_MS,
    10 * 60 * 1000
  );
  const maxPdfPerWindow = parsePositiveInt(process.env.PDF_RATE_LIMIT_MAX, 15);

  const pdfOnlyLimiter = rateLimit({
    windowMs,
    max: maxPdfPerWindow,
    standardHeaders: true,
    legacyHeaders: false,
    statusCode: 429,
    message: { error: "Too many PDF export requests. Please try again later." },
    skip: (_req, res) => {
      const validated = res.locals.exportV2 as ValidatedExportV2Request | undefined;
      return !validated || validated.format !== "pdf";
    },
  });

  // Order matters: validate body first so PDF rate limit runs after body parsing and counts PDF requests only.
  router.post("/api/v2/export", validateExportV2Middleware, pdfOnlyLimiter, handleExportV2);
  return router;
}

export const exportV2Router = createExportV2Router();
