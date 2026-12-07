/**
 * The fixture cash-up of the till's contract (OJ-EPOS spec part 2 section 15.6). Every id and
 * figure is made up. The count rows sum to 60000, which less the float of 10000 is the CASH
 * counted figure of 50000; the three sales figures sum to 329660.
 */
export function tillCashupBody(): Record<string, unknown> {
  return {
    status: 'submitted',
    till_reference: 'c0de0000-0000-4000-8000-000000000006',
    close_no: 1,
    closed_by_employee_id: '5c1e0000-0000-4000-8000-000000000003',
    notes: 'Fixture note',
    float_pence: 10000,
    payment_breakdowns: [
      { payment_type_code: 'CASH', payment_type_label: 'Cash', expected_amount_pence: 50150, counted_amount_pence: 50000 },
      { payment_type_code: 'CARD', payment_type_label: 'Card', expected_amount_pence: 277510, counted_amount_pence: 277510 },
    ],
    cash_counts: [
      { denomination_pence: 5000, quantity: 0 },
      { denomination_pence: 2000, quantity: 12 },
      { denomination_pence: 1000, quantity: 18 },
      { denomination_pence: 500, quantity: 20 },
      { denomination_pence: 200, quantity: 15 },
      { denomination_pence: 100, quantity: 32 },
      { denomination_pence: 50, quantity: 20 },
      { denomination_pence: 20, quantity: 25 },
      { denomination_pence: 10, quantity: 20 },
      { denomination_pence: 5, quantity: 16 },
      { denomination_pence: 2, quantity: 5 },
      { denomination_pence: 1, quantity: 10 },
    ],
    sales_breakdowns: [
      { sales_category: 'drinks_sales', amount_pence: 233960 },
      { sales_category: 'food_sales', amount_pence: 94000 },
      { sales_category: 'other_sales', amount_pence: 1700 },
    ],
  }
}

export const FIXTURE_SITE_ID = 'ff000000-0000-4000-8000-000000000008'
export const FIXTURE_SESSION_ID = 'ee000000-0000-4000-8000-000000000007'
