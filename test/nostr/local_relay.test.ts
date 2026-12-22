import { afterEach, describe, expect, test } from 'bun:test'
import { LOCAL_RELAY_URL } from '../../src/defaults'
import { tunnelledWebSocket } from '../../src/host/relay_tunnel'
import { localRelayAnswers } from '../../src/nostr/local_relay'

let server: ReturnType<typeof Bun.serve> | undefined
afterEach(() => server?.stop(true))

const answers = (url: string, timeoutMs?: number) => localRelayAnswers(WebSocket, url, timeoutMs)

/** A websocket server that answers a message with `replies(message)`. */
function relay(replies: (msg: unknown[]) => unknown[][]): string {
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: (req, srv) => (srv.upgrade(req, { data: undefined }) ? undefined : new Response('not a relay')),
    websocket: {
      message(ws, m) {
        for (const r of replies(JSON.parse(String(m)))) ws.send(JSON.stringify(r))
      },
    },
  })
  return `ws://127.0.0.1:${server.port}/`
}

describe('localRelayAnswers', () => {
  test('a relay that serves a subscription: yes, whether or not it has events', async () => {
    expect(await answers(relay(([, id]) => [['EOSE', id]]))).toBe(true)
    server!.stop(true)
    expect(await answers(relay(([, id]) => [['EVENT', id, {}], ['EOSE', id]]))).toBe(true)
  })

  test('nothing listening: no, at once', async () => {
    const url = relay(() => [])
    server!.stop(true)
    const t = Date.now()
    expect(await answers(url)).toBe(false)
    expect(Date.now() - t).toBeLessThan(500)
  })

  test('a relay that turns the subscription down or wants AUTH: no', async () => {
    expect(await answers(relay(([, id]) => [['CLOSED', id, 'auth-required: ']]))).toBe(false)
    server!.stop(true)
    expect(await answers(relay(() => [['AUTH', 'challenge']]), 100)).toBe(false)
  })

  test('AUTH offered but not required: yes', async () => {
    expect(await answers(relay(([, id]) => [['AUTH', 'challenge'], ['EOSE', id]]))).toBe(true)
  })

  test('something else on the port: no', async () => {
    server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('hello') })
    expect(await answers(`ws://127.0.0.1:${server.port}/`)).toBe(false)
    server.stop(true)
    expect(await answers(relay(() => []), 100)).toBe(false) // open, silent
  })
})

// The Android worker's class: the core keeps saying ws://127.0.0.1:4869.
test('tunnelledWebSocket: only the local relay goes through the tunnel', async () => {
  const tunnel = relay(([, id]) => [['EOSE', id]])
  const Tunnelled = tunnelledWebSocket(WebSocket, tunnel)
  expect(await localRelayAnswers(Tunnelled, LOCAL_RELAY_URL)).toBe(true)
  const other = new Tunnelled('ws://127.0.0.1:1/')
  other.onerror = () => {}
  expect(other.url).toBe('ws://127.0.0.1:1/')
  expect(Tunnelled.OPEN).toBe(WebSocket.OPEN) // nostr-tools reads the constants off the class
})
