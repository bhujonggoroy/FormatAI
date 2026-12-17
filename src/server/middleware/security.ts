import type express from "express";
import helmet from "helmet";

/**
 * Strict security headers middleware for FormatAI.
 * Keeps legacy relaxed CSP/framing policy ONLY when LEGACY_UI=1.
 */
export function createSecurityMiddleware(): express.RequestHandler {
  if (process.env.LEGACY_UI === "1") {
    return helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'", "'unsafe-inline'", "'unsafe-eval'"],
          styleSrc: ["'self'", "'unsafe-inline'"],
          fontSrc: ["'self'", "data:"],
          imgSrc: ["'self'", "data:", "blob:", "https:"],
          connectSrc: ["'self'", "https:", "http:"],
          mediaSrc: ["'self'", "data:", "blob:"],
          objectSrc: ["'none'"],
          frameAncestors: ["'self'", "*"],
        },
      },
      crossOriginEmbedderPolicy: false,
      crossOriginResourcePolicy: { policy: "cross-origin" },
      frameguard: false,
    });
  }

  return helmet({
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        fontSrc: ["'self'", "data:"],
        imgSrc: ["'self'", "data:", "blob:"],
        connectSrc: ["'self'"],
        workerSrc: ["'self'"],
        manifestSrc: ["'self'"],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
        frameAncestors: ["'none'"],
      },
    },
    strictTransportSecurity: {
      maxAge: 31536000,
      includeSubDomains: true,
    },
    xContentTypeOptions: true,
    referrerPolicy: { policy: "no-referrer" },
    crossOriginOpenerPolicy: { policy: "same-origin" },
    crossOriginResourcePolicy: { policy: "same-origin" },
    crossOriginEmbedderPolicy: false,
    frameguard: { action: "deny" },
  });
}

/**
 * AI endpoints are paused by default and return 404 unless AI_ENABLED=true.
 */
export const aiGateMiddleware: express.RequestHandler = (req, res, next) => {
  const p = req.path;
  const isAiRoute =
    p === "/api/ai" ||
    p.startsWith("/api/ai/") ||
    p === "/api/polish" ||
    p === "/api/preview-clean" ||
    p.startsWith("/api/repair-");

  if (!isAiRoute || process.env.AI_ENABLED === "true") {
    return next();
  }
  res.setHeader("Cache-Control", "no-store");
  return res.status(404).json({ error: "Not found" });
};
