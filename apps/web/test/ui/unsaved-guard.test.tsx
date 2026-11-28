// @vitest-environment jsdom
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Link } from '@tanstack/react-router'
import { useState } from 'react'
import { describe, expect, it } from 'vitest'
import { useUnsavedGuard } from '../../src/hooks/use-unsaved-guard'
import { renderInRouter } from './dom'

function Page({ startDirty }: { startDirty: boolean }) {
  const [dirty, setDirty] = useState(startDirty)
  const { dialog } = useUnsavedGuard(dirty)
  return (
    <div>
      <button onClick={() => setDirty((d) => !d)}>toggle</button>
      <Link to={"/other" as never}>go other</Link>
      {dialog}
    </div>
  )
}

describe('useUnsavedGuard with ConfirmDialog', () => {
  it('a clean page does not block navigation', async () => {
    const user = userEvent.setup()
    await renderInRouter(<Page startDirty={false} />)
    await user.click(await screen.findByRole('link', { name: 'go other' }))
    expect(await screen.findByRole('heading', { name: 'Other page' })).toBeTruthy()
  })

  it('a dirty page blocks, says what is lost, and Escape stays on the page', async () => {
    const user = userEvent.setup()
    await renderInRouter(<Page startDirty />)
    await user.click(await screen.findByRole('link', { name: 'go other' }))
    const dialog = await screen.findByRole('alertdialog')
    expect(dialog.textContent).toMatch(/unsaved changes/)
    expect(dialog.textContent).toMatch(/switch to another tab/)
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(screen.queryByRole('heading', { name: 'Other page' })).toBeNull()
    expect(screen.getByRole('link', { name: 'go other' })).toBeTruthy()
  })

  it('Cancel stays; the confirm button proceeds to the other page', async () => {
    const user = userEvent.setup()
    await renderInRouter(<Page startDirty />)
    await user.click(await screen.findByRole('link', { name: 'go other' }))
    await user.click(await screen.findByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await user.click(screen.getByRole('link', { name: 'go other' }))
    await user.click(await screen.findByRole('button', { name: 'Discard changes and leave' }))
    expect(await screen.findByRole('heading', { name: 'Other page' })).toBeTruthy()
  })
})
