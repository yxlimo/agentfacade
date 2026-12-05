// lib/core/result.ts — the outcome of one write: a receipt, or a machine code
// plus the facts needed to debug it.
//
// Why here: the writers that live below the response layer (lib/platform/
// open-platforms.ts, lib/platform/providers.ts) have to answer "did it work, and
// if not which code" — and that layer must not know the admin API exists. The
// machine codes are the vocabulary the service layer and its callers share (the
// panel looks the text up by code), so the envelope lives below both. The
// mapping from a code to a Connect status is the admin API's own business and
// stays in lib/admin/error-codes.ts.
//
// The code is a type parameter: whoever returns a failure declares which codes
// it can emit, and adminError() takes the table that must be a superset. A typo
// in a code therefore fails to compile instead of reaching the panel.

/** The response header carrying the machine code. Fixed lowercase spelling. */
export const ERROR_CODE_HEADER = "buddy-error";

/** One success: a receipt meant for the log. */
export interface Success {
  ok: true;
  message: string;
}

/** One failure: a machine code plus the facts. */
export interface Failure<Code extends string = string> {
  ok: false;
  code: Code;
  /** Facts for debugging (English, with ids / field names / the upstream's own words) — not panel text. */
  message: string;
}

/** The outcome of one write. */
export type Result<Code extends string = string> = Success | Failure<Code>;
