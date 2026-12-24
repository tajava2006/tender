import { base64, hex } from '@scure/base'
import {
  ConditionWitness,
  CSVMultisigTapscript,
  Transaction,
  buildOffchainTx,
  combineTapscriptSigs,
  decodeTapscript,
  setArkPsbtField,
  verifyTapscriptSignatures,
  type ArkProvider,
  type ArkTxInput,
  type Identity,
  type IndexerProvider,
  type TapLeafScript,
} from '@arkade-os/sdk'
import type { ArkAddress } from '@arkade-os/sdk'
import { claimerKey, funderKey, roleLeaves, type SwapScript } from './swap_script'
import type { AtomicOutput } from './split'

// Deterministic tx builders + presign for the atomic sub-dust protocol
// (PROTOCOL.md). Formalizes the exact flow proven in spikes
// #01 (claim/refund/cancel) and #02 (uexit sweep). The wire format is PSBT
// base64 so the arkswapd vendored copy (§8 [#03]) uses these functions unchanged.

// ── wire format ────────────────────────────────────────────────────────────
export const encodePsbt = (tx: Transaction): string => base64.encode(tx.toPSBT())
export const decodePsbt = (b64: string): Transaction => Transaction.fromPSBT(base64.decode(b64))

/** Decode arkd's checkpointTapscript (from getInfo) into the server unroll script. */
export function serverUnrollScript(checkpointTapscript: string): CSVMultisigTapscript.Type {
  return CSVMultisigTapscript.decode(hex.decode(checkpointTapscript))
}

// ── shared-vtxo inputs ───────────────────────────────────────────────────────
/** A shared 4-leaf vtxo to be spent via one of its leaves. */
export interface SharedVtxo {
  txid: string
  vout: number
  value: number
  /** The 4-leaf script (sub-dust) or the VHTLC (dust+) — leaves are reached by role (swap_script.ts). */
  script: SwapScript
}

function arkInput(shared: SharedVtxo, leaf: TapLeafScript): ArkTxInput {
  return {
    txid: shared.txid,
    vout: shared.vout,
    value: shared.value,
    tapLeafScript: leaf,
    tapTree: shared.script.encode(),
  }
}

// ── submit → check → sign → finalize ─────────────────────────────────────────
/**
 * What a spend asks of the Ark server: take the tx, and read back what it
 * already took. ArkSigner is one as it stands.
 */
export interface ArkServer {
  ark: Pick<ArkProvider, 'submitTx' | 'finalizeTx'>
  indexer: Pick<IndexerProvider, 'getVirtualTxs'>
}

/** Waits between finalize attempts. Finalizing twice is harmless: arkd answers a finalized tx with OK. */
export const FINALIZE_RETRY_MS = [500, 1_500, 4_000]

/** Put the signatures `from` carries on `to`, for the keys `to` has none from yet. */
function takeSigs(from: Transaction, to: Transaction): void {
  for (let i = 0; i < to.inputsLength; i++) {
    const have = to.getInput(i).tapScriptSig ?? []
    const keys = new Set(have.map(([d]) => hex.encode(d.pubKey)))
    const more = (from.getInput(i).tapScriptSig ?? []).filter(([d]) => !keys.has(hex.encode(d.pubKey)))
    if (more.length > 0) to.updateInput(i, { tapScriptSig: [...have, ...more] })
  }
}

/**
 * Every key the leaf names must have signed, on every input. Checked on our own
 * copy — its amounts, scripts and leaf are what we built, so a signature over
 * anything else doesn't verify.
 */
function assertFullySigned(tx: Transaction): void {
  for (let i = 0; i < tx.inputsLength; i++) {
    const leaf = tx.getInput(i).tapLeafScript?.[0]?.[1]
    if (!leaf) throw new Error(`${tx.id} input ${i} has no leaf`)
    verifyTapscriptSignatures(tx, i, decodeTapscript(leaf.subarray(0, -1)).params.pubkeys.map((k: Uint8Array) => hex.encode(k)))
  }
}

/** A copy of `ours` with the server's signatures on, taken from whichever of `theirs` is the same tx; throws unless that completes it. */
function completed(ours: Transaction, theirs: Transaction[]): Transaction {
  const same = theirs.find((t) => t.id === ours.id)
  if (!same) throw new Error(`the server returned no copy of ${ours.id}`)
  const tx = decodePsbt(encodePsbt(ours))
  takeSigs(same, tx)
  assertFullySigned(tx)
  return tx
}

/** Whether every key the leaves name has signed. */
export function isFullySigned(tx: Transaction): boolean {
  try {
    assertFullySigned(tx)
    return true
  } catch {
    return false
  }
}

/**
 * The server's co-signed copies of an offchain tx, read back by txid: how a
 * spend that was cut off learns what became of it. undefined when the server
 * did not take the tx — it doesn't know it, or keeps it as refused, which it
 * serves without its signature. Throws when it can't be asked.
 */
export async function acceptedCopies(
  indexer: ArkServer['indexer'],
  arkTx: Transaction,
  checkpoints: Transaction[],
): Promise<{ arkTx: Transaction; checkpoints: Transaction[] } | undefined> {
  const { txs } = await indexer.getVirtualTxs([arkTx.id, ...checkpoints.map((c) => c.id)])
  const theirs = txs.map(decodePsbt)
  const served = checkpoints.map((c) => theirs.find((t) => t.id === c.id))
  if (!served.every((c) => c !== undefined)) return undefined
  try {
    return { arkTx: completed(arkTx, theirs), checkpoints: served }
  } catch {
    return undefined
  }
}

/** The half after acceptance: our checkpoint signature, on top of the server's, and finalize. */
async function signAndFinalize(
  server: ArkServer,
  arkTxid: string,
  checkpoints: Transaction[],
  signCheckpoint: (checkpoint: Transaction) => Promise<Transaction>,
  theirs: Transaction[],
): Promise<void> {
  const final: string[] = []
  for (const checkpoint of checkpoints) {
    final.push(encodePsbt(completed(await signCheckpoint(checkpoint), theirs)))
  }
  for (let attempt = 0; ; attempt++) {
    try {
      await server.ark.finalizeTx(arkTxid, final)
      return
    } catch (e) {
      const wait = FINALIZE_RETRY_MS[attempt]
      if (wait === undefined) throw e
      await new Promise((r) => setTimeout(r, wait))
    }
  }
}

/**
 * Get an offchain tx accepted and finalized. `arkTx` carries every signature
 * but the server's; `checkpoints` are unsigned and `signCheckpoint` adds ours.
 * Returns the arkTxid.
 *
 * Two rules live here, for every spend:
 *
 *  - Our checkpoint signature leaves only once the server's signature on the ark
 *    tx is in hand and verified. A checkpoint's output is the server's alone
 *    after its delay; the ark tx is what takes the money out of it before that,
 *    so signing the one without holding the other hands the coin over (F46).
 *  - Being cut off between submit and finalize is not the end (F47). arkd marks
 *    the inputs spent at submit and creates the outputs at finalize, so a spend
 *    stopped in between has its money in neither place. The tx is deterministic:
 *    building it again gives the same txid, and the server's co-signed copies can
 *    be read back by it. So a refused submit first asks whether the server
 *    already holds this very tx, and finishes that one.
 */
async function submitAndFinalize(
  server: ArkServer,
  arkTx: Transaction,
  checkpoints: Transaction[],
  signCheckpoint: (checkpoint: Transaction) => Promise<Transaction>,
): Promise<string> {
  let theirs: Transaction[]
  try {
    const res = await server.ark.submitTx(encodePsbt(arkTx), checkpoints.map(encodePsbt))
    theirs = [res.finalArkTx, ...res.signedCheckpointTxs].map(decodePsbt)
    completed(arkTx, theirs)
  } catch (submitError) {
    const held = await acceptedCopies(server.indexer, arkTx, checkpoints).catch(() => undefined)
    if (!held) throw submitError
    theirs = held.checkpoints
  }
  await signAndFinalize(server, arkTx.id, checkpoints, signCheckpoint, theirs)
  return arkTx.id
}

/**
 * Finish an offchain tx the server accepted before we were cut off, from the tx
 * as it was submitted. Never submits it: false when the server did not take it.
 * For a spend that can't be built again — its coins were picked for it.
 */
export async function finishAccepted(
  server: ArkServer,
  arkTx: Transaction,
  checkpoints: Transaction[],
  signCheckpoint: (checkpoint: Transaction) => Promise<Transaction>,
): Promise<boolean> {
  const held = await acceptedCopies(server.indexer, arkTx, checkpoints)
  if (!held) return false
  await signAndFinalize(server, arkTx.id, checkpoints, signCheckpoint, held.checkpoints)
  return true
}

// ── the deterministic claim pair ─────────────────────────────────────────────
export interface ClaimPair {
  arkTx: Transaction
  checkpoint: Transaction
}

/**
 * Build the presignable pair (checkpoint + arkTx) that spends the shared vtxo
 * via `leaf` into `outputs`. Fully determined by (input, leaf, outputs,
 * serverUnrollScript), so both signers rebuild the byte-identical pair — that
 * determinism is what makes a presig verifiable.
 */
function buildPair(
  shared: SharedVtxo,
  leaf: TapLeafScript,
  outputs: AtomicOutput[],
  unroll: CSVMultisigTapscript.Type,
): ClaimPair {
  const { arkTx, checkpoints } = buildOffchainTx([arkInput(shared, leaf)], outputs, unroll)
  const [checkpoint] = checkpoints
  if (checkpoints.length !== 1 || !checkpoint) {
    throw new Error(`atomic pair must have exactly 1 checkpoint, got ${checkpoints.length}`)
  }
  return { arkTx, checkpoint }
}

/** The claim pair: shared vtxo → split outputs via the claim leaf (preimage). */
export function buildClaimPair(shared: SharedVtxo, outputs: AtomicOutput[], unroll: CSVMultisigTapscript.Type): ClaimPair {
  return buildPair(shared, roleLeaves(shared.script).claim, outputs, unroll)
}

/** The refund pair: shared vtxo → F's outputs via the refund leaf (after T). */
export function buildRefundPair(shared: SharedVtxo, outputs: AtomicOutput[], unroll: CSVMultisigTapscript.Type): ClaimPair {
  return buildPair(shared, roleLeaves(shared.script).refund, outputs, unroll)
}

/** The cancel pair: shared vtxo → F's outputs via the cancel leaf (no timelock). */
export function buildCancelPair(shared: SharedVtxo, outputs: AtomicOutput[], unroll: CSVMultisigTapscript.Type): ClaimPair {
  return buildPair(shared, roleLeaves(shared.script).cancel, outputs, unroll)
}

// ── presign (funder) ─────────────────────────────────────────────────────────
/** F's two partial signatures over the claim pair — the whole pre-commitment. */
export interface AtomicPresig {
  /** base64 PSBT of the claim arkTx carrying F's tapscript sig. */
  arkTx: string
  /** base64 PSBT of the checkpoint carrying F's tapscript sig. */
  checkpoint: string
}

async function presignPair(pair: ClaimPair, funder: Identity): Promise<AtomicPresig> {
  return {
    arkTx: encodePsbt(await funder.sign(pair.arkTx)),
    checkpoint: encodePsbt(await funder.sign(pair.checkpoint)),
  }
}

/**
 * Funder pre-signs the claim pair (the "2 presigs"). After this F can go
 * offline: C completes the claim from the presig set alone.
 */
export async function presignClaim(
  shared: SharedVtxo,
  outputs: AtomicOutput[],
  unroll: CSVMultisigTapscript.Type,
  funder: Identity,
): Promise<AtomicPresig> {
  return presignPair(buildClaimPair(shared, outputs, unroll), funder)
}

/**
 * One side's two signatures over the COOPERATIVE CANCEL pair, which returns the
 * whole funding at once instead of after T. C gives its half once its LN payment
 * has terminally failed, and F completes and submits it (completeCancel). (A
 * wallet from before that sent F's half and had C submit — finishCancel.)
 *
 * Atomicity is untouched: cancel and claim spend the SAME outpoint, so at most
 * one can ever land. The entire discipline lives on C's side — never sign
 * while an HTLC could still settle, and never pay after signing.
 */
export async function presignCancel(
  shared: SharedVtxo,
  outputs: AtomicOutput[],
  unroll: CSVMultisigTapscript.Type,
  signer: Identity,
): Promise<AtomicPresig> {
  return presignPair(buildCancelPair(shared, outputs, unroll), signer)
}

// ── verify-before-act (claimer) ──────────────────────────────────────────────
export interface VerifiedPresig {
  arkTx: Transaction
  checkpoint: Transaction
  /** Our own rebuild, carrying the other side's verified signature. */
  presignedArkTx: Transaction
  presignedCheckpoint: Transaction
}

/**
 * Verify F's presig against a deterministic local rebuild (plan §3.3
 * verify-before-act — the one remaining critical vector). Rejects if the
 * pre-signed txids don't match our rebuild (i.e. F signed a different split) or
 * if F's tapscript sig is absent, invalid or for the wrong key on the claim leaf.
 */
export function verifyPresig(
  shared: SharedVtxo,
  outputs: AtomicOutput[],
  unroll: CSVMultisigTapscript.Type,
  presig: AtomicPresig,
  funderXOnly: Uint8Array,
): VerifiedPresig {
  return verifyPair(buildClaimPair(shared, outputs, unroll), presig, funderXOnly)
}

/**
 * Same verify-before-act on the CANCEL pair. C rebuilds from its own row and
 * refuses anything that isn't the exact tx it expects — so a funder can't
 * smuggle a different spend in behind a cancel request.
 */
export function verifyCancelPresig(
  shared: SharedVtxo,
  outputs: AtomicOutput[],
  unroll: CSVMultisigTapscript.Type,
  presig: AtomicPresig,
  funderXOnly: Uint8Array,
): VerifiedPresig {
  return verifyPair(buildCancelPair(shared, outputs, unroll), presig, funderXOnly)
}

/** `presigner` is whoever signed ahead: F on a claim, F or C on a cancel. */
function verifyPair(
  { arkTx, checkpoint }: ClaimPair,
  presig: AtomicPresig,
  presigner: Uint8Array,
): VerifiedPresig {
  const theirArkTx = decodePsbt(presig.arkTx)
  const theirCheckpoint = decodePsbt(presig.checkpoint)
  if (theirArkTx.id !== arkTx.id) {
    throw new Error(`presig arkTx txid mismatch — a different tx was signed (${theirArkTx.id} != ${arkTx.id})`)
  }
  if (theirCheckpoint.id !== checkpoint.id) {
    throw new Error('presig checkpoint txid mismatch — a different tx was signed')
  }
  // Both must be signed: the checkpoint (spends the shared coin through the leaf)
  // and the arkTx (spends the closure the checkpoint inherits) — signed, not
  // merely carrying something under the key: C pays the invoice (or shows the
  // preimage) on the strength of this. Verified on our own rebuild, whose
  // amounts, scripts and leaf the other side has no say in.
  const presigned = (ours: Transaction, theirs: Transaction, what: string): Transaction => {
    const tx = decodePsbt(encodePsbt(ours))
    takeSigs(theirs, tx)
    try {
      verifyTapscriptSignatures(tx, 0, [hex.encode(presigner)])
    } catch (e) {
      throw new Error(`the ${what} presig does not verify: ${e instanceof Error ? e.message : e}`)
    }
    return tx
  }
  return {
    arkTx,
    checkpoint,
    presignedArkTx: presigned(arkTx, theirArkTx, 'arkTx'),
    presignedCheckpoint: presigned(checkpoint, theirCheckpoint, 'checkpoint'),
  }
}

// ── claim finish (claimer) ───────────────────────────────────────────────────
/**
 * Wrap an identity so it reveals `preimage` on every input it signs — the claim
 * leaf's ConditionMultisig needs it in the witness (arkd assembles the final
 * witness). Same mechanism as boltz-swap's claimVHTLCIdentity.
 */
export function withPreimage(identity: Identity, preimage: Uint8Array): Identity {
  return {
    ...identity,
    sign: async (tx: Transaction, inputIndexes?: number[]): Promise<Transaction> => {
      let signed = await identity.sign(tx, inputIndexes)
      signed = Transaction.fromPSBT(signed.toPSBT())
      const indexes = inputIndexes ?? Array.from({ length: signed.inputsLength }, (_, i) => i)
      for (const i of indexes) setArkPsbtField(signed, i, ConditionWitness, [preimage])
      return signed
    },
  }
}

/**
 * Claimer completes the claim: verify F's presig, add C's sig + preimage,
 * combine F's presig, submit (server co-signs), re-attach all sigs to the
 * server-signed checkpoint, finalize. Returns the arkTxid.
 */
export async function finishClaim(
  shared: SharedVtxo,
  outputs: AtomicOutput[],
  unroll: CSVMultisigTapscript.Type,
  presig: AtomicPresig,
  claimer: Identity,
  preimage: Uint8Array,
  server: ArkServer,
): Promise<string> {
  const v = verifyPresig(shared, outputs, unroll, presig, funderKey(shared.script))
  return finishPresigned(v, withPreimage(claimer, preimage), server)
}

/**
 * The VHTLC claim (claim leaf = claimer + server + preimage): no presig — the
 * funder's consent is the preimage itself. Same submit/finalize as any single-
 * signer spend; withPreimage puts the preimage on both the checkpoint and the
 * arkTx input (each spends through the hashlocked leaf). Returns the arkTxid.
 */
export function claimAlone(
  shared: SharedVtxo,
  outputs: AtomicOutput[],
  unroll: CSVMultisigTapscript.Type,
  claimer: Identity,
  preimage: Uint8Array,
  server: ArkServer,
): Promise<string> {
  return collaborativeSpend(shared, roleLeaves(shared.script).claim, outputs, unroll, [withPreimage(claimer, preimage)], server)
}

/**
 * C completes the COOPERATIVE CANCEL: verify F's cancel presig, add C's sig,
 * submit + finalize. No preimage — the cancel leaf is a plain F+C+server
 * multisig — and no split: `outputs` is F's own full-value unwind.
 *
 * MUST NOT be called while the LN payment could still settle. Signing here
 * while an HTLC is live would let C pay AND lose the funding; the caller's
 * gate (a terminal LND failure) is the whole safety argument.
 */
export async function finishCancel(
  shared: SharedVtxo,
  outputs: AtomicOutput[],
  unroll: CSVMultisigTapscript.Type,
  presig: AtomicPresig,
  claimer: Identity,
  server: ArkServer,
): Promise<string> {
  const v = verifyCancelPresig(shared, outputs, unroll, presig, funderKey(shared.script))
  return finishPresigned(v, claimer, server)
}

/**
 * F completes the COOPERATIVE CANCEL itself, on C's half (presignCancel). F
 * submits rather than C so that F's checkpoint signature stays home until the
 * server's signature on the ark tx is in hand: C decides whether a payment
 * "failed", so anyone running both C and the server could otherwise ask for a
 * cancel at will and keep the whole coin (F46).
 */
export async function completeCancel(
  shared: SharedVtxo,
  outputs: AtomicOutput[],
  unroll: CSVMultisigTapscript.Type,
  cosig: AtomicPresig,
  funder: Identity,
  server: ArkServer,
): Promise<string> {
  const v = verifyPair(buildCancelPair(shared, outputs, unroll), cosig, claimerKey(shared.script))
  return finishPresigned(v, funder, server)
}

/** Shared completion for a presigned pair: `signer` signs, the other side's half is merged on. Returns the arkTxid. */
async function finishPresigned(v: VerifiedPresig, signer: Identity, server: ArkServer): Promise<string> {
  // The presig goes ONTO the signer's tx, not the other way: the claim signer
  // also sets the preimage (ConditionWitness), which only its copy has.
  const arkTx = await signer.sign(v.arkTx)
  combineTapscriptSigs(v.presignedArkTx, arkTx)
  return submitAndFinalize(server, arkTx, [v.checkpoint], async (checkpoint) =>
    combineTapscriptSigs(v.presignedCheckpoint, await signer.sign(checkpoint, [0])),
  )
}

// ── collaborative spend: refund (F+server) / cancel (F+C+server) ──────────────
/**
 * Single-leaf collaborative spend used for `refund` (F+server, after T) and
 * `cancel` (F+C+server, live). Every non-server signer signs both arkTx and
 * checkpoint; the server co-signs at submit. Returns the arkTxid.
 */
export async function collaborativeSpend(
  shared: SharedVtxo,
  leaf: TapLeafScript,
  outputs: AtomicOutput[],
  unroll: CSVMultisigTapscript.Type,
  signers: Identity[],
  server: ArkServer,
): Promise<string> {
  const { arkTx, checkpoint } = buildPair(shared, leaf, outputs, unroll)

  // NOTE: this tx is DETERMINISTIC given (input outpoint, leaf, outputs) — arkd
  // rebuilds it via offchain.BuildTxs and rejects any txid mismatch, so nSequence/
  // nLockTime can't carry a nonce. arkd's offchain event stream is keyed by
  // arkTxid with full-stream replay, so a failed submit (e.g.
  // FORFEIT_CLOSURE_LOCKED while blocktime lags T) POISONS that txid: later
  // submits ACK 200 but the projection's Accepted branch is tainted and never
  // marks the vtxo spent (mainnet false-refund 2026-07-17,
  // atomic_refund_poison.spike.ts). The only lever is `outputs` — the refund
  // caller re-mints a fresh txid by varying its output split; see refundAtomicSend.

  const signAll = async (tx: Transaction): Promise<Transaction> => {
    const [first, ...rest] = await Promise.all(signers.map((s) => s.sign(tx, [0])))
    if (!first) throw new Error('collaborativeSpend needs at least one signer')
    for (const r of rest) combineTapscriptSigs(r, first)
    return first
  }
  return submitAndFinalize(server, await signAll(arkTx), [checkpoint], signAll)
}

/** Refund the full shared value to F after T (refund leaf, F+server). */
export function refundSpend(
  shared: SharedVtxo,
  outputs: AtomicOutput[],
  unroll: CSVMultisigTapscript.Type,
  funder: Identity,
  server: ArkServer,
): Promise<string> {
  return collaborativeSpend(shared, roleLeaves(shared.script).refund, outputs, unroll, [funder], server)
}

/** Cooperatively unwind the shared vtxo to F (cancel leaf, F+C+server, live). */
export function cancelSpend(
  shared: SharedVtxo,
  outputs: AtomicOutput[],
  unroll: CSVMultisigTapscript.Type,
  funder: Identity,
  claimer: Identity,
  server: ArkServer,
): Promise<string> {
  return collaborativeSpend(shared, roleLeaves(shared.script).cancel, outputs, unroll, [funder, claimer], server)
}

// ── funding (F spends its own vtxo(s) whole into the shared 4-leaf output) ─────
/**
 * Fund a shared vtxo: the funder spends one or two of its own regular vtxos
 * WHOLE into the 4-leaf shared output (which MUST be `outputs[0]`) — no funding
 * change — and submits/finalizes the offchain tx. For a no-Wallet funder (arkswapd
 * on receive); a Wallet-backed funder can use `Wallet.sendBitcoin` instead. Each
 * `funderInput` is one of the funder's vtxos spent via its forfeit leaf
 * (DefaultVtxo.Script.forfeit); one checkpoint is produced per input. Returns
 * the resulting shared vtxo outpoint (always vout 0 — shared output is first).
 *
 * `beforeSubmit` gets the tx as it goes out, to be written down: the coins were
 * picked for it, so unlike the other spends it can't be built again, and one cut
 * off before its finalize is finished only from that copy (finishFunding).
 */
export async function fundShared(
  funderInputs: ArkTxInput[],
  outputs: AtomicOutput[],
  unroll: CSVMultisigTapscript.Type,
  funder: Identity,
  server: ArkServer,
  beforeSubmit?: (tx: SubmittedFunding) => void,
): Promise<{ txid: string; vout: number }> {
  if (funderInputs.length === 0) throw new Error('fundShared needs at least one input')
  const { arkTx, checkpoints } = buildOffchainTx(funderInputs, outputs, unroll)
  if (checkpoints.length !== funderInputs.length) {
    throw new Error(`expected ${funderInputs.length} checkpoints, got ${checkpoints.length}`)
  }

  // Standard collaborative send over each input's forfeit leaf: funder signs the
  // arkTx (all inputs) + every checkpoint, the server co-signs each at submit.
  const signed = await funder.sign(arkTx)
  beforeSubmit?.({ arkTx: encodePsbt(signed), checkpoints: checkpoints.map(encodePsbt) })
  const txid = await submitAndFinalize(server, signed, checkpoints, (c) => funder.sign(c, [0]))
  return { txid, vout: 0 }
}

/** A funding as fundShared submitted it: base64 PSBTs, the checkpoints without our signature. */
export interface SubmittedFunding {
  arkTx: string
  checkpoints: string[]
}

/** Finish a funding the server accepted before we were cut off; undefined when it never took it. */
export async function finishFunding(
  tx: SubmittedFunding,
  funder: Identity,
  server: ArkServer,
): Promise<{ txid: string; vout: number; value: number } | undefined> {
  const arkTx = decodePsbt(tx.arkTx)
  if (!(await finishAccepted(server, arkTx, tx.checkpoints.map(decodePsbt), (c) => funder.sign(c, [0])))) return undefined
  return { txid: arkTx.id, vout: 0, value: Number(arkTx.getOutput(0).amount) }
}

// ── uexit onchain sweep (after unroll, #02) ──────────────────────────────────
export interface UexitSweepArgs {
  txid: string
  vout: number
  value: number
  script: SwapScript
  /** BIP68 sequence for the CSV exit delay (timelockToSequence of d). */
  sequence: number
  /** Destination onchain scriptPubKey (e.g. F's P2TR). */
  outputScript: Uint8Array
  /** Onchain fee in sats (output = value − fee). */
  feeSats: number
}

/**
 * Build the (unsigned) onchain tx that sweeps a fully-unrolled shared output via
 * the uexit leaf (CSV d, F only). Caller signs with F and finalizes. Version 2
 * for BIP68 relative-timelock enforcement.
 */
export function buildUexitSweep(args: UexitSweepArgs): Transaction {
  const out = args.value - args.feeSats
  if (out <= 0) throw new Error(`uexit sweep fee ${args.feeSats} ≥ value ${args.value}`)
  const tx = new Transaction({ version: 2 })
  tx.addInput({
    txid: args.txid,
    index: args.vout,
    witnessUtxo: { amount: BigInt(args.value), script: args.script.pkScript },
    tapLeafScript: [roleLeaves(args.script).uexit],
    sequence: args.sequence,
  })
  tx.addOutput({ script: args.outputScript, amount: BigInt(out) })
  return tx
}

// ── poisoned-txid recovery (shared by the funder's send refund and the server's receive refund) ──
/**
 * arkd rejects a refund submitted before chain MTP passes T — and that rejected
 * arkTxid is then POISONED: later submits ACK but never register (mainnet
 * false-refund 2026-07-17). The tx is deterministic in (input, leaf, outputs),
 * so the only way to a fresh txid is a different output split. Attempt 1 is the
 * clean single output; the rest split V across a regular and a sub-dust output
 * to the same owner (same total, new txid), with the regular part kept ≥ dust.
 */
export function freshTxidAttempts(ourAddr: ArkAddress, value: number, dust: number): AtomicOutput[][] {
  const maxK = Math.min(20, value - dust)
  const attempts: AtomicOutput[][] = [[{ script: ourAddr.pkScript, amount: BigInt(value) }]]
  for (let k = 1; k <= maxK; k++) {
    attempts.push([
      { script: ourAddr.pkScript, amount: BigInt(value - k) },
      { script: ourAddr.subdustPkScript, amount: BigInt(k) },
    ])
  }
  return attempts
}

/**
 * The variant that already spent `shared` through the refund (or cancel) leaf,
 * or undefined when something else did. One arkd accepted but we never finalized
 * (or never wrote down) leaves the coin spent with the money nowhere: sending
 * that same variant again finishes it (F47). `spent` is the coin as the indexer
 * reports it.
 */
function acceptedVariant(
  build: typeof buildRefundPair,
  shared: SharedVtxo,
  attempts: AtomicOutput[][],
  unroll: CSVMultisigTapscript.Type,
  spent: { spentBy?: string; arkTxId?: string },
): AtomicOutput[] | undefined {
  // The checkpoint depends on the leaf alone, so one build rules every other leaf out.
  const [first] = attempts
  if (!spent.spentBy || !first || build(shared, first, unroll).checkpoint.id !== spent.spentBy) return undefined
  return attempts.find((outputs) => build(shared, outputs, unroll).arkTx.id === spent.arkTxId)
}

type AcceptedLookup = (
  shared: SharedVtxo,
  attempts: AtomicOutput[][],
  unroll: CSVMultisigTapscript.Type,
  spent: { spentBy?: string; arkTxId?: string },
) => AtomicOutput[] | undefined
export const acceptedRefund: AcceptedLookup = (...args) => acceptedVariant(buildRefundPair, ...args)
export const acceptedCancel: AcceptedLookup = (...args) => acceptedVariant(buildCancelPair, ...args)

/** arkd's answer for a CLTV refund submitted before the chain clock reached T. */
export const isBlocktimeLocked = (e: unknown): boolean =>
  e instanceof Error &&
  (/FORFEIT_CLOSURE_LOCKED/.test(e.message) || (e as { code?: number }).code === 11)
