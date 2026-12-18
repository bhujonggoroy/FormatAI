import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./styles/katex-woff2.css";

import "./next/next.css";
import { NextApp } from "./next/NextApp.tsx";

function mountApp(): void {
  const rootEl = document.getElementById("root");
  if (!rootEl) return;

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

mountApp();
