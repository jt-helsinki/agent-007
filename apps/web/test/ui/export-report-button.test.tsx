// @vitest-environment jsdom
import { QueryClient } from '@tanstack/react-query'
import { act, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { ExportReportButton } from '../../src/components/app/export-report-button'
import type { ReportExportApi } from '../../src/lib/report-export-api'
import type { ReportExportDto } from '../../src/server/report-export-dto'
import { axeViolations, renderInRouter } from './dom'

const scope = { from: '2026-05-01', to: '2026-05-31' }
const dto = (over: Partial<ReportExportDto> = {}): ReportExportDto => ({
  id: '11111111-1111-4111-8111-111111111111', format: 'xlsx', status: 'requested', errorCode: null, errorMessage: null, scope: { timezone: 'Europe/Helsinki', from: scope.from, to: scope.to, dateBasis: 'ordered', currency: null, accountIds: null, category: null, groupBy: 'none' },
  metricIds: ['sales.revenue'], requestedAt: '2026-06-01T00:00:00.000Z', readyAt: null, expiresAt: null, bytes: null, rowCount: null, asOf: null, fileName: null, downloadUrl: null, ...over,
})
const client = () => new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
async function open(api: ReportExportApi) {
  const queryClient = client()
  await renderInRouter(<ExportReportButton scope={scope} api={api} queryClient={queryClient} pollMs={10} />)
  const user = userEvent.setup()
  await user.click(screen.getByRole('button', { name: 'Export' }))
  return user
}

describe('ExportReportButton', () => {
  it('requests the chosen format, polls while preparing, then offers the authenticated download link with its expiry', async () => {
    const request = vi.fn().mockResolvedValue(dto())
    const get = vi.fn().mockResolvedValueOnce(dto({ status: 'generating' })).mockResolvedValue(dto({ status: 'ready', downloadUrl: '/api/exports/11111111-1111-4111-8111-111111111111', fileName: 'report-2026-05-01-to-2026-05-31.xlsx', expiresAt: '2026-06-08T00:00:00.000Z' }))
    const user = await open({ request, get })
    expect(await screen.findByRole('alertdialog')).toBeTruthy()
    await user.click(screen.getByRole('radio', { name: /PDF/ }))
    await user.click(screen.getByRole('button', { name: 'Request export' }))
    expect(request).toHaveBeenCalledWith({ format: 'pdf', scope })
    const link = await screen.findByRole('link', { name: /Download report-2026-05-01-to-2026-05-31\.xlsx/ })
    expect(link.getAttribute('href')).toBe('/api/exports/11111111-1111-4111-8111-111111111111')
    expect(screen.getByRole('status').textContent).toContain('until 2026-06-08')
    expect(await axeViolations(document.body)).toEqual([])
  })

  it('shows the fixed failure reason as an alert', async () => {
    const api: ReportExportApi = { request: vi.fn().mockResolvedValue(dto()), get: vi.fn().mockResolvedValue(dto({ status: 'failed', errorCode: 'too_large', errorMessage: 'The report is larger than an export may be.' })) }
    const user = await open(api)
    await user.click(screen.getByRole('button', { name: 'Request export' }))
    expect((await screen.findByRole('alert')).textContent).toContain('larger than an export may be')
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy()
  })

  it('a failed export can be requested again from the dialog, and an unreadable status has its own Try again', async () => {
    const request = vi.fn().mockResolvedValue(dto())
    const get = vi.fn().mockResolvedValueOnce(dto({ status: 'failed', errorCode: 'generation_failed', errorMessage: 'The file could not be generated.' })).mockRejectedValueOnce(new Error('internal_error')).mockResolvedValue(dto({ status: 'generating' }))
    const user = await open({ request, get })
    await user.click(screen.getByRole('button', { name: 'Request export' }))
    await screen.findByText(/could not be generated/)
    await user.click(screen.getByRole('button', { name: 'Try again' }))
    await user.click(screen.getByRole('button', { name: 'Request export' }))
    expect(request).toHaveBeenCalledTimes(2)
    await screen.findByText(/status could not be read/)
    await user.click(screen.getByRole('button', { name: 'Try again' }))
    await screen.findByText('Preparing your file...')
  })

  it('an unexpected server error and a network failure read as plain sentences, never a code', async () => {
    const request = vi.fn().mockRejectedValueOnce(new Error('internal_error')).mockRejectedValueOnce(new TypeError('fetch failed'))
    const user = await open({ request, get: vi.fn() })
    await user.click(screen.getByRole('button', { name: 'Request export' }))
    expect((await screen.findByRole('alert')).textContent).toBe('Something went wrong on our side. Try again in a moment.')
    await user.click(screen.getByRole('button', { name: 'Request export' }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Could not reach the server'))
  })

  it('a refused request shows the code and can be retried', async () => {
    const request = vi.fn().mockRejectedValueOnce(new Error('too_many_open')).mockResolvedValue(dto())
    const user = await open({ request, get: vi.fn().mockResolvedValue(dto({ status: 'generating' })) })
    await user.click(screen.getByRole('button', { name: 'Request export' }))
    expect((await screen.findByRole('alert')).textContent).toContain('Five exports are already being prepared')
    await act(async () => { await user.click(screen.getByRole('button', { name: 'Request export' })) })
    await waitFor(() => expect(request).toHaveBeenCalledTimes(2))
  })
})
