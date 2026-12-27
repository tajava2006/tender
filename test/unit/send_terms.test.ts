import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { policyFor, sendOffer, sendTimeouts, usesVhtlc, SwapDirection, sendFeeSats } from 'arkswap-core'
import { readSendTerms, watchSendTerms } from '../../src/atomic/open'

const T = { pubkey: 'aa'.repeat(32), scriptVersion: 2, feePercent: 0.5, windowSecs: 324_000, payMarginSecs: 600, blockTimeSecs: 600, nowSecs: 1_000_000 }
const realFetch = globalThis.fetch
const realWarn = console.warn
beforeEach(() => {
  console.warn = () => {}
})
afterEach(() => {
  globalThis.fetch = realFetch
  console.warn = realWarn
})

describe('readSendTerms', () => {
  test('takes what this wallet can build a send from, and nothing else', () => {
    expect(readSendTerms(T)).toEqual(T)
    expect(readSendTerms({ ...T, feePercent: 0 })).toBeDefined()
    for (const bad of [
      undefined, null, 'x', {},
      { ...T, scriptVersion: 1 }, { ...T, scriptVersion: 3 },
      { ...T, pubkey: undefined }, { ...T, pubkey: '02' + 'aa'.repeat(32) }, { ...T, pubkey: 'AA'.repeat(32) },
      { ...T, feePercent: -1 }, { ...T, feePercent: '0.5' }, { ...T, feePercent: null },
      ...(['windowSecs', 'payMarginSecs', 'blockTimeSecs', 'nowSecs'] as const).flatMap((k) => [0, -1, 1.5, '600', undefined].map((v) => ({ ...T, [k]: v }))),
    ]) {
      expect(readSendTerms(bad)).toBeUndefined()
    }
  })
})

describe('watchSendTerms', () => {
  let asked: PromiseWithResolvers<Response>[]
  let clock: number
  const watch = () => {
    asked = []
    clock = 1_000_000
    globalThis.fetch = (async (u: string) => {
      expect(u).toBe('http://swap/v1/swap/info')
      const a = Promise.withResolvers<Response>()
      asked.push(a)
      return a.promise
    }) as unknown as typeof fetch
    return watchSendTerms('http://swap', () => clock)
  }
  const answer = async (nth: number, body: unknown, status = 200) => {
    asked[nth]!.resolve(Response.json(body, { status }))
    await Bun.sleep(1)
  }

  test('there while the channel is up, gone with it, asked for anew when it is back', async () => {
    const w = watch()
    expect(w.current()).toBeUndefined()
    expect(asked.length).toBe(0) // down: nobody is asked
    w.onState(true)
    expect(w.current()).toBeUndefined()
    await answer(0, { send: T })
    expect(w.current()).toEqual(T)
    expect(asked.length).toBe(1)
    w.onState(false)
    expect(w.current()).toBeUndefined()
    w.onState(true)
    await answer(1, { send: { ...T, feePercent: 1 } })
    expect(w.current()!.feePercent).toBe(1)
  })

  test('an answer from before the channel went down is not taken for the one after', async () => {
    const w = watch()
    w.onState(true)
    w.onState(false)
    await answer(0, { send: T })
    expect(w.current()).toBeUndefined()
    w.onState(true)
    expect(w.current()).toBeUndefined()
    await answer(1, { send: T })
    expect(w.current()).toEqual(T)
  })

  test('a failed read is made up for at the next send', async () => {
    const w = watch()
    w.onState(true)
    asked[0]!.reject(new Error('reset'))
    await Bun.sleep(1)
    expect(w.current()).toBeUndefined()
    w.current() // one at a time
    expect(asked.length).toBe(2)
    await answer(1, {}, 503)
    expect(w.current()).toBeUndefined()
    await answer(2, { send: T })
    expect(w.current()).toEqual(T)
  })

  test('an arkswapd that serves none is asked once per connection', async () => {
    const w = watch()
    w.onState(true)
    await answer(0, { network: 'bitcoin' })
    for (let i = 0; i < 3; i++) expect(w.current()).toBeUndefined()
    expect(asked.length).toBe(1)
  })

  test('T goes by arkswapd’s clock, however wrong ours is', async () => {
    for (const off of [-3_600, 0, 86_400]) {
      const w = watch()
      clock += off
      w.onState(true)
      await answer(0, { send: T })
      clock += 500
      expect(w.current()!.nowSecs).toBe(1_000_500)
    }
  })
})

describe('sendOffer', () => {
  test('is the fee, the timeouts and the script choice, as each is computed on its own', () => {
    const p = policyFor(86_016, 'bitcoin')
    for (const amount of [1, 21, 328, 329, 330, 5_000, 1_000_000]) {
      const feeSats = sendFeeSats(amount, 0.5)
      const { refundLocktime, ...vhtlc } = sendTimeouts(p, T)
      const real = usesVhtlc(SwapDirection.Send, amount, feeSats, 330)
      expect(sendOffer(p, { ...T, amount, dust: 330 })).toEqual({ refundLocktime, feeSats, ...(real ? { vhtlc } : {}) })
      expect(refundLocktime).toBe(1_000_000 + 324_000)
    }
  })
})
