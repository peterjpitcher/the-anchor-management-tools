import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'

/**
 * A reply to a POST, PUT, PATCH or DELETE must never be cacheable.
 *
 * createApiResponse (src/lib/api/auth.ts) treats a call with no method as a GET and marks it
 * `public, max-age=60`. The event booking, table booking and parking booking routes called it
 * from their POST handlers without a method, so a booking confirmation (and, in table-bookings,
 * a 500) went out as publicly cacheable for a minute. Found in the events API review of
 * 19 December 2026.
 *
 * This reads every route under src/app/api with the TypeScript parser and fails on a
 * createApiResponse call inside a non-GET handler that does not pass the method.
 */

const API_ROOT = join(process.cwd(), 'src/app/api')
const READ_HANDLERS = new Set(['GET', 'HEAD', 'OPTIONS'])
const HANDLER_NAMES = /^(GET|HEAD|OPTIONS|POST|PUT|PATCH|DELETE)$/

function routeFiles(dir: string): string[] {
  const files: string[] = []
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry)
    if (statSync(path).isDirectory()) files.push(...routeFiles(path))
    else if (entry === 'route.ts') files.push(path)
  }
  return files
}

function enclosingHandler(node: ts.Node): string | null {
  let current: ts.Node | undefined = node
  while (current) {
    if (ts.isFunctionDeclaration(current) && current.name && HANDLER_NAMES.test(current.name.text)) {
      return current.name.text
    }
    if (ts.isVariableDeclaration(current) && ts.isIdentifier(current.name) && HANDLER_NAMES.test(current.name.text)) {
      return current.name.text
    }
    current = current.parent
  }
  return null
}

function uncachedWriteFaults(): string[] {
  const faults: string[] = []
  for (const file of routeFiles(API_ROOT)) {
    const source = readFileSync(file, 'utf8')
    if (!source.includes('createApiResponse')) continue
    const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
    const visit = (node: ts.Node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'createApiResponse'
      ) {
        const handler = enclosingHandler(node)
        // A helper outside any handler cannot be told apart, so it must pass the method too.
        const isRead = handler !== null && READ_HANDLERS.has(handler)
        if (!isRead && node.arguments.length < 4) {
          const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart())
          faults.push(`${relative(process.cwd(), file)}:${line + 1} (${handler ?? 'outside a handler'})`)
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(sourceFile)
  }
  return faults
}

describe('API write responses', () => {
  it('pass their method to createApiResponse, so they are never publicly cached', () => {
    expect(uncachedWriteFaults()).toEqual([])
  })
})
