import { describe, expect, it } from 'vitest'
import {
  buildEventChecklist,
  EVENT_CHECKLIST_DEFINITIONS,
  EVENT_CHECKLIST_EVENT_SELECT,
  getOutstandingTodos,
  isEventChecklistEnabled,
  type EventChecklistSwitches
} from './event-checklist'

const event = (switches: EventChecklistSwitches = {}) => ({
  id: 'event-1',
  name: 'Weekly night',
  date: '2027-01-07',
  ...switches
})

const off = { default_marketing_checklist_enabled: false }
const on = { default_marketing_checklist_enabled: true }

describe('marketing checklist opt-out', () => {
  it.each([
    ['nothing set', {}, true],
    ['no category', { marketing_checklist_enabled: null, category: null }, true],
    ['category on', { marketing_checklist_enabled: null, category: on }, true],
    ['category off', { marketing_checklist_enabled: null, category: off }, false],
    ['category off as an array', { category: [off] }, false],
    ['event off, category on', { marketing_checklist_enabled: false, category: on }, false],
    ['event on, category off', { marketing_checklist_enabled: true, category: off }, true],
    ['event off, no category', { marketing_checklist_enabled: false }, false]
  ])('%s', (_label, switches, enabled) => {
    expect(isEventChecklistEnabled(switches)).toBe(enabled)
    expect(buildEventChecklist(event(switches), [], '2027-01-05')).toHaveLength(
      enabled ? EVENT_CHECKLIST_DEFINITIONS.length : 0
    )
    expect(getOutstandingTodos(event(switches), [], '2027-01-05').length > 0).toBe(enabled)
  })

  it('leaves an existing event exactly as it was', () => {
    expect(
      buildEventChecklist(event({ marketing_checklist_enabled: null, category: on }), [], '2027-01-05')
    ).toEqual(buildEventChecklist(event(), [], '2027-01-05'))
  })

  it('selects both switches', () => {
    expect(EVENT_CHECKLIST_EVENT_SELECT).toContain('marketing_checklist_enabled')
    expect(EVENT_CHECKLIST_EVENT_SELECT).toContain('event_categories(default_marketing_checklist_enabled)')
  })
})
