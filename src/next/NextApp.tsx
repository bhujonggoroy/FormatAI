import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { SAMPLE_NOTES } from "../data/samples";
import { DOCUMENT_STYLE } from "../shared/documentStyle";
import { formatDocument, type DocumentModel } from "../shared/formatDocument";
import {
  exportDocument,
  ExportApiError,
  triggerBlobDownload,
  type ExportFormat,
} from "./api";
import { DocumentPreview } from "./DocumentPreview";

type ThemeMode = "light" | "dark" | "system";
type ResolvedTheme = "light" | "dark";
type MobileTab = "notes" | "document";

const THEME_STORAGE_KEY = "formatai_theme";
const MAX_UPLOAD_BYTES = 2 * 1024 * 1024;
const ALLOWED_EXTENSIONS = new Set([".txt", ".text", ".md", ".markdown", ".tex"]);

function readSavedTheme(): ThemeMode {
  try {
    const saved = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (saved === "light" || saved === "dark" || saved === "system") {
      return saved;
    }
  } catch {
    // Ignore storage access errors
  }
  return "system";
}

function saveTheme(mode: ThemeMode): void {
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, mode);
  } catch {
    // Ignore storage access errors
  }
}

function getSystemTheme(): ResolvedTheme {
  if (typeof window === "undefined" || !window.matchMedia) return "light";
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

function hasAllowedExtension(filename: string): boolean {
  const dotIdx = filename.lastIndexOf(".");
  if (dotIdx < 0) return false;
  const ext = filename.slice(dotIdx).toLowerCase();
  return ALLOWED_EXTENSIONS.has(ext);
}

const EXPORT_OPTIONS: ReadonlyArray<{ format: ExportFormat; label: string }> = [
  { format: "docx", label: "Word (.docx)" },
  { format: "pdf", label: "PDF (.pdf)" },
  { format: "md", label: "Markdown (.md)" },
];

export const NextApp: React.FC = () => {
  const [raw, setRaw] = useState<string>("");
  const [model, setModel] = useState<DocumentModel | null>(null);
  const [formattedRaw, setFormattedRaw] = useState<string>("");
  const [themeMode, setThemeMode] = useState<ThemeMode>(() => readSavedTheme());
  const [mobileTab, setMobileTab] = useState<MobileTab>("notes");
  const [exportMenuOpen, setExportMenuOpen] = useState<boolean>(false);
  const [sampleMenuOpen, setSampleMenuOpen] = useState<boolean>(false);
  const [exportingFormat, setExportingFormat] = useState<ExportFormat | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const exportMenuRef = useRef<HTMLDivElement | null>(null);
  const sampleMenuRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  useLayoutEffect(() => {
    const rootStyle = document.documentElement.style;
    rootStyle.setProperty("--ui-spec-light-accent", DOCUMENT_STYLE.ui.lightAccent);
    rootStyle.setProperty("--ui-spec-dark-bg", DOCUMENT_STYLE.ui.darkBackground);
    rootStyle.setProperty("--ui-spec-dark-card", DOCUMENT_STYLE.ui.darkCard);
    rootStyle.setProperty("--ui-spec-dark-text", DOCUMENT_STYLE.ui.darkText);
    rootStyle.setProperty("--ui-spec-dark-accent", DOCUMENT_STYLE.ui.darkAccent);
  }, []);

  // Sync theme attribute on <html> and react to OS preference when "system" is selected
  useLayoutEffect(() => {
    const applyTheme = () => {
      const resolved: ResolvedTheme =
        themeMode === "system" ? getSystemTheme() : themeMode;
      document.documentElement.setAttribute("data-theme", resolved);
    };

    applyTheme();

    if (themeMode !== "system" || !window.matchMedia) return;
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const listener = () => applyTheme();
    media.addEventListener("change", listener);
    return () => media.removeEventListener("change", listener);
  }, [themeMode]);

  // Close open popovers on outside click or Escape
  useEffect(() => {
    if (!exportMenuOpen && !sampleMenuOpen) return;

    const onPointerDown = (event: MouseEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (exportMenuOpen && exportMenuRef.current && !exportMenuRef.current.contains(target)) {
        setExportMenuOpen(false);
      }
      if (sampleMenuOpen && sampleMenuRef.current && !sampleMenuRef.current.contains(target)) {
        setSampleMenuOpen(false);
      }
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setExportMenuOpen(false);
        setSampleMenuOpen(false);
      }
    };

    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [exportMenuOpen, sampleMenuOpen]);

  const handleSelectTheme = (mode: ThemeMode) => {
    setThemeMode(mode);
    saveTheme(mode);
  };

  const handleFormat = useCallback(() => {
    if (!raw.trim()) {
      textareaRef.current?.focus();
      return;
    }
    setErrorMessage(null);
    const nextModel = formatDocument(raw);
    setModel(nextModel);
    setFormattedRaw(raw);
    setMobileTab("document");
  }, [raw]);

  const handleClear = useCallback(() => {
    setRaw("");
    setModel(null);
    setFormattedRaw("");
    setErrorMessage(null);
    setSampleMenuOpen(false);
    setExportMenuOpen(false);
  }, []);

  const handleLoadSample = useCallback((sampleText: string) => {
    setRaw(sampleText);
    setSampleMenuOpen(false);
    setErrorMessage(null);
  }, []);

  const handleFileChange = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const input = event.target;
    const file = input.files?.[0];
    input.value = "";
    if (!file) return;

    if (!hasAllowedExtension(file.name)) {
      setErrorMessage(
        "Unsupported file type. Only .txt, .text, .md, .markdown, and .tex files are allowed."
      );
      return;
    }

    if (file.size > MAX_UPLOAD_BYTES) {
      setErrorMessage("File is too large. Maximum allowed file size is 2 MB.");
      return;
    }

    let text: string;
    try {
      text = await file.text();
    } catch {
      setErrorMessage("Failed to read the selected file.");
      return;
    }

    if (text.includes("\u0000")) {
      setErrorMessage("File rejected because it contains invalid binary (NUL) bytes.");
      return;
    }

    setErrorMessage(null);
    setRaw(text);
  };

  const handleExport = async (format: ExportFormat) => {
    if (!model || exportingFormat !== null) return;
    setExportMenuOpen(false);
    setExportingFormat(format);
    setErrorMessage(null);

    try {
      const { blob, filename } = await exportDocument({
        markdown: model.markdown,
        title: model.title,
        format,
      });
      triggerBlobDownload(blob, filename);
    } catch (err: unknown) {
      if (err instanceof ExportApiError) {
        setErrorMessage(err.message);
      } else if (err instanceof Error) {
        setErrorMessage(err.message);
      } else {
        setErrorMessage("Export failed. Please try again.");
      }
    } finally {
      setExportingFormat(null);
    }
  };

  const statusText = !raw.trim()
    ? "Nothing formatted yet"
    : model && raw === formattedRaw
      ? "Formatted"
      : "Not formatted yet";

  const statusClass =
    statusText === "Formatted"
      ? "status-badge is-formatted"
      : statusText === "Not formatted yet"
        ? "status-badge is-dirty"
        : "status-badge";

  const uiStyleVars = {
    "--ui-spec-light-accent": DOCUMENT_STYLE.ui.lightAccent,
    "--ui-spec-dark-bg": DOCUMENT_STYLE.ui.darkBackground,
    "--ui-spec-dark-card": DOCUMENT_STYLE.ui.darkCard,
    "--ui-spec-dark-text": DOCUMENT_STYLE.ui.darkText,
    "--ui-spec-dark-accent": DOCUMENT_STYLE.ui.darkAccent,
  } as React.CSSProperties;

  return (
    <div className="app-shell" style={uiStyleVars}>
      <header className="app-topbar">
        <div className="topbar-brand-group">
          <div className="topbar-brand">
            <img
              src="/format-ai-icon-transparent.png"
              alt="FormatAI"
              width={26}
              height={26}
              className="topbar-logo"
            />
            <span className="topbar-wordmark">FormatAI</span>
          </div>
          <span className="topbar-divider" aria-hidden="true" />
          <p className="topbar-title" title={model?.title || "Untitled Document"}>
            {model ? model.title : "Untitled Document"}
          </p>
        </div>

        <div className="topbar-actions">
          <div className="theme-switcher" role="group" aria-label="Appearance theme">
            {(["light", "dark", "system"] as const).map((mode) => (
              <button
                key={mode}
                type="button"
                className={`theme-btn${themeMode === mode ? " is-active" : ""}`}
                aria-pressed={themeMode === mode}
                onClick={() => handleSelectTheme(mode)}
              >
                {mode === "light" ? "Light" : mode === "dark" ? "Dark" : "System"}
              </button>
            ))}
          </div>

          <div className="menu-anchor" ref={exportMenuRef}>
            <button
              type="button"
              className="btn btn-primary"
              disabled={!model || exportingFormat !== null}
              aria-haspopup="menu"
              aria-expanded={exportMenuOpen}
              onClick={() => setExportMenuOpen((open) => !open)}
            >
              {exportingFormat
                ? `Exporting ${exportingFormat.toUpperCase()}...`
                : "Export ▾"}
            </button>

            {exportMenuOpen && (
              <div className="menu-popover" role="menu" aria-label="Export format">
                {EXPORT_OPTIONS.map((opt) => (
                  <button
                    key={opt.format}
                    type="button"
                    role="menuitem"
                    data-export-format={opt.format}
                    className="menu-item"
                    onClick={() => void handleExport(opt.format)}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      </header>

      {errorMessage && (
        <div className="app-toast" role="alert">
          <span>{errorMessage}</span>
          <button
            type="button"
            className="toast-dismiss"
            aria-label="Dismiss error"
            onClick={() => setErrorMessage(null)}
          >
            ×
          </button>
        </div>
      )}

      <nav className="mobile-tabs" role="tablist" aria-label="Workspace view">
        <button
          type="button"
          role="tab"
          aria-selected={mobileTab === "notes"}
          className={`mobile-tab${mobileTab === "notes" ? " is-active" : ""}`}
          onClick={() => setMobileTab("notes")}
        >
          Notes
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={mobileTab === "document"}
          className={`mobile-tab${mobileTab === "document" ? " is-active" : ""}`}
          onClick={() => setMobileTab("document")}
        >
          Document
        </button>
      </nav>

      <main className="app-workspace">
        <section
          className={`pane pane-notes${mobileTab !== "notes" ? " is-mobile-hidden" : ""}`}
          aria-label="Source notes"
        >
          <div className="pane-header">
            <div className="pane-title-row">
              <h2 className="pane-heading">Source notes</h2>
              <span className={statusClass} data-testid="format-status">
                {statusText}
              </span>
            </div>

            <div className="pane-toolbar">
              <input
                ref={fileInputRef}
                type="file"
                accept=".txt,.text,.md,.markdown,.tex"
                className="hidden-file-input"
                aria-label="Load notes file"
                onChange={(e) => void handleFileChange(e)}
              />
              <button
                type="button"
                className="btn btn-subtle"
                onClick={() => fileInputRef.current?.click()}
              >
                Load file
              </button>

              <div className="menu-anchor" ref={sampleMenuRef}>
                <button
                  type="button"
                  className="btn btn-subtle"
                  aria-haspopup="menu"
                  aria-expanded={sampleMenuOpen}
                  onClick={() => setSampleMenuOpen((open) => !open)}
                >
                  Load sample ▾
                </button>
                {sampleMenuOpen && (
                  <div
                    className="menu-popover menu-popover-left"
                    role="menu"
                    aria-label="Sample notes"
                  >
                    {SAMPLE_NOTES.map((sample) => (
                      <button
                        key={sample.id}
                        type="button"
                        role="menuitem"
                        className="menu-item"
                        onClick={() => handleLoadSample(sample.text)}
                      >
                        <span>{sample.title}</span>
                        <span className="menu-item-meta">{sample.category}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>

              <button
                type="button"
                className="btn btn-subtle"
                disabled={!raw && !model}
                onClick={handleClear}
              >
                Clear
              </button>

              <button
                type="button"
                className="btn btn-primary"
                disabled={!raw.trim()}
                onClick={handleFormat}
              >
                Format
              </button>
            </div>
          </div>

          <textarea
            ref={textareaRef}
            className="notes-editor"
            aria-label="Source notes input"
            placeholder="Paste raw notes, Markdown, or LaTeX here, then click Format..."
            value={raw}
            onChange={(e) => setRaw(e.target.value)}
            spellCheck={false}
          />
        </section>

        <section
          className={`pane pane-document${mobileTab !== "document" ? " is-mobile-hidden" : ""}`}
          aria-label="Document preview"
        >
          <div className="pane-header">
            <div className="pane-title-row">
              <h2 className="pane-heading">Document</h2>
            </div>
          </div>

          <div className="pane-document-body">
            <DocumentPreview model={model} />
          </div>
        </section>
      </main>
    </div>
  );
};
