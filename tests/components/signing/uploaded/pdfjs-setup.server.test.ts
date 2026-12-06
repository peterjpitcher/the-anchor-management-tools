// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'

const globalWorkerOptions = vi.hoisted(() => ({}) as { workerSrc?: string })
vi.mock('react-pdf', () => ({ pdfjs: { GlobalWorkerOptions: globalWorkerOptions } }))

import { ensurePdfWorker } from '@/components/features/signing/uploaded/pdfjs-setup'

describe('pdfjs-setup on the server', () => {
  it('is a no-op: there is no window, and the worker is not configured', () => {
    expect(typeof window).toBe('undefined')
    expect(() => ensurePdfWorker()).not.toThrow()
    expect(globalWorkerOptions.workerSrc).toBeUndefined()
  })
})
