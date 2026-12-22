import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { hex } from '@scure/base'
import { schnorr } from '@noble/curves/secp256k1.js'
import { CachingOperatorProvider, CSVMultisigTapscript, RestOperatorProvider } from '@arkade-os/sdk'
import { SqliteAtomicSwapRepository } from '../../src/atomic'
import { atomicSend } from '../../src/atomic/send'
import { openTempDb, type TempDb } from '../helpers/db'
import { invoiceWithHash } from '../helpers/mocks'

// The wallet builds the swap script itself, on its own ScriptVersion. An
// arkswapd that predates versions ignores the field and builds the older
// script; funding ours would lock the coins where it never looks. So the
// echo is checked before a coin is touched.

const ARKD = 'http://arkd.invalid'
const ARKSWAPD = 'http://arkswapd.invalid'
const key = (seed: number) => schnorr.getPublicKey(new Uint8Array(32).fill(seed))
const realFetch = globalThis.fetch
let temp: TempDb
beforeEach(() => {
  temp = openTempDb()
})
afterEach(() => {
  globalThis.fetch = realFetch
  temp.cleanup()
})

function stub(initReply: Record<string, unknown>): Record<string, unknown>[] {
  const bodies: Record<string, unknown>[] = []
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url)
    if (u.startsWith(`${ARKD}/v1/info`)) {
      return new Response(
        JSON.stringify({
          signerPubkey: hex.encode(key(13)),
          dust: '330',
          vtxoMinAmount: '1',
          unilateralExitDelay: '86016',
          checkpointTapscript: hex.encode(CSVMultisigTapscript.encode({ timelock: { type: 'blocks', value: 144n }, pubkeys: [key(13)] }).script),
          network: 'bitcoin',
        }),
        { status: 200 },
      )
    }
    if (u === `${ARKSWAPD}/v1/swap/send/init`) {
      bodies.push(JSON.parse(String(init?.body)))
      return new Response(JSON.stringify(initReply), { status: 201, headers: { 'content-type': 'application/json' } })
    }
    throw new Error(`unexpected fetch ${u}`)
  }) as unknown as typeof fetch
  return bodies
}

const offer = {
  swapId: 'old-arkswapd',
  boltzPubkey: hex.encode(key(11)),
  refundLocktime: Math.floor(Date.now() / 1000) + 300_000,
  exitDelay: '86016',
  feeSats: 0,
  dust: 330,
  vtxoMin: 1,
  script: 'atomic4',
}

describe('atomicSend: the script version', () => {
  test('asks for the current version, and refuses an arkswapd that does not answer with it — nothing funded, no row', async () => {
    for (const scriptVersion of [undefined, 1]) {
      const bodies = stub({ ...offer, ...(scriptVersion ? { scriptVersion } : {}) })
      let funded = false
      const wallet = {
        arkProvider: new CachingOperatorProvider(new RestOperatorProvider(ARKD)),
        identity: { xOnlyPublicKey: async () => key(9) },
        // read beside init — a read, not a commitment; the refusal still comes before send
        getSpendableVtxos: async () => [],
        send: async () => {
          funded = true
          return 'x'
        },
      }
      const err = await atomicSend(
        { wallet: wallet as never, arkServerUrl: ARKD, db: temp.db, arkswapdUrl: ARKSWAPD },
        invoiceWithHash('ab'.repeat(32)),
        21,
      ).catch((e: Error) => e.message)
      expect(bodies[0]).toMatchObject({ scriptVersion: 2 })
      expect(err).toContain('swap script version 1, this wallet 2')
      expect(funded).toBe(false)
      expect(new SqliteAtomicSwapRepository(temp.db).get('old-arkswapd')).toBeUndefined()
    }
  })
})
