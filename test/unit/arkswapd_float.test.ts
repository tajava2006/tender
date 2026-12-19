import { describe, expect, test } from 'bun:test'
import { FloatLock, FloatRenewer, evenPlan, recoverableAtLeastDust, renewalAnchored, roundCoins, shapePlan } from '../../packages/arkswapd/float'

const ctx = (subtotal: number, over: { fee?: number; assets?: boolean } = {}) => ({
  subtotal: BigInt(subtotal),
  dust: 330n,
  outputFeeOn: () => BigInt(over.fee ?? 0),
  hasAssets: over.assets ?? false,
})
const silent = { debug() {}, info() {}, warn() {}, error() {} } as never

describe('evenPlan — the operator reshapes the float into n coins', () => {
  test('n even pieces, the remainder on the first; the sum matches', () => {
    const p = evenPlan(ctx(285_000), 8)
    expect(p).toHaveLength(8)
    expect(p.reduce((a, b) => a + b, 0n)).toBe(285_000n)
    expect(new Set(p.slice(1)).size).toBe(1)
  })
  test('output fees come off the subtotal', () => {
    const p = evenPlan(ctx(10_000, { fee: 10 }), 4)
    expect(p.reduce((a, b) => a + b, 0n)).toBe(10_000n - 40n)
  })
  test('fewer pieces when n would put one under dust; one when even two can’t', () => {
    expect(evenPlan(ctx(1_000), 8)).toHaveLength(3) // 333 each
    expect(evenPlan(ctx(500), 4)).toEqual([500n])
  })
})

describe('shapePlan — a renewal keeps the float shape', () => {
  test('one output per coin at its own value (receives spend whole coins)', () => {
    expect(shapePlan([2000, 100_000, 2000], ctx(104_000), 16)).toEqual([100_000n, 2000n, 2000n])
  })

  test('sub-dust value and fee differences fold into the largest piece', () => {
    expect(shapePlan([5000, 7, 2000], ctx(7007), 16)).toEqual([5007n, 2000n])
    expect(shapePlan([5000, 2000], ctx(7000, { fee: 10 }), 16)).toEqual([4980n, 2000n])
  })

  test('past maxOutputs the smallest pieces merge; the sum always matches', () => {
    const p = shapePlan([1000, 1000, 1000, 1000], ctx(4000), 2)
    expect(p).toHaveLength(2)
    expect(p.reduce((a, b) => a + b, 0n)).toBe(4000n)
    expect(p.every((x) => x >= 330n)).toBe(true)
  })

  test('assets or nothing above dust: one piece', () => {
    expect(shapePlan([5000, 2000], ctx(7000, { assets: true }), 16)).toEqual([7000n])
    expect(shapePlan([100, 200], ctx(300), 16)).toEqual([300n])
  })
})

describe('FloatLock', () => {
  test('runs one picker at a time, in order, and survives a throw', async () => {
    const lock = new FloatLock()
    const order: string[] = []
    const slow = lock.run(async () => {
      order.push('a+')
      await Bun.sleep(20)
      order.push('a-')
    })
    const failing = lock.run(async () => {
      order.push('b')
      throw new Error('boom')
    })
    const after = lock.run(async () => order.push('c'))
    await slow
    await expect(failing).rejects.toThrow('boom')
    await after
    expect(order).toEqual(['a+', 'a-', 'b', 'c'])
  })
})

// A float coin as the SDK lists it: `secs` of batch life left (negative = past
// expiry), swept when arkd marks it so (every sub-dust coin is, from birth).
const coin = (value: number, secs: number, swept = false) =>
  ({ txid: `t${value}`, vout: 0, value, isUnrolled: false, isSwept: swept, expiresAt: new Date(Date.now() + secs * 1000) }) as never
const DAY = 86_400

describe('renewalAnchored — only a round arkd admits is asked for', () => {
  test('a dust+ coin inside the threshold anchors the renewal', () => {
    expect(renewalAnchored([coin(5000, DAY), coin(44, 30 * DAY, true)], 330n, 3 * DAY * 1000)).toBe(true)
  })
  test('sub-dust change alone does not, however much of it there is', () => {
    const change = Array.from({ length: 20 }, (_, i) => coin(40 + i, 30 * DAY, true))
    expect(renewalAnchored(change, 330n, 3 * DAY * 1000)).toBe(false)
  })
  test('a dust+ coin with its expiry still far off does not', () => {
    expect(renewalAnchored([coin(5000, 20 * DAY)], 330n, 3 * DAY * 1000)).toBe(false)
  })
  test('a swept or expired coin does not (it can only ride along)', () => {
    expect(renewalAnchored([coin(5000, DAY, true), coin(5000, -60)], 330n, 3 * DAY * 1000)).toBe(false)
  })
})

describe('roundCoins — the coin arkd admits the round for is always in it', () => {
  const values = (coins: readonly unknown[]) => (coins as { value: number }[]).map((c) => c.value)
  const change = (n: number) => Array.from({ length: n }, (_, i) => coin(1 + i, DAY, true))

  test('real coins first however much sub-dust is in front, then the largest riders, 50 in all', () => {
    const picked = values(roundCoins([...change(120), coin(5000, 2 * DAY), coin(2000, DAY)] as never, 330n))
    expect(picked).toHaveLength(50)
    expect(picked.slice(0, 3)).toEqual([2000, 5000, 120]) // soonest expiry first; then 120, 119, …
    expect(picked.at(-1)).toBe(73)
  })
  test('swept real coins ride ahead of sub-dust', () => {
    expect(values(roundCoins([...change(2), coin(9000, DAY, true), coin(400, DAY)] as never, 330n))).toEqual([400, 9000, 2, 1])
  })
})

describe('recoverableAtLeastDust', () => {
  test('a swept or expired real coin is worth a recovery; sub-dust is not', () => {
    expect(recoverableAtLeastDust([coin(5000, DAY, true)], 330n)).toBe(true)
    expect(recoverableAtLeastDust([coin(5000, -60)], 330n)).toBe(true)
    expect(recoverableAtLeastDust([coin(44, 30 * DAY, true), coin(300, 30 * DAY, true)], 330n)).toBe(false)
    expect(recoverableAtLeastDust([coin(5000, DAY)], 330n)).toBe(false)
  })
})

describe('FloatRenewer', () => {
  const dust = async () => 330n

  test('renews due coins under the lock with the shape plan; idle when nothing is due', async () => {
    const calls: { threshold?: number; plan?: bigint[] }[] = []
    let due = [coin(100_000, 600), coin(2000, 600)]
    let recoveries = 0
    const manager = {
      getExpiringVtxos: async () => due as never,
      renewVtxos: async (_coins: readonly unknown[], o?: { thresholdSeconds?: number; split?: { plan(c: never): readonly bigint[] } }) => {
        calls.push({ threshold: o?.thresholdSeconds, plan: [...o!.split!.plan(ctx(102_000) as never)] })
        return 'round-1'
      },
      recoverVtxos: async () => {
        recoveries++
        throw new Error('No recoverable VTXOs found')
      },
    }
    const r = new FloatRenewer({ manager, lock: new FloatLock(), thresholdSecs: 1320, dust, log: silent })
    expect(await r.pass()).toEqual({ renewed: 'round-1' })
    expect(calls).toEqual([{ threshold: 1320, plan: [100_000n, 2000n] }])
    due = []
    expect(await r.pass()).toEqual({})
    expect(calls).toHaveLength(1)
    expect(recoveries).toBe(0)
  })

  test('a pile of sub-dust change does not keep the due coin out of the round', async () => {
    const rounds: number[][] = []
    const manager = {
      getExpiringVtxos: async () => [...Array.from({ length: 80 }, () => coin(21, DAY, true)), coin(100_000, 600)] as never,
      renewVtxos: async (coins: readonly unknown[], o?: { split?: { plan(c: never): readonly bigint[] } }) => {
        rounds.push((coins as { value: number }[]).map((c) => c.value))
        expect(o!.split!.plan(ctx(100_000 + 49 * 21) as never)).toEqual([BigInt(100_000 + 49 * 21)])
        return 'round-1'
      },
      recoverVtxos: async () => 'never',
    }
    expect(await new FloatRenewer({ manager, lock: new FloatLock(), thresholdSecs: 1320, dust, log: silent }).pass()).toEqual({ renewed: 'round-1' })
    expect(rounds).toEqual([[100_000, ...Array.from({ length: 49 }, () => 21)]])
  })

  test('a failing renewal never throws out of the pass (the swap scan must go on)', async () => {
    const manager = {
      getExpiringVtxos: async () => {
        throw new Error('arkd down')
      },
      renewVtxos: async () => 'x',
      recoverVtxos: async () => {
        throw new Error('arkd down')
      },
    }
    const r = new FloatRenewer({ manager, lock: new FloatLock(), thresholdSecs: 10, dust, log: silent })
    expect(await r.pass()).toEqual({})
  })

  test('sub-dust change and far-off coins ask arkd for nothing (no deferred round every pass)', async () => {
    const asked: string[] = []
    const warns: string[] = []
    const log = { debug() {}, info() {}, warn: (m: string) => warns.push(m), error() {} } as never
    const manager = {
      // the SDK's due list: sub-dust change totalling over dust, nothing near expiry
      getExpiringVtxos: async () => [coin(200, 20 * DAY, true), coin(250, 20 * DAY, true)] as never,
      renewVtxos: async () => {
        asked.push('renew')
        throw new Error('INVALID_INTENT_PROOF (23): intent deferred: no input warrants a settlement now')
      },
      recoverVtxos: async () => {
        asked.push('recover')
        throw new Error('INVALID_INTENT_PROOF (23): intent deferred: no input warrants a settlement now')
      },
    }
    expect(await new FloatRenewer({ manager, lock: new FloatLock(), thresholdSecs: 3 * DAY, dust, log }).pass()).toEqual({})
    expect(asked).toEqual([])
    expect(warns).toEqual([])
  })

  test('a deferral is not a failure: no warning', async () => {
    const warns: string[] = []
    const log = { debug() {}, info() {}, warn: (m: string) => warns.push(m), error() {} } as never
    const deferred = async () => {
      throw new Error('INVALID_INTENT_PROOF (23): intent deferred: no input warrants a settlement now')
    }
    const manager = {
      getExpiringVtxos: async () => [coin(5000, 600), coin(5000, DAY, true)] as never,
      renewVtxos: deferred,
      recoverVtxos: deferred,
    }
    expect(await new FloatRenewer({ manager, lock: new FloatLock(), thresholdSecs: 3 * DAY, dust, log }).pass()).toEqual({})
    expect(warns).toEqual([])
  })

  test('a swept real coin with nothing to renew is recovered on its own', async () => {
    const manager = {
      getExpiringVtxos: async () => [coin(5000, DAY, true)] as never,
      renewVtxos: async () => 'never',
      recoverVtxos: async () => 'round-r',
    }
    expect(await new FloatRenewer({ manager, lock: new FloatLock(), thresholdSecs: 3 * DAY, dust, log: silent }).pass()).toEqual({ recovered: 'round-r' })
  })
})

describe("renewNow — the operator's refresh", () => {
  const EARLY = 'intent deferred: no input warrants a settlement now, an early settlement is accepted for a fee of 1000 sats'
  const setup = (opts: { refusal?: string | null; feeSat?: number; coins?: number[]; early?: boolean } = {}) => {
    const values = opts.coins ?? [100_000, 2000, 2000]
    const seen = { free: 0, paid: [] as { coins: number; amounts: bigint[] }[] }
    const price = { feeSat: opts.feeSat ?? 1000 }
    const manager = {
      getExpiringVtxos: async () => values.map((v) => coin(v, 30 * DAY)) as never,
      renewVtxos: async () => {
        seen.free++
        if (opts.refusal !== null) throw new Error(opts.refusal ?? EARLY)
        return 'free-round'
      },
      recoverVtxos: async () => 'recovered',
      ...(opts.early === false
        ? {}
        : {
            quoteEarly: async (coins: readonly unknown[]) => {
              const inputSat = values.reduce((n, v) => n + v, 0)
              const receiveSat = inputSat - price.feeSat
              return { inputs: coins, address: 'a', inputSat, feeSat: price.feeSat, receiveSat, minInputSat: price.feeSat + 330, dustSat: 330, enough: receiveSat >= 330 } as never
            },
            settle: async (inputs: readonly unknown[], amounts: readonly bigint[]) => {
              seen.paid.push({ coins: inputs.length, amounts: [...amounts] })
              return 'paid-round'
            },
          }),
    }
    const renewer = new FloatRenewer({ manager, lock: new FloatLock(), thresholdSecs: 1320, dust: async () => 330n, log: silent })
    return { renewer, seen, price }
  }

  test('free when arkd takes it, even with a fee agreed to', async () => {
    const { renewer, seen } = setup({ refusal: null })
    expect(await renewer.renewNow({ all: true, payFeeSat: 1000 })).toMatchObject({ round: 'free-round', coins: 3 })
    expect(seen.paid).toEqual([])
  })

  test('not due: the price first, nothing paid; then paid with the float shape kept, the fee off the largest coin', async () => {
    const { renewer, seen } = setup()
    expect(await renewer.renewNow({ all: true })).toMatchObject({
      offer: { coins: 3, sats: 104_000, feeSat: 1000, receiveSat: 103_000, outputs: ['99000', '2000', '2000'] },
    })
    expect(seen.paid).toEqual([])
    expect(await renewer.renewNow({ all: true, payFeeSat: 1000 })).toMatchObject({ round: 'paid-round', feeSat: 1000 })
    expect(seen.paid).toEqual([{ coins: 3, amounts: [99_000n, 2000n, 2000n] }])
    expect(seen.free).toBe(2) // the free one is asked for every time
  })

  test('--split reshapes a paid one too, for the same single fee', async () => {
    const { renewer, seen } = setup()
    await renewer.renewNow({ all: true, split: 4, payFeeSat: 1000 })
    expect(seen.paid[0]!.amounts).toEqual([25_750n, 25_750n, 25_750n, 25_750n])
  })

  test('a price above the agreed one is offered again, not paid', async () => {
    const { renewer, seen, price } = setup()
    price.feeSat = 1500
    expect(await renewer.renewNow({ all: true, payFeeSat: 1000 })).toMatchObject({ offer: { feeSat: 1500 } })
    expect(seen.paid).toEqual([])
  })

  test('too small a float: says from how much', async () => {
    const { renewer, seen } = setup({ coins: [1200] })
    const msg = await renewer.renewNow({ all: true, payFeeSat: 1000 }).then(() => '', (e) => (e as Error).message)
    expect(msg).toContain('at least 1330 sats')
    expect(seen.paid).toEqual([])
  })

  test('any other failure, or a server that takes no fee, is the plain error', async () => {
    for (const refusal of ['intent deferred: no input warrants a settlement now', 'fetch failed']) {
      const { renewer, seen } = setup({ refusal })
      expect(await renewer.renewNow({ all: true, payFeeSat: 1000 }).then(() => '', (e) => (e as Error).message)).toBe(refusal)
      expect(seen.paid).toEqual([])
    }
  })

  test('the automatic pass never pays', async () => {
    const { seen } = setup()
    const manager = {
      getExpiringVtxos: async () => [coin(100_000, 600)] as never,
      renewVtxos: async () => {
        throw new Error(EARLY)
      },
      recoverVtxos: async () => 'r',
      quoteEarly: async () => {
        throw new Error('asked for a price')
      },
      settle: async () => {
        seen.paid.push({ coins: 1, amounts: [] })
        return 'paid-round'
      },
    }
    const renewer = new FloatRenewer({ manager, lock: new FloatLock(), thresholdSecs: 1320, dust: async () => 330n, log: silent })
    expect(await renewer.pass()).toEqual({})
    expect(seen.paid).toEqual([])
  })
})
