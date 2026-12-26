// @vitest-environment node
/**
 * Every server action that changes a record belongs to a module and passes the read-only check for
 * it (SW-12). A new action fails here until it is placed. What counts as a change comes from the
 * MCP manifest, which its own guard keeps in step with the code.
 */
import { existsSync, readdirSync, readFileSync } from 'fs'
import { join } from 'path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import actions from '@/lib/mcp/generated/actions.json'
import {
  ACTION_FILE_MODULES, ALWAYS_ALLOWED_ACTIONS, HANDOVER_MODULES, PERMISSION_MODULES,
  READ_ACTIONS, READ_PERMISSIONS, WAVES, type HandoverModule,
} from '@/lib/handover/modules'

const writes = actions.filter((action) => !action.readOnly
  && !ALWAYS_ALLOWED_ACTIONS[action.module]
  && !ALWAYS_ALLOWED_ACTIONS[action.name]
  && !READ_ACTIONS.has(action.name))

const sources = new Map<string, Map<string, string>>()

function functionsIn(file: string): Map<string, string> {
  const cached = sources.get(file)
  if (cached) return cached
  const path = `src/app/actions/${file}.ts`
  const found = new Map<string, string>()
  if (existsSync(path)) {
    const source = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true)
    source.forEachChild((node) => {
      if (ts.isFunctionDeclaration(node) && node.name) found.set(node.name.text, node.getText())
      if (ts.isVariableStatement(node)) {
        for (const declaration of node.declarationList.declarations) found.set(declaration.name.getText(), declaration.getText())
      }
    })
  }
  sources.set(file, found)
  return found
}

/** The action's own text plus every function in its file that it calls. */
function reachedText(file: string, name: string): string {
  const functions = functionsIn(file)
  const seen = new Set([name])
  const queue = [name]
  for (const current of queue) {
    const text = functions.get(current) ?? ''
    for (const other of functions.keys()) {
      if (!seen.has(other) && new RegExp(`\\b${other}\\s*[(<]`).test(text)) {
        seen.add(other)
        queue.push(other)
      }
    }
  }
  return queue.map((entry) => functions.get(entry) ?? '').join('\n')
}

function isChecked(text: string, module: HandoverModule): boolean {
  if (new RegExp(`(readOnlyRefusal|assertWritable)\\('${module}'`).test(text)) return true
  if (module === 'invoicing' && /invoicingRefusal\(/.test(text)) return true
  // The permission service refuses a changing permission of a moved module.
  const calls = text.matchAll(/(?:checkUserPermission|requirePermission|getPermissionStatus)\(\s*['"](\w+)['"]\s*,\s*([^,)]+)/g)
  for (const [, permission, argument] of calls) {
    if (PERMISSION_MODULES[permission] !== module) continue
    const value = argument.trim()
    if (/^['"]/.test(value)) {
      if (!READ_PERMISSIONS.has(value.slice(1, -1))) return true
    } else if (/\w+\(\s*['"](manage|edit|create|delete|approve|send|refund|publish|submit|lock|unlock)['"]/.test(text)) {
      return true
    }
  }
  return false
}

describe('read-only coverage of server actions', () => {
  it('places every changing action in a module', () => {
    const unplaced = [...new Set(writes.filter((a) => !ACTION_FILE_MODULES[a.module]).map((a) => a.module))]
    expect(unplaced).toEqual([])
  })

  it.each(HANDOVER_MODULES.map((module) => [module]))('refuses every changing action of %s', (module) => {
    const unchecked = writes
      .filter((a) => ACTION_FILE_MODULES[a.module] === module)
      .filter((a) => !isChecked(reachedText(a.module, a.export), module))
      .map((a) => a.name)
    expect(unchecked).toEqual([])
  })

  it('puts every module but menu and signing in exactly one wave', () => {
    const waved = Object.values(WAVES).flat()
    expect(new Set(waved).size).toBe(waved.length)
    expect([...waved, 'menu', 'signing'].sort()).toEqual([...HANDOVER_MODULES].sort())
  })
})

describe('server actions outside src/app/actions', () => {
  // Checked by hand: what stops each one writing to a switched module without its own gate.
  const COVERED_ELSEWHERE: Record<string, string> = {
    'src/actions/get-outstanding-counts.ts': 'reads only',
    'src/app/(authenticated)/customers/[id]/_lib/thread-actions.ts': 'reads only',
    'src/app/(authenticated)/dashboard/actions.ts': 'redraws the dashboard',
    'src/app/(authenticated)/documents-to-sign/new/page.tsx': 'writes through signing-uploads actions',
    'src/app/(authenticated)/private-bookings/settings/spaces/page.tsx': 'writes through privateBookingActions',
    'src/app/(authenticated)/private-bookings/settings/vendors/page.tsx': 'writes through privateBookingActions',
    'src/app/(authenticated)/private-bookings/sms-queue/page.tsx': 'writes through privateBookingActions',
    'src/app/(authenticated)/settings/api-keys/actions.ts': 'API keys move in no wave',
    'src/app/(authenticated)/settings/calendar-notes/page.tsx': 'draws the screen',
    'src/app/(authenticated)/settings/menu-target/page.tsx': 'draws the screen',
    'src/app/(staff-portal)/layout.tsx': 'draws the screen',
    'src/components/features/table-bookings/preorder/actions.ts': 'every write needs a change permission',
    'src/lib/audit-helpers.ts': 'the audit log stays open',
    'src/lib/rate-limit-server.ts': 'rate limit counters',
  }

  const sources = (folder: string): string[] =>
    readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
      const path = join(folder, entry.name)
      if (entry.isDirectory()) return path === join('src', 'app', 'actions') ? [] : sources(path)
      return /\.tsx?$/.test(entry.name) ? [path] : []
    })

  it('are each gated, or listed with the reason they need no gate', () => {
    const ungated = sources('src').filter((file) => {
      const text = readFileSync(file, 'utf8')
      return /^\s*['"]use server['"]/m.test(text) && !/readOnlyRefusal|assertWritable/.test(text)
    })
    expect(ungated.sort()).toEqual(Object.keys(COVERED_ELSEWHERE).sort())
  })
})
