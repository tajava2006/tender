import { describe, expect, test } from 'bun:test'
import type { OperatorInfo, ExtendedVirtualCoin } from '@arkade-os/sdk'
import {
  classifyVtxos,
  lnMax,
  offboardDustChange,
  offboardFeeSat,
  offboardMaxSat,
} from '../../src/send'

const DUST = 330n

function vtxo(opts: {
  value: number
  state?: string
  isSpent?: boolean
  batchExpiry?: number
}): ExtendedVirtualCoin {
  return {
    txid: 'aa'.repeat(32),
    vout: 0,
    value: opts.value,
    isSpent: opts.isSpent ?? false,
    createdAt: new Date(),
    // SDK 0.5 coin shape: flat flags + expiresAt (the 0.4 virtualStatus object is gone).
    // `state` / `batchExpiry` stay as the fixture's vocabulary.
    isSwept: opts.state === 'swept',
    isPreconfirmed: opts.state === 'preconfirmed',
    isUnrolled: false,
    expiresAt: new Date(opts.batchExpiry ?? Date.now() + 30 * 86_400_000),
  } as unknown as ExtendedVirtualCoin
}

function arkInfo(intentFee: Record<string, string> = {}): OperatorInfo {
  return { dust: DUST, fees: { intentFee, txFeeRate: '1' } } as unknown as OperatorInfo
}

describe('classifyVtxos', () => {
  test('buckets by rail-availability and sums totals', () => {
    const b = classifyVtxos(
      [
        vtxo({ value: 1000 }), // offchain-spendable
        vtxo({ value: 100 }), // sub-dust (< 330)
        vtxo({ value: 5000, state: 'swept' }), // recoverable
        vtxo({ value: 9999, isSpent: true }), // excluded (spent)
      ],
      DUST,
    )
    expect(b.spendable.length).toBe(1)
    expect(b.subdust.length).toBe(1)
    expect(b.recoverable.length).toBe(1)
    expect(b.spendableSat).toBe(1000)
    expect(b.subdustSat).toBe(100)
    expect(b.recoverableSat).toBe(5000)
    expect(b.roundTotalSat).toBe(6100)
  })

  test('expired (not swept) is recoverable, not spendable', () => {
    const b = classifyVtxos([vtxo({ value: 1000, batchExpiry: Date.now() - 86_400_000 })], DUST)
    expect(b.spendable.length).toBe(0)
    expect(b.recoverable.length).toBe(1)
  })
})

describe('lnMax', () => {
  const at = (pct: number | null, ...coins: Parameters<typeof vtxo>[0][]) => lnMax(classifyVtxos(coins.map(vtxo), DUST), pct)

  test('invoice + fee is every spendable sat, over however many coins', () => {
    expect(at(0.5, { value: 3_001 })).toEqual({ sat: 2_986 }) // + 15
    expect(at(0.5, { value: 6_000 }, { value: 4_000 })).toEqual({ sat: 9_950 }) // + 50
  })

  test('none when it would strand coins a swap cannot spend', () => {
    expect(at(0.5, { value: 3_001 }, { value: 100 })).toMatchObject({ reason: expect.stringContaining('100 sats of sub-dust/swept') })
    expect(at(0.5, { value: 3_001 }, { value: 5_000, state: 'swept' })).toMatchObject({ reason: expect.stringContaining('Refresh first') })
  })

  test('none at a total the rounded-up fee skips, without the fee, or with nothing', () => {
    expect(at(0.5, { value: 1_006 })).toMatchObject({ reason: expect.stringContaining('No Max at 1,006 sats') })
    expect(at(null, { value: 3_001 })).toMatchObject({ reason: expect.stringContaining('fee is not known') })
    expect(at(0.5)).toEqual({ reason: 'Nothing to send.' })
  })
})

describe('offboard fee + max', () => {
  test('fee is 0 with empty intent-fee program (our policy)', () => {
    expect(offboardFeeSat(arkInfo(), 5000)).toBe(0)
  })

  test('flat onchainOutput program is applied', () => {
    expect(offboardFeeSat(arkInfo({ onchainOutput: '1000.0' }), 5000)).toBe(1000)
  })

  test('max = full round total (incl. sub-dust + swept) minus fee', () => {
    const b = classifyVtxos(
      [vtxo({ value: 5000 }), vtxo({ value: 100 }), vtxo({ value: 2000, state: 'swept' })],
      DUST,
    ) // roundTotal = 7100
    expect(offboardMaxSat(arkInfo({ onchainOutput: '1000.0' }), b)).toBe(6100)
  })

  test('max is null when total minus fee is below dust (stuck)', () => {
    const b = classifyVtxos([vtxo({ value: 400 })], DUST) // total 400
    expect(offboardMaxSat(arkInfo({ onchainOutput: '100.0' }), b)).toBeNull() // 300 < 330
  })
})

describe('offboardDustChange', () => {
  // The 2026-08-01 shape: 10000 + 300×4 = 11200 total, flat 1000 output fee.
  const info = arkInfo({ onchainOutput: '1000.0' })
  const buckets = () =>
    classifyVtxos(
      [
        vtxo({ value: 10000 }),
        vtxo({ value: 300 }),
        vtxo({ value: 300 }),
        vtxo({ value: 300 }),
        vtxo({ value: 300 }),
      ],
      DUST,
    )

  test('amount in the top-dust window is blocked with a suggestion', () => {
    // gross 10100 + 1000 = 11100 → change 100 ∈ (0, 330)
    const hit = offboardDustChange(info, buckets(), 10100)
    expect(hit).not.toBeNull()
    expect(hit!.changeSat).toBe(100)
    // largest recipient keeping a ≥ dust change: 11200 − 330 − 1000
    expect(hit!.maxKeepingChangeSat).toBe(9870)
  })

  test('change exactly at dust passes', () => {
    expect(offboardDustChange(info, buckets(), 9870)).toBeNull() // change 330
  })

  test('exact drain (change 0) passes', () => {
    expect(offboardDustChange(info, buckets(), 10200)).toBeNull() // gross 11200 = total
  })

  test('insufficient funds is not this guard (falls through to the SDK)', () => {
    expect(offboardDustChange(info, buckets(), 10300)).toBeNull() // gross > total
  })

  test('zero-fee program (our policy) still detects the window', () => {
    const hit = offboardDustChange(arkInfo(), classifyVtxos([vtxo({ value: 500 })], DUST), 400)
    expect(hit).not.toBeNull()
    expect(hit!.changeSat).toBe(100)
    expect(hit!.maxKeepingChangeSat).toBe(170) // 500 − 330
  })

  test('no fitting amount → null suggestion (Max is the only way out)', () => {
    const b = classifyVtxos([vtxo({ value: 400 })], DUST)
    const hit = offboardDustChange(arkInfo({ onchainOutput: '100.0' }), b, 50)
    expect(hit).not.toBeNull() // change 250 < 330
    expect(hit!.maxKeepingChangeSat).toBeNull() // 400 − 330 − 100 < 0
  })
})
