/** What a rota day's money figure is, naming the system it came from when fed (SW-21). */
export function salesTargetLabel(source: string | undefined): string {
  if (source === 'newAppActual') return 'Actual (new app)'
  if (source === 'newApp') return 'Target (new app)'
  if (source === 'missing') return 'Takings and target (new app)'
  return source === 'actual' ? 'Actual' : 'Target'
}
