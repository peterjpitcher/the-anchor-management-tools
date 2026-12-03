/** A made-up supplier order for the till purchase order email tests. Nothing here is real. */
export const FIXTURE_KEY = '5b1d3f0e-2c4a-4e8b-9d6a-7f3c1a2b4c5d'

export function tillPurchaseOrderBody(overrides: Record<string, unknown> = {}): Record<string, any> {
  return {
    idempotency_key: FIXTURE_KEY,
    mode: 'live',
    to: ['orders@brewery.example.test', 'Depot@Brewery.example.test'],
    cc: ['accounts@brewery.example.test'],
    order: {
      number: 42,
      reference: 'Weekend top up',
      supplier_name: 'Example Brewery & Sons',
      account_number: 'ACC-0001',
      expected_date: '2026-12-03',
      message: 'Please deliver to the back door.\nThank you.',
      lines: [
        { name: 'Example Bitter 11g', supplier_code: 'EB11', pack: 'Cask 11 gallon', quantity: 2, cost_per_pack_pence: 10550, line_total_pence: 21100 },
        { name: 'Sample Lager', supplier_code: null, pack: 'Keg 50 litre', quantity: 1, cost_per_pack_pence: 15025, line_total_pence: 15025 },
        { name: 'Made-up Cola', supplier_code: 'MC24', pack: 'Case of 24', quantity: 3, cost_per_pack_pence: 1850, line_total_pence: 5550 },
      ],
      total_pence: 41675,
    },
    ...overrides,
  }
}
