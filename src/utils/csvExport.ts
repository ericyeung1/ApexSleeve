import {
  buildSafeCsv,
  escapeCsvCell,
  sanitizeFilename,
  type CsvCellValue,
} from '../../shared/utils/csv';

export { buildSafeCsv, escapeCsvCell, sanitizeFilename, type CsvCellValue };

/**
 * Triggers a client-side CSV file download in the browser.
 */
export function downloadCsv(
  filename: string,
  headers: readonly string[],
  rows: readonly (readonly CsvCellValue[])[]
): void {
  const csv = buildSafeCsv(headers, rows);
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  URL.revokeObjectURL(url);
}
