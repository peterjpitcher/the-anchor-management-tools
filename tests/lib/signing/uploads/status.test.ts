import { describe, expect, it } from 'vitest'
import {
  UPLOADED_STATUS_LABEL,
  UPLOADED_STATUS_TONE,
  uploadedDocumentStatus,
  type UploadedDocumentStatus,
} from '@/lib/signing/uploads/status'

const owner = { role: 'company', status: 'signed' as const }
const sam = (status: 'pending' | 'signed' | 'declined') => ({ role: 'client', status })

describe('uploadedDocumentStatus', () => {
  it('is waiting when only the owner has signed, even though the database says part signed', () => {
    expect(uploadedDocumentStatus({ status: 'part_signed' }, [owner, sam('pending')])).toBe('waiting')
    expect(uploadedDocumentStatus({ status: 'sent' }, [owner, sam('pending')])).toBe('waiting')
  })

  it('is part signed once one outside signer has signed and another has not', () => {
    expect(uploadedDocumentStatus({ status: 'part_signed' }, [owner, sam('signed'), sam('pending')])).toBe('part_signed')
  })

  it('stays part signed while the last signature is being finished', () => {
    expect(uploadedDocumentStatus({ status: 'part_signed' }, [owner, sam('signed')])).toBe('part_signed')
  })

  it('passes every closed document status through', () => {
    for (const status of ['completed', 'declined', 'voided', 'expired', 'superseded'] as const) {
      expect(uploadedDocumentStatus({ status }, [owner, sam('signed')])).toBe(status)
    }
  })

  it('has a label and a tone for every status', () => {
    const all: UploadedDocumentStatus[] = ['waiting', 'part_signed', 'completed', 'declined', 'voided', 'expired', 'superseded']
    for (const status of all) {
      expect(UPLOADED_STATUS_LABEL[status]).toBeTruthy()
      expect(UPLOADED_STATUS_TONE[status]).toBeTruthy()
    }
  })
})
