import type { Db } from './db'
import type { Wallet } from '@arkade-os/sdk'
import type { SendTerms } from 'arkswap-core'
import { SqliteAtomicSwapRepository, SwapDirection } from './atomic'
import { AtomicInsufficientFunds, atomicSend } from './atomic/send'
import { decodeInvoice, NO_AMOUNT } from './lib/bolt11'
import type { NotifyFn } from './nostr/notifier'

/** The Lightning rail: arkswapd, for every amount (D11). Absent ⇒ the bridge runs Ark-only. */
export interface LightningRails {
  /** arkswapd's API base. */
  arkswapdUrl: string
  /** arkswapd's send terms, while its push channel is up (atomic/open.ts). */
  terms?: () => SendTerms | undefined
}

export interface LnSendDeps {
  lightning: LightningRails
  wallet: Wallet
  /** ASP (arkd) REST base — the atomic send's server params. */
  arkServerUrl: string
  /** sqlite handle — the atomic send persists its swaps for refund recovery. */
  db: Db
  notify?: NotifyFn
}

export interface LnSendResult {
  /** sats that left the wallet (invoice + fee) */
  amount: number
  preimage: string
  /** ark txid of the funding */
  txid: string
  /** the atomic swap behind it */
  swapId: string
}

/**
 * A payment the rail cannot call either way yet: arkswapd had the funding and
 * never answered, so it may still pay, or the funding itself was cut off and may
 * yet land. The caller must leave its ledger row pending — marking it failed
 * would release a reservation for money that may have moved. The atomic
 * reconcile resolves it from the swap row.
 */
export class LnSendUnresolved extends Error {}

/** Refused before any value moved (no swap funded). */
export class LnSendRefused extends Error {
  constructor(
    message: string,
    readonly insufficientFunds = false,
  ) {
    super(message)
  }
}

/**
 * Pay a BOLT11 over Lightning from the Ark wallet — the single LN-send entry
 * point (NWC pay_invoice, dashboard /send). Every amount goes through the
 * atomic send against arkswapd (D11): a shared vtxo arkswapd can claim only
 * with the preimage (= the invoice paid), else the funding comes back.
 */
export async function sendLightning(deps: LnSendDeps, invoice: string): Promise<LnSendResult> {
  let decoded
  try {
    decoded = decodeInvoice(invoice)
  } catch (e) {
    throw new LnSendRefused(`invalid BOLT11 invoice: ${(e as Error).message}`)
  }
  if (new SqliteAtomicSwapRepository(deps.db).getByPaymentHash(decoded.paymentHash)?.direction === SwapDirection.Receive) {
    throw new LnSendRefused("this is this wallet's own invoice — it can't pay itself")
  }
  const sats = decoded.amountSats ?? 0
  if (sats <= 0) throw new LnSendRefused(NO_AMOUNT)

  try {
    const r = await atomicSend(
      {
        wallet: deps.wallet,
        arkServerUrl: deps.arkServerUrl,
        db: deps.db,
        arkswapdUrl: deps.lightning.arkswapdUrl,
        terms: deps.lightning.terms,
        notify: deps.notify,
      },
      invoice,
      sats,
    )
    return { amount: r.amount, preimage: r.preimage, txid: r.txid, swapId: r.swapId }
  } catch (e) {
    if (e instanceof AtomicInsufficientFunds) throw new LnSendRefused(e.message, true)
    // A throw that leaves the swap ln_inflight means arkswapd had what it needs to
    // pay and never answered (a 503/502, a dropped connection): it may still pay.
    // One that leaves it at init means the funding couldn't be shown to have failed.
    const row = new SqliteAtomicSwapRepository(deps.db).getByPaymentHash(decoded.paymentHash)
    if (row?.direction === SwapDirection.Send && ['init', 'funded', 'ln_inflight'].includes(row.state)) {
      throw new LnSendUnresolved(`payment outcome unknown (${(e as Error).message}) — resolving in the background`)
    }
    throw e
  }
}
