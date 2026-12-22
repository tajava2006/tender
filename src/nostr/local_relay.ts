import { LOCAL_RELAY_URL } from '../defaults'

// A relay app on the same device (Citrine on Android). An NWC connection that
// carries only this relay keeps the request and the reply off the network, for
// a client on the same device. Offered at /connections/new when one answers;
// nothing else uses it — noffer requests and DMs come from other people.

const PROBE_TIMEOUT_MS = 1_000

/**
 * Does a relay answer there? Asks for what a connection will ask: a
 * subscription, answered with a stored event or EOSE. An open port isn't
 * enough, nor is a relay that wants AUTH first (we don't do NIP-42), so CLOSED
 * is a no.
 *
 * Its own socket, not the pool's: a page visit on a device without a local
 * relay must not count as a failure in the relay gate, and the gate protects
 * other people's relays from us, which this one is not.
 */
export function localRelayAnswers(
  WebSocketClass: typeof WebSocket,
  url: string = LOCAL_RELAY_URL,
  timeoutMs = PROBE_TIMEOUT_MS,
): Promise<boolean> {
  return new Promise((resolve) => {
    let ws: WebSocket | undefined
    const done = (answers: boolean): void => {
      clearTimeout(timer)
      resolve(answers)
      try {
        ws?.close()
      } catch {
        // already gone
      }
    }
    const timer = setTimeout(() => done(false), timeoutMs)
    try {
      ws = new WebSocketClass(url)
    } catch {
      done(false)
      return
    }
    ws.onopen = () => ws!.send(JSON.stringify(['REQ', 'probe', { kinds: [13194], limit: 1 }]))
    ws.onerror = () => done(false)
    ws.onclose = () => done(false)
    ws.onmessage = (m) => {
      let type: unknown
      try {
        type = (JSON.parse(String(m.data)) as unknown[])[0]
      } catch {
        done(false)
        return
      }
      if (type === 'EVENT' || type === 'EOSE') done(true)
      else if (type === 'CLOSED') done(false)
      // AUTH and NOTICE may come first; the timeout decides if nothing follows.
    }
  })
}
