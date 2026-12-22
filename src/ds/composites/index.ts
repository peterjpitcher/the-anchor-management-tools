export { Card, CardHeader, CardBody, CardFooter } from './Card'
// SectionNav is PageLayout's own tab row (navItems); it is not exported for pages to use.
export { Tabs } from './Tabs'

export { Segmented } from './Segmented'
export { Table, TableHeader, TableBody, TableRow, TableHead, TableCell, TablePagination } from './Table'
export type { TableHeadProps, TableSortDirection } from './Table'
// Charts are not on the barrel: import them from '@/ds/composites/Chart'. Every page that imports
// anything from '@/ds' would otherwise download the charting library (recharts, about 160 kB
// gzipped), and most pages draw no chart. tests/guards/chart-barrel.test.ts keeps it off.
export { PageLayout } from './PageLayout'
export type {  HeaderNavItem } from './PageLayout'
export { Section } from './Section'
export { FormFooter } from './FormFooter'
export type { FormFooterProps } from './FormFooter'
export { StatGrid } from './StatGrid'
export type { StatGridProps } from './StatGrid'

export { DataTable } from './DataTable'
export type {  Column, DataTableSortDirection } from './DataTable'
export { CustomerLink } from './CustomerLink'
export { DescriptionList } from './DescriptionList'
export type { DescriptionListItem } from './DescriptionList'
export { RowActions } from './RowActions'
export { LabelChip, labelChipColours } from './LabelChip'
export type { LabelChipProps } from './LabelChip'
