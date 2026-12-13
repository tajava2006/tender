import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { createHash, randomBytes } from 'node:crypto'
import { hex } from '@scure/base'
import { schnorr } from '@noble/curves/secp256k1.js'
import { CSVMultisigTapscript, SingleKey } from '@arkade-os/sdk'
import { buildVhtlc, SwapDirection, type ScriptVersion } from 'arkswap-core'
import { SqliteAtomicSwapRepository } from '../../src/atomic'
import { driveAtomicReceive } from '../../src/atomic/receive'
import { openTempDb, type TempDb } from '../helpers/db'

// A receive's coin is looked up by the outpoint arkswapd names, which by
// itself says nothing about what the coin is locked to. The preimage must not
// leave for a claim on any script but the one the bridge built — a claim on
// another fails with the preimage already out (to arkd, in the submitted tx).

const ARKD = 'http://arkd.invalid'
const ARKSWAPD = 'http://arkswapd.invalid'
const key = (seed: number) => schnorr.getPublicKey(new Uint8Array(32).fill(seed))
const SERVER = key(13)
const PEER = key(11)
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

describe('driveAtomicReceive: the funded coin must be the swap script', () => {
  test('a coin on another script (here the older version) is never claimed', async () => {
    const user = SingleKey.fromPrivateKey(randomBytes(32))
    const userXOnly = await user.xOnlyPublicKey()
    const preimage = randomBytes(32)
    const H = createHash('sha256').update(preimage).digest()
    const refundLocktime = Math.floor(Date.now() / 1000) + 200_000
    const vhtlc = { claimDelaySecs: 86_528, refundDelaySecs: 110_080, refundNoReceiverDelaySecs: 110_080 }
    const scriptOf = (version: ScriptVersion) =>
      buildVhtlc({ sender: PEER, receiver: userXOnly, server: SERVER, paymentHash: H, timeouts: { refundLocktime, ...vhtlc }, version })
    const outpoint = { txid: 'aa'.repeat(32), vout: 0 }

    new SqliteAtomicSwapRepository(temp.db).create({
      id: 'r-other-script',
      direction: SwapDirection.Receive,
      paymentHash: hex.encode(H),
      state: 'invoice_issued',
      amount: 1_000,
      refundLocktime: 0,
      invoice: 'lnbc…',
      preimage: hex.encode(preimage),
      scriptVersion: 2,
    })

    const unexpected: string[] = []
    globalThis.fetch = (async (url: string | URL | Request) => {
      const u = String(url)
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
              amount: '1000',
              script: hex.encode(scriptOf(1).pkScript),
              createdAt: '0',
              expiresAt: String(refundLocktime + 1_000_000),
              isSpent: false,
              isSwept: false,
              isPreconfirmed: false,
              isUnrolled: false,
              commitmentTxids: [],
            },
          ],
          page: { current: 0, next: 0, total: 1 },
        })
      }
      unexpected.push(u)
      throw new Error(`unexpected fetch ${u}`)
    }) as unknown as typeof fetch

    const deps = { identity: user, arkServerUrl: ARKD, db: temp.db, arkswapdUrl: ARKSWAPD }
    expect(await driveAtomicReceive(deps, 'r-other-script')).toBe(false)
    expect(warnings.join('\n')).toContain("is not locked to the swap's script")
    expect(unexpected).toEqual([]) // no proof fetch, no claim submitted, no settle
    expect(new SqliteAtomicSwapRepository(temp.db).get('r-other-script')?.state).toBe('invoice_issued')
  })
})
