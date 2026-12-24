import '../../src/polyfills'
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { hex } from '@scure/base'
import {
  ArkAddress,
  EsploraProvider,
  InMemoryContractRepository,
  InMemoryWalletRepository,
  RestIndexerProvider,
  RestOperatorProvider,
  SingleKey,
  Wallet,
  type ArkTxInput,
} from '@arkade-os/sdk'
import { buildVhtlc, fundShared, SqliteAtomicSwapRepository, SwapDirection, AtomicVtxoScript } from '../../src/atomic'
import { refundAtomicSend } from '../../src/atomic/send'
import { openDatabase } from '../../src/host/bun_db'
import { handleMakeInvoice } from '../../src/handlers/make_invoice'
import { reconcileAtomicReceives } from '../../src/ln_receive'
import { createConnection } from '../../src/nostr/connections'
import { ReceiveService } from '../../packages/arkswapd/api/receive.ts'
import { SendService } from '../../packages/arkswapd/api/send.ts'
import { SwapLocks } from '../../packages/arkswapd/api/http_error.ts'
import { ArkSigner } from '../../packages/arkswapd/ark/signer.ts'
import type { SwapKnobs } from '../../packages/arkswapd/config.ts'
import { LndClient } from '../../packages/arkswapd/lnd/client.ts'
import { createLogger } from '../../packages/arkswapd/log.ts'
import { Scanner } from '../../packages/arkswapd/scanner.ts'
import { SwapStore } from '../../packages/arkswapd/store.ts'

// An offchain spend cut off between submit and finalize (F47): arkd has the
// inputs down as spent and hasn't created the outputs, so the money is in
// neither place until somebody finalizes. A proxy in front of arkd drops
// /v1/tx/finalize (or the answer to /v1/tx/submit) on cue; whoever was spending
// must finish that very tx later, with nothing but its own row.
//
//   eval "$(test-script/regtest-swap.sh env)" && bun test test/regtest/cut_finalize.test.ts

const ARKD = process.env.REGTEST_ARKD_URL
const ARKSWAPD = process.env.ARKSWAPD_URL
const REGTEST_DIR = process.env.REGTEST_DIR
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
const lncli = (node: string, ...a: string[]): any => JSON.parse(sh(node, 'lncli', '--network=regtest', ...a))
const mine = (n: number) => execFileSync('node', [`${REGTEST_DIR}/regtest.mjs`, 'mine', String(n)], { encoding: 'utf8', cwd: REGTEST_DIR })
const sha256 = (h: string) => createHash('sha256').update(Buffer.from(h, 'hex')).digest('hex')
const now = () => Math.floor(Date.now() / 1000)
const waitFor = async <T>(what: string, fn: () => Promise<T | undefined> | T | undefined, timeoutMs = 90_000): Promise<T> => {
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    const v = await (async () => fn())().catch(() => undefined)
    if (v !== undefined && v !== false) return v as T
    await Bun.sleep(400)
  }
  throw new Error(`timeout waiting for ${what}`)
}
const payers: ChildProcess[] = []
const peerPays = (bolt11: string) =>
  payers.push(spawn('docker', ['exec', 'lnd-peer', 'lncli', '--network=regtest', 'payinvoice', '--force', bolt11], { stdio: 'ignore' }))
const topUp = (address: string, ...amounts: number[]) => {
  const total = amounts.reduce((n, a) => n + a, 0)
  sh('arkd', 'ark', 'redeem-notes', '-n', sh('arkd', 'arkd', 'note', '--amount', String(total + 1000)), '--password', 'secret')
  for (const a of amounts) sh('arkd', 'ark', 'send', '--to', address, '--amount', String(a), '--password', 'secret')
}

describe.skipIf(!ARKD || !ARKSWAPD || !REGTEST_DIR || !CERT || !MACAROON)('spends cut off before finalize on regtest', () => {
  /** arkd, minus every finalize while `cutFinalize`, minus the next `loseReplies` answers to submit. */
  const net = { cutFinalize: false, loseReplies: 0, submits: [] as number[], finalizes: 0 }
  const proxy = Bun.serve({
    port: 0,
    idleTimeout: 0,
    async fetch(req) {
      const u = new URL(req.url)
      const headers = new Headers(req.headers)
      headers.delete('host')
      if (u.pathname === '/v1/tx/finalize') {
        net.finalizes++
        if (net.cutFinalize) return Response.json({ code: 14, message: 'connection lost (drill)' }, { status: 502 })
      }
      const res = await fetch(ARKD + u.pathname + u.search, { method: req.method, headers, body: req.method === 'GET' ? undefined : await req.arrayBuffer() })
      if (u.pathname === '/v1/tx/submit') {
        net.submits.push(res.status)
        if (net.loseReplies > 0) {
          net.loseReplies--
          return Response.json({ code: 14, message: 'connection lost (drill)' }, { status: 502 })
        }
      }
      return res
    },
  })
  const PROXY = `http://localhost:${proxy.port}`
  const indexer = new RestIndexerProvider(ARKD!)
  let lnd: LndClient

  const openWallet = (identity: SingleKey) =>
    Wallet.create({
      identity,
      operatorProvider: new RestOperatorProvider(PROXY),
      indexerProvider: new RestIndexerProvider(PROXY),
      onchainProvider: new EsploraProvider(ESPLORA, { forcePolling: true, pollingInterval: 2000 }),
      storage: { walletRepository: new InMemoryWalletRepository(), contractRepository: new InMemoryContractRepository() },
      settlementConfig: false,
    })
  /** Every coin arkd has for a wallet, sub-dust included. */
  const coinsOf = async (w: Wallet): Promise<number[]> => {
    const { vtxos } = await indexer.getVtxos({ scripts: [hex.encode(ArkAddress.decode(await w.getAddress()).pkScript)] })
    return vtxos.filter((v) => !v.isSpent && !v.spentBy).map((v) => v.value)
  }
  const spentAt = async (outpoint: string) => {
    const [txid, vout] = outpoint.split(':')
    return (await indexer.getVtxos({ outpoints: [{ txid: txid!, vout: Number(vout) }] })).vtxos[0]?.spentBy || undefined
  }

  beforeAll(() => {
    lnd = new LndClient({ socket: SOCKET, certPath: CERT!, macaroonPath: MACAROON! })
  })
  afterEach(() => {
    Object.assign(net, { cutFinalize: false, loseReplies: 0, submits: [], finalizes: 0 })
  })
  afterAll(() => {
    for (const p of payers) p.kill()
    lnd?.close()
    proxy.stop(true)
  })

  for (const [name, sats] of [['VHTLC', 5_000], ['4-leaf', 21]] as const) {
    const receiver = async () => {
      const wallet = await openWallet(SingleKey.fromPrivateKey(randomBytes(32)))
      const db = openDatabase(join(mkdtempSync(join(tmpdir(), 'cut-')), 'b.sqlite'))
      const conn = createConnection(db, { label: null, relays: ['wss://r'] }).connection
      const deps = { lightning: { arkswapdUrl: ARKSWAPD! }, db, conn, eventId: 'e', wallet, arkServerUrl: PROXY }
      const inv = (await handleMakeInvoice(deps as never, { amount: sats * 1000 })) as { invoice: string; payment_hash: string }
      const repo = new SqliteAtomicSwapRepository(db)
      return {
        wallet,
        inv,
        swap: () => repo.getByPaymentHash(inv.payment_hash)!,
        txRow: () => (db.query(`SELECT state FROM transactions WHERE request_event_id = 'e'`).get() as { state: string }).state,
        pass: () => reconcileAtomicReceives({ wallet, arkswapdUrl: ARKSWAPD!, arkServerUrl: PROXY, db }),
        serverSays: async () => ((await (await fetch(`${ARKSWAPD}/v1/swap/receive/status?swapId=${repo.getByPaymentHash(inv.payment_hash)!.id}`)).json()) as { state: string }).state,
      }
    }

    test(`receive, ${name}: arkswapd settles from the cut-off claim; ours stays open until the coin exists`, async () => {
      const r = await receiver()
      try {
        net.cutFinalize = true
        peerPays(r.inv.invoice)
        await waitFor('the claim cut off', async () => {
          await r.pass()
          return net.finalizes > 0
        })
        await waitFor('arkswapd settled the payer', async () => (await r.serverSays()) === 'settled')
        await r.pass()
        expect(await spentAt(r.swap().fundingOutpoint!)).toBeTruthy()
        expect([r.swap().state, r.txRow()]).toEqual(['funded', 'pending'])
        expect(await coinsOf(r.wallet)).toEqual([])

        net.cutFinalize = false
        await r.pass()
        expect([r.swap().state, r.txRow()]).toEqual(['settled', 'settled'])
        await waitFor('the coin', async () => ((await coinsOf(r.wallet)).includes(sats) ? true : undefined))
        // arkd refused every submit but the first: it is one tx, finished
        expect(net.submits.filter((s) => s === 200).length).toBe(1)
      } finally {
        await r.wallet.dispose()
      }
    }, 180_000)

    test(`receive, ${name}: the answer to submit is lost → claimed all the same`, async () => {
      const r = await receiver()
      try {
        net.loseReplies = 1
        peerPays(r.inv.invoice)
        await waitFor('settled', async () => {
          await r.pass()
          return r.txRow() === 'settled'
        })
        await waitFor('the coin', async () => ((await coinsOf(r.wallet)).includes(sats) ? true : undefined))
        expect(net.submits.filter((s) => s === 200).length).toBe(1)
      } finally {
        await r.wallet.dispose()
      }
    }, 180_000)
  }

  test('the T refund of a send, cut off → the next pass finishes it, wallet whole', async () => {
    const identity = SingleKey.fromPrivateKey(randomBytes(32))
    const wallet = await openWallet(identity)
    try {
      topUp(await wallet.getAddress(), 6_000)
      await waitFor('funds', async () => ((await coinsOf(wallet)).includes(6_000) ? true : undefined))
      const info = await wallet.arkProvider.getInfo()
      const peer = await SingleKey.fromPrivateKey(randomBytes(32)).xOnlyPublicKey()
      const H = randomBytes(32)
      const T = Math.max(await lnd.medianTimePast(), now()) + 10
      const script = new AtomicVtxoScript({ version: 2, funder: await identity.xOnlyPublicKey(), claimer: peer, server: hex.decode(info.signerPubkey).subarray(1), paymentHash: H, refundLocktime: BigInt(T), exitDelay: info.unilateralExitDelay })
      await wallet.send({ address: script.address('tark', hex.decode(info.signerPubkey).subarray(1)).encode(), amount: 1_000 })
      const coin = await waitFor('the shared vtxo', async () => (await indexer.getVtxos({ scripts: [hex.encode(script.pkScript)] })).vtxos[0])
      const db = openDatabase(join(mkdtempSync(join(tmpdir(), 'cut-refund-')), 'b.sqlite'))
      const repo = new SqliteAtomicSwapRepository(db)
      repo.create({ scriptVersion: 2, id: 's', direction: SwapDirection.Send, paymentHash: hex.encode(H), state: 'init', amount: 21, refundLocktime: T, peerPubkey: hex.encode(peer), exitDelay: Number(info.unilateralExitDelay) })
      repo.setFundingOutpoint('s', `${coin.txid}:${coin.vout}`)
      repo.transition('s', 'funded')
      repo.transition('s', 'refund_wait')
      while (now() <= T + 5) await Bun.sleep(500)
      mine(12)
      await waitFor('MTP past T', async () => ((await lnd.medianTimePast()) > T ? true : undefined))

      const deps = { wallet, arkServerUrl: PROXY, db }
      net.cutFinalize = true
      expect(await refundAtomicSend(deps, 's').then(() => 'refunded', (e: Error) => e.message)).toMatch(/502/)
      expect(await waitFor('spent', () => spentAt(`${coin.txid}:${coin.vout}`))).toBeTruthy()
      expect(repo.get('s')?.state).toBe('refund_wait')
      expect(await coinsOf(wallet)).toEqual([5_000])

      net.cutFinalize = false
      expect((await refundAtomicSend(deps, 's')).amount).toBe(1_000)
      expect(repo.get('s')?.state).toBe('refunded')
      await waitFor('whole again', async () => ((await coinsOf(wallet)).sort().join() === '1000,5000' ? true : undefined))
    } finally {
      await wallet.dispose()
    }
  }, 180_000)

  describe('arkswapd', () => {
    const knobs: SwapKnobs = { sendWindowSecs: 3_600, receiveWindowSecs: 30, payMarginSecs: 60, blockTimeSecs: 2, sendFeePercent: 0.5 }
    const log = createLogger('error')
    let store: SwapStore
    let signer: ArkSigner
    const float = async () => (await signer.ownVtxos()).reduce((n, v) => n + v.value, 0)
    beforeAll(async () => {
      store = SwapStore.open(join(mkdtempSync(join(tmpdir(), 'cut-arkswapd-')), 's.sqlite'))
      signer = new ArkSigner(randomBytes(32), PROXY)
      topUp((await signer.receiveAddress()).encode(), 1_000)
      await waitFor('the float', async () => ((await float()) === 1_000 ? true : undefined))
    }, 120_000)
    afterAll(() => store?.close())

    test('its refund of an unclaimed receive, cut off → finished by a later scan, then the payer is released', async () => {
      const receive = new ReceiveService({ store, signer, lnd, knobs, log, locks: new SwapLocks(), emit: () => {} })
      const scanner = new Scanner({ store, send: { resolveInflight: async () => undefined }, receive, medianTimePast: () => lnd.medianTimePast(), log })
      try {
        const hash = sha256(randomBytes(32).toString('hex'))
        const init = await receive.init({ scriptVersion: 2, amount: 21, paymentHash: hash, userPubkey: hex.encode(await SingleKey.fromPrivateKey(randomBytes(32)).xOnlyPublicKey()) })
        peerPays(init.invoice)
        await waitFor('funded', () => store.get(init.swapId)?.state === 'funded')
        const swap = store.get(init.swapId)!
        while (now() <= swap.refundLocktime + 2) await Bun.sleep(500)
        mine(12)
        await waitFor('MTP past T', async () => ((await lnd.medianTimePast()) > swap.refundLocktime ? true : undefined))

        net.cutFinalize = true
        await scanner.pass()
        expect(await waitFor('spent', () => spentAt(swap.fundingOutpoint!))).toBeTruthy()
        expect(store.get(init.swapId)?.state).toBe('funded')
        expect(await float()).toBe(0)

        net.cutFinalize = false
        await scanner.pass()
        await scanner.pass()
        expect(store.get(init.swapId)?.state).toBe('refunded')
        await waitFor('the float whole', async () => ((await float()) === 1_000 ? true : undefined))
        expect((await lnd.lookupInvoice(hash)).state).toBe('CANCELED')
      } finally {
        receive.close()
      }
    }, 180_000)

    test('its claim of a paid send, cut off → the resume scan finishes it', async () => {
      const send = new SendService({ store, signer, lnd, knobs: { ...knobs, blockTimeSecs: 30 }, log, locks: new SwapLocks(), emit: () => {} })
      const funder = new ArkSigner(randomBytes(32), ARKD!)
      topUp((await funder.receiveAddress()).encode(), 5_000)
      const coin = await waitFor('the funder', async () => (await funder.ownVtxos())[0])
      const inv = lncli('lnd-peer', 'addinvoice', '--amt', '1000')
      const init = await send.init({ scriptVersion: 2, invoice: inv.payment_request, userPubkey: hex.encode(await funder.xOnlyPublicKey()) })
      const V = 1_000 + init.feeSats
      const script = buildVhtlc({ version: 2, sender: await funder.xOnlyPublicKey(), receiver: hex.decode(init.boltzPubkey), server: await funder.serverXOnly(), paymentHash: hex.decode(inv.r_hash), timeouts: { refundLocktime: init.refundLocktime, ...init.vhtlc! } })
      const self = await funder.selfScript()
      const inputs: ArkTxInput[] = [{ txid: coin.txid, vout: coin.vout, value: coin.value, tapLeafScript: self.forfeit(), tapTree: self.encode() }]
      const op = await fundShared(inputs, [{ script: script.pkScript, amount: BigInt(V) }, { script: self.pkScript, amount: BigInt(5_000 - V) }], await funder.serverUnroll(), funder.identity, funder)
      const before = await float()

      net.cutFinalize = true
      const paid = await send.fund({ swapId: init.swapId, fundingOutpoint: `${op.txid}:${op.vout}` }).catch((e: Error) => e.message)
      expect(paid).toContain('paid, claim pending')
      expect(store.get(init.swapId)?.state).toBe('ln_inflight')
      expect(await spentAt(`${op.txid}:${op.vout}`)).toBeTruthy()
      expect(await float()).toBe(before)

      net.cutFinalize = false
      expect(await send.resolveInflight(init.swapId)).toBe('claimed')
      await waitFor('the claim on the float', async () => ((await float()) === before + V ? true : undefined))
    }, 180_000)
  })
})
