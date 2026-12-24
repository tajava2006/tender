import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { createHash, randomBytes } from 'node:crypto'
import { base64, hex } from '@scure/base'
import { schnorr } from '@noble/curves/secp256k1.js'
import { CSVMultisigTapscript, SingleKey, Transaction } from '@arkade-os/sdk'
import { buildVhtlc, policyFor, receiveClaimDeadline, receiveTimeouts, SwapDirection } from 'arkswap-core'
import { SqliteAtomicSwapRepository } from '../../src/atomic'
import { driveAtomicReceive } from '../../src/atomic/receive'
import { createOrRestartExitOp, setExitOpState } from '../../src/exit/ops'
import { openTempDb, type TempDb } from '../helpers/db'
import { FakeArkd } from '../helpers/fake_arkd'

// A VHTLC receive whose claim went out — the preimage with it — and hasn't
// landed (row 'funded'). From here on only the claim itself, finalized, or the
// exit engine's sweep ends it: not what arkswapd says about the swap, which it
// can say truthfully before our coin exists (F47) or falsely to stop us (R1).

const ARKD = 'http://arkd.invalid'
const ARKSWAPD = 'http://arkswapd.invalid'
const serverKey = SingleKey.fromPrivateKey(new Uint8Array(32).fill(13))
const SERVER = await serverKey.xOnlyPublicKey()
const PEER = schnorr.getPublicKey(new Uint8Array(32).fill(11))
const AMOUNT = 5_000
const OUTPOINT = { txid: 'ab'.repeat(32), vout: 0 }
const NOW = () => Math.floor(Date.now() / 1000)

const real = { fetch: globalThis.fetch, warn: console.warn, setTimeout: globalThis.setTimeout }
let temp: TempDb
beforeEach(() => {
  temp = openTempDb()
  console.warn = () => {}
  globalThis.setTimeout = ((fn: () => void, ms?: number) => real.setTimeout(fn, (ms ?? 0) / 1000)) as unknown as typeof setTimeout
})
afterEach(() => {
  globalThis.fetch = real.fetch
  globalThis.setTimeout = real.setTimeout
  console.warn = real.warn
  temp.cleanup()
})

/** A receive with its claim out; `tInSecs` = time left to T. */
async function claiming(tInSecs: number) {
  const user = SingleKey.fromPrivateKey(randomBytes(32))
  const preimage = randomBytes(32)
  const H = createHash('sha256').update(preimage).digest()
  const t = receiveTimeouts(policyFor(86_016, 'bitcoin'), NOW(), 600)
  const vhtlc = { claimDelaySecs: t.claimDelaySecs, refundDelaySecs: t.refundDelaySecs, refundNoReceiverDelaySecs: t.refundNoReceiverDelaySecs }
  const refundLocktime = NOW() + tInSecs
  const script = buildVhtlc({ sender: PEER, receiver: await user.xOnlyPublicKey(), server: SERVER, paymentHash: H, timeouts: { refundLocktime, ...vhtlc }, version: 2 })

  const repo = new SqliteAtomicSwapRepository(temp.db)
  repo.create({ id: 'r', direction: SwapDirection.Receive, paymentHash: hex.encode(H), state: 'invoice_issued', amount: AMOUNT, refundLocktime: 0, invoice: 'lnbc…', preimage: hex.encode(preimage), scriptVersion: 2 })
  repo.setScript('r', { refundLocktime, peerPubkey: hex.encode(PEER), vhtlc })
  repo.setFundingOutpoint('r', `${OUTPOINT.txid}:${OUTPOINT.vout}`)
  repo.transition('r', 'funded')

  const arkd = new FakeArkd(serverKey)
  const world = {
    arkd,
    /** arkswapd's word: a state, or 'silent' */
    says: 'funded',
    names: `${OUTPOINT.txid}:${OUTPOINT.vout}`,
    /** arkd stops answering anything but /v1/info */
    arkdHangs: false,
    /** the indexer reports the VHTLC spent by this, when our claim isn't it */
    spentBy: '',
    settleCalls: 0,
    exits: [] as [string, number][],
    repo,
    state: () => repo.get('r')?.state,
    drive: () =>
      driveAtomicReceive(
        { identity: user, arkServerUrl: ARKD, db: temp.db, arkswapdUrl: ARKSWAPD, startExit: (txid, vout) => (createOrRestartExitOp(temp.db, txid, vout), world.exits.push([txid, vout])) },
        'r',
      ).catch((e: Error) => e.message),
  }
  const coin = () => {
    const claim = [...arkd.held].find(([, h]) => h.stage !== 'refused')
    return {
      outpoint: OUTPOINT,
      amount: String(AMOUNT),
      script: hex.encode(script.pkScript),
      createdAt: '0',
      expiresAt: String(refundLocktime + 1_000_000),
      isSpent: !!claim || !!world.spentBy,
      spentBy: claim ? [...claim[1].checkpoints.keys()][0] : world.spentBy,
      arkTxid: claim?.[0] ?? '',
      isSwept: false,
      isPreconfirmed: true,
      isUnrolled: false,
      commitmentTxids: ['ef'.repeat(32)],
    }
  }
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  const answer = async (f: () => Promise<unknown>) => f().then((b) => json(b ?? {}), (e: Error) => json({ code: 3, message: e.message }, 400))
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url instanceof Request ? url.url : url)
    const body = init?.body ? JSON.parse(String(init.body)) : undefined
    if (u.startsWith(ARKSWAPD)) {
      if (world.says === 'silent') throw new Error('connection refused')
      if (u.includes('/receive/settle')) return world.settleCalls++, json({ settled: true })
      return json({ state: world.says, fundingOutpoint: world.names, boltzPubkey: hex.encode(PEER), refundLocktime, exitDelay: '86016', boltzScriptDelay: '86016', script: 'vhtlc', scriptVersion: 2, vhtlc })
    }
    if (u === `${ARKD}/v1/info`) {
      return json({ signerPubkey: hex.encode(SERVER), dust: '330', vtxoMinAmount: '1', unilateralExitDelay: '86016', checkpointTapscript: hex.encode(CSVMultisigTapscript.encode({ timelock: { type: 'blocks', value: 144n }, pubkeys: [SERVER] }).script), network: 'bitcoin' })
    }
    if (world.arkdHangs) return new Promise<Response>(() => {})
    if (u.endsWith('/v1/tx/submit')) return answer(() => arkd.ark.submitTx(body.signedArkTx, body.checkpointTxs))
    if (u.endsWith('/v1/tx/finalize')) return answer(() => arkd.ark.finalizeTx(body.arkTxid, body.finalCheckpointTxs))
    if (u.includes('/v1/indexer/virtualTxs')) return answer(() => arkd.indexer.getVirtualTxs([...arkd.held.values()].flatMap((h) => [h.arkTx, ...h.checkpoints.values()]).map((b) => Transaction.fromPSBT(base64.decode(b)).id).filter((id) => u.includes(id))))
    if (u.includes('/v1/indexer/vtxos')) return json({ vtxos: [coin()], page: { current: 0, next: 0, total: 1 } })
    throw new Error(`unexpected fetch ${u}`)
  }) as unknown as typeof fetch
  return { ...world, world, vhtlc, refundLocktime }
}
const HOUR = 3_600
/** T far enough that the on-chain deadline is `secs` away. */
const untilDeadline = (secs: number): number => {
  const t = receiveTimeouts(policyFor(86_016, 'bitcoin'), NOW(), 600)
  return -receiveClaimDeadline(policyFor(0, 'bitcoin'), 0, t.claimDelaySecs) + secs
}

describe('a claim cut off before it was finalized (F47)', () => {
  test('arkswapd has already settled from it → the receive settles only once the claim is finalized', async () => {
    const { world: w } = await claiming(untilDeadline(HOUR))
    w.arkd.dropFinalizes = 4
    expect(await w.drive()).toContain('connection reset')
    expect(w.state()).toBe('funded')

    w.says = 'settled' // read off the accepted claim: true, and our coin doesn't exist
    w.arkd.dropFinalizes = 4
    expect(await w.drive()).toContain('connection reset')
    expect(w.state()).toBe('funded')

    expect(await w.drive()).toBe(true)
    expect(w.state()).toBe('settled')
    expect([...w.arkd.held.values()].map((h) => h.stage)).toEqual(['finalized'])
    expect(w.settleCalls).toBe(0) // it has the preimage
    expect(w.exits).toEqual([])
  })

  test('back only past the deadline, or past T: still finished offchain, nothing unrolled', async () => {
    for (const left of [untilDeadline(-HOUR), -HOUR]) {
      temp.cleanup()
      temp = openTempDb()
      const { world: w } = await claiming(left)
      w.arkd.dropFinalizes = 4
      const { arkd } = w
      // the claim an earlier life of the app got accepted
      w.says = 'settled'
      const stop = w.exits.length
      const first = await w.drive()
      expect(first).toBe(false) // finalize still cut: the on-chain claim takes over
      expect(w.exits.length - stop).toBe(left > 0 ? 1 : 0) // past T the coin reads as spent: no unroll
      temp.db.query('DELETE FROM exit_ops').run()
      expect(await w.drive()).toBe(true)
      expect(w.state()).toBe('settled')
      expect([...arkd.held.values()][0]!.stage).toBe('finalized')
    }
  })
})

describe('the operator tries to call the claim off (R1)', () => {
  const REFUSED = new Error('no')
  for (const says of ['settled', 'refunded', 'refund_wait', 'invoice_issued', 'silent']) {
    test(`our claim refused, arkswapd says ${says} → keeps trying, and on chain at the deadline`, async () => {
      const early = await claiming(untilDeadline(HOUR))
      early.world.arkd.refuse = REFUSED
      early.world.says = says
      expect(typeof (await early.world.drive())).toBe('string') // threw: retried next pass
      expect(early.world.state()).toBe('funded')
      expect(early.world.exits).toEqual([])

      temp.cleanup()
      temp = openTempDb()
      const { world: w } = await claiming(untilDeadline(-60))
      w.arkd.refuse = REFUSED
      w.says = says
      expect(await w.drive()).toBe(false)
      expect(w.exits).toEqual([[OUTPOINT.txid, OUTPOINT.vout]])
      expect(w.state()).toBe('funded')
      // the engine has it now; its sweep, then arkswapd's settle, close the row
      expect(await w.drive()).toBe(false)
      expect(w.exits.length).toBe(1)
      setExitOpState(temp.db, OUTPOINT.txid, OUTPOINT.vout, 'swept', { sweepTxid: 'ee'.repeat(32) })
      expect(await w.drive()).toBe(false)
      expect(w.state()).toBe('claimed')
      w.says = 'settled'
      expect(await w.drive()).toBe(true)
      expect(w.state()).toBe('settled')
    })
  }

  test('arkd goes quiet instead of refusing → on chain at the deadline all the same', async () => {
    const { world: w } = await claiming(untilDeadline(-60))
    w.arkdHangs = true
    expect(await w.drive()).toBe(false)
    expect(w.exits).toEqual([[OUTPOINT.txid, OUTPOINT.vout]])
  })

  test('arkswapd names another coin once the preimage is out → our claim stays on the one we checked', async () => {
    const { world: w } = await claiming(untilDeadline(HOUR))
    w.names = `${'99'.repeat(32)}:1`
    expect(await w.drive()).toBe(true)
    const [held] = [...w.arkd.held.values()]
    const [checkpoint] = [...held!.checkpoints.values()]
    expect(hex.encode(Transaction.fromPSBT(base64.decode(checkpoint!)).getInput(0).txid!)).toBe(OUTPOINT.txid)
  })
})

describe('past T', () => {
  test('refunded is believed: arkswapd could take the coin back by then', async () => {
    const { world: w } = await claiming(-HOUR)
    w.says = 'refunded'
    expect(await w.drive()).toBe(false)
    expect(w.state()).toBe('refunded')
    expect(w.exits).toEqual([])
  })

  test('nobody to ask, but the coin is gone → no unroll; the coin still there → on chain', async () => {
    const gone = (await claiming(-HOUR)).world
    gone.says = 'silent'
    gone.spentBy = 'dd'.repeat(32)
    expect(await gone.drive()).toBe(false)
    expect(gone.exits).toEqual([])
    gone.spentBy = ''
    expect(await gone.drive()).toBe(false)
    expect(gone.exits.length).toBe(1)
  })
})
