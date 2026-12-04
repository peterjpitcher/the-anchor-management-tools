import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PdfBytesState } from '@/components/features/signing/uploaded/usePdfBytes'
import { useUploadedSigning } from '@/components/features/signing/uploaded/useUploadedSigning'
import { BYTES, respond, signerModel, standardFields } from './signer-fixtures'
import type { SignerField } from '@/lib/signing/uploads/types'

let bytesState: PdfBytesState = { data: BYTES, error: null, loading: false }
vi.mock('@/components/features/signing/uploaded/usePdfBytes', () => ({
  usePdfBytes: () => bytesState,
}))

type Handler = (url: string, init: RequestInit) => Response | Promise<Response>
let fetchMock: ReturnType<typeof vi.fn>
let handlers: { fields: SignerField[]; put: Handler; complete: Handler; image: Handler }

beforeEach(() => {
  bytesState = { data: BYTES, error: null, loading: false }
  handlers = {
    fields: standardFields(),
    put: () => respond(200, { success: true, savedAt: '2026-12-04T10:00:00.000Z' }),
    complete: () => respond(201, { success: true, signed: true, completed: false }),
    image: () => respond(200, { success: true, sha256: 'abc123' }),
  }
  fetchMock = vi.fn(async (url: string, init: RequestInit = {}) => {
    if (url === '/api/sign/tok/fields') return respond(200, { success: true, fields: handlers.fields, agreedText: 'x', party: {} })
    if (url.startsWith('/api/sign/tok/fields/')) return handlers.put(url, init)
    if (url === '/api/sign/tok/complete') return handlers.complete(url, init)
    if (url === '/api/sign/tok/signature-image') return handlers.image(url, init)
    return respond(404, { success: false })
  })
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

async function ready(model = signerModel()) {
  const hook = renderHook(() => useUploadedSigning(model))
  await waitFor(() => expect(hook.result.current.fieldsState).toBe('ready'))
  return hook
}

/** Fill everything so that only the named conditions are missing. */
async function fillTexts(hook: Awaited<ReturnType<typeof ready>>): Promise<void> {
  act(() => {
    hook.result.current.setValue('company', '12345678')
    hook.result.current.setValue('vat', 'GB123')
  })
}

describe('useUploadedSigning', () => {
  it('asks for the fields only after the document has been loaded', async () => {
    bytesState = { data: null, error: null, loading: true }
    const hook = renderHook(() => useUploadedSigning(signerModel()))
    await act(async () => {})
    expect(fetchMock).not.toHaveBeenCalled()
    expect(hook.result.current.fieldsState).toBe('loading')
  })

  it('counts what is left and ignores the date, the full name and optional boxes', async () => {
    const { result } = await ready()
    // Two required text boxes, the signature and the name: four. The date field, the full name field and the optional tick are not counted.
    expect(result.current.remaining).toBe(4)
    expect(result.current.items.map((item) => item.key)).toEqual(['field:company', 'field:vat', 'signature', 'name'])
    expect(result.current.items.some((item) => item.key.includes('date'))).toBe(false)
  })

  it('counts down as things are completed', async () => {
    const hook = await ready()
    await fillTexts(hook)
    expect(hook.result.current.remaining).toBe(2)
    act(() => hook.result.current.setChoice('typed'))
    expect(hook.result.current.remaining).toBe(1)
    act(() => hook.result.current.setTypedName('Sam Example'))
    expect(hook.result.current.remaining).toBe(0)
  })

  it('walks the fields in page order with Next, then on to the signature, the name and the last panel', async () => {
    const { result } = await ready()
    const visited: string[] = []
    for (let step = 0; step < 4; step += 1) {
      act(() => result.current.next())
      visited.push(result.current.scrollTarget?.id ?? '')
    }
    expect(visited).toEqual([
      'uploaded-field-company',
      'uploaded-field-vat',
      'uploaded-field-sig',
      'uploaded-typed-name',
    ])
    // A text box being walked to is opened for typing.
    act(() => result.current.next())
    expect(result.current.scrollTarget?.id).toBe('uploaded-field-company')
    expect(result.current.editingId).toBe('company')
  })

  it('sends Next to the last panel when nothing is left', async () => {
    const hook = await ready()
    await fillTexts(hook)
    act(() => {
      hook.result.current.setChoice('typed')
      hook.result.current.setTypedName('Sam Example')
    })
    act(() => hook.result.current.next())
    expect(hook.result.current.scrollTarget?.id).toBe('uploaded-finish-panel')
  })

  it('keeps Sign disabled until every condition is met, and says what is missing', async () => {
    const hook = await ready()
    const state = () => hook.result.current
    expect(state().canSign).toBe(false)
    expect(state().missingMessage).toContain('fill in "Company number"')
    expect(state().missingMessage).toContain('fill in "VAT number"')
    expect(state().missingMessage).toContain('choose how to sign')
    expect(state().missingMessage).toContain('type your full name')
    expect(state().missingMessage).toContain('tick the box to agree')

    await fillTexts(hook)
    expect(state().canSign).toBe(false)
    act(() => state().setChoice('typed'))
    act(() => state().setTypedName('Sam Example'))
    expect(state().canSign).toBe(false)
    expect(state().missing).toEqual(['tick the box to agree'])
    act(() => state().setAgreed(true))
    expect(state().canSign).toBe(true)
    expect(state().missingMessage).toBe('')
  })

  it('needs a staged image for an upload or a drawing, and drops it when the way of signing changes', async () => {
    const hook = await ready()
    await fillTexts(hook)
    act(() => {
      hook.result.current.setTypedName('Sam Example')
      hook.result.current.setAgreed(true)
      hook.result.current.setChoice('upload')
    })
    expect(hook.result.current.canSign).toBe(false)
    expect(hook.result.current.missingMessage).toContain('add your signature image')

    await act(async () => {
      await hook.result.current.stageImage(new File(['x'], 'sig.png', { type: 'image/png' }))
    })
    expect(hook.result.current.staged?.sha256).toBe('abc123')
    expect(hook.result.current.canSign).toBe(true)

    act(() => hook.result.current.setChoice('draw'))
    expect(hook.result.current.staged).toBeNull()
    expect(hook.result.current.canSign).toBe(false)
    expect(hook.result.current.missingMessage).toContain('draw your signature')
  })

  it('says whether the server took a drawing, so the chooser only closes when it did', async () => {
    const hook = await ready()
    act(() => hook.result.current.setChoice('draw'))
    let taken = false
    await act(async () => {
      taken = await hook.result.current.stageDrawing('data:image/png;base64,AAAA')
    })
    expect(taken).toBe(true)
    expect(hook.result.current.staged?.style).toBe('drawn')

    handlers.image = () => respond(500, { success: false, error: { code: 'SERVER_ERROR', message: 'No.' } })
    await act(async () => {
      taken = await hook.result.current.stageDrawing('data:image/png;base64,BBBB')
    })
    expect(taken).toBe(false)
    // A refusal leaves the earlier drawing and the way of signing exactly as they were.
    expect(hook.result.current.staged?.previewUrl).toBe('data:image/png;base64,AAAA')
    expect(hook.result.current.choice).toBe('draw')
    expect(hook.result.current.stageError).toBe('No.')
  })

  it('sends nothing for a picture that fails the local check, and only a taken picture becomes the signature', async () => {
    const hook = await ready()
    const imageCalls = (): number => fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/signature-image')).length
    expect(hook.result.current.checkImageFile(new File(['x'], 'a.gif', { type: 'image/gif' }))).toBe('Please choose a PNG or JPEG picture of your signature.')
    expect(hook.result.current.checkImageFile(new File([new Uint8Array(2 * 1024 * 1024 + 1)], 'big.png', { type: 'image/png' }))).toBe(
      'That picture is over 2 MB. Please choose a smaller one.'
    )
    expect(imageCalls()).toBe(0)
    let taken = false
    await act(async () => {
      taken = await hook.result.current.stageImage(new File(['x'], 'sig.png', { type: 'image/png' }))
    })
    expect(taken).toBe(true)
    expect(imageCalls()).toBe(1)
    expect(hook.result.current.choice).toBe('upload')
    expect(hook.result.current.staged?.style).toBe('image')
  })

  it('opens the signature chooser by id, Next opens it when it reaches the signature, and cancel puts the old choice back', async () => {
    const hook = await ready()
    const previous = hook.result.current.staged
    act(() => hook.result.current.openSignature('sig'))
    expect(hook.result.current.signatureOpenId).toBe('sig')
    act(() => hook.result.current.closeSignature())
    expect(hook.result.current.choice).toBeNull()
    expect(hook.result.current.staged).toBe(previous)
    expect(hook.result.current.signatureOpenId).toBeNull()

    // Fill the two required text boxes, then Next lands on the signature and opens it.
    const second = await ready()
    await fillTexts(second)
    act(() => second.result.current.next())
    expect(second.result.current.signatureOpenId).toBe('sig')
    act(() => second.result.current.next())
    // On to the full name: the chooser is closed again.
    expect(second.result.current.signatureOpenId).toBeNull()
  })

  it('refuses a wrong type or an oversize image without asking the server', async () => {
    const hook = await ready()
    fetchMock.mockClear()
    await act(async () => {
      await hook.result.current.stageImage(new File(['x'], 'sig.pdf', { type: 'application/pdf' }))
    })
    expect(hook.result.current.stageError).toMatch(/PNG or JPEG/)
    const big = new File([new Uint8Array(2 * 1024 * 1024 + 1)], 'big.png', { type: 'image/png' })
    await act(async () => {
      await hook.result.current.stageImage(big)
    })
    expect(hook.result.current.stageError).toMatch(/over 2 MB/)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('shows a refused image upload with the server words and stages nothing', async () => {
    handlers.image = () => respond(413, { success: false, error: { code: 'REFUSED', message: 'That image is too large.', reason: 'image_too_large' } })
    const hook = await ready()
    act(() => hook.result.current.setChoice('upload'))
    await act(async () => {
      await hook.result.current.stageImage(new File(['x'], 'sig.png', { type: 'image/png' }))
    })
    expect(hook.result.current.stageError).toBe('That image is too large.')
    expect(hook.result.current.staged).toBeNull()
  })

  it('saves a box when the person leaves it and shows a failed save without losing the value', async () => {
    handlers.put = () => respond(500, { success: false, error: { code: 'SERVER_ERROR', message: 'Something went wrong on our side.' } })
    const hook = await ready()
    act(() => hook.result.current.setValue('company', '12345678'))
    act(() => hook.result.current.flushSave('company'))
    await waitFor(() => expect(hook.result.current.saveStates.company).toBe('error'))
    expect(hook.result.current.values.company).toBe('12345678')
    expect(hook.result.current.unsavedLabels).toEqual(['Company number'])
    const put = fetchMock.mock.calls.find(([url]) => String(url).endsWith('/fields/company'))
    expect(put?.[1]).toMatchObject({ method: 'PUT', body: JSON.stringify({ value: '12345678' }) })
  })

  it('saves a network failure as an error too, never as saved', async () => {
    handlers.put = () => {
      throw new Error('offline')
    }
    const hook = await ready()
    act(() => hook.result.current.setValue('vat', 'GB1'))
    act(() => hook.result.current.flushSave('vat'))
    await waitFor(() => expect(hook.result.current.saveStates.vat).toBe('error'))
    expect(hook.result.current.values.vat).toBe('GB1')
  })

  it('saves a tick straight away as the text true or false', async () => {
    const hook = await ready()
    act(() => hook.result.current.toggleCheckbox('tick'))
    await waitFor(() => expect(hook.result.current.saveStates.tick).toBe('saved'))
    const put = fetchMock.mock.calls.find(([url]) => String(url).endsWith('/fields/tick'))
    expect(put?.[1]).toMatchObject({ body: JSON.stringify({ value: 'true' }) })
  })

  it('debounces typing into one save', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const hook = await ready()
      act(() => hook.result.current.setValue('vat', 'G'))
      act(() => hook.result.current.setValue('vat', 'GB'))
      act(() => hook.result.current.setValue('vat', 'GB1'))
      expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/fields/vat'))).toHaveLength(0)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(800)
      })
      const puts = fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/fields/vat'))
      expect(puts).toHaveLength(1)
      expect(puts[0][1]).toMatchObject({ body: JSON.stringify({ value: 'GB1' }) })
    } finally {
      vi.useRealTimers()
    }
  })

  async function readyToSign() {
    const hook = await ready()
    await fillTexts(hook)
    act(() => {
      hook.result.current.setChoice('typed')
      hook.result.current.setTypedName('Sam Example')
      hook.result.current.setAgreed(true)
      hook.result.current.toggleCheckbox('tick')
    })
    return hook
  }

  it('signs: sends every value, the style and the agreed words, then shows signed', async () => {
    const hook = await readyToSign()
    await act(async () => {
      await hook.result.current.submit()
    })
    expect(hook.result.current.phase).toBe('signed')
    const call = fetchMock.mock.calls.find(([url]) => url === '/api/sign/tok/complete')
    const body = JSON.parse(String(call?.[1]?.body))
    expect(body).toEqual({
      typed_name: 'Sam Example',
      agreed: true,
      agreed_text: signerModel().agreedText,
      signature: { style: 'typed' },
      values: { company: '12345678', vat: 'GB123', tick: 'true' },
    })
  })

  it('sends the company details only for someone signing for a company', async () => {
    const model = signerModel({ signingForCompany: true, companyName: 'Example Ltd' })
    const hook = await ready(model)
    await fillTexts(hook)
    act(() => {
      hook.result.current.setChoice('typed')
      hook.result.current.setTypedName('Sam Example')
      hook.result.current.setAgreed(true)
    })
    expect(hook.result.current.canSign).toBe(false)
    expect(hook.result.current.missing).toEqual(['type your job title', 'confirm you are authorised to sign'])
    act(() => {
      hook.result.current.setJobTitle('Director')
      hook.result.current.setAuthorityConfirmed(true)
    })
    await act(async () => {
      await hook.result.current.submit()
    })
    const body = JSON.parse(String(fetchMock.mock.calls.find(([url]) => url === '/api/sign/tok/complete')?.[1]?.body))
    expect(body).toMatchObject({ job_title: 'Director', company_name: 'Example Ltd', authority_confirmed: true })
  })

  it('waits for a save already in flight before it completes, and starts no new save once Sign is pressed', async () => {
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const order: string[] = []
    handlers.put = async () => {
      order.push('put-start')
      await gate
      order.push('put-end')
      return respond(200, { success: true, savedAt: '2026-12-04T10:00:00.000Z' })
    }
    handlers.complete = () => {
      order.push('complete')
      return respond(201, { success: true, signed: true, completed: false })
    }
    const hook = await readyToSign()
    // Saves are on their way (a tick box saves at once) and a text box has one waiting on a timer.
    act(() => {
      hook.result.current.setValue('company', '1111')
    })
    await waitFor(() => expect(order).toContain('put-start'))
    const startedBefore = order.filter((entry) => entry === 'put-start').length
    let signing: Promise<void> = Promise.resolve()
    act(() => {
      signing = hook.result.current.submit()
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
    // Complete has not been sent: an older answer could still land after it.
    expect(order).not.toContain('complete')
    expect(hook.result.current.busy).toBe(true)
    release()
    await act(async () => {
      await signing
    })
    expect(order[order.length - 1]).toBe('complete')
    expect(order.indexOf('complete')).toBe(order.length - 1)
    // Everything sent had settled before complete, and nothing new started after Sign was pressed.
    expect(order.filter((entry) => entry === 'put-end')).toHaveLength(startedBefore)
    expect(order.filter((entry) => entry === 'put-start')).toHaveLength(startedBefore)
  })

  it('does not show signed when the server refuses, and keeps everything typed', async () => {
    handlers.complete = () =>
      respond(422, {
        success: false,
        error: { code: 'REFUSED', message: 'Please fill in every box marked as required.', reason: 'required_fields_missing', field_ids: ['vat'] },
      })
    const hook = await readyToSign()
    await act(async () => {
      await hook.result.current.submit()
    })
    expect(hook.result.current.phase).toBe('form')
    expect(hook.result.current.completed).toBe(false)
    expect(hook.result.current.error).toBe('Please fill in every box marked as required.')
    expect(hook.result.current.highlightIds).toEqual(['vat'])
    expect(hook.result.current.scrollTarget?.id).toBe('uploaded-field-vat')
    expect(hook.result.current.values.vat).toBe('GB123')
    expect(hook.result.current.typedName).toBe('Sam Example')
    expect(hook.result.current.busy).toBe(false)
  })

  it('does not show signed when the network fails', async () => {
    handlers.complete = () => {
      throw new Error('offline')
    }
    const hook = await readyToSign()
    await act(async () => {
      await hook.result.current.submit()
    })
    expect(hook.result.current.phase).toBe('form')
    expect(hook.result.current.error).toMatch(/did not go through/)
    expect(hook.result.current.typedName).toBe('Sam Example')
  })

  it('does not show signed when a 2xx answer does not say success', async () => {
    handlers.complete = () => respond(200, { ok: true })
    const hook = await readyToSign()
    await act(async () => {
      await hook.result.current.submit()
    })
    expect(hook.result.current.phase).toBe('form')
  })

  it('records that everyone has signed when the server says so', async () => {
    handlers.complete = () => respond(201, { success: true, signed: true, completed: true })
    const hook = await readyToSign()
    await act(async () => {
      await hook.result.current.submit()
    })
    expect(hook.result.current.phase).toBe('signed')
    expect(hook.result.current.completed).toBe(true)
  })

  it('declines with the reason, and shows a refusal as it is', async () => {
    fetchMock.mockImplementation(async (url: string) =>
      url === '/api/sign/tok/decline'
        ? respond(409, { success: false, error: { code: 'REFUSED', message: 'You have already signed this document.' } })
        : respond(200, { success: true, fields: standardFields(), agreedText: 'x', party: {} })
    )
    const hook = await ready()
    act(() => hook.result.current.setDeclineReason('Wrong terms'))
    await act(async () => {
      await hook.result.current.submitDecline()
    })
    expect(hook.result.current.phase).toBe('form')
    expect(hook.result.current.error).toBe('You have already signed this document.')
  })
})
