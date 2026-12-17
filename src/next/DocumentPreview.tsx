import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { DOCUMENT_STYLE } from "../shared/documentStyle";
import { documentCss, renderDocumentBlocks } from "../shared/documentHtml";
import type { DocumentModel } from "../shared/formatDocument";
import { SafeHtml } from "./SafeHtml";

const CSS_DPI = 96;
const PAGE_WIDTH_PX = Math.round(DOCUMENT_STYLE.page.widthIn * CSS_DPI); // 794
const PAGE_HEIGHT_PX = Math.round(DOCUMENT_STYLE.page.heightIn * CSS_DPI); // 1123
const MARGIN_TOP_PX = Math.round(DOCUMENT_STYLE.page.marginsIn.top * CSS_DPI); // 96
const MARGIN_RIGHT_PX = Math.round(DOCUMENT_STYLE.page.marginsIn.right * CSS_DPI); // 96
const MARGIN_BOTTOM_PX = Math.round(DOCUMENT_STYLE.page.marginsIn.bottom * CSS_DPI); // 96
const MARGIN_LEFT_PX = Math.round(DOCUMENT_STYLE.page.marginsIn.left * CSS_DPI); // 96
const CONTENT_BUDGET_PX = PAGE_HEIGHT_PX - MARGIN_TOP_PX - MARGIN_BOTTOM_PX; // 931
const MIN_SCALE = 0.3;

interface PageLayout {
  blockIndices: number[];
  sheetHeightPx: number;
}

export interface DocumentPreviewProps {
  model: DocumentModel | null;
}

function getTrailingBottomMarginPx(blockEl: HTMLElement): number {
  const innerTarget = blockEl.firstElementChild?.firstElementChild;
  if (!(innerTarget instanceof HTMLElement)) return 0;
  const mb = Number.parseFloat(window.getComputedStyle(innerTarget).marginBottom);
  return Number.isFinite(mb) && mb > 0 ? mb : 0;
}

function isHeadingBlock(blockHtml: string): boolean {
  return /^<h[1-6]\b/i.test(blockHtml.trimStart());
}

export const DocumentPreview: React.FC<DocumentPreviewProps> = ({ model }) => {
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);

  const sharedDocCss = useMemo(() => documentCss(), []);

  const blocks = useMemo(() => {
    if (!model) return [];
    return renderDocumentBlocks(model.markdown);
  }, [model]);

  const [pages, setPages] = useState<PageLayout[]>([]);
  const [scale, setScale] = useState<number>(1);
  const [fontReadyVersion, setFontReadyVersion] = useState<number>(0);

  const styleVars = useMemo(
    () =>
      ({
        "--doc-page-w": `${PAGE_WIDTH_PX}px`,
        "--doc-page-h": `${PAGE_HEIGHT_PX}px`,
        "--doc-pad-top": `${MARGIN_TOP_PX}px`,
        "--doc-pad-right": `${MARGIN_RIGHT_PX}px`,
        "--doc-pad-bottom": `${MARGIN_BOTTOM_PX}px`,
        "--doc-pad-left": `${MARGIN_LEFT_PX}px`,
        "--doc-paper-bg": DOCUMENT_STYLE.colors.paperBg,
        "--doc-page-num-font": DOCUMENT_STYLE.fonts.bodyStack,
        "--doc-page-num-size": `${DOCUMENT_STYLE.pageNumber.fontSizePt}pt`,
        "--doc-page-num-color": DOCUMENT_STYLE.colors.muted,
        "--doc-page-num-bottom": `${Math.round(MARGIN_BOTTOM_PX * 0.42)}px`,
      }) as React.CSSProperties,
    []
  );

  useEffect(() => {
    let active = true;
    const fonts = document.fonts;
    if (fonts?.ready) {
      fonts.ready
        .then(() => {
          if (active) {
            setFontReadyVersion((v) => v + 1);
          }
        })
        .catch(() => {});
    }
    return () => {
      active = false;
    };
  }, [blocks]);

  const recomputeScale = useCallback(() => {
    const el = viewportRef.current;
    if (!el) return;
    const style = window.getComputedStyle(el);
    const padLeft = Number.parseFloat(style.paddingLeft) || 0;
    const padRight = Number.parseFloat(style.paddingRight) || 0;
    const available = el.clientWidth - padLeft - padRight;
    if (available <= 0) return;
    const nextScale = Math.max(MIN_SCALE, Math.min(1, available / PAGE_WIDTH_PX));
    setScale((prev) => (Math.abs(prev - nextScale) < 0.001 ? prev : nextScale));
  }, []);

  useLayoutEffect(() => {
    recomputeScale();
    const el = viewportRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;

    const observer = new ResizeObserver(() => {
      recomputeScale();
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [recomputeScale]);

  const paginateBlocks = useCallback(() => {
    if (!model) {
      setPages([]);
      return;
    }

    if (blocks.length === 0) {
      setPages([{ blockIndices: [], sheetHeightPx: PAGE_HEIGHT_PX }]);
      return;
    }

    const stage = stageRef.current;
    if (!stage) {
      setPages([
        {
          blockIndices: blocks.map((_, idx) => idx),
          sheetHeightPx: PAGE_HEIGHT_PX,
        },
      ]);
      return;
    }

    const blockEls = Array.from(stage.children).filter(
      (node): node is HTMLElement => node instanceof HTMLElement
    );

    if (blockEls.length !== blocks.length) {
      setPages([
        {
          blockIndices: blocks.map((_, idx) => idx),
          sheetHeightPx: PAGE_HEIGHT_PX,
        },
      ]);
      return;
    }

    const rects = blockEls.map((el) => el.getBoundingClientRect());
    const nextPages: PageLayout[] = [];
    let cursor = 0;

    while (cursor < blocks.length) {
      const start = cursor;
      const startTop = rects[start].top;
      let end = start;

      while (end + 1 < blocks.length) {
        const candidateEnd = end + 1;
        const candidateHeight = rects[candidateEnd].bottom - startTop;
        if (candidateHeight <= CONTENT_BUDGET_PX) {
          end = candidateEnd;
        } else {
          break;
        }
      }

      // Avoid leaving a heading orphaned at the very bottom of a sheet when more blocks follow
      if (end > start && end + 1 < blocks.length && isHeadingBlock(blocks[end])) {
        end -= 1;
      }

      const indices: number[] = [];
      for (let i = start; i <= end; i++) {
        indices.push(i);
      }

      const contentSpan =
        rects[end].bottom - startTop + getTrailingBottomMarginPx(blockEls[end]);
      const naturalSheetHeight = MARGIN_TOP_PX + contentSpan + MARGIN_BOTTOM_PX;
      const sheetHeightPx = Math.max(PAGE_HEIGHT_PX, Math.ceil(naturalSheetHeight));

      nextPages.push({
        blockIndices: indices,
        sheetHeightPx,
      });
      cursor = end + 1;
    }

    setPages(nextPages);
  }, [model, blocks]);

  useLayoutEffect(() => {
    paginateBlocks();
  }, [paginateBlocks, fontReadyVersion]);

  const totalPages = pages.length;

  return (
    <div className="doc-preview-root" style={styleVars}>
      <style data-doc-css="true">{sharedDocCss}</style>

      {/* Off-screen measurement stage sharing the exact same .doc-surface CSS & A4 content width */}
      {model && blocks.length > 0 && (
        <div
          ref={stageRef}
          className="doc-measure-stage doc-surface"
          aria-hidden="true"
        >
          {blocks.map((blockHtml, idx) => (
            <div key={idx} className="doc-block" data-block-index={idx}>
              <SafeHtml html={blockHtml} />
            </div>
          ))}
        </div>
      )}

      <div ref={viewportRef} className="doc-preview-viewport">
        {!model ? (
          <div className="doc-empty-state">
            <p className="doc-empty-title">No formatted document yet</p>
            <p className="doc-empty-subtitle">
              Paste your notes, load a file, or pick a sample on the left, then click{" "}
              <strong>Format</strong>.
            </p>
          </div>
        ) : (
          <>
            <div className="doc-pages-stack">
              {pages.map((page, pageIdx) => {
                const pageNumber = DOCUMENT_STYLE.pageNumber.startAt + pageIdx;
                const showPageNum =
                  DOCUMENT_STYLE.pageNumber.enabled &&
                  (pageNumber > 1 || DOCUMENT_STYLE.pageNumber.showOnPageOne);
                const pageNumLabel = DOCUMENT_STYLE.pageNumber.format
                  .replace("{page}", String(pageNumber))
                  .replace("{total}", String(totalPages));

                const slotVars = {
                  "--sheet-scale": String(scale),
                  "--sheet-h": `${page.sheetHeightPx}px`,
                  "--slot-w": `${Math.round(PAGE_WIDTH_PX * scale)}px`,
                  "--slot-h": `${Math.round(page.sheetHeightPx * scale)}px`,
                } as React.CSSProperties;

                return (
                  <div
                    key={pageIdx}
                    className="doc-sheet-slot"
                    style={slotVars}
                    data-page-number={pageNumber}
                  >
                    <article
                      className="doc-sheet doc-surface"
                      aria-label={`Page ${pageNumber} of ${totalPages}`}
                    >
                      {page.blockIndices.map((blockIdx) => (
                        <div key={blockIdx} className="doc-block">
                          <SafeHtml html={blocks[blockIdx]} />
                        </div>
                      ))}

                      {showPageNum && (
                        <div className="doc-page-number" aria-hidden="true">
                          {pageNumLabel}
                        </div>
                      )}
                    </article>
                  </div>
                );
              })}
            </div>

            {model.warnings.length > 0 && (
              <section className="doc-warnings" aria-label="Formatting warnings">
                <h3 className="doc-warnings-title">
                  Warnings ({model.warnings.length})
                </h3>
                <ul className="doc-warnings-list">
                  {model.warnings.map((warning, idx) => (
                    <li key={idx} className="doc-warnings-item">
                      {warning}
                    </li>
                  ))}
                </ul>
              </section>
            )}
          </>
        )}
      </div>
    </div>
  );
};
