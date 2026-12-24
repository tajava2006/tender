import { afterEach, describe, expect, test } from 'bun:test'
import { RestOperatorProvider } from '@arkade-os/sdk'
import { warmPaymentPreflights } from '../../src/preflight'

const realFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = realFetch
  delete (globalThis as { WorkerGlobalScope?: unknown }).WorkerGlobalScope
})
const headerNames = (init?: RequestInit) => [...new Headers(init?.headers).keys()].sort()

describe('warmPaymentPreflights', () => {
  test('nothing outside a browser engine', () => {
    const urls: string[] = []
    globalThis.fetch = (async (u: string) => urls.push(u)) as unknown as typeof fetch
    warmPaymentPreflights('http://ark', 'http://swap')
    expect(urls).toEqual([])
  })

  test('asks with every header the SDK really sends, or the cached answer would not cover the POST', async () => {
    const real = new Map<string, string[]>()
    globalThis.fetch = (async (u: string, init?: RequestInit) => {
      real.set(u, headerNames(init))
      if (u.endsWith('/info')) return Response.json({ digest: 'd', dust: '330', signerPubkey: '02' + 'aa'.repeat(32), fees: {} })
      return Response.json({ arkTxid: 'x', finalArkTx: 'y', signedCheckpointTxs: [] })
    }) as unknown as typeof fetch
    const provider = new RestOperatorProvider('http://ark')
    await provider.getInfo()
    await provider.submitTx('tx', [])
    await provider.finalizeTx('x', [])
    real.delete('http://ark/v1/info')
    expect(real.size).toBe(2)

    ;(globalThis as { WorkerGlobalScope?: unknown }).WorkerGlobalScope = class {}
    const warmed = new Map<string, string[]>()
    globalThis.fetch = (async (u: string, init?: RequestInit) => {
      expect(init?.method).toBeUndefined()
      warmed.set(u, headerNames(init))
      throw new Error('offline')
    }) as unknown as typeof fetch
    warmPaymentPreflights('http://ark', 'http://swap')
    await Bun.sleep(1) // a failure stays here
    for (const [url, names] of real) expect(warmed.get(url)).toEqual(names)
    expect(warmed.get('http://swap/v1/swap/send/fund')).toEqual(['content-type'])
  })
})
