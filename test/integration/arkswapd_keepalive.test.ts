import { connect } from 'node:net'
import { afterEach, expect, test } from 'bun:test'
import { startHttp } from '../../packages/arkswapd/http.ts'
import { createLogger } from '../../packages/arkswapd/log.ts'

let server: ReturnType<typeof startHttp> | undefined
afterEach(() => server?.stop(true))

// nginx keeps its connections through the tunnel open between requests. Bun
// hangs up on an idle one after 10 s unless told not to (seen at ~12 s), and a
// POST that nginx puts on a connection just then is a 502.
test('a connection idle past Bun’s default still takes the next request', async () => {
  server = startHttp({ http: { host: '127.0.0.1', port: 0 } } as never, createLogger('error', () => {}), {
    info: async () => ({ network: 'regtest', arkSignerPubkey: '02' + '5a'.repeat(32) }),
  })
  const socket = connect(server.port!, '127.0.0.1')
  let answers = 0
  let closed = false
  socket.on('data', (d) => (answers += d.toString().split('HTTP/1.1 200').length - 1))
  socket.on('close', () => (closed = true))
  const ask = async (n: number) => {
    socket.write('GET /v1/swap/info HTTP/1.1\r\nhost: x\r\n\r\n')
    for (let i = 0; i < 100 && answers < n; i++) await Bun.sleep(10)
  }

  await ask(1)
  expect(answers).toBe(1)
  await Bun.sleep(14_000)
  expect(closed).toBe(false)
  await ask(2)
  expect(answers).toBe(2)
  socket.destroy()
}, 20_000)
