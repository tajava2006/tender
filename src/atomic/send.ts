import type { Db } from '../db'
import { hex } from '@scure/base'
import {
  ArkAddress,
  DefaultVtxo,
  RestArkProvider,
  RestIndexerProvider,
  type VirtualCoin,
  type Wallet,
} from '@arkade-os/sdk'
import { decodeInvoice } from '../lib/bolt11'
import {
  acceptedCancel,
  acceptedRefund,
  AtomicVtxoScript,
  buildVhtlc,
  checkSendOffer,
  classifyResume,
  completeCancel,
  computeClaimSplit,
  freshTxidAttempts,
  isBlocktimeLocked,
  isEligibleFundingInput,
  policyFor,
  presignClaim,
  refundSpend,
  sendFundingMinLifeSecs,
  serverUnrollScript,
  unrollDeadline,
  canTransition,
  SqliteAtomicSwapRepository,
  SwapDirection,
  type AtomicOutput,
  type AtomicPresig,
  type AtomicSwapRow,
  type SharedVtxo,
  type SwapScript,
  type VhtlcDelays,
} from './index'
import { maxSendFeeSats, SCRIPT_VERSION, type SendTerms } from 'arkswap-core'
import { warmPreflights } from '../preflight'
import { hasOpenSubmitTo, journaledServer, onFinalizing, submitVia, wasSubmittedTo } from '../submits'
import { HttpStatusError, postJson } from './http'
import { openOurselves, openVia } from './open'
import { confirmSpent as confirmClaimSpent, hrp, timelockType, toXOnly } from 'arkswap-core'
import { captureVtxo, expirySec, vtxoStatus } from '../exit/proof_sync'
import { makeExitCostOracle } from '../exit/cost_oracle'
import { gcOrphanProofs, getVaultVtxo, removeVtxo } from '../exit/vault'
import { findExitOp, shouldRetrySwapExit } from '../exit/ops'
import { sha256 } from '@noble/hashes/sha2.js'
import { selectSpendInputs } from 'arkswap-core'
import type { NotifyFn } from '../nostr/notifier'

// Bridge side of the atomic sub-dust SEND (ARK -> LN). The bridge is the funder
// (F): it funds a 4-leaf shared vtxo, pre-signs the claim split, and hands the
// presigs to arkswapd, which pays the invoice and claims its amount `a`. If arkswapd
// never pays, the bridge reclaims the full funding after T (refund executor,
// wired at boot). Trustless for the user: worst case is unilateral exit.
//
// The sub-dust branch of ln_send.ts, and the only one. Everything the bridge
// needs to verify is local — arkswapd can't take more than the pre-signed `a`.

export interface AtomicSendDeps {
  wallet: Wallet
  /** ASP (arkd) REST base — for server params + funding lookup. */
  arkServerUrl: string
  db: Db
  /** arkswapd's API base (no /v2 suffix). */
  arkswapdUrl: string
  /** arkswapd's send terms while it is known to be up (open.ts): with them a send doesn't ask for an offer first. */
  terms?: () => SendTerms | undefined
  /**
   * Esplora REST base (optional). When set, the refund path estimates the
   * chain's MTP before submitting — a submit while blocktime < T is not just
   * rejected, it poisons that arkTxid's event stream on arkd (see
   * collaborativeSpend), so not asking is better than asking early.
   */
  esploraUrl?: string
  /** Operator DM sink — fire-and-forget, never awaited on the swap path. */
  notify?: NotifyFn
  /**
   * Hand a vault vtxo to the exit engine. A send stuck past T — arkswapd gone
   * and the arkd signer refusing the T refund (PROTOCOL.md S4) — is unrolled
   * before its batch can be swept, and comes back through our lone leaf.
   */
  startExit?: (txid: string, vout: number) => void
}

export interface AtomicSendResult {
  /** sats that left the wallet net of the returned change (invoice amount + arkswapd feeSats) */
  amount: number
  preimage: string
  /** funding arkTxid */
  txid: string
  /** arkswapd swap id — lets the NWC ledger row link to the atomic swap for resize-safe reconcile */
  swapId: string
}

export interface InitResponse {
  swapId: string
  boltzPubkey: string
  refundLocktime: number
  exitDelay: string
  /**
   * BIP68 delay of arkswapd's OWN wallet script — its claim output must be built
   * with this, not exitDelay: they differ when boltz shares the fulmine wallet
   * key (fulmine pins its delay at wallet init — mainnet hardcode 605184).
   * Absent on older arkswapd → fall back to exitDelay.
   */
  boltzScriptDelay?: string
  /**
   * Fee (sats) arkswapd reserves in the claim split for fronting the LN routing
   * cost. Taken verbatim — the split must be byte-identical on both sides, so
   * mirroring a percent formula would risk ±1 ceil disagreements (= hard
   * presig rejection). Absent on older arkswapd → 0.
   */
  feeSats?: number
  dust: number
  vtxoMin: number
  /** 'vhtlc' (dust+, PROTOCOL.md): fund the VHTLC built from `vhtlc` + refundLocktime, no presig. Absent = 4-leaf. */
  script?: 'vhtlc' | 'atomic4'
  /** The hashlock version arkswapd built its script with; absent on an arkswapd that predates them (= 1). */
  scriptVersion?: number
  vhtlc?: VhtlcDelays
}

/**
 * The longest T we let arkswapd set on a send. It runs 90h (the window was
 * widened for an LSP route needing 435 blocks); a little slack above that.
 * checkSendOffer also caps d_s from it, so a server can't park our on-chain
 * fallback for weeks.
 */
export const MAX_ACCEPTED_SEND_WINDOW_SECS = 96 * 3600
/** arkswapd's pay margin and block time (its config, mirrored only to bound d_s). */
const ARKSWAPD_PAY_MARGIN_SECS = 600
const ARKSWAPD_BLOCK_SECS = 600

/** The send's script, rebuilt from its row: the VHTLC when the row carries its delays, else the 4-leaf. */
export function sendScriptForRow(swap: AtomicSwapRow, userXOnly: Uint8Array, serverXOnly: Uint8Array): SwapScript {
  const peer = toXOnly(hex.decode(swap.peerPubkey!))
  if (swap.vhtlc) {
    return buildVhtlc({
      sender: userXOnly,
      receiver: peer,
      server: serverXOnly,
      paymentHash: hex.decode(swap.paymentHash),
      timeouts: { refundLocktime: swap.refundLocktime, ...swap.vhtlc },
      version: swap.scriptVersion,
    })
  }
  return new AtomicVtxoScript({
    funder: userXOnly,
    claimer: peer,
    server: serverXOnly,
    paymentHash: hex.decode(swap.paymentHash),
    refundLocktime: BigInt(swap.refundLocktime),
    exitDelay: BigInt(swap.exitDelay!),
    version: swap.scriptVersion,
  })
}


/** Funding-input batch expiry must clear T by this (mirror of arkswapd's payMargin). */
const FUNDING_MARGIN_SECS = 600

/**
 * How often to offer the funding again after arkswapd looked for it too early:
 * once it is finalized the coin is moments away. (An arkswapd that waits for the
 * coin itself answers the first time.)
 */
const FUND_AGAIN_MS = [0, 500, 1_500]

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/**
 * How old a view of our coins may be to open a send on. The SDK keeps it current
 * (its event stream, and a poll a minute behind that) and writes our own spends
 * into it; a coin gone all the same is refused by the Ark server, and the send
 * starts over on a fresh read.
 */
const COINS_MAX_AGE_MS = 600_000

interface FundReply {
  status: string
  preimage?: string
  error?: string
}

/**
 * Swap ids a live atomicSend call is currently driving (F19). The
 * reconciler must skip these: the F15 pre-pass cannot tell a crash remnant
 * from a send inside its funding→setFundingOutpoint window (both read as
 * 'init' + no outpoint + coin on-chain), and markClaimed would race the live
 * flow's own 'claimed' transition — either steal makes the send throw
 * `illegal transition` mid-flight (mainnet 2026-07-29, a push-ws poke landing
 * in the window). Single-process, so a Set is the whole truth; the send
 * releases the id once it and any tail it left running (vault capture, the
 * post-payment claim bookkeeping) are done, so a genuine orphan (throw
 * mid-send) is recovered by the next reconcile tick exactly as before.
 * Exported for tests only.
 */
export const inflightSends = new Set<string>()

/** Refused before anything moved: no eligible coins sum to exactly a + fee or to at least a + fee + dust. */
export class AtomicInsufficientFunds extends Error {}

// confirmClaimSpent = the shared confirmSpent poll (verify-before-bookkeep, F4):
// arkswapd replying `status: 'claimed'` is NOT proof it spent our funding — only the
// indexer showing the outpoint spent is. Imported (aliased) from ./ark_util.

/**
 * What the shared coin holds, of the `total` the selected coins sum to. A VHTLC
 * takes exactly a + fee. A 4-leaf also carries our own change out through the
 * claim split, which has to be a coin of at least dust — and no more than that:
 * its presig is our signature on a checkpoint of the WHOLE coin, handed to
 * arkswapd before the server's is in our hands, so what we lock is what an
 * operator could keep (F46). The rest is change of the funding itself, unless
 * that would be sub-dust; then it all goes in. (total === a + fee: the coins were
 * exactly the price — how Lightning empties the wallet — and nothing comes back.)
 */
export function fundingValue(total: number, cost: number, dust: number, vhtlc: boolean): number {
  if (vhtlc || total === cost) return cost
  const rest = total - (cost + dust)
  return rest > 0 && rest < dust ? total : cost + dust
}

/**
 * Send an amount over LN through the atomic path (any size since D11). The bridge
 * funds a shared vtxo from its own vtxos (fundingValue), pre-signs the split if it
 * is a 4-leaf, then arkswapd pays + claims a (+ its advertised feeSats — it fronts
 * the LN routing cost). What the 4-leaf held above that comes back through the
 * claim as one regular vtxo; net wallet cost is a + fee.
 *
 * The hand-off to arkswapd leaves beside the funding's finalize, not after it: by
 * then the server has accepted and signed the funding, so the coin's outpoint is
 * settled, and arkswapd waits the moment it takes to appear.
 *
 * With arkswapd's terms at hand the send opens on them, a round trip sooner
 * (open.ts). If that is turned down, for whatever reason, it starts over with
 * everything read afresh: the terms, the coins and the server's info may each have
 * gone stale, and /send/init knows better on all of them.
 */
export async function atomicSend(
  deps: AtomicSendDeps,
  invoice: string,
  invoiceSats: number,
): Promise<AtomicSendResult> {
  const terms = deps.terms?.()
  if (terms) {
    const swapId = hex.encode(crypto.getRandomValues(new Uint8Array(16)))
    try {
      return await sendOnTurn(deps, invoice, invoiceSats, { swapId, terms })
    } catch (err) {
      // Its row stays from the moment anything may have been accepted (and then
      // there is no second try), and is gone when nothing was.
      if (new SqliteAtomicSwapRepository(deps.db).get(swapId)) throw err
      console.log(`atomic send: could not open on the known terms (${err instanceof Error ? err.message : err}) — asking arkswapd for an offer`)
    }
  }
  return sendOnTurn(deps, invoice, invoiceSats)
}

async function sendOnTurn(
  deps: AtomicSendDeps,
  invoice: string,
  invoiceSats: number,
  unasked?: { swapId: string; terms: SendTerms },
): Promise<AtomicSendResult> {
  const turn = fundingTurn(deps.wallet)
  try {
    return await fundAndPay(deps, invoice, invoiceSats, turn, unasked)
  } finally {
    turn.done() // for a send that ended before its funding did
  }
}

/** Funding spends made by each wallet's sends: the one under way, and how many are over. */
const fundings = new WeakMap<Wallet, { last?: Promise<void>; over: number }>()

/**
 * One send at a time between choosing coins and having spent them. Two zaps fired
 * together would otherwise choose the same coin, and the second be refused though
 * the first one's change could pay for it. The wallet queues the spends in any
 * case, so nobody waits longer for this.
 */
function fundingTurn(wallet: Wallet) {
  let state = fundings.get(wallet)
  if (!state) fundings.set(wallet, (state = { over: 0 }))
  const turns = state
  const overAtStart = turns.over
  let done = (): void => {}
  return {
    /** Resolves when it is this send's turn; true if coins read since the start may be spent by now. */
    take: async (): Promise<boolean> => {
      const ahead = turns.last
      const mine = new Promise<void>((resolve) => {
        done = () => {
          done = () => {}
          turns.over++
          if (turns.last === mine) turns.last = undefined
          resolve()
        }
      })
      turns.last = mine
      await ahead
      return turns.over !== overAtStart
    },
    done: () => done(),
  }
}

async function fundAndPay(
  deps: AtomicSendDeps,
  invoice: string,
  invoiceSats: number,
  turn: ReturnType<typeof fundingTurn>,
  unasked?: { swapId: string; terms: SendTerms },
): Promise<AtomicSendResult> {
  const indexer = new RestIndexerProvider(deps.arkServerUrl)
  const repo = new SqliteAtomicSwapRepository(deps.db)

  const paymentHash = decodeInvoice(invoice).paymentHash
  if (paymentHash === undefined) throw new Error('invoice has no payment hash')
  const H = hex.decode(paymentHash)
  const a = invoiceSats

  const userXOnly = toXOnly(await deps.wallet.identity.xOnlyPublicKey())

  // The server params, the offer and our coins don't depend on one another, so
  // they are asked for together: from a phone each is a round trip through the
  // operator's tunnel, and asked one after another they stood in front of every
  // payment. Asking for the offer before the params came back costs nothing if
  // they then fail — init commits no capital, and a retry of the same invoice
  // gets the same unfunded row back (F17).
  //
  // 1. init — arkswapd returns its pubkey + T + d.
  //
  // Coin source is the WALLET, not a raw indexer read: getSpendableVtxos is
  // where the SDK masks inputs a concurrent spend has already claimed (its
  // pending-spend set), plus contract-locked, pending-recovery, held and
  // intent-locked coins, and unrolled ones. Reading the indexer directly opted
  // out of that, so two zaps fired at once each saw the same coin as free.
  // (SDK 0.5 port: 0.4 read getVtxos here; 0.5's getVtxos is the raw
  // reporting read and must not feed send({ selectedVtxos }).)
  //
  // The info comes from the wallet's own provider, which keeps it (src/wallet.ts):
  // that is what makes arkd refuse the funding if what we built the script from
  // has gone stale.
  //
  // Opening unasked, all three are already here: arkswapd's answer is worked out
  // from its terms, and the coins are the SDK's own view of them.
  const readCoins = (maxSyncAgeMs?: number) => deps.wallet.getSpendableVtxos({ withRecoverable: false, maxSyncAgeMs })
  const userPubkey = hex.encode(userXOnly)
  warmPreflights(deps.arkServerUrl, unasked ? ['finalize'] : ['submit', 'finalize'])
  const { info, init, coinsAtStart } = unasked
    ? { ...(await openOurselves(deps.wallet, unasked.terms, unasked.swapId, a)), coinsAtStart: undefined }
    : await Promise.all([
        deps.wallet.arkProvider.getInfo(),
        postJson<InitResponse>(`${deps.arkswapdUrl}/v1/swap/send/init`, { invoice, userPubkey, scriptVersion: SCRIPT_VERSION }),
        readCoins(),
      ]).then(([info, init, coinsAtStart]) => ({ info, init, coinsAtStart }))
  const serverXOnly = toXOnly(hex.decode(info.signerPubkey))
  const unroll = serverUnrollScript(info.checkpointTapscript)
  const dust = Number(info.dust)
  // An arkswapd that ignores scriptVersion builds the older script: funding
  // ours would lock the coins where it never looks, until T.
  if (init.scriptVersion !== SCRIPT_VERSION) {
    throw new Error(`arkswapd uses swap script version ${init.scriptVersion ?? 1}, this wallet ${SCRIPT_VERSION}: nothing was funded`)
  }
  const peerXOnly = toXOnly(hex.decode(init.boltzPubkey))
  const T = BigInt(init.refundLocktime)
  const d = BigInt(init.exitDelay)
  // arkswapd's advertised fee, sanity-capped: it rides on OUR funding, so refuse
  // anything a sane operator wouldn't configure before locking coins to it. The
  // cap scales with the amount (dust+ sends, D11): 1% or dust, whichever is more.
  const fee = init.feeSats ?? 0
  if (!Number.isInteger(fee) || fee < 0 || fee > maxSendFeeSats(a, dust)) {
    throw new Error(`arkswapd advertised an unreasonable feeSats ${init.feeSats} — refusing to fund`)
  }

  // 2. the swap script (funder = user, claimer = arkswapd). arkswapd picks it by
  // amount (vhtlc.ts usesVhtlc): the VHTLC for dust+, whose terms we vet before
  // locking a coin to them; the 4-leaf for sub-dust. Either is safe for US as
  // the sender — F32's send-side hole hurts arkswapd, not the funder.
  if (init.script === 'vhtlc' && !init.vhtlc) throw new Error('arkswapd offered a VHTLC without its delays — refusing to fund')
  const vhtlc = init.script === 'vhtlc' ? init.vhtlc : undefined
  const policy = policyFor(Number(info.unilateralExitDelay), info.network)
  const nowS = Math.floor(Date.now() / 1000)
  if (vhtlc) {
    const problems = checkSendOffer(policy, { refundLocktime: init.refundLocktime, ...vhtlc }, {
      nowSecs: nowS,
      maxWindowSecs: MAX_ACCEPTED_SEND_WINDOW_SECS,
      payMarginSecs: ARKSWAPD_PAY_MARGIN_SECS,
      blockTimeSecs: ARKSWAPD_BLOCK_SECS,
    })
    if (problems.length > 0) throw new Error(`arkswapd's VHTLC terms refused before funding: ${problems.join('; ')}`)
  }
  const script: SwapScript = vhtlc
    ? buildVhtlc({
        sender: userXOnly,
        receiver: peerXOnly,
        server: serverXOnly,
        paymentHash: H,
        timeouts: { refundLocktime: init.refundLocktime, ...vhtlc },
        version: SCRIPT_VERSION,
      })
    : new AtomicVtxoScript({
        funder: userXOnly,
        claimer: peerXOnly,
        server: serverXOnly,
        paymentHash: H,
        refundLocktime: T,
        exitDelay: d,
        version: SCRIPT_VERSION,
      })

  // 3. pick the coins that fund it. Eligibility (regular / spendable / outlasts T)
  // is the shared rule arkswapd applies to its own; WHICH eligible coin to burn is
  // the wallet's exit-cost-aware selector (coin_select.ts), as for every spend.
  // changeDust: whatever is above a + fee returns to us — as the funding's change,
  // or on a 4-leaf partly through the claim split — so a total that would leave
  // 1–329 sats is not one we can use. A 4-leaf coin is ≥ dust either way: every
  // eligible coin is, so an exact a + fee can only be hit when a + fee ≥ dust.
  //
  // A VHTLC asks more of its coins (vhtlc.ts S4): enough batch life that a
  // stalled swap can still be unrolled after T before the batch sweep, and a
  // bounded unroll depth.
  const vhtlcLife = vhtlc ? sendFundingMinLifeSecs(policy, init.refundLocktime - nowS) : 0
  const eligibility = vhtlc
    ? { dust, refundLocktime: BigInt(nowS + vhtlcLife), marginSecs: 0 }
    : { dust, refundLocktime: T, marginSecs: FUNDING_MARGIN_SECS }
  const mayBeSpent = await turn.take()
  const ownVtxos = coinsAtStart === undefined ? await readCoins(COINS_MAX_AGE_MS) : mayBeSpent ? await readCoins() : coinsAtStart
  const eligible = ownVtxos.filter((v) => isEligibleFundingInput(v, eligibility).eligible)
  const selectOpts = { target: a + fee, changeDust: dust, exitCostOf: makeExitCostOracle(deps.db) }
  // No depth cap (maxChainDepth): the exit-cost oracle already takes the
  // shallowest coins first; a deeper one only makes the on-chain fallback best-effort.
  const funding = selectSpendInputs(eligible, selectOpts)
  if (funding.length === 0) {
    const life = vhtlc ? `batch life ≥ ${Math.ceil(vhtlcLife / 3600)}h` : `batch expiry past T+${FUNDING_MARGIN_SECS}s`
    throw new AtomicInsufficientFunds(
      `atomic send needs eligible vtxos (regular, spendable, ${life}) summing to exactly ` +
        `${a + fee} or to at least ${a + fee + dust} sats — a change of 1–${dust - 1} would be stranded as sub-dust; ` +
        `sub-dust/swept funds and soon-expiring vtxos don't qualify — a Refresh renews them`,
    )
  }

  // Persist now — BEFORE funding (fundShared), so a crash mid-swap is
  // recoverable (refund after T); peerPubkey/exitDelay make the row
  // self-contained for the offline refund path. NOT earlier: a pre-funding
  // failure (insufficient balance above) must not leave an 'init' row behind
  // that blocks retrying the same invoice — arkswapd's /send/init is idempotent for
  // an unfunded row, so the retry gets the same swapId and this create runs
  // cleanly (F17).
  // Registered before the row exists (same sync block — no await between),
  // so a reconcile pass poked mid-send can never read the row without seeing
  // the registration (F19). A second call for the same invoice gets the same id
  // back from init; it must not end up dropping the first one's registration.
  if (inflightSends.has(init.swapId)) throw new Error('this invoice is already being paid')
  inflightSends.add(init.swapId)
  // Work this call leaves running when it returns (the vault capture, the
  // post-payment bookkeeping). The registration outlives the call until it
  // settles: a reconcile pass landing its own 'claimed' or vault release in
  // between would collide with it exactly as F19 describes. Never rejects.
  let settling: Promise<void> | undefined
  try {
    repo.create({
      id: init.swapId,
      direction: SwapDirection.Send,
      paymentHash,
      state: 'init',
      amount: a,
      refundLocktime: init.refundLocktime,
      invoice,
      peerPubkey: hex.encode(peerXOnly),
      exitDelay: Number(d),
      vhtlc,
      // So a settle from this row alone (the crash window) books a + fee too.
      fee,
      scriptVersion: SCRIPT_VERSION,
    })

    const Vp = fundingValue(funding.reduce((n, f) => n + f.value, 0), a + fee, dust, vhtlc !== undefined)
    const scriptHex = hex.encode(script.pkScript)

    // 4. The hand-off: record where the coin is, pre-sign a 4-leaf's split, tell
    // arkswapd. It verifies the coin, pays, claims. The row goes to ln_inflight
    // before anything leaves: from here arkswapd may have what it needs to pay.
    // The presig: arkswapd's output uses its own wallet-script delay
    // (boltzScriptDelay) — building it with d would make its reconstruction
    // reject us. A VHTLC needs none: its claim leaf is arkswapd + server +
    // preimage, and the preimage is the consent.
    let shared: SharedVtxo | undefined
    let postFund: (() => Promise<FundReply>) | undefined
    let reply: Promise<FundReply> | undefined
    let handedOff!: () => void
    const handOff = new Promise<void>((r) => (handedOff = r))
    const handOver = (at: { txid: string; vout: number }): void => {
      if (shared) return
      const coin: SharedVtxo = { ...at, value: Vp, script }
      const fundingOutpoint = `${at.txid}:${at.vout}`
      repo.setFundingOutpoint(init.swapId, fundingOutpoint)
      repo.transition(init.swapId, 'funded')
      repo.transition(init.swapId, 'ln_inflight')
      shared = coin
      const presigned = vhtlc ? undefined : presignSplit(coin)
      postFund = async () =>
        postJson<FundReply>(`${deps.arkswapdUrl}/v1/swap/send/fund`, {
          swapId: init.swapId,
          fundingOutpoint,
          ...(presigned ? { presigs: await presigned } : {}),
        })
      reply = postFund()
      reply.catch(() => {}) // awaited below, maybe only after the finalize settles
      handedOff()
    }
    const presignSplit = async (coin: SharedVtxo): Promise<AtomicPresig> => {
      const peerD = init.boltzScriptDelay !== undefined ? BigInt(init.boltzScriptDelay) : d
      const peerAddr = new DefaultVtxo.Script({
        pubKey: peerXOnly,
        serverPubKey: serverXOnly,
        csvTimelock: { type: timelockType(peerD), value: peerD },
      }).address(hrp(info.network), serverXOnly)
      const split = computeClaimSplit({
        funderAddress: ArkAddress.decode(await deps.wallet.getAddress()),
        claimerAddress: peerAddr,
        fundingValue: Vp,
        amount: a,
        dust,
        // arkswapd's advertised fee — folded into its claim output (a + fee, one
        // note). Must mirror its sendFund reconstruction exactly.
        feeSats: fee,
      })
      const presig = await presignClaim(coin, split.outputs, unroll, deps.wallet.identity)
      repo.setPresigs(init.swapId, presig)
      return presig
    }

    // Fund THROUGH THE WALLET rather than submitting the spend ourselves. The
    // shared script is a VtxoScript, so it encodes to an ordinary Ark address
    // and needs no special submit path. What we gain is everything the SDK
    // already does for a spend: the FIFO transaction lock (so concurrent zaps
    // queue instead of racing) and the pending-spend hold (so the loser of that
    // race doesn't re-pick a coin the winner already committed, which the indexer
    // still reports as spendable for a moment). The recipient is the only one, so
    // the shared coin is output 0, the change behind it.
    const stopListening = onFinalizing(scriptHex, handOver)
    const submitDirectly = unasked ? submitVia(scriptHex, openVia(deps.arkswapdUrl, { init, info, invoice, userPubkey })) : undefined
    const sent = deps.wallet
      .send({
        recipients: [{ address: script.address(hrp(info.network), serverXOnly).encode(), amount: Vp }],
        selectedVtxos: funding,
      })
      .then(
        (txid) => ({ txid, error: undefined }),
        (error: unknown) => ({ txid: undefined, error }),
      )
      .finally(() => {
        stopListening()
        submitDirectly?.()
        turn.done()
      })
    await Promise.race([sent, handOff])
    if (!shared) {
      const { txid, error } = await sent
      if (txid === undefined) {
        // Nothing is out there: the row goes, and atomicSend asks for an offer.
        if (unasked && !wasSubmittedTo(deps.db, scriptHex)) {
          repo.discard(init.swapId)
          throw error
        }
        // The funding was rejected, or cut off before the server's answer. If
        // nothing was created there is no shared vtxo, no proof to mirror and
        // nothing to refund or cancel: terminalize now rather than leave an
        // 'init' row the reconciler polls behind a meaningless T. Verified, never
        // assumed — one that landed and only lost its response must stay
        // recoverable (F15).
        await failIfUnfunded(deps, repo, init.swapId, error instanceof Error ? error.message : String(error))
        throw error
      }
      // The wallet's submits aren't journaled (a script, a test): nothing told us
      // when the finalize went out. A round trip later, the same hand-off.
      handOver({ txid, vout: 0 })
    }
    const coin = shared!

    // Mirror the shared vtxo's exit material into the vault: it lives at a script
    // address the wallet never lists, so ProofSync alone would leave it invisible
    // — and the ASP dying mid-swap is exactly when the pre-signed chain is needed
    // (docs/archive/ATOMIC_SUBDUST_PLAN.md §8). Best-effort: a degraded safety
    // mirror must not fail the swap. It runs beside arkswapd's pay, never in front
    // of it. What does stay ordered is the row landing before anything releases it
    // — the claim's bookkeeping, the cooperative cancel, or a reconcile pass once
    // the registration lapses — so each of those waits for it.
    const captured = sent.then(async ({ error }) => {
      if (error !== undefined) return // no coin yet; the reconciler captures it if the submit recovery makes it
      await vaultFunding(deps.db, indexer, script, coin).catch((err: unknown) =>
        console.warn(`atomic send ${init.swapId}: vault capture failed (swap unaffected):`, err),
      )
    })
    settling = captured

    let fund: FundReply
    try {
      fund = await reply!
    } catch (err) {
      // "no funding vtxo" may only mean arkswapd looked before our finalize was
      // through. Offered again once it is; a refusal for any other reason repeats
      // itself, and nothing is ever paid twice (arkswapd takes a swap's funding once).
      if (!(err instanceof HttpStatusError && err.status === 400)) throw err
      const { error } = await sent
      if (error !== undefined) throw error
      fund = await fundAgain(postFund!, err)
    }
    if (fund.status !== 'claimed' || fund.preimage === undefined) {
      // The cancel below releases the vault row: the capture lands first.
      await captured
      repo.transition(init.swapId, fund.status === 'failed' ? 'refund_wait' : 'failed')
      deps.notify?.(
        'send-fail',
        () =>
          `send: LN pay failed (${fund.error || fund.status}) — reclaiming the funding [hash ${paymentHash.slice(0, 8)}]`,
      )
      // Unwind here, while arkswapd is on the line and has just declared the pay
      // terminally failed — otherwise V sits locked until T. Best-effort by
      // construction: any throw below leaves the row in refund_wait exactly as
      // before, and the T-refund executor is still its backstop.
      let unwound = false
      if (fund.status === 'failed') {
        try {
          const c = await cancelAtomicSend(deps, init.swapId)
          unwound = true
          console.log(
            `atomic send ${init.swapId}: cooperative cancel returned ${c.amount} sats (arkTx ${c.txid.slice(0, 12)}…)`,
          )
        } catch (err) {
          console.warn(
            `atomic send ${init.swapId}: cooperative cancel unavailable (${err instanceof Error ? err.message : err}) — refund executor reclaims V at T`,
          )
        }
      }
      throw new Error(
        `atomic send did not complete (${fund.status}): ${fund.error ?? ''} — ` +
          (unwound ? 'funding already returned' : 'funds refundable after T'),
      )
    }
    // Verify-before-bookkeep (F4): confirm arkswapd actually spent our funding before
    // terminal-claiming + releasing the vault row. The LN payment already
    // succeeded (we hold the preimage), so we still report success either way —
    // but if the claim hasn't landed on-chain we keep the swap recoverable in
    // ln_inflight so the refund executor reclaims V after T (arkswapd can't have it
    // both ways: it took V, or we get it back).
    // The preimage goes on the row first, whichever branch follows: if we die
    // before the caller settles its NWC row, the crash-window reconcile
    // settles it from this row, and a settled payment without its preimage is
    // no proof of payment.
    repo.setPreimage(init.swapId, fund.preimage)
    // The answer is decided here — the preimage is the payment — so the check
    // below runs after this call returns rather than in front of the caller's
    // reply (it polls up to 6 s when the indexer lags). The registration holds
    // until it is done, and a crash in between leaves exactly the row a crash
    // right here always did: ln_inflight with its preimage, which the
    // reconciler's markClaimed finishes with the same F4 check.
    settling = (async () => {
      try {
        await captured
        if (await confirmClaimSpent(indexer, coin.txid, coin.vout)) {
          repo.transition(init.swapId, 'claimed')
          // Terminal success: the shared vtxo is spent by the claim split (our change
          // arrives at the wallet address, where ProofSync covers it) — release the
          // lifecycle-owned vault row.
          releaseVaultRow(deps.db, coin.txid, coin.vout)
        } else {
          console.warn(
            `atomic send ${init.swapId}: arkswapd reported claimed but the shared vtxo isn't spent per the indexer — keeping recoverable (F4); refund executor reclaims V after T`,
          )
        }
        // After the F4 if/else on purpose: the LN payment succeeded either way
        // (we hold the preimage) — only the claim bookkeeping differs.
        deps.notify?.(
          'send-ln',
          () => `send: LN paid — ${a} sats (+${fee} fee) [hash ${paymentHash.slice(0, 8)}]`,
        )
      } catch (err) {
        console.warn(`atomic send ${init.swapId}: paid, but the claim bookkeeping failed — the reconciler finishes it:`, err)
      }
    })()
    return { amount: a + fee, preimage: fund.preimage, txid: coin.txid, swapId: init.swapId }
  } finally {
    if (settling) {
      const id = init.swapId
      void settling.finally(() => inflightSends.delete(id))
    } else {
      inflightSends.delete(init.swapId)
    }
  }
}

/** The same funding offered again, over a couple of seconds, while arkswapd keeps answering that it isn't there. */
async function fundAgain(post: () => Promise<FundReply>, refused: HttpStatusError): Promise<FundReply> {
  let last = refused
  for (const wait of FUND_AGAIN_MS) {
    await sleep(wait)
    try {
      return await post()
    } catch (err) {
      if (!(err instanceof HttpStatusError && err.status === 400)) throw err
      last = err
    }
  }
  throw last
}

export interface AtomicRefundResult {
  /** refund arkTxid */
  txid: string
  /** full funding value V returned to the wallet */
  amount: number
}

/**
 * T has passed on the wall clock but not on the chain: arkd enforces the CLTV
 * against BLOCKTIME (MTP-ish), which lags wall clocks — ~1h on mainnet
 * (measured on regtest in the #14 T-refund drill: FORFEIT_CLOSURE_LOCKED).
 * Not a failure — the executor retries on its next pass.
 */
export class RefundNotYetError extends Error {
  constructor(detail: string) {
    super(
      `chain time has not passed T yet (arkd checks blocktime, which lags wall clocks ~1h on mainnet) — retry shortly. ${detail}`,
    )
    this.name = 'RefundNotYetError'
  }
}


/** The Ark server lists no coin at the swap's funding outpoint, spent ones included. */
export class NoFundingCoin extends Error {
  constructor(
    fundingOutpoint: string,
    readonly script: string,
  ) {
    super(`shared vtxo ${fundingOutpoint} not found`)
  }
}

/**
 * Estimate the chain's MTP (BIP-113 median time past) from esplora — the
 * clock arkd enforces CLTV against. Best-effort: undefined on any failure
 * (the jitter + post-verify still protect the submit path).
 *
 * Esplora's /blocks returns the 10 newest block headers; the true MTP is the
 * median of the last 11. Sorting the 10 newest and taking index 4 equals the
 * 11-median exactly when the missing 11th-newest block carries the window's
 * smallest timestamp (the common case); otherwise it's off by one step —
 * acceptable for a pre-flight gate.
 */
async function estimateMtp(esploraUrl: string): Promise<number | undefined> {
  try {
    const res = await fetch(`${esploraUrl}/blocks`)
    if (!res.ok) return undefined
    const blocks = (await res.json()) as { timestamp?: number }[]
    const ts = blocks
      .map((b) => b.timestamp)
      .filter((t): t is number => typeof t === 'number')
      .slice(0, 10)
      .sort((a, b) => a - b)
    if (ts.length < 5) return undefined
    return ts[Math.max(0, ts.length - 6)] // 10 entries → index 4
  } catch {
    return undefined
  }
}

/**
 * Output variants that all return `value` to us but each hash to a DIFFERENT
 * txid: attempt 0 is the clean single output, then V is split across a regular
 * + a sub-dust output to OUR OWN address in varying ratios (k = the sub-dust
 * part). arkd rebuilds a spend deterministically from (input, leaf, outputs),
 * so `outputs` is the only lever that re-mints a txid — needed because a failed
 * submit poisons that txid's event stream forever (mainnet false-refund
 * 2026-07-17, see collaborativeSpend). maxK keeps the regular part ≥ dust.
 */

/**
 * Reclaim the full funding V of a send swap through the refund leaf (CLTV T,
 * F+server — no arkswapd involvement). Callable from the dashboard and the boot
 * refund executor; rebuilds the 4-leaf script from the swap row alone
 * (peerPubkey/exitDelay), so it works even if arkswapd is gone for good.
 */
export async function refundAtomicSend(
  deps: Omit<AtomicSendDeps, 'arkswapdUrl'>,
  swapId: string,
): Promise<AtomicRefundResult> {
  const repo = new SqliteAtomicSwapRepository(deps.db)
  const swap = repo.get(swapId)
  if (!swap) throw new Error(`unknown swap ${swapId}`)
  if (swap.direction !== SwapDirection.Send) {
    throw new Error('only send swaps are refundable from this side (receive refunds are arkswapd\'s)')
  }
  if (!['funded', 'ln_inflight', 'refund_wait'].includes(swap.state)) {
    throw new Error(`swap is ${swap.state} — nothing to refund`)
  }
  if (!swap.fundingOutpoint) throw new Error('swap has no funding outpoint')
  if (!swap.peerPubkey || swap.exitDelay === undefined) {
    throw new Error('swap row predates the script-rebuild metadata (peer_pubkey/exit_delay)')
  }
  const nowSec = Math.floor(Date.now() / 1000)
  if (nowSec < swap.refundLocktime) {
    throw new Error(
      `refund locktime not reached — ${swap.refundLocktime - nowSec}s until T (CLTV would reject)`,
    )
  }
  // Pre-flight MTP gate: arkd enforces T against blocktime (MTP), and a
  // rejected submit POISONS that arkTxid's event stream (silent no-op on
  // retry — see collaborativeSpend). Don't even ask until the chain clock
  // has plausibly passed T.
  if (deps.esploraUrl) {
    const mtp = await estimateMtp(deps.esploraUrl)
    if (mtp !== undefined && mtp < swap.refundLocktime) {
      throw new RefundNotYetError(`chain MTP ${mtp} < T ${swap.refundLocktime} (esplora pre-check)`)
    }
  }

  const { ark, indexer } = journaledServer(deps.db, deps.arkServerUrl)
  const info = await ark.getInfo()
  const serverXOnly = toXOnly(hex.decode(info.signerPubkey))
  const unroll = serverUnrollScript(info.checkpointTapscript)
  const userXOnly = toXOnly(await deps.wallet.identity.xOnlyPublicKey())

  const script = sendScriptForRow(swap, userXOnly, serverXOnly)

  const [txid, voutStr] = swap.fundingOutpoint.split(':')
  if (!txid || voutStr === undefined) throw new Error(`bad funding outpoint ${swap.fundingOutpoint}`)
  const vout = Number(voutStr)
  // Unfiltered: a coin our own refund already spent may still be waiting for its finalize.
  const { vtxos } = await indexer.getVtxos({ scripts: [hex.encode(script.pkScript)] })
  const coin = vtxos.find((x) => x.txid === txid && x.vout === vout)
  if (!coin) throw new NoFundingCoin(swap.fundingOutpoint, hex.encode(script.pkScript))

  const ourAddr = ArkAddress.decode(await deps.wallet.getAddress())
  const shared: SharedVtxo = { txid, vout, value: coin.value, script }
  const dust = Number(info.dust)

  // Attempt 1 is the clean single output (full V, one regular vtxo). If arkd
  // ACKs but never registers the spend — the poisoned-txid no-op — the SAME
  // txid can never succeed again, so subsequent attempts re-mint a fresh txid
  // by splitting V across a regular + a sub-dust output to OUR OWN address, in
  // varying ratios (k = the sub-dust part). Same total back to us; only the
  // txid changes. This also self-heals a swap already poisoned by a prior
  // build. maxK is bounded by the regular part staying ≥ dust.
  let attempts = freshTxidAttempts(ourAddr, coin.value, dust)
  if (coin.isSpent || coin.spentBy) {
    // An earlier pass got the refund accepted and was cut off: finish that very one (F47).
    const accepted = acceptedRefund(shared, attempts, unroll, coin)
    if (!accepted) throw new Error('shared vtxo already spent — arkswapd may have claimed after all; check the swap status')
    attempts = [accepted]
  }

  const registered = async (): Promise<boolean> => {
    for (let i = 0; i < 8; i++) {
      await new Promise((r) => setTimeout(r, 1000))
      const { vtxos: check } = await indexer.getVtxos({
        scripts: [hex.encode(script.pkScript)],
        spendableOnly: true,
      })
      if (!check.some((x) => x.txid === txid && x.vout === vout)) return true
    }
    return false
  }

  let refundTxid = ''
  for (const outputs of attempts) {
    let attemptTxid: string
    try {
      attemptTxid = await refundSpend(shared, outputs, unroll, deps.wallet.identity, { ark, indexer })
    } catch (e) {
      if (isBlocktimeLocked(e)) throw new RefundNotYetError(e instanceof Error ? e.message : String(e))
      throw e
    }
    // Verify-before-bookkeep: arkd's ACK is NOT registration (its event save +
    // projection are server-side-log-only; a poisoned stream no-ops silently —
    // mainnet false-refund 2026-07-17). Only the indexer dropping the funding
    // outpoint proves the spend landed.
    if (await registered()) {
      refundTxid = attemptTxid
      break
    }
    console.warn(`atomic refund ${swapId}: ${attemptTxid.slice(0, 12)}… ACKed but not registered (poisoned txid) — re-minting`)
  }
  if (!refundTxid) {
    throw new Error(
      `refund never registered after ${attempts.length} txid variants (shared vtxo still spendable) — retrying next pass`,
    )
  }

  if (swap.state !== 'refund_wait') repo.transition(swapId, 'refund_wait')
  repo.transition(swapId, 'refunded')
  // Single funnel for the T-refund executor AND the web /swaps/refund button;
  // 'refunded' is terminal (transition throws on re-entry), so once per swap.
  deps.notify?.(
    'refund',
    () =>
      `send: refund complete — ${coin.value} sats returned (arkTx ${refundTxid.slice(0, 12)}…) [hash ${swap.paymentHash.slice(0, 8)}]`,
  )
  releaseVaultRow(deps.db, txid, vout)
  return { txid: refundTxid, amount: coin.value }
}

// ── cooperative cancel (cancel leaf: F+C+server, no timelock) ────────────────

export interface AtomicCancelResult {
  /** cancel arkTxid */
  txid: string
  /** full funding value V returned to the wallet */
  amount: number
}

/**
 * Unwind a failed send NOW instead of at T: a full-value spend of the shared
 * vtxo back to ourselves over the cancel leaf, on arkswapd's co-signature.
 *
 * This is the atomic path's equivalent of the VHTLC's collaborative refund.
 * Without it a failed payment keeps its funding locked for the whole send
 * window (days on mainnet).
 *
 * We submit it ourselves; arkswapd only signs, and never sees our signatures.
 * It decides whether a payment "failed", so when it asked for our half and
 * submitted, it could collect a signed checkpoint of our coin at will (F46).
 * Giving us its half costs it nothing: it first makes sure no payment can settle
 * and closes the swap for good, and it gives the same answer again if ours got
 * lost. A refusal leaves us on the T-refund we already had. Cancel and claim
 * spend the SAME outpoint, so an arkswapd that pays anyway loses the race.
 */
export async function cancelAtomicSend(deps: AtomicSendDeps, swapId: string): Promise<AtomicCancelResult> {
  const repo = new SqliteAtomicSwapRepository(deps.db)
  const swap = repo.get(swapId)
  if (!swap) throw new Error(`unknown swap ${swapId}`)
  if (swap.direction !== SwapDirection.Send) throw new Error('only send swaps are cancellable from this side')
  if (!['funded', 'ln_inflight', 'refund_wait'].includes(swap.state)) {
    throw new Error(`swap is ${swap.state} — nothing to cancel`)
  }
  if (!swap.fundingOutpoint) throw new Error('swap has no funding outpoint')
  if (!swap.peerPubkey || swap.exitDelay === undefined) {
    throw new Error('swap row predates the script-rebuild metadata (peer_pubkey/exit_delay)')
  }

  const { ark, indexer } = journaledServer(deps.db, deps.arkServerUrl)
  const info = await ark.getInfo()
  const serverXOnly = toXOnly(hex.decode(info.signerPubkey))
  const unroll = serverUnrollScript(info.checkpointTapscript)
  const userXOnly = toXOnly(await deps.wallet.identity.xOnlyPublicKey())
  const dust = Number(info.dust)

  const script = sendScriptForRow(swap, userXOnly, serverXOnly)

  const [txid, voutStr] = swap.fundingOutpoint.split(':')
  if (!txid || voutStr === undefined) throw new Error(`bad funding outpoint ${swap.fundingOutpoint}`)
  const vout = Number(voutStr)
  // Unfiltered: a coin our own cancel already spent may still be waiting for its finalize.
  const { vtxos } = await indexer.getVtxos({ scripts: [hex.encode(script.pkScript)] })
  const coin = vtxos.find((x) => x.txid === txid && x.vout === vout)
  if (!coin) throw new NoFundingCoin(swap.fundingOutpoint, hex.encode(script.pkScript))

  const ourAddr = ArkAddress.decode(await deps.wallet.getAddress())
  const shared: SharedVtxo = { txid, vout, value: coin.value, script }
  let attempts = freshTxidAttempts(ourAddr, coin.value, dust)
  if (coin.isSpent || coin.spentBy) {
    // An earlier pass got the cancel accepted and was cut off: finish that very one (F47).
    const accepted = acceptedCancel(shared, attempts, unroll, coin)
    if (!accepted) throw new Error('shared vtxo already spent — arkswapd may have claimed after all; check the swap status')
    attempts = [accepted]
  }

  // Same poisoned-txid discipline as the T-refund: an arkd ACK without
  // registration burns that txid for good and only a different output split
  // re-mints one.
  const registered = async (): Promise<boolean> => {
    for (let i = 0; i < 8; i++) {
      await new Promise((r) => setTimeout(r, 1000))
      const { vtxos: check } = await indexer.getVtxos({
        scripts: [hex.encode(script.pkScript)],
        spendableOnly: true,
      })
      if (!check.some((x) => x.txid === txid && x.vout === vout)) return true
    }
    return false
  }

  let cancelTxid = ''
  for (const outputs of attempts) {
    const res = await postJson<{ status: string; cosig?: AtomicPresig; error?: string }>(
      `${deps.arkswapdUrl}/v1/swap/send/cancel`,
      {
        swapId,
        fundingOutpoint: `${txid}:${vout}`,
        outputs: outputs.map((o) => ({ script: hex.encode(o.script), amount: Number(o.amount) })),
        signOnly: true,
      },
    )
    if (res.status !== 'cancelled' || !res.cosig) {
      // arkswapd declined (still paying / already claimed) — the T-refund is
      // untouched, so surface and let the caller fall back.
      throw new Error(`arkswapd refused the cooperative cancel (${res.error || res.status})`)
    }
    const attemptTxid = await completeCancel(shared, outputs, unroll, res.cosig, deps.wallet.identity, { ark, indexer })
    if (await registered()) {
      cancelTxid = attemptTxid
      break
    }
    console.warn(`atomic cancel ${swapId}: ${attemptTxid.slice(0, 12)}… ACKed but not registered (poisoned txid) — re-minting`)
  }
  if (!cancelTxid) {
    throw new Error('cancel never registered across all txid variants (shared vtxo still spendable) — retrying next pass')
  }

  repo.transition(swapId, 'cancelled')
  deps.notify?.(
    'refund',
    () =>
      `send: cancelled early — ${coin.value} sats returned without waiting for T (arkTx ${cancelTxid.slice(0, 12)}…) [hash ${swap.paymentHash.slice(0, 8)}]`,
  )
  releaseVaultRow(deps.db, txid, vout)
  return { txid: cancelTxid, amount: coin.value }
}

/**
 * How long an unfunded 'init' row is given before it is declared dead. Covers
 * the only benign reasons a just-created row has no coin yet: the indexer
 * lagging its own write, or a crash between submit and bookkeeping. A live
 * send is already protected by inflightSends, so this only ever sees remnants.
 *
 * MILLISECONDS, because that is what the row stores: repository.create writes
 * Date.now() into created_at while refundLocktime next to it is unix seconds.
 * Comparing the two units silently disables the sweep (the age comes out
 * hugely negative and never clears the grace) without failing anything.
 */
const UNFUNDED_GRACE_MS = 600_000

/** What an 'init' row's shared script says about whether funding ever happened. */
type FundingVerdict =
  /** a spendable coin is there — outpoint recorded, row advanced to 'funded' */
  | 'recovered'
  /** nothing was ever created at that script: the funding tx never landed */
  | 'unfunded'
  /** can't tell (missing metadata, indexer down, a funding still open, or only spent coins) — leave it alone */
  | 'unknown'

/**
 * Crash-window recovery (F15) + unfunded detection.
 *
 * A send row sits at 'init' with no fundingOutpoint in two very different
 * situations, and they need opposite handling:
 *
 *  - the bridge died between the funding spend and setFundingOutpoint. The shared
 *    vtxo IS on-chain but unrecorded, so nothing would ever reclaim V. Record
 *    the outpoint and advance to 'funded' so the refund path picks it up.
 *  - the funding spend itself failed — arkd rejected it, the wallet couldn't
 *    cover it, whatever. Nothing was created, so there is no
 *    vtxo, no proof to mirror and nothing to refund or cancel. The row is
 *    simply dead — but classifyResume maps 'init' to 'poll' regardless of T,
 *    so it used to sit in the dashboard's in-flight list forever, showing a
 *    meaningless "refund T … ago" for a T that never guarded anything.
 *
 * The indexer tells them apart: query the shared script WITHOUT spendableOnly,
 * because "no coin at all, ever" is the only safe basis for declaring a swap
 * unfunded. A spent-only result means something did happen and stays 'unknown'.
 */
async function classifyUnfundedInit(
  deps: AtomicSendDeps,
  repo: SqliteAtomicSwapRepository,
  swap: AtomicSwapRow,
): Promise<FundingVerdict> {
  if (swap.fundingOutpoint || swap.state !== 'init' || !swap.peerPubkey || swap.exitDelay === undefined) {
    return 'unknown'
  }
  const ark = new RestArkProvider(deps.arkServerUrl)
  const indexer = new RestIndexerProvider(deps.arkServerUrl)
  const info = await ark.getInfo()
  const serverXOnly = toXOnly(hex.decode(info.signerPubkey))
  const userXOnly = toXOnly(await deps.wallet.identity.xOnlyPublicKey())
  const script = sendScriptForRow(swap, userXOnly, serverXOnly)
  // No spendableOnly: a spent coin still proves funding happened, and treating
  // that as "never funded" would terminalize a swap whose V is real.
  const pk = hex.encode(script.pkScript)
  const { vtxos } = await indexer.getVtxos({ scripts: [pk] })
  // A submit still being followed up can yet make the coin (src/submits.ts).
  if (vtxos.length === 0) return hasOpenSubmitTo(deps.db, pk) ? 'unknown' : 'unfunded'

  const spendable = vtxos.find((v) => !v.spentBy && !v.isSpent)
  if (!spendable) {
    console.warn(
      `atomic send ${swap.id}: shared script holds only spent coin(s) while the row is still 'init' — leaving it alone`,
    )
    return 'unknown'
  }
  // arkswapd never got presigs in this window, so the vtxo can't have been
  // claimed: a spendable coin at the script is ours.
  repo.setFundingOutpoint(swap.id, `${spendable.txid}:${spendable.vout}`)
  repo.transition(swap.id, 'funded')
  console.log(
    `atomic send ${swap.id}: recovered funding ${spendable.txid}:${spendable.vout} lost to a crash before bookkeeping (F15)`,
  )
  return 'recovered'
}

/**
 * Terminalize a send whose funding demonstrably never landed. Called both from
 * the live path (the funding spend threw) and the reconciler (remnants). Returns true
 * when the row was failed.
 */
async function failIfUnfunded(
  deps: AtomicSendDeps,
  repo: SqliteAtomicSwapRepository,
  swapId: string,
  reason: string,
): Promise<boolean> {
  const swap = repo.get(swapId)
  if (!swap || swap.state !== 'init' || swap.fundingOutpoint) return false
  let verdict: FundingVerdict
  try {
    verdict = await classifyUnfundedInit(deps, repo, swap)
  } catch (err) {
    console.warn(`atomic send ${swapId}: could not verify whether funding landed: ${err instanceof Error ? err.message : err}`)
    return false
  }
  if (verdict !== 'unfunded') return false
  repo.transition(swapId, 'failed')
  console.warn(`atomic send ${swapId}: funding never landed (${reason}) — marked failed, nothing to refund`)
  return true
}

// ── boot / periodic resume (the "#14 timer") ─────────────────────────────────

export interface AtomicSendResumeResult {
  /** swaps whose full V came back through the refund leaf this pass */
  refunded: string[]
  /** swaps whose full V came back EARLY through the cancel leaf (arkswapd co-signed) */
  cancelled: string[]
  /** 'init' swaps terminalized because their funding tx never landed (nothing to reclaim) */
  unfunded: string[]
  /** swaps reconciled to claimed via arkswapd status (crash after arkswapd's claim) */
  claimed: string[]
  /** swaps moved to refund_wait (arkswapd reports the LN pay failed) */
  refundWait: string[]
  /** non-terminal swaps with nothing to do yet (pre-T, or blocktime still lagging) */
  waiting: number
  failed: { id: string; error: string }[]
}

type SendStatus = { state: string; preimage?: string }

/**
 * How long a send may sit in funded/ln_inflight before we stop believing the
 * counterparty's status row and just ask for the cancel.
 *
 * arkswapd caps an LN payment attempt at 300s (LndClient.paymentTimeout), after
 * which LND itself marks it failed — so anything past 2× that is not a payment
 * in progress. What it usually is: arkswapd's status row stuck at ln_inflight
 * because its own LND went unreachable mid-payment (or it restarted), leaving
 * our poll with nothing to act on. Asking anyway is safe because /send/cancel
 * does NOT trust that row — it re-checks arkswapd's LND directly and refuses
 * while any HTLC could still settle (F21).
 */
const LN_INFLIGHT_STUCK_MS = 600_000

/** arkswapd being unreachable is an expected input here, not an error. */
async function sendStatusSafe(arkswapdUrl: string, swapId: string): Promise<SendStatus | undefined> {
  try {
    const res = await fetch(`${arkswapdUrl}/v1/swap/send/status?swapId=${encodeURIComponent(swapId)}`)
    if (!res.ok) return undefined
    return (await res.json()) as SendStatus
  } catch {
    return undefined
  }
}

/**
 * One pass over non-terminal SEND swaps (boot + every reconcile tick),
 * following classifyResume (§3.4):
 *
 * - post-T → refund. One arkswapd status check first when reachable: a crash
 *   between arkswapd's claim and our bookkeeping leaves a row whose vtxo is
 *   already spent — reconcile that to claimed instead of a doomed refund.
 *   arkswapd unreachable → straight to refund (that IS the refund scenario).
 * - pre-T (funded/ln_inflight) → poll arkswapd: claimed lands the terminal
 *   bookkeeping (+ vault release), failed moves to refund_wait and is then
 *   unwound immediately via the cancel leaf (no wait to T). A funding arkswapd
 *   never took is unwound too: a restart doesn't resume a payment.
 * - pre-T refund_wait → 'cancel'. This is also what retro-clears rows stranded
 *   by the pre-cancel builds: nothing about them needs migrating, the action
 *   simply exists now.
 * - RefundNotYetError (blocktime lag) counts as waiting, not failure. A arkswapd
 *   that won't co-sign a cancel is likewise 'waiting', never a failure — the
 *   T-refund still owns that swap.
 *
 * `refund` / `cancel` are injectable for unit tests — the real ones are
 * e2e-proven (atomic_refund_e2e drill).
 */
export async function resumeAtomicSends(
  deps: AtomicSendDeps,
  refund: (d: Omit<AtomicSendDeps, 'arkswapdUrl'>, id: string) => Promise<AtomicRefundResult> = refundAtomicSend,
  // injectable for unit tests; production binds it to the arkd indexer (F4).
  confirmSpent?: (txid: string, vout: number) => Promise<boolean>,
  cancel: (d: AtomicSendDeps, id: string) => Promise<AtomicCancelResult> = cancelAtomicSend,
): Promise<AtomicSendResumeResult> {
  const repo = new SqliteAtomicSwapRepository(deps.db)
  const indexer = new RestIndexerProvider(deps.arkServerUrl)
  const confirm =
    confirmSpent ?? ((txid: string, vout: number): Promise<boolean> => confirmClaimSpent(indexer, txid, vout))
  const nowSecs = BigInt(Math.floor(Date.now() / 1000))
  const result: AtomicSendResumeResult = {
    refunded: [],
    cancelled: [],
    unfunded: [],
    refundWait: [],
    claimed: [],
    waiting: 0,
    failed: [],
  }

  // A hand-off leaves beside the funding's finalize, so a row can name a coin that
  // never came to be: the finalize was cut off, and by the time it was sent again
  // an input had gone on chain. Nothing to cancel or refund then. Only once no
  // submit can still make it, and past the indexer's lag.
  const closeIfNeverFunded = (swapId: string, err: unknown): boolean => {
    if (!(err instanceof NoFundingCoin)) return false
    const swap = repo.get(swapId)!
    if (hasOpenSubmitTo(deps.db, err.script) || Date.now() - swap.updatedAt <= UNFUNDED_GRACE_MS) {
      result.waiting++
      return true
    }
    repo.transition(swapId, 'failed')
    result.unfunded.push(swapId)
    console.warn(`atomic send ${swapId}: ${err.message}, and no submit is left that could make it — marking failed`)
    deps.notify?.('send-fail', () => `send: the funding never went through, nothing was paid [hash ${swap.paymentHash.slice(0, 8)}]`)
    return true
  }

  // A cancel that arkswapd declines (still paying, already claimed, endpoint
  // absent on an older build) is an expected outcome, not an error: the swap
  // keeps its T-refund and we just count it as still waiting.
  const tryCancel = async (swapId: string): Promise<boolean> => {
    try {
      const c = await cancel(deps, swapId)
      console.log(
        `atomic send ${swapId}: cancelled early, ${c.amount} sats back (arkTx ${c.txid.slice(0, 12)}…)`,
      )
      result.cancelled.push(swapId)
      return true
    } catch (err) {
      if (closeIfNeverFunded(swapId, err)) return false
      console.warn(
        `atomic send ${swapId}: cooperative cancel not available (${err instanceof Error ? err.message : err}) — waiting for T`,
      )
      result.waiting++
      return false
    }
  }

  // Returns true when the swap was actually terminal-claimed, false when arkswapd's
  // claim couldn't be confirmed on-chain (caller decides what to do with a
  // false — post-T it must fall through to refund, F11).
  const markClaimed = async (swapId: string, preimage: string | undefined, fundingOutpoint: string | undefined): Promise<boolean> => {
    // Verify-before-bookkeep (F4): don't terminal-claim + release the vault on
    // arkswapd's word alone — confirm the shared vtxo is actually spent first. If
    // it isn't, persist the preimage and leave the swap recoverable (the refund
    // executor reclaims V after T); a later pass reconciles if arkswapd claims late.
    if (fundingOutpoint) {
      const [txid, vout] = fundingOutpoint.split(':')
      if (txid && vout !== undefined && !(await confirm(txid, Number(vout)))) {
        if (preimage) repo.setPreimage(swapId, preimage)
        console.warn(`atomic send ${swapId}: arkswapd status=claimed but the shared vtxo isn't spent — not releasing (F4)`)
        return false
      }
    }
    const cur = repo.get(swapId)!
    if (cur.state === 'funded') repo.transition(swapId, 'ln_inflight')
    repo.transition(swapId, 'claimed')
    // "after restart" wording on purpose: the rare crash-in-the-F4-window
    // overlap with the live paid DM should read as a reconcile, not a
    // second payment.
    deps.notify?.(
      'send-ln',
      () =>
        `send: claim confirmed after restart — ${cur.amount} sats [hash ${cur.paymentHash.slice(0, 8)}]`,
    )
    if (preimage) repo.setPreimage(swapId, preimage)
    if (fundingOutpoint) {
      const [txid, vout] = fundingOutpoint.split(':')
      if (txid && vout !== undefined) releaseVaultRow(deps.db, txid, Number(vout))
    }
    result.claimed.push(swapId)
    return true
  }

  // 'init' pre-pass. Two opposite outcomes from the same shape (see
  // classifyUnfundedInit): funding that landed but wasn't recorded is promoted
  // to 'funded' so the loop below can reclaim it (F15), while funding that
  // demonstrably never landed is terminalized instead of being polled forever.
  // The grace only lets the indexer catch up with its own write.
  const nowMs = Date.now()
  for (const swap of repo.listResumable()) {
    if (inflightSends.has(swap.id)) continue // a live send owns this row (F19)
    if (swap.direction === SwapDirection.Send && !swap.fundingOutpoint && swap.state === 'init') {
      try {
        const verdict = await classifyUnfundedInit(deps, repo, swap)
        const ageMs = nowMs - swap.createdAt
        if (verdict === 'unfunded' && ageMs > UNFUNDED_GRACE_MS) {
          repo.transition(swap.id, 'failed')
          result.unfunded.push(swap.id)
          console.warn(
            `atomic send ${swap.id}: no coin ever appeared at its shared script and it is ` +
              `${Math.round(ageMs / 60_000)} min old — funding never landed, marking failed`,
          )
        }
      } catch (e) {
        result.failed.push({ id: swap.id, error: e instanceof Error ? e.message : String(e) })
      }
    }
  }

  for (const swap of repo.listResumable()) {
    if (swap.direction !== SwapDirection.Send) continue
    // The exit engine owns a send it took on chain; once its sweep (our lone
    // leaf) is out, the funding is back.
    const [ftxid, fvout] = (swap.fundingOutpoint ?? '').split(':')
    const exitOp = ftxid ? findExitOp(deps.db, ftxid, Number(fvout)) : null
    if (exitOp) {
      if (exitOp.state === 'swept') {
        // funded/ln_inflight reach refunded through refund_wait, as an offchain refund does
        for (const next of ['refund_wait', 'refunded'] as const) {
          const cur = repo.get(swap.id)!.state
          if (cur !== 'refunded' && canTransition(SwapDirection.Send, cur, next)) repo.transition(swap.id, next)
        }
        if (repo.get(swap.id)!.state === 'refunded') {
          console.log(`atomic send ${swap.id}: funding back on chain through our lone leaf (${exitOp.sweepTxid})`)
          result.refunded.push(swap.id)
          continue
        }
      }
      // arkswapd back with a preimage that opens the hash: the LN payment went
      // through, so the send is done whichever side's leaf takes the funding
      // (arkswapd's claim leaf matures first). Releasing the vault row ends the
      // engine's sweep retries.
      const st = await sendStatusSafe(deps.arkswapdUrl, swap.id)
      if (st?.state === 'claimed' && st.preimage && hex.encode(sha256(hex.decode(st.preimage))) === swap.paymentHash) {
        repo.setPreimage(swap.id, st.preimage)
        if (swap.state === 'funded') repo.transition(swap.id, 'ln_inflight')
        if (canTransition(SwapDirection.Send, repo.get(swap.id)!.state, 'claimed')) repo.transition(swap.id, 'claimed')
        releaseVaultRow(deps.db, ftxid!, Number(fvout))
        console.log(`atomic send ${swap.id}: paid (arkswapd holds the preimage) while we were exiting — booked as claimed`)
        result.claimed.push(swap.id)
        continue
      }
      if (deps.startExit && shouldRetrySwapExit(exitOp, Number(nowSecs))) {
        console.warn(`atomic send ${swap.id}: on-chain refund failed (${exitOp.error}) — retrying`)
        deps.startExit(ftxid!, Number(fvout))
      }
      result.waiting++
      continue
    }
    if (inflightSends.has(swap.id)) {
      // The live send is somewhere between its funding spend and its own terminal
      // bookkeeping — any transition landed here would collide with the one
      // it performs next (F19: illegal funded→funded / claimed→claimed).
      result.waiting++
      continue
    }
    const action = classifyResume({
      direction: swap.direction,
      state: swap.state,
      refundLocktime: BigInt(swap.refundLocktime),
      nowSecs,
    })
    // The live send mirrors its funding once it is finalized; one the submit
    // recovery finished never got that far, and S4 (exitIfOutOfTime) needs it.
    if (ftxid && action !== 'none' && !getVaultVtxo(deps.db, ftxid, Number(fvout))) {
      await captureFunding(deps, indexer, swap).catch(() => {}) // best-effort, again next pass
    }
    try {
      if (action === 'refund') {
        const st = await sendStatusSafe(deps.arkswapdUrl, swap.id)
        if (st?.state === 'claimed' && swap.state !== 'refund_wait') {
          // crash landed between arkswapd's claim and our bookkeeping — reconcile
          // to claimed only if the spend is actually on-chain (F4). If it isn't
          // (arkswapd lying / ACK-but-no-register), DON'T continue: fall through to
          // refund — our V is still in the shared vtxo and T has passed (F11).
          // refund fails loudly if the vtxo turns out spent, so no double-spend.
          if (await markClaimed(swap.id, st.preimage, swap.fundingOutpoint)) continue
        }
        // (a refund_wait row arkswapd claims to have claimed would mean arkswapd paid
        // after reporting failure — a §3.5 discipline violation; the refund
        // below then fails loudly on the spent vtxo instead of us guessing)
        const r = await refund(deps, swap.id)
        console.log(`atomic send ${swap.id}: refunded ${r.amount} sats after T (arkTx ${r.txid.slice(0, 12)}…)`)
        result.refunded.push(swap.id)
      } else if (action === 'poll') {
        const st = await sendStatusSafe(deps.arkswapdUrl, swap.id)
        if (st?.state === 'claimed') {
          // pre-T: if the spend isn't confirmed yet, keep it recoverable and
          // count it as still waiting (the next tick re-checks / T-refund covers).
          if (!(await markClaimed(swap.id, st.preimage, swap.fundingOutpoint))) result.waiting++
        } else if (st?.state === 'failed' || st?.state === 'refund_wait') {
          if (swap.state !== 'refund_wait') {
            repo.transition(swap.id, 'refund_wait')
            // Gated on the actual transition so repeat polls stay silent.
            deps.notify?.(
              'send-fail',
              () => `send: LN pay failed — reclaiming the funding [hash ${swap.paymentHash.slice(0, 8)}]`,
            )
          }
          result.refundWait.push(swap.id)
          // Don't wait for the next tick to classify it as 'cancel' — arkswapd has
          // just told us the pay is terminally failed, so unwind in this pass.
          await tryCancel(swap.id)
        } else if (swap.state === 'init') {
          result.waiting++ // no coin on record: the pre-pass above decides
        } else if (st?.state === 'init' || st?.state === 'cancelled') {
          // arkswapd never took the funding ('init'), or already gave its half of
          // the cancel. No call of ours is behind this row, and whoever asked for
          // the payment was told it failed or was still open, and may have paid
          // again since: unwind, never pay late.
          await tryCancel(swap.id)
        } else if (Date.now() - swap.updatedAt > LN_INFLIGHT_STUCK_MS) {
          // arkswapd's status is neither success nor failure and the row has
          // outlived any payment it could still be making — its LND went away
          // mid-flight, so the row it would have written never got written.
          // Ask for the cancel regardless: /send/cancel gates on arkswapd's LND,
          // not on the status we just failed to get a verdict from, so a
          // genuinely live payment is still refused. Without this the swap sat
          // until T even though the funding was recoverable the whole time.
          console.warn(
            `atomic send ${swap.id}: arkswapd status stuck at '${st?.state ?? 'unreachable'}' for ` +
              `${Math.round((Date.now() - swap.updatedAt) / 60_000)} min — asking for the cancel anyway`,
          )
          await tryCancel(swap.id)
        } else {
          result.waiting++
        }
      } else if (action === 'cancel') {
        await tryCancel(swap.id)
      } else {
        // none — terminal, nothing to execute
        result.waiting++
      }
    } catch (e) {
      if (e instanceof RefundNotYetError) {
        result.waiting++ // blocktime lag — the next pass retries
      } else if (!closeIfNeverFunded(swap.id, e)) {
        result.failed.push({ id: swap.id, error: e instanceof Error ? e.message : String(e) })
        if (action === 'refund') await exitIfOutOfTime(deps, swap)
      }
    }
  }
  return result
}

/**
 * S4: past T the refund keeps failing (arkswapd gone, the arkd signer refusing
 * it). The funding is still ours through the lone CSV leaf — but only on
 * chain, and only if the unroll lands before the batch can be swept. At the
 * last moment that still holds, hand it to the exit engine. Without arkd's
 * info the policy falls back to mainnet's, which only starts earlier.
 */
async function exitIfOutOfTime(deps: AtomicSendDeps, swap: AtomicSwapRow): Promise<void> {
  if (!deps.startExit || !swap.fundingOutpoint) return
  const [txid, voutStr] = swap.fundingOutpoint.split(':')
  const vaulted = getVaultVtxo(deps.db, txid!, Number(voutStr))
  if (!vaulted?.expiresAt) return
  const network = await new RestArkProvider(deps.arkServerUrl)
    .getInfo()
    .then((i) => i.network)
    .catch(() => 'bitcoin')
  if (Math.floor(Date.now() / 1000) < unrollDeadline(policyFor(0, network), vaulted.expiresAt)) return
  console.warn(`atomic send ${swap.id}: refund still failing at the unroll deadline — taking the funding back on chain`)
  deps.notify?.('send-fail', () => `send: refund refused past T — unrolling the funding before its batch expires [hash ${swap.paymentHash.slice(0, 8)}]`)
  deps.startExit(txid!, Number(voutStr))
}

/** Terminal state housekeeping: drop the lifecycle-owned vault row + orphaned proofs. */
function releaseVaultRow(db: Db, txid: string, vout: number): void {
  try {
    removeVtxo(db, txid, vout)
    gcOrphanProofs(db)
  } catch (err) {
    console.warn(`atomic: vault release failed for ${txid}:${vout}:`, err)
  }
}

/** The same for a row a live send left behind, if its coin is there and unspent. */
async function captureFunding(deps: AtomicSendDeps, indexer: RestIndexerProvider, swap: AtomicSwapRow): Promise<void> {
  if (!swap.fundingOutpoint || !swap.peerPubkey || swap.exitDelay === undefined) return
  const [txid, vout] = swap.fundingOutpoint.split(':')
  const { signerPubkey } = await new RestArkProvider(deps.arkServerUrl).getInfo()
  const userXOnly = toXOnly(await deps.wallet.identity.xOnlyPublicKey())
  const script = sendScriptForRow(swap, userXOnly, toXOnly(hex.decode(signerPubkey)))
  await vaultFunding(deps.db, indexer, script, { txid: txid!, vout: Number(vout) }, 1)
}

/** Mirror the shared vtxo's exit proofs into the vault. Throws while the indexer doesn't list the coin. */
async function vaultFunding(
  db: Db,
  indexer: RestIndexerProvider,
  script: SwapScript,
  at: { txid: string; vout: number },
  looks = 20,
): Promise<void> {
  const pk = hex.encode(script.pkScript)
  let coin: VirtualCoin | undefined
  for (let i = 0; i < looks && !coin; i++) {
    // arkd writes the new vtxo from an event handler after finalize has already
    // answered, so a miss here is usually milliseconds of lag: look again soon,
    // backing off to 500 ms (~9 s in all).
    if (i > 0) await sleep(Math.min(500, 100 * i))
    const { vtxos } = await indexer.getVtxos({ scripts: [pk] })
    coin = vtxos.find((v) => v.txid === at.txid && v.vout === at.vout)
  }
  if (!coin) throw new Error(`the shared vtxo ${at.txid}:${at.vout} never appeared`)
  if (coin.isSpent || coin.spentBy) return // claimed or unwound already: nothing left to defend
  await captureVtxo(db, indexer, {
    txid: at.txid,
    vout: at.vout,
    valueSat: coin.value,
    source: 'atomic',
    script: pk,
    tapTree: hex.encode(script.encode()),
    status: vtxoStatus(coin),
    expiresAt: expirySec(coin),
  })
}
