// src/lib/cashing-up/database-error.ts

/**
 * The database's own cash-up refusals (20261219190000) start CASHUP_PERMISSION: or
 * CASHUP_WORKFLOW: followed by a sentence for the screen. Shown without the code and with a
 * capital letter; anything else
 * is passed on unchanged.
 */
export function cashupDatabaseError(error: unknown): unknown {
  const message = (error as { message?: unknown } | null)?.message;
  if (typeof message !== 'string') return error;
  const match = /^CASHUP_(?:PERMISSION|WORKFLOW): ([\s\S]+)$/.exec(message);
  if (!match) return error;
  const sentence = match[1];
  return new Error(sentence.charAt(0).toUpperCase() + sentence.slice(1));
}
