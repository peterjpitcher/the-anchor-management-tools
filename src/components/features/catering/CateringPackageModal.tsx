'use client'

import { useState, useEffect } from 'react'
import { toast } from '@/ds'
import { CateringPackage } from '@/types/private-bookings'
import {
    Alert,
    Button,
    Checkbox,
    ConfirmDialog,
    Field,
    Fieldset,
    Icon,
    Input,
    Modal,
    Select,
    SubHeading,
    Textarea,
} from '@/ds'
import { createCateringPackage, updateCateringPackage, deleteCateringPackage } from '@/app/actions/privateBookingActions'

interface CateringPackageModalProps {
    open: boolean
    onClose: () => void
    packageToEdit?: CateringPackage | null
    onSuccess: () => void
}

export function CateringPackageModal({
    open,
    onClose,
    packageToEdit,
    onSuccess
}: CateringPackageModalProps) {
    const [isSubmitting, setIsSubmitting] = useState(false)
    const [isDeleting, setIsDeleting] = useState(false)
    const [confirmingDelete, setConfirmingDelete] = useState(false)
    const [error, setError] = useState<string | null>(null)
    const [selectedPricingModel, setSelectedPricingModel] = useState<string>('per_head')
    const formId = 'catering-package-form'

    // Reset state when opening/closing
    useEffect(() => {
        if (open) {
            setError(null)
            setSelectedPricingModel(packageToEdit?.pricing_model || 'per_head')
        }
    }, [open, packageToEdit])

    const isEditing = !!packageToEdit

    const handleSubmit = async (formData: FormData) => {
        setIsSubmitting(true)
        setError(null)

        try {
            let result

            const parseCost = (value: FormDataEntryValue | null) => {
                const parsed = parseFloat(value as string)
                return isNaN(parsed) ? 0 : parsed
            }

            const getString = (key: string) => formData.get(key) as string || null

            const parseVatRate = (value: FormDataEntryValue | null) => {
                const parsed = parseFloat(value as string)
                return isNaN(parsed) ? 20 : parsed
            }

            if (isEditing && packageToEdit) {
                // Need to append the ID for update
                formData.append('packageId', packageToEdit.id)

                result = await updateCateringPackage(packageToEdit.id, {
                    name: formData.get('name') as string,
                    serving_style: formData.get('serving_style') as string,
                    category: formData.get('category') as CateringPackage['category'],
                    per_head_cost: parseCost(formData.get('cost_per_head')),
                    pricing_model: formData.get('pricing_model') as any,
                    minimum_order: parseInt(formData.get('minimum_guests') as string) || null,
                    summary: getString('summary'),
                    includes: getString('includes'),
                    served: getString('served'),
                    good_to_know: getString('good_to_know'),
                    guest_description: getString('guest_description'),
                    dietary_notes: getString('dietary_notes'),
                    vat_rate: parseVatRate(formData.get('vat_rate')),
                    requires_waiver: formData.get('requires_waiver') === 'on',
                    requires_allergy_capture: formData.get('requires_allergy_capture') === 'on',
                    seasonal: formData.get('seasonal') === 'on',
                    is_active: formData.get('active') === 'on'
                })
            } else {
                result = await createCateringPackage({
                    name: formData.get('name') as string,
                    serving_style: formData.get('serving_style') as string,
                    category: formData.get('category') as CateringPackage['category'],
                    per_head_cost: parseCost(formData.get('cost_per_head')),
                    pricing_model: formData.get('pricing_model') as any,
                    minimum_order: parseInt(formData.get('minimum_guests') as string) || null,
                    summary: getString('summary'),
                    includes: getString('includes'),
                    served: getString('served'),
                    good_to_know: getString('good_to_know'),
                    guest_description: getString('guest_description'),
                    dietary_notes: getString('dietary_notes'),
                    vat_rate: parseVatRate(formData.get('vat_rate')),
                    requires_waiver: formData.get('requires_waiver') === 'on',
                    requires_allergy_capture: formData.get('requires_allergy_capture') === 'on',
                    seasonal: formData.get('seasonal') === 'on',
                    is_active: formData.get('active') === 'on'
                })
            }

            if (result.error) {
                setError(result.error)
            } else {
                if ('warning' in result && typeof result.warning === 'string') toast.error(result.warning)
                onSuccess()
                onClose()
            }
        } catch (err: any) {
            setError(err.message || 'An unexpected error occurred')
        } finally {
            setIsSubmitting(false)
        }
    }

    const handleDelete = async () => {
        if (!packageToEdit) return

        setIsDeleting(true)
        try {
            const result = await deleteCateringPackage(packageToEdit.id)
            if (result.error) {
                setError(result.error)
            } else {
                onSuccess()
                onClose()
            }
        } catch (err: any) {
            setError(err.message || 'An unexpected error occurred')
        } finally {
            setIsDeleting(false)
        }
    }

    const categoryOptions = [
        { value: 'food', label: 'Food' },
        { value: 'drink', label: 'Drinks' },
        { value: 'addon', label: 'Add-ons' },
        { value: 'self_catering', label: 'Self-catering' },
        { value: 'other', label: 'Other' }
    ]

    const servingStyleOptions = [
        { value: 'buffet', label: 'Buffet' },
        { value: 'sit-down', label: 'Sit Down Meal' },
        { value: 'canapes', label: 'Canapés' },
        { value: 'drinks', label: 'Drinks Package' },
        { value: 'pizza', label: 'Pizza' },
        { value: 'other', label: 'Other' }
    ]

    const pricingModelOptions = [
        { value: 'per_head', label: 'Per Person' },
        { value: 'total_value', label: 'Total Value' },
        { value: 'per_jar', label: 'Per Jar' },
        { value: 'per_tray', label: 'Per Tray' },
        { value: 'menu_priced', label: 'Menu Priced' },
        { value: 'free', label: 'Free / No Charge' },
        { value: 'variable', label: 'Variable / Price on Request' }
    ]

    return (
        <Modal
            open={open}
            onClose={onClose}
            title={isEditing ? 'Edit Package' : 'New Package'}
            size="lg"
            footer={
                <>
                    {/* Left on desktop: the destructive action, confirmed in its own dialog. */}
                    {isEditing && (
                        <Button
                            type="button"
                            variant="danger"
                            onClick={() => setConfirmingDelete(true)}
                            disabled={isSubmitting || isDeleting}
                            icon={<Icon name="trash" size={16} />}
                            className="sm:mr-auto"
                        >
                            Delete
                        </Button>
                    )}
                    <Button type="button" variant="secondary" onClick={onClose} disabled={isSubmitting || isDeleting}>
                        Cancel
                    </Button>
                    <Button type="submit" form={formId} variant="primary" loading={isSubmitting} disabled={isDeleting}>
                        {isEditing ? 'Save Changes' : 'Create Package'}
                    </Button>
                </>
            }
        >
            <form id={formId} action={handleSubmit} className="space-y-6">
                {error && (
                    <Alert tone="danger" size="sm">
                        {error}
                    </Alert>
                )}

                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <Field label="Package Name" required className="md:col-span-2">
                        <Input
                            name="name"
                            defaultValue={packageToEdit?.name}
                            required
                            placeholder="e.g., Classic Buffet"
                        />
                    </Field>

                    <Field label="Category" required>
                        <Select
                            name="category"
                            defaultValue={packageToEdit?.category || 'food'}
                            required
                            options={categoryOptions}
                        />
                    </Field>

                    <Field label="Serving Style" required>
                        <Select
                            name="serving_style"
                            defaultValue={packageToEdit?.serving_style || 'buffet'}
                            required
                            options={servingStyleOptions}
                        />
                    </Field>

                    <Field
                        label={['variable', 'menu_priced'].includes(selectedPricingModel) ? "Default / Estimate Price (£) (Optional)" : "Price (£)"}
                        required={!['variable', 'menu_priced', 'free'].includes(selectedPricingModel)}
                        className={selectedPricingModel === 'free' ? 'opacity-50 pointer-events-none' : ''}
                    >
                        <Input
                            type="number"
                            name="cost_per_head"
                            defaultValue={packageToEdit?.cost_per_head}
                            required={!['variable', 'menu_priced', 'free'].includes(selectedPricingModel)}
                            min="0"
                            step="0.01"
                            placeholder={['variable', 'menu_priced'].includes(selectedPricingModel) ? "0.00" : "25.00"}
                            disabled={selectedPricingModel === 'free'}
                        />
                    </Field>

                    <Field label="Pricing Model" required>
                        <Select
                            name="pricing_model"
                            defaultValue={packageToEdit?.pricing_model || 'per_head'}
                            required
                            options={pricingModelOptions}
                            onChange={(e) => {
                                setSelectedPricingModel(e.target.value)
                            }}
                        />
                    </Field>

                    <Field label="Minimum Guests">
                        <Input
                            type="number"
                            name="minimum_guests"
                            defaultValue={packageToEdit?.minimum_guests || ''}
                            min="0"
                            placeholder="20"
                        />
                    </Field>

                    <Field label="VAT Rate (%)" hint="Stored prices are net; VAT is applied on top at this rate">
                        <Input
                            type="number"
                            name="vat_rate"
                            defaultValue={packageToEdit?.vat_rate ?? 20}
                            min="0"
                            step="0.01"
                            placeholder="20"
                        />
                    </Field>

                    <div className="flex items-center pt-6">
                        <Checkbox
                            name="active"
                            label="Active"
                            defaultChecked={packageToEdit?.active ?? true}
                        />
                    </div>
                </div>

                <Fieldset legend="Compliance">
                    <div className="space-y-4">
                    <Checkbox
                        name="requires_waiver"
                        label="Requires self-catering waiver"
                        description="Booking this package requires the customer to sign the outside-food responsibility agreement"
                        defaultChecked={packageToEdit?.requires_waiver ?? false}
                    />

                    <Checkbox
                        name="requires_allergy_capture"
                        label="Requires allergy capture"
                        description="Allergy details must be captured before the event when this package is booked"
                        defaultChecked={packageToEdit?.requires_allergy_capture ?? false}
                    />

                    <Checkbox
                        name="seasonal"
                        label="Seasonal"
                        description="This package is only available during certain times of the year"
                        defaultChecked={packageToEdit?.seasonal ?? false}
                    />
                    </div>
                </Fieldset>

                {/* The dialog title is the h2, so this part of the form is an h3. */}
                <div className="space-y-4">
                    <SubHeading as="h3">Package Details</SubHeading>
                    <Field label="Summary" hint="One-line overview shown to staff">
                        <Textarea
                            name="summary"
                            defaultValue={packageToEdit?.summary || ''}
                            rows={2}
                            placeholder="e.g. A hearty BBQ spread served buffet-style."
                        />
                    </Field>

                    <Field label="Includes" hint="What guests receive">
                        <Textarea
                            name="includes"
                            defaultValue={packageToEdit?.includes || ''}
                            rows={2}
                            placeholder="e.g. Beef burger, chicken drumstick, pork sausage, potato salad, coleslaw and fresh leaf salad."
                        />
                    </Field>

                    <Field label="Served" hint="How the food is presented or served">
                        <Textarea
                            name="served"
                            defaultValue={packageToEdit?.served || ''}
                            rows={2}
                            placeholder="e.g. Buffet-style: guests help themselves."
                        />
                    </Field>

                    <Field label="Good to Know" hint="Dietary options, advance notice requirements, etc.">
                        <Textarea
                            name="good_to_know"
                            defaultValue={packageToEdit?.good_to_know || ''}
                            rows={2}
                            placeholder="e.g. Vegetarian option available at the same price. Advance notice required."
                        />
                    </Field>

                    <Field label="Guest-Friendly Description" hint="Shown to customers on the booking form">
                        <Textarea
                            name="guest_description"
                            defaultValue={packageToEdit?.guest_description || ''}
                            rows={3}
                            placeholder="e.g. Enjoy a delicious spread of BBQ classics including burgers, chicken, sausages and fresh salads, all laid out for guests to help themselves."
                        />
                    </Field>

                    <Field label="Dietary Notes" hint="Allergen information or dietary flags for the kitchen">
                        <Textarea
                            name="dietary_notes"
                            defaultValue={packageToEdit?.dietary_notes || ''}
                            rows={2}
                            placeholder="e.g. Contains gluten, dairy. Vegan option available on request."
                        />
                    </Field>
                </div>

            </form>

            <ConfirmDialog
                open={confirmingDelete}
                onClose={() => setConfirmingDelete(false)}
                onConfirm={handleDelete}
                title="Delete Package"
                message="This removes the package from the catering list. This cannot be undone."
                confirmLabel="Delete"
                tone="danger"
            />
        </Modal>
    )
}
