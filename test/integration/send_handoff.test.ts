import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { createHash, randomBytes } from 'node:crypto'
import { hex } from '@scure/base'
import { ArkAddress, SingleKey, type Wallet } from '@arkade-os/sdk'
import { decodePsbt, presignCancel, type SendTerms } from 'arkswap-core'
import { SendService } from '../../packages/arkswapd/api/send.ts'
import { SwapLocks } from '../../packages/arkswapd/api/http_error.ts'
import { ArkSigner } from '../../packages/arkswapd/ark/signer.ts'
import { startHttp } from '../../packages/arkswapd/http.ts'
import type { PayResult, TrackResult } from '../../packages/arkswapd/lnd/client.ts'
import { createLogger } from '../../packages/arkswapd/log.ts'
import { SwapStore } from '../../packages/arkswapd/store.ts'
import { SqliteAtomicSwapRepository } from '../../src/atomic'
import { watchSendTerms, type SendTermsWatch } from '../../src/atomic/open'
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
/** arkswapd's terms; `known` = the push channel is up, so a send opens on them */
let terms: SendTermsWatch
let ln: { pay: () => Promise<PayResult>; track: TrackResult; paid: number }
/** arkswapd requests as they arrive; throw to lose one, answer to stand in for arkswapd */
let onSwapd: (path: string, body: Record<string, unknown>) => Response | undefined | Promise<Response | undefined>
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
  server = startHttp({ http: { host: '127.0.0.1', port: 0 } } as never, createLogger('error'), {
    send,
    info: async () => ({ network: 'regtest', arkSignerPubkey: d.info.signerPubkey, send: await send.terms() }),
  })
  d.extra = toArkswapd
  terms = watchSendTerms(arkswapdUrl())
})
const channelUp = async () => {
  terms.onState(true)
  await until('arkswapd’s terms', () => terms.current() !== undefined)
}
let amount = 21
const toArkswapd = async (u: string, init?: RequestInit): Promise<Response | undefined> => {
  if (!u.startsWith(arkswapdUrl())) return undefined
  if (u.endsWith('/v1/swap/info')) return real.fetch(u)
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
const pay = (bolt11 = invoice()) => sendLightning({ wallet, arkServerUrl: d.url, db: temp.db, lightning: { arkswapdUrl: arkswapdUrl(), terms: terms.current } }, bolt11)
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

for (const first of ['init', 'open'] as const)
for (const [name, sats] of [['sub-dust (4-leaf)', 21], ['dust+ (VHTLC)', 5_000]] as const) {
  const fee = Math.ceil(sats * 0.005)
  describe(`${name}, by /send/${first}`, () => {
    beforeEach(async () => {
      amount = sats
      if (first === 'open') await channelUp()
    })

    test('arkswapd is told while the funding’s finalize is still out, waits for the coin, and pays', async () => {
      onArkd('/v1/tx/finalize', async (nth) => {
        if (nth === 1) await until('the hand-off', () => swapdCalls.some((c) => c.path === 'fund'))
      })
      const res = await pay()
      expect(res).toMatchObject({ amount: sats + fee, preimage: hex.encode(preimage) })
      expect(ln.paid).toBe(1)
      expect(swapdCalls.map((c) => c.path)).toEqual([first, 'fund'])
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

    test('the funding is refused → failed at once, arkswapd never told to pay', async () => {
      d.refuse = new ArkdError(6, 'VTXO_ALREADY_SPENT', 'vtxo already spent')
      const e = await failure(pay())
      expect(e).not.toBeInstanceOf(LnSendUnresolved)
      expect(row().state).toBe('failed')
      expect(swapdCalls.map((c) => c.path)).toEqual(first === 'open' ? ['open', 'init'] : ['init'])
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

describe('opening on arkswapd’s terms (/send/open)', () => {
  beforeEach(channelUp)
  const paths = () => swapdCalls.map((c) => c.path)
  /** Paid once, booked, and nothing else moved. */
  const paidOnce = async (cost = amount + Math.ceil(amount * 0.005)) => {
    expect(ln.paid).toBe(1)
    await booked()
    expect(balance()).toBe(START - cost)
    expect(temp.db.query(`SELECT count(*) AS n FROM offchain_submits WHERE state = 'open'`).get()).toEqual({ n: 0 })
  }
  const knobs = () => (send as unknown as { d: { knobs: Record<string, number> } }).d.knobs
  const newTerms = async (are: (t: SendTerms) => boolean) => {
    terms.onState(true)
    await until('the new terms', () => terms.current() !== undefined && are(terms.current()!))
  }
  const refusal = (path: string) => (path === 'open' ? Response.json({ error: 'no', refused: true }, { status: 400 }) : undefined)

  test('is the first request to leave: no info, no offer, no coins asked for before it', async () => {
    const before: string[] = []
    const seen = d.extra
    d.extra = (u, init) => {
      if (swapdCalls.length === 0 && !u.endsWith('/send/open')) before.push(u)
      return seen(u, init)
    }
    await pay()
    expect(before).toEqual([])
    expect(paths()).toEqual(['open', 'fund'])
    expect(d.calls).toEqual(['submit', 'finalize', 'submit', 'finalize']) // the funding, arkswapd's claim
    await paidOnce()
  })

  test('arkswapd gets a tx it can only pass on: no signature of ours on any checkpoint', async () => {
    amount = 5_000
    await pay()
    const { checkpoints, arkTx } = swapdCalls[0]!.body as { checkpoints: string[]; arkTx: string }
    expect(signersOf(arkTx)).toEqual([me])
    expect(checkpoints.flatMap((c) => signersOf(c))).toEqual([])
    expect(JSON.stringify(swapdCalls[1]!.body)).not.toContain('presigs')
  })

  describe('refused before the submit → starts over with an offer, and pays', () => {
    const cases: [string, () => void | Promise<void>, number?][] = [
      ['the fee has changed since', () => void (knobs().sendFeePercent = 5), 23],
      ['the window has changed since', () => void (knobs().sendWindowSecs = 300_000)],
      ['a build that offers another key', () => {
        const real = terms.current
        terms = { ...terms, current: () => ({ ...real()!, pubkey: 'aa'.repeat(32) }) }
      }],
      ['a request two minutes on its way', () => {
        const realNow = Date.now
        onSwapd = (path) => {
          if (path === 'open') Date.now = () => realNow() + 125_000
          return undefined
        }
      }],
      ['nginx has the route switched off (404)', () => void (onSwapd = (path) => (path === 'open' ? new Response('<html>', { status: 404 }) : undefined))],
      ['nginx: too many requests (429)', () => void (onSwapd = (path) => (path === 'open' ? new Response('<html>', { status: 429 }) : undefined))],
    ]
    for (const [name, arrange, cost] of cases) {
      test(name, async () => {
        const realNow = Date.now
        try {
          await arrange()
          expect((await pay()).preimage).toBe(hex.encode(preimage))
          expect(paths()).toEqual(['open', 'init', 'fund'])
          await paidOnce(cost)
        } finally {
          Date.now = realNow
        }
      })
    }

    test('one of arkswapd’s own invoices: it needs a T of its own', async () => {
      store.create({ id: 'r', direction: 'receive', paymentHash: H, amount, refundLocktime: Math.floor(Date.now() / 1000) + 21_600, userPubkey: 'bb'.repeat(32), invoice: invoice(), scriptVersion: 2 })
      await pay()
      expect(paths()).toEqual(['open', 'init', 'fund'])
      await paidOnce()
    })

    test('no coin outlasts the unmeasured T, but one does the measured one', async () => {
      d.expiresAt = Math.floor(Date.now() / 1000) + 80 * 3_600
      await wallet.getVtxos()
      ;(send as unknown as { routeCltvDelta: () => Promise<number> }).routeCltvDelta = async () => 100
      await pay()
      expect(paths()).toEqual(['init', 'fund']) // it never got as far as asking
      await paidOnce()
    })
  })

  describe('refused by the Ark server → starts over', () => {
    test('its settings have changed: both reads are fresh the second time', async () => {
      d.digest = 'e'
      await pay()
      expect(paths()).toEqual(['open', 'init', 'fund'])
      await paidOnce()
    })

    test('the coin was spent somewhere else, the wallet has another', async () => {
      const [gone] = d.unspent(own)
      d.give(own, 700)
      Object.assign(gone!, { spentBy: 'ab'.repeat(32), arkTxid: 'cd'.repeat(32) })
      await pay()
      expect(paths()).toEqual(['open', 'init', 'fund'])
      expect(ln.paid).toBe(1)
      await booked()
      expect(balance()).toBe(700 - 22)
    })
  })

  test('refused by everyone: the error is the offer’s, nothing moved, and the wallet’s books are as they were', async () => {
    store.create({ id: 'x', direction: 'send', paymentHash: H, amount, refundLocktime: Math.floor(Date.now() / 1000) + 324_000, userPubkey: 'bb'.repeat(32), feeSats: 1, selfDelay: 512n, invoice: invoice(), scriptVersion: 2 })
    const e = await failure(pay())
    expect(e).not.toBeInstanceOf(LnSendUnresolved)
    expect(e.message).toContain('opened by another wallet')
    expect(paths()).toEqual(['open', 'init'])
    expect(d.calls).toEqual([])
    expect(row()).toBeUndefined()
    expect(temp.db.query('SELECT * FROM offchain_submits').all()).toEqual([])
    await pay(another())
  })

  describe('something got lost', () => {
    test('arkswapd’s answer: the Ark server’s copy does as well', async () => {
      loseReply = (path) => path === 'open'
      await pay()
      expect(paths()).toEqual(['open', 'fund'])
      await paidOnce()
    })

    test('the Ark server’s answer to arkswapd (502)', async () => {
      d.loseSubmitReplies = 1
      await pay()
      expect(paths()).toEqual(['open', 'fund'])
      await paidOnce()
    })

    test('the request: the very same one goes out again', async () => {
      let lost = 0
      onSwapd = (path) => {
        if (path === 'open' && lost++ === 0) throw new Error('connection reset')
        return undefined
      }
      await pay()
      expect(paths()).toEqual(['open', 'open', 'fund'])
      expect(swapdCalls[1]!.body).toEqual(swapdCalls[0]!.body)
      await paidOnce()
    })

    test('the answer, and the look at the Ark server behind it: asked twice, submitted once, no second payment started', async () => {
      loseReply = (path) => path === 'open' && paths().length === 1
      const seen = d.extra
      d.extra = (u, init) => (u.includes('/virtualTxs') && paths().length < 2 ? new Response('', { status: 503 }) : seen(u, init))
      await pay()
      expect(paths()).toEqual(['open', 'open', 'fund'])
      await paidOnce()
    })

    test('everything, from the accepted submit on → unresolved; the next pass takes the money back, unpaid', async () => {
      loseReply = (path) => path === 'open'
      let blind = true
      const seen = d.extra
      d.extra = (u, init) => (blind && u.includes('/virtualTxs') ? new Response('', { status: 503 }) : seen(u, init))
      expect(await failure(pay())).toBeInstanceOf(LnSendUnresolved)
      expect(paths()).toEqual(['open', 'open', 'open', 'open'])
      expect(balance()).toBeLessThan(START)
      blind = false
      expect((await reconcile()).cancelled).toEqual([row().id])
      expect(balance()).toBe(START)
      expect(ln.paid).toBe(0)
    })
  })

  describe('an arkswapd that lies', () => {
    test('“not submitted”, though it was: the Ark server knows better, and the send goes on', async () => {
      onSwapd = async (path, body) => {
        if (path !== 'open') return undefined
        await real.fetch(`${arkswapdUrl()}/v1/swap/send/open`, { method: 'POST', body: JSON.stringify(body) })
        return refusal(path)
      }
      await pay()
      expect(paths()).toEqual(['open', 'fund'])
      await paidOnce()
    })

    test('and the Ark server can’t be asked: no second try, no record thrown away', async () => {
      onSwapd = async (path, body) => {
        if (path !== 'open') return undefined
        await real.fetch(`${arkswapdUrl()}/v1/swap/send/open`, { method: 'POST', body: JSON.stringify(body) })
        return refusal(path)
      }
      let blind = true
      const seen = d.extra
      d.extra = (u, init) => (blind && u.includes('/virtualTxs') ? new Response('', { status: 503 }) : seen(u, init))
      expect(await failure(pay())).toBeInstanceOf(LnSendUnresolved)
      expect(paths()).not.toContain('init')
      blind = false
      await reconcile()
      expect(row().state).toBe('cancelled')
      expect(balance()).toBe(START)
    })

    test('an honest refusal while the Ark server can’t be asked for a moment: asked again, then the other way', async () => {
      onSwapd = (path) => refusal(path)
      const seen = d.extra
      d.extra = (u, init) => (u.includes('/virtualTxs') && paths().length < 2 ? new Response('', { status: 503 }) : seen(u, init))
      await pay()
      expect(paths()).toEqual(['open', 'open', 'init', 'fund'])
      await paidOnce()
    })

    test('“accepted” without the Ark server’s signature: ours stays here, and the coin is free again in the end', async () => {
      onSwapd = (path, body) =>
        path === 'open' ? Response.json({ arkTxid: 'x', finalArkTx: body.arkTx, signedCheckpointTxs: body.checkpoints }) : undefined
      expect(await failure(pay())).toBeInstanceOf(LnSendUnresolved)
      expect(d.calls).toEqual([])
      expect(paths()).toEqual(['open'])
      temp.db.query('UPDATE offchain_submits SET submitted_at = submitted_at - 700000').run()
      temp.db.query('UPDATE atomic_swaps SET created_at = created_at - 700000, updated_at = updated_at - 700000').run()
      await reconcile()
      expect(row().state).toBe('failed')
      expect(balance()).toBe(START)
      onSwapd = () => undefined
      await pay(another())
    })
  })

  test('the push channel down, or an arkswapd without terms: the offer is asked for as before', async () => {
    terms.onState(false)
    await pay(another())
    expect(paths()).toEqual(['init', 'fund'])
    swapdCalls.length = 0
    await channelUp()
    await pay(another())
    expect(paths()).toEqual(['open', 'fund'])
  })

  test('four zaps fired together: each opens on the change of the one before, nobody asks for an offer', async () => {
    const paid = await Promise.all([pay(another()), pay(another()), pay(another()), pay(another())])
    expect(new Set(paid.map((p) => p.preimage)).size).toBe(4)
    expect(paths().filter((p) => p === 'open').length).toBe(4)
    expect(paths()).not.toContain('init')
    const all = () => new SqliteAtomicSwapRepository(temp.db).list()
    await until('all booked', () => all().length === 4 && all().every((s) => s.state === 'claimed'))
    expect(balance()).toBe(START - 4 * 22)
  })

  describe('/send/open itself', () => {
    /** A request the wallet really makes, kept from arkswapd. */
    const request = async () => {
      let body: Record<string, unknown> | undefined
      onSwapd = (path, b) => {
        if (path === 'open') body ??= b
        throw new Error('connection reset')
      }
      await failure(pay())
      onSwapd = () => undefined
      return body!
    }
    const open = async (body: unknown) => {
      const res = await real.fetch(`${arkswapdUrl()}/v1/swap/send/open`, { method: 'POST', body: JSON.stringify(body) })
      expect(res.headers.get('access-control-allow-origin')).toBe('*')
      return { status: res.status, body: (await res.json()) as Record<string, unknown> }
    }

    for (const sats of [21, 5_000]) {
      test(`${sats} sats: anything off about it is refused, with nothing submitted and no row written`, async () => {
        amount = sats
        const good = await request()
        const T = good.refundLocktime as number
        for (const [bad, why] of [
          [{ swapId: 'nope' }, 'swapId'],
          [{ swapId: undefined }, 'swapId'],
          [{ digest: 'a\nb: c' }, 'digest'],
          [{ checkpoints: {} }, 'checkpoints'],
          [{ arkTx: 'xx' }, ''],
          [{ scriptVersion: 1 }, 'scriptVersion'],
          [{ feeSats: 0 }, 'the fee is'],
          [{ feeSats: (good.feeSats as number) + 1 }, 'the fee is'],
          [{ refundLocktime: T + 1 }, 'on our terms'],
          [{ refundLocktime: T + 0.5 }, 'refundLocktime'],
          [{ userPubkey: 'aa'.repeat(32) }, 'on our terms'],
          [{ invoice: another() }, 'on our terms'],
        ] as const) {
          const res = await open({ ...good, ...bad })
          expect(res).toMatchObject({ status: 400, body: { refused: true, error: expect.stringContaining(why) } })
        }
        expect(d.calls).toEqual([])
        expect(store.get(good.swapId as string)).toBeUndefined()
        expect((await open(good)).status).toBe(200)
        expect(store.get(good.swapId as string)).toMatchObject({ state: 'init', amount: sats })
      })
    }

    test('a funding short of the price is refused', async () => {
      amount = 5_000
      knobs().sendFeePercent = 0 // so that the fee can't give it away
      await newTerms((t) => t.feePercent === 0)
      const good = await request()
      const lnd = (send as unknown as { d: { lnd: { decodeInvoice: (i: string) => Promise<object> } } }).d.lnd
      const was = lnd.decodeInvoice
      lnd.decodeInvoice = async (i) => ({ ...(await was(i)), valueSat: 5_001 })
      expect(await open(good)).toMatchObject({ status: 400, body: { refused: true, error: 'funding 5000 < amount 5001 + fee 0' } })
    })

    test('the same request twice is one swap: passed on both times, and the Ark server says duplicate', async () => {
      const good = await request()
      const [a, b] = await Promise.all([open(good), open(good)])
      expect([a, b].map((r) => r.status).sort()).toEqual([200, 400])
      const second = a.status === 400 ? a : b
      expect(second.body.refused).toBeUndefined()
      expect(second.body.message).toContain('duplicated offchain tx')
      // once the swap has gone further it is refused here
      store.transition(good.swapId as string, 'init', 'cancelled')
      expect(await open(good)).toMatchObject({ status: 400, body: { refused: true } })
    })

    test('no answer from the Ark server is not a refusal: it may still take the tx', async () => {
      const good = await request()
      for (const silence of ['the request', 'the answer'] as const) {
        const seen = d.extra
        if (silence === 'the request') {
          d.extra = (u, init) => {
            if (u.endsWith('/v1/tx/submit')) throw new Error('connection reset')
            return seen(u, init)
          }
        } else d.loseSubmitReplies = 1
        const res = await open(good)
        expect(res.status).toBe(502)
        expect(res.body.refused).toBeUndefined()
        d.extra = seen
      }
    })

    test('an id some other swap has: refused, that one untouched', async () => {
      const good = await request()
      store.create({ id: good.swapId as string, direction: 'send', paymentHash: 'cc'.repeat(32), amount: 1, refundLocktime: 1, userPubkey: 'bb'.repeat(32), scriptVersion: 2 })
      expect(await open(good)).toMatchObject({ status: 400, body: { refused: true } })
      expect(d.calls).toEqual([])
      expect(store.get(good.swapId as string)!.paymentHash).toBe('cc'.repeat(32))
    })

    test('two minutes either side of our T, no more', async () => {
      const good = await request()
      const realNow = Date.now
      try {
        for (const [ms, ok] of [[-125_000, false], [125_000, false], [115_000, true]] as const) {
          Date.now = () => realNow() + ms
          expect((await open(good)).body.refused).toBe(ok ? undefined : true)
        }
      } finally {
        Date.now = realNow
      }
    })

    test('the payment’s CLTV limit is our window’s, however far out its T', async () => {
      knobs().sendWindowSecs = 324_590 // a T two minutes further out crosses into one more block
      await newTerms((t) => t.windowSecs === 324_590)
      const real = terms.current
      terms = { ...terms, current: () => ({ ...real()!, nowSecs: real()!.nowSecs + 110 }) }
      const limits: number[] = []
      const lnd = (send as unknown as { d: { lnd: { sendPayment: (i: string, o: { cltvLimit: number }) => Promise<PayResult> } } }).d.lnd
      const was = lnd.sendPayment
      lnd.sendPayment = (i, o) => {
        limits.push(o.cltvLimit)
        return was(i, o)
      }
      await pay()
      expect(paths()).toEqual(['open', 'fund'])
      expect(limits).toEqual([Math.floor((324_590 - 600) / 600)])
    })
  })
})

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
