import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./styles/katex-woff2.css";

async function mountApp(): Promise<void> {
  const rootEl = document.getElementById("root");
  if (!rootEl) return;

  const isLegacy =
    new URLSearchParams(window.location.search).get("legacy") === "1";

  if (isLegacy) {
    await import("./index.css");
    const { default: LegacyApp } = await import("./App.tsx");
    createRoot(rootEl).render(
      <StrictMode>
        <LegacyApp />
      </StrictMode>
    );
    return;
  }

  await import("./next/next.css");
  const { NextApp } = await import("./next/NextApp.tsx");
  createRoot(rootEl).render(
    <StrictMode>
      <NextApp />
    </StrictMode>
  );
}

if (import.meta.env.PROD && "serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/service-worker.js").catch(() => {
      // Ignore service worker registration errors
    });
  });
}

void mountApp();
