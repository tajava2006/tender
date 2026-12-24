import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { createHash, randomBytes } from 'node:crypto'
import { hex } from '@scure/base'
import { ArkAddress, SingleKey, type Wallet } from '@arkade-os/sdk'
import { decodePsbt, presignCancel } from 'arkswap-core'
import { SendService } from '../../packages/arkswapd/api/send.ts'
import { SwapLocks } from '../../packages/arkswapd/api/http_error.ts'
import { ArkSigner } from '../../packages/arkswapd/ark/signer.ts'
import { startHttp } from '../../packages/arkswapd/http.ts'
import type { PayResult, TrackResult } from '../../packages/arkswapd/lnd/client.ts'
import { createLogger } from '../../packages/arkswapd/log.ts'
import { SwapStore } from '../../packages/arkswapd/store.ts'
import { SqliteAtomicSwapRepository } from '../../src/atomic'
import { cancelAtomicSend, inflightSends, resumeAtomicSends, sendScriptForRow } from '../../src/atomic/send'
import { decodeInvoice } from '../../src/lib/bolt11'
import { LnSendUnresolved, sendLightning } from '../../src/ln_send'
import { journaledServer, recoverSubmits } from '../../src/submits'
import { initArkWallet } from '../../src/wallet'
import { openTempDb, type TempDb } from '../helpers/db'
import { signersOf } from '../helpers/fake_arkd'
import { ArkdError, HttpArkd } from '../helpers/http_arkd'
import { invoiceWithHash, reAmount } from '../helpers/mocks'

// One Lightning send end to end in one process: the wallet and arkswapd as they
// run, on a stand-in for arkd that can drop a request at any step. LND alone is a
// stub. What must hold whatever is dropped: the money ends up in one place, and a
// caller is never told "failed" about a payment that may still go through.

const USER = Uint8Array.from([...Array(31).fill(0), 9])
const PEER = Uint8Array.from([...Array(31).fill(0), 11])
const START = 100_000
const real = { fetch: globalThis.fetch, setTimeout: globalThis.setTimeout, warn: console.warn, error: console.error, log: console.log }

let temp: TempDb
let d: HttpArkd
let wallet: Wallet
let own: string
let me: string
let identity: SingleKey
let store: SwapStore
let send: SendService
let server: ReturnType<typeof startHttp>
let ln: { pay: () => Promise<PayResult>; track: TrackResult; paid: number }
/** arkswapd requests as they arrive; throw to lose one, answer to stand in for arkswapd */
let onSwapd: (path: string, body: Record<string, unknown>) => Response | Promise<Response> | undefined
/** the same for its answers: true loses this one */
let loseReply: (path: string) => boolean
const swapdCalls: { path: string; body: Record<string, unknown> }[] = []

const preimage = randomBytes(32)
const hashOf = (p: Uint8Array) => hex.encode(createHash('sha256').update(p).digest())
const H = hashOf(preimage)
const invoice = () => invoiceWithHash(H, reAmount(`lnbc${amount * 10}n`))

beforeEach(async () => {
  console.warn = console.error = console.log = () => {}
  globalThis.setTimeout = ((fn: () => void, ms?: number, ...a: []) =>
    // the retry waits, and the 1 s looks after a refund or cancel
    real.setTimeout(fn, ms !== undefined && [500, 1_000, 1_500, 4_000].includes(ms) ? 0 : ms, ...a)) as unknown as typeof setTimeout
  temp = openTempDb()
  swapdCalls.length = 0
  onSwapd = () => undefined
  loseReply = () => false
  ln = {
    pay: async () => ({ status: 'SUCCEEDED', preimage: hex.encode(preimage) }) as PayResult,
    track: { found: false },
    paid: 0,
  }
  d = await HttpArkd.start(3)
  const cfg = { arkServerUrl: d.url, network: 'regtest', esploraUrls: [d.esploraUrl] }
  let address: string
  ;({ wallet, address, identity } = await initArkWallet(cfg as never, USER, { db: temp.db }))
  own = hex.encode(ArkAddress.decode(address).pkScript)
  me = hex.encode(await identity.xOnlyPublicKey())
  d.give(own, START)

  store = SwapStore.open(':memory:')
  send = new SendService({
    store,
    signer: new ArkSigner(PEER, d.url),
    lnd: {
      decodeInvoice: async (bolt11: string) => ({ paymentHash: decodeInvoice(bolt11).paymentHash!, valueSat: amount, destination: '02'.repeat(33), cltvExpiry: 80, routeHints: [] }),
      getInfo: async () => ({ blockHeight: 100 }),
      queryRoutes: async () => [],
      sendPayment: async (bolt11: string) => {
        ln.paid++
        const other = others.get(decodeInvoice(bolt11).paymentHash!)
        return other ? ({ status: 'SUCCEEDED', preimage: hex.encode(other) } as PayResult) : ln.pay()
      },
      trackPayment: async () => ln.track,
    } as never,
    knobs: { sendWindowSecs: 324_000, receiveWindowSecs: 21_600, payMarginSecs: 600, blockTimeSecs: 600, sendFeePercent: 0.5 },
    log: createLogger('error'),
    locks: new SwapLocks(),
    emit: () => {},
  })
  server = startHttp({ http: { host: '127.0.0.1', port: 0 } } as never, createLogger('error'), { send })
  d.extra = toArkswapd
})
let amount = 21
const toArkswapd = async (u: string, init?: RequestInit): Promise<Response | undefined> => {
  if (!u.startsWith(arkswapdUrl())) return undefined
  const path = new URL(u).pathname.replace('/v1/swap/send/', '')
  const body = init?.body ? JSON.parse(String(init.body)) : {}
  swapdCalls.push({ path, body })
  const res = (await onSwapd(path, body)) ?? (await real.fetch(u, init))
  if (loseReply(path)) throw new Error('connection reset')
  return res
}
const arkswapdUrl = () => `http://127.0.0.1:${server.port}`
afterEach(async () => {
  await wallet.dispose()
  server.stop(true)
  store.close()
  globalThis.fetch = real.fetch
  globalThis.setTimeout = real.setTimeout
  Object.assign(console, { warn: real.warn, error: real.error, log: real.log })
  temp.cleanup()
  amount = 21
})

const atomicDeps = () => ({ wallet, arkServerUrl: d.url, db: temp.db, arkswapdUrl: arkswapdUrl() })
const pay = (bolt11 = invoice()) => sendLightning({ wallet, arkServerUrl: d.url, db: temp.db, lightning: { arkswapdUrl: arkswapdUrl() } }, bolt11)
/** Invoices besides the main one, by payment hash; LND always pays these. */
const others = new Map<string, Uint8Array>()
const another = () => {
  const p = randomBytes(32)
  others.set(hashOf(p), p)
  return invoiceWithHash(hashOf(p), reAmount(`lnbc${amount * 10}n`))
}
const failure = (p: Promise<unknown>) => p.then((v) => { throw new Error(`went through: ${JSON.stringify(v)}`) }, (e: Error) => e)
const reconcile = async () => {
  await recoverSubmits(temp.db, journaledServer(temp.db, d.url), { identity, ownScript: own }, { liveMs: 0 })
  return resumeAtomicSends(atomicDeps())
}
const row = () => new SqliteAtomicSwapRepository(temp.db).getByPaymentHash(H)!
const balance = () => d.unspent(own).reduce((n, c) => n + c.value, 0)
/** Holds each request to `path` on arkd until released. */
const onArkd = (path: string, act: (nth: number) => void | Promise<void> | Response | Promise<Response | void>) => {
  const before = d.extra
  let n = 0
  d.extra = async (u, init) => {
    if (u === `${d.url}${path}`) {
      const res = await act(++n)
      if (res) return res
    }
    return before(u, init)
  }
}
const until = async (what: string, ok: () => boolean, ms = 3_000) => {
  const t0 = Date.now()
  while (!ok()) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`)
    await Bun.sleep(5)
  }
}
/** The post-payment bookkeeping runs behind the answer. */
const booked = () => until('the claim booked', () => row().state === 'claimed')

for (const [name, sats] of [['sub-dust (4-leaf)', 21], ['dust+ (VHTLC)', 5_000]] as const) {
  const fee = Math.ceil(sats * 0.005)
  describe(name, () => {
    beforeEach(() => {
      amount = sats
    })

    test('arkswapd is told while the funding’s finalize is still out, waits for the coin, and pays', async () => {
      onArkd('/v1/tx/finalize', async (nth) => {
        if (nth === 1) await until('the hand-off', () => swapdCalls.some((c) => c.path === 'fund'))
      })
      const res = await pay()
      expect(res).toMatchObject({ amount: sats + fee, preimage: hex.encode(preimage) })
      expect(ln.paid).toBe(1)
      expect(swapdCalls.map((c) => c.path)).toEqual(['init', 'fund'])
      await booked()
      expect(balance()).toBe(START - sats - fee)
    })

    test('what is locked: the price, and on a 4-leaf 330 sats of change besides; the rest never leaves us', async () => {
      await pay()
      const locked = d.coins.find((c) => c.txid === row().fundingOutpoint!.split(':')[0] && c.vout === 0)!
      expect(locked.value).toBe(sats < 330 ? sats + fee + 330 : sats + fee)
      await booked()
    })

    test('an arkswapd that does not wait for the coin (400) is asked again once it is there', async () => {
      let refused = 0
      onSwapd = (path) => {
        if (path !== 'fund' || refused++ > 1) return undefined
        return Response.json({ error: 'no funding vtxo at the shared script' }, { status: 400 })
      }
      expect((await pay()).preimage).toBe(hex.encode(preimage))
      expect(ln.paid).toBe(1)
      expect(swapdCalls.filter((c) => c.path === 'fund').length).toBe(3)
      await booked()
    })

    test('the funding is refused → failed at once, nothing asked of arkswapd', async () => {
      d.refuse = new ArkdError(6, 'VTXO_ALREADY_SPENT', 'vtxo already spent')
      const e = await failure(pay())
      expect(e).not.toBeInstanceOf(LnSendUnresolved)
      expect(row().state).toBe('failed')
      expect(swapdCalls.map((c) => c.path)).toEqual(['init'])
      expect(balance()).toBe(START)
    })

    test('the finalize never gets through → unresolved; the next pass finishes it and takes the money back, unpaid', async () => {
      d.dropFinalizes = 4
      onSwapd = (path) => (path === 'fund' ? Response.json({ error: 'no funding vtxo' }, { status: 400 }) : undefined)
      expect(await failure(pay())).toBeInstanceOf(LnSendUnresolved)
      expect(balance()).toBeLessThan(START)
      const r = await reconcile()
      expect(r.cancelled).toEqual([row().id])
      expect(row().state).toBe('cancelled')
      expect(balance()).toBe(START)
      expect(ln.paid).toBe(0)
      expect((await reconcile()).failed).toEqual([])
    })

    test('nothing gets through at all → unresolved, and not closed while the submit may still land', async () => {
      onArkd('/v1/tx/submit', () => {
        throw new Error('connection reset')
      })
      expect(await failure(pay())).toBeInstanceOf(LnSendUnresolved)
      temp.db.query('UPDATE atomic_swaps SET created_at = created_at - 3600000, updated_at = updated_at - 3600000').run()
      await reconcile()
      expect(row().state).toBe('init')
      temp.db.query('UPDATE offchain_submits SET submitted_at = submitted_at - 700000').run()
      const r = await reconcile()
      expect(r.unfunded).toEqual([row().id])
      expect(row().state).toBe('failed')
      expect(balance()).toBe(START)
    })

    test('an input went on chain before the finalize: the coin can never exist, so the swap closes', async () => {
      onSwapd = (path) => (path === 'fund' ? Response.json({ error: 'no funding vtxo' }, { status: 400 }) : undefined)
      onArkd('/v1/tx/finalize', () => Response.json(new ArkdError(7, 'VTXO_ALREADY_UNROLLED', 'vtxo already unrolled').body, { status: 400 }))
      expect(await failure(pay())).toBeInstanceOf(LnSendUnresolved)
      expect((await reconcile()).unfunded).toEqual([]) // the indexer may only be late
      temp.db.query('UPDATE atomic_swaps SET updated_at = updated_at - 700000').run()
      expect((await reconcile()).unfunded).toEqual([row().id])
      expect(row().state).toBe('failed')
    })

    test('the LN payment fails → everything is back before the error is; our checkpoint signature went to nobody but arkd', async () => {
      ln.pay = async () => ({ status: 'FAILED', failureReason: 'NO_ROUTE' }) as PayResult
      const submits: string[][] = []
      const seen = d.extra
      d.extra = (u, init) => {
        if (u.endsWith('/v1/tx/submit')) submits.push((JSON.parse(String(init!.body)) as { checkpointTxs: string[] }).checkpointTxs)
        return seen(u, init)
      }
      const e = await failure(pay())
      expect(e).not.toBeInstanceOf(LnSendUnresolved)
      expect(e.message).toContain('funding already returned')
      expect(row().state).toBe('cancelled')
      expect(balance()).toBe(START)
      const cancel = swapdCalls.find((c) => c.path === 'cancel')!
      expect(cancel.body).toMatchObject({ signOnly: true })
      expect(cancel.body.presigs).toBeUndefined()
      expect(submits.length).toBe(2)
      expect(submits.flat().flatMap((c) => signersOf(c))).not.toContain(me)
    })

    test('the cancel’s answer is lost, then its finalize → each next pass goes on from there', async () => {
      ln.pay = async () => ({ status: 'FAILED', failureReason: 'NO_ROUTE' }) as PayResult
      loseReply = (path) => path === 'cancel'
      expect((await failure(pay())).message).toContain('refundable after T')
      expect(store.get(row().id)!.state).toBe('cancelled') // arkswapd's half is out: it will never pay this
      loseReply = () => false
      d.dropFinalizes = 5 // the cancel's own four, and the submit recovery's
      await reconcile()
      expect(row().state).toBe('refund_wait')
      expect(balance()).toBeLessThan(START)
      await reconcile()
      expect(row().state).toBe('cancelled')
      expect(balance()).toBe(START)
    })

    test('no answer to the hand-off: arkswapd pays anyway → unresolved, then booked as paid', async () => {
      loseReply = (path) => path === 'fund'
      expect(await failure(pay())).toBeInstanceOf(LnSendUnresolved)
      await until('arkswapd’s claim', () => store.get(row().id)!.state === 'claimed')
      expect((await reconcile()).claimed).toEqual([row().id])
      expect(balance()).toBe(START - sats - fee)
    })

    test('the same invoice twice at once: one payment, and the second call never says it failed', async () => {
      const release = Promise.withResolvers<void>()
      const lnPays = ln.pay
      ln.pay = async () => {
        await release.promise
        return lnPays()
      }
      const first = pay()
      const second = await failure(pay())
      expect(second).toBeInstanceOf(LnSendUnresolved)
      // and it leaves the first one's hold on the row alone: a reconcile pass keeps off
      expect(inflightSends.has(row().id)).toBe(true)
      release.resolve()
      expect((await first).preimage).toBe(hex.encode(preimage))
      expect(ln.paid).toBe(1)
      await booked()
      expect(balance()).toBe(START - sats - fee)
    })

    test('a wallet from before signOnly: arkswapd takes its half and submits the cancel itself', async () => {
      onSwapd = (path) => (path === 'cancel' ? Response.json({ status: 'refused', error: 'later' }) : undefined)
      ln.pay = async () => ({ status: 'FAILED', failureReason: 'NO_ROUTE' }) as PayResult
      await failure(pay())
      const at = row().fundingOutpoint!
      const [txid, vout] = at.split(':')
      const swap = row()
      const coin = d.coins.find((c) => c.txid === txid && c.vout === Number(vout))!
      const signer = new ArkSigner(PEER, d.url)
      const script = sendScriptForRow(swap, hex.decode(me), await signer.serverXOnly())
      const outputs = [{ script: hex.decode(own), amount: BigInt(coin.value) }]
      const presigs = await presignCancel({ txid: txid!, vout: Number(vout), value: coin.value, script }, outputs, await signer.serverUnroll(), identity)
      const res = await send.cancel({ swapId: swap.id, fundingOutpoint: at, outputs: [{ script: own, amount: coin.value }], presigs })
      expect(res).toMatchObject({ status: 'cancelled', cancelTxid: expect.any(String) })
      expect(balance()).toBe(START)
    })

    test('no cancel while the payment is in flight', async () => {
      ln.pay = async () => {
        throw new Error('stream dropped')
      }
      ln.track = { found: true, payment: { status: 'IN_FLIGHT', htlcs: [{ status: 'IN_FLIGHT' }], preimage: '', feeMsat: 0n, failureReason: '' } }
      expect(await failure(pay())).toBeInstanceOf(LnSendUnresolved)
      expect((await failure(cancelAtomicSend(atomicDeps(), row().id))).message).toContain('refused the cooperative cancel')
      expect(store.get(row().id)!.state).toBe('ln_inflight')
      expect(row().state).toBe('ln_inflight')
    })
  })
}

describe('/send/fund waiting for the coin', () => {
  /** arkswapd's clock and its waits run together, so five seconds pass in none. */
  const fastClock = () => {
    const realNow = Date.now
    let passed = 0
    Date.now = () => realNow() + passed
    const slow = globalThis.setTimeout
    globalThis.setTimeout = ((fn: () => void, ms = 0, ...a: []) => {
      if (![50, 100, 200, 250].includes(ms)) return slow(fn, ms, ...a)
      passed += ms
      return real.setTimeout(fn, 0)
    }) as unknown as typeof setTimeout
    return { passed: () => passed, stop: () => void (Date.now = realNow) }
  }
  const looks = () => d.indexerReads
  const init = async () => (await send.init({ invoice: invoice(), userPubkey: me, scriptVersion: 2 })).swapId

  test('gives up after five seconds; an init can be funded again', async () => {
    const swapId = await init()
    const clock = fastClock()
    try {
      const e = await failure(send.fund({ swapId, fundingOutpoint: `${'ab'.repeat(32)}:0` }))
      expect(e.message).toContain('no funding vtxo')
      expect(clock.passed()).toBeGreaterThanOrEqual(5_000)
      expect(clock.passed()).toBeLessThan(5_300)
      expect(looks()).toBeLessThan(30)
      expect(store.get(swapId)!.state).toBe('init')
    } finally {
      clock.stop()
    }
  })

  test('past 32 waiting at once, a request gets one look and its answer', async () => {
    const release = Promise.withResolvers<void>()
    const waits: Promise<unknown>[] = []
    const slow = globalThis.setTimeout
    globalThis.setTimeout = ((fn: () => void, ms = 0, ...a: []) => {
      if (![50, 100, 200, 250].includes(ms)) return slow(fn, ms, ...a)
      return void release.promise.then(fn)
    }) as unknown as typeof setTimeout
    const svc = send as unknown as { awaitFunding<T>(look: () => Promise<T | undefined>): Promise<T | undefined> }
    let found = false
    for (let i = 0; i < 32; i++) waits.push(svc.awaitFunding(async () => (found ? i : undefined)))
    await Bun.sleep(5)
    let asked = 0
    expect(await svc.awaitFunding(async () => void asked++)).toBeUndefined()
    expect(asked).toBe(1)
    found = true
    release.resolve()
    expect(await Promise.all(waits)).toEqual(Array.from({ length: 32 }, (_, i) => i))
  })
})

describe('payments at the same time, from one coin', () => {
  test('four zaps fired together all go through, each on the change of the one before', async () => {
    onArkd('/v1/tx/submit', async (nth) => {
      if (nth > 1) return
      await until('all four to have their offer', () => swapdCalls.filter((c) => c.path === 'init').length === 4)
      await Bun.sleep(50) // and to have come as far as they get
    })
    const paid = await Promise.all([pay(another()), pay(another()), pay(another()), pay(another())])
    expect(new Set(paid.map((p) => p.preimage)).size).toBe(4)
    const all = () => new SqliteAtomicSwapRepository(temp.db).list()
    await until('all booked', () => all().every((s) => s.state === 'claimed'))
    expect(all().length).toBe(4)
    expect(balance()).toBe(START - 4 * 22)
  })

  test('one that fails before its funding, or in it, does not hold up the next', async () => {
    const first = d.extra
    let submits = 0
    d.extra = (u, init) => {
      if (u.endsWith('/v1/tx/submit') && ++submits === 1) {
        return Response.json(new ArkdError(6, 'VTXO_ALREADY_SPENT', 'vtxo already spent').body, { status: 400 })
      }
      return first(u, init)
    }
    const [refused, paid] = await Promise.all([failure(pay(another())), pay(another())])
    expect(refused.message).toContain('already spent')
    expect(paid.preimage).toHaveLength(64)
    amount = 2_000_000
    expect((await failure(pay(another()))).message).toContain('needs eligible vtxos')
    amount = 21
    await pay(another())
  })
})

test('zaps in a row leave a coin or two behind, not one each', async () => {
  let most = 0
  for (let i = 0; i < 12; i++) {
    const bolt11 = another()
    await pay(bolt11)
    const hash = decodeInvoice(bolt11).paymentHash!
    await until('booked', () => new SqliteAtomicSwapRepository(temp.db).getByPaymentHash(hash)!.state === 'claimed')
    most = Math.max(most, d.coins.filter((c) => !c.spentBy && c.script === own).length)
  }
  expect(most).toBe(3)
  expect(balance()).toBe(START - 12 * 22)
})

test('a cancel is good for one tx: signed again for the same swap, it still moves only its own coin', async () => {
  ln.pay = async () => ({ status: 'FAILED', failureReason: 'NO_ROUTE' }) as PayResult
  await failure(pay())
  const [txid, vout] = row().fundingOutpoint!.split(':')
  const locked = d.coins.find((c) => c.txid === txid && c.vout === Number(vout))!
  const again = (await send.cancel({
    swapId: row().id,
    fundingOutpoint: `${txid}:${vout}`,
    outputs: [{ script: own, amount: locked.value }],
    signOnly: true,
  })) as { status: string; cosig: { arkTx: string; checkpoint: string } }
  expect(again.status).toBe('cancelled')
  expect(hex.encode(decodePsbt(again.cosig.checkpoint).getInput(0).txid!)).toBe(txid!)
  expect(ln.paid).toBe(1)
  // and the swap can't be paid any more
  expect((await failure(send.fund({ swapId: row().id }))).message).toContain('cancelled, not fundable')
})
