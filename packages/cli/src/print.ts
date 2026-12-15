// Print a stored message through sure-document (the missing M0–M7 surface).
//
// The layout is a fixed letter sheet owned here; expression evaluation, point
// geometry, @page rules and sheet composition belong to sure-document. The
// `@Name` sigil is the parameter form proven by sun-portal's contract printouts.
// This module only joins a store row to the parameters the layout reads.

import { renderDocument } from "@shing.wong/sure-document";

export const MAIL_PRINT_SHEET = {
  size: "letter",
  orientation: "portrait",
  margins: { top: 36, right: 36, bottom: 36, left: 36 },
} as const;

export const MAIL_PRINT_BANDS = [
  {
    id: "mail-head",
    height: 120,
    elements: [
      { kind: "text", id: "mail-subject", x: 36, y: 36, w: 540, h: 18, expr: "@Subject", bold: true, size: 14 },
      { kind: "text", id: "mail-from", x: 36, y: 62, w: 540, h: 14, expr: "@From" },
      { kind: "text", id: "mail-to", x: 36, y: 80, w: 540, h: 14, expr: "@To" },
      { kind: "text", id: "mail-date", x: 36, y: 98, w: 540, h: 14, expr: "@Date" },
    ],
  },
  {
    id: "mail-body",
    height: 560,
    elements: [
      { kind: "text", id: "mail-body-text", x: 36, y: 140, w: 540, h: 520, expr: "@Body" },
      { kind: "text", id: "mail-context", x: 36, y: 680, w: 540, h: 14, expr: "@Context" },
    ],
  },
] as const;

/** Map a `store.query:message` result row onto the print layout's parameters. */
export function mailPrintParams(row: Record<string, unknown>): Record<string, string> {
  const text = (value: unknown): string =>
    value === null || value === undefined ? "" : String(value);
  const rawDate = row.internaldate;
  const date = typeof rawDate === "number" && Number.isFinite(rawDate)
    ? new Date(rawDate).toISOString().replace("T", " ").slice(0, 19) + " UTC"
    : text(rawDate);
  let attachments: unknown[] = [];
  if (Array.isArray(row.attachments)) attachments = row.attachments;
  else if (typeof row.attachments === "string" && row.attachments.trim().startsWith("[")) {
    try { attachments = JSON.parse(row.attachments) as unknown[]; } catch { attachments = []; }
  }
  // Named queries return raw store columns (body_text), while op results use
  // camelCase (bodyText). Accept both so print works from either surface.
  let body = text(row.bodyText ?? row.body_text);
  if (body.trim().length === 0) body = text(row.bodyHtml ?? row.body_html).replace(/<[^>]+>/g, " ").trim();
  return {
    Subject: text(row.subject),
    From: text(row.fromaddr ?? row.from),
    To: text(row.toaddr ?? row.to),
    Date: date,
    Body: body,
    Context: `sure-mail · ${text(row.folder)} #${text(row.uid)} · ${text(row.size)} bytes`
      + (attachments.length > 0 ? ` · ${attachments.length} attachment(s)` : ""),
  };
}

/** One printable HTML document for one stored message. */
export function renderMailPrint(row: Record<string, unknown>): string {
  const result = renderDocument({
    layout: { sheet: MAIL_PRINT_SHEET, bands: MAIL_PRINT_BANDS },
    data: { params: mailPrintParams(row) },
  });
  return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><title>${escapeHtml(mailPrintParams(row).Subject || "Message")}</title></head>
<body>
${result.html}
</body>
</html>
`;
}

function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
