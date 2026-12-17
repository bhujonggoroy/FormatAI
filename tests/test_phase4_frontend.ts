import assert from "node:assert";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import express from "express";
import JSZip from "jszip";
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

async function main(): Promise<void> {
  const rootDir = process.cwd();
  const distDir = path.join(rootDir, "dist");
  const distIndex = path.join(distDir, "index.html");

  assert.ok(
    fs.existsSync(distIndex),
    "dist/index.html must exist before running Phase 4 browser tests (run `npm run build` first)"
  );

  // 1. Static source invariants
  const nextDir = path.join(rootDir, "src", "next");
  const nextFiles = fs.readdirSync(nextDir).filter((f) => /\.(ts|tsx)$/.test(f));
  const filesWithDanger = nextFiles.filter((f) =>
    fs.readFileSync(path.join(nextDir, f), "utf-8").includes("dangerouslySetInnerHTML")
  );
  check(
    filesWithDanger.length === 1 && filesWithDanger[0] === "SafeHtml.tsx",
    "SafeHtml.tsx is the ONLY file in src/next/ using dangerouslySetInnerHTML",
    filesWithDanger.join(", ")
  );

  const anyEvalOrInnerHtml = nextFiles.filter((f) => {
    const src = fs.readFileSync(path.join(nextDir, f), "utf-8");
    return /\beval\s*\(|new\s+Function\s*\(|\.innerHTML\s*=/.test(src);
  });
  check(
    anyEvalOrInnerHtml.length === 0,
    "No eval / new Function / innerHTML assignment in src/next/",
    anyEvalOrInnerHtml.join(", ")
  );

  const indexHtmlSrc = fs.readFileSync(path.join(rootDir, "index.html"), "utf-8");
  const distHtmlSrc = fs.readFileSync(distIndex, "utf-8");
  const inlineScriptRe = /<script(?![^>]*\bsrc=)[^>]*>/i;
  check(
    !inlineScriptRe.test(indexHtmlSrc) && !inlineScriptRe.test(distHtmlSrc),
    "index.html and dist/index.html contain zero inline <script> blocks"
  );
  check(
    !/fonts\.googleapis\.com|fonts\.gstatic\.com/i.test(indexHtmlSrc),
    "index.html has zero Google Fonts / remote font origins"
  );
  check(
    /<meta[^>]*name=["']theme-color["'][^>]*content=["']#2563EB["']/i.test(indexHtmlSrc),
    "index.html sets theme-color to #2563EB"
  );

  // 2. Start Express app serving API + built dist/
  const rootApp = express();
  rootApp.use(createServerApp());
  rootApp.use(express.static(distDir, { index: "index.html" }));
  rootApp.get(/.*/, (_req, res) => {
    res.sendFile(distIndex);
  });

  const server = http.createServer(rootApp);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const launchArgs =
    process.env.DEV_NO_SANDBOX === "1"
      ? ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage"]
      : ["--disable-dev-shm-usage"];

  const browser = await chromium.launch({
    headless: true,
    args: launchArgs,
  });

  const tempDownloadDir = fs.mkdtempSync(path.join(rootDir, ".tmp-phase4-"));

  try {
    // --- DESKTOP TESTS ---
    const context = await browser.newContext({
      viewport: { width: 1280, height: 860 },
      acceptDownloads: true,
    });
    const page = await context.newPage();

    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    const cspViolations: string[] = [];

    page.on("console", (msg) => {
      if (msg.type() === "error") {
        consoleErrors.push(msg.text());
      }
    });
    page.on("pageerror", (err) => {
      pageErrors.push(String(err));
    });
    await page.addInitScript(() => {
      window.addEventListener("securitypolicyviolation", (e) => {
        (window as unknown as { __cspViolations: string[] }).__cspViolations =
          (window as unknown as { __cspViolations?: string[] }).__cspViolations || [];
        (window as unknown as { __cspViolations: string[] }).__cspViolations.push(
          `${e.violatedDirective}: ${e.blockedURI}`
        );
      });
    });

    await page.goto(baseUrl, { waitUntil: "networkidle" });

    // Initial state checks
    const initialStatus = await page.getByTestId("format-status").textContent();
    check(initialStatus?.trim() === "Nothing formatted yet", "Initial status is 'Nothing formatted yet'", initialStatus ?? "");

    const exportBtn = page.getByRole("button", { name: /^Export/i });
    check(await exportBtn.isDisabled(), "Export button is disabled before formatting");

    const editor = page.getByLabel("Source notes input");
    const sampleRaw = [
      "# First Original Heading",
      "",
      "Let $x = 5$ and বাংলা গাণিতিক নোট:",
      "",
      "$$A = \\begin{bmatrix} 1 & 2 \\\\ 3 & 4 \\end{bmatrix}$$",
    ].join("\n");

    await editor.fill(sampleRaw);
    const dirtyStatusBeforeFormat = await page.getByTestId("format-status").textContent();
    check(
      dirtyStatusBeforeFormat?.trim() === "Not formatted yet",
      "Typing before Format sets status to 'Not formatted yet'",
      dirtyStatusBeforeFormat ?? ""
    );
    check(
      await exportBtn.isDisabled(),
      "Typing alone keeps Export disabled and does not auto-format"
    );

    // Click Format
    await page.getByRole("button", { name: "Format", exact: true }).click();
    const formattedStatus = await page.getByTestId("format-status").textContent();
    check(formattedStatus?.trim() === "Formatted", "Format sets status to 'Formatted'", formattedStatus ?? "");
    check(!(await exportBtn.isDisabled()), "Export button becomes enabled after formatting");

    const sheetText = await page.locator(".doc-sheet").first().innerText();
    check(
      sheetText.includes("First Original Heading") && sheetText.includes("বাংলা গাণিতিক নোট"),
      "Formatted A4 sheet renders heading and Bangla text"
    );
    check(
      sheetText.includes("Page 1 of 1"),
      "Single-page sheet shows 'Page 1 of 1' footer",
      sheetText.slice(-40)
    );
    const katexCount = await page.locator(".doc-sheet .katex").count();
    check(katexCount >= 2, "Preview renders KaTeX math formulas", `count=${katexCount}`);

    // Typing after formatting keeps old preview and exports old model
    await editor.fill("# UNFORMATTED EDIT\n\nShould not appear in preview or export.");
    const dirtyAfterEdit = await page.getByTestId("format-status").textContent();
    check(
      dirtyAfterEdit?.trim() === "Not formatted yet",
      "Editing after Format marks status 'Not formatted yet'",
      dirtyAfterEdit ?? ""
    );
    const previewAfterEdit = await page.locator(".doc-sheet").first().innerText();
    check(
      previewAfterEdit.includes("First Original Heading") &&
        !previewAfterEdit.includes("UNFORMATTED EDIT"),
      "Typing keeps the old formatted preview until Format is clicked again"
    );

    // Export MD while unformatted edit sits in editor -> must match old model
    await exportBtn.click();
    const menuItems = await page.locator('[role="menuitem"][data-export-format]').allInnerTexts();
    check(
      menuItems.length === 3 &&
        menuItems.some((t) => /docx/i.test(t)) &&
        menuItems.some((t) => /pdf/i.test(t)) &&
        menuItems.some((t) => /md/i.test(t)),
      "Export menu contains only docx, pdf, md",
      menuItems.join(" | ")
    );

    const [mdDownload] = await Promise.all([
      page.waitForEvent("download"),
      page.locator('[data-export-format="md"]').click(),
    ]);
    const mdPath = path.join(tempDownloadDir, mdDownload.suggestedFilename());
    await mdDownload.saveAs(mdPath);
    const mdExportText = fs.readFileSync(mdPath, "utf-8");
    check(
      mdDownload.suggestedFilename().endsWith(".md") &&
        mdExportText.includes("First Original Heading") &&
        !mdExportText.includes("UNFORMATTED EDIT"),
      "MD export uses formatted model (not unformatted editor text) and has .md extension",
      mdDownload.suggestedFilename()
    );

    // Export DOCX
    await exportBtn.click();
    const [docxDownload] = await Promise.all([
      page.waitForEvent("download"),
      page.locator('[data-export-format="docx"]').click(),
    ]);
    const docxPath = path.join(tempDownloadDir, docxDownload.suggestedFilename());
    await docxDownload.saveAs(docxPath);
    const docxBytes = fs.readFileSync(docxPath);
    const docxZip = await JSZip.loadAsync(docxBytes);
    const docXml = (await docxZip.file("word/document.xml")?.async("string")) ?? "";
    check(
      docxDownload.suggestedFilename().endsWith(".docx") &&
        docxBytes.subarray(0, 2).toString() === "PK" &&
        docXml.includes("First Original Heading") &&
        docXml.includes("<m:m>"),
      "DOCX export downloads valid .docx with heading and OMML matrix",
      docxDownload.suggestedFilename()
    );

    // Export PDF
    await exportBtn.click();
    const [pdfDownload] = await Promise.all([
      page.waitForEvent("download"),
      page.locator('[data-export-format="pdf"]').click(),
    ]);
    const pdfPath = path.join(tempDownloadDir, pdfDownload.suggestedFilename());
    await pdfDownload.saveAs(pdfPath);
    const pdfBytes = fs.readFileSync(pdfPath);
    check(
      pdfDownload.suggestedFilename().endsWith(".pdf") &&
        pdfBytes.subarray(0, 5).toString("ascii") === "%PDF-",
      "PDF export downloads valid .pdf",
      pdfDownload.suggestedFilename()
    );

    // Rate-limit (429) error toast check via mocked route in an isolated context (HTTP 429 triggers native browser resource error log)
    const rateLimitContext = await browser.newContext({ viewport: { width: 1280, height: 860 } });
    const rateLimitPage = await rateLimitContext.newPage();
    await rateLimitPage.goto(baseUrl, { waitUntil: "networkidle" });
    await rateLimitPage.getByLabel("Source notes input").fill("# Rate Limit Doc\n\n$x = 1$");
    await rateLimitPage.getByRole("button", { name: "Format", exact: true }).click();
    await rateLimitPage.route("**/api/v2/export", async (route) => {
      await route.fulfill({
        status: 429,
        contentType: "application/json",
        body: JSON.stringify({ error: "Too many PDF export requests. Please try again later." }),
      });
    });
    await rateLimitPage.getByRole("button", { name: /^Export/i }).click();
    await rateLimitPage.locator('[data-export-format="pdf"]').click();
    const alertText = await rateLimitPage.getByRole("alert").textContent();
    check(
      Boolean(alertText && /rate limit|too many/i.test(alertText)),
      "HTTP 429 shows clear error toast",
      alertText ?? ""
    );
    await rateLimitContext.close();

    // XSS payload test
    const xssPayload = [
      "# Security Check",
      "",
      `<script>window.__xssExecuted = 1;</script>`,
      "",
      `<img src="x" onerror="window.__xssExecuted = 2" />`,
      "",
      `<svg onload="window.__xssExecuted = 3"></svg>`,
      "",
      `<iframe src="javascript:window.__xssExecuted = 4"></iframe>`,
      "",
      `[Bad Link](javascript:alert(1))`,
    ].join("\n");

    await editor.fill(xssPayload);
    await page.getByRole("button", { name: "Format", exact: true }).click();
    const xssExecFlag = await page.evaluate(
      () => (window as unknown as { __xssExecuted?: unknown }).__xssExecuted
    );
    const dangerousElsCount = await page
      .locator(".doc-sheet :is(script, img, svg, iframe, [onerror], [onload])")
      .count();
    const sheetXssText = await page.locator(".doc-sheet").first().innerText();
    check(
      xssExecFlag === undefined && dangerousElsCount === 0 && sheetXssText.includes("Security Check"),
      "XSS payloads do not execute and leave zero script/img/svg/iframe/onerror/onload elements in sheet",
      `exec=${String(xssExecFlag)}, dangerousEls=${dangerousElsCount}`
    );

    // Warnings display test (unbalanced brace / unknown environment inside math survives formatting)
    await editor.fill("# Warnings Check\n\n$$\n\\begin{customunknownenv}\nx = {1\n\\end{customunknownenv}\n$$");
    await page.getByRole("button", { name: "Format", exact: true }).click();
    const warningCount = await page.locator(".doc-warnings-item").count();
    check(warningCount >= 1, "model.warnings rendered under the document", `warnings=${warningCount}`);

    // Tall single block (> 1 A4 page height) expands sheet cleanly without clipping text
    const tallLines = Array.from({ length: 90 }, (_, i) => `row_${i + 1}_value = ${i * 2}`).join("\n");
    await editor.fill(`\`\`\`text\n${tallLines}\n\`\`\``);
    await page.getByRole("button", { name: "Format", exact: true }).click();
    const tallSheetInfo = await page.locator(".doc-sheet").first().evaluate((el) => {
      const style = window.getComputedStyle(el);
      return {
        scrollHeight: el.scrollHeight,
        overflowY: style.overflowY,
        text: (el as HTMLElement).innerText,
      };
    });
    check(
      tallSheetInfo.scrollHeight > 1123 &&
        tallSheetInfo.overflowY !== "hidden" &&
        tallSheetInfo.text.includes("row_1_value") &&
        tallSheetInfo.text.includes("row_90_value"),
      "Block taller than a page expands sheet without clipping text",
      `scrollHeight=${tallSheetInfo.scrollHeight}, overflowY=${tallSheetInfo.overflowY}`
    );

    // Load file rejection rules & valid acceptance
    const fileInput = page.locator('input[type="file"]');

    // 1) Bad extension (.pdf)
    await fileInput.setInputFiles({
      name: "bad.pdf",
      mimeType: "application/pdf",
      buffer: Buffer.from("%PDF-1.4\n"),
    });
    const badExtAlert = await page.getByRole("alert").textContent();
    check(
      Boolean(badExtAlert && /Unsupported file type/i.test(badExtAlert)),
      "Load file rejects unsupported extension (.pdf)",
      badExtAlert ?? ""
    );

    // 2) > 2 MB file
    await fileInput.setInputFiles({
      name: "huge.txt",
      mimeType: "text/plain",
      buffer: Buffer.alloc(2 * 1024 * 1024 + 64, "a"),
    });
    const hugeAlert = await page.getByRole("alert").textContent();
    check(
      Boolean(hugeAlert && /2 MB/i.test(hugeAlert)),
      "Load file rejects files larger than 2 MB",
      hugeAlert ?? ""
    );

    // 3) File containing NUL bytes
    await fileInput.setInputFiles({
      name: "binary.md",
      mimeType: "text/markdown",
      buffer: Buffer.from("Hello\u0000World"),
    });
    const nulAlert = await page.getByRole("alert").textContent();
    check(
      Boolean(nulAlert && /NUL/i.test(nulAlert)),
      "Load file rejects files containing NUL bytes",
      nulAlert ?? ""
    );

    // 4) Valid .tex file
    await fileInput.setInputFiles({
      name: "valid-notes.tex",
      mimeType: "text/plain",
      buffer: Buffer.from("# Valid Loaded Note\n\nEnergy formula $E = mc^2$."),
    });
    await page.waitForFunction(
      () => {
        const ta = document.querySelector('textarea[aria-label="Source notes input"]') as HTMLTextAreaElement | null;
        return Boolean(ta && ta.value.includes("Valid Loaded Note") && !document.querySelector('[role="alert"]'));
      },
      { timeout: 5000 }
    );
    const loadedVal = await editor.inputValue();
    check(
      loadedVal.includes("Valid Loaded Note") &&
        (await page.getByRole("alert").count()) === 0,
      "Load file accepts valid .tex file and clears error banner"
    );

    // Multi-page pagination check via Load sample
    await page.getByRole("button", { name: /Load sample/i }).click();
    await page.locator('[role="menuitem"]', { hasText: "STT251: Sampling Distributions" }).first().click();
    await page.getByRole("button", { name: "Format", exact: true }).click();
    const sheetCount = await page.locator(".doc-sheet").count();
    check(sheetCount >= 2, "Long sample paginates into multiple A4 sheets", `sheets=${sheetCount}`);
    const lastSheetText = await page.locator(".doc-sheet").last().innerText();
    check(
      lastSheetText.includes(`Page ${sheetCount} of ${sheetCount}`),
      `Last sheet displays 'Page ${sheetCount} of ${sheetCount}'`
    );

    // Theme Dark / Light + localStorage persistence
    await page.getByRole("button", { name: "Dark", exact: true }).click();
    const darkThemeAttr = await page.evaluate(() => document.documentElement.getAttribute("data-theme"));
    const darkBg = await page.evaluate(() => window.getComputedStyle(document.body).backgroundColor);
    const storageKeys = await page.evaluate(() => Object.keys(window.localStorage));
    const savedTheme = await page.evaluate(() => window.localStorage.getItem("formatai_theme"));
    check(
      darkThemeAttr === "dark" &&
        darkBg === "rgb(12, 16, 23)" &&
        savedTheme === "dark" &&
        storageKeys.length === 1 &&
        storageKeys[0] === "formatai_theme",
      "Dark theme applies #0C1017 palette and saves only 'formatai_theme' in localStorage",
      `attr=${darkThemeAttr}, bg=${darkBg}, keys=${storageKeys.join(",")}`
    );

    await page.reload({ waitUntil: "networkidle" });
    const reloadedDarkAttr = await page.evaluate(() => document.documentElement.getAttribute("data-theme"));
    check(reloadedDarkAttr === "dark", "Dark theme persists across reload", reloadedDarkAttr ?? "");

    await page.getByRole("button", { name: "Light", exact: true }).click();
    await page.reload({ waitUntil: "networkidle" });
    const reloadedLightAttr = await page.evaluate(() => document.documentElement.getAttribute("data-theme"));
    check(reloadedLightAttr === "light", "Light theme persists across reload", reloadedLightAttr ?? "");

    const collectedCsp = await page.evaluate(
      () => (window as unknown as { __cspViolations?: string[] }).__cspViolations ?? []
    );
    cspViolations.push(...collectedCsp);

    await context.close();

    // --- MOBILE 390x844 TESTS ---
    const mobileContext = await browser.newContext({
      viewport: { width: 390, height: 844 },
    });
    const mobilePage = await mobileContext.newPage();

    mobilePage.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    mobilePage.on("pageerror", (err) => pageErrors.push(String(err)));

    await mobilePage.goto(baseUrl, { waitUntil: "networkidle" });

    const mobileEditor = mobilePage.getByLabel("Source notes input");
    const mobileFontSize = await mobileEditor.evaluate(
      (el) => window.getComputedStyle(el).fontSize
    );
    check(
      mobileFontSize === "16px",
      "Mobile textarea font-size is 16px (prevents iOS auto-zoom)",
      mobileFontSize
    );

    await mobileEditor.fill("# Mobile Test\n\nPythagorean theorem: $a^2 + b^2 = c^2$.");
    await mobilePage.getByRole("button", { name: "Format", exact: true }).click();

    const docTabSelected = await mobilePage
      .getByRole("tab", { name: "Document" })
      .getAttribute("aria-selected");
    check(
      docTabSelected === "true",
      "Mobile Format button switches active tab to Document",
      String(docTabSelected)
    );

    const mobileScrollWidth = await mobilePage.evaluate(() => document.documentElement.scrollWidth);
    const mobileSheetBox = await mobilePage.locator(".doc-sheet").first().boundingBox();
    check(
      mobileScrollWidth <= 390 && Boolean(mobileSheetBox && mobileSheetBox.width <= 390),
      "Mobile sheet fits inside 390px width with zero sideways scroll",
      `scrollWidth=${mobileScrollWidth}, sheetWidth=${mobileSheetBox?.width}`
    );

    await mobileContext.close();

    // --- ?legacy=1 FALLBACK SMOKE CHECK ---
    const legacyContext = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const legacyPage = await legacyContext.newPage();
    legacyPage.on("pageerror", (err) => pageErrors.push(String(err)));
    await legacyPage.goto(`${baseUrl}/?legacy=1`, { waitUntil: "domcontentloaded" });
    await legacyPage.waitForFunction(
      () => (document.getElementById("root")?.innerHTML.length ?? 0) > 50,
      { timeout: 15000 }
    );
    const legacyRootHtml = await legacyPage.locator("#root").innerHTML();
    check(legacyRootHtml.length > 50, "?legacy=1 dynamically loads legacy App");
    await legacyContext.close();

    check(consoleErrors.length === 0, "Zero browser console errors", consoleErrors.join(" | "));
    check(pageErrors.length === 0, "Zero uncaught page errors", pageErrors.join(" | "));
    check(cspViolations.length === 0, "Zero CSP violations", cspViolations.join(" | "));
  } finally {
    await browser.close();
    await closePdfBrowser();
    server.close();
    fs.rmSync(tempDownloadDir, { recursive: true, force: true });
  }

  console.log(`\nPhase 4 browser suite: ${passed}/${passed + failed} passed.`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
