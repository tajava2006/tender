import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { createHash, randomBytes } from 'node:crypto'
import { base64, hex } from '@scure/base'
import { schnorr } from '@noble/curves/secp256k1.js'
import { CSVMultisigTapscript, SingleKey, Transaction } from '@arkade-os/sdk'
import { buildVhtlc, policyFor, receiveTimeouts, SwapDirection, type ScriptVersion } from 'arkswap-core'
import { SqliteAtomicSwapRepository } from '../../src/atomic'
import { driveAtomicReceive } from '../../src/atomic/receive'
import { openTempDb, type TempDb } from '../helpers/db'

// A receive's coin is looked up by the outpoint arkswapd names, which by
// itself says nothing about what the coin is locked to. The preimage must not
// leave for a claim on any script but the one the bridge built — a claim on
// another fails with the preimage already out (to arkd, in the submitted tx).
// And what the indexer says about the coin is arkd's word: arkd and arkswapd
// are one operator, so the check that counts is the vault's copy of the tx
// that made the coin, bound to its txid (F45).

const ARKD = 'http://arkd.invalid'
const ARKSWAPD = 'http://arkswapd.invalid'
const key = (seed: number) => schnorr.getPublicKey(new Uint8Array(32).fill(seed))
const SERVER = key(13)
const PEER = key(11)
const AMOUNT = 1_000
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

interface Case {
  /** the script version the indexer reports the coin on */
  indexerSays: ScriptVersion
  /** what the tx that made the coin really pays — absent: the indexer doesn't serve it */
  txPays?: { version: ScriptVersion; amount: number }
  /** the chain names the commitment the coin's tx spends but leaves it out */
  chainBroken?: boolean
}

/** One receive pass against a stubbed arkd + arkswapd; every other request is recorded and fails. */
async function drive(c: Case) {
  const user = SingleKey.fromPrivateKey(randomBytes(32))
  const userXOnly = await user.xOnlyPublicKey()
  const preimage = randomBytes(32)
  const H = createHash('sha256').update(preimage).digest()
  // The terms arkswapd offers on mainnet, so the timing checks pass and the
  // only thing in question is the coin.
  const t = receiveTimeouts(policyFor(86_016, 'bitcoin'), Math.floor(Date.now() / 1000), 600)
  const refundLocktime = t.refundLocktime
  const vhtlc = { claimDelaySecs: t.claimDelaySecs, refundDelaySecs: t.refundDelaySecs, refundNoReceiverDelaySecs: t.refundNoReceiverDelaySecs }
  const scriptOf = (version: ScriptVersion) =>
    buildVhtlc({ sender: PEER, receiver: userXOnly, server: SERVER, paymentHash: H, timeouts: { refundLocktime, ...vhtlc }, version })

  // The tx that made the coin: one input from a commitment, the coin as output 0.
  const commitment = hex.encode(randomBytes(32))
  const made = new Transaction()
  made.addInput({ txid: commitment, index: 0 })
  made.addOutput({ script: scriptOf(c.txPays?.version ?? 2).pkScript, amount: BigInt(c.txPays?.amount ?? AMOUNT) })
  const outpoint = { txid: made.id, vout: 0 }

  const repo = new SqliteAtomicSwapRepository(temp.db)
  repo.create({
    id: 'r',
    direction: SwapDirection.Receive,
    paymentHash: hex.encode(H),
    state: 'invoice_issued',
    amount: AMOUNT,
    refundLocktime: 0,
    invoice: 'lnbc…',
    preimage: hex.encode(preimage),
    scriptVersion: 2,
  })

  const unexpected: string[] = []
  globalThis.fetch = (async (url: string | URL | Request) => {
    const u = String(url instanceof Request ? url.url : url)
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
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
    if (u.startsWith(`${ARKSWAPD}/v1/swap/receive/status`)) {
      return json({
        state: 'funded',
        fundingOutpoint: `${outpoint.txid}:${outpoint.vout}`,
        boltzPubkey: hex.encode(PEER),
        refundLocktime,
        exitDelay: '86016',
        boltzScriptDelay: '86016',
        script: 'vhtlc',
        scriptVersion: 2,
        vhtlc,
      })
    }
    if (u.startsWith(`${ARKD}/v1/indexer/vtxos`)) {
      return json({
        vtxos: [
          {
            outpoint,
            amount: String(AMOUNT),
            script: hex.encode(scriptOf(c.indexerSays).pkScript),
            createdAt: '0',
            expiresAt: String(refundLocktime + 1_000_000),
            isSpent: false,
            isSwept: false,
            isPreconfirmed: true,
            isUnrolled: false,
            commitmentTxids: [commitment],
          },
        ],
        page: { current: 0, next: 0, total: 1 },
      })
    }
    if (u.startsWith(`${ARKD}/v1/indexer/vtxo/${outpoint.txid}/0/chain`)) {
      return json({
        chain: [
          { txid: outpoint.txid, expiresAt: '0', type: 'INDEXER_CHAINED_TX_TYPE_ARK', spends: [`${commitment}:0`] },
          ...(c.chainBroken ? [] : [{ txid: commitment, expiresAt: '0', type: 'INDEXER_CHAINED_TX_TYPE_COMMITMENT', spends: [] }]),
        ],
      })
    }
    if (u.startsWith(`${ARKD}/v1/indexer/virtualTxs`)) {
      return json({ txs: c.txPays ? [base64.encode(made.toPSBT())] : [] })
    }
    unexpected.push(u)
    throw new Error(`unexpected fetch ${u}`)
  }) as unknown as typeof fetch

  const deps = { identity: user, arkServerUrl: ARKD, db: temp.db, arkswapdUrl: ARKSWAPD }
  const result = await driveAtomicReceive(deps, 'r').catch((e: unknown) => e)
  return { result, unexpected, state: repo.get('r')?.state, warned: warnings.join('\n') }
}

describe('driveAtomicReceive: the funded coin must be the swap script', () => {
  test('a coin the indexer reports on another script (here the older version) is never claimed', async () => {
    const r = await drive({ indexerSays: 1, txPays: { version: 1, amount: AMOUNT } })
    expect(r.result).toBe(false)
    expect(r.warned).toContain("is not locked to the swap's script")
    expect(r.unexpected).toEqual([]) // no claim submitted, no settle
    expect(r.state).toBe('invoice_issued')
  })

  test('the indexer vouching for the coin is not enough: the tx that made it pays another script', async () => {
    const r = await drive({ indexerSays: 2, txPays: { version: 1, amount: AMOUNT } })
    expect(r.result).toBe(false)
    expect(r.warned).toContain("is not on the swap's script in the tx that made it")
    expect(r.unexpected).toEqual([])
    expect(r.state).toBe('invoice_issued')
  })

  test('the tx that made the coin holds less than the indexer reports', async () => {
    const r = await drive({ indexerSays: 2, txPays: { version: 2, amount: AMOUNT - 1 } })
    expect(r.result).toBe(false)
    expect(r.warned).toContain(`holds ${AMOUNT - 1} sats in the tx that made it, not the ${AMOUNT} reported`)
    expect(r.unexpected).toEqual([])
    expect(r.state).toBe('invoice_issued')
  })

  test('no copy of the tx that made the coin, no claim', async () => {
    const r = await drive({ indexerSays: 2 })
    expect(r.result).toBe(false)
    expect(r.warned).toContain('the vault has no copy of')
    expect(r.unexpected).toEqual([])
    expect(r.state).toBe('invoice_issued')
  })

  test('the coin is ours, but its exit proofs are not all in the vault: no claim yet', async () => {
    const r = await drive({ indexerSays: 2, txPays: { version: 2, amount: AMOUNT }, chainBroken: true })
    expect(r.result).toBe(false)
    expect(r.warned).toContain("exit proofs aren't all in the vault yet")
    expect(r.unexpected).toEqual([])
    expect(r.state).toBe('invoice_issued')
  })

  test('control: the coin really on the swap script gets past every check to the claim', async () => {
    const r = await drive({ indexerSays: 2, txPays: { version: 2, amount: AMOUNT } })
    expect(r.warned).not.toContain('not claiming')
    expect(r.state).toBe('funded')
    // The stub serves no claim submission: reaching it is the point.
    expect(r.unexpected[0]).toStartWith(`${ARKD}/v1/tx/submit`)
  })
})
