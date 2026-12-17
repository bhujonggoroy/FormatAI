import { cleanFilename } from "../utils/filename";

export type ExportFormat = "docx" | "pdf" | "md";

export interface ExportDocumentParams {
  markdown: string;
  title: string;
  format: ExportFormat;
}

export interface ExportDocumentResult {
  blob: Blob;
  filename: string;
}

export class ExportApiError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "ExportApiError";
    this.status = status;
  }
}

export function parseContentDispositionFilename(
  headerValue: string | null,
  fallbackTitle: string,
  format: ExportFormat
): string {
  if (headerValue) {
    const utf8Match = headerValue.match(/filename\*\s*=\s*UTF-8''([^;]+)/i);
    if (utf8Match?.[1]) {
      try {
        const decoded = decodeURIComponent(utf8Match[1].trim().replace(/^["']|["']$/g, ""));
        if (decoded) return decoded;
      } catch {
        // Fall through to filename="..."
      }
    }

    const quotedMatch = headerValue.match(/filename\s*=\s*"([^"]+)"/i);
    if (quotedMatch?.[1]?.trim()) {
      return quotedMatch[1].trim();
    }

    const bareMatch = headerValue.match(/filename\s*=\s*([^;\s]+)/i);
    if (bareMatch?.[1]?.trim()) {
      return bareMatch[1].trim();
    }
  }

  const base = cleanFilename(fallbackTitle, "FormatAI_Document");
  return `${base}.${format}`;
}

export async function exportDocument(params: ExportDocumentParams): Promise<ExportDocumentResult> {
  let response: Response;
  try {
    response = await fetch("/api/v2/export", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        markdown: params.markdown,
        title: params.title,
        format: params.format,
      }),
    });
  } catch {
    throw new ExportApiError(
      "Could not reach the export server. Check your connection and try again.",
      0
    );
  }

  if (!response.ok) {
    let serverError = "";
    try {
      const parsed = (await response.json()) as { error?: unknown };
      if (typeof parsed?.error === "string") {
        serverError = parsed.error.trim();
      }
    } catch {
      // Non-JSON error response
    }

    if (response.status === 429) {
      throw new ExportApiError(
        serverError ||
          "Export rate limit reached. Please wait a few minutes before exporting again.",
        429
      );
    }

    throw new ExportApiError(
      serverError || `Export failed (HTTP ${response.status}).`,
      response.status
    );
  }

  const blob = await response.blob();
  const filename = parseContentDispositionFilename(
    response.headers.get("Content-Disposition"),
    params.title,
    params.format
  );

  return { blob, filename };
}

export function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.style.display = "none";
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  window.setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 1500);
}
