import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  getMySavedSignature: vi.fn(),
  saveMySignatureImage: vi.fn(),
  removeMySignatureImage: vi.fn(),
}))

vi.mock('@/app/actions/signing-upload-signature', () => ({
  getMySavedSignature: mocks.getMySavedSignature,
  saveMySignatureImage: mocks.saveMySignatureImage,
  removeMySignatureImage: mocks.removeMySignatureImage,
}))

import { toast } from '@/ds'
import { SavedSignatureSettings } from '@/components/features/signing/uploaded/SavedSignatureSettings'

function pick(file: File): void {
  const input = document.querySelector('input[type="file"]') as HTMLInputElement
  fireEvent.change(input, { target: { files: [file] } })
}

let success: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  vi.clearAllMocks()
  success = vi.spyOn(toast, 'success').mockReturnValue('toast-id')
  mocks.getMySavedSignature.mockResolvedValue({
    success: true,
    data: { hasSignature: true, updatedAt: '2026-12-01T10:00:00.000Z', previewUrl: 'https://files.example/old.png' },
  })
})

describe('SavedSignatureSettings', () => {
  it('shows the saved signature', async () => {
    render(<SavedSignatureSettings />)

    const image = await screen.findByAltText('Your saved signature')
    expect(image.getAttribute('src')).toBe('https://files.example/old.png')
    expect(screen.getByRole('button', { name: 'Replace Signature' })).toBeTruthy()
  })

  it('says so when nothing is saved', async () => {
    mocks.getMySavedSignature.mockResolvedValue({ success: true, data: { hasSignature: false, updatedAt: null, previewUrl: null } })
    render(<SavedSignatureSettings />)

    expect(await screen.findByText('You have not saved a signature yet.')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Upload Signature' })).toBeTruthy()
  })

  it('shows an alert when the saved signature cannot be loaded', async () => {
    mocks.getMySavedSignature.mockResolvedValue({ error: 'Storage did not answer' })
    render(<SavedSignatureSettings />)

    expect(await screen.findByText('Storage did not answer')).toBeTruthy()
  })

  it('refuses a wrong type before any call', async () => {
    render(<SavedSignatureSettings />)
    await screen.findByAltText('Your saved signature')

    pick(new File(['gif'], 'sig.gif', { type: 'image/gif' }))

    expect(await screen.findByText('Choose a PNG or JPEG image.')).toBeTruthy()
    expect(mocks.saveMySignatureImage).not.toHaveBeenCalled()
  })

  it('refuses a file over 2 MB before any call', async () => {
    render(<SavedSignatureSettings />)
    await screen.findByAltText('Your saved signature')

    pick(new File([new Uint8Array(2 * 1024 * 1024 + 1)], 'big.png', { type: 'image/png' }))

    expect(await screen.findByText('That image is over 2 MB. Choose a smaller one.')).toBeTruthy()
    expect(mocks.saveMySignatureImage).not.toHaveBeenCalled()
  })

  it('shows the new preview after a good upload', async () => {
    mocks.saveMySignatureImage.mockResolvedValue({
      success: true,
      data: { updatedAt: '2026-12-04T10:00:00.000Z', previewUrl: 'https://files.example/new.png' },
    })
    render(<SavedSignatureSettings />)
    await screen.findByAltText('Your saved signature')

    pick(new File(['png'], 'sig.png', { type: 'image/png' }))

    await waitFor(() => expect(screen.getByAltText('Your saved signature').getAttribute('src')).toBe('https://files.example/new.png'))
    const body = mocks.saveMySignatureImage.mock.calls[0][0] as FormData
    expect((body.get('file') as File).name).toBe('sig.png')
    expect(success).toHaveBeenCalledWith('Signature saved')
  })

  it('keeps the old image and shows the error when the upload fails', async () => {
    mocks.saveMySignatureImage.mockResolvedValue({ error: 'That image could not be read' })
    render(<SavedSignatureSettings />)
    await screen.findByAltText('Your saved signature')

    pick(new File(['png'], 'sig.png', { type: 'image/png' }))

    expect(await screen.findByText('That image could not be read')).toBeTruthy()
    expect(screen.getByAltText('Your saved signature').getAttribute('src')).toBe('https://files.example/old.png')
    expect(success).not.toHaveBeenCalled()
  })

  it('removes the signature only after the confirm', async () => {
    mocks.removeMySignatureImage.mockResolvedValue({ success: true })
    const user = userEvent.setup()
    render(<SavedSignatureSettings />)
    await screen.findByAltText('Your saved signature')

    await user.click(screen.getByRole('button', { name: 'Remove' }))
    const dialog = await screen.findByRole('dialog')
    expect(mocks.removeMySignatureImage).not.toHaveBeenCalled()
    await user.click(within(dialog).getByRole('button', { name: 'Remove' }))

    await waitFor(() => expect(screen.queryByAltText('Your saved signature')).toBeNull())
    expect(mocks.removeMySignatureImage).toHaveBeenCalledTimes(1)
    expect(success).toHaveBeenCalledWith('Signature removed')
  })

  it('keeps the signature and shows the error when removing fails', async () => {
    mocks.removeMySignatureImage.mockResolvedValue({ error: 'It could not be removed' })
    const user = userEvent.setup()
    render(<SavedSignatureSettings />)
    await screen.findByAltText('Your saved signature')

    await user.click(screen.getByRole('button', { name: 'Remove' }))
    const dialog = await screen.findByRole('dialog')
    await user.click(within(dialog).getByRole('button', { name: 'Remove' }))

    expect(await within(dialog).findByText('It could not be removed')).toBeTruthy()
    expect(screen.getByAltText('Your saved signature')).toBeTruthy()
  })
})
