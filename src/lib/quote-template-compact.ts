import { QuoteWithDetails } from '@/types/invoices'
import { sortQuoteLineItems } from '@/lib/quotes/line-items'
import { formatDateFull } from '@/lib/dateUtils'
import { COMPANY_DETAILS } from '@/lib/company-details'
import { STAFF } from '@/lib/brand/palette'
import {
  CONTACT_PHONE_IS_OFFICE_PHONE,
  notesSectionClass,
  renderDocumentFooter,
  renderDocumentHead,
  renderDocumentHeader,
  statusBadgeStyle,
} from '@/lib/pdf/document-chrome'
import { quoteStatusTone } from '@/lib/invoices/status-ui'

const CONTACT_NAME = process.env.COMPANY_CONTACT_NAME || 'Peter Pitcher'
const CONTACT_PHONE = process.env.COMPANY_CONTACT_PHONE || '07990587315'

export interface QuoteTemplateData {
  quote: QuoteWithDetails
  logoUrl?: string
}

const BODY_CSS = `    .addresses {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 15px;
      margin-bottom: 10px;
    }
    
    .address-block {
      background: ${STAFF.surface2};
      padding: 8px;
      border-radius: 4px;
    }
    
    .address-block h3 {
      margin: 0 0 5px 0;
      color: ${STAFF.textStrong};
      font-size: 9pt;
      text-transform: uppercase;
      letter-spacing: 0.3px;
    }
    
    .address-block p {
      margin: 2px 0;
      color: ${STAFF.textMuted};
      font-size: 8pt;
    }
    
    .quote-meta {
      display: grid;
      grid-template-columns: repeat(3, 1fr);
      gap: 10px;
      margin-bottom: 10px;
      padding: 8px;
      background: ${STAFF.surface2};
      border-radius: 4px;
      font-size: 8pt;
    }
    
    .meta-item {
      text-align: center;
    }
    
    .meta-label {
      font-size: 7pt;
      color: ${STAFF.textMuted};
      text-transform: uppercase;
      letter-spacing: 0.3px;
      display: block;
      margin-bottom: 1px;
    }
    
    .meta-value {
      font-size: 9pt;
      color: ${STAFF.text};
      font-weight: 600;
    }
    
    .items-section {
      margin-bottom: 10px;
    }
    
    table {
      width: 100%;
      border-collapse: collapse;
      margin-bottom: 10px;
      font-size: 8pt;
    }
    
    th {
      background: ${STAFF.surfaceHover};
      padding: 6px 8px;
      text-align: left;
      font-weight: 600;
      color: ${STAFF.text};
      font-size: 8pt;
      text-transform: uppercase;
      letter-spacing: 0.3px;
      border-bottom: 1px solid ${STAFF.border};
    }
    
    th.text-right {
      text-align: right;
    }
    
    td {
      padding: 6px 8px;
      border-bottom: 1px solid ${STAFF.border};
      color: ${STAFF.textMuted};
      vertical-align: top;
    }
    
    td.text-right {
      text-align: right;
    }
    
    .item-description {
      font-weight: 500;
      color: ${STAFF.text};
      margin-bottom: 2px;
    }
    
    .item-line-discount {
      font-size: 7pt;
      color: ${STAFF.primary};
    }
    
    .summary-section {
      margin-top: 15px;
      page-break-inside: avoid;
    }
    
    .summary-row {
      display: flex;
      justify-content: space-between;
      padding: 6px 0;
      border-bottom: 1px solid ${STAFF.border};
    }
    
    .summary-row.total {
      border-bottom: none;
      border-top: 2px solid ${STAFF.text};
      padding-top: 8px;
      margin-top: 5px;
      font-size: 11pt;
      font-weight: 700;
      color: ${STAFF.text};
    }
    
    .acceptance-section {
      background: ${STAFF.infoSoft};
      padding: 12px;
      border-radius: 4px;
      margin-top: 15px;
      page-break-inside: avoid;
      border: 1px solid ${STAFF.info};
    }
    
    .acceptance-section h3 {
      margin: 0 0 8px 0;
      color: ${STAFF.infoFg};
      font-size: 10pt;
    }
    
    .acceptance-section p {
      margin: 4px 0;
      color: ${STAFF.infoFg};
      font-size: 8pt;
    }
    
    .notes-section {
      margin-top: 15px;
      padding: 10px;
      background: ${STAFF.warningSoft};
      border-radius: 4px;
      page-break-inside: avoid;
    }
    
    .notes-section h3 {
      margin: 0 0 5px 0;
      color: ${STAFF.textStrong};
      font-size: 9pt;
    }
    
    .notes-section p {
      margin: 0;
      color: ${STAFF.textMuted};
      white-space: pre-wrap;
      font-size: 8pt;
    }
    
    .notes-section-long {
      page-break-inside: auto;
    }
    
    .notes-section-long h3 {
      page-break-after: avoid;
    }
    
    .notes-section-long p {
      orphans: 6;
      widows: 6;
    }
    
`

export function generateCompactQuoteHTML(data: QuoteTemplateData): string {
  const { quote, logoUrl } = data

  // Check if any line items have discounts or if there's a quote discount
  const hasDiscounts = quote.quote_discount_percentage > 0 ||
    (quote.line_items?.some(item => item.discount_percentage > 0) ?? false)

  // Helper functions
  const escapeHtml = (value: string) => {
    return String(value)
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;')
      .replaceAll("'", '&#39;')
  }

  const formatAddressHtml = (value: string | null | undefined) => {
    if (!value) return ''

    const normalized = String(value).replace(/\r\n/g, '\n').trim()
    if (!normalized) return ''

    const parts = normalized.includes('\n')
      ? normalized.split('\n')
      : normalized.split(',')

    return parts
      .map((part) => escapeHtml(part.trim()))
      .filter(Boolean)
      .join('<br>')
  }

  const formatDate = (date: string | null) => {
    return formatDateFull(date)
  }

  const formatCurrency = (amount: number | null | undefined) => {
    const value = Number(amount ?? 0)
    return `£${(Number.isFinite(value) ? value : 0).toFixed(2)}`
  }

  // Calculate line item totals
  const calculateLineSubtotal = (item: any) => {
    return item.quantity * item.unit_price
  }

  const calculateLineDiscount = (item: any) => {
    const subtotal = calculateLineSubtotal(item)
    return subtotal * (item.discount_percentage / 100)
  }

  const calculateLineAfterDiscount = (item: any) => {
    return calculateLineSubtotal(item) - calculateLineDiscount(item)
  }

  // Calculate line VAT after all discounts (including quote discount)
  const calculateLineVat = (item: any) => {
    const lineAfterDiscount = calculateLineAfterDiscount(item)
    const lineShare = quote.subtotal_amount > 0 ? lineAfterDiscount / quote.subtotal_amount : 0
    const lineAfterQuoteDiscount = lineAfterDiscount - (quote.discount_amount * lineShare)
    return lineAfterQuoteDiscount * (item.vat_rate / 100)
  }

  const calculateLineTotal = (item: any) => {
    const lineAfterDiscount = calculateLineAfterDiscount(item)
    const lineShare = quote.subtotal_amount > 0 ? lineAfterDiscount / quote.subtotal_amount : 0
    const lineAfterQuoteDiscount = lineAfterDiscount - (quote.discount_amount * lineShare)
    const vat = calculateLineVat(item)
    return lineAfterQuoteDiscount + vat
  }

  // Format status for display
  const formatStatus = (status: string) => {
    return status.charAt(0).toUpperCase() + status.slice(1).replace('_', ' ')
  }

  return `
${renderDocumentHead({
    titleHtml: `Quote ${quote.quote_number} - ${quote.vendor?.name || 'Customer'}`,
    metaClass: '.quote-header',
    numberClass: '.quote-number',
    bodyCss: BODY_CSS,
  })}
<body>
${renderDocumentHeader({
    logoUrl,
    metaClass: 'quote-header',
    headingHtml: 'QUOTE',
    metaHtml: `      <div class="quote-number">#${quote.quote_number}</div>
      <span class="status-badge" style="${statusBadgeStyle(quoteStatusTone(quote.status))}">
        ${formatStatus(quote.status)}
      </span>`,
  })}

  <div class="addresses">
    <div class="address-block">
      <h3>From</h3>
      <p><strong>${COMPANY_DETAILS.name}</strong></p>
      <p>${formatAddressHtml(COMPANY_DETAILS.fullAddress)}</p>
      <p>${COMPANY_DETAILS.phone}</p>
      <p>${COMPANY_DETAILS.email}</p>
    </div>
    <div class="address-block">
      <h3>Quote For</h3>
      <p><strong>${escapeHtml(quote.vendor?.name || 'Customer')}</strong></p>
      ${quote.vendor?.contact_name ? `<p>${escapeHtml(quote.vendor.contact_name)}</p>` : ''}
      ${quote.vendor?.address ? `<p>${formatAddressHtml(quote.vendor.address)}</p>` : ''}
      ${quote.vendor?.email ? `<p>${escapeHtml(quote.vendor.email)}</p>` : ''}
      ${quote.vendor?.phone ? `<p>${escapeHtml(quote.vendor.phone)}</p>` : ''}
      ${quote.vendor?.vat_number ? `<p>VAT: ${escapeHtml(quote.vendor.vat_number)}</p>` : ''}
    </div>
  </div>

  <div class="quote-meta">
    <div class="meta-item">
      <span class="meta-label">Quote Date</span>
      <span class="meta-value">${formatDate(quote.quote_date)}</span>
    </div>
    <div class="meta-item">
      <span class="meta-label">Valid Until</span>
      <span class="meta-value">${formatDate(quote.valid_until)}</span>
    </div>
    <div class="meta-item">
      <span class="meta-label">Reference</span>
      <span class="meta-value">${escapeHtml(quote.reference || '-')}</span>
    </div>
  </div>

  <div class="items-section">
    <table>
      <thead>
        <tr>
          <th style="width: ${hasDiscounts ? '40%' : '45%'}">Description</th>
          <th class="text-right" style="width: 10%">Qty</th>
          <th class="text-right" style="width: 15%">Unit Price</th>
          ${hasDiscounts ? '<th class="text-right" style="width: 10%">Disc %</th>' : ''}
          <th class="text-right" style="width: ${hasDiscounts ? '10%' : '15%'}">VAT %</th>
          <th class="text-right" style="width: 15%">Total</th>
        </tr>
      </thead>
      <tbody>
        ${sortQuoteLineItems(quote.line_items).map(item => `
          <tr>
            <td>
              <div class="item-description">${escapeHtml(item.description)}</div>
              ${hasDiscounts && item.discount_percentage > 0 ? `<div class="item-line-discount">Line discount: ${item.discount_percentage}%</div>` : ''}
            </td>
            <td class="text-right">${item.quantity}</td>
            <td class="text-right">${formatCurrency(item.unit_price)}</td>
            ${hasDiscounts ? `<td class="text-right">${item.discount_percentage || 0}%</td>` : ''}
            <td class="text-right">${item.vat_rate}%</td>
            <td class="text-right">${formatCurrency(calculateLineTotal(item))}</td>
          </tr>
        `).join('') || ''}
      </tbody>
    </table>

    <div class="summary-section">
      <div class="summary-row">
        <span>Subtotal</span>
        <span>${formatCurrency(quote.subtotal_amount)}</span>
      </div>
      ${quote.quote_discount_percentage > 0 ? `
        <div class="summary-row">
          <span>Quote Discount (${quote.quote_discount_percentage}%)</span>
          <span>-${formatCurrency(quote.discount_amount)}</span>
        </div>
      ` : ''}
      <div class="summary-row">
        <span>VAT</span>
        <span>${formatCurrency(quote.vat_amount)}</span>
      </div>
      <div class="summary-row total">
        <span>Total</span>
        <span>${formatCurrency(quote.total_amount)}</span>
      </div>
    </div>
  </div>

  <div class="acceptance-section keep-together">
    <h3>How to Accept This Quote</h3>
    <p>To accept this quote and proceed with the work:</p>
    <p>• Email us at ${COMPANY_DETAILS.email} with your acceptance</p>
${CONTACT_PHONE_IS_OFFICE_PHONE ? `    <p>• Call ${CONTACT_NAME} on ${CONTACT_PHONE}</p>` : `    <p>• Call ${CONTACT_NAME} directly on ${CONTACT_PHONE}</p>
    <p>• Call our office on ${COMPANY_DETAILS.phone}</p>`}
    <p>• Reply to the email this quote was attached to</p>
    <p><strong>This quote is valid until ${formatDate(quote.valid_until)}</strong></p>
  </div>

  ${quote.notes ? `
    <div class="${notesSectionClass(quote.notes)}">
      <h3>Notes</h3>
      <p>${escapeHtml(quote.notes)}</p>
    </div>
  ` : ''}

${renderDocumentFooter()}
</body>
</html>
  `
}
