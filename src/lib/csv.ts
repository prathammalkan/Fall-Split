/**
 * CSV helpers with formula-injection protection for ledger exports.
 */

const FORMULA_PREFIX_RE = /^[=+\-@\t\r]/;

/** Escapes a CSV cell and neutralizes spreadsheet formula injection prefixes. */
export function sanitizeCsvCell(value: string | number): string {
  const raw = String(value);
  const safe = FORMULA_PREFIX_RE.test(raw) ? `'${raw}` : raw;
  return `"${safe.replace(/"/g, '""')}"`;
}

/** Formats header + rows into CRLF-delimited CSV text. */
export function buildCsvDocument(
  header: string[],
  rows: ReadonlyArray<ReadonlyArray<string | number>>
): string {
  const headerLine = header.map((cell) => sanitizeCsvCell(cell)).join(',');
  const bodyLines = rows.map((row) => row.map((cell) => sanitizeCsvCell(cell)).join(','));
  return [headerLine, ...bodyLines].join('\r\n');
}
