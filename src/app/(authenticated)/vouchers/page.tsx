import Link from 'next/link'
import { redirect } from 'next/navigation'
import { getVoucherSummary } from '@/app/actions/vouchers'
import {
  PageLayout,
  Card,
  CardHeader,
  Alert,
  Badge,
  Section,
  Stat,
  StatGrid,
  Table,
  TableHeader,
  TableBody,
  TableRow,
  TableHead,
  TableCell,
} from '@/ds'
import { getLocalIsoDateDaysAgo, formatDateInLondon } from '@/lib/dateUtils'
import { formatUsedShare, type ResultsRow } from '@/lib/vouchers/results'
import type { VoucherAgeBucket } from '@/types/vouchers'
import { formatPence, ledgerHref, voucherExpiringSoonTone } from './_shared/voucher-ui'
import { getVouchersNav } from './_shared/nav-server'

export const dynamic = 'force-dynamic'

const AGE_BUCKET_LABELS: Record<VoucherAgeBucket, string> = {
  '0-30': '0 to 30 days',
  '31-90': '31 to 90 days',
  '91-180': '91 to 180 days',
  '181+': '181 days and older',
}

// Every overview number deep-links to the ledger view that reproduces it (spec 3.1, F40), so
// each figure is a link wrapped round a DS Stat.
const STAT_LINK_CLASS =
  'block rounded-sm hover:underline focus-visible:outline-hidden focus-visible:shadow-ring'

function ageBucketHref(bucket: VoucherAgeBucket): string {
  switch (bucket) {
    case '0-30':
      return ledgerHref({ status: 'issued', issuedFrom: getLocalIsoDateDaysAgo(30) })
    case '31-90':
      return ledgerHref({
        status: 'issued',
        issuedFrom: getLocalIsoDateDaysAgo(90),
        issuedTo: getLocalIsoDateDaysAgo(31),
      })
    case '91-180':
      return ledgerHref({
        status: 'issued',
        issuedFrom: getLocalIsoDateDaysAgo(180),
        issuedTo: getLocalIsoDateDaysAgo(91),
      })
    case '181+':
      return ledgerHref({ status: 'issued', issuedTo: getLocalIsoDateDaysAgo(181) })
  }
}

function ResultsTable({ title, rows, total }: { title: string; rows: ResultsRow[]; total?: ResultsRow }) {
  const all = total ? [...rows, total] : rows
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>{title}</TableHead>
          <TableHead align="right">Handed out</TableHead>
          <TableHead align="right">Used</TableHead>
          <TableHead align="right">Expired</TableHead>
          <TableHead align="right">Cancelled</TableHead>
          <TableHead align="right">Still out</TableHead>
          <TableHead align="right">Used, of those no longer out</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {all.map((row) => {
          const isTotal = total !== undefined && row === total
          const cell = isTotal ? 'font-semibold' : undefined
          return (
            <TableRow key={row.key}>
              <TableCell>
                <span className={isTotal ? 'font-semibold text-text' : 'font-medium text-text'}>{row.label}</span>
              </TableCell>
              <TableCell align="right"><span className={cell}>{row.handedOut}</span></TableCell>
              <TableCell align="right"><span className={cell}>{row.used}</span></TableCell>
              <TableCell align="right"><span className={cell}>{row.expired}</span></TableCell>
              <TableCell align="right"><span className={cell}>{row.cancelled}</span></TableCell>
              <TableCell align="right"><span className={cell}>{row.stillOut}</span></TableCell>
              <TableCell align="right"><span className={cell}>{formatUsedShare(row.usedPercent)}</span></TableCell>
            </TableRow>
          )
        })}
      </TableBody>
    </Table>
  )
}

export default async function VouchersOverviewPage() {
  // getVoucherSummary checks vouchers:manage itself, so the page relies on that one check rather
  // than asking the same question twice, and sends anyone it refuses to /unauthorized as before.
  // The tab row is read alongside the summary rather than after it.
  const [summaryResult, navItems] = await Promise.all([getVoucherSummary(), getVouchersNav()])
  if (summaryResult.forbidden) redirect('/unauthorized')

  // Hand-Out Mode and Generate are tabs in the row above, so the header repeats neither.
  const layoutProps = {
    title: 'Vouchers',
    subtitle: 'Overview: prize voucher stock, hand-outs and redemptions',
    navItems,
  }

  if (summaryResult.error || !summaryResult.data) {
    return (
      <PageLayout {...layoutProps}>
        <Alert tone="danger" title="Could not load the voucher overview">
          {summaryResult.error ?? 'Something went wrong. Refresh to try again.'}
        </Alert>
      </PageLayout>
    )
  }

  const summary = summaryResult.data
  const tiles = [
    {
      label: 'In stock',
      value: summary.tiles.totalInStock,
      hint: 'Printed cards ready to hand out',
      href: ledgerHref({ status: 'generated', batchReady: 1 }),
    },
    {
      label: 'Outstanding',
      value: summary.tiles.totalOutstanding,
      hint: 'Issued and not yet redeemed, as of the last expiry run',
      href: ledgerHref({ status: 'issued' }),
    },
    {
      label: 'Redeemed this month',
      value: summary.tiles.redeemedThisMonth,
      hint: 'Includes redemptions despite expiry',
      href: ledgerHref({
        status: 'redeemed',
        redeemedFrom: summary.monthStartIso,
        redeemedTo: summary.todayIso,
      }),
    },
    {
      label: 'Outstanding value',
      value: formatPence(summary.tiles.outstandingValuePence) || '£0',
      hint: 'Issued £-value vouchers only',
      href: ledgerHref({ status: 'issued' }),
    },
  ]

  return (
    <PageLayout {...layoutProps}>
      <StatGrid columns={4}>
        {tiles.map((tile) => (
          <Link key={tile.label} href={tile.href} className={STAT_LINK_CLASS}>
            <Stat label={tile.label} value={tile.value} hint={tile.hint} />
          </Link>
        ))}
      </StatGrid>

      {summary.notPrintable.length > 0 && (
        <Alert tone="warning" title="Not yet printable">
          <div className="space-y-1">
            <p>
              These batches are not counted as stock until their PDF is rendered and marked
              ready.
            </p>
            <ul className="list-disc pl-5 space-y-1">
              {summary.notPrintable.map((batch) => (
                <li key={batch.batchId}>
                  <Link
                    href={`/vouchers/generate?batch=${batch.batchId}`}
                    className="underline underline-offset-2"
                  >
                    {formatDateInLondon(batch.createdAt, {
                      day: 'numeric',
                      month: 'short',
                      year: 'numeric',
                    })}
                    {', '}
                    {batch.totalCount} cards, {batch.pdfStatus}
                    {batch.renderError ? `: ${batch.renderError}` : ''}
                  </Link>
                </li>
              ))}
            </ul>
          </div>
        </Alert>
      )}

      <Card>
        <CardHeader
          title="Stock by Type"
          subtitle="In stock counts printed cards in batches marked ready"
        />
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Voucher type</TableHead>
              <TableHead align="right">In stock</TableHead>
              <TableHead align="right">Out (issued)</TableHead>
              <TableHead align="right">Redeemed</TableHead>
              <TableHead align="right">Expired</TableHead>
              <TableHead align="right">Cancelled</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {summary.stock.map((row) => (
              <TableRow key={row.typeId}>
                <TableCell>
                  <span className="font-medium text-text">{row.displayTitle}</span>
                  {row.lowStock && (
                    <span className="ml-2 align-middle">
                      <Badge tone="warning">Low stock</Badge>
                    </span>
                  )}
                  {row.digitalOnly && (
                    <span className="ml-2 align-middle">
                      <Badge tone="info">Email only</Badge>
                    </span>
                  )}
                </TableCell>
                <TableCell align="right">
                  <Link
                    href={ledgerHref({ status: 'generated', batchReady: 1, type: row.typeId })}
                    className="font-semibold underline-offset-2 hover:underline"
                  >
                    {row.inStock}
                  </Link>
                </TableCell>
                <TableCell align="right">
                  <Link
                    href={ledgerHref({ status: 'issued', type: row.typeId })}
                    className="underline-offset-2 hover:underline"
                  >
                    {row.issued}
                  </Link>
                </TableCell>
                <TableCell align="right">
                  <Link
                    href={ledgerHref({ status: 'redeemed', type: row.typeId })}
                    className="underline-offset-2 hover:underline"
                  >
                    {row.redeemed}
                  </Link>
                </TableCell>
                <TableCell align="right">
                  <Link
                    href={ledgerHref({ status: 'expired', type: row.typeId })}
                    className="underline-offset-2 hover:underline"
                  >
                    {row.expired}
                  </Link>
                </TableCell>
                <TableCell align="right">
                  <Link
                    href={ledgerHref({ status: 'cancelled', type: row.typeId })}
                    className="underline-offset-2 hover:underline"
                  >
                    {row.cancelled}
                  </Link>
                </TableCell>
              </TableRow>
            ))}
            <TableRow>
              <TableCell>
                <span className="font-semibold text-text">Total</span>
              </TableCell>
              <TableCell align="right">
                <span className="font-semibold">{summary.totals.inStock}</span>
              </TableCell>
              <TableCell align="right">
                <span className="font-semibold">{summary.totals.issued}</span>
              </TableCell>
              <TableCell align="right">
                <span className="font-semibold">{summary.totals.redeemed}</span>
              </TableCell>
              <TableCell align="right">
                <span className="font-semibold">{summary.totals.expired}</span>
              </TableCell>
              <TableCell align="right">
                <span className="font-semibold">{summary.totals.cancelled}</span>
              </TableCell>
            </TableRow>
          </TableBody>
        </Table>
      </Card>

      <Section
        title="How vouchers are used"
        description={`Vouchers handed out since ${formatDateInLondon(summary.results.windowStartIso, {
          day: 'numeric',
          month: 'short',
          year: 'numeric',
        })}, by type, then by how they were made. Used is shown as a share of the vouchers no longer out (used plus expired).`}
      >
        <Card>
          <ResultsTable
            title="Voucher type"
            rows={summary.results.byType}
            total={{ key: 'total', label: 'Total', ...summary.results.total }}
          />
        </Card>
        <Card>
          <ResultsTable title="How it was made" rows={summary.results.byMethod} />
        </Card>
      </Section>

      <Section
        title="Outstanding by Age"
        description="Completed London days since hand-out, alongside expiry"
      >
        <StatGrid columns={5}>
          {summary.ageBuckets.map((bucket) => (
            <Link key={bucket.bucket} href={ageBucketHref(bucket.bucket)} className={STAT_LINK_CLASS}>
              <Stat label={AGE_BUCKET_LABELS[bucket.bucket]} value={bucket.count} />
            </Link>
          ))}
          <Link
            href={ledgerHref({ status: 'issued', expiringWithinDays: 14 })}
            className={STAT_LINK_CLASS}
          >
            <Stat
              label="Expiring within 14 days"
              value={summary.expiringSoon}
              tone={voucherExpiringSoonTone(summary.expiringSoon)}
            />
          </Link>
        </StatGrid>
      </Section>
    </PageLayout>
  )
}
