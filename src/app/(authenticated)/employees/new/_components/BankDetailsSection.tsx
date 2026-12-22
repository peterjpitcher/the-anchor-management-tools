'use client'

import { memo } from 'react'
import { Alert, Card, CardBody, CardHeader, Field, Input, Textarea } from '@/ds'
import { digitsToWords } from '@/lib/employees/new-employee-setup'
import { useSetupSlice, type SetupSectionProps } from './setup-store'

export const BankDetailsSection = memo(function BankDetailsSection({ store, onChange }: SetupSectionProps) {
  const [financial, update] = useSetupSlice(store, 'financial', onChange)
  const sortCodeInWords = digitsToWords(financial.bank_sort_code)
  const accountNumberInWords = digitsToWords(financial.bank_account_number)

  return (
    <div className="space-y-6">
      <Alert tone="info">We authorise salary to be paid by direct credit transfer to the account below.</Alert>

      <Card>
        <CardHeader title="Bank Details" />
        <CardBody className="grid gap-4 sm:grid-cols-2">
          <Field label="NI Number" hint="Format: AA123456A">
            <Input value={financial.ni_number} onChange={(e) => update('ni_number', e.target.value.toUpperCase())} />
          </Field>
          <Field label="Bank / Building Society">
            <Input value={financial.bank_name} onChange={(e) => update('bank_name', e.target.value)} />
          </Field>

          <Field label="Sort Code" hint={sortCodeInWords ? `In words: ${sortCodeInWords}` : 'e.g. 00-00-00'}>
            <Input
              value={financial.bank_sort_code}
              onChange={(e) => {
                const digits = e.target.value.replace(/\D/g, '').slice(0, 6)
                update('bank_sort_code', digits.match(/.{1,2}/g)?.join('-') ?? digits)
              }}
              placeholder="00-00-00"
            />
          </Field>

          <Field label="Account Number" hint={accountNumberInWords ? `In words: ${accountNumberInWords}` : '8 digits'}>
            <Input
              value={financial.bank_account_number}
              onChange={(e) => update('bank_account_number', e.target.value.replace(/\D/g, '').slice(0, 8))}
              placeholder="8 digits"
            />
          </Field>

          <Field label="Account Name(s)">
            <Input value={financial.payee_name} onChange={(e) => update('payee_name', e.target.value)} />
          </Field>

          <Field label="Branch Address" className="sm:col-span-2">
            <Textarea value={financial.branch_address} onChange={(e) => update('branch_address', e.target.value)} rows={2} />
          </Field>
        </CardBody>
      </Card>
    </div>
  )
})
