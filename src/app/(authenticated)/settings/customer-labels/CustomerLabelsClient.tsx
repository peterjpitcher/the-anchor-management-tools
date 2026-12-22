'use client';

import { useState } from 'react';
import {
  getCustomerLabels,
  createCustomerLabel,
  updateCustomerLabel,
  deleteCustomerLabel,
  applyLabelsRetroactively,
  type CustomerLabel,
} from '@/app/actions/customer-labels';
import {
  Alert,
  Button,
  Card,
  ConfirmDialog,
  Empty,
  Fieldset,
  Icon,
  IconButton,
  Input,
  Modal,
  PageLayout,
  PageLoading,
  Textarea,
  toast,
  type IconName,
} from '@/ds';
import { cn } from '@/lib/utils';
import { CUSTOMER_LABELS_LAYOUT } from '../_shared/layouts';

// Colours staff pick and store on each label: data, not styling tokens. New labels start on the
// first option, so the default can never drift from the list.
const PRESET_COLORS = [
  { name: 'Green', value: '#10B981' },
  { name: 'Blue', value: '#3B82F6' },
  { name: 'Purple', value: '#8B5CF6' },
  { name: 'Red', value: '#EF4444' },
  { name: 'Yellow', value: '#F59E0B' },
  { name: 'Pink', value: '#EC4899' },
  { name: 'Gray', value: '#6B7280' },
  { name: 'Indigo', value: '#6366F1' },
];

// value is what a label stores; icon is the DS glyph that draws it.
const PRESET_ICONS: { name: string; value: string; icon: IconName }[] = [
  { name: 'Star', value: 'star', icon: 'star' },
  { name: 'Tag', value: 'tag', icon: 'tag' },
  { name: 'People', value: 'users', icon: 'users' },
  { name: 'Heart', value: 'heart', icon: 'heart' },
  { name: 'Check', value: 'check', icon: 'checkCircle' },
  { name: 'Sparkles', value: 'sparkles', icon: 'sparkles' },
];

function CustomerLabelIcon({ icon, size }: { icon?: string; size: number }) {
  const match = PRESET_ICONS.find((option) => option.value === icon) ?? PRESET_ICONS[0];
  return <Icon name={match.icon} size={size} />;
}

interface CustomerLabelsClientProps {
  initialLabels: CustomerLabel[];
  canManage: boolean;
}

export default function CustomerLabelsClient({ initialLabels, canManage }: CustomerLabelsClientProps) {
  const [labels, setLabels] = useState<CustomerLabel[]>(initialLabels);
  // The server page has already read the labels (an empty list is a real answer, and a failed
  // read renders its own error), so nothing is fetched on mount: only after a change.
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [showForm, setShowForm] = useState(false);
  const [editingLabel, setEditingLabel] = useState<CustomerLabel | null>(null);
  const [applyingRetroactively, setApplyingRetroactively] = useState(false);
  const [deleteConfirm, setDeleteConfirm] = useState<CustomerLabel | null>(null);
  const [retroactiveConfirm, setRetroactiveConfirm] = useState(false);
  // A reload that fails is shown as an error, never as "no labels yet".
  const [loadError, setLoadError] = useState<string | null>(null);

  const [formData, setFormData] = useState({
    name: '',
    description: '',
    color: PRESET_COLORS[0].value,
    icon: 'star',
    auto_apply_rules: {} as Record<string, unknown>,
  });

  const loadLabels = async () => {
    setLoading(true);
    try {
      const result = await getCustomerLabels();
      if (result.error) {
        setLoadError(result.error);
      } else if (result.data) {
        setLoadError(null);
        setLabels(result.data);
      }
    } catch {
      setLoadError('Failed to load customer labels');
    } finally {
      setLoading(false);
    }
  };

  const resetForm = () => {
    setFormData({
      name: '',
      description: '',
      color: PRESET_COLORS[0].value,
      icon: 'star',
      auto_apply_rules: {},
    });
    setEditingLabel(null);
    setShowForm(false);
  };

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();

    if (!canManage) {
      toast.error('You do not have permission to manage customer labels.');
      return;
    }
    // A second press while the first save is still running would create the label twice.
    if (saving) return;

    setSaving(true);
    try {
      if (editingLabel) {
        const result = await updateCustomerLabel(editingLabel.id, formData);
        if (result.error) {
          toast.error(result.error);
        } else {
          toast.success('Label updated successfully');
          resetForm();
          await loadLabels();
        }
      } else {
        const result = await createCustomerLabel(formData);
        if (result.error) {
          toast.error(result.error);
        } else {
          toast.success('Label created successfully');
          resetForm();
          await loadLabels();
        }
      }
    } catch {
      toast.error('Failed to save label');
    } finally {
      setSaving(false);
    }
  }

  async function handleDelete(label: CustomerLabel) {
    if (!canManage) {
      toast.error('You do not have permission to delete customer labels.');
      return;
    }

    try {
      const result = await deleteCustomerLabel(label.id);
      if (result.error) {
        toast.error(result.error);
      } else {
        toast.success('Label deleted successfully');
        await loadLabels();
      }
      setDeleteConfirm(null);
    } catch {
      toast.error('Failed to delete label');
    }
  }

  async function handleApplyRetroactively() {
    if (!canManage) {
      toast.error('You do not have permission to apply labels retroactively.');
      return;
    }

    setRetroactiveConfirm(false);
    setApplyingRetroactively(true);

    try {
      const result = await applyLabelsRetroactively();
      if (result.error) {
        toast.error(result.error);
      } else if (result.data) {
        // Report both halves. The run removes stale New Customer labels as well
        // as applying matches, and a message about applications alone hid that.
        const expired = result.expiredNewCustomer ?? 0;
        toast.success(
          expired > 0
            ? `Applied labels to ${result.data.length} customers, and removed New Customer from ${expired}`
            : `Applied labels to ${result.data.length} customers`
        );
      }
    } catch {
      toast.error('Failed to apply labels retroactively');
    } finally {
      setApplyingRetroactively(false);
    }
  }

  function openEditForm(label: CustomerLabel) {
    if (!canManage) {
      toast.error('You do not have permission to edit customer labels.');
      return;
    }

    setEditingLabel(label);
    setFormData({
      name: label.name,
      description: label.description || '',
      color: label.color,
      icon: label.icon || 'star',
      auto_apply_rules: label.auto_apply_rules || {},
    });
    setShowForm(true);
  }

  const canManageUI = canManage;

  return (
    <PageLayout
      {...CUSTOMER_LABELS_LAYOUT}
      headerActions={
        canManageUI && (
          <>
            <Button
              size="sm"
              variant="secondary"
              onClick={() => setRetroactiveConfirm(true)}
              icon={<Icon name="sparkles" size={16} />}
              loading={applyingRetroactively}
            >
              Apply Retroactively
            </Button>
            <Button
              size="sm"
              variant="primary"
              onClick={() => setShowForm(true)}
              icon={<Icon name="plus" size={16} />}
            >
              New Label
            </Button>
          </>
        )
      }
    >
      {!canManageUI && (
        <Alert tone="info" title="Read-only access">
          You can view customer labels but need the customers:manage permission to create, edit, or delete them.
        </Alert>
      )}

      {/* A reload after a change keeps the cards on screen; only a reload with nothing to show yet spins. */}
      {loading && labels.length === 0 ? (
        <PageLoading inline label="Loading customer labels" />
      ) : loadError && labels.length === 0 ? (
        <Alert tone="danger" title="Could not load customer labels">{loadError}</Alert>
      ) : labels.length === 0 ? (
        <Card>
          <Empty
            size="sm"
            icon={<Icon name="tag" size={48} />}
            title="No customer labels yet"
            description="Create labels to segment and target your customers more effectively."
            action={
              canManageUI ? (
                <Button variant="primary" onClick={() => setShowForm(true)} icon={<Icon name="plus" size={16} />}>
                  New Label
                </Button>
              ) : undefined
            }
          />
        </Card>
      ) : (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {labels.map((label) => (
            <Card key={label.id} padding="sm">
              <div className="flex items-start justify-between">
                <div>
                  <div className="flex items-center space-x-2">
                    <span
                      className="h-8 w-8 flex items-center justify-center rounded-full text-primary-fg"
                      style={{ backgroundColor: label.color }}
                    >
                      <CustomerLabelIcon icon={label.icon} size={16} />
                    </span>
                    <div>
                      <p className="text-sm font-medium text-text">{label.name}</p>
                      {label.description && (
                        <p className="text-xs text-text-muted">{label.description}</p>
                      )}
                    </div>
                  </div>
                </div>
                {canManageUI && (
                  <div className="flex items-center space-x-1">
                    <IconButton
                      variant="secondary"
                      size="sm"
                      icon={<Icon name="edit" size={16} />}
                      label={`Edit ${label.name}`}
                      onClick={() => openEditForm(label)}
                    />
                    <IconButton
                      variant="danger"
                      size="sm"
                      icon={<Icon name="trash" size={16} />}
                      label={`Delete ${label.name}`}
                      onClick={() => setDeleteConfirm(label)}
                    />
                  </div>
                )}
              </div>
            </Card>
          ))}
        </div>
      )}

      {showForm && (
        <Modal
          open={showForm}
          onClose={() => {
            if (!saving) resetForm();
          }}
          title={editingLabel ? 'Edit Label' : 'New Label'}
          footer={
            <>
              <Button type="button" variant="secondary" onClick={resetForm} disabled={saving}>
                Cancel
              </Button>
              <Button
                type="submit"
                form="customer-label-form"
                variant="primary"
                disabled={!canManageUI}
                loading={saving}
              >
                {editingLabel ? 'Save Changes' : 'Create Label'}
              </Button>
            </>
          }
        >
          <form id="customer-label-form" onSubmit={handleSubmit} className="space-y-4">
            <Input
              label="Name"
              required
              value={formData.name}
              onChange={(e) => setFormData({ ...formData, name: e.target.value })}
              disabled={!canManageUI}
            />
            <Textarea
              label="Description"
              value={formData.description}
              onChange={(e) => setFormData({ ...formData, description: e.target.value })}
              disabled={!canManageUI}
            />

            <Fieldset legend="Colour">
              <div className="grid grid-cols-4 gap-2">
                {PRESET_COLORS.map((color) => {
                  const selected = formData.color === color.value;
                  return (
                    <Button
                      key={color.value}
                      type="button"
                      variant="ghost"
                      aria-pressed={selected}
                      // The swatch is the saved colour itself (data, not a token), so it is set inline.
                      style={{ backgroundColor: color.value }}
                      className={cn('h-9 w-full', selected ? 'border-2 border-text-strong' : 'border-border')}
                      onClick={() => {
                        if (!canManageUI) {
                          toast.error('You do not have permission to update customer labels.');
                          return;
                        }
                        setFormData({ ...formData, color: color.value });
                      }}
                      disabled={!canManageUI}
                    >
                      {selected && <Icon name="check" size={16} className="text-primary-fg" />}
                      <span className="sr-only">{color.name}</span>
                    </Button>
                  );
                })}
              </div>
            </Fieldset>

            <Fieldset legend="Icon">
              <div className="grid grid-cols-3 gap-2">
                {PRESET_ICONS.map((icon) => {
                  const selected = formData.icon === icon.value;
                  return (
                    <Button
                      key={icon.value}
                      type="button"
                      variant="secondary"
                      aria-pressed={selected}
                      className={cn('h-10 w-full', selected && 'border-primary bg-primary-soft text-primary-soft-fg')}
                      icon={<Icon name={icon.icon} size={16} />}
                      onClick={() => {
                        if (!canManageUI) {
                          toast.error('You do not have permission to update customer labels.');
                          return;
                        }
                        setFormData({ ...formData, icon: icon.value });
                      }}
                      disabled={!canManageUI}
                    >
                      {icon.name}
                    </Button>
                  );
                })}
              </div>
            </Fieldset>
          </form>
        </Modal>
      )}

      {deleteConfirm && (
        <ConfirmDialog
          open
          title="Delete Label"
          message={`Delete "${deleteConfirm.name}"? It comes off every customer who has it. This cannot be undone.`}
          confirmLabel="Delete"
          tone="danger"
          onClose={() => setDeleteConfirm(null)}
          onConfirm={() => void handleDelete(deleteConfirm)}
        />
      )}

      {retroactiveConfirm && (
        <ConfirmDialog
          open
          title="Apply Labels Retroactively"
          message="This scans customer activity and applies labels where the rules match. It also removes the New Customer label from anyone who is no longer new, so some customers will lose that label. Continue?"
          confirmLabel="Apply and Tidy Labels"
          tone="primary"
          onClose={() => setRetroactiveConfirm(false)}
          onConfirm={() => void handleApplyRetroactively()}
        />
      )}
    </PageLayout>
  );
}
