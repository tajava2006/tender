import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { hex } from '@scure/base'
import { schnorr } from '@noble/curves/secp256k1.js'
import { CachingOperatorProvider, CSVMultisigTapscript, RestOperatorProvider } from '@arkade-os/sdk'
import { atomicSend } from '../../src/atomic/send'
import { openTempDb, type TempDb } from '../helpers/db'
import { invoiceWithHash } from '../helpers/mocks'

// The wallet's provider keeps the server's info for a minute (src/wallet.ts).
// What makes that safe with money: the spend goes out under the digest of the
// info it was built from, and a server whose settings have moved refuses it.

const ARKD = 'http://arkd.test'
const ARKSWAPD = 'http://arkswapd.test'
const key = (n: number) => schnorr.getPublicKey(new Uint8Array(32).fill(n))

const realFetch = globalThis.fetch
let temp: TempDb
beforeEach(() => {
  temp = openTempDb()
})
afterEach(() => {
  globalThis.fetch = realFetch
  temp.cleanup()
})

/** arkd as far as its digest guard goes, with settings that can move. */
function fakeArkd() {
  const s = { digest: 'epoch-1', infoReads: 0, submitted: [] as (string | null)[], inits: 0 }
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url)
    if (u === `${ARKD}/v1/info`) {
      s.infoReads++
      return json({
        digest: s.digest,
        signerPubkey: hex.encode(key(13)),
        dust: '330',
        vtxoMinAmount: '1',
        unilateralExitDelay: '86016',
        checkpointTapscript: hex.encode(CSVMultisigTapscript.encode({ timelock: { type: 'seconds', value: 86016n }, pubkeys: [key(13)] }).script),
        network: 'bitcoin',
      })
    }
    if (u === `${ARKD}/v1/tx/submit`) {
      const sent = new Headers(init?.headers).get('x-digest')
      s.submitted.push(sent)
      if (sent !== s.digest) return json({ code: 9, message: 'DIGEST_MISMATCH (48): invalid digest header', details: [] }, 400)
      return json({ arkTxid: 'aa'.repeat(32), finalArkTx: 'tx', signedCheckpointTxs: [] })
    }
    if (u === `${ARKSWAPD}/v1/swap/send/init`) {
      s.inits++
      return json({ error: 'stop here' }, 503)
    }
    throw new Error(`unexpected fetch ${u}`)
  }) as unknown as typeof fetch
  return s
}

const walletProvider = () => new CachingOperatorProvider(new RestOperatorProvider(ARKD))

describe('the kept server info', () => {
  test('a send reads it from the wallet’s provider: two sends in a row ask the server once', async () => {
    const arkd = fakeArkd()
    const wallet = {
      arkProvider: walletProvider(),
      identity: { xOnlyPublicKey: async () => key(9) },
      getSpendableVtxos: async () => [],
    }
    for (const hash of ['ab', 'cd']) {
      await atomicSend(
        { wallet: wallet as never, arkServerUrl: ARKD, db: temp.db, arkswapdUrl: ARKSWAPD },
        invoiceWithHash(hash.repeat(32)),
        21,
      ).catch(() => {})
    }
    expect(arkd.inits).toBe(2)
    expect(arkd.infoReads).toBe(1)
  })

  test('a spend built from kept info goes out under that info’s digest', async () => {
    const arkd = fakeArkd()
    const provider = walletProvider()
    await provider.getInfo()
    await provider.getInfo()
    await provider.submitTx('tx', [])
    expect(arkd.infoReads).toBe(1)
    expect(arkd.submitted).toEqual(['epoch-1'])
  })

  test('settings moved while it was kept: the spend is refused, not retried, and the next one has the new info', async () => {
    const arkd = fakeArkd()
    const provider = walletProvider()
    await provider.getInfo()
    arkd.digest = 'epoch-2'
    expect((await provider.getInfo()).digest).toBe('epoch-1') // kept, and wrong by now

    const err = await provider.submitTx('tx', []).then(
      () => null,
      (e: Error) => e,
    )
    expect(err?.name).toBe('DigestMismatchError')
    expect(arkd.submitted).toEqual(['epoch-1'])

    expect((await provider.getInfo()).digest).toBe('epoch-2')
    expect(arkd.infoReads).toBe(2) // the refresh the refusal made, no other
    await provider.submitTx('tx', [])
    expect(arkd.submitted).toEqual(['epoch-1', 'epoch-2'])
  })
})
