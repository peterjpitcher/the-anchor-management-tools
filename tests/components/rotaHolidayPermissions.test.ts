import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

function readRepoFile(path: string) {
  return readFileSync(resolve(repoRoot, path), 'utf8')
}

describe('holiday permission wiring', () => {
  it('includes a keyboard sensor for rota drag and drop', () => {
    const rotaGrid = readRepoFile('src/app/(authenticated)/rota/RotaGrid.tsx')

    expect(rotaGrid).toContain('KeyboardSensor')
    expect(rotaGrid).toContain('sortableKeyboardCoordinates')
    expect(rotaGrid).toContain('useSensor(KeyboardSensor')
  })

  it('uses leave permissions for rota holiday controls', () => {
    const rotaPage = readRepoFile('src/app/(authenticated)/rota/page.tsx')
    const rotaGrid = readRepoFile('src/app/(authenticated)/rota/RotaGrid.tsx')

    expect(rotaPage).toContain("checkUserPermission('leave', 'view'")
    expect(rotaPage).toContain("checkUserPermission('leave', 'create'")
    expect(rotaPage).toContain("checkUserPermission('leave', 'edit'")
    // The day cell is EmployeeDayCell: it gets the leave permissions as props and gates on them.
    expect(rotaGrid).toContain('canCreateLeave={canCreateLeave}')
    expect(rotaGrid).toContain('canViewLeave={canViewLeave}')
    expect(rotaGrid).toContain('onBookHoliday={canCreateLeave && !isPending')
    expect(rotaGrid).toContain('onLeaveClick={canViewLeave && leaveRequestId ?')
    expect(rotaGrid).toContain('canEdit={canEditLeave}')
    expect(rotaGrid).not.toContain('onBookHoliday={canEdit &&')
  })

  it('uses leave create permission for employee-profile holiday booking', () => {
    // The Holidays tab loads itself when opened: its loader reads the permission, and the
    // lazy tab closes booking for a former employee as the page used to.
    const holidaysLoader = readRepoFile('src/app/actions/employee-profile.ts')
    const lazyTabs = readRepoFile('src/app/(authenticated)/employees/[employee_id]/_components/LazyEmployeeTabs.tsx')
    const holidaysTab = readRepoFile('src/components/features/employees/EmployeeHolidaysTab.tsx')

    expect(holidaysLoader).toContain("checkUserPermission('leave', 'create')")
    expect(lazyTabs).toContain('canCreateLeave={data.canCreateLeave && !isFormer}')
    expect(holidaysTab).toContain('canCreateLeave: boolean')
    expect(holidaysTab).toContain('{canCreateLeave && !showBookForm &&')
    expect(holidaysTab).not.toContain('canEdit: boolean')
  })
})
