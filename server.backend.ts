import dns from "node:dns";
dns.setDefaultResultOrder("ipv4first");
import http from "node:http";
import { fileURLToPath } from "node:url";
import express from "express";
import path from "path";
import fs from "fs";
import compression from "compression";
import { applyRateLimiting, centralErrorHandler } from "./src/server/middleware/rateLimit.ts";
import { createSecurityMiddleware } from "./src/server/middleware/security.ts";
import { healthRouter } from "./src/server/routes/health.ts";
import { createExportV2Router } from "./src/server/routes/exportV2.ts";

export function isProductionMode(): boolean {
  const entryPath = fileURLToPath(import.meta.url);
  if (entryPath.endsWith(path.join("dist", "server.mjs"))) return true;
  if (process.env.NODE_ENV === "production") return true;
  if (process.env.VERCEL) return true;
  return false;
}
export function getTargetPort(): number {
  const portArgIdx = process.argv.indexOf("--port");
  if (portArgIdx !== -1 && process.argv[portArgIdx + 1]) {
    const val = Number(process.argv[portArgIdx + 1]);
    if (!isNaN(val) && val > 0) return val;
  }
  if (process.env.DEFAULT_APP_PORT) {
    const val = Number(process.env.DEFAULT_APP_PORT);
    if (!isNaN(val) && val > 0) return val;
  }
  if (process.env.NGINX_PORT && String(process.env.PORT) === String(process.env.NGINX_PORT)) return 3000;
  if (process.env.PORT && process.env.PORT !== "8080") {
    const val = Number(process.env.PORT);
    if (!isNaN(val) && val > 0) return val;
  }
  return 3000;
}

const PORT = getTargetPort();

export function createServerApp(options: { isDev?: boolean } = {}): express.Express {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", 1);
  app.use(createSecurityMiddleware({ isDev: options.isDev }));

  // Compress text/JSON/HTML/JS/CSS, skipping already-compressed binary payloads (docx, pdf, zip)
  app.use(
    compression({
      filter: (req, res) => {
        if (req.headers["x-no-compression"]) return false;
        const contentType = res.getHeader("Content-Type") || "";
        const ctStr = String(contentType).toLowerCase();
        if (
          ctStr.includes("application/vnd.openxmlformats-officedocument") ||
          ctStr.includes("application/pdf") ||
          ctStr.includes("application/zip") ||
          ctStr.includes("image/") ||
          ctStr.includes("font/")
        ) {
          return false;
        }
        return compression.filter(req, res);
      },
    })
  );

  // Requirement 6: every /api route -> Cache-Control: no-store
  app.use((req, res, next) => {
    if (req.path.startsWith("/api")) {
      res.setHeader("Cache-Control", "no-store");
    }
    next();
  });

  applyRateLimiting(app);
  app.use(express.json({ limit: "10mb" }));

  app.use(healthRouter);
  app.use(createExportV2Router());
  app.use("/api", (_req, res) => {
    res.status(404).json({ error: "Not found" });
  });
  app.use(centralErrorHandler);
  return app;
}

export const app = createServerApp({ isDev: !isProductionMode() });
let isServerListening = false;
let activeHttpServer: http.Server | null = null;

export async function startStandaloneServer() {
  if (isServerListening && activeHttpServer) return activeHttpServer;
  isServerListening = true;
  const httpServer = http.createServer(app);
  activeHttpServer = httpServer;

  const distPath = path.join(process.cwd(), "dist");
  const hasDist = fs.existsSync(distPath) && fs.existsSync(path.join(distPath, "index.html"));
  const isProduction = isProductionMode();

  const serveStaticWithHeaders = (rootPath: string) => {
    app.use(
      "/assets",
      express.static(path.join(rootPath, "assets"), {
        maxAge: "1y",
        immutable: true,
        setHeaders: (res) => {
          res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
        },
      })
    );
    app.use(
      express.static(rootPath, {
        setHeaders: (res, filePath) => {
          if (filePath.endsWith("index.html")) {
            res.setHeader("Cache-Control", "no-cache");
          }
        },
      })
    );
    app.get("*", (_req, res) => {
      res.setHeader("Cache-Control", "no-cache");
      res.sendFile(path.join(rootPath, "index.html"));
    });
  };

  if (isProduction && hasDist) {
    serveStaticWithHeaders(distPath);
  } else if (!isProduction) {
    let viteMiddleware: express.RequestHandler | null = null;
    let viteReadyPromise: Promise<void> | null = null;
    app.use((req, res, next) => {
      if (viteMiddleware) return viteMiddleware(req, res, next);
      if (viteReadyPromise) {
        return viteReadyPromise.then(() => (viteMiddleware ? viteMiddleware(req, res, next) : next())).catch(next);
      }
      return next();
    });
    httpServer.once("listening", () => {
      viteReadyPromise = (async () => {
        try {
          const { createServer: createViteServer } = await import("vite");
          const vite = await createViteServer({
            server: { middlewareMode: true, ws: { server: httpServer } },
            appType: "spa",
          });
          viteMiddleware = vite.middlewares;
        } catch (viteErr) {
          console.warn("Vite middleware unavailable, serving dist fallback:", viteErr);
          if (fs.existsSync(distPath)) {
            serveStaticWithHeaders(distPath);
          }
        }
      })();
    });
  } else if (fs.existsSync(distPath)) {
    serveStaticWithHeaders(distPath);
  }

  httpServer.on("error", (err: any) => {
    if (err.code === "EADDRINUSE") {
      console.warn(`[FormatAI Server] Port ${PORT} is already in use. Server instance already running.`);
    } else {
      console.error("[FormatAI Server] HTTP server error:", err);
    }
  });

  httpServer.listen(PORT, "0.0.0.0", () => {
    console.log(`FormatAI Server running on http://0.0.0.0:${PORT}`);
  });
  return httpServer;
}

const mainArg = process.argv[1] ? path.resolve(process.argv[1]) : "";
const isServerEntry =
  mainArg.endsWith(`${path.sep}server.ts`) ||
  mainArg.endsWith(`${path.sep}server.backend.ts`) ||
  mainArg.endsWith(path.join("dist", "server.mjs"));

if (!process.env.VERCEL && isServerEntry) {
  startStandaloneServer().catch((err) => console.error("Failed to start server:", err));
}

export default app;
