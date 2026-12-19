import { isNotYetDue, offersEarlyRefresh, type EarlyRefreshQuote } from 'arkswap-core'
import type { RefreshOutcome } from './refresh'

// Refreshing before it is due, for a fee (the price: arkswap-core's
// early_refresh.ts). Money received from someone else stays unconfirmed until
// a refresh, so a user may want one now.
//
// Rules the code below holds to:
//  - what can be free is free: the paid path always asks for the free refresh
//    first (payForRefresh), right before paying;
//  - only an answered offer pays, once, and never more than it showed
//    (OfferBook). Nothing automatic comes through here — the auto-refresh and
//    the SDK's renewal settle without a fee.

/**
 * The offer last shown. Answering one uses it up, so a form sent twice, or
 * again from the browser's history, pays once; and what it showed is the most
 * it can be charged. In memory: after a restart the old page just gets a new
 * offer.
 */
export class OfferBook {
  private open: { id: string; feeSat: number } | null = null

  issue(feeSat: number): string {
    const id = crypto.randomUUID()
    this.open = { id, feeSat }
    return id
  }

  /** The fee agreed to, or null when `id` is not the offer last shown. */
  take(id: string): number | null {
    if (!this.open || this.open.id !== id) return null
    const { feeSat } = this.open
    this.open = null
    return feeSat
  }
}

export type PaidRefreshOutcome =
  /** The free refresh went through, or the server did not answer it: nothing paid. */
  | { kind: 'free'; outcome: RefreshOutcome }
  /** The price went up since the offer: nothing paid, show the new one. */
  | { kind: 'repriced'; quote: EarlyRefreshQuote }
  /** No early refresh to be had (the server stopped offering it, or too little money). */
  | { kind: 'unavailable'; quote: EarlyRefreshQuote | null }
  | { kind: 'paid'; quote: EarlyRefreshQuote; outcome: RefreshOutcome }

/**
 * An answered offer. Tries the free refresh once more first — the page may
 * have been open for days, and a coin near expiry must never cost anything —
 * and pays only when the server refuses that one for being early.
 */
export async function payForRefresh(args: {
  agreedFeeSat: number
  free: () => Promise<RefreshOutcome>
  quote: () => Promise<EarlyRefreshQuote | null>
  pay: (quote: EarlyRefreshQuote) => Promise<RefreshOutcome>
}): Promise<PaidRefreshOutcome> {
  const outcome = await args.free()
  if (outcome.kind !== 'rejected') return { kind: 'free', outcome }
  const message = outcome.err instanceof Error ? outcome.err.message : String(outcome.err)
  if (!isNotYetDue(message)) return { kind: 'free', outcome }
  if (!offersEarlyRefresh(message)) return { kind: 'unavailable', quote: null }

  const quote = await args.quote()
  if (!quote || !quote.enough) return { kind: 'unavailable', quote }
  if (quote.feeSat > args.agreedFeeSat) return { kind: 'repriced', quote }
  return { kind: 'paid', quote, outcome: await args.pay(quote) }
}
