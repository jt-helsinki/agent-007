// CSV writer (task RPT03, in-house: RFC 4180, a few lines, no dependency). UTF-8 with a byte order mark (Excel then reads it as UTF-8), CRLF line ends,
// every field quoted when it holds a comma, quote, CR or LF. One file holds the metadata block and then each table as a section (title row, header row,
// data rows, blank line). TEXT cells are formula-neutralised (`neutraliseCell`); numbers (exact decimal strings, a negative amount is one) and the fixed
// words are written as they are.
import { neutraliseCell, stripControls } from '@marketplace/domain'
import type { Cell, ExportDocument } from './document.ts'

const NEEDS_QUOTES = /[",\r\n]/

export function csvField(value: string): string {
  return NEEDS_QUOTES.test(value) ? `"${value.replaceAll('"', '""')}"` : value
}

/** The text a cell shows. Text is neutralised AFTER control characters are removed (a leading NUL must not hide a formula sign). */
export const cellText = (cell: Cell): string => (cell.k === 'text' ? neutraliseCell(stripControls(cell.v)) : cell.v)

export function renderCsv(doc: ExportDocument): Buffer {
  const lines: string[] = []
  const line = (cells: readonly string[]) => lines.push(cells.map(csvField).join(','))
  line(['Report metadata', ''])
  for (const [label, value] of doc.metadata) line([label, neutraliseCell(stripControls(value))])
  for (const table of doc.tables) {
    lines.push('')
    line([neutraliseCell(table.title)])
    line(table.columns)
    for (const row of table.rows) line(row.map(cellText))
  }
  return Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(lines.join('\r\n') + '\r\n', 'utf8')])
}
