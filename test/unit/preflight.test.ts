import { afterEach, describe, expect, test } from 'bun:test'
import { RestOperatorProvider } from '@arkade-os/sdk'
import { postJson } from '../../src/atomic/http'
import { warmPreflights } from '../../src/preflight'

const realFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = realFetch
  delete (globalThis as { WorkerGlobalScope?: unknown }).WorkerGlobalScope
})
const headerNames = (init?: RequestInit) => [...new Headers(init?.headers).keys()].sort()

describe('warmPreflights', () => {
  test('nothing outside a browser engine', () => {
    const urls: string[] = []
    globalThis.fetch = (async (u: string) => urls.push(u)) as unknown as typeof fetch
    warmPreflights('http://ark', ['submit', 'finalize'])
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
    warmPreflights('http://ark', ['submit', 'finalize'])
    await Bun.sleep(1) // a failure stays here
    for (const [url, names] of real) expect(warmed.get(url)).toEqual(names)
    warmed.clear()
    warmPreflights('http://ark', ['finalize'])
    expect([...warmed.keys()]).toEqual(['http://ark/v1/tx/finalize'])
  })
  test('and arkswapd’s requests have none to warm: no header Chrome would ask about', async () => {
    let sent: RequestInit | undefined
    globalThis.fetch = (async (_u: string, init?: RequestInit) => {
      sent = init
      return Response.json({ ok: true })
    }) as unknown as typeof fetch
    await postJson('http://swap/v1/swap/send/fund', { a: 1 })
    expect(headerNames(sent)).toEqual([])
    expect(typeof sent!.body).toBe('string') // text/plain, the one type a cross-origin POST may carry unasked
  })
})
