import { afterEach, describe, expect, test } from 'bun:test'
import * as grpc from '@grpc/grpc-js'
import { derivePushWsUrl, startPushWs, type PushWs } from '../../src/atomic/push_ws'
import { createInfraHealth } from '../../src/infra_health'
import { startHttp } from '../../packages/arkswapd/http.ts'
import { LndError } from '../../packages/arkswapd/lnd/client.ts'
import { LndLiveness } from '../../packages/arkswapd/lnd/liveness.ts'
import { createLogger } from '../../packages/arkswapd/log.ts'
import { PushHub } from '../../packages/arkswapd/push.ts'
import { openTempDb } from '../helpers/db'

// arkswapd with a dead LND looks dead itself — to the bridge's own push client
// and Services panel, unchanged — while what an open swap needs keeps answering.

const REFUSED = new LndError('GetInfo', grpc.status.UNAVAILABLE, 'connect ECONNREFUSED 172.28.0.1:10009')
const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
})

const setup = () => {
  const lnd = { up: true }
  const lines: string[] = []
  const log = createLogger('info', (l) => lines.push(l))
  const push = new PushHub(() => undefined)
  const liveness = new LndLiveness({
    lnd: { getInfo: async () => (lnd.up ? ({} as never) : Promise.reject(REFUSED)) },
    log,
    onDown: () => push.closeAll(),
  })
  const server = startHttp({ http: { host: '127.0.0.1', port: 0 } } as never, log, {
    push,
    available: () => liveness.up,
    info: async () => ({ network: 'regtest', arkSignerPubkey: 'x' }),
    send: {
      init: async () => ({ swapId: 's' }),
      fees: () => ({ feePercent: 0.5 }),
      status: () => ({ state: 'ln_inflight' }),
      cancel: async () => ({ ok: true }),
      fund: async () => {
        throw REFUSED
      },
    } as never,
    receive: { init: async () => ({ swapId: 'r' }), status: () => ({ state: 'funded' }), settle: async () => ({ ok: true }) } as never,
  })
  cleanups.push(() => server.stop(true))
  const base = `http://127.0.0.1:${server.port}`
  const call = async (method: string, path: string) =>
    (await fetch(`${base}${path}`, { method, ...(method === 'POST' ? { body: '{}' } : {}) })).status
  return { lnd, lines, liveness, base, call }
}

const until = async (cond: () => boolean) => {
  for (let i = 0; i < 300 && !cond(); i++) await Bun.sleep(10)
  expect(cond()).toBe(true)
}

describe('arkswapd without LND', () => {
  test('refuses new business only: an existing swap is still served', async () => {
    const { lnd, liveness, call } = setup()
    const NEW: [string, string][] = [
      ['POST', '/v1/swap/send/init'],
      ['POST', '/v1/swap/receive/init'],
      ['GET', '/v1/swap/send/fees'],
    ]
    const EXISTING: [string, string][] = [
      ['GET', '/v1/swap/send/status'],
      ['GET', '/v1/swap/receive/status'],
      ['POST', '/v1/swap/send/cancel'],
      ['POST', '/v1/swap/receive/settle'],
      ['GET', '/v1/swap/info'],
      ['GET', '/healthz'],
    ]
    for (const [m, p] of NEW) expect(await call(m, p)).toBe(503) // not asked yet
    await liveness.check()
    for (const [m, p] of [...NEW, ...EXISTING]) expect(await call(m, p)).toBe(200)

    lnd.up = false
    await liveness.check()
    expect(await call('GET', '/v1/swap/send/fees')).toBe(200) // one miss is a blip
    await liveness.check()
    for (const [m, p] of NEW) expect(await call(m, p)).toBe(503)
    for (const [m, p] of EXISTING) expect(await call(m, p)).toBe(200)
  })

  test('a call that finds LND gone answers 503 and keeps the address to the log', async () => {
    const { base, lines } = setup()
    const res = await fetch(`${base}/v1/swap/send/fund`, { method: 'POST', body: '{}' })
    expect(res.status).toBe(503)
    expect(await res.text()).not.toContain('172.28')
    expect(lines.join('\n')).toContain('172.28.0.1:10009')
  })

  test("the bridge's panel goes down with LND and comes back with it", async () => {
    const { lnd, lines, liveness, base } = setup()
    await liveness.check()
    const infra = createInfraHealth()
    const tmp = openTempDb()
    cleanups.push(() => tmp.cleanup())
    const client: PushWs = startPushWs({
      url: derivePushWsUrl(base),
      db: tmp.db,
      onPoke: () => {},
      onState: (up) => infra.observe('lightning', up),
      log: () => {},
      reconnectDelayMs: 30,
    })
    cleanups.push(() => client.stop())
    const state = () => infra.snapshot().lightning.state
    await until(() => state() === 'up')

    lnd.up = false
    await liveness.check()
    await liveness.check()
    await until(() => state() === 'down')

    lnd.up = true
    await liveness.check()
    await until(() => state() === 'up')
    expect(lines.filter((l) => l.includes('lnd stopped answering'))).toHaveLength(1)
    expect(lines.filter((l) => l.includes('lnd answers'))).toHaveLength(2)
  })
})
