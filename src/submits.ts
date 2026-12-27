import { hex } from '@scure/base'
import { DigestMismatchError, isArkError, RestArkProvider, RestIndexerProvider, type ArkProvider, type Identity } from '@arkade-os/sdk'
import { acceptedCopies, decodePsbt, encodePsbt, FINALIZE_RETRY_MS, finishAccepted, isFullySigned, type ArkServer } from 'arkswap-core'
import type { Db } from './db'
import { getProofPsbts } from './exit/vault'
import { failArkSend, settleArkSend } from './history'

// Every offchain tx this wallet hands the Ark server, written down before it
// leaves. Two things rest on it:
//
//  - A send cut off halfway gets finished. The server marks the inputs spent
//    when it takes the tx and creates the outputs only at finalize; stopped in
//    between, the money is in neither place (F47). The swap spends can be built
//    again from their own row, a wallet send can't: its coins were picked for it.
//  - We always hold the tx that stops the server. A checkpoint's output is the
//    server's alone after its delay, and the ark tx is what takes the money out
//    of it before that (F46). The server's signature on it comes with the submit
//    answer, and is on disk before our checkpoint signature goes out — and stays
//    until the exit vault has the same proof.
//
// It sits on the provider rather than in the send code, so nothing that submits
// can go around it: the SDK's own sends included.

type Submitter = Pick<ArkProvider, 'submitTx' | 'finalizeTx' | 'getInfo'>

/**
 * A wallet send whose outcome this call could not learn. The server may hold it,
 * and then it is finished in the background: report it as pending, never failed.
 */
export class SubmitUnresolved extends Error {
  constructor(
    readonly arkTxid: string,
    cause: unknown,
  ) {
    super(`the Ark server may have taken this send (${cause instanceof Error ? cause.message : cause}) — it is being followed up in the background`, { cause })
    this.name = 'SubmitUnresolved'
  }
}

/** The recovery leaves a submit this young to the call that made it. */
const LIVE_MS = 60_000
/** After this long, a tx the server doesn't know never reached it. */
const NEVER_ARRIVED_MS = 600_000
/** Past any batch's life there is nothing left to defend. */
const KEEP_MS = 32 * 86_400_000
/** A submit from before this process started has no call behind it. */
const processStart = Date.now()

interface Row {
  arkTxid: string
  arkTx: string
  checkpoints: string[]
  finalCheckpoints?: string[]
  submittedAt: number
}

function rows(db: Db, state: 'open' | 'finalized'): Row[] {
  return db
    .query<{ ark_txid: string; ark_tx: string; checkpoints: string; final_checkpoints: string | null; submitted_at: number }, [string]>(
      `SELECT * FROM offchain_submits WHERE state = ? ORDER BY submitted_at`,
    )
    .all(state)
    .map((r) => ({
      arkTxid: r.ark_txid,
      arkTx: r.ark_tx,
      checkpoints: JSON.parse(r.checkpoints) as string[],
      finalCheckpoints: r.final_checkpoints ? (JSON.parse(r.final_checkpoints) as string[]) : undefined,
      submittedAt: r.submitted_at,
    }))
}

const drop = (db: Db, arkTxid: string): void => void db.query(`DELETE FROM offchain_submits WHERE ark_txid = ?`).run(arkTxid)
const setState = (db: Db, arkTxid: string, state: 'finalized' | 'closed'): void =>
  void db.query(`UPDATE offchain_submits SET state = ? WHERE ark_txid = ?`).run(state, arkTxid)

const outputScripts = (arkTxB64: string): string[] => {
  const tx = decodePsbt(arkTxB64)
  return Array.from({ length: tx.outputsLength }, (_, i) => hex.encode(tx.getOutput(i).script ?? new Uint8Array()))
}

/** Is a submit still unsettled that pays `script`? Until it is, "no coin there" doesn't mean none is coming. */
export function hasOpenSubmitTo(db: Db, script: string): boolean {
  return rows(db, 'open').some((r) => outputScripts(r.arkTx).includes(script))
}

/** Has anything paying `script` gone out that wasn't turned down on the spot? */
export function wasSubmittedTo(db: Db, script: string): boolean {
  return db
    .query<{ ark_tx: string }, []>(`SELECT ark_tx FROM offchain_submits`)
    .all()
    .some((r) => outputScripts(r.ark_tx).includes(script))
}

/**
 * Takes a submit to the Ark server in our place and brings its answer. Throws
 * NotSubmitted when it didn't, the server's own error when that is the answer, and
 * anything else for "no idea".
 */
export type Carrier = ArkProvider['submitTx']

/** A carrier says the Ark server never got the tx. */
export class NotSubmitted extends Error {}

const carriers = new Map<string, Carrier>()

/** The next submit of a tx paying `script` leaves through `carry`. Returns the undo. */
export function submitVia(script: string, carry: Carrier): () => void {
  carriers.set(script, carry)
  return () => {
    if (carriers.get(script) === carry) carriers.delete(script)
  }
}

const carrierOf = (arkTxB64: string): Carrier | undefined =>
  carriers.size === 0 ? undefined : outputScripts(arkTxB64).map((s) => carriers.get(s)).find((c) => c !== undefined)

type Outpoint = { txid: string; vout: number }
const finalizing = new Map<string, (coin: Outpoint) => void>()

/**
 * Calls back when a tx paying `script` is about to be finalized: it is accepted,
 * its txid can't change any more and both sides' signatures are stored — one
 * round trip before the coin exists. Synchronous, right before the request goes
 * out, so whatever it starts travels beside the finalize. Returns the unsubscribe.
 */
export function onFinalizing(script: string, listener: (coin: Outpoint) => void): () => void {
  finalizing.set(script, listener)
  return () => {
    if (finalizing.get(script) === listener) finalizing.delete(script)
  }
}

function announceFinalizing(db: Db, arkTxid: string): void {
  if (finalizing.size === 0) return
  const row = db.query<{ ark_tx: string }, [string]>(`SELECT ark_tx FROM offchain_submits WHERE ark_txid = ?`).get(arkTxid)
  if (!row) return
  outputScripts(row.ark_tx).forEach((script, vout) => {
    try {
      finalizing.get(script)?.({ txid: arkTxid, vout })
    } catch (err) {
      // the finalize behind it is what moves the money
      console.warn(`submits: a finalize listener threw for ${arkTxid}:`, err)
    }
  })
}

/** The server read the tx and turned it down. "duplicated" is the opposite: it already has it. */
const turnedDown = (e: unknown): boolean =>
  e instanceof DigestMismatchError ||
  e instanceof NotSubmitted || (isArkError(e) && e.name !== 'INTERNAL_ERROR' && !/duplicated offchain tx/.test(e.message))

/** An input went on chain after the submit, so no retry can ever finalize it. */
const neverFinishable = (e: unknown): boolean => isArkError(e) && e.name === 'VTXO_ALREADY_UNROLLED'

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/**
 * Put the journal on `provider`, in place. `patient` is for the wallet's own
 * provider, whose caller (the SDK) sends each request once: a dropped one is
 * asked about and sent again for a few seconds, and what still isn't settled
 * then throws SubmitUnresolved. The swap spends retry and recover by themselves
 * (submitAndFinalize) and get every error as it came.
 */
export function journalSubmits<P extends Submitter>(
  db: Db,
  provider: P,
  indexer: ArkServer['indexer'],
  { patient = false, retryMs = FINALIZE_RETRY_MS }: { patient?: boolean; retryMs?: readonly number[] } = {},
): P {
  const submit = provider.submitTx.bind(provider)
  const finalize = provider.finalizeTx.bind(provider)
  const waits = patient ? retryMs : []

  provider.submitTx = async (arkTxB64, checkpointsB64) => {
    const arkTx = decodePsbt(arkTxB64)
    const first = db.query(`SELECT 1 FROM offchain_submits WHERE ark_txid = ?`).get(arkTx.id) === null
    db.query(
      `INSERT INTO offchain_submits (ark_txid, ark_tx, checkpoints, state, submitted_at) VALUES (?, ?, ?, 'open', ?)
       ON CONFLICT(ark_txid) DO UPDATE SET submitted_at = excluded.submitted_at`,
    ).run(arkTx.id, arkTxB64, JSON.stringify(checkpointsB64), Date.now())
    const answered = (finalArkTx: string): void =>
      void db.query(`UPDATE offchain_submits SET server_ark_tx = ? WHERE ark_txid = ?`).run(finalArkTx, arkTx.id)

    const carry = carrierOf(arkTxB64)
    // Whether an earlier request may have got there: a refusal after that may be
    // about the coins it spent.
    let maybeThere = !first
    for (let attempt = 0; ; attempt++) {
      try {
        const res = await (carry ?? submit)(arkTxB64, checkpointsB64)
        answered(res.finalArkTx)
        return res
      } catch (e) {
        const refused = turnedDown(e)
        if (refused && !maybeThere && !carry) {
          drop(db, arkTx.id)
          throw e
        }
        // A carrier's word is not the server's: believed wrongly, it would cost us
        // the record of a tx that holds our coins. The server is asked itself, and
        // for its info too, in case that is what the refusal was about (the provider
        // does this for its own submits).
        const [held] = await Promise.all([
          acceptedCopies(indexer, arkTx, checkpointsB64.map(decodePsbt)).catch(() => null),
          carry && refused ? provider.getInfo().catch(() => {}) : undefined,
        ])
        if (held) {
          const finalArkTx = encodePsbt(held.arkTx)
          answered(finalArkTx)
          return { arkTxid: arkTx.id, finalArkTx, signedCheckpointTxs: held.checkpoints.map(encodePsbt) }
        }
        const couldAsk = held === undefined
        if (refused && !maybeThere && couldAsk) {
          drop(db, arkTx.id)
          throw e
        }
        if (!refused) maybeThere = true
        const wait = waits[attempt]
        if (wait === undefined || (refused && maybeThere)) throw patient ? new SubmitUnresolved(arkTx.id, e) : e
        await sleep(wait)
      }
    }
  }

  /**
   * The gate every checkpoint signature of ours passes on its way out: the
   * server's own on the ark tx is stored by then. A submit answered in time has
   * put it there; one picked up later (recoverSubmits, a swap spend's own look)
   * fetches it here.
   */
  const holdServerSignature = async (arkTxid: string): Promise<void> => {
    const row = db
      .query<{ ark_tx: string; checkpoints: string; server_ark_tx: string | null }, [string]>(
        `SELECT ark_tx, checkpoints, server_ark_tx FROM offchain_submits WHERE ark_txid = ?`,
      )
      .get(arkTxid)
    if (!row || (row.server_ark_tx && isFullySigned(decodePsbt(row.server_ark_tx)))) return
    const held = await acceptedCopies(indexer, decodePsbt(row.ark_tx), (JSON.parse(row.checkpoints) as string[]).map(decodePsbt))
    if (!held) throw new Error(`the Ark server shows no signature of its own on ${arkTxid}: it does not get ours`)
    db.query(`UPDATE offchain_submits SET server_ark_tx = ? WHERE ark_txid = ?`).run(encodePsbt(held.arkTx), arkTxid)
  }

  provider.finalizeTx = async (arkTxid, finalCheckpoints) => {
    await holdServerSignature(arkTxid)
    db.query(`UPDATE offchain_submits SET final_checkpoints = ? WHERE ark_txid = ?`).run(JSON.stringify(finalCheckpoints), arkTxid)
    announceFinalizing(db, arkTxid)
    for (let attempt = 0; ; attempt++) {
      try {
        await finalize(arkTxid, finalCheckpoints)
        setState(db, arkTxid, 'finalized')
        return
      } catch (e) {
        if (neverFinishable(e)) {
          console.warn(`submits: ${arkTxid} can't be finalized any more, an input is on chain:`, e)
          setState(db, arkTxid, 'closed')
          throw e
        }
        const wait = waits[attempt]
        if (wait === undefined) throw patient ? new SubmitUnresolved(arkTxid, e) : e
        await sleep(wait)
      }
    }
  }
  return provider
}

/** The Ark server for one swap spend, or the recovery below: journaled, on a provider of its own. */
export function journaledServer(db: Db, arkServerUrl: string): { ark: RestArkProvider; indexer: RestIndexerProvider } {
  const indexer = new RestIndexerProvider(arkServerUrl)
  return { ark: journalSubmits(db, new RestArkProvider(arkServerUrl), indexer), indexer }
}

/**
 * Whether the exit vault can stand in for the row. A coin of ours the tx made
 * must be mirrored as the wallet's own: a swap's row in the vault goes away with
 * the swap, possibly before the change beside it was mirrored.
 */
function vaulted(db: Db, row: Row, ownScript: string): boolean {
  const own = outputScripts(row.arkTx).includes(ownScript)
  const covered = db
    .query(`SELECT 1 FROM exit_vtxos WHERE instr(chain_json, ?) > 0 ${own ? `AND source = 'wallet'` : ''} LIMIT 1`)
    .get(row.arkTxid)
  const proof = covered ? getProofPsbts(db, [row.arkTxid]).get(row.arkTxid) : undefined
  return proof !== undefined && isFullySigned(decodePsbt(proof))
}

const complained = new Set<string>()

/**
 * Finish what was cut off (boot, then every reconcile tick, before the swap
 * passes look at the same coins). `server` is a journaledServer, not the
 * wallet's provider: this must not wait out the wallet's retries.
 */
export async function recoverSubmits(
  db: Db,
  server: ArkServer,
  wallet: { identity: Identity; ownScript: string },
  { liveMs = LIVE_MS }: { liveMs?: number } = {},
): Promise<void> {
  const now = Date.now()
  db.query(`DELETE FROM offchain_submits WHERE submitted_at < ?`).run(now - KEEP_MS)
  for (const row of rows(db, 'finalized')) if (vaulted(db, row, wallet.ownScript)) drop(db, row.arkTxid)

  for (const row of rows(db, 'open')) {
    const age = now - row.submittedAt
    if (row.submittedAt > processStart && age < liveMs) continue
    try {
      if (row.finalCheckpoints) {
        await server.ark.finalizeTx(row.arkTxid, row.finalCheckpoints)
      } else if (
        !(await finishAccepted(server, decodePsbt(row.arkTx), row.checkpoints.map(decodePsbt), (c) => wallet.identity.sign(c, [0])))
      ) {
        if (age > NEVER_ARRIVED_MS) {
          drop(db, row.arkTxid)
          failArkSend(db, row.arkTxid, 'the Ark server never took it')
          console.warn(`submits: the Ark server doesn't hold ${row.arkTxid} — it never arrived, or was turned down`)
        }
        continue
      }
      settleArkSend(db, row.arkTxid)
      console.log(`submits: finished ${row.arkTxid}, cut off ${Math.round(age / 1000)}s ago`)
    } catch (err) {
      if (neverFinishable(err)) failArkSend(db, row.arkTxid, 'an input went on chain before it was finalized')
      // Also where a swap spend lands that needs the other side's signature: its
      // own pass finishes that one.
      if (!complained.has(row.arkTxid)) console.warn(`submits: ${row.arkTxid} is not finished yet:`, err)
      complained.add(row.arkTxid)
    }
  }
}
