import type { Db } from '../db'
import { hex } from '@scure/base'
import { sha256 } from '@noble/hashes/sha2.js'
import { randomBytes } from '@noble/hashes/utils.js'
import {
  ArkAddress,
  DefaultVtxo,
  RestArkProvider,
  RestIndexerProvider,
  type Identity,
} from '@arkade-os/sdk'
import {
  AtomicVtxoScript,
  buildVhtlc,
  canTransition,
  checkReceiveBeforeClaim,
  claimAlone,
  receiveClaimDeadline,
  computeClaimSplit,
  finishClaim,
  policyFor,
  serverUnrollScript,
  SqliteAtomicSwapRepository,
  SwapDirection,
  isTerminal,
  type AtomicSwapState,
  type AtomicPresig,
  type AtomicSwapRow,
  type SharedVtxo,
  type VhtlcDelays,
} from './index'
import { journaledServer } from '../submits'
import { postJson, getJson } from './http'
import { captureVtxo, expirySec, vtxoStatus } from '../exit/proof_sync'
import { gcOrphanProofs, isVtxoExitReady, removeVtxo, vaultedOutput } from '../exit/vault'
import { findExitOp, shouldRetrySwapExit } from '../exit/ops'
import { confirmSpent, hrp, SCRIPT_VERSION, timelockType, toXOnly } from 'arkswap-core'
import type { NotifyFn } from '../nostr/notifier'

// Bridge side of the atomic sub-dust RECEIVE (LN→ARK). The bridge is the CLAIMER
// (C): it generates the preimage, gets a HOLD invoice from arkswapd, and once arkswapd
// funds a shared vtxo + pre-signs, the bridge verifies, claims its amount `a`
// (revealing the preimage), and tells arkswapd to settle. Because the bridge owns
// the preimage, the NIP-57 9735 receipt uses it directly — no polling arkswapd.
//
// Unlike the passive plain path (arkswapd did everything, the bridge reconciled),
// this is an ACTIVE flow the bridge drives: init → poll status → claim → settle.
// It runs on a boot + periodic pass (driveAtomicReceives) so a restart resumes
// any swap that arkswapd funded while we were down.

/**
 * The largest receive we accept on the 4-leaf script, where we (the claimer)
 * have no unilateral leaf (F32): the operator could see our preimage and keep
 * both sides, so the exposure must stay below dust. Our own constant, not
 * arkd's dust: arkd is the operator too, and a dust it inflated would push big
 * receives back onto the 4-leaf. 330 is mainnet's P2TR dust.
 */
export const FOUR_LEAF_RECEIVE_LIMIT_SATS = 330

export interface AtomicReceiveDeps {
  identity: Identity
  /** ASP (arkd) REST base. */
  arkServerUrl: string
  db: Db
  /** arkswapd's API base (no /v2 suffix). */
  arkswapdUrl: string
  /** Operator DM sink — fire-and-forget, never awaited on the swap path. */
  notify?: NotifyFn
  /**
   * Hand a vault vtxo to the exit engine (unroll + sweep through our leaf). A
   * VHTLC receive whose claim arkd won't take (R1) or that was unrolled (R5)
   * is claimed on chain this way, before T.
   */
  startExit?: (txid: string, vout: number) => void
}

// CLINK-originated receives are notified by the CLINK ack funnel with
// payer/zap detail — only NWC make_invoice ones are announced here. The gate
// read is fenced so a db hiccup can't leak into the claim/settle path.
function notifyReceiveSettled(
  deps: AtomicReceiveDeps,
  swap: { amount: number; paymentHash: string },
): void {
  try {
    const clinkOwned = deps.db
      .query('SELECT 1 FROM clink_subdust_receipts WHERE payment_hash = ?')
      .get(swap.paymentHash)
    if (clinkOwned) return
    deps.notify?.('recv-ln', () => `recv: LN invoice settled — ${swap.amount} sats [hash ${swap.paymentHash.slice(0, 8)}]`)
  } catch (err) {
    console.warn('notifier: recv-ln gate check failed:', err)
  }
}

export interface AtomicReceiveInvoice {
  swapId: string
  invoice: string
  /** H = sha256(preimage), the BOLT11 payment hash (hex). */
  paymentHash: string
  /** The bridge's preimage (hex) — used for the 9735 receipt on settlement. */
  preimage: string
}


/**
 * Walk a receive swap forward through its legal transition chain to a terminal
 * state, doing only the steps that are legal from the current state (so it's a
 * safe no-op when the swap is already there or past it). Used to converge the
 * local row when arkswapd reached a terminal state while we were down (F12) — e.g.
 * arkswapd's preimage harvester settled the hold invoice before our drive ran, so
 * our `/receive/status` poll never sees 'funded' again and the row would poll
 * forever otherwise.
 */
function advanceReceive(repo: SqliteAtomicSwapRepository, swapId: string, target: 'settled' | 'refunded'): void {
  const path: AtomicSwapState[] = target === 'settled' ? ['funded', 'claimed', 'settled'] : ['refund_wait', 'refunded']
  for (const next of path) {
    const cur = repo.get(swapId)
    if (!cur || cur.state === target || isTerminal(SwapDirection.Receive, cur.state)) return
    if (canTransition(SwapDirection.Receive, cur.state, next)) repo.transition(swapId, next)
  }
}

/**
 * Begin an atomic receive — any amount since D10 (the claimer's output is a
 * regular vtxo once a ≥ dust): generate the preimage, have the funder mint a
 * HOLD invoice for it, and persist the swap so a restart can resume the claim.
 * Returns the invoice to hand the external payer. A BOLT11 carries a plain
 * description or a description hash (NIP-57), never both — the hash wins.
 */
export async function issueAtomicReceive(
  deps: AtomicReceiveDeps,
  amountSats: number,
  descriptionHash?: string,
  description?: string,
): Promise<AtomicReceiveInvoice> {
  if (!Number.isInteger(amountSats) || amountSats <= 0) throw new Error(`amount ${amountSats} is not a positive whole number of sats`)

  const preimage = randomBytes(32)
  const H = sha256(preimage)
  const userXOnly = toXOnly(await deps.identity.xOnlyPublicKey())

  const init = await postJson<{ swapId: string; invoice: string; script?: 'vhtlc' | 'atomic4'; scriptVersion?: number }>(
    `${deps.arkswapdUrl}/v1/swap/receive/init`,
    {
      amount: amountSats,
      paymentHash: hex.encode(H),
      userPubkey: hex.encode(userXOnly),
      scriptVersion: SCRIPT_VERSION,
      ...(descriptionHash ? { descriptionHash } : description ? { description } : {}),
    },
  )

  // An arkswapd that ignores scriptVersion would fund the older script, which
  // we would then refuse to claim: the payer's HTLC would sit until it timed out.
  if (init.scriptVersion !== SCRIPT_VERSION) {
    throw new Error(`arkswapd uses swap script version ${init.scriptVersion ?? 1}, this wallet ${SCRIPT_VERSION} — not issuing the invoice`)
  }

  // F32: an invoice we would never claim is not handed out.
  if (amountSats >= FOUR_LEAF_RECEIVE_LIMIT_SATS && init.script !== 'vhtlc') {
    throw new Error(
      `arkswapd offered a ${init.script ?? '4-leaf'} receive for ${amountSats} sats — at ${FOUR_LEAF_RECEIVE_LIMIT_SATS}+ only a VHTLC protects it; refusing`,
    )
  }

  // Persist BEFORE returning the invoice: if the payer pays and we crash, the
  // boot pass resumes the claim from the stored preimage.
  new SqliteAtomicSwapRepository(deps.db).create({
    id: init.swapId,
    direction: SwapDirection.Receive,
    paymentHash: hex.encode(H),
    state: 'invoice_issued',
    amount: amountSats,
    // T is arkswapd's; we don't need it until we rebuild the script at claim time,
    // where /receive/status reports it. Store 0 as a placeholder.
    refundLocktime: 0,
    invoice: init.invoice,
    preimage: hex.encode(preimage),
    scriptVersion: SCRIPT_VERSION,
  })

  return { swapId: init.swapId, invoice: init.invoice, paymentHash: hex.encode(H), preimage: hex.encode(preimage) }
}

interface ReceiveStatus {
  state: string
  fundingOutpoint?: string
  presigs?: AtomicPresig
  /** Wire name kept from the Boltz fork contract (D3): arkswapd's key. */
  boltzPubkey?: string
  refundLocktime?: number
  exitDelay?: string
  /**
   * BIP68 delay of arkswapd's OWN wallet script (its change output in the
   * presigned claim). Differs from the arkd info delay when boltz shares the
   * fulmine wallet key (fulmine pins its delay at wallet init — mainnet
   * hardcode 605184). Absent on older arkswapd → fall back to the info delay.
   */
  boltzScriptDelay?: string
  /** 'vhtlc' (a ≥ dust): claim through the VHTLC claim leaf, no presig. Absent = 4-leaf. */
  script?: 'vhtlc' | 'atomic4'
  /** The hashlock version arkswapd built the script with; absent on an arkswapd that predates them (= 1). */
  scriptVersion?: number
  vhtlc?: VhtlcDelays
}

function vaultedCoinProblem(db: Db, txid: string, vout: number, script: string, value: number): string | null {
  const out = vaultedOutput(db, txid, vout)
  if (!out) return `the vault has no copy of ${txid}, the tx that made the coin`
  if (out.script !== script) return `${txid}:${vout} is not on the swap's script in the tx that made it`
  if (out.amount !== BigInt(value)) return `${txid}:${vout} holds ${out.amount} sats in the tx that made it, not the ${value} reported`
  if (!isVtxoExitReady(db, txid, vout)) return `${txid}:${vout}'s exit proofs aren't all in the vault yet`
  return null
}

/** How long the last offchain attempt may take once the on-chain claim is due. */
const LAST_OFFCHAIN_TRY_MS = 60_000

/**
 * Drive one receive swap toward completion: if arkswapd has funded + pre-signed,
 * verify, claim (revealing the preimage), and tell arkswapd to settle. Idempotent
 * and restart-safe — safe to call repeatedly; it acts only when arkswapd is funded
 * and the swap isn't already claimed/settled. Returns true once settled.
 */
export async function driveAtomicReceive(deps: AtomicReceiveDeps, swapId: string): Promise<boolean> {
  const repo = new SqliteAtomicSwapRepository(deps.db)
  const swap = repo.get(swapId)
  if (!swap || swap.direction !== SwapDirection.Receive || swap.preimage === undefined) return false
  if (isTerminal(SwapDirection.Receive, swap.state)) return swap.state === 'settled'
  if (swap.state !== 'funded' || !swap.vhtlc || !swap.fundingOutpoint) return receivePass(deps, repo, swap)

  // Our claim of a VHTLC went out (the preimage with it) and hasn't landed. If
  // it still hasn't at the last moment an on-chain claim beats T, the claim goes
  // on chain through the exit engine (R1). That is decided here, from our own row
  // and clock: arkd and arkswapd are one operator, and whatever they answer — or
  // don't — must not put it off.
  const [txid, voutStr] = swap.fundingOutpoint.split(':')
  const vout = Number(voutStr)
  const op = findExitOp(deps.db, txid!, vout)
  if (op) {
    // swept = our claim is on chain; arkswapd harvests the preimage from it and
    // settles, and its 'settled' status converges this row from 'claimed'.
    if (op.state === 'swept') repo.transition(swapId, 'claimed')
    if (deps.startExit && shouldRetrySwapExit(op, Math.floor(Date.now() / 1000))) {
      console.warn(`atomic receive ${swapId}: on-chain claim failed (${op.error}) — retrying`)
      deps.startExit(txid!, vout)
    }
    return false
  }
  // Without arkd's info the policy falls back to mainnet's, which only starts earlier.
  const network = await new RestArkProvider(deps.arkServerUrl).getInfo().then((i) => i.network, () => 'bitcoin')
  const deadline = receiveClaimDeadline(policyFor(0, network), swap.refundLocktime, swap.vhtlc.claimDelaySecs)
  if (!deps.startExit || Math.floor(Date.now() / 1000) < deadline) return receivePass(deps, repo, swap)

  // One more try offchain first: after a night offline this is an honest server
  // that never got our claim, or never got it finalized — free to finish there.
  let timer: ReturnType<typeof setTimeout> | undefined
  const settled = await Promise.race([
    receivePass(deps, repo, swap).catch((e: unknown) => {
      console.warn(`atomic receive ${swapId}: the last offchain claim failed (${e instanceof Error ? e.message : e})`)
      return false
    }),
    new Promise<false>((r) => (timer = setTimeout(() => r(false), LAST_OFFCHAIN_TRY_MS))),
  ])
  clearTimeout(timer)
  if (repo.get(swapId)?.state !== 'funded' || findExitOp(deps.db, txid!, vout)) return settled
  // Past T arkswapd may simply have taken it back, and an unroll would only burn
  // fees. (Then arkd's word costs nothing: past T the two can take it either way.)
  const pastT = Math.floor(Date.now() / 1000) >= swap.refundLocktime
  if (pastT && (await confirmSpent(new RestIndexerProvider(deps.arkServerUrl), txid!, vout))) return false
  claimOnChain(deps, swap, txid!, vout, 'our claim is still not accepted at the last moment an on-chain claim beats T')
  return false
}

/** Hand the VHTLC to the exit engine: unrolled, then swept through our preimage leaf. */
function claimOnChain(deps: AtomicReceiveDeps, swap: AtomicSwapRow, txid: string, vout: number, why: string): void {
  console.warn(`atomic receive ${swap.id}: ${why} — claiming on chain`)
  deps.notify?.('recv-noffer', () => `receive: ${why} — claiming ${swap.amount} sats on chain [hash ${swap.paymentHash.slice(0, 8)}]`)
  deps.startExit?.(txid, vout)
}

/** One offchain pass over a receive that isn't terminal, on what arkswapd and arkd say. */
async function receivePass(deps: AtomicReceiveDeps, repo: SqliteAtomicSwapRepository, swap: AtomicSwapRow): Promise<boolean> {
  const swapId = swap.id
  const status = await getJson<ReceiveStatus>(`${deps.arkswapdUrl}/v1/swap/receive/status?swapId=${swapId}`)

  // arkswapd reached a terminal state while we were down — converge locally so we
  // stop polling forever (F12). 'settled': our claim's preimage was collected
  // (our /receive/settle, or arkswapd's harvester racing ahead of this drive) — a
  // successful receive, so return true to fire the receipt. 'refunded': arkswapd
  // gave the payer back (unclaimed past T); nothing to claim, terminalize quietly.
  //
  // Not while our own claim is out and unconfirmed (row 'funded'): neither word
  // says the money reached us. arkswapd reads the preimage from a claim arkd has
  // merely accepted, and settles — our coin exists only once the claim is
  // finalized, so stopping here lost the receive (F47). It could also say so with
  // our claim refused and the preimage taken from it, which would call off the
  // on-chain claim (R1). So 'settled' keeps us going until the claim has
  // landed, and 'refunded' is believed only past T, before which arkswapd has no
  // way to take the coin back.
  const claiming = swap.state === 'funded'
  const settled = status.state === 'settled'
  if (settled && !claiming) {
    advanceReceive(repo, swapId, 'settled')
    // Exactly-once: the isTerminal early-return above means this converge
    // path runs only the pass that first flips the row.
    notifyReceiveSettled(deps, swap)
    return true
  }
  const refunded = status.state === 'refunded' || status.state === 'refund_wait'
  if (refunded && !(claiming && Math.floor(Date.now() / 1000) < swap.refundLocktime)) {
    advanceReceive(repo, swapId, 'refunded')
    return false
  }

  const isVhtlc = status.script === 'vhtlc'
  // The coin we checked and showed the preimage for, not another one named since.
  const fundingOutpoint = claiming ? swap.fundingOutpoint : status.fundingOutpoint
  if (
    !(status.state === 'funded' || claiming) ||
    fundingOutpoint === undefined ||
    (isVhtlc ? !status.vhtlc : !status.presigs) ||
    status.boltzPubkey === undefined ||
    status.refundLocktime === undefined
  ) {
    return false // arkswapd hasn't funded yet
  }

  const { ark, indexer } = journaledServer(deps.db, deps.arkServerUrl)
  const info = await ark.getInfo()
  const server = toXOnly(hex.decode(info.signerPubkey))
  const d = info.unilateralExitDelay
  const dust = Number(info.dust)
  const a = swap.amount
  const preimage = hex.decode(swap.preimage!)
  const userXOnly = toXOnly(await deps.identity.xOnlyPublicKey())
  const peerXOnly = toXOnly(hex.decode(status.boltzPubkey))

  // F32 again at claim time: never show our preimage on a 4-leaf at or above
  // dust (a receive issued before this rule, or a server that changed its mind).
  if (!isVhtlc && a >= FOUR_LEAF_RECEIVE_LIMIT_SATS) {
    console.warn(`atomic receive ${swapId}: funded as a 4-leaf for ${a} sats — not claiming (F32); arkswapd refunds the payer at T`)
    return false
  }
  const script = isVhtlc
    ? buildVhtlc({
        sender: peerXOnly,
        receiver: userXOnly,
        server,
        paymentHash: hex.decode(swap.paymentHash),
        timeouts: { refundLocktime: status.refundLocktime, ...status.vhtlc! },
        version: swap.scriptVersion,
      })
    : new AtomicVtxoScript({
        funder: peerXOnly,
        claimer: userXOnly,
        server,
        paymentHash: hex.decode(swap.paymentHash),
        refundLocktime: BigInt(status.refundLocktime),
        exitDelay: d,
        version: swap.scriptVersion,
      })

  const [txid, voutStr] = fundingOutpoint.split(':')
  if (!txid || voutStr === undefined) throw new Error(`bad funding outpoint ${fundingOutpoint}`)
  const sharedPk = hex.encode(script.pkScript)

  // Read by outpoint, unfiltered, whenever a coin that is no longer spendable
  // still matters: an unrolled VHTLC is claimed on chain, and one our own claim
  // already spent may be waiting for its finalize (F47).
  const { vtxos } = isVhtlc || claiming
    ? await indexer.getVtxos({ outpoints: [{ txid, vout: Number(voutStr) }] })
    : await indexer.getVtxos({ scripts: [sharedPk], spendableOnly: true })
  const v = vtxos.find((x) => x.txid === txid && x.vout === Number(voutStr))
  if (!v) throw new Error(`shared vtxo ${fundingOutpoint} not found`)
  // Read by outpoint, so nothing yet says the coin there is locked to the
  // script we will reveal the preimage to: a claim on any other script fails,
  // with the preimage already handed out.
  if (v.script.toLowerCase() !== sharedPk) {
    console.warn(`atomic receive ${swapId}: ${fundingOutpoint} is not locked to the swap's script (version ${swap.scriptVersion}) — not claiming`)
    return false
  }

  const shared: SharedVtxo = { txid, vout: Number(voutStr), value: v.value, script }
  const netHrp = hrp(info.network)

  // Before the preimage leaves us (the claim shows it to the operator): the
  // VHTLC's terms must still let an on-chain claim beat T (R1), its batch must
  // outlive an unroll (R2), our leaf must mature first (C1/R5), and its unroll
  // must be bounded. Failing any, we never claim — no preimage out, the HTLC
  // times out and the payer is refunded. Rechecked each pass: T only gets closer.
  if (isVhtlc && swap.state === 'invoice_issued') {
    if (v.value < a) throw new Error(`VHTLC ${fundingOutpoint} holds ${v.value} < ${a} sats`)
    const problems = checkReceiveBeforeClaim(
      policyFor(Number(d), info.network),
      { refundLocktime: status.refundLocktime, ...status.vhtlc! },
      {
        nowSecs: Math.floor(Date.now() / 1000),
        batchExpirySecs: v.expiresAt ? Math.floor(v.expiresAt.getTime() / 1000) : 0,
      },
    )
    if (problems.length > 0) {
      console.warn(`atomic receive ${swapId}: not claiming — ${problems.join('; ')}`)
      return false
    }
  }
  // arkswapd's change output rides on arkswapd's OWN wallet-script delay, not the
  // info delay — a wrong guess shifts the reconstructed claim txid off the
  // presig. Only arkswapd's money depends on this value; our output stays pinned
  // to our own derivation below.
  const peerD = status.boltzScriptDelay !== undefined ? BigInt(status.boltzScriptDelay) : d
  const peerAddr = new DefaultVtxo.Script({ pubKey: peerXOnly, serverPubKey: server, csvTimelock: { type: timelockType(peerD), value: peerD } }).address(netHrp, server)
  // The claimer receive address is the bridge wallet's default vtxo address.
  const bridgeAddr = new DefaultVtxo.Script({ pubKey: userXOnly, serverPubKey: server, csvTimelock: { type: timelockType(d), value: d } }).address(netHrp, server)
  const split = computeClaimSplit({ funderAddress: peerAddr, claimerAddress: bridgeAddr, fundingValue: v.value, amount: a, dust })
  const unroll = serverUnrollScript(info.checkpointTapscript)

  // Phase on the persisted state so a failed pass can retry: an attempt that
  // died after a phase must not re-run it (transition() rejects funded →
  // funded, and re-claiming an already-spent shared vtxo can't succeed).
  let state = swap.state
  if (state === 'invoice_issued' && isVhtlc) {
    // Its proofs in the vault BEFORE the preimage leaves us: if the operator
    // then refuses our claim, it can refuse to serve the chain as well (R1).
    // No vault copy, no claim this pass.
    try {
      await captureVtxo(deps.db, indexer, {
        txid,
        vout: Number(voutStr),
        valueSat: v.value,
        source: 'atomic',
        script: sharedPk,
        tapTree: hex.encode(script.encode()),
        status: vtxoStatus(v),
        expiresAt: expirySec(v),
      })
    } catch (e) {
      console.warn(`atomic receive ${swapId}: not claiming yet — the VHTLC's proofs couldn't be vaulted (${e instanceof Error ? e.message : e})`)
      return false
    }
    // Until here what the coin is (v.script, v.value) is the indexer's word —
    // arkd's, so the operator's, as arkswapd is. A colluding pair could name a
    // coin on another script and collect the preimage from a claim that can't
    // succeed, on Ark or on chain (F45). The vault's copy of the tx that made
    // the coin is bound to its txid: the coin must be ours there, and its exit
    // ours to take.
    const problem = vaultedCoinProblem(deps.db, txid, Number(voutStr), sharedPk, v.value)
    if (problem) {
      console.warn(`atomic receive ${swapId}: not claiming — ${problem}`)
      return false
    }
  }
  if (state === 'invoice_issued') {
    // The row alone must rebuild the script later (an on-chain claim needs it).
    repo.setScript(swapId, { refundLocktime: status.refundLocktime, peerPubkey: hex.encode(peerXOnly), vhtlc: isVhtlc ? status.vhtlc : undefined })
    repo.setFundingOutpoint(swapId, fundingOutpoint)
    repo.transition(swapId, 'funded')
    state = 'funded'
  }
  if (state === 'funded') {
    if (isVhtlc && v.isUnrolled && deps.startExit) {
      // R5: the VHTLC was unrolled (the server, or anyone) — arkd won't co-sign
      // a claim of it. Ours on chain after d_c, before T.
      claimOnChain(deps, swap, txid, Number(voutStr), 'the VHTLC was unrolled')
      return false
    }
    if (isVhtlc) {
      // The whole VHTLC is ours: arkswapd funded exactly a (its change left in the funding tx).
      await claimAlone(shared, [{ script: bridgeAddr.pkScript, amount: BigInt(v.value) }], unroll, deps.identity, preimage, { ark, indexer })
    } else {
      await finishClaim(shared, split.outputs, unroll, status.presigs!, deps.identity, preimage, { ark, indexer })
    }
    // Finalized: the coin at our address exists. A claim cut off before that is
    // finished by the next pass, which rebuilds the same tx (submitAndFinalize).
    repo.transition(swapId, 'claimed')
  }

  // Verify-before-reveal (F18, symmetry with the send-side F4): only tell arkswapd
  // to settle once our claim is actually on-chain. If finishClaim ACKed but
  // didn't register, the preimage isn't public yet — revealing it would let arkswapd
  // collect the LN payment while we hold nothing. Not confirmed → leave for the
  // next pass (once the claim really lands, arkswapd's own harvester is the backstop).
  if (!(await confirmSpent(indexer, txid, Number(voutStr)))) {
    console.warn(`atomic receive ${swapId}: claim not confirmed on-chain yet — deferring settle`)
    return false
  }

  // Reveal the preimage to arkswapd so it settles the hold invoice.
  if (!settled) await postJson(`${deps.arkswapdUrl}/v1/swap/receive/settle`, { swapId, preimage: swap.preimage })
  repo.transition(swapId, 'settled')
  notifyReceiveSettled(deps, swap)
  if (isVhtlc) {
    // claimed offchain: the vaulted VHTLC is spent, its proofs no longer needed
    try {
      removeVtxo(deps.db, txid, Number(voutStr))
      gcOrphanProofs(deps.db)
    } catch (err) {
      console.warn(`atomic receive ${swapId}: vault release failed:`, err)
    }
  }
  return true
}

/**
 * Boot + periodic pass: drive every non-terminal atomic receive swap. Best-
 * effort — one swap failing (arkswapd not funded yet, transient) is left for the
 * next pass. Returns the swapIds that settled this pass (for receipt publish).
 */
export async function driveAtomicReceives(deps: AtomicReceiveDeps): Promise<string[]> {
  const settled: string[] = []
  const resumable = new SqliteAtomicSwapRepository(deps.db).listResumable().filter((s) => s.direction === SwapDirection.Receive)
  for (const swap of resumable) {
    try {
      if (await driveAtomicReceive(deps, swap.id)) settled.push(swap.id)
    } catch (err) {
      console.warn(`atomic receive ${swap.id} drive failed:`, err)
    }
  }
  return settled
}
