import { describe, expect, test } from 'bun:test'
import { ArkAddress, type NormalizedExtendedVirtualCoin, type OperatorInfo } from '@arkade-os/sdk'
import { offersEarlyRefresh, quoteEarlyRefresh, type EarlyRefreshQuote } from 'arkswap-core'
import { OfferBook, payForRefresh } from '../../src/early_refresh'
import type { RefreshOutcome } from '../../src/refresh'
import { schnorr } from '@noble/curves/secp256k1.js'

const key = (n: number) => schnorr.getPublicKey(new Uint8Array(32).fill(n))
const ADDRESS = new ArkAddress(key(1), key(2), 'ark').encode()

const info = (onchainOutput: string, more: Record<string, unknown> = {}): OperatorInfo =>
  ({
    dust: 330n,
    vtxoMaxAmount: -1n,
    fees: { intentFee: { onchainOutput }, txFeeRate: '0' },
    ...more,
  }) as unknown as OperatorInfo

const coins = (...values: number[]): NormalizedExtendedVirtualCoin[] =>
  values.map(
    (value, i) => ({ txid: String(i).padStart(64, '0'), vout: 0, value, isSwept: false, createdAt: new Date(0) }) as unknown as NormalizedExtendedVirtualCoin,
  )

describe('quoteEarlyRefresh', () => {
  test('costs the server’s withdrawal fee, whatever that is', () => {
    const q = quoteEarlyRefresh(info('1000.0'), coins(50_000, 200, 7), ADDRESS)!
    expect(q).toMatchObject({ inputSat: 50_207, feeSat: 1000, receiveSat: 49_207, minInputSat: 1330, enough: true })
    expect(q.inputs.map((v) => v.value)).toEqual([50_000, 200, 7])
    expect(quoteEarlyRefresh(info('250.0'), coins(50_000), ADDRESS)).toMatchObject({ feeSat: 250, minInputSat: 580 })
  })

  test('a proportional fee: the least that can go in leaves exactly dust', () => {
    const arkInfo = info('1000.0 + amount * 0.01')
    const q = quoteEarlyRefresh(arkInfo, coins(100_000), ADDRESS)!
    expect(q.feeSat).toBe(2000)
    const least = quoteEarlyRefresh(arkInfo, coins(q.minInputSat), ADDRESS)!
    expect(least).toMatchObject({ receiveSat: 330, enough: true })
    expect(quoteEarlyRefresh(arkInfo, coins(q.minInputSat - 1), ADDRESS)!.enough).toBe(false)
  })

  test('fee + dust is enough, a sat less is not — sub-dust alone can add up to it', () => {
    expect(quoteEarlyRefresh(info('1000.0'), coins(329, 329, 329, 329, 14), ADDRESS)).toMatchObject({
      inputSat: 1330,
      receiveSat: 330,
      enough: true,
    })
    expect(quoteEarlyRefresh(info('1000.0'), coins(1329), ADDRESS)).toMatchObject({ enough: false, minInputSat: 1330 })
    expect(quoteEarlyRefresh(info('1000.0'), [], ADDRESS)).toMatchObject({ enough: false, inputSat: 0, minInputSat: 1330 })
  })

  test('no withdrawal fee, no early refresh', () => {
    expect(quoteEarlyRefresh(info(''), coins(50_000), ADDRESS)).toBeNull()
    expect(quoteEarlyRefresh(info('0.0'), coins(50_000), ADDRESS)).toBeNull()
  })

  test('caps what one round takes, as settle() does: 50 coins, largest first, under the output ceiling', () => {
    const many = quoteEarlyRefresh(info('1000.0'), coins(...Array.from({ length: 60 }, (_, i) => 1000 + i)), ADDRESS)!
    expect(many.inputs).toHaveLength(50)
    expect(many.inputs[0]!.value).toBe(1059)
    expect(many.inputs.at(-1)!.value).toBe(1010)
    const capped = quoteEarlyRefresh(info('1000.0', { vtxoMaxAmount: 10_000n }), coins(8000, 5000, 1500), ADDRESS)!
    expect(capped.inputs.map((v) => v.value)).toEqual([8000, 1500])
  })
})

describe('offersEarlyRefresh', () => {
  const deferred =
    'INVALID_INTENT_PROOF (23): intent deferred: no input warrants a settlement now (all inputs are sub-dust or expire after now + minExpiryGap: 114h0m0s)'
  test('only when the refusal names a fee', () => {
    expect(offersEarlyRefresh(`${deferred}, an early settlement is accepted for a fee of 1000 sats`)).toBe(true)
    expect(offersEarlyRefresh(deferred)).toBe(false)
    expect(offersEarlyRefresh('not enough liquidity for an early settlement now')).toBe(false)
  })
})

describe('OfferBook', () => {
  test('an offer pays once, and only the last one shown', () => {
    const book = new OfferBook()
    const first = book.issue(1000)
    const second = book.issue(1200)
    expect(book.take(first)).toBeNull()
    expect(book.take(second)).toBe(1200)
    expect(book.take(second)).toBeNull()
    expect(book.take('')).toBeNull()
  })
})

describe('payForRefresh', () => {
  const refused = (message: string): RefreshOutcome => ({ kind: 'rejected', err: new Error(message) })
  const EARLY = 'intent deferred: …, an early settlement is accepted for a fee of 1000 sats'
  const quoteOf = (over: Partial<EarlyRefreshQuote> = {}): EarlyRefreshQuote => ({
    inputs: [],
    address: ADDRESS,
    inputSat: 50_000,
    feeSat: 1000,
    receiveSat: 49_000,
    minInputSat: 1330,
    dustSat: 330,
    enough: true,
    ...over,
  })
  const run = async (free: RefreshOutcome, quote: EarlyRefreshQuote | null = quoteOf(), agreedFeeSat = 1000) => {
    const paid: EarlyRefreshQuote[] = []
    const res = await payForRefresh({
      agreedFeeSat,
      free: async () => free,
      quote: async () => quote,
      pay: async (q) => {
        paid.push(q)
        return { kind: 'settled', txid: 'c' }
      },
    })
    return { res, paid }
  }

  test('pays when the free refresh is refused for being early', async () => {
    const { res, paid } = await run(refused(EARLY))
    expect(res.kind).toBe('paid')
    expect(paid).toHaveLength(1)
  })

  test('never pays when the free refresh is taken, unanswered, or fails otherwise', async () => {
    const done = new Promise<never>(() => {})
    for (const free of [
      { kind: 'submitted', done },
      { kind: 'settled', txid: 't' },
      { kind: 'no-answer', done },
      refused('fetch failed'),
      refused('VTXO_ALREADY_SPENT'),
    ] as RefreshOutcome[]) {
      const { res, paid } = await run(free)
      expect(res).toEqual({ kind: 'free', outcome: free })
      expect(paid).toHaveLength(0)
    }
  })

  test('never pays more than the offer showed; less is fine', async () => {
    const dearer = await run(refused(EARLY), quoteOf({ feeSat: 1001 }))
    expect(dearer.res.kind).toBe('repriced')
    expect(dearer.paid).toHaveLength(0)
    const cheaper = await run(refused(EARLY), quoteOf({ feeSat: 900 }))
    expect(cheaper.paid.map((q) => q.feeSat)).toEqual([900])
  })

  test('never pays when the server no longer offers it, or there is too little money', async () => {
    for (const { res, paid } of [
      await run(refused('intent deferred: …')),
      await run(refused(EARLY), null),
      await run(refused(EARLY), quoteOf({ enough: false })),
    ]) {
      expect(res.kind).toBe('unavailable')
      expect(paid).toHaveLength(0)
    }
  })
})
