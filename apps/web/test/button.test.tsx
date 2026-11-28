import { renderToString } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { Button } from '@/components/base/buttons/button'

// Not a browser run: proves the copied Untitled UI Button (and react-aria-components) render with our setup.
describe('Untitled UI Button', () => {
  it('renders a real <button> with the label and its Tailwind theme classes', () => {
    const html = renderToString(<Button color="primary" size="md">Save draft</Button>)
    expect(html).toMatch(/<button[^>]*>/)
    expect(html).toContain('Save draft')
    expect(html).toContain('bg-brand-solid')
  })

  it('renders the destructive secondary variant used by the stale-edit demo', () => {
    const html = renderToString(<Button color="secondary-destructive" size="sm">Edit with stale version</Button>)
    expect(html).toContain('Edit with stale version')
    expect(html).toMatch(/<button[^>]*>/)
  })
})
