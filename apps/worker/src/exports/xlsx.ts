// XLSX writer (task RPT03, in-house: a ZIP of a few XML parts, no dependency). Sheet 1 `About` holds the metadata, then one sheet per table. Every
// string is an INLINE string (no shared-string table) and no cell ever carries a formula element, so nothing here is evaluated; text cells are
// ALSO neutralised (`neutraliseCell`) so a copy into another sheet stays inert. A `num` cell is written as a number only when it is an exact decimal
// with at most 15 significant digits (a spreadsheet number is a double); a longer one stays a string, so an amount is never rounded by the file.
import { neutraliseCell, stripControls } from '@marketplace/domain'
import type { Cell, ExportDocument } from './document.ts'
import { sheetName } from './document.ts'
import { zip } from './zip.ts'

const XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
export const xmlEscape = (value: string): string =>
  stripControls(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

/** Column letters: 0 -> A, 25 -> Z, 26 -> AA. */
export function columnLetters(index: number): string {
  let n = index
  let out = ''
  do {
    out = String.fromCharCode(65 + (n % 26)) + out
    n = Math.floor(n / 26) - 1
  } while (n >= 0)
  return out
}

const EXACT_NUMBER = /^-?\d+(\.\d+)?$/
const safeNumber = (v: string): boolean => EXACT_NUMBER.test(v) && v.replace(/^-/, '').replace('.', '').replace(/^0+(?=\d)/, '').length <= 15

const stringCell = (ref: string, value: string, style?: number): string =>
  `<c r="${ref}" t="inlineStr"${style !== undefined ? ` s="${style}"` : ''}><is><t xml:space="preserve">${xmlEscape(value)}</t></is></c>`

function cellXml(ref: string, cell: Cell): string {
  if (cell.k === 'num' && safeNumber(cell.v)) return `<c r="${ref}"><v>${cell.v}</v></c>`
  if (cell.k === 'text') return stringCell(ref, neutraliseCell(stripControls(cell.v)))
  return stringCell(ref, cell.v)
}

function sheetXml(header: readonly string[], rows: readonly (readonly Cell[])[]): string {
  const out: string[] = [XML_HEAD, '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><sheetData>']
  out.push(`<row r="1">${header.map((h, c) => stringCell(`${columnLetters(c)}1`, h, 1)).join('')}</row>`)
  rows.forEach((row, r) => out.push(`<row r="${r + 2}">${row.map((cell, c) => cellXml(`${columnLetters(c)}${r + 2}`, cell)).join('')}</row>`))
  out.push('</sheetData></worksheet>')
  return out.join('')
}

export function renderXlsx(doc: ExportDocument, generatedAt: string): Buffer {
  const sheets: { name: string; xml: string }[] = [{
    name: 'About',
    xml: sheetXml(['Item', 'Value'], doc.metadata.map(([label, value]) => [{ k: 'word', v: label } as Cell, { k: 'text', v: value } as Cell])),
  }]
  const used = new Set(['about'])
  for (const table of doc.tables) {
    let name = sheetName(table.name)
    for (let n = 2; used.has(name.toLowerCase()); n++) name = `${sheetName(table.name).slice(0, 28)} ${n}`
    used.add(name.toLowerCase())
    sheets.push({ name, xml: sheetXml(table.columns, table.rows) })
  }
  const ns = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"'
  const rel = 'xmlns="http://schemas.openxmlformats.org/package/2006/relationships"'
  const relType = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
  const entries = [
    {
      name: '[Content_Types].xml',
      data: `${XML_HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>${sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')}</Types>`,
    },
    {
      name: '_rels/.rels',
      data: `${XML_HEAD}<Relationships ${rel}><Relationship Id="rId1" Type="${relType}/officeDocument" Target="xl/workbook.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>`,
    },
    {
      name: 'docProps/core.xml',
      data: `${XML_HEAD}<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:title>Marketplace report export</dc:title><dc:subject>Management information, not tax accounting.</dc:subject><dcterms:created xsi:type="dcterms:W3CDTF">${xmlEscape(generatedAt)}</dcterms:created></cp:coreProperties>`,
    },
    {
      name: 'xl/workbook.xml',
      data: `${XML_HEAD}<workbook ${ns} xmlns:r="${relType}"><sheets>${sheets.map((s, i) => `<sheet name="${xmlEscape(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>`,
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      data: `${XML_HEAD}<Relationships ${rel}>${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="${relType}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}<Relationship Id="rId${sheets.length + 1}" Type="${relType}/styles" Target="styles.xml"/></Relationships>`,
    },
    {
      name: 'xl/styles.xml',
      data: `${XML_HEAD}<styleSheet ${ns}><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs></styleSheet>`,
    },
    ...sheets.map((s, i) => ({ name: `xl/worksheets/sheet${i + 1}.xml`, data: s.xml })),
  ].map((e) => ({ name: e.name, data: Buffer.from(e.data, 'utf8') }))
  return zip(entries, new Date(generatedAt))
}
