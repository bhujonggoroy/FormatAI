import type express from "express";
import rateLimit from "express-rate-limit";

export const EXPORT_PATHS = ["/api/v2/export"];

const num = (v: string | undefined, d: number) => {
  const n = parseInt(v || "", 10);
  return Number.isFinite(n) && n > 0 ? n : d;
};

function makeLimiter(max: number, windowMs: number, message: string) {
  return rateLimit({
    windowMs,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    statusCode: 429,
    message: { error: message },
  });
}

export function applyRateLimiting(app: express.Express) {
  const windowMs = num(process.env.RATE_LIMIT_WINDOW_MS, 10 * 60 * 1000);
  const exp = makeLimiter(
    num(process.env.EXPORT_RATE_LIMIT_MAX, num(process.env.RATE_LIMIT_MAX, 60)),
    windowMs,
    "Too many requests. Please try again later."
  );

  EXPORT_PATHS.forEach((p) => app.use(p, exp));
}

// Central error handling middleware: JSON 413 for oversized payloads, JSON 500 without stack traces
export function centralErrorHandler(
  err: any,
  _req: express.Request,
  res: express.Response,
  _next: express.NextFunction
) {
  if (err?.status === 413 || err?.type === "entity.too.large") {
    return res.status(413).json({ error: "Payload too large. Request body exceeds limit of 10MB." });
  }
  const statusCode =
    typeof err?.statusCode === "number" ? err.statusCode : typeof err?.status === "number" ? err.status : 500;
  const message = statusCode >= 500 ? "Internal server error" : err?.message || "An unexpected error occurred";
  return res.status(statusCode).json({ error: message });
}
