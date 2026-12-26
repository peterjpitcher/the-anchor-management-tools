// The till's checklist routes (owner, 26 December 2026): the shapes the till reads, the writes passed to
// the Checklists screen's own actions, and refusals as sentences. The key guard has its own test
// (tillFohRoute.test.ts), so it is replaced here. Every name is made up.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

const actions = vi.hoisted(() => ({
  getTodayChecklist: vi.fn(),
  getDueChecklistPrompts: vi.fn(),
  completeChecklistInstance: vi.fn(),
  skipChecklistInstance: vi.fn(),
  undoChecklistInstance: vi.fn(),
}))
vi.mock('@/app/actions/checklists', () => actions)
vi.mock('@/lib/till/foh-route', () => ({ tillFoh: (handler: unknown) => handler }))

import { GET } from '@/app/api/till/foh/checklists/route'
import { POST as complete } from '@/app/api/till/foh/checklists/complete/route'
import { POST as skip } from '@/app/api/till/foh/checklists/skip/route'
import { POST as undo } from '@/app/api/till/foh/checklists/undo/route'

const TASK = 'aaaaaaaa-0000-4000-8000-000000000001'
const PERSON = 'bbbbbbbb-0000-4000-8000-000000000001'

const task = (changes: object = {}) => ({
  id: TASK, title: 'Fixture task', instruction: null, slot: 'close', department: 'bar', requiresValue: false,
  valueUnit: null, valueMin: null, valueMax: null, dueAt: '2027-02-15T22:00:00Z', graceUntil: '2027-02-16T05:00:00Z',
  state: 'pending', locked: false, completedByEmployeeId: null, completedByName: null, completedAt: null, wasLate: false,
  valueRecorded: null, valueBreach: false, notes: null, skipReason: null, ...changes,
})
const day = (changes: object = {}) => ({
  data: {
    businessDate: '2027-02-15', businessDayStartHour: 5, moduleEnabled: true, generationStatus: 'complete',
    groups: [{ checklistId: 'list-1', checklistName: 'Bar Closing', department: 'bar', sortOrder: 1, tasks: [task()] }],
    nextWindowStart: null, hiddenCount: 0, ...changes,
  },
})
const post = (body: unknown) =>
  new NextRequest('https://management.example.com/api/till/foh/checklists', { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) })
const read = async () => GET(new NextRequest('https://management.example.com/api/till/foh/checklists'), {})

beforeEach(() => {
  vi.resetAllMocks()
  actions.getTodayChecklist.mockResolvedValue(day())
  actions.getDueChecklistPrompts.mockResolvedValue({ data: [] })
})

describe('GET /api/till/foh/checklists', () => {
  it('sends the tasks whose time has come, by list, with the reminders and what opens later', async () => {
    actions.getTodayChecklist.mockResolvedValue(day({ hiddenCount: 22, nextWindowStart: '2027-02-15T21:00:00Z' }))
    actions.getDueChecklistPrompts.mockResolvedValue({ data: [{ id: TASK, title: 'Fixture task', slot: 'close', dueAt: '2027-02-15T22:00:00Z' }] })

    const body = await (await read()).json()

    expect(actions.getTodayChecklist).toHaveBeenCalledWith(undefined, { dueOnly: true })
    expect(body).toMatchObject({
      success: true,
      data: {
        business_date: '2027-02-15', status: 'ready',
        later: { count: 22, next_opens_at: '2027-02-15T21:00:00Z' },
        lists: [{ id: 'list-1', name: 'Bar Closing', tasks: [{ id: TASK, state: 'pending', reading: null, undo_until: null }] }],
        reminders: [{ id: TASK, title: 'Fixture task', closing: true }],
      },
    })
  })

  it('says until when a tick can be undone, and never offers it for an out-of-range reading', async () => {
    const done = { state: 'done', completedAt: '2027-02-15T21:00:00Z', completedByEmployeeId: PERSON, completedByName: 'Fixture' }
    const reading = { requiresValue: true, valueUnit: 'degC', valueMin: 0, valueMax: 8, valueRecorded: 11.5, valueBreach: true }
    actions.getTodayChecklist.mockResolvedValue(
      day({ groups: [{ checklistId: 'l', checklistName: 'L', department: 'bar', sortOrder: 1, tasks: [task(done), task({ ...done, ...reading }), task({ ...done, locked: true })] }] }),
    )

    const [ticked, breach, locked] = (await (await read()).json()).data.lists[0].tasks

    expect(ticked.undo_until).toBe('2027-02-15T21:15:00.000Z')
    expect(breach).toMatchObject({ undo_until: null, reading: { unit: 'degC', min: 0, max: 8, recorded: 11.5, out_of_range: true } })
    expect(locked.undo_until).toBeNull()
  })

  it.each([
    [{ generationStatus: 'skipped_closed' }, 'closed_today'],
    [{ generationStatus: 'none' }, 'not_ready'],
    [{ generationStatus: 'failed' }, 'failed'],
    [{ moduleEnabled: false }, 'off'],
  ])('says plainly when there is no list: %o', async (changes, status) => {
    actions.getTodayChecklist.mockResolvedValue(day({ groups: [], ...changes }))
    expect((await (await read()).json()).data.status).toBe(status)
  })

  it('still sends the list when the reminders cannot be read, and fails visibly when the list cannot', async () => {
    actions.getDueChecklistPrompts.mockResolvedValue({ error: 'down' })
    expect((await read()).status).toBe(200)
    actions.getTodayChecklist.mockResolvedValue({ error: 'relation does not exist' })
    const failed = await read()
    expect(failed.status).toBe(500)
    expect(await failed.json()).toEqual({ error: 'The checklists could not be loaded.' })
    actions.getTodayChecklist.mockResolvedValue({ error: 'Insufficient permissions' })
    expect((await read()).status).toBe(403)
  })
})

describe('the till ticking a task', () => {
  it('passes a reading to the Checklists screen\'s own action and says when it is out of range', async () => {
    actions.completeChecklistInstance.mockResolvedValue({ success: true, breach: true })
    const response = await complete(post({ taskId: TASK, employeeId: PERSON, value: 11.5 }), {})
    expect(actions.completeChecklistInstance).toHaveBeenCalledWith({ instanceId: TASK, employeeId: PERSON, value: 11.5, notes: undefined })
    expect(await response.json()).toEqual({ success: true, data: { out_of_range: true } })
  })

  it('passes a skip with its reason, and an undo', async () => {
    actions.skipChecklistInstance.mockResolvedValue({ success: true })
    actions.undoChecklistInstance.mockResolvedValue({ success: true })
    expect((await skip(post({ taskId: TASK, employeeId: PERSON, reason: 'No delivery' }), {})).status).toBe(200)
    expect((await undo(post({ taskId: TASK, employeeId: PERSON }), {})).status).toBe(200)
    expect(actions.skipChecklistInstance).toHaveBeenCalledWith({ instanceId: TASK, employeeId: PERSON, reason: 'No delivery' })
    expect(actions.undoChecklistInstance).toHaveBeenCalledWith({ instanceId: TASK, employeeId: PERSON })
  })

  it('answers a refusal as 409 with its sentence, and a body that is not JSON as 400', async () => {
    actions.completeChecklistInstance.mockResolvedValue({ alreadyDone: true, error: 'Already completed by someone else' })
    const refused = await complete(post({ taskId: TASK, employeeId: PERSON }), {})
    expect(refused.status).toBe(409)
    expect(await refused.json()).toEqual({ error: 'Already completed by someone else' })
    expect((await undo(post('not json'), {})).status).toBe(400)
    expect(actions.undoChecklistInstance).not.toHaveBeenCalled()
  })
})
