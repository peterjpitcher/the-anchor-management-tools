import { describe, it, expect, vi, beforeEach } from 'vitest';
import { CashingUpService } from '@/services/cashing-up.service';
import { normalizeCashCountInput, normalizeCashCountInputs } from '@/lib/cashing-up/cash-counts';
import { CHART_SERIES } from '@/lib/brand/palette';
import { SupabaseClient } from '@supabase/supabase-js';

// Mock Supabase Client
const mockSelect = vi.fn();
const mockInsert = vi.fn();
const mockUpdate = vi.fn();
const mockDelete = vi.fn();
const mockEq = vi.fn();
const mockSingle = vi.fn();
const mockMaybeSingle = vi.fn();
const mockSelectFromEq = vi.fn();
const mockRpc = vi.fn();

const mockSupabase = {
  from: vi.fn(() => ({
    select: mockSelect,
    insert: mockInsert,
    update: mockUpdate,
    delete: mockDelete,
  })),
  rpc: mockRpc,
} as unknown as SupabaseClient;

// Chain mocks
mockSelect.mockReturnValue({ eq: mockEq });
mockInsert.mockReturnValue({ select: vi.fn(() => ({ single: mockSingle })) });
mockUpdate.mockReturnValue({ eq: mockEq });
mockDelete.mockReturnValue({ eq: mockEq });
mockSelectFromEq.mockReturnValue({ single: mockSingle, maybeSingle: mockMaybeSingle });
mockEq.mockReturnValue({ 
  single: mockSingle, 
  maybeSingle: mockMaybeSingle,
  eq: mockEq,
  is: mockEq,
  select: mockSelectFromEq
});

describe('CashingUpService', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSelect.mockReset();
    mockInsert.mockReset();
    mockUpdate.mockReset();
    mockDelete.mockReset();
    mockEq.mockReset();
    mockSingle.mockReset();
    mockMaybeSingle.mockReset();
    mockSelectFromEq.mockReset();
    mockRpc.mockReset();
    
    // Default chain setup
    (mockSupabase as any).from = vi.fn().mockReturnValue({
        select: mockSelect,
        insert: mockInsert,
        update: mockUpdate,
        delete: mockDelete,
    });
    (mockSupabase as any).rpc = mockRpc;
    
    mockSelect.mockReturnValue({ eq: mockEq });
    mockEq.mockReturnValue({ 
        single: mockSingle, 
        maybeSingle: mockMaybeSingle,
        eq: mockEq,
        is: mockEq, // Handle chained .eq().is()
        select: mockSelectFromEq
    });
    mockInsert.mockReturnValue({ select: vi.fn(() => ({ single: mockSingle })) });
    mockUpdate.mockReturnValue({ eq: mockEq });
    mockDelete.mockReturnValue({ eq: mockEq });
    mockSelectFromEq.mockReturnValue({ single: mockSingle, maybeSingle: mockMaybeSingle });
    mockRpc.mockResolvedValue({ data: 'new-session-id', error: null });
  });

  it('should calculate totals correctly on upsert', async () => {
    const userId = 'user-123';
    const dto = {
      siteId: 'site-1',
      sessionDate: '2025-01-01',
      status: 'draft' as const,
      notes: 'Test',
      paymentBreakdowns: [
        { paymentTypeCode: 'CASH', paymentTypeLabel: 'Cash', expectedAmount: 100, countedAmount: 90 }, // -10
        { paymentTypeCode: 'CARD', paymentTypeLabel: 'Card', expectedAmount: 200, countedAmount: 200 }, // 0
      ],
      cashCounts: [],
    };

    // Mock getSession return
    const mockSession = {
        id: 'new-session-id',
        total_expected_amount: 300,
        total_counted_amount: 290,
        total_variance_amount: -10
    };
    mockSingle.mockResolvedValueOnce({ data: mockSession }); // for getSession

    await CashingUpService.upsertSession(mockSupabase, dto, userId);

    expect(mockRpc).toHaveBeenCalledWith('upsert_cashup_session_atomic', expect.objectContaining({
      p_payment_breakdowns: expect.arrayContaining([
        expect.objectContaining({ payment_type_code: 'CASH', expected_amount: 100, counted_amount: 90, variance_amount: -10 }),
        expect.objectContaining({ payment_type_code: 'CARD', expected_amount: 200, counted_amount: 200, variance_amount: 0 }),
      ]),
      p_status: 'draft',
    }));
  });

  it('should persist denomination total values as exact derived counts', async () => {
    const userId = 'user-123';
    const dto = {
      siteId: 'site-1',
      sessionDate: '2025-01-01',
      status: 'draft' as const,
      notes: 'Screenshot case',
      paymentBreakdowns: [
        { paymentTypeCode: 'CASH', paymentTypeLabel: 'Cash', expectedAmount: 0, countedAmount: 51.8 },
      ],
      cashCounts: [
        { denomination: 20, totalAmount: 40 },
        { denomination: 10, totalAmount: 10 },
        { denomination: 1, totalAmount: 1 },
        { denomination: 0.2, totalAmount: 0.2 },
        { denomination: 0.1, totalAmount: 0.1 },
        { denomination: 0.05, totalAmount: 0.5 },
      ],
    };

    mockSingle.mockResolvedValueOnce({ data: { id: 'new-session-id' } });

    await CashingUpService.upsertSession(mockSupabase, dto, userId);

    const rpcPayload = mockRpc.mock.calls[0]?.[1]
    expect(rpcPayload.p_cash_counts).toEqual(expect.arrayContaining([
      expect.objectContaining({ denomination: 20, quantity: 2, total_amount: 40 }),
      expect.objectContaining({ denomination: 10, quantity: 1, total_amount: 10 }),
      expect.objectContaining({ denomination: 1, quantity: 1, total_amount: 1 }),
      expect.objectContaining({ denomination: 0.2, quantity: 1, total_amount: 0.2 }),
      expect.objectContaining({ denomination: 0.1, quantity: 1, total_amount: 0.1 }),
      expect.objectContaining({ denomination: 0.05, quantity: 10, total_amount: 0.5 }),
    ]));
  });

  it('should persist drinks, food, and other sales split rows', async () => {
    const userId = 'user-123';
    const dto = {
      siteId: 'site-1',
      sessionDate: '2025-01-01',
      status: 'draft' as const,
      notes: 'Sales split',
      paymentBreakdowns: [
        { paymentTypeCode: 'CASH', paymentTypeLabel: 'Cash', expectedAmount: 0, countedAmount: 100 },
      ],
      cashCounts: [],
      salesBreakdowns: [
        { salesCategory: 'drinks_sales' as const, amount: 70 },
        { salesCategory: 'food_sales' as const, amount: 20 },
        { salesCategory: 'other_sales' as const, amount: 10 },
      ],
    };

    mockSingle.mockResolvedValueOnce({ data: { id: 'new-session-id' } });

    await CashingUpService.upsertSession(mockSupabase, dto, userId);

    const rpcPayload = mockRpc.mock.calls[0]?.[1]
    expect(rpcPayload.p_sales_breakdowns).toEqual([
      expect.objectContaining({ sales_category: 'drinks_sales', amount: 70 }),
      expect.objectContaining({ sales_category: 'food_sales', amount: 20 }),
      expect.objectContaining({ sales_category: 'other_sales', amount: 10 }),
    ]);
  });

  it('should throw error if session already exists for site/date', async () => {
    const userId = 'user-123';
    const dto = {
      siteId: 'site-1',
      sessionDate: '2025-01-01',
      paymentBreakdowns: [],
      cashCounts: []
    };

    mockRpc.mockResolvedValueOnce({ data: null, error: new Error('already exists') });

    await expect(CashingUpService.upsertSession(mockSupabase, dto, userId))
      .rejects.toThrow('already exists');
  });

  it('should move draft sessions to submitted on submitSession', async () => {
    mockSingle.mockResolvedValueOnce({
      data: {
        id: 'session-1',
        total_counted_amount: 0,
        cashup_sales_breakdowns: [],
      },
      error: null,
    });
    mockMaybeSingle.mockResolvedValueOnce({ data: { id: 'session-1' }, error: null });
    mockSingle.mockResolvedValueOnce({ data: { id: 'session-1', status: 'submitted' }, error: null });

    await CashingUpService.submitSession(mockSupabase, 'session-1', 'user-1');

    expect(mockUpdate).toHaveBeenCalledWith(expect.objectContaining({
      status: 'submitted',
      approved_by_user_id: null
    }));
  });

  it('should reject submitSession when session is not draft', async () => {
    mockSingle.mockResolvedValueOnce({
      data: {
        id: 'session-1',
        total_counted_amount: 0,
        cashup_sales_breakdowns: [],
      },
      error: null,
    });
    mockMaybeSingle.mockResolvedValueOnce({ data: null, error: null });

    await expect(
      CashingUpService.submitSession(mockSupabase, 'session-1', 'user-1')
    ).rejects.toThrow('not in draft status');
  });

  it('should submitSession without validating the saved sales split total', async () => {
    mockMaybeSingle.mockResolvedValueOnce({ data: { id: 'session-1' }, error: null });
    mockSingle.mockResolvedValueOnce({ data: { id: 'session-1', status: 'submitted' }, error: null });

    await expect(
      CashingUpService.submitSession(mockSupabase, 'session-1', 'user-1')
    ).resolves.toEqual(expect.objectContaining({ id: 'session-1' }));

    expect(mockUpdate).toHaveBeenCalledWith(expect.objectContaining({
      status: 'submitted',
      approved_by_user_id: null,
    }));
  });

  it('should reject approveSession when session is not submitted', async () => {
    mockSingle.mockResolvedValueOnce({
      data: {
        id: 'session-1',
        total_counted_amount: 0,
        cashup_sales_breakdowns: [],
      },
      error: null,
    });
    mockMaybeSingle.mockResolvedValueOnce({ data: null, error: null });

    await expect(
      CashingUpService.approveSession(mockSupabase, 'session-1', 'user-1')
    ).rejects.toThrow('not in submitted status');
  });

  it('should reject upsertSession update when target session no longer exists', async () => {
    const userId = 'user-123';
    const dto = {
      siteId: 'site-1',
      sessionDate: '2025-01-01',
      paymentBreakdowns: [],
      cashCounts: []
    };

    mockRpc.mockResolvedValueOnce({ data: null, error: new Error('Session not found') });

    await expect(
      CashingUpService.upsertSession(mockSupabase, dto, userId, 'session-1')
    ).rejects.toThrow('Session not found');
  });

  it('should reject lockSession when session is missing', async () => {
    mockSingle.mockResolvedValueOnce({
      data: {
        id: 'session-1',
        total_counted_amount: 0,
        cashup_sales_breakdowns: [],
      },
      error: null,
    });
    mockMaybeSingle.mockResolvedValueOnce({ data: null, error: null });

    await expect(
      CashingUpService.lockSession(mockSupabase, 'session-1', 'user-1')
    ).rejects.toThrow('Session not found');
  });

  it('should reject unlockSession when session is not locked', async () => {
    mockMaybeSingle.mockResolvedValueOnce({ data: null, error: null });

    await expect(
      CashingUpService.unlockSession(mockSupabase, 'session-1', 'user-1')
    ).rejects.toThrow('Session not found or not locked');
  });
});

describe('CashingUpService.getWeeklyData', () => {
  function createWeeklyQuery(response: { data: unknown[]; error: null }, terminalMethod: 'lte' | 'order') {
    const chain: Record<string, ReturnType<typeof vi.fn>> = {};
    chain.select = vi.fn(() => chain);
    chain.eq = vi.fn(() => chain);
    chain.is = vi.fn(() => chain);
    chain.gte = vi.fn(() => chain);
    chain.lte = vi.fn(() => (terminalMethod === 'lte' ? response : chain));
    chain.order = vi.fn(() => (terminalMethod === 'order' ? response : chain));
    return chain;
  }

  it('enriches weekly rows with cash and non-cash payment totals', async () => {
    const queries = {
      cashup_weekly_view: createWeeklyQuery({
        data: [
          {
            site_id: 'site-1',
            week_start_date: '2026-05-18',
            session_date: '2026-05-23',
            status: 'submitted',
            total_expected_amount: 1842.33,
            total_counted_amount: 1828.43,
            total_variance_amount: 999,
          },
        ],
        error: null,
      }, 'order'),
      cashup_targets: createWeeklyQuery({ data: [], error: null }, 'order'),
      cashup_payment_breakdowns: createWeeklyQuery({
        data: [
          { payment_type_code: 'CASH', counted_amount: 154.2, cashup_sessions: { session_date: '2026-05-23' } },
          { payment_type_code: 'CARD', counted_amount: 1600, cashup_sessions: { session_date: '2026-05-23' } },
          { payment_type_code: 'STRIPE', counted_amount: 74.23, cashup_sessions: { session_date: '2026-05-23' } },
        ],
        error: null,
      }, 'lte'),
    };
    const supabase = {
      from: vi.fn((table: keyof typeof queries) => queries[table]),
    } as unknown as SupabaseClient;

    const rows = await CashingUpService.getWeeklyData(supabase, 'site-1', '2026-05-18');

    expect((supabase.from as unknown as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith('cashup_payment_breakdowns');
    expect(rows[0]).toEqual(expect.objectContaining({
      cash_counted_amount: 154.2,
      card_counted_amount: 1600,
      stripe_counted_amount: 74.23,
      non_cash_counted_amount: 1674.23,
      total_counted_amount: 1828.43,
      total_variance_amount: -13.9,
    }));
  });
});

describe('CashingUpService.getWeeklyData: a day the till sent', () => {
  function query(response: { data: unknown[]; error: null }, terminalMethod: 'lte' | 'order') {
    const chain: Record<string, ReturnType<typeof vi.fn>> = {};
    chain.select = vi.fn(() => chain);
    chain.eq = vi.fn(() => chain);
    chain.is = vi.fn(() => chain);
    chain.gte = vi.fn(() => chain);
    chain.lte = vi.fn(() => (terminalMethod === 'lte' ? response : chain));
    chain.order = vi.fn(() => (terminalMethod === 'order' ? response : chain));
    return chain;
  }

  it('counts the till ONLINE row (phone payments) as Stripe, so cash plus non-cash equals the total', async () => {
    const queries = {
      cashup_weekly_view: query({
        data: [{ site_id: 'site-1', week_start_date: '2027-01-04', session_date: '2027-01-08', status: 'submitted', total_expected_amount: 500, total_counted_amount: 500 }],
        error: null,
      }, 'order'),
      cashup_targets: query({ data: [], error: null }, 'order'),
      cashup_payment_breakdowns: query({
        data: [
          { payment_type_code: 'CASH', counted_amount: 100, cashup_sessions: { session_date: '2027-01-08' } },
          { payment_type_code: 'CARD', counted_amount: 350, cashup_sessions: { session_date: '2027-01-08' } },
          { payment_type_code: 'ONLINE', counted_amount: 50, cashup_sessions: { session_date: '2027-01-08' } },
        ],
        error: null,
      }, 'lte'),
    };
    const supabase = { from: vi.fn((table: keyof typeof queries) => queries[table]) } as unknown as SupabaseClient;

    const rows = await CashingUpService.getWeeklyData(supabase, 'site-1', '2027-01-04');

    expect(rows[0]).toEqual(expect.objectContaining({ stripe_counted_amount: 50, non_cash_counted_amount: 400 }));
    expect(rows[0].cash_counted_amount + rows[0].non_cash_counted_amount).toBe(rows[0].total_counted_amount);
  });
});

describe('CashingUpService.getWeeklyReportData', () => {
  function createWeeklyReportQuery(response: { data: unknown[]; error: null }, terminalMethod: 'order') {
    const chain: Record<string, ReturnType<typeof vi.fn>> = {};
    chain.select = vi.fn(() => chain);
    chain.eq = vi.fn(() => chain);
    chain.is = vi.fn(() => chain);
    chain.gte = vi.fn(() => chain);
    chain.lte = vi.fn(() => chain);
    chain.in = vi.fn(() => chain);
    chain.order = vi.fn(() => (terminalMethod === 'order' ? response : chain));
    return chain;
  }

  it('builds weekly PDF rows with derived totals, target accumulation, and cash counts', async () => {
    const queries = {
      cashup_sessions: createWeeklyReportQuery({
        data: [
          {
            session_date: '2026-05-23',
            status: 'submitted',
            notes: 'Saturday note',
            total_expected_amount: 1842.33,
            total_counted_amount: 1828.43,
            total_variance_amount: 999,
            cashup_payment_breakdowns: [
              { payment_type_code: 'CASH', expected_amount: 168.1, counted_amount: 154.2, variance_amount: -13.9 },
              { payment_type_code: 'CARD', expected_amount: 1674.23, counted_amount: 1674.23, variance_amount: 0 },
              { payment_type_code: 'STRIPE', expected_amount: 0, counted_amount: 0, variance_amount: 0 },
              // A till-sent day's phone payments count as Stripe in the weekly print.
              { payment_type_code: 'ONLINE', expected_amount: 12.5, counted_amount: 12.5, variance_amount: 0 },
            ],
            cashup_cash_counts: [
              { denomination: 20, quantity: 4, total_amount: 80 },
              { denomination: 10, quantity: 7, total_amount: 70 },
            ],
          },
        ],
        error: null,
      }, 'order'),
      cashup_targets: createWeeklyReportQuery({
        data: [
          { day_of_week: 6, target_amount: 1400, effective_from: '2026-01-01' },
        ],
        error: null,
      }, 'order'),
    };
    const supabase = {
      from: vi.fn((table: keyof typeof queries) => queries[table]),
    } as unknown as SupabaseClient;

    const rows = await CashingUpService.getWeeklyReportData(supabase, 'site-1', '2026-05-18');
    const saturday = rows.find((row) => row.date === '2026-05-23');

    expect(saturday).toEqual(expect.objectContaining({
      status: 'submitted',
      notes: 'Saturday note',
      cash_expected: 168.1,
      cash_actual: 154.2,
      card_expected: 1674.23,
      card_actual: 1674.23,
      stripe_actual: 12.5,
      total_expected: 1842.33,
      total_actual: 1828.43,
      total_variance: -13.9,
      daily_target: 1400,
      accumulated_target: 1400,
      accumulated_revenue: 1828.43,
    }));
    expect(saturday?.cash_counts).toEqual([
      { denomination: 20, total: 80 },
      { denomination: 10, total: 70 },
    ]);
  });
});

describe('CashingUpService.getDashboardData sites', () => {
  function chainResolving(response: { data: unknown[]; error: null }) {
    const chain: Record<string, unknown> = {};
    for (const method of ['select', 'is', 'eq', 'gte', 'lte', 'order']) {
      chain[method] = vi.fn(() => chain);
    }
    chain.then = (resolve: (value: unknown) => void) => resolve(response);
    return chain;
  }

  function dashboardClient() {
    const tables: Record<string, ReturnType<typeof chainResolving>> = {
      cashup_sessions: chainResolving({
        data: [{
          session_date: '2026-01-02',
          site_id: 'site-1',
          status: 'approved',
          notes: null,
          total_counted_amount: 300,
          total_variance_amount: 0,
          cashup_payment_breakdowns: [],
        }],
        error: null,
      }),
      cashup_targets: chainResolving({ data: [], error: null }),
      sites: chainResolving({ data: [{ id: 'site-1', name: 'Read Here' }], error: null }),
    };
    const from = vi.fn((table: string) => tables[table]);
    return { supabase: { from } as unknown as SupabaseClient, from };
  }

  it('uses the sites it is given and does not read them again', async () => {
    const { supabase, from } = dashboardClient();

    const data = await CashingUpService.getDashboardData(
      supabase, 'site-1', '2026-01-01', '2026-12-31', [{ id: 'site-1', name: 'The Anchor' }],
    );

    expect(from).not.toHaveBeenCalledWith('sites');
    expect(data.tables.variance[0].siteName).toBe('The Anchor');
  });

  it('reads the sites itself when none are given', async () => {
    const { supabase, from } = dashboardClient();

    const data = await CashingUpService.getDashboardData(supabase, 'site-1', '2026-01-01', '2026-12-31');

    expect(from).toHaveBeenCalledWith('sites');
    expect(data.tables.variance[0].siteName).toBe('Read Here');
  });
});

describe('CashingUpService.getInsightsData', () => {
  // The two breakdown reads page past the 1,000-row cap, so they end at
  // .order().range() and serve the requested slice; the rest end at their last filter.
  function createInsightsQuery(response: { data: unknown[]; error: null }, terminalMethod: 'lte' | 'order' | 'range') {
    const chain: Record<string, ReturnType<typeof vi.fn>> = {};
    chain.select = vi.fn(() => chain);
    chain.eq = vi.fn(() => chain);
    chain.is = vi.fn(() => chain);
    chain.gte = vi.fn(() => chain);
    chain.lte = vi.fn(() => (terminalMethod === 'lte' ? response : chain));
    chain.order = vi.fn(() => (terminalMethod === 'order' ? response : chain));
    chain.range = vi.fn((from: number, to: number) => ({
      data: response.data.slice(from, to + 1),
      error: response.error,
    }));
    return chain;
  }

  it('aggregates drinks, food, and other sales mix for the selected period', async () => {
    const queries = {
      cashup_sessions: createInsightsQuery({
        data: [
          { session_date: '2026-01-02', total_counted_amount: 300, total_variance_amount: 0 },
        ],
        error: null,
      }, 'lte'),
      cashup_targets: createInsightsQuery({ data: [], error: null }, 'order'),
      cashup_payment_breakdowns: createInsightsQuery({
        data: [{ payment_type_label: 'Card', counted_amount: 300 }],
        error: null,
      }, 'range'),
      cashup_sales_breakdowns: createInsightsQuery({
        data: [
          { sales_category: 'drinks_sales', amount: 150, cashup_sessions: { session_date: '2026-01-02' } },
          { sales_category: 'food_sales', amount: 100, cashup_sessions: { session_date: '2026-01-02' } },
          { sales_category: 'other_sales', amount: 50, cashup_sessions: { session_date: '2026-01-02' } },
        ],
        error: null,
      }, 'range'),
      pnl_sales_imports: createInsightsQuery({ data: [], error: null }, 'lte'),
    };
    const supabase = {
      from: vi.fn((table: keyof typeof queries) => queries[table]),
    } as unknown as SupabaseClient;

    const data = await CashingUpService.getInsightsData(supabase, 'site-1', 2026);

    expect((supabase.from as unknown as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith('cashup_sales_breakdowns');
    // Takings already leave out voided cash-ups, so both mixes must too, or the
    // cards on the same page disagree.
    expect(queries.cashup_payment_breakdowns.is).toHaveBeenCalledWith('cashup_sessions.voided_at', null);
    expect(queries.cashup_sales_breakdowns.is).toHaveBeenCalledWith('cashup_sessions.voided_at', null);
    expect(data.salesMix.map(({ label, value, color }) => ({ label, value, color }))).toEqual([
      { label: 'Drinks', value: 150, color: CHART_SERIES[1] },
      { label: 'Food', value: 100, color: CHART_SERIES[0] },
      { label: 'Other', value: 50, color: CHART_SERIES[2] },
    ]);
    expect(data.salesMix[0].percentage).toBeCloseTo(50);
    expect(data.salesMix[1].percentage).toBeCloseTo(33.333);
    expect(data.salesMix[2].percentage).toBeCloseTo(16.667);
    expect(data.salesMixMonthly[0]).toEqual(expect.objectContaining({
      monthLabel: 'Jan',
      drinksSales: 150,
      foodSales: 100,
      otherSales: 50,
      totalSales: 300,
    }));
  });

  it('builds the sales mix from the gross cash-up split only and never reads the net till import', async () => {
    const queries = {
      cashup_sessions: createInsightsQuery({
        data: [
          { session_date: '2026-05-25', total_counted_amount: 110, total_variance_amount: 0 },
          { session_date: '2026-06-01', total_counted_amount: 240, total_variance_amount: 0 },
        ],
        error: null,
      }, 'lte'),
      cashup_targets: createInsightsQuery({ data: [], error: null }, 'order'),
      cashup_payment_breakdowns: createInsightsQuery({ data: [], error: null }, 'range'),
      cashup_sales_breakdowns: createInsightsQuery({
        data: [
          { sales_category: 'drinks_sales', amount: 90, cashup_sessions: { session_date: '2026-05-25' } },
          { sales_category: 'food_sales', amount: 20, cashup_sessions: { session_date: '2026-05-25' } },
          { sales_category: 'drinks_sales', amount: 200, cashup_sessions: { session_date: '2026-06-01' } },
          { sales_category: 'food_sales', amount: 40, cashup_sessions: { session_date: '2026-06-01' } },
        ],
        error: null,
      }, 'range'),
    };
    const supabase = {
      from: vi.fn((table: keyof typeof queries) => queries[table]),
    } as unknown as SupabaseClient;

    const data = await CashingUpService.getInsightsData(supabase, 'site-1', 2026);

    expect((supabase.from as unknown as ReturnType<typeof vi.fn>)).not.toHaveBeenCalledWith('pnl_sales_imports');
    expect(data.salesMix.map(({ label, value }) => ({ label, value }))).toEqual([
      { label: 'Drinks', value: 290 },
      { label: 'Food', value: 60 },
      { label: 'Other', value: 0 },
    ]);
    expect(data.salesMixMonthly[4]).toEqual(expect.objectContaining({
      monthLabel: 'May',
      drinksSales: 90,
      foodSales: 20,
      otherSales: 0,
    }));
    expect(data.salesMixMonthly[5]).toEqual(expect.objectContaining({
      monthLabel: 'Jun',
      drinksSales: 200,
      foodSales: 40,
      otherSales: 0,
    }));
  });
});

describe('CashingUpService.getYearlyComparison', () => {
  type Row = Record<string, unknown>;

  // Both reads end at .order().range() and serve the requested slice.
  function pagedQuery(rows: Row[]) {
    const chain: Record<string, ReturnType<typeof vi.fn>> = {};
    chain.select = vi.fn(() => chain);
    chain.eq = vi.fn(() => chain);
    chain.is = vi.fn(() => chain);
    chain.order = vi.fn(() => chain);
    chain.range = vi.fn((from: number, to: number) => ({ data: rows.slice(from, to + 1), error: null }));
    return chain;
  }

  function build(sessions: Row[], splits: Row[]) {
    const queries = {
      cashup_sessions: pagedQuery(sessions),
      cashup_sales_breakdowns: pagedQuery(splits),
    };
    const from = vi.fn((table: keyof typeof queries) => queries[table]);
    return { supabase: { from } as unknown as SupabaseClient, queries, from };
  }

  const split = (date: string, category: string, amount: number): Row => ({
    sales_category: category,
    amount,
    cashup_sessions: { session_date: date },
  });

  it('totals each year in full and in the same-dates window, cut off at the latest cash-up', async () => {
    const { supabase } = build(
      [
        { session_date: '2025-03-01', total_counted_amount: 100 },
        { session_date: '2025-03-02', total_counted_amount: 50 },
        // After the 2026 cut-off (2 March), so only in the 2025 full year.
        { session_date: '2025-09-10', total_counted_amount: 200 },
        { session_date: '2026-01-05', total_counted_amount: 80 },
        { session_date: '2026-03-02', total_counted_amount: 120 },
      ],
      [
        split('2025-03-01', 'drinks_sales', 70),
        split('2025-03-01', 'food_sales', 30),
        split('2025-09-10', 'drinks_sales', 150),
        split('2025-09-10', 'food_sales', 50),
        split('2026-01-05', 'drinks_sales', 60),
        split('2026-01-05', 'other_sales', 20),
        split('2026-03-02', 'food_sales', 120),
      ],
    );

    const result = await CashingUpService.getYearlyComparison(supabase, 'site-1', '2026-03-03');

    expect(result.lastSessionDate).toBe('2026-03-02');
    expect(result.currentYear).toBe(2026);
    expect(result.years.map((y) => y.year)).toEqual([2025, 2026]);

    const y2025 = result.years[0];
    expect(y2025.fullYear).toEqual(expect.objectContaining({
      takings: 350, drinks: 220, food: 80, other: 0, sessionDays: 3, periodStart: '2025-01-01', periodEnd: '2025-12-31',
    }));
    expect(y2025.fullYear.avgDaily).toBeCloseTo(116.67, 2);
    // 2025-03-02 has no split rows, so its 50 is unsplit; the other days are split.
    expect(y2025.fullYear.unsplit).toBe(50);
    expect(y2025.sameDates).toEqual(expect.objectContaining({
      takings: 150, drinks: 70, food: 30, unsplit: 50, sessionDays: 2, periodStart: '2025-01-01', periodEnd: '2025-03-02',
    }));

    const y2026 = result.years[1];
    expect(y2026.fullYear).toEqual(expect.objectContaining({ takings: 200, drinks: 60, food: 120, other: 20, unsplit: 0, sessionDays: 2 }));
    expect(y2026.sameDates).toEqual(expect.objectContaining({ takings: 200, periodEnd: '2026-03-02' }));
  });

  it('treats a 29 February cut-off by month and day, so a leap day falls outside other years windows', async () => {
    const { supabase } = build(
      [
        { session_date: '2023-03-01', total_counted_amount: 10 },
        { session_date: '2024-02-29', total_counted_amount: 20 },
        { session_date: '2024-03-01', total_counted_amount: 40 },
        { session_date: '2028-02-29', total_counted_amount: 30 },
      ],
      [],
    );

    const result = await CashingUpService.getYearlyComparison(supabase, 'site-1', '2028-03-05');

    expect(result.lastSessionDate).toBe('2028-02-29');
    const byYear = Object.fromEntries(result.years.map((y) => [y.year, y]));
    // 02-29 cut-off: 2024-02-29 is inside, 03-01 is outside; 2023 has no 29 February and nothing before March.
    expect(byYear[2024].sameDates.takings).toBe(20);
    expect(byYear[2023].sameDates.takings).toBe(0);
    expect(byYear[2028].sameDates.takings).toBe(30);
    expect(byYear[2024].fullYear.takings).toBe(60);
    // Years with no cash-ups at all still appear, as zero.
    expect(byYear[2026].fullYear).toEqual(expect.objectContaining({ takings: 0, sessionDays: 0, avgDaily: 0 }));
    // With no split rows anywhere, all takings are unsplit.
    expect(byYear[2024].fullYear.unsplit).toBe(60);
  });

  it('keeps negative split rows and reads only non-voided sessions for this site, without the net till import', async () => {
    const { supabase, queries, from } = build(
      [{ session_date: '2026-02-01', total_counted_amount: 100 }],
      [split('2026-02-01', 'drinks_sales', 130), split('2026-02-01', 'food_sales', -30)],
    );

    const result = await CashingUpService.getYearlyComparison(supabase, 'site-1', '2026-02-02');

    expect(result.years[0].fullYear).toEqual(expect.objectContaining({ drinks: 130, food: -30, unsplit: 0 }));
    expect(queries.cashup_sessions.is).toHaveBeenCalledWith('voided_at', null);
    expect(queries.cashup_sessions.eq).toHaveBeenCalledWith('site_id', 'site-1');
    expect(queries.cashup_sales_breakdowns.is).toHaveBeenCalledWith('cashup_sessions.voided_at', null);
    expect(queries.cashup_sales_breakdowns.eq).toHaveBeenCalledWith('cashup_sessions.site_id', 'site-1');
    expect(from).not.toHaveBeenCalledWith('pnl_sales_imports');
  });

  it('treats a day whose split rows are all zero as unsplit', async () => {
    const { supabase } = build(
      [
        { session_date: '2026-03-01', total_counted_amount: 100 },
        { session_date: '2026-03-02', total_counted_amount: 80 },
      ],
      [
        split('2026-03-01', 'drinks_sales', 0),
        split('2026-03-01', 'food_sales', 0),
        split('2026-03-01', 'other_sales', 0),
        split('2026-03-02', 'drinks_sales', 80),
        split('2026-03-02', 'food_sales', 0),
      ],
    );

    const result = await CashingUpService.getYearlyComparison(supabase, 'site-1', '2026-03-03');

    expect(result.years[0].fullYear).toEqual(expect.objectContaining({ takings: 180, drinks: 80, food: 0, unsplit: 100 }));
  });

  it('returns no years when there are no cash-ups', async () => {
    const { supabase } = build([], []);
    const result = await CashingUpService.getYearlyComparison(supabase, 'site-1', '2026-02-02');
    expect(result).toEqual({ years: [], lastSessionDate: null, currentYear: 2026 });
  });
});

describe('cash count normalization', () => {
  it('normalizes total-value inputs using pence-safe arithmetic', () => {
    expect(normalizeCashCountInputs([
      { denomination: 20, totalAmount: 40 },
      { denomination: 0.2, totalAmount: 0.2 },
      { denomination: 0.05, totalAmount: 0.5 },
    ])).toEqual([
      { denomination: 20, quantity: 2, totalAmount: 40 },
      { denomination: 0.2, quantity: 1, totalAmount: 0.2 },
      { denomination: 0.05, quantity: 10, totalAmount: 0.5 },
    ]);
  });

  it('rejects totals that are not exact multiples of the denomination', () => {
    expect(() => normalizeCashCountInput({ denomination: 0.2, totalAmount: 0.3 }))
      .toThrow('must be a multiple of £0.20');
  });

  it('rejects negative totals', () => {
    expect(() => normalizeCashCountInput({ denomination: 10, totalAmount: -10 }))
      .toThrow('cannot be negative');
  });
});
