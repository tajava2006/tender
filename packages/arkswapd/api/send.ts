import { createHash, randomBytes } from 'node:crypto'
import { hex } from '@scure/base'
import { DefaultVtxo, getAllNormalizedVtxos } from '@arkade-os/sdk'
import {
  AtomicVtxoScript,
  buildVhtlc,
  claimAlone,
  computeClaimSplit,
  decodePsbt,
  finishCancel,
  finishClaim,
  isVhtlcScript,
  policyFor,
  presignCancel,
  receivePreimageHorizon,
  SCRIPT_VERSION,
  sendOffer,
  verifyPresig,
  type AtomicOutput,
  type AtomicPresig,
  type SendTerms,
  type SharedVtxo,
  type SwapScript,
} from 'arkswap-core'
import { lnPaymentIsDead } from '../cancel_gate.ts'
import type { SwapKnobs } from '../config.ts'
import { hrpOf, type ArkSigner } from '../ark/signer.ts'
import { LndError, type LndClient } from '../lnd/client.ts'
import type { Logger } from '../log.ts'
import { sameInvoice } from '../lnd/internal.ts'
import { maxCltvBlocks, sendWindowSecs } from '../send_window.ts'
import { DuplicatePaymentHash, type NewSwap, type SwapRow, type SwapStore } from '../store.ts'
import type { ServerSendState } from '../state.ts'
import { badRequest, HttpError, NotSubmitted, requireScriptVersion, validateArgs, xOnlyHex, type SwapLocks } from './http_error.ts'

// Atomic SEND (ARK → LN), any amount (D11), server side. We are the CLAIMER
// and commit no capital: the user funds the swap script, we verify, pay the
// invoice, and claim `a` (+ fee) with the revealed preimage. Request/response
// shapes are the Boltz fork's.
//
// Two scripts (arkswap-core PROTOCOL.md). Dust+ rides the SDK's VHTLC: our claim
// needs no presig (the preimage is the consent), and its unilateralClaim leaf
// matures before the funder's own, so a funder who unrolls while holding our
// HTLC still loses the race on chain — d_s is sized for that (vhtlc.ts S1).
// Sub-dust keeps the 4-leaf script, where the claimer has no unilateral path:
// there the exposure is < dust, as it always was (F32 🚫, original bound).
//
// Two deliberate departures from the fork:
//  - F25: a thrown sendPayment is "outcome unknown". The row stays ln_inflight
//    and the client gets a 503; resolveInflight decides from LND's own record.
//  - F26: fund, cancel and resolve take a per-swap lock. In the fork a cancel
//    arriving while /send/fund was between its ln_inflight write and
//    sendPayment found no LND record, co-signed the unwind, and the payment
//    then went out with nothing left to claim.

const nowSecs = () => Math.floor(Date.now() / 1000)
const sha256Hex = (h: string) => createHash('sha256').update(Buffer.from(h, 'hex')).digest('hex')
const timelockType = (v: bigint): 'seconds' | 'blocks' => (v >= 512n ? 'seconds' : 'blocks')

/** The Boltz routing-fee rule: 0.35% with a 121-sat floor (the floor up to 34,571 sats). */
export const routingFeeLimitSat = (amountSat: number): number => Math.max(Math.ceil(amountSat * 0.0035), 121)


/**
 * How long /send/fund waits for the funding to show up. A wallet tells us of it
 * as it sends the finalize, so the coin is about one of its round trips to arkd
 * away. Bounded in number too: a request held open costs its caller nothing.
 */
const FUNDING_WAIT_MS = 5_000
const MAX_FUNDING_WAITERS = 32

/**
 * How far the T of an /send/open may be from ours. It is the wallet's word for
 * when it built the tx, on our clock (SendTerms.nowSecs), so this also bounds how
 * late a request held up on its way is still submitted: well inside the ten
 * minutes after which the wallet writes the tx off (src/submits.ts).
 */
const OPEN_SLACK_SECS = 120

/** The same /send/open again, after its answer got lost: the row it wrote, term for term. */
const isSameSend = (row: SwapRow, s: NewSwap): boolean =>
  row.id === s.id &&
  row.userPubkey === s.userPubkey &&
  row.refundLocktime === s.refundLocktime &&
  row.feeSats === s.feeSats &&
  JSON.stringify(row.vhtlc) === JSON.stringify(s.vhtlc ?? null)

const CANCELLABLE: readonly ServerSendState[] = ['init', 'funded', 'ln_inflight', 'failed', 'refund_wait']

export interface SendDeps {
  store: SwapStore
  signer: ArkSigner
  lnd: Pick<LndClient, 'decodeInvoice' | 'getInfo' | 'queryRoutes' | 'sendPayment' | 'trackPayment'>
  knobs: SwapKnobs
  log: Logger
  locks: SwapLocks
  emit: (swapId: string, state: string) => void
}

export class SendService {
  private fundingWaiters = 0

  constructor(private readonly d: SendDeps) {}

  private get windowCfg() {
    const k = this.d.knobs
    return { sendWindow: k.sendWindowSecs, payMargin: k.payMarginSecs, blockTime: k.blockTimeSecs }
  }

  /** Relative cltv of the tightest route to the payee, or undefined — never a gate. */
  private async routeCltvDelta(
    decoded: Awaited<ReturnType<SendDeps['lnd']['decodeInvoice']>>,
    amountSat: number,
  ): Promise<number | undefined> {
    try {
      const [info, routes] = await Promise.all([
        this.d.lnd.getInfo(),
        this.d.lnd.queryRoutes(decoded.destination, Math.max(amountSat, 1), {
          cltvLimit: maxCltvBlocks(this.windowCfg),
          finalCltvDelta: decoded.cltvExpiry,
          routeHints: decoded.routeHints,
        }),
      ])
      if (routes.length === 0) return undefined
      // LND's total_time_lock is an ABSOLUTE height; the pay limit is a delta.
      const lowest = routes.reduce((m, r) => Math.min(m, r.totalTimeLock), Infinity)
      const delta = Math.ceil(lowest - info.blockHeight)
      return Number.isFinite(delta) && delta > 0 ? delta : undefined
    } catch (e) {
      this.d.log.debug(`send: route query failed, using the full window: ${(e as Error).message}`)
      return undefined
    }
  }

  /** The invoice as LND reads it, beside what arkd says our scripts depend on. */
  private async price(invoice: string) {
    const decoded = await this.d.lnd.decodeInvoice(invoice).catch((e: Error) => {
      if (e instanceof LndError && e.unreachable) throw e
      throw badRequest(`invalid invoice: ${e.message}`)
    })
    const amount = decoded.valueSat
    const info = await this.d.signer.getInfo()
    if (amount <= 0) throw badRequest(`amount ${amount} must be positive`)
    return { decoded, amount, info, dust: Number(info.dust), policy: policyFor(Number(info.unilateralExitDelay), info.network) }
  }

  /** What `amount` gets on a window of `windowSecs` from `nowSecs`. */
  private offer(policy: ReturnType<typeof policyFor>, a: { amount: number; dust: number; windowSecs: number; nowSecs: number }) {
    const { sendFeePercent: feePercent, payMarginSecs, blockTimeSecs } = this.d.knobs
    return sendOffer(policy, { ...a, feePercent, payMarginSecs, blockTimeSecs })
  }

  async init(body: unknown) {
    const args = validateArgs(body, [
      { name: 'invoice', type: 'string' },
      { name: 'userPubkey', type: 'string' },
      { name: 'scriptVersion', type: 'number', optional: true },
    ])
    const scriptVersion = requireScriptVersion(args.scriptVersion)
    const invoice = args.invoice as string
    const userPubkey = xOnlyHex('userPubkey', args.userPubkey)
    const { signer, store, knobs } = this.d

    const { decoded, amount: a, info, dust, policy } = await this.price(invoice)

    // Idempotent init (F17): an unfunded init for this invoice with T still well
    // ahead is handed back as-is, so a client that failed before funding can retry.
    let swap = store.getByPaymentHash(decoded.paymentHash, 'send')
    if (swap) {
      if (!(swap.state === 'init' && swap.refundLocktime > nowSecs() + knobs.payMarginSecs && swap.scriptVersion === scriptVersion)) {
        throw badRequest(`invoice already has an atomic swap in progress (${swap.state})`)
      }
      // Its script is built on the other wallet's key: funded by this one, the
      // coin would sit where neither fund nor cancel can find it, until T.
      if (swap.userPubkey !== userPubkey) throw badRequest('invoice already has an atomic swap, opened by another wallet')
    } else {
      // One of our own receive invoices: paid here, not over Lightning
      // (lnd/internal.ts), on the receive's preimage — so T must outlast the
      // latest that can surface, not a route. Not capped by sendWindowSecs:
      // that window is a CLTV budget, and nothing routes here.
      const own = store.getByPaymentHash(decoded.paymentHash, 'receive')
      const internal = own !== undefined && sameInvoice(own.invoice, invoice)
      if (internal && (own.state !== 'invoice_issued' || own.internalSend)) {
        throw badRequest(`this invoice is no longer payable (${own.internalSend ? 'being paid' : own.state})`)
      }
      const id = randomBytes(16).toString('hex')
      const window = internal
        ? receivePreimageHorizon(policy, { refundLocktime: own.refundLocktime, refundNoReceiverDelaySecs: own.vhtlc?.refundNoReceiverDelaySecs }) +
          knobs.payMarginSecs -
          nowSecs()
        : sendWindowSecs(await this.routeCltvDelta(decoded, a), this.windowCfg)
      if (internal) this.d.log.debug(`send ${id}: pays our own receive ${own.id} — T sized to ${window}s past its preimage horizon`)
      else if (window < knobs.sendWindowSecs) this.d.log.debug(`send ${id}: T sized to ${window}s from the measured route`)
      try {
        swap = store.create({
          id,
          direction: 'send',
          paymentHash: decoded.paymentHash,
          amount: a,
          ...this.offer(policy, { amount: a, dust, windowSecs: window, nowSecs: nowSecs() }),
          userPubkey,
          selfDelay: info.unilateralExitDelay,
          invoice,
          scriptVersion,
        })
      } catch (e) {
        if (e instanceof DuplicatePaymentHash) throw badRequest(`invoice already has an atomic swap in progress: ${e.message}`)
        throw e
      }
      this.d.emit(swap.id, 'init')
    }

    const delay = swap.selfDelay!.toString()
    return {
      swapId: swap.id,
      boltzPubkey: hex.encode(await signer.xOnlyPublicKey()),
      refundLocktime: swap.refundLocktime,
      exitDelay: delay,
      // Our own script's delay. Equal to exitDelay now that the key is ours
      // alone; kept as its own field because the client reads it.
      boltzScriptDelay: delay,
      feeSats: swap.feeSats,
      dust,
      vtxoMin: Number(info.vtxoMinAmount),
      // 'vhtlc': fund the VHTLC built from these delays + refundLocktime (we are
      // its receiver, boltzPubkey); no presig. 'atomic4': the 4-leaf flow.
      script: swap.vhtlc ? 'vhtlc' : 'atomic4',
      scriptVersion: swap.scriptVersion,
      ...(swap.vhtlc ? { vhtlc: swap.vhtlc } : {}),
    }
  }

  /**
   * init and the funding's submit in one request: the wallet works our offer out
   * for itself (SendTerms) and hands over the funding tx. We pass it on to arkd,
   * and arkd's answer back unread. A submit arkd has taken can't be undone, so
   * every reason to refuse is looked for first; until then the error is
   * NotSubmitted. The checkpoints come without the funder's signature, which goes
   * to arkd alone, with the finalize (F46).
   */
  async open(body: unknown): Promise<{ status: number; text: string }> {
    const tx = await this.checkOpen(body).catch((e: Error) => {
      throw new NotSubmitted(e)
    })
    return this.d.signer.submitFor(tx).catch((e: Error) => {
      throw new HttpError(502, `arkd gave no answer (${e.message}) — it may have taken the tx`)
    })
  }

  private async checkOpen(body: unknown): Promise<{ arkTx: string; checkpoints: string[]; digest: string }> {
    const args = validateArgs(body, [
      { name: 'swapId', type: 'string' },
      { name: 'invoice', type: 'string' },
      { name: 'userPubkey', type: 'string' },
      { name: 'scriptVersion', type: 'number', optional: true },
      { name: 'refundLocktime', type: 'number' },
      { name: 'feeSats', type: 'number' },
      { name: 'arkTx', type: 'string' },
      { name: 'checkpoints', type: 'object' },
      { name: 'digest', type: 'string' },
    ])
    const { swapId: id, invoice, refundLocktime, arkTx, digest } = args as Record<string, string> & { refundLocktime: number }
    const checkpoints = args.checkpoints as string[]
    if (!/^[0-9a-f]{32}$/.test(id!)) throw badRequest('invalid parameter: swapId')
    if (!Number.isInteger(refundLocktime)) throw badRequest('invalid parameter: refundLocktime')
    if (!Array.isArray(checkpoints) || !checkpoints.every((c) => typeof c === 'string')) throw badRequest('invalid parameter: checkpoints')
    if (!/^[\x21-\x7e]{1,128}$/.test(digest!)) throw badRequest('invalid parameter: digest') // a header on our request
    const { store, knobs } = this.d

    const { decoded, amount, info, dust, policy } = await this.price(invoice!)
    const swap: NewSwap = {
      id: id!,
      direction: 'send',
      paymentHash: decoded.paymentHash,
      amount,
      ...this.offer(policy, { amount, dust, windowSecs: knobs.sendWindowSecs, nowSecs: refundLocktime - knobs.sendWindowSecs }),
      userPubkey: xOnlyHex('userPubkey', args.userPubkey),
      selfDelay: info.unilateralExitDelay,
      invoice: invoice!,
      scriptVersion: requireScriptVersion(args.scriptVersion),
    }
    if (args.feeSats !== swap.feeSats) throw badRequest(`the fee is ${swap.feeSats} sats now, not ${args.feeSats}`)

    // Keys, delays, version: a wallet that reckoned with anything else than we do
    // pays another script.
    const ctx = await this.context(swap)
    const shared = decodePsbt(arkTx!).getOutput(0)
    if (!shared.script || hex.encode(shared.script) !== hex.encode(ctx.script.pkScript)) throw badRequest("the funding doesn't pay this swap's script on our terms")
    const value = Number(shared.amount)
    if (value < amount + swap.feeSats!) throw badRequest(`funding ${value} < amount ${amount} + fee ${swap.feeSats}`)
    ctx.claimOutputs(value) // throws on a 4-leaf value that can't be split

    // Nothing below waits, so what it finds still holds when the row is written.
    const off = refundLocktime - (nowSecs() + knobs.sendWindowSecs)
    if (Math.abs(off) > OPEN_SLACK_SECS) throw badRequest(`T is ${off}s off ours: late on its way, or on another clock`)
    if (sameInvoice(store.getByPaymentHash(swap.paymentHash, 'receive')?.invoice, invoice)) {
      throw badRequest('one of our own invoices: its T comes from /send/init')
    }
    const there = store.getByPaymentHash(swap.paymentHash, 'send')
    if (there && !(there.state === 'init' && isSameSend(there, swap))) throw badRequest(`invoice already has an atomic swap in progress (${there.state})`)
    // Written before arkd has the tx: whoever lost our answer can still cancel.
    if (!there) {
      store.create(swap)
      this.d.emit(swap.id, 'init')
    }
    return { arkTx: arkTx!, checkpoints, digest: digest! }
  }

  /** What a wallet needs to open a send without asking first. */
  async terms(): Promise<SendTerms> {
    const k = this.d.knobs
    return {
      pubkey: hex.encode(await this.d.signer.xOnlyPublicKey()),
      scriptVersion: SCRIPT_VERSION,
      feePercent: k.sendFeePercent,
      windowSecs: k.sendWindowSecs,
      payMarginSecs: k.payMarginSecs,
      blockTimeSecs: k.blockTimeSecs,
      nowSecs: nowSecs(),
    }
  }

  /** Everything a send's script and split depend on, rebuilt from the row alone. */
  private async context(swap: SwapRow | NewSwap) {
    const { signer } = this.d
    const info = await signer.getInfo()
    const server = await signer.serverXOnly()
    const delay = swap.selfDelay!
    const user = hex.decode(swap.userPubkey)
    const own = await signer.xOnlyPublicKey()
    const script: SwapScript = swap.vhtlc
      ? buildVhtlc({
          sender: user,
          receiver: own,
          server,
          paymentHash: hex.decode(swap.paymentHash),
          timeouts: { refundLocktime: swap.refundLocktime, ...swap.vhtlc },
          version: swap.scriptVersion,
        })
      : new AtomicVtxoScript({
          funder: user,
          claimer: own,
          server,
          paymentHash: hex.decode(swap.paymentHash),
          refundLocktime: BigInt(swap.refundLocktime),
          exitDelay: delay,
          version: swap.scriptVersion,
        })
    const funderAddress = new DefaultVtxo.Script({
      pubKey: user,
      serverPubKey: server,
      csvTimelock: { type: timelockType(delay), value: delay },
    }).address(hrpOf(info), server)
    const claimerAddress = await signer.receiveAddress(delay)
    // What the claim pays: the 4-leaf split (a + fee to us, the rest back to the
    // funder), or the whole VHTLC to us — its funding already left the change
    // in the funding tx.
    const claimOutputs = (fundingValue: number): AtomicOutput[] =>
      swap.vhtlc
        ? [{ script: claimerAddress.pkScript, amount: BigInt(fundingValue) }]
        : computeClaimSplit({
            funderAddress,
            claimerAddress,
            fundingValue,
            amount: swap.amount,
            dust: Number(info.dust),
            feeSats: swap.feeSats ?? 0,
          }).outputs
    return { info, user, script, claimOutputs, unroll: await signer.serverUnroll() }
  }

  async fund(body: unknown) {
    const args = validateArgs(body, [
      { name: 'swapId', type: 'string' },
      { name: 'presigs', type: 'object', optional: true },
      { name: 'fundingOutpoint', type: 'string', optional: true },
    ])
    const swapId = args.swapId as string
    const release = this.d.locks.tryAcquire(swapId)
    if (!release) throw badRequest(`swap ${swapId} is busy (a fund or cancel is in flight)`)
    try {
      return await this.fundLocked(swapId, args.presigs as AtomicPresig | undefined, args.fundingOutpoint as string | undefined)
    } finally {
      release()
    }
  }

  private async fundLocked(swapId: string, presig: AtomicPresig | undefined, fundingOutpoint: string | undefined) {
    const { store, signer, knobs } = this.d
    const swap = store.get(swapId)
    if (!swap || swap.direction !== 'send') throw badRequest(`unknown send swap ${swapId}`)
    if (swap.state !== 'init') throw badRequest(`swap ${swapId} is ${swap.state}, not fundable`)

    const ctx = await this.context(swap)
    // Verify-before-act: arkd's indexer says where the funding is, not the client.
    const funding = await this.awaitFunding(async () => {
      const atShared = await getAllNormalizedVtxos(signer.indexer, [hex.encode(ctx.script.pkScript)], { spendableOnly: true })
      return atShared.find((v) =>
        fundingOutpoint !== undefined ? `${v.txid}:${v.vout}` === fundingOutpoint : v.value >= swap.amount,
      )
    })
    if (!funding) throw badRequest(`no funding vtxo at the shared script for swap ${swapId}`)
    const V = funding.value
    if (V < swap.amount + swap.feeSats) throw badRequest(`funding ${V} < amount ${swap.amount} + fee ${swap.feeSats}`)

    const shared: SharedVtxo = { txid: funding.txid, vout: funding.vout, value: V, script: ctx.script }
    const outputs = ctx.claimOutputs(V)
    if (!swap.vhtlc) {
      if (!presig) throw badRequest(`swap ${swapId} is a 4-leaf send: presigs required`)
      verifyPresig(shared, outputs, ctx.unroll, presig, ctx.user)
    }

    // init → funded is the serialization point against a duplicate /send/fund (F3).
    const won = store.transition(swapId, 'init', 'funded', {
      fundingOutpoint: `${funding.txid}:${funding.vout}`,
      fundingValue: V,
      presigs: swap.vhtlc ? null : JSON.stringify(presig),
    })
    if (!won) throw badRequest(`swap ${swapId} is already being funded (concurrent /send/fund) — ignoring duplicate`)
    this.d.emit(swapId, 'funded')

    // Never start a payment that could resolve after T: the funder could refund
    // AND the LN could settle.
    const remaining = swap.refundLocktime - knobs.payMarginSecs - nowSecs()
    if (remaining <= 0) {
      store.transition(swapId, 'funded', 'refund_wait')
      this.d.emit(swapId, 'refund_wait')
      throw badRequest(`too close to T (${remaining}s of margin) — not paying; user refunds after T`)
    }
    // Never past what the script's delays were sized for (S1): the T of an
    // /send/open may be a little further out than our window.
    const cltvLimit = Math.max(1, Math.min(maxCltvBlocks(this.windowCfg), Math.floor(remaining / knobs.blockTimeSecs)))

    store.transition(swapId, 'funded', 'ln_inflight')
    this.d.emit(swapId, 'ln_inflight')
    let pay: Awaited<ReturnType<SendDeps['lnd']['sendPayment']>>
    try {
      pay = await this.d.lnd.sendPayment(swap.invoice!, { cltvLimit, feeLimitSat: routingFeeLimitSat(swap.amount) })
    } catch (e) {
      this.d.log.warn(`send ${swapId}: LN payment outcome unknown (${(e as Error).message}) — staying ln_inflight`)
      throw new HttpError(503, `LN payment outcome unknown — poll /send/status (${(e as Error).message})`)
    }
    if (pay.status === 'FAILED') {
      store.transition(swapId, 'ln_inflight', 'failed')
      this.d.emit(swapId, 'failed')
      this.d.log.warn(`send ${swapId}: LN pay failed: ${pay.failureReason}`)
      return { status: 'failed', error: pay.failureReason }
    }
    const claimTxid = await this.claim(store.get(swapId)!, shared, outputs, ctx.unroll, presig ?? null, pay.preimage)
    return { status: 'claimed', preimage: pay.preimage, claimTxid }
  }

  /** `look` until it finds the coin, for up to FUNDING_WAIT_MS; just once when too many are waiting already. */
  private async awaitFunding<T>(look: () => Promise<T | undefined>): Promise<T | undefined> {
    const first = await look()
    if (first !== undefined || this.fundingWaiters >= MAX_FUNDING_WAITERS) return first
    this.fundingWaiters++
    try {
      const giveUp = Date.now() + FUNDING_WAIT_MS
      for (let wait = 50; Date.now() < giveUp; wait = Math.min(250, wait * 2)) {
        await new Promise((r) => setTimeout(r, wait))
        const found = await look()
        if (found !== undefined) return found
      }
      return undefined
    } finally {
      this.fundingWaiters--
    }
  }

  private async claim(
    swap: SwapRow,
    shared: SharedVtxo,
    outputs: AtomicOutput[],
    unroll: Awaited<ReturnType<ArkSigner['serverUnroll']>>,
    presig: AtomicPresig | null,
    preimage: string,
  ): Promise<string> {
    if (sha256Hex(preimage) !== swap.paymentHash) throw new Error(`send ${swap.id}: LND preimage does not hash to the payment hash`)
    const { signer } = this.d
    if (!isVhtlcScript(shared.script) && !presig) throw new Error(`send ${swap.id}: 4-leaf claim without the funder's presig`)
    let claimTxid: string
    try {
      claimTxid = isVhtlcScript(shared.script)
        ? await claimAlone(shared, outputs, unroll, signer.identity, hex.decode(preimage), signer)
        : await finishClaim(shared, outputs, unroll, presig!, signer.identity, hex.decode(preimage), signer)
    } catch (e) {
      // Paid but not yet claimed (arkd down, F6): the row stays ln_inflight and
      // resolveInflight retries with the preimage LND keeps.
      throw new HttpError(502, `paid, claim pending (will retry): ${(e as Error).message}`)
    }
    this.d.store.transition(swap.id, 'ln_inflight', 'claimed', { preimage })
    this.d.emit(swap.id, 'claimed')
    this.d.log.info(`send ${swap.id}: claimed ${swap.amount}+${swap.feeSats} sats (arkTx ${claimTxid})`)
    return claimTxid
  }

  /**
   * Settle an ln_inflight send from LND's own record (the resume scan, and the
   * F25 path after a dropped payment stream). A snapshot, never the blocking
   * form, so one long HTLC cannot stall the scan (F13). Skips a swap another
   * call holds — above all a /send/fund that has not reached LND yet, whose
   * NOT_FOUND would otherwise be misread as "never sent".
   */
  async resolveInflight(swapId: string): Promise<ServerSendState | undefined> {
    const release = this.d.locks.tryAcquire(swapId)
    if (!release) return undefined
    try {
      const swap = this.d.store.get(swapId)
      if (!swap || swap.direction !== 'send' || swap.state !== 'ln_inflight') return undefined
      let tracked: Awaited<ReturnType<SendDeps['lnd']['trackPayment']>>
      try {
        tracked = await this.d.lnd.trackPayment(swap.paymentHash)
      } catch {
        return undefined // LND silent — ask again next pass
      }
      // Nothing in LND and nobody holding the lock: the pay never went out (we
      // crashed before it, or LND refused the request). Terminal, safe to cancel.
      if (!tracked.found || tracked.payment.status === 'FAILED') {
        if (tracked.found && tracked.payment.htlcs.some((h) => h.status === 'IN_FLIGHT')) return undefined
        this.d.store.transition(swapId, 'ln_inflight', 'failed')
        this.d.emit(swapId, 'failed')
        return 'failed'
      }
      if (tracked.payment.status !== 'SUCCEEDED') return undefined
      const ctx = await this.context(swap)
      const [txid, vout] = swap.fundingOutpoint!.split(':')
      const shared: SharedVtxo = { txid: txid!, vout: Number(vout), value: swap.fundingValue!, script: ctx.script }
      const presig = swap.presigs ? (JSON.parse(swap.presigs) as AtomicPresig) : null
      await this.claim(swap, shared, ctx.claimOutputs(swap.fundingValue!), ctx.unroll, presig, tracked.payment.preimage)
      return 'claimed'
    } finally {
      release()
    }
  }

  /**
   * The cooperative cancel: our half of a tx that hands the whole funding back.
   * With `signOnly` we return our two signatures and the funder submits — it
   * keeps its own until the server has signed (F46). A wallet from before that
   * sends its half (`presigs`) and we submit.
   */
  async cancel(body: unknown) {
    const args = validateArgs(body, [
      { name: 'swapId', type: 'string' },
      { name: 'fundingOutpoint', type: 'string' },
      { name: 'outputs', type: 'object' },
      { name: 'presigs', type: 'object', optional: true },
      { name: 'signOnly', type: 'boolean', optional: true },
    ])
    const swapId = args.swapId as string
    const signOnly = args.signOnly === true
    if (!signOnly && args.presigs === undefined) throw badRequest('undefined parameter: presigs')
    const outputs = args.outputs as { script: string; amount: number }[]
    if (!Array.isArray(outputs) || outputs.length === 0) throw badRequest('outputs must be a non-empty array')

    const swap = this.d.store.get(swapId)
    if (!swap || swap.direction !== 'send') throw badRequest(`unknown send swap ${swapId}`)
    // Signing again after `cancelled` is how a funder whose answer got lost, or
    // whose submit was cut off, finishes: the row can't be paid any more, and
    // whatever outputs it names, only its own signature moves the coin.
    const cancellable = (state: string): boolean =>
      CANCELLABLE.includes(state as ServerSendState) || (signOnly && state === 'cancelled')
    if (!cancellable(swap.state)) {
      return { status: swap.state, error: `swap is ${swap.state} — not cancellable` }
    }
    const release = this.d.locks.tryAcquire(swapId)
    if (!release) return { status: 'refused', error: 'a fund or cancel for this swap is in flight' }
    try {
      const fresh = this.d.store.get(swapId)!
      if (!cancellable(fresh.state)) {
        return { status: fresh.state, error: `swap is ${fresh.state} — not cancellable` }
      }
      const verdict = await lnPaymentIsDead(this.d.lnd, fresh.paymentHash)
      if (!verdict.dead) {
        // Not an error: the funder keeps the T refund it already had.
        this.d.log.debug(`send ${swapId}: refusing cooperative cancel — ${verdict.reason}`)
        return { status: 'refused', error: verdict.reason }
      }

      const ctx = await this.context(fresh)
      const [txid, voutStr] = String(args.fundingOutpoint).split(':')
      const vout = Number(voutStr)
      // signOnly: spent too. arkd marks the coin spent when it takes the cancel, and
      // one cut off before its finalize needs our signature once more.
      const atShared = await getAllNormalizedVtxos(this.d.signer.indexer, [hex.encode(ctx.script.pkScript)], signOnly ? {} : { spendableOnly: true })
      const funding = atShared.find((v) => v.txid === txid && v.vout === vout)
      if (!funding) throw badRequest(`no spendable funding vtxo at the shared script for swap ${swapId}`)

      // Where the value goes is the funder's call — it is their coin, and our
      // claim right is what is being surrendered. Only pin the total, so
      // nothing is burned or smuggled out in the same tx.
      const outs: AtomicOutput[] = outputs.map((o) => ({ script: hex.decode(o.script), amount: BigInt(o.amount) }))
      const total = outs.reduce((n, o) => n + Number(o.amount), 0)
      if (total !== funding.value) throw badRequest(`cancel outputs sum ${total} != shared value ${funding.value}`)

      const shared: SharedVtxo = { txid: txid!, vout, value: funding.value, script: ctx.script }
      if (signOnly) {
        // The row first: once our half is out, this swap must never be paid.
        if (fresh.state !== 'cancelled') {
          if (!this.d.store.transition(swapId, fresh.state, 'cancelled')) throw new Error(`send ${swapId} moved while its cancel was being signed`)
          this.d.emit(swapId, 'cancelled')
          this.d.log.info(`send ${swapId}: cancelled — signing ${funding.value} sats back to the funder`)
        }
        return { status: 'cancelled', cosig: await presignCancel(shared, outs, ctx.unroll, this.d.signer.identity) }
      }
      const cancelTxid = await finishCancel(shared, outs, ctx.unroll, args.presigs as AtomicPresig, this.d.signer.identity, this.d.signer)
      this.d.store.transition(swapId, fresh.state, 'cancelled')
      this.d.emit(swapId, 'cancelled')
      this.d.log.info(`send ${swapId}: cooperatively cancelled (arkTx ${cancelTxid}) — ${funding.value} sats back to the funder`)
      return { status: 'cancelled', cancelTxid }
    } finally {
      release()
    }
  }

  /** The fee rule, so a client can price a send before init (the routing cost is ours, not the payer's). */
  fees() {
    return { feePercent: this.d.knobs.sendFeePercent }
  }

  status(query: unknown) {
    const { swapId } = validateArgs(query, [{ name: 'swapId', type: 'string' }])
    const swap = this.d.store.get(swapId as string)
    if (!swap) throw badRequest(`unknown swap ${swapId}`)
    return { state: swap.state, preimage: swap.preimage ?? undefined }
  }
}
