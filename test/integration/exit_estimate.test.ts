import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { ChainTxType, SingleKey } from '@arkade-os/sdk'
import { openTempDb, type TempDb } from '../helpers/db'
import { makeSignedExitFixture } from '../helpers/exit'
import { storeVtxoWithProofs } from '../../src/exit/vault'
import { estimateExit, finalizeProofTx, measureProofs } from '../../src/exit/estimate'

const walletKey = SingleKey.fromPrivateKey(new Uint8Array(32).fill(7))

describe('exit estimate', () => {
  let temp: TempDb
  beforeEach(() => {
    temp = openTempDb()
  })
  afterEach(() => {
    temp.cleanup()
  })

  test('measures real finalized vsizes and prices the full path', async () => {
    const f = await makeSignedExitFixture(1, { identity: walletKey })
    storeVtxoWithProofs(temp.db, f.vtxo, f.proofs)

    const est = estimateExit(temp.db, f.txid, 0, 2)!
    expect(est.proofComplete).toBe(true)
    expect(est.packages).toBe(1)
    expect(est.txs[0]!.vsize).toBeGreaterThan(100) // finalized measurement, not a guess
    expect(est.childVb).toBeGreaterThan(90)
    expect(est.sweepVb).toBeGreaterThan(80) // tapscript input + P2TR output
    expect(est.totalVb).toBe(est.parentVb + est.childVb * est.packages + est.sweepVb)
    expect(est.totalFeeSat).toBe(est.totalVb * 2)
    expect(est.uneconomical).toBe(false) // 10k sats vs ~700 sats of fees
    expect(est.feePctOfValue).toBeGreaterThan(0)
  })

  test('deep chains scale linearly — every hop is another package', async () => {
    const hop = await makeSignedExitFixture(2, { identity: walletKey })
    const f = await makeSignedExitFixture(3, { identity: walletKey })
    // splice a second ARK hop into the vtxo's ancestry
    const chain = [
      f.chain[0]!,
      { txid: hop.txid, type: ChainTxType.ARK, expiresAt: '1783431985', spends: [f.parentTxid] },
      f.chain[1]!,
    ]
    storeVtxoWithProofs(temp.db, { ...f.vtxo, chain }, [...f.proofs, ...hop.proofs])

    const est = estimateExit(temp.db, f.txid, 0, 2)!
    expect(est.packages).toBe(2)
    expect(est.unrollVb).toBe(est.parentVb + est.childVb * 2)
  })

  test('a small vtxo at a high fee rate is flagged uneconomical', async () => {
    const f = await makeSignedExitFixture(4, { identity: walletKey, valueSat: 700 })
    storeVtxoWithProofs(temp.db, f.vtxo, f.proofs)

    const est = estimateExit(temp.db, f.txid, 0, 10)!
    expect(est.totalFeeSat).toBeGreaterThan(700)
    expect(est.uneconomical).toBe(true)
    expect(est.feePctOfValue).toBeGreaterThan(100)
  })

  test('missing proofs are reported, priced parts still shown', async () => {
    const f = await makeSignedExitFixture(5, { identity: walletKey })
    storeVtxoWithProofs(temp.db, f.vtxo, []) // chain known, proof never mirrored

    const est = estimateExit(temp.db, f.txid, 0, 2)!
    expect(est.proofComplete).toBe(false)
    expect(est.packages).toBe(0)
    expect(est.sweepVb).toBeGreaterThan(0) // tapTree is stored, sweep still priced
  })

  test('unknown outpoint → null', () => {
    expect(estimateExit(temp.db, 'f'.repeat(64), 0, 2)).toBeNull()
  })

  // Choosing a payment's coins prices every ancestor of every candidate; decoding
  // them all again each time is what made a zap from a phone wait for seconds.
  describe('a proof is measured once', () => {
    const sizes = () =>
      temp.db.query<{ txid: string; vsize: number | null }, []>('SELECT txid, vsize FROM exit_proof_txs').all()
    const spoil = (txid: string) => temp.db.query('UPDATE exit_proof_txs SET psbt_base64 = ? WHERE txid = ?').run('not-a-psbt', txid)

    test('the first estimate keeps the size, the next one does not read the PSBT', async () => {
      const f = await makeSignedExitFixture(6, { identity: walletKey })
      storeVtxoWithProofs(temp.db, f.vtxo, f.proofs)
      expect(sizes()).toEqual([{ txid: f.txid, vsize: null }])

      const first = estimateExit(temp.db, f.txid, 0, 2)!
      expect(sizes()).toEqual([{ txid: f.txid, vsize: finalizeProofTx(ChainTxType.ARK, f.psbtB64).vsize }])
      spoil(f.txid)
      expect(estimateExit(temp.db, f.txid, 0, 2)).toEqual(first)
    })

    test('measureProofs does it ahead of the first estimate, past a row it cannot read', async () => {
      const [a, bad, c] = await Promise.all([7, 8, 9].map((seed) => makeSignedExitFixture(seed, { identity: walletKey })))
      for (const f of [a!, bad!, c!]) storeVtxoWithProofs(temp.db, f.vtxo, f.proofs)
      spoil(bad!.txid)

      await measureProofs(temp.db, () => false)
      const kept = new Map(sizes().map((r) => [r.txid, r.vsize]))
      expect(kept.get(a!.txid)).toBe(finalizeProofTx(ChainTxType.ARK, a!.psbtB64).vsize)
      expect(kept.get(bad!.txid)).toBeNull()
      expect(kept.get(c!.txid)).toBe(finalizeProofTx(ChainTxType.ARK, c!.psbtB64).vsize)
    })

    test('measureProofs lets go as soon as it is stopped', async () => {
      const [a, b] = await Promise.all([10, 11].map((seed) => makeSignedExitFixture(seed, { identity: walletKey })))
      for (const f of [a!, b!]) storeVtxoWithProofs(temp.db, f.vtxo, f.proofs)

      let looks = 0
      await measureProofs(temp.db, () => ++looks > 1)
      expect(sizes().filter((r) => r.vsize !== null)).toHaveLength(1)
    })
  })
})
