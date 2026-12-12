// import type { PDFOptions } from 'puppeteer'
import type { ChildProcess } from 'node:child_process'
import {
  generateCompactInvoiceHTML,
  type InvoiceDocumentKind,
  type InvoiceRemittanceDetails,
  type CreditNoteDetails,
  type InvoiceDepositNotice
} from './invoice-template-compact'
import { generateCompactQuoteHTML } from './quote-template-compact'
import { getDocumentLogoDataUri } from '@/lib/pdf/document-logo'
import { FIND_CLIPPED_SHEETS, PdfSheetOverflowError } from '@/lib/pdf/sheet-overflow'
import type { InvoiceWithDetails, QuoteWithDetails } from '@/types/invoices'


type PdfGeneratorBrowser = {
  newPage: () => Promise<any>
  close: () => Promise<void>
  process?: () => ChildProcess | null
}

type PdfGeneratorPage = {
  setViewport: (viewport: { width: number; height: number }) => Promise<void>
  setContent: (
    html: string,
    options: { waitUntil: 'networkidle0'; timeout: number }
  ) => Promise<void>
  addStyleTag: (options: { content: string }) => Promise<void>
  emulateMediaType: (type: 'print' | 'screen') => Promise<void>
  evaluate: (script: string) => Promise<unknown>
  pdf: (options: any) => Promise<Uint8Array>
  close: () => Promise<void>
}

type ExistingBrowserOptions = {
  browser?: PdfGeneratorBrowser
  /**
   * For a document made of fixed-size sheets: stop with PdfSheetOverflowError if any sheet has
   * more on it than fits, since the overflow would otherwise be silently left out of the PDF.
   */
  refuseClippedSheets?: boolean
}
type InvoicePdfOptions = ExistingBrowserOptions & {
  documentKind?: InvoiceDocumentKind
  remittance?: InvoiceRemittanceDetails
  creditNote?: CreditNoteDetails
  deposit?: InvoiceDepositNotice
}

const LOCAL_CHROMIUM_ARGS = [
  '--no-sandbox',
  '--disable-setuid-sandbox',
  '--disable-dev-shm-usage',
  '--disable-accelerated-2d-canvas',
  '--no-first-run',
  '--no-zygote',
  '--disable-gpu',
]

// The promise is cached, not the resolved path. Under Fluid compute one instance serves several
// requests at once, and @sparticuz/chromium reports the path as soon as the file exists, even
// while it is still being written. Sharing one in-flight unpack stops a second cold render from
// unpacking over the first or launching a half-written binary. A failed unpack is forgotten so
// the next render retries instead of inheriting the rejection.
let cachedChromiumExecutablePath: Promise<string> | null = null

function getChromiumExecutablePath(chromium: { executablePath: () => Promise<string> }): Promise<string> {
  if (!cachedChromiumExecutablePath) {
    cachedChromiumExecutablePath = chromium.executablePath().catch((error: unknown) => {
      cachedChromiumExecutablePath = null
      throw error
    })
  }
  return cachedChromiumExecutablePath
}

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timeoutId: ReturnType<typeof setTimeout> | undefined

  const timeoutPromise = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms)
  })

  try {
    return await Promise.race([promise, timeoutPromise])
  } finally {
    if (timeoutId) {
      clearTimeout(timeoutId)
    }
  }
}

export async function closePdfBrowser(browser: PdfGeneratorBrowser): Promise<void> {
  try {
    await withTimeout(browser.close(), 2000, 'browser.close')
  } catch {
    try {
      browser.process?.()?.kill('SIGKILL')
    } catch {
      // Ignore cleanup errors
    }
  }
}

async function closePdfPage(page: PdfGeneratorPage): Promise<void> {
  try {
    await withTimeout(page.close(), 2000, 'page.close')
  } catch {
    // Ignore cleanup errors
  }
}

export async function createPdfBrowser(): Promise<PdfGeneratorBrowser> {
  const useSparticuzChromium = Boolean(process.env.VERCEL) && process.platform === 'linux'

  if (useSparticuzChromium) {
    // Production: puppeteer-core drives the Chromium build made for serverless functions.
    const puppeteer = (await import('puppeteer-core')).default
    const chromium = (await import('@sparticuz/chromium')).default
    return puppeteer.launch({
      headless: true,
      args: chromium.args,
      executablePath: await getChromiumExecutablePath(chromium),
    })
  }

  // Local runs: full puppeteer, a dev dependency, finds the Chrome it downloaded on install.
  const puppeteer = (await import('puppeteer')).default
  return puppeteer.launch({
    headless: true,
    args: LOCAL_CHROMIUM_ARGS,
    executablePath: puppeteer.executablePath(),
  })
}

async function renderPdfFromHtml(
  browser: PdfGeneratorBrowser,
  html: string,
  pdfOptions: any,
  checks: { refuseClippedSheets?: boolean } = {}
): Promise<Buffer> {
  const page = (await browser.newPage()) as PdfGeneratorPage

  try {
    await page.setViewport({ width: 1200, height: 1600 })
    await page.setContent(html, {
      waitUntil: 'networkidle0',
      timeout: 30000,
    })

    await page.addStyleTag({
      content: `
        @media print {
          body { -webkit-print-color-adjust: exact; }
        }
      `,
    })

    if (checks.refuseClippedSheets) {
      // Measured as it will print, after fonts and images have loaded.
      await page.emulateMediaType('print')
      const clipped = (await page.evaluate(FIND_CLIPPED_SHEETS)) as number[]
      if (Array.isArray(clipped) && clipped.length > 0) throw new PdfSheetOverflowError(clipped)
    }

    const pdf = await page.pdf(pdfOptions)
    return Buffer.from(pdf)
  } finally {
    await closePdfPage(page)
  }
}

// Generate PDF from invoice
export async function generateInvoicePDF(
  invoice: InvoiceWithDetails,
  options: InvoicePdfOptions = {}
): Promise<Buffer> {
  let browser: PdfGeneratorBrowser | null = options.browser ?? null
  const shouldCloseBrowser = !browser

  try {
    if (!browser) {
      browser = await createPdfBrowser()
    }

    // Logo inlined from the bundle, not fetched over the network. See
    // getDocumentLogoDataUri: a URL here made the branding depend on this
    // function reaching its own public domain, and failed silently when it
    // could not.
    const html = generateCompactInvoiceHTML({
      invoice,
      logoUrl: getDocumentLogoDataUri(),
      documentKind: options.documentKind,
      remittance: options.remittance,
      creditNote: options.creditNote,
      deposit: options.deposit,
    })

    // Generate PDF with A4 format
    return await renderPdfFromHtml(browser, html, {
      format: 'A4',
      printBackground: true,
      preferCSSPageSize: false,
      margin: {
        top: '8mm',
        right: '8mm',
        bottom: '8mm',
        left: '8mm'
      },
      displayHeaderFooter: false
    })
  } catch (error) {
    console.error('Error generating invoice PDF:', error)
    throw new Error('Failed to generate PDF')
  } finally {
    if (browser && shouldCloseBrowser) {
      await closePdfBrowser(browser)
    }
  }
}

// Generate PDF from quote
export async function generateQuotePDF(
  quote: QuoteWithDetails,
  options: ExistingBrowserOptions = {}
): Promise<Buffer> {
  let browser: PdfGeneratorBrowser | null = options.browser ?? null
  const shouldCloseBrowser = !browser

  try {
    if (!browser) {
      browser = await createPdfBrowser()
    }

    // Inlined for the same reason as the invoice above.
    const html = generateCompactQuoteHTML({
      quote,
      logoUrl: getDocumentLogoDataUri(),
    })

    // Generate PDF
    return await renderPdfFromHtml(browser, html, {
      format: 'A4',
      printBackground: true,
      preferCSSPageSize: false,
      margin: {
        top: '8mm',
        right: '8mm',
        bottom: '8mm',
        left: '8mm'
      },
      displayHeaderFooter: false
    })
  } catch (error) {
    console.error('Error generating quote PDF:', error)
    throw new Error('Failed to generate PDF')
  } finally {
    if (browser && shouldCloseBrowser) {
      await closePdfBrowser(browser)
    }
  }
}

// Helper function to generate PDF with custom HTML
export async function generatePDFFromHTML(
  html: string,
  pdfOptions?: any,
  options: ExistingBrowserOptions = {}
): Promise<Buffer> {
  let browser: PdfGeneratorBrowser | null = options.browser ?? null
  const shouldCloseBrowser = !browser

  try {
    if (!browser) {
      browser = await createPdfBrowser()
    }

    return await renderPdfFromHtml(browser, html, {
      format: 'A4',
      printBackground: true,
      preferCSSPageSize: false,
      margin: {
        top: '15mm',
        right: '15mm',
        bottom: '15mm',
        left: '15mm'
      },
      ...pdfOptions
    }, { refuseClippedSheets: options.refuseClippedSheets })
  } catch (error) {
    // Not a generator fault: the document itself does not fit. The caller needs to know which.
    if (error instanceof PdfSheetOverflowError) throw error
    console.error('Error generating PDF from HTML:', error)
    throw new Error('Failed to generate PDF')
  } finally {
    if (browser && shouldCloseBrowser) {
      await closePdfBrowser(browser)
    }
  }
}
