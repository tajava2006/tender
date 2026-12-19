import type { Db } from './db'

// Durable record of refreshes paid for before they were due (early_refresh.ts).
// Written before the intent is registered, because it is more than a ledger:
// the exit vault reads it to tell the coins such a refresh consumed from coins
// the server dropped (resolveOwnRefresh in exit/evidence.ts). /history mirrors
// it like `offboards`.

export type PaidRefreshState = 'pending' | 'settled' | 'failed'

export interface PaidRefresh {
  id: number
  /** "txid:vout" of every coin signed into the intent */
  inputs: string[]
  /** The one coin it asked for in return. */
  outputSat: number
  feeSat: number
  state: PaidRefreshState
  /** The commitment txid, once the round is known to have landed. */
  arkTxid: string | null
}

interface Row {
  id: number
  inputs_json: string
  output_sat: number
  fee_sat: number
  state: PaidRefreshState
  ark_txid: string | null
}

const nowSec = (): number => Math.floor(Date.now() / 1000)

const fromRow = (r: Row): PaidRefresh => ({
  id: r.id,
  inputs: JSON.parse(r.inputs_json) as string[],
  outputSat: r.output_sat,
  feeSat: r.fee_sat,
  state: r.state,
  arkTxid: r.ark_txid,
})

export function createPaidRefresh(
  db: Db,
  args: { inputs: string[]; outputSat: number; feeSat: number },
): number {
  const row = db
    .query<{ id: number }, [string, number, number, number]>(
      `INSERT INTO paid_refreshes (inputs_json, output_sat, fee_sat, state, created_at)
       VALUES (?, ?, ?, 'pending', ?) RETURNING id`,
    )
    .get(JSON.stringify(args.inputs), args.outputSat, args.feeSat, nowSec())
  if (!row) throw new Error('failed to insert paid refresh row')
  return row.id
}

/** Also revives a 'failed' row: the round landed although we lost sight of it. */
export function settlePaidRefresh(db: Db, id: number, arkTxid: string): void {
  db.query(
    `UPDATE paid_refreshes SET state = 'settled', ark_txid = ?, error = NULL, settled_at = ?
     WHERE id = ? AND state <> 'settled'`,
  ).run(arkTxid, nowSec(), id)
}

export function failPaidRefresh(db: Db, id: number, error: string): void {
  db.query(
    `UPDATE paid_refreshes SET state = 'failed', error = ?, settled_at = ?
     WHERE id = ? AND state = 'pending'`,
  ).run(error, nowSec(), id)
}

/**
 * Boot pass: no settle survives a restart. If the round landed anyway, the
 * exit vault's next pass sees the coin it made and settles the row.
 */
export function sweepInterruptedPaidRefreshes(db: Db): number {
  return db
    .query(
      `UPDATE paid_refreshes SET state = 'failed', error = 'interrupted by restart', settled_at = ?
       WHERE state = 'pending'`,
    )
    .run(nowSec()).changes
}

export function listPaidRefreshes(db: Db): PaidRefresh[] {
  return db
    .query<Row, []>(
      `SELECT id, inputs_json, output_sat, fee_sat, state, ark_txid FROM paid_refreshes ORDER BY id DESC`,
    )
    .all()
    .map(fromRow)
}
