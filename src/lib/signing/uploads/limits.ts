export const MAX_PDF_BYTES = 20 * 1024 * 1024
export const MAX_PDF_PAGES = 100
export const MAX_SIGNATURE_IMAGE_BYTES = 2 * 1024 * 1024
export const MAX_RECIPIENTS = 6
export const MAX_FIELDS = 200
export const MAX_TEXT_VALUE_LENGTH = 500
export const MAX_MESSAGE_LENGTH = 1000
export const SIGNATURE_IMAGE_MAX_WIDTH = 1200
export const SIGNATURE_IMAGE_MAX_HEIGHT = 400
export const ATTACH_LIMIT_BYTES = { graph: 3 * 1024 * 1024, resend: 10 * 1024 * 1024 } as const
export const COPY_LINK_DAYS = 30
export const SIGNED_DOCUMENTS_UPLOAD_PREFIX = 'signing_upload'

/**
 * The handwriting font for typed signatures: Allura Regular, SIL Open Font Licence 1.1 (plan A.1 c).
 * The file is NOT in the repository yet: the owner has not approved the download. Nothing reads it
 * until Release 2, and nothing fails at build time without it. The Release 2 foundations agent
 * adds the file and OFL.txt here, a `next.config.mjs` outputFileTracingIncludes entry, an
 * @font-face named SIGNATURE_FONT_FAMILY in globals.css and src/lib/signing/uploads/font.ts.
 */
export const SIGNATURE_FONT_PATH = 'public/fonts/signing/Allura-Regular.ttf'
export const SIGNATURE_FONT_LICENCE_PATH = 'public/fonts/signing/OFL.txt'
export const SIGNATURE_FONT_FAMILY = 'Signing Script'
export const SIGNATURE_FONT_SOURCE_URL = 'https://raw.githubusercontent.com/google/fonts/main/ofl/allura/Allura-Regular.ttf'
export const SIGNATURE_FONT_LICENCE_URL = 'https://github.com/google/fonts/blob/main/ofl/allura/OFL.txt'
/** Size of the upstream file in bytes, to check the download against (plan A.1 c). */
export const SIGNATURE_FONT_EXPECTED_BYTES = 246632
