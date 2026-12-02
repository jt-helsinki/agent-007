// PDF summary writer (task RPT03, in-house: a plain PDF 1.4 with the standard Courier fonts, no dependency, no compression). A summary, not a
// typeset report: the metadata block first, then each table as a fixed-width grid (or, when it is too wide for the page, one block of
// `Column: value` lines per row). Text is limited to WinAnsi (Latin-1): any other character is shown as `?` (the CSV and XLSX keep the original).
// Numbers are the same exact decimal strings as in the other formats. The Info dictionary carries the title, the disclaimer and the creation date.
import { stripControls } from '@marketplace/domain'
import type { Cell, ExportDocument } from './document.ts'

const PAGE_W = 842 // A4 landscape, points
const PAGE_H = 595
const MARGIN = 36
const FONT = 7.5
const LEAD = 10
export const PDF_COLS = Math.floor((PAGE_W - 2 * MARGIN) / (FONT * 0.6)) // Courier advance is 0.6 em
const LINES_PER_PAGE = Math.floor((PAGE_H - 2 * MARGIN) / LEAD)

/** WinAnsi-safe: Latin-1 printable only (0x20 to 0x7E and 0xA0 to 0xFF), everything else `?`. */
export function pdfSafe(value: string): string {
  return [...stripControls(value).replace(/[\r\n\t]/g, ' ')].map((ch) => { const c = ch.codePointAt(0)!; return (c >= 0x20 && c <= 0x7e) || (c >= 0xa0 && c <= 0xff) ? ch : '?' }).join('')
}
const pdfString = (value: string): string => `(${value.replace(/[\\()]/g, (m) => `\\${m}`)})`

type Line = { text: string; bold: boolean }

function wrap(text: string, width: number, indent = ''): string[] {
  const out: string[] = []
  let rest = text
  let prefix = ''
  while (rest.length > width - prefix.length) {
    let cut = rest.lastIndexOf(' ', width - prefix.length)
    if (cut <= 0) cut = width - prefix.length
    out.push(prefix + rest.slice(0, cut).trimEnd())
    rest = rest.slice(cut).trimStart()
    prefix = indent
  }
  out.push(prefix + rest)
  return out
}

const shown = (cell: Cell): string => pdfSafe(cell.v)

function tableLines(columns: readonly string[], rows: readonly (readonly Cell[])[]): string[] {
  const heads = columns.map(pdfSafe)
  const widths = heads.map((h, c) => Math.max(h.length, ...rows.map((r) => shown(r[c]!).length)))
  const total = widths.reduce((a, b) => a + b, 0) + 2 * (widths.length - 1)
  if (rows.length === 0) return ['(no rows)']
  if (total <= PDF_COLS) {
    const pad = (value: string, c: number, right: boolean) => (right ? value.padStart(widths[c]!) : value.padEnd(widths[c]!))
    const out = [heads.map((h, c) => pad(h, c, false)).join('  ').trimEnd(), widths.map((w) => '-'.repeat(w)).join('  ')]
    for (const row of rows) out.push(row.map((cell, c) => pad(shown(cell), c, cell.k === 'num')).join('  ').trimEnd())
    return out
  }
  const out: string[] = []
  rows.forEach((row, i) => {
    out.push(`Row ${i + 1}`)
    row.forEach((cell, c) => out.push(...wrap(`${heads[c]}: ${shown(cell)}`, PDF_COLS, '    ').map((l, n) => (n === 0 ? `  ${l}` : l))))
  })
  return out
}

export function renderPdf(doc: ExportDocument, generatedAt: string): Buffer {
  const lines: Line[] = [{ text: 'Marketplace report export', bold: true }, { text: '', bold: false }]
  for (const [label, value] of doc.metadata) for (const l of wrap(`${pdfSafe(label)}: ${pdfSafe(value)}`, PDF_COLS, '    ')) lines.push({ text: l, bold: false })
  for (const table of doc.tables) {
    lines.push({ text: '', bold: false }, { text: pdfSafe(table.title), bold: true })
    for (const l of tableLines(table.columns, table.rows)) lines.push({ text: l, bold: false })
  }
  const pages: Line[][] = []
  for (let i = 0; i < lines.length; i += LINES_PER_PAGE) pages.push(lines.slice(i, i + LINES_PER_PAGE))

  const objects: string[] = []
  const FIRST_PAGE_OBJ = 6
  const pageObj = (i: number) => FIRST_PAGE_OBJ + 2 * i
  objects[1] = '<< /Type /Catalog /Pages 2 0 R >>'
  objects[2] = `<< /Type /Pages /Kids [${pages.map((_, i) => `${pageObj(i)} 0 R`).join(' ')}] /Count ${pages.length} >>`
  objects[3] = '<< /Type /Font /Subtype /Type1 /BaseFont /Courier /Encoding /WinAnsiEncoding >>'
  objects[4] = '<< /Type /Font /Subtype /Type1 /BaseFont /Courier-Bold /Encoding /WinAnsiEncoding >>'
  const created = generatedAt.replace(/[-:]/g, '').replace(/\.\d+/, '').replace('T', '') // 20260501120000Z
  objects[5] = `<< /Title ${pdfString('Marketplace report export')} /Subject ${pdfString('Management information, not tax accounting.')} /Producer ${pdfString('Marketplace Manager')} /CreationDate ${pdfString(`D:${created}`)} >>`
  pages.forEach((page, i) => {
    const body = ['BT', `${LEAD} TL`, `${MARGIN} ${PAGE_H - MARGIN - FONT} Td`]
    for (const line of page) body.push(`/${line.bold ? 'F2' : 'F1'} ${FONT} Tf`, `${pdfString(line.text)} Tj`, 'T*')
    body.push('ET')
    const stream = body.join('\n')
    objects[pageObj(i)] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${pageObj(i) + 1} 0 R >>`
    objects[pageObj(i) + 1] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`
  })
  let out = '%PDF-1.4\n'
  const offsets: number[] = []
  for (let n = 1; n < objects.length; n++) {
    offsets[n] = out.length
    out += `${n} 0 obj\n${objects[n]}\nendobj\n`
  }
  const xref = out.length
  out += `xref\n0 ${objects.length}\n0000000000 65535 f \n${offsets.slice(1).map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`
  out += `trailer\n<< /Size ${objects.length} /Root 1 0 R /Info 5 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return Buffer.from(out, 'latin1')
}
