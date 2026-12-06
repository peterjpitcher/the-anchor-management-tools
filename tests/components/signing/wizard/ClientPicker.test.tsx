import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { draft } from './fixtures'

const mocks = vi.hoisted(() => ({ clients: vi.fn(), update: vi.fn() }))

vi.mock('@/app/actions/signing-upload-client', () => ({
  listClientsForSigning: mocks.clients,
  getClientContactsForSigning: vi.fn(),
  listUploadedDocumentsForClient: vi.fn(),
}))
vi.mock('@/app/actions/signing-uploads', () => ({ updateDraftDetails: mocks.update }))

import { ClientPicker } from '@/components/features/signing/uploaded/wizard/ClientPicker'

const ACME = '77777777-7777-4777-8777-777777777777'

beforeEach(() => {
  vi.clearAllMocks()
  mocks.clients.mockResolvedValue({ success: true, data: [{ id: ACME, name: 'Acme Ltd' }, { id: 'v2', name: 'Beta Ltd' }] })
})

describe('ClientPicker', () => {
  it('offers No client and the active clients', async () => {
    render(<ClientPicker draft={draft()} onSaved={vi.fn()} onStale={vi.fn()} />)
    expect(await screen.findByRole('option', { name: 'Acme Ltd' })).toBeInTheDocument()
    expect(screen.getByRole('option', { name: 'No client' })).toBeInTheDocument()
    expect(screen.getByRole('option', { name: 'Beta Ltd' })).toBeInTheDocument()
  })

  it('saves the chosen client against the draft and hands back the new draft', async () => {
    const saved = draft({ vendorId: ACME, updatedAt: '2026-12-05T09:00:00.000Z' })
    mocks.update.mockResolvedValue({ success: true, data: { draft: saved } })
    const onSaved = vi.fn()
    render(<ClientPicker draft={draft()} onSaved={onSaved} onStale={vi.fn()} />)
    await screen.findByRole('option', { name: 'Acme Ltd' })
    fireEvent.change(screen.getByRole('combobox'), { target: { value: ACME } })
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith(saved))
    expect(mocks.update).toHaveBeenCalledWith({ draftId: 'draft-1', expectedUpdatedAt: '2026-12-04T10:00:00.000Z', vendorId: ACME })
  })

  it('clears the client by saving null', async () => {
    mocks.update.mockResolvedValue({ success: true, data: { draft: draft({ vendorId: null }) } })
    const onSaved = vi.fn()
    render(<ClientPicker draft={draft({ vendorId: ACME })} onSaved={onSaved} onStale={vi.fn()} />)
    await screen.findByRole('option', { name: 'Acme Ltd' })
    expect(screen.getByRole('combobox')).toHaveValue(ACME)
    fireEvent.change(screen.getByRole('combobox'), { target: { value: '' } })
    await waitFor(() => expect(onSaved).toHaveBeenCalled())
    expect(mocks.update).toHaveBeenCalledWith(expect.objectContaining({ vendorId: null }))
  })

  it('says so when the save fails and does not report it saved', async () => {
    mocks.update.mockResolvedValue({ success: false, error: 'Nothing was saved.' })
    const onSaved = vi.fn()
    render(<ClientPicker draft={draft()} onSaved={onSaved} onStale={vi.fn()} />)
    await screen.findByRole('option', { name: 'Acme Ltd' })
    fireEvent.change(screen.getByRole('combobox'), { target: { value: ACME } })
    expect(await screen.findByText('Nothing was saved.')).toBeInTheDocument()
    expect(onSaved).not.toHaveBeenCalled()
  })

  it('calls onStale when someone else changed the draft', async () => {
    mocks.update.mockResolvedValue({ success: false, code: 'stale', error: 'Someone changed this draft.' })
    const onStale = vi.fn()
    render(<ClientPicker draft={draft()} onSaved={vi.fn()} onStale={onStale} />)
    await screen.findByRole('option', { name: 'Acme Ltd' })
    fireEvent.change(screen.getByRole('combobox'), { target: { value: ACME } })
    await waitFor(() => expect(onStale).toHaveBeenCalled())
  })

  it('warns when the client list cannot be loaded, and stays disabled', async () => {
    mocks.clients.mockResolvedValue({ success: false, error: 'boom' })
    render(<ClientPicker draft={draft()} onSaved={vi.fn()} onStale={vi.fn()} />)
    expect(await screen.findByText(/list of clients could not be loaded/)).toBeInTheDocument()
    expect(screen.getByRole('combobox')).toBeDisabled()
  })

  it('keeps showing a linked client that is no longer active', async () => {
    render(<ClientPicker draft={draft({ vendorId: 'gone' })} onSaved={vi.fn()} onStale={vi.fn()} />)
    expect(await screen.findByRole('option', { name: 'Linked client (no longer active)' })).toBeInTheDocument()
  })
})
