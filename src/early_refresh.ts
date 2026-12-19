import {
  ArkAddress,
  Estimator,
  isSubdust,
  toOffchainInputFeeParams,
  type NormalizedExtendedVirtualCoin,
  type OperatorInfo,
} from '@arkade-os/sdk'
import { hex } from '@scure/base'
import { isNotYetDue, type RefreshOutcome } from './refresh'

// Refreshing before it is due, for a fee.
//
// A refresh is free once a coin nears expiry; before that the Ark server
// refuses it, or anyone could make it pay for rounds forever. Money received
// from someone else stays unconfirmed until a refresh, though, so a user may
// want one now — and an intent that pays for its round is no burden. The
// server takes one for what it charges a withdrawal to the chain (same cost
// to it: a round, plus the amount locked until the old batch expires).
//
// Rules the code below holds to:
//  - what can be free is free: the paid path always asks for the free refresh
//    first (payForRefresh), right before paying;
//  - only an answered offer pays, once, and never more than it showed
//    (OfferBook). Nothing automatic comes through here — the auto-refresh and
//    the SDK's renewal settle without a fee.

/** arkd's own ceiling on an intent's inputs, as the SDK's settle() applies it. */
const MAX_INPUTS = 50

/** The server's refusal says so when it takes a fee instead (our arkd; stock arkd never does). */
export const offersEarlyRefresh = (message: string): boolean =>
  isNotYetDue(message) && /early settlement is accepted for a fee/i.test(message)

export interface EarlyRefreshQuote {
  inputs: NormalizedExtendedVirtualCoin[]
  /** Our own Ark address, where the coin comes back to. */
  address: string
  /** What goes in. */
  inputSat: number
  feeSat: number
  /** The one coin that comes back: inputSat − feeSat. */
  receiveSat: number
  /** The least that can go in — the fee plus `dustSat`, which is what would be left of it. */
  minInputSat: number
  dustSat: number
  /** inputSat reaches minInputSat. */
  enough: boolean
}

/**
 * What refreshing `vtxos` now would cost, at the server's withdrawal fee.
 * `vtxos` = wallet.getSpendableVtxos({ withRecoverable: true,
 * genericallySpendableOnly: true }), the set a free settle() folds. Null when
 * withdrawals are free: there is no price, so the server has no early refresh
 * either.
 */
export function quoteEarlyRefresh(
  arkInfo: OperatorInfo,
  vtxos: readonly NormalizedExtendedVirtualCoin[],
  address: string,
): EarlyRefreshQuote | null {
  const estimator = new Estimator(arkInfo.fees.intentFee)
  const ownScript = hex.encode(ArkAddress.decode(address).pkScript)
  const roundFee = (sat: number): number =>
    Number(estimator.evalOnchainOutput({ amount: BigInt(sat), script: ownScript }).satoshis)
  const max = arkInfo.vtxoMaxAmount ?? -1n

  // Same picks as settle(): largest first, up to the caps, nothing that costs
  // more to spend than it is worth.
  const inputs: NormalizedExtendedVirtualCoin[] = []
  let inputSat = 0
  let inputFeeSat = 0
  for (const v of [...vtxos].sort((a, b) => b.value - a.value)) {
    if (inputs.length >= MAX_INPUTS) break
    const fee = Number(estimator.evalOffchainInput(toOffchainInputFeeParams(v)).satoshis)
    if (fee >= v.value) continue
    if (max >= 0n && BigInt(inputSat + v.value) > max) continue
    inputs.push(v)
    inputSat += v.value
    inputFeeSat += fee
  }

  // Priced on the whole amount, like a full withdrawal. The server prices the
  // smaller output, so this covers it.
  const netSat = inputSat - inputFeeSat
  const feeOnOutput = roundFee(netSat)
  const dustSat = Number(arkInfo.dust)
  if (feeOnOutput <= 0 && roundFee(dustSat) <= 0) return null

  // A proportional fee moves with the amount: walk to where it settles.
  let minNetSat = dustSat + roundFee(dustSat)
  for (let i = 0; i < 16; i++) {
    const next = dustSat + roundFee(minNetSat)
    if (next === minNetSat) break
    minNetSat = next
  }

  const feeSat = inputFeeSat + feeOnOutput
  const receiveSat = inputSat - feeSat
  return {
    inputs,
    address,
    inputSat,
    feeSat,
    receiveSat,
    minInputSat: minNetSat + inputFeeSat,
    dustSat,
    enough: receiveSat > 0 && !isSubdust(BigInt(receiveSat), arkInfo.dust),
  }
}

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
