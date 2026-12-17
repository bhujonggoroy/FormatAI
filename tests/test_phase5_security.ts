import assert from "node:assert";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import express from "express";
import { chromium } from "playwright-core";
import { createServerApp } from "../server.backend.ts";
import { closePdfBrowser } from "../src/server/pdfService.ts";

let passed = 0;
let failed = 0;

function check(ok: boolean, name: string, detail = ""): void {
  if (ok) {
    passed++;
    console.log(`PASS  ${name}`);
  } else {
    failed++;
    console.error(`FAIL  ${name}${detail ? " -> " + detail : ""}`);
  }
}

function listFilesRecursive(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listFilesRecursive(full));
    } else {
      out.push(full);
    }
  }
  return out;
}

async function main(): Promise<void> {
  const rootDir = process.cwd();
  const distDir = path.join(rootDir, "dist");
  const distIndex = path.join(distDir, "index.html");

  assert.ok(
    fs.existsSync(distIndex),
    "dist/index.html must exist before running Phase 5 security tests (run `npm run build` first)"
  );

  // 1. Static / Build security checks
  const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, "package.json"), "utf-8")) as {
    dependencies?: Record<string, string>;
  };
  check(
    pkg.dependencies?.["playwright-core"] === "1.66.0",
    "playwright-core is pinned without ^ or ~ in package.json",
    String(pkg.dependencies?.["playwright-core"])
  );

  const distFiles = listFilesRecursive(distDir).filter((f) => /\.(html|js|mjs|css)$/i.test(f));
  const googleFontRefs = distFiles.filter((f) => {
    const txt = fs.readFileSync(f, "utf-8");
    return /fonts\.googleapis\.com|fonts\.gstatic\.com/i.test(txt);
  });
  check(
    googleFontRefs.length === 0,
    "Built artifacts in dist/ contain zero fonts.googleapis.com / fonts.gstatic.com references",
    googleFontRefs.join(", ")
  );

  const swContent = fs.readFileSync(path.join(rootDir, "public", "service-worker.js"), "utf-8");
  check(
    swContent.includes("url.pathname.startsWith('/api')") && swContent.includes("event.request.method !== 'GET'"),
    "Service worker never caches /api/* responses or non-GET mutations"
  );

  // 2. Boot hardened server serving dist/ + API routes
  const prevAi = process.env.AI_ENABLED;
  const prevExpose = process.env.EXPOSE_PROJECT_FILES;
  const prevLegacy = process.env.LEGACY_UI;
  delete process.env.AI_ENABLED;
  delete process.env.EXPOSE_PROJECT_FILES;
  delete process.env.LEGACY_UI;

  const rootApp = express();
  rootApp.use(createServerApp());
  rootApp.use(express.static(distDir, { index: "index.html" }));
  rootApp.get(/.*/, (_req, res) => {
    res.sendFile(distIndex);
  });

  const server = http.createServer(rootApp);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  const launchArgs =
    process.env.DEV_NO_SANDBOX === "1"
      ? ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage"]
      : ["--disable-dev-shm-usage"];
  const browser = await chromium.launch({ headless: true, args: launchArgs });

  try {
    // 3. HTTP security headers on /
    const rootRes = await fetch(`${baseUrl}/`, {
      headers: { Origin: "https://evil.example.com" },
    });
    const csp = rootRes.headers.get("content-security-policy") || "";
    const scriptSrcMatch = csp.match(/script-src\s+([^;]+)/i);
    const scriptSrc = scriptSrcMatch?.[1] ?? "";

    check(rootRes.status === 200, "GET / returns 200 OK");
    check(!rootRes.headers.has("x-powered-by"), "X-Powered-By header is disabled");
    check(!rootRes.headers.has("access-control-allow-origin"), "No CORS Access-Control-Allow-Origin header emitted");
    check(Boolean(rootRes.headers.get("strict-transport-security")), "Strict-Transport-Security header present");
    check(rootRes.headers.get("x-content-type-options") === "nosniff", "X-Content-Type-Options: nosniff present");
    check(rootRes.headers.get("referrer-policy") === "no-referrer", "Referrer-Policy: no-referrer present");
    check(rootRes.headers.get("cross-origin-opener-policy") === "same-origin", "COOP same-origin present");
    check(rootRes.headers.get("cross-origin-resource-policy") === "same-origin", "CORP same-origin present");
    check(rootRes.headers.get("x-frame-options") === "DENY", "X-Frame-Options: DENY present");
    check(!csp.includes("unsafe-eval"), "CSP does not contain unsafe-eval", csp);
    check(
      scriptSrc.trim() === "'self'" && !scriptSrc.includes("unsafe-inline"),
      "CSP script-src is strictly 'self' with no unsafe-inline",
      scriptSrc
    );
    check(
      csp.includes("default-src 'self'") &&
        csp.includes("style-src 'self' 'unsafe-inline'") &&
        csp.includes("font-src 'self' data:") &&
        csp.includes("img-src 'self' data: blob:") &&
        csp.includes("connect-src 'self'") &&
        csp.includes("worker-src 'self'") &&
        csp.includes("manifest-src 'self'") &&
        csp.includes("object-src 'none'") &&
        csp.includes("base-uri 'self'") &&
        csp.includes("form-action 'self'") &&
        csp.includes("frame-ancestors 'none'"),
      "CSP contains all required strict directives",
      csp
    );

    // 4. Health & disabled routes
    const healthRes = await fetch(`${baseUrl}/api/health`);
    const healthJson = (await healthRes.json()) as Record<string, unknown>;
    check(
      healthRes.status === 200 &&
        healthJson.status === "ok" &&
        healthJson.service === "FormatAI" &&
        !("has_gemini_key" in healthJson),
      "/api/health returns status without key availability info",
      JSON.stringify(healthJson)
    );

    const projectFilesRes = await fetch(`${baseUrl}/api/project-files`);
    check(projectFilesRes.status === 404, "GET /api/project-files returns 404 by default");

    const gatedRoutes: Array<{ method: "GET" | "POST"; path: string; body?: unknown }> = [
      { method: "GET", path: "/api/ai/config" },
      { method: "POST", path: "/api/ai/test", body: { providerId: "gemini" } },
      { method: "POST", path: "/api/polish", body: { text: "hello" } },
      { method: "POST", path: "/api/preview-clean", body: { text: "hello" } },
      { method: "POST", path: "/api/repair-block", body: { targetBlock: { rawText: "x" } } },
      { method: "POST", path: "/api/repair-fragment", body: { targetBlock: { rawText: "x" } } },
    ];
    for (const r of gatedRoutes) {
      const resp = await fetch(`${baseUrl}${r.path}`, {
        method: r.method,
        headers: r.body ? { "Content-Type": "application/json" } : undefined,
        body: r.body ? JSON.stringify(r.body) : undefined,
      });
      check(resp.status === 404, `${r.method} ${r.path} returns 404 when AI_ENABLED is unset`, String(resp.status));
    }

    // 5. Validation: 415 / 400 / 413 + No document text/title in logs
    const secretSentinel = "ULTRA_SECRET_SENTINEL_WORD_987654";
    const capturedLogs: string[] = [];
    const origInfo = console.info;
    const origLog = console.log;
    const origWarn = console.warn;
    const origError = console.error;
    const capture =
      (fn: (...args: unknown[]) => void) =>
      (...args: unknown[]) => {
        capturedLogs.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
        fn(...args);
      };
    console.info = capture(origInfo);
    console.log = capture(origLog);
    console.warn = capture(origWarn);
    console.error = capture(origError);

    try {
      const res415 = await fetch(`${baseUrl}/api/v2/export`, {
        method: "POST",
        headers: { "Content-Type": "text/plain" },
        body: "markdown=hello",
      });
      check(res415.status === 415, "POST /api/v2/export rejects non-JSON Content-Type with 415");

      const res400 = await fetch(`${baseUrl}/api/v2/export`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ format: "md", markdown: "# Hi", userProviders: [] }),
      });
      check(res400.status === 400, "POST /api/v2/export rejects unknown fields (userProviders) with 400");

      const res413 = await fetch(`${baseUrl}/api/v2/export`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ format: "md", markdown: "x".repeat(2_000_050) }),
      });
      check(res413.status === 413, "POST /api/v2/export rejects > 2M char input with 413");

      // Export md, docx, pdf with secret sentinel in title and markdown; verify logs contain zero sentinel occurrences
      for (const fmt of ["md", "docx", "pdf"] as const) {
        const expRes = await fetch(`${baseUrl}/api/v2/export`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            format: fmt,
            title: `Secret Title ${secretSentinel}`,
            markdown: `# Heading ${secretSentinel}\n\nSecret body ${secretSentinel} with $x^2$.`,
          }),
        });
        check(expRes.status === 200, `Export ${fmt} succeeds with 200`, String(expRes.status));
      }
    } finally {
      console.info = origInfo;
      console.log = origLog;
      console.warn = origWarn;
      console.error = origError;
    }

    const leakedLog = capturedLogs.find((line) => line.includes(secretSentinel));
    check(
      leakedLog === undefined,
      "Server logs never contain document text or title sent in export requests",
      leakedLog || ""
    );

    // 6. PDF rate limit (429 after 15 PDF exports, with Retry-After and RateLimit headers)
    // Note: 1 PDF already ran above in this server instance, so 14 more succeed and 15th or 16th hits 429.
    let rateLimitedResponse: Response | null = null;
    for (let i = 0; i < 18; i++) {
      const r = await fetch(`${baseUrl}/api/v2/export`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ format: "pdf", title: "Limit Test", markdown: "# Rate Limit\n\n$a=1$" }),
      });
      if (r.status === 429) {
        rateLimitedResponse = r;
        break;
      }
    }
    const retryAfter = rateLimitedResponse?.headers.get("retry-after");
    const rateLimitHdr =
      rateLimitedResponse?.headers.get("ratelimit-limit") ||
      rateLimitedResponse?.headers.get("ratelimit");
    check(
      Boolean(rateLimitedResponse && rateLimitedResponse.status === 429),
      "PDF export returns 429 after exceeding PDF rate limit"
    );
    check(
      Boolean(retryAfter) && Boolean(rateLimitHdr),
      "429 response carries Retry-After and RateLimit headers",
      `Retry-After=${retryAfter}, RateLimit=${rateLimitHdr}`
    );

    // 7. Real Chromium browser check under strict CSP
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
    const page = await context.newPage();

    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    const cspViolations: string[] = [];

    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => pageErrors.push(String(err)));
    await page.addInitScript(() => {
      window.addEventListener("securitypolicyviolation", (e) => {
        (window as unknown as { __csp: string[] }).__csp =
          (window as unknown as { __csp?: string[] }).__csp || [];
        (window as unknown as { __csp: string[] }).__csp.push(
          `${e.violatedDirective}: ${e.blockedURI}`
        );
      });
    });

    await page.goto(baseUrl, { waitUntil: "networkidle" });
    await page.evaluate(() => document.fonts.ready);

    // XSS payload in real browser under strict CSP
    const editor = page.getByLabel("Source notes input");
    await editor.fill(
      "# CSP XSS Test\n\n<script>window.__p5xss=1</script>\n\n<img src=x onerror=\"window.__p5xss=2\">\n\n<svg onload=\"window.__p5xss=3\"></svg>\n\n<iframe src=\"javascript:void(0)\"></iframe>"
    );
    await page.getByRole("button", { name: "Format", exact: true }).click();
    const xssExec = await page.evaluate(
      () => (window as unknown as { __p5xss?: unknown }).__p5xss
    );
    const badNodes = await page
      .locator(".doc-sheet :is(script, img, svg, iframe, [onerror], [onload])")
      .count();
    check(
      xssExec === undefined && badNodes === 0,
      "XSS payloads blocked under strict CSP with zero dangerous DOM nodes",
      `exec=${String(xssExec)}, nodes=${badNodes}`
    );

    // File upload rules in real browser under strict CSP
    const fileInput = page.locator('input[type="file"]');
    await fileInput.setInputFiles({
      name: "malware.exe",
      mimeType: "application/octet-stream",
      buffer: Buffer.from("MZ"),
    });
    await page.getByRole("alert").waitFor({ state: "visible", timeout: 5000 });
    check(
      /Unsupported file type/i.test((await page.getByRole("alert").textContent()) || ""),
      "Browser rejects disallowed file extension (.exe)"
    );
    await fileInput.setInputFiles({
      name: "nul.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("abc\u0000def"),
    });
    await page.waitForFunction(
      () => /NUL/i.test(document.querySelector('[role="alert"]')?.textContent || ""),
      { timeout: 5000 }
    );
    check(
      /NUL/i.test((await page.getByRole("alert").textContent()) || ""),
      "Browser rejects NUL byte file"
    );
    await fileInput.setInputFiles({
      name: "ok.md",
      mimeType: "text/markdown",
      buffer: Buffer.from("# Valid Markdown\n\n$\\alpha + \\beta$"),
    });
    await page.waitForFunction(
      () => {
        const ta = document.querySelector('textarea[aria-label="Source notes input"]') as HTMLTextAreaElement | null;
        return Boolean(ta && ta.value.includes("# Valid Markdown") && !document.querySelector('[role="alert"]'));
      },
      { timeout: 5000 }
    );
    check(
      (await editor.inputValue()).includes("# Valid Markdown") &&
        (await page.getByRole("alert").count()) === 0,
      "Browser accepts valid .md file"
    );

    // Theme + localStorage contains ONLY formatai_theme (no secrets/keys)
    await page.getByRole("button", { name: "Dark", exact: true }).click();
    const lsKeys = await page.evaluate(() => Object.keys(window.localStorage));
    check(
      lsKeys.length === 1 && lsKeys[0] === "formatai_theme",
      "localStorage contains only formatai_theme (no API keys or user documents)",
      lsKeys.join(",")
    );

    const browserCsp = await page.evaluate(
      () => (window as unknown as { __csp?: string[] }).__csp ?? []
    );
    cspViolations.push(...browserCsp);

    await context.close();

    check(consoleErrors.length === 0, "Zero browser console errors under strict CSP", consoleErrors.join(" | "));
    check(pageErrors.length === 0, "Zero uncaught page errors under strict CSP", pageErrors.join(" | "));
    check(cspViolations.length === 0, "Zero CSP violations in browser", cspViolations.join(" | "));
  } finally {
    if (prevAi === undefined) delete process.env.AI_ENABLED;
    else process.env.AI_ENABLED = prevAi;
    if (prevExpose === undefined) delete process.env.EXPOSE_PROJECT_FILES;
    else process.env.EXPOSE_PROJECT_FILES = prevExpose;
    if (prevLegacy === undefined) delete process.env.LEGACY_UI;
    else process.env.LEGACY_UI = prevLegacy;

    await browser.close();
    await closePdfBrowser();
    server.close();
  }

  console.log(`\nPhase 5 security suite: ${passed}/${passed + failed} passed.`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
