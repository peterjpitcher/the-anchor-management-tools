// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { createFakeDb } from '../../../helpers/fakeSupabaseDb'

const state = vi.hoisted(() => ({ client: null as unknown }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => state.client }))

import { SIGNING_COMPLETION_HOOKS } from '@/lib/signing/completion-hooks'
import { SIGNING_KIND_DEFINITIONS, signingKindOptions } from '@/lib/signing/kinds'
import { findSubjectClosure } from '@/lib/signing/subject-state'
import { describeSigningSubject, describeSigningSubjects } from '@/lib/signing/subjects'
import { UPLOADED_DOCUMENT_KIND, SIGNING_UPLOAD_SUBJECT } from '@/lib/signing/uploads/types'
import { uploadedOwnerAgreementText } from '@/lib/signing/uploads/wording'

const SERIES = '11111111-1111-4111-8111-111111111111'
const OTHER_SERIES = '22222222-2222-4222-8222-222222222222'

describe('the uploaded_document kind', () => {
  const definition = SIGNING_KIND_DEFINITIONS.uploaded_document

  it('is registered as the contract says', () => {
    expect(UPLOADED_DOCUMENT_KIND).toBe('uploaded_document')
    expect(SIGNING_UPLOAD_SUBJECT).toBe('signing_upload')
    expect(definition).toMatchObject({
      kind: 'uploaded_document',
      label: 'Uploaded document',
      mode: 'sign',
      brand: 'staff',
      subjectType: 'signing_upload',
      signerRoles: ['client', 'supplier', 'customer'],
      companySigns: false,
      source: 'generator',
      superAdminOnly: true,
      sendPermission: { module: 'roles', action: 'manage' },
      viewPermission: { module: 'roles', action: 'manage' },
    })
  })

  it('keeps the standard reminders, new link and 30 day expiry, and tells the sender', () => {
    expect(signingKindOptions('uploaded_document')).toEqual({
      signingReminders: true,
      allowSendNewLink: true,
      linkExpiryDays: 30,
      notifySenderOnCompletion: 'sender',
      inPersonOnly: false,
    })
  })

  it('agrees to the uploaded-document wording, built from the title', () => {
    expect(definition.agreementWording?.({ title: 'Retainer', context: {} })).toBe(uploadedOwnerAgreementText('Retainer'))
  })

  it('records the signed copy and changes nothing else on completion', async () => {
    await expect(SIGNING_COMPLETION_HOOKS.uploaded_document({} as never, [])).resolves.toBeUndefined()
  })

  it('never closes a request because of its subject', async () => {
    await expect(
      findSubjectClosure({ kind: 'uploaded_document', subject_type: 'signing_upload', subject_id: SERIES, context: {} })
    ).resolves.toBeNull()
  })
})

describe('describing a signing_upload subject', () => {
  function useDrafts(): void {
    state.client = createFakeDb({
      signing_upload_drafts: [
        { id: SERIES, series_id: SERIES, title: 'Retainer v1', created_at: '2026-12-01T09:00:00.000Z' },
        { id: 'later', series_id: SERIES, title: 'Retainer v2', created_at: '2026-12-03T09:00:00.000Z' },
        { id: 'other', series_id: OTHER_SERIES, title: 'Supplier terms', created_at: '2026-12-02T09:00:00.000Z' },
      ],
    }).client
  }

  it('labels the series with its newest draft and routes through the series page', async () => {
    useDrafts()
    await expect(describeSigningSubject({ subject_type: 'signing_upload', subject_id: SERIES })).resolves.toEqual({
      label: 'Retainer v2',
      path: `/documents-to-sign/series/${SERIES}`,
    })
  })

  it('does the same for many documents in one read, with the fallback for a series that is gone', async () => {
    useDrafts()
    const result = await describeSigningSubjects([
      { subject_type: 'signing_upload', subject_id: SERIES },
      { subject_type: 'signing_upload', subject_id: OTHER_SERIES },
      { subject_type: 'signing_upload', subject_id: '33333333-3333-4333-8333-333333333333' },
    ])
    expect(result).toEqual([
      { label: 'Retainer v2', path: `/documents-to-sign/series/${SERIES}` },
      { label: 'Supplier terms', path: `/documents-to-sign/series/${OTHER_SERIES}` },
      { label: 'a record that no longer exists', path: '/documents-to-sign' },
    ])
  })
})
