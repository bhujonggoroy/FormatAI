import React from "react";

export interface SafeHtmlProps {
  /** Sanitized, XSS-escaped block HTML produced exclusively by renderDocumentBlocks(). */
  html: string;
  className?: string;
}

/**
 * The ONLY file in src/next/ permitted to use dangerouslySetInnerHTML.
 * Callers must ONLY pass individual block strings returned by renderDocumentBlocks().
 */
export const SafeHtml: React.FC<SafeHtmlProps> = ({ html, className }) => {
  return <div className={className} dangerouslySetInnerHTML={{ __html: html }} />;
};
