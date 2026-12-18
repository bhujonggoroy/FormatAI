import { createHash } from "node:crypto";
import type express from "express";
import helmet from "helmet";

// Exact inline preamble injected by @vitejs/plugin-react during Vite dev mode.
const VITE_REACT_REFRESH_PREAMBLE =
  'import { injectIntoGlobalHook } from "/@react-refresh";\n' +
  "injectIntoGlobalHook(window);\n" +
  "window.$RefreshReg$ = () => {};\n" +
  "window.$RefreshSig$ = () => (type) => type;";

export const VITE_REACT_REFRESH_PREAMBLE_HASH = `'sha256-${createHash("sha256")
  .update(VITE_REACT_REFRESH_PREAMBLE)
  .digest("base64")}'`;

export interface SecurityMiddlewareOptions {
  isDev?: boolean;
  devScriptHashes?: string[];
}

function isValidFrameAncestorOrigin(token: string): string | null {
  try {
    const parsed = new URL(token);
    if (parsed.origin !== token) return null;
    if (parsed.hostname.includes("*")) return null;
    if (parsed.protocol === "https:") return parsed.origin;
    if (
      parsed.protocol === "http:" &&
      (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1" || parsed.hostname === "[::1]")
    ) {
      return parsed.origin;
    }
    return null;
  } catch {
    return null;
  }
}

export function resolveFrameAncestorsFromEnv(): {
  directives: string[];
  hasExternalOrigins: boolean;
  hasSelf: boolean;
} {
  const rawTokens: string[] = [];

  const explicitEnv = process.env.ALLOWED_FRAME_ANCESTORS?.trim();
  if (explicitEnv) {
    if (explicitEnv === "'none'") {
      return { directives: ["'none'"], hasExternalOrigins: false, hasSelf: false };
    }
    rawTokens.push(...explicitEnv.split(/[\s,]+/));
  }

  const cspHeaderValue = process.env.CSP_HEADER_VALUE?.trim();
  if (cspHeaderValue) {
    const directives = cspHeaderValue.split(";").map((d) => d.trim());
    for (const dir of directives) {
      if (/^frame-ancestors\s+/i.test(dir)) {
        const rest = dir.replace(/^frame-ancestors\s+/i, "").trim();
        rawTokens.push(...rest.split(/\s+/));
      }
    }
  }

  let hasSelf = false;
  const externalOrigins: string[] = [];
  for (const raw of rawTokens) {
    const token = raw.trim();
    if (!token || token === "'none'" || token === "*") continue;
    if (token === "'self'") {
      hasSelf = true;
      continue;
    }
    const validOrigin = isValidFrameAncestorOrigin(token);
    if (validOrigin && !externalOrigins.includes(validOrigin)) {
      externalOrigins.push(validOrigin);
    }
  }

  if (externalOrigins.length > 0) {
    return {
      directives: ["'self'", ...externalOrigins],
      hasExternalOrigins: true,
      hasSelf: true,
    };
  }

  if (hasSelf) {
    return {
      directives: ["'self'"],
      hasExternalOrigins: false,
      hasSelf: true,
    };
  }

  return {
    directives: ["'none'"],
    hasExternalOrigins: false,
    hasSelf: false,
  };
}

/**
 * Strict security headers middleware for FormatAI.
 */
export function createSecurityMiddleware(options: SecurityMiddlewareOptions = {}): express.RequestHandler {
  const isDev = Boolean(options.isDev);
  const scriptSrc = isDev
    ? ["'self'", VITE_REACT_REFRESH_PREAMBLE_HASH, ...(options.devScriptHashes ?? [])]
    : ["'self'"];
  const connectSrc = isDev ? ["'self'", "ws:", "wss:"] : ["'self'"];

  const framePolicy = resolveFrameAncestorsFromEnv();

  // X-Frame-Options only supports DENY or SAMEORIGIN; it must be disabled when
  // cross-origin trusted preview origins are configured via CSP frame-ancestors.
  const frameguardOption = framePolicy.hasExternalOrigins
    ? false
    : framePolicy.hasSelf
      ? { action: "sameorigin" as const }
      : { action: "deny" as const };

  // When cross-origin preview framing is enabled, allow cross-origin resource loading
  // so COEP-enabled hosting frames and preview shells do not block the framed document.
  const corpPolicy = framePolicy.hasExternalOrigins ? ("cross-origin" as const) : ("same-origin" as const);

  return helmet({
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc,
        styleSrc: ["'self'", "'unsafe-inline'"],
        fontSrc: ["'self'", "data:"],
        imgSrc: ["'self'", "data:", "blob:"],
        connectSrc,
        workerSrc: ["'self'"],
        manifestSrc: ["'self'"],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
        frameAncestors: framePolicy.directives,
      },
    },
    strictTransportSecurity: {
      maxAge: 31536000,
      includeSubDomains: true,
    },
    xContentTypeOptions: true,
    referrerPolicy: { policy: "no-referrer" },
    crossOriginOpenerPolicy: { policy: "same-origin" },
    crossOriginResourcePolicy: { policy: corpPolicy },
    crossOriginEmbedderPolicy: false,
    frameguard: frameguardOption,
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
