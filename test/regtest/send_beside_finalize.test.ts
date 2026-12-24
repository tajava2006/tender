import '../../src/polyfills'
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { base64, hex } from '@scure/base'
import { ArkAddress, RestIndexerProvider, SingleKey, Transaction, type Wallet } from '@arkade-os/sdk'
import { ReceiveService } from '../../packages/arkswapd/api/receive.ts'
import { SwapLocks } from '../../packages/arkswapd/api/http_error.ts'
import { ArkSigner } from '../../packages/arkswapd/ark/signer.ts'
import { LndClient } from '../../packages/arkswapd/lnd/client.ts'
import { createLogger } from '../../packages/arkswapd/log.ts'
import { SwapStore } from '../../packages/arkswapd/store.ts'
import { SqliteAtomicSwapRepository } from '../../src/atomic'
import { watchSendTerms } from '../../src/atomic/open'
import { cancelAtomicSend, resumeAtomicSends } from '../../src/atomic/send'
import type { Db } from '../../src/db'
import { classifyDisappearance } from '../../src/exit/evidence'
import { openDatabase } from '../../src/host/bun_db'
import { LnSendUnresolved, sendLightning } from '../../src/ln_send'
import { journaledServer, recoverSubmits, SubmitUnresolved } from '../../src/submits'
import { initArkWallet } from '../../src/wallet'

// The wallet as src/wallet.ts builds it, paying through the real arkswapd: the
// hand-off that travels beside the funding's finalize, and what becomes of the
// money when a request or an answer is lost on the way. Proxies in front of arkd
// and arkswapd drop, hold or doctor them on cue; both are the real thing behind.
// Everything runs twice: opened with /send/init, and on the terms we know, where
// the funding's submit goes to arkswapd (/send/open) instead of arkd.
//
//   eval "$(test-script/regtest-swap.sh env)" && bun test test/regtest/send_beside_finalize.test.ts

const ARKD = process.env.REGTEST_ARKD_URL
const ARKSWAPD = process.env.ARKSWAPD_URL
const CERT = process.env.ARKSWAPD_LND_CERT
const MACAROON = process.env.ARKSWAPD_LND_MACAROON
const SOCKET = process.env.ARKSWAPD_LND_SOCKET ?? '127.0.0.1:10009'
const ESPLORA = process.env.REGTEST_ESPLORA_URL ?? 'http://localhost:3000/api'

const sh = (c: string, ...a: string[]) =>
  execFileSync('docker', ['exec', c, ...a], { encoding: 'utf8' })
    .split('\n')
    .filter((l) => !l.includes('WARN'))
    .join('\n')
    .trim()
const peer = (...a: string[]): any => JSON.parse(sh('lnd-peer', 'lncli', '--network=regtest', ...a))
const sha256 = (h: string) => createHash('sha256').update(Buffer.from(h, 'hex')).digest('hex')
const waitFor = async <T>(what: string, fn: () => Promise<T | undefined> | T | undefined, timeoutMs = 60_000): Promise<T> => {
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    const v = await (async () => fn())().catch(() => undefined)
    if (v !== undefined && v !== false) return v as T
    await Bun.sleep(250)
  }
  throw new Error(`timeout waiting for ${what}`)
}
const topUp = (address: string, ...amounts: number[]) => {
  sh('arkd', 'ark', 'redeem-notes', '-n', sh('arkd', 'arkd', 'note', '--amount', String(amounts.reduce((n, a) => n + a, 0) + 1000)), '--password', 'secret')
  for (const a of amounts) sh('arkd', 'ark', 'send', '--to', address, '--amount', String(a), '--password', 'secret')
}
const failure = (p: Promise<unknown>) => p.then((v) => { throw new Error(`went through: ${JSON.stringify(v)}`) }, (e: Error) => e)
const dropped = () => Response.json({ code: 14, message: 'connection lost (drill)' }, { status: 502 })
const START = 100_000

describe.skipIf(!ARKD || !ARKSWAPD || !CERT || !MACAROON)('paying beside the finalize, on regtest', () => {
  const quiet = {
    /** finalizes let through before the next ones are dropped */
    finalizes: Infinity,
    /** answers to a submit to lose, /send/open's included */
    loseSubmits: 0,
    /** runs before a finalize is passed on */
    beforeFinalize: undefined as (() => Promise<void>) | undefined,
    /** the server keeps its signature on the ark tx to itself, wherever it is asked for it */
    withholdSignature: false,
    /** answers of arkswapd to lose, by path */
    loseSwapd: undefined as string | undefined,
  }
  const net = { ...quiet, withheld: new Map<string, string>(), log: [] as string[] }

  const forward = async (base: string, req: Request): Promise<{ path: string; body: string | undefined; send: () => Promise<Response> }> => {
    const u = new URL(req.url)
    const headers = new Headers(req.headers)
    headers.delete('host')
    const body = req.method === 'GET' ? undefined : await req.text()
    return { path: u.pathname, body, send: () => fetch(base + u.pathname + u.search, { method: req.method, headers, body }) }
  }
  /** The answer to a submit, on its way back. */
  const submitted = async (res: Response, sent: string): Promise<Response> => {
    if (net.loseSubmits > 0) {
      net.loseSubmits--
      return dropped()
    }
    if (!net.withholdSignature || !res.ok) return res
    const answer = (await res.json()) as { arkTxid: string; finalArkTx: string }
    net.withheld.set(answer.arkTxid, sent) // the tx with our signature alone
    return Response.json({ ...answer, finalArkTx: sent })
  }
  const arkd = Bun.serve({
    port: 0,
    idleTimeout: 0,
    async fetch(req) {
      const { path, body, send } = await forward(ARKD!, req)
      if (path === '/v1/tx/submit') {
        net.log.push('submit')
        return submitted(await send(), (JSON.parse(body!) as { signedArkTx: string }).signedArkTx)
      }
      if (path === '/v1/tx/finalize') {
        await net.beforeFinalize?.()
        if (net.finalizes-- <= 0) {
          net.log.push('finalize dropped')
          return dropped()
        }
        net.log.push('finalize')
        return send()
      }
      if (net.withheld.size > 0 && /virtualTx/.test(path)) {
        const res = await send()
        if (!res.ok) return res
        const served = (await res.json()) as { txs?: string[] }
        return Response.json({ ...served, txs: served.txs?.map((t) => net.withheld.get(Transaction.fromPSBT(base64.decode(t)).id) ?? t) })
      }
      return send()
    },
  })
  const swapd = Bun.serve({
    port: 0,
    idleTimeout: 0,
    async fetch(req) {
      const { path, body, send } = await forward(ARKSWAPD!, req)
      const call = path.replace('/v1/swap/send/', '')
      if (call === '/v1/swap/info') return send()
      net.log.push(call)
      const res = await send()
      if (call === 'open') return submitted(res, (JSON.parse(body!) as { arkTx: string }).arkTx)
      return net.loseSwapd === call ? dropped() : res
    },
  })
  const ARKD_VIA = `http://localhost:${arkd.port}`
  const SWAPD_VIA = `http://localhost:${swapd.port}`
  const indexer = new RestIndexerProvider(ARKD!)
  const payers: ChildProcess[] = []
  let lnd: LndClient

  interface User {
    wallet: Wallet
    db: Db
    identity: SingleKey
    own: string
    pay: (bolt11: string) => ReturnType<typeof sendLightning>
    swap: (hash: string) => NonNullable<ReturnType<SqliteAtomicSwapRepository['getByPaymentHash']>>
    coins: () => Promise<number[]>
    total: () => Promise<number>
    /** one reconcile pass, as the timer or a boot runs it */
    pass: () => ReturnType<typeof resumeAtomicSends>
    open: () => number
  }
  const users: Wallet[] = []
  const openUser = async (first: 'init' | 'open', ...coins: number[]): Promise<User> => {
    const db = openDatabase(join(mkdtempSync(join(tmpdir(), 'beside-')), 'b.sqlite'))
    const { wallet, address, identity } = await initArkWallet(
      { arkServerUrl: ARKD_VIA, network: 'regtest', esploraUrls: [ESPLORA] } as never,
      randomBytes(32),
      { db },
    )
    users.push(wallet)
    const own = hex.encode(ArkAddress.decode(address).pkScript)
    const list = async () => (await indexer.getVtxos({ scripts: [own] })).vtxos.filter((v) => !v.isSpent && !v.spentBy).map((v) => v.value)
    topUp(address, ...coins)
    const want = coins.reduce((n, c) => n + c, 0)
    const total = async () => (await list()).reduce((n, v) => n + v, 0)
    await waitFor('the wallet funded', async () => ((await total()) === want && (await wallet.getSpendableVtxos()).length === coins.length ? true : undefined))
    const repo = new SqliteAtomicSwapRepository(db)
    const deps = { wallet, arkServerUrl: ARKD_VIA, db, arkswapdUrl: SWAPD_VIA }
    const terms = watchSendTerms(SWAPD_VIA)
    if (first === 'open') {
      terms.onState(true)
      await waitFor('arkswapd’s terms', () => terms.current())
    }
    return {
      wallet,
      db,
      identity,
      own,
      pay: (bolt11) => sendLightning({ wallet, arkServerUrl: ARKD_VIA, db, lightning: { arkswapdUrl: SWAPD_VIA, terms: terms.current } }, bolt11),
      swap: (hash) => repo.getByPaymentHash(hash)!,
      coins: list,
      total,
      pass: async () => {
        await recoverSubmits(db, journaledServer(db, ARKD_VIA), { identity, ownScript: own }, { liveMs: 0 })
        return resumeAtomicSends(deps)
      },
      open: () => db.query<{ n: number }, []>(`SELECT count(*) AS n FROM offchain_submits WHERE state = 'open'`).get()!.n,
    }
  }
  const booked = (u: User, hash: string) => waitFor('the claim booked', () => u.swap(hash).state === 'claimed' || undefined)
  const holds = (u: User, sats: number) => waitFor(`a balance of ${sats}`, async () => ((await u.total()) === sats ? true : undefined)).catch(async () => expect(await u.total()).toBe(sats))

  beforeAll(() => {
    lnd = new LndClient({ socket: SOCKET, certPath: CERT!, macaroonPath: MACAROON! })
  })
  afterEach(() => {
    Object.assign(net, quiet, { withheld: new Map(), log: [] })
  })
  afterAll(async () => {
    for (const p of payers) p.kill()
    for (const w of users) await w.dispose()
    lnd?.close()
    arkd.stop(true)
    swapd.stop(true)
  })

  for (const first of ['init', 'open'] as const)
  for (const [name, sats] of [['4-leaf', 21], ['VHTLC', 5_000]] as const) {
    const cost = sats + Math.ceil(sats * 0.005)
    const opening = first === 'init' ? ['init', 'submit'] : ['open']

    describe(`${name}, by /send/${first}`, () => {
      let u: User
      beforeAll(async () => {
        u = await openUser(first, START)
      }, 120_000)
      /** Every test starts and ends with the wallet whole but for what was paid. */
      let whole = START
      const invoice = () => peer('addinvoice', '--amt', String(sats)) as { payment_request: string; r_hash: string }

      test('arkswapd hears of the coin before it exists, waits for it, and pays', async () => {
        const inv = invoice()
        const [coin] = await u.wallet.getSpendableVtxos()
        net.beforeFinalize = async () => {
          net.beforeFinalize = undefined
          await waitFor('the hand-off', () => net.log.includes('fund') || undefined, 10_000)
          await Bun.sleep(1_000) // arkswapd looks, and looks again
        }
        const res = await u.pay(inv.payment_request)
        expect(sha256(res.preimage)).toBe(inv.r_hash)
        expect(peer('lookupinvoice', inv.r_hash).state).toBe('SETTLED')
        expect(net.log).toEqual([...opening, 'fund', 'finalize'])
        await booked(u, inv.r_hash)
        await holds(u, (whole -= cost))
        expect(u.open()).toBe(0)
        // The coin we spent is accounted for by our own signature, as before.
        const me = await u.identity.xOnlyPublicKey()
        expect((await classifyDisappearance(indexer, { txid: coin!.txid, vout: coin!.vout, expiresAt: null }, me)).kind).toBe('spent-verified')
      }, 120_000)

      test('the answer to the funding’s submit is lost → paid all the same', async () => {
        const inv = invoice()
        net.loseSubmits = 1
        expect(sha256((await u.pay(inv.payment_request)).preimage)).toBe(inv.r_hash)
        await booked(u, inv.r_hash)
        await holds(u, (whole -= cost))
        expect(net.log.filter((l) => ['submit', 'open'].includes(l)).length).toBe(1)
      }, 120_000)

      test('the funding’s finalize never gets through → unresolved; the next pass finishes it and gets the money back', async () => {
        const inv = invoice()
        net.finalizes = 0
        expect(await failure(u.pay(inv.payment_request))).toBeInstanceOf(LnSendUnresolved)
        expect(await u.total()).toBeLessThan(whole)
        expect(u.open()).toBe(1)
        await u.pass() // the server still can't be reached: nothing is given up
        expect(u.swap(inv.r_hash).state).toBe('ln_inflight')

        net.finalizes = Infinity
        expect((await u.pass()).cancelled).toEqual([u.swap(inv.r_hash).id])
        expect(u.swap(inv.r_hash).state).toBe('cancelled')
        await holds(u, whole)
        expect(u.open()).toBe(0)
        expect(peer('lookupinvoice', inv.r_hash).state).toBe('OPEN')
      }, 120_000)

      test('the payment fails → back at once; so it is after the cancel’s answer and its finalize are both lost', async () => {
        const refused = () => {
          const inv = invoice()
          peer('cancelinvoice', inv.r_hash)
          return inv
        }
        const a = refused()
        expect((await failure(u.pay(a.payment_request))).message).toContain('funding already returned')
        expect(u.swap(a.r_hash).state).toBe('cancelled')
        await holds(u, whole)

        const b = refused()
        net.loseSwapd = 'cancel'
        expect((await failure(u.pay(b.payment_request))).message).toContain('refundable after T')
        net.loseSwapd = undefined
        net.finalizes = 0
        await u.pass()
        expect(u.swap(b.r_hash).state).toBe('refund_wait')
        expect(await u.total()).toBeLessThan(whole)
        net.finalizes = Infinity
        await u.pass()
        expect(u.swap(b.r_hash).state).toBe('cancelled')
        await holds(u, whole)
        expect(u.open()).toBe(0)
      }, 120_000)

      test('no cancel while the payee holds the payment; it then goes through', async () => {
        const preimage = randomBytes(32).toString('hex')
        const hash = sha256(preimage)
        const paying = u.pay(peer('addholdinvoice', hash, '--amt', String(sats)).payment_request)
        await waitFor('the payee to hold the HTLC', () => peer('lookupinvoice', hash).state === 'ACCEPTED' || undefined)
        const deps = { wallet: u.wallet, arkServerUrl: ARKD_VIA, db: u.db, arkswapdUrl: SWAPD_VIA }
        expect((await failure(cancelAtomicSend(deps, u.swap(hash).id))).message).toContain('refused the cooperative cancel')
        peer('settleinvoice', preimage)
        expect((await paying).preimage).toBe(preimage)
        await booked(u, hash)
        await holds(u, (whole -= cost))
      }, 120_000)

      test('arkswapd’s answer is lost after it paid → unresolved, then booked as paid', async () => {
        const inv = invoice()
        net.loseSwapd = 'fund'
        expect(await failure(u.pay(inv.payment_request))).toBeInstanceOf(LnSendUnresolved)
        net.loseSwapd = undefined
        await waitFor('paid', () => peer('lookupinvoice', inv.r_hash).state === 'SETTLED' || undefined)
        await waitFor('booked', async () => (await u.pass().then(() => u.swap(inv.r_hash).state === 'claimed')) || undefined)
        expect(sha256(u.swap(inv.r_hash).preimage!)).toBe(inv.r_hash)
        await holds(u, (whole -= cost))
      }, 120_000)

      if (first === 'init') test('arkswapd’s funding of a receive, cut off → the next look finishes that one, and the receiver is paid', async () => {
        const store = SwapStore.open(join(mkdtempSync(join(tmpdir(), 'beside-swapd-')), 's.sqlite'))
        const signer = new ArkSigner(randomBytes(32), ARKD_VIA)
        const receive = new ReceiveService({
          store,
          signer,
          lnd,
          knobs: { sendWindowSecs: 3_600, receiveWindowSecs: 600, payMarginSecs: 60, blockTimeSecs: 30, sendFeePercent: 0.5 },
          log: createLogger('error'),
          locks: new SwapLocks(),
          emit: () => {},
        })
        const float = async () => (await signer.ownVtxos()).reduce((n, v) => n + v.value, 0)
        try {
          topUp((await signer.receiveAddress()).encode(), 6_000, 9_000)
          await waitFor('the float', async () => ((await float()) === 15_000 ? true : undefined))
          const hash = sha256(randomBytes(32).toString('hex'))
          net.finalizes = 0
          const init = await receive.init({ scriptVersion: 2, amount: sats, paymentHash: hash, userPubkey: hex.encode(await SingleKey.fromPrivateKey(randomBytes(32)).xOnlyPublicKey()) })
          payers.push(spawn('docker', ['exec', 'lnd-peer', 'lncli', '--network=regtest', 'payinvoice', '--force', init.invoice], { stdio: 'ignore' }))
          await waitFor('the funding given up on', () => net.log.filter((l) => l === 'finalize dropped').length >= 4 || undefined)
          expect(store.get(init.swapId)).toMatchObject({ state: 'invoice_issued', fundingOutpoint: null })
          expect(await float()).toBeLessThan(15_000)

          net.finalizes = Infinity
          await waitFor('funded', async () => {
            await receive.resumeInvoiceIssued(init.swapId)
            return store.get(init.swapId)!.state === 'funded' || undefined
          })
          expect(net.log.filter((l) => l === 'submit').length).toBe(1) // that one, not another beside it
          const swap = store.get(init.swapId)!
          const [txid, vout] = swap.fundingOutpoint!.split(':')
          const shared = await waitFor('the shared coin', async () => (await indexer.getVtxos({ outpoints: [{ txid: txid!, vout: Number(vout) }] })).vtxos[0])
          expect(shared).toMatchObject({ value: swap.fundingValue!, isSpent: false })
          expect(shared.value).toBeGreaterThanOrEqual(sats)
          await waitFor('nothing gone', async () => ((await float()) + shared.value === 15_000 ? true : undefined))
          await lnd.cancelHoldInvoice(hash)
        } finally {
          receive.close()
          store.close()
        }
      }, 120_000)
    })
  }

  for (const first of ['init', 'open'] as const)
  test(`by /send/${first}: a server that keeps its signature to itself gets no checkpoint signature from us, and the coin stays exitable`, async () => {
    const u = await openUser(first, 20_000)
    const [coin] = await u.wallet.getSpendableVtxos()
    net.withholdSignature = true
    const inv = peer('addinvoice', '--amt', '21') as { payment_request: string; r_hash: string }
    await failure(u.pay(inv.payment_request))
    expect(net.withheld.size).toBe(1)
    await u.pass()
    await u.pass()
    expect(net.log.filter((l) => l.startsWith('finalize'))).toEqual([])
    expect(peer('lookupinvoice', inv.r_hash).state).toBe('OPEN')
    // arkd did take it: the coin is spent as far as the server says, and nothing of ours backs that
    const me = await u.identity.xOnlyPublicKey()
    const row = (await indexer.getVtxos({ outpoints: [{ txid: coin!.txid, vout: coin!.vout }] })).vtxos[0]!
    expect(row.spentBy).toBeTruthy()
    expect(await classifyDisappearance(indexer, { txid: coin!.txid, vout: coin!.vout, expiresAt: null }, me)).toMatchObject({
      kind: 'unproven',
      reason: expect.stringContaining('does not carry our signature'),
    })
    // given the signature after all, the very same tx goes through
    net.withheld.clear()
    net.withholdSignature = false
    await u.pass()
    await u.pass()
    await holds(u, 20_000)
  }, 180_000)

  test('a plain Ark send cut off at its finalize is finished in the background, once', async () => {
    const [from, to] = [await openUser('init', 10_000), await openUser('init', 1_000)]
    net.finalizes = 0
    const e = await failure(from.wallet.send({ recipients: [{ address: await to.wallet.getAddress(), amount: 4_000 }] }))
    expect(e).toBeInstanceOf(SubmitUnresolved)
    expect([await from.total(), await to.total()]).toEqual([0, 1_000])
    net.finalizes = Infinity
    await from.pass()
    await from.pass()
    await holds(to, 5_000)
    await holds(from, 6_000)
    expect(net.log.filter((l) => l === 'submit').length).toBe(1)
  }, 180_000)

  for (const first of ['init', 'open'] as const)
  test(`by /send/${first}: five zaps fired together from a single coin all go through`, async () => {
    const u = await openUser(first, 50_000)
    const invs = Array.from({ length: 5 }, () => peer('addinvoice', '--amt', '21') as { payment_request: string; r_hash: string })
    const t0 = Date.now()
    const paid = await Promise.all(invs.map((i) => u.pay(i.payment_request)))
    console.log(`${first}: five at once: ${Date.now() - t0} ms`)
    expect(paid.map((p) => sha256(p.preimage))).toEqual(invs.map((i) => i.r_hash))
    for (const i of invs) await booked(u, i.r_hash)
    await holds(u, 50_000 - 5 * 22)
    expect(net.log.filter((l) => l === first).length).toBe(5) // and none needed the other way
  }, 180_000)

  for (const first of ['init', 'open'] as const)
  test(`by /send/${first}: thirty zaps in a row: what is locked stays small, and the coins do not pile up`, async () => {
    const u = await openUser(first, 50_000)
    let most = 0
    const locked: number[] = []
    const ms: number[] = []
    for (let i = 0; i < 30; i++) {
      const inv = peer('addinvoice', '--amt', '21') as { payment_request: string; r_hash: string }
      const t0 = Date.now()
      await u.pay(inv.payment_request)
      ms.push(Date.now() - t0)
      await booked(u, inv.r_hash)
      const [txid, vout] = u.swap(inv.r_hash).fundingOutpoint!.split(':')
      locked.push((await indexer.getVtxos({ outpoints: [{ txid: txid!, vout: Number(vout) }] })).vtxos[0]!.value)
      most = Math.max(most, (await u.coins()).length)
    }
    await holds(u, 50_000 - 30 * 22)
    ms.sort((a, b) => a - b)
    console.log(`${first}: thirty zaps: median ${ms[15]} ms; at most ${most} coins, ${Math.max(...locked)} sats locked; coins now ${(await u.coins()).join(', ')}`)
    expect(Math.max(...locked)).toBeLessThan(22 + 2 * 330 + 330)
    expect(most).toBeLessThanOrEqual(3)
    expect(u.open()).toBe(0)
    expect(net.log.filter((l) => l === first).length).toBe(30)
  }, 300_000)
})
