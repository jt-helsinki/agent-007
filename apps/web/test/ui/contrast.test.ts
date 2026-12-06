import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'

// Contrast of the real token values (src/styles/theme.css, palette from Tailwind's theme.css) for the two H05 findings.
const themeCss = readFileSync(join(__dirname, '../../src/styles/theme.css'), 'utf8')
const tailwindTheme = readFileSync(join(dirname(createRequire(join(__dirname, '../../package.json')).resolve('tailwindcss/package.json')), 'theme.css'), 'utf8')
const darkAt = themeCss.indexOf('.dark-mode {')
if (darkAt < 0) throw new Error('dark-mode block not found in theme.css')
const light = themeCss.slice(0, darkAt)
const dark = themeCss.slice(darkAt)

function palette(name: string): string {
  if (name === 'white') return '#fff'
  const m = new RegExp(`--color-${name}:\\s*([^;]+);`).exec(tailwindTheme)
  if (!m) throw new Error(`palette colour ${name} not found`)
  return m[1]!.trim()
}

/** Resolves a semantic token (e.g. `text-quaternary`) through var() chains to a palette value. */
function token(mode: string, name: string): string {
  const m = new RegExp(`--color-${name}:\\s*var\\(--color-([a-z0-9-]+)\\)`).exec(mode)
  if (!m) throw new Error(`token ${name} not found`)
  const next = m[1]!
  return new RegExp(`--color-${next}:\\s*var\\(`).test(mode) ? token(mode, next) : palette(next)
}

function toRgb(value: string): [number, number, number] {
  if (value.startsWith('#')) {
    const h = value.length === 4 ? value.slice(1).split('').map((c) => c + c).join('') : value.slice(1)
    return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255) as [number, number, number]
  }
  const m = /oklch\(([\d.]+)%\s+([\d.]+)\s+([\d.]+|none)/.exec(value)
  if (!m) throw new Error(`unsupported colour ${value}`)
  const L = Number(m[1]) / 100, C = Number(m[2]), h = ((m[3] === 'none' ? 0 : Number(m[3])) * Math.PI) / 180
  const a = C * Math.cos(h), b = C * Math.sin(h)
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3
  const mm = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3
  const lin = [4.0767416621 * l - 3.3077115913 * mm + 0.2309699292 * s, -1.2684380046 * l + 2.6097574011 * mm - 0.3413193965 * s, -0.0041960863 * l - 0.7034186147 * mm + 1.707614701 * s]
  return lin.map((x) => Math.min(1, Math.max(0, x))) as [number, number, number] // linear, clipped
}

function luminance(value: string): number {
  const rgb = toRgb(value)
  const lin = value.startsWith('#') ? rgb.map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)) : rgb
  return 0.2126 * lin[0]! + 0.7152 * lin[1]! + 0.0722 * lin[2]!
}

export function contrast(fg: string, bg: string): number {
  const [a, b] = [luminance(fg), luminance(bg)].sort((x, y) => y - x)
  return (a! + 0.05) / (b! + 0.05)
}

describe('contrast helper', () => {
  it('matches known values', () => {
    expect(contrast('#000', '#fff')).toBeCloseTo(21, 1)
    expect(contrast('#737373', '#f5f5f5')).toBeCloseTo(4.35, 1)
  })
})

describe('H05 contrast findings', () => {
  const cases: Array<[string, string, string, string]> = [
    ['avatar initials (text-quaternary on bg-secondary)', 'text-quaternary', 'bg-secondary', ''],
    ['ErrorState text (text-error-primary_hover on bg-error-primary)', 'text-error-primary_hover', 'bg-error-primary', ''],
    // Other users of the changed pairs and of the old ones must stay at or above 4.5:1.
    ['text-quaternary on bg-primary (column headers)', 'text-quaternary', 'bg-primary', ''],
    ['text-error-primary on bg-primary (field errors)', 'text-error-primary', 'bg-primary', ''],
  ]
  for (const [label, fg, bg] of cases) {
    it(`${label} is at least 4.5:1 in light and dark`, () => {
      for (const [mode, css] of [['light', light], ['dark', dark]] as const) {
        const ratio = contrast(token(css, fg), token(css, bg))
        expect(ratio, `${label} ${mode}`).toBeGreaterThanOrEqual(4.5)
      }
    })
  }
  it('records the old failing pairs so the finding stays reproducible', () => {
    expect(contrast(token(light, 'text-quaternary'), token(light, 'bg-tertiary'))).toBeLessThan(4.5)
    expect(contrast(token(light, 'text-error-primary'), token(light, 'bg-error-primary'))).toBeLessThan(4.5)
  })
  it('the components use the measured pairs', () => {
    const read = (f: string) => readFileSync(join(__dirname, '../../src/components/app', f), 'utf8')
    expect(read('app-shell.tsx')).toContain('contentClassName="bg-secondary"')
    expect(read('states.tsx')).toMatch(/text-error-primary_hover">\{title\}/)
  })
})
