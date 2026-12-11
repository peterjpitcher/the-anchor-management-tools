import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import RotaPublishStatus from '@/app/(authenticated)/rota/RotaPublishStatus';
import { publishRotaWeek } from '@/app/actions/rota';
import type { RotaWeek } from '@/app/actions/rota';

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock('@/app/actions/rota', () => ({ publishRotaWeek: vi.fn(async () => ({ success: true })) }));

const week = { id: 'w1', status: 'draft', published_at: null } as unknown as RotaWeek;
const shifts = [{ id: 's1', status: 'scheduled' }] as never[];
const warning = {
  employeeId: 'e1',
  code: 'break' as const,
  date: '2026-12-13',
  youngWorker: true,
  message: '6.5 hours with no 30-minute unpaid break recorded on the rota.',
  shiftIds: ['s1'],
};

function renderStatus(props: Partial<Parameters<typeof RotaPublishStatus>[0]> = {}) {
  render(<RotaPublishStatus week={week} shifts={shifts} publishedShifts={[]} canPublish {...props} />);
  fireEvent.click(screen.getByRole('button', { name: 'Publish' }));
}

describe('publishing with working hours warnings', () => {
  beforeEach(() => vi.mocked(publishRotaWeek).mockClear());

  it('publishes straight away when there is nothing to check', async () => {
    renderStatus();
    await waitFor(() => expect(publishRotaWeek).toHaveBeenCalledWith('w1'));
  });

  it('shows the warnings first and publishes only on "Publish anyway"', async () => {
    renderStatus({ workingTimeWarnings: [warning] });
    expect(await screen.findByText(warning.message)).toBeInTheDocument();
    expect(publishRotaWeek).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Publish anyway' }));
    await waitFor(() => expect(publishRotaWeek).toHaveBeenCalledWith('w1'));
  });

  it('says so when the checks could not run', async () => {
    renderStatus({ workingTimeCheckFailed: true });
    expect(await screen.findByText(/checks could not run/)).toBeInTheDocument();
    expect(publishRotaWeek).not.toHaveBeenCalled();
  });
});
