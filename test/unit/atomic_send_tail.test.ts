import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { createHash, randomBytes } from 'node:crypto'
import { base64, hex } from '@scure/base'
import { schnorr } from '@noble/curves/secp256k1.js'
import { CachingOperatorProvider, CSVMultisigTapscript, RestOperatorProvider, Transaction } from '@arkade-os/sdk'
import { buildVhtlc, policyFor, sendTimeouts } from 'arkswap-core'
import { SqliteAtomicSwapRepository } from '../../src/atomic'
import { atomicSend, inflightSends } from '../../src/atomic/send'
import { getVaultVtxo } from '../../src/exit/vault'
import { openTempDb, type TempDb } from '../helpers/db'
import { invoiceWithHash } from '../helpers/mocks'

// A send's answer is the preimage. What follows it — the F4 spent check, the
// terminal 'claimed', the vault release — must not stand in front of that
// answer, and the vault capture must not stand in front of the hand-off to
// arkswapd; from a phone each of those is a round trip through the operator's
// tunnel. Both still run, in order: the swap stays registered (F19) until
// they are done, and nothing releases the vault row before the capture wrote it.

const ARKD = 'http://arkd.invalid'
const ARKSWAPD = 'http://arkswapd.invalid'
const key = (seed: number) => schnorr.getPublicKey(new Uint8Array(32).fill(seed))
const SERVER = key(13)
const PEER = key(11)
const USER = key(9)
const A = 5_000
const FEE = 25
const realFetch = globalThis.fetch
const realWarn = console.warn
let temp: TempDb
let warnings: string[]
beforeEach(() => {
  temp = openTempDb()
  warnings = []
  console.warn = (...a: unknown[]) => void warnings.push(a.join(' '))
})
afterEach(() => {
  globalThis.fetch = realFetch
  console.warn = realWarn
  temp.cleanup()
})

function gate() {
  let open!: () => void
  const opened = new Promise<void>((r) => (open = r))
  return { opened, open }
}

async function until(what: string, ok: () => boolean, ms = 3_000): Promise<void> {
  const t0 = Date.now()
  while (!ok()) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`)
    await Bun.sleep(5)
  }
}

/** A dust+ send against stubbed arkd + arkswapd; the vault chain read and the F4 read wait on gates. */
function rig(fundReply: (preimage: string) => { status: number; body: unknown }) {
  const preimage = randomBytes(32)
  const H = createHash('sha256').update(preimage).digest()
  const now = Math.floor(Date.now() / 1000)
  // The terms arkswapd offers on mainnet, so the offer checks pass.
  const t = sendTimeouts(policyFor(86_016, 'bitcoin'), { nowSecs: now, windowSecs: 72 * 3600, payMarginSecs: 600, blockTimeSecs: 600 })
  const vhtlc = { claimDelaySecs: t.claimDelaySecs, refundDelaySecs: t.refundDelaySecs, refundNoReceiverDelaySecs: t.refundNoReceiverDelaySecs }
  const script = buildVhtlc({ sender: USER, receiver: PEER, server: SERVER, paymentHash: H, timeouts: { refundLocktime: t.refundLocktime, ...vhtlc }, version: 2 })

  // The funding tx: the shared coin is its output 0.
  const commitment = hex.encode(randomBytes(32))
  const made = new Transaction()
  made.addInput({ txid: commitment, index: 0 })
  made.addOutput({ script: script.pkScript, amount: BigInt(A + FEE) })
  const funding = made.id

  const chain = gate()
  const confirm = gate()
  const seen = { fund: false, fundBeforeChain: false, chainAsked: false, chainAnswered: false, confirmAsked: false }
  const unexpected: string[] = []

  const coin = (spent: boolean) => ({
    outpoint: { txid: funding, vout: 0 },
    amount: String(A + FEE),
    script: hex.encode(script.pkScript),
    createdAt: '0',
    expiresAt: String(now + 60 * 86_400),
    isSpent: spent,
    spentBy: spent ? hex.encode(randomBytes(32)) : '',
    isSwept: false,
    isPreconfirmed: true,
    isUnrolled: false,
    commitmentTxids: [commitment],
  })

  globalThis.fetch = (async (url: string | URL | Request) => {
    const u = String(url instanceof Request ? url.url : url)
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
    if (u.startsWith(`${ARKD}/v1/info`)) {
      return json({
        signerPubkey: hex.encode(SERVER),
        dust: '330',
        vtxoMinAmount: '1',
        unilateralExitDelay: '86016',
        checkpointTapscript: hex.encode(CSVMultisigTapscript.encode({ timelock: { type: 'blocks', value: 144n }, pubkeys: [SERVER] }).script),
        network: 'bitcoin',
      })
    }
    if (u === `${ARKSWAPD}/v1/swap/send/init`) {
      return json({
        swapId: 'tail',
        boltzPubkey: hex.encode(PEER),
        refundLocktime: t.refundLocktime,
        exitDelay: '86016',
        boltzScriptDelay: '86016',
        feeSats: FEE,
        dust: 330,
        vtxoMin: 1,
        script: 'vhtlc',
        scriptVersion: 2,
        vhtlc,
      })
    }
    if (u.startsWith(`${ARKD}/v1/indexer/vtxos?`) && u.includes('outpoints=')) {
      // the F4 read: arkswapd's claim spent the shared coin
      seen.confirmAsked = true
      await confirm.opened
      return json({ vtxos: [coin(true)], page: { current: 0, next: 0, total: 1 } })
    }
    if (u.startsWith(`${ARKD}/v1/indexer/vtxos?`) && u.includes('scripts=')) {
      return json({ vtxos: [coin(false)], page: { current: 0, next: 0, total: 1 } })
    }
    if (u.startsWith(`${ARKD}/v1/indexer/vtxo/${funding}/0/chain`)) {
      seen.chainAsked = true
      await chain.opened
      seen.chainAnswered = true
      return json({
        chain: [
          { txid: funding, expiresAt: '0', type: 'INDEXER_CHAINED_TX_TYPE_ARK', spends: [`${commitment}:0`] },
          { txid: commitment, expiresAt: '0', type: 'INDEXER_CHAINED_TX_TYPE_COMMITMENT', spends: [] },
        ],
      })
    }
    if (u.startsWith(`${ARKD}/v1/indexer/virtualTxs`)) {
      return json({ txs: [base64.encode(made.toPSBT())] })
    }
    if (u === `${ARKSWAPD}/v1/swap/send/fund`) {
      seen.fund = true
      seen.fundBeforeChain = !seen.chainAnswered
      const reply = fundReply(hex.encode(preimage))
      return json(reply.body, reply.status)
    }
    unexpected.push(u)
    throw new Error(`unexpected fetch ${u}`)
  }) as unknown as typeof fetch

  const wallet = {
    arkProvider: new CachingOperatorProvider(new RestOperatorProvider(ARKD)),
    identity: { xOnlyPublicKey: async () => USER },
    getSpendableVtxos: async () => [
      {
        txid: 'cc'.repeat(32),
        vout: 0,
        value: 20_000,
        createdAt: new Date(),
        expiresAt: new Date((now + 60 * 86_400) * 1000),
        isSpent: false,
        isSwept: false,
        isUnrolled: false,
        isPreconfirmed: false,
      },
    ],
    send: async () => funding,
  }
  const run = () =>
    atomicSend(
      { wallet: wallet as never, arkServerUrl: ARKD, db: temp.db, arkswapdUrl: ARKSWAPD },
      invoiceWithHash(hex.encode(H)),
      A,
    )
  return { run, preimage: hex.encode(preimage), funding, chain, confirm, seen, unexpected }
}

describe('atomicSend: what runs behind the answer', () => {
  test('the preimage comes back before the F4 check; claimed and the vault release follow, the release after the capture', async () => {
    const r = rig((preimage) => ({ status: 200, body: { status: 'claimed', preimage } }))
    const repo = new SqliteAtomicSwapRepository(temp.db)

    const res = await r.run()
    // Answered while the vault chain read is still held: the hand-off did not wait for it.
    expect(res.preimage).toBe(r.preimage)
    expect(res.amount).toBe(A + FEE)
    expect(r.seen.fund).toBe(true)
    expect(r.seen.fundBeforeChain).toBe(true)
    // Nothing booked yet, and the reconciler is kept off the row.
    expect(repo.get('tail')).toMatchObject({ state: 'ln_inflight', preimage: r.preimage })
    expect(inflightSends.has('tail')).toBe(true)
    await until('the vault chain read', () => r.seen.chainAsked)
    expect(r.seen.confirmAsked).toBe(false) // the F4 check waits for the capture

    r.chain.open()
    await until('the F4 read', () => r.seen.confirmAsked)
    expect(getVaultVtxo(temp.db, r.funding, 0)).not.toBeNull() // captured
    expect(repo.get('tail')?.state).toBe('ln_inflight')
    expect(inflightSends.has('tail')).toBe(true)

    r.confirm.open()
    await until('the swap released', () => !inflightSends.has('tail'))
    expect(repo.get('tail')?.state).toBe('claimed')
    expect(getVaultVtxo(temp.db, r.funding, 0)).toBeNull() // released, after the capture wrote it
    expect(r.unexpected).toEqual([])
    expect(warnings.join('\n')).toBe('')
  })

  test('a hand-off with no answer (503) keeps the swap registered until the capture it started is done', async () => {
    const r = rig(() => ({ status: 503, body: { error: 'LN payment outcome unknown' } }))
    const err = await r.run().catch((e: Error) => e.message)
    expect(err).toContain('503')
    expect(new SqliteAtomicSwapRepository(temp.db).get('tail')?.state).toBe('ln_inflight')
    expect(inflightSends.has('tail')).toBe(true) // a reconcile pass can't release a vault row not written yet

    r.chain.open()
    await until('the swap released', () => !inflightSends.has('tail'))
    expect(getVaultVtxo(temp.db, r.funding, 0)).not.toBeNull() // the row the reconciler will own
    expect(r.unexpected).toEqual([])
  })
})
