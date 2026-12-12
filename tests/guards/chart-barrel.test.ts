import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * Charts are imported from '@/ds/composites/Chart', never from the '@/ds' barrel. When they were on
 * the barrel, every page that imported anything from '@/ds' downloaded the charting library
 * (recharts, about 160 kB gzipped), including the error and unauthorised pages.
 */
const ROOT = path.join(__dirname, '..', '..')
const read = (file: string) => fs.readFileSync(path.join(ROOT, file), 'utf8')

describe('charts stay off the design-system barrel', () => {
  it('should not re-export ./Chart from the composites barrel', () => {
    expect(read('src/ds/composites/index.ts')).not.toMatch(/from '\.\/Chart'/)
  })

  it('should not re-export Chart from the top-level barrel', () => {
    expect(read('src/ds/index.ts')).not.toMatch(/composites\/Chart/)
  })
})
