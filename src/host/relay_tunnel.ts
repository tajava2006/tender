import { LOCAL_RELAY_URL } from '../defaults'

// A relay app takes a socket from an app and turns away one from a web page,
// by the Origin header a WebView always sends (Citrine since 3.4). So on
// Android the local relay is dialled through LoopbackServer, which leaves the
// header out (tunnelRelay). Only the address dialled changes: the core, the
// pool and the connection's URI all say LOCAL_RELAY_URL.
export function tunnelledWebSocket(Base: typeof WebSocket, tunnel: string): typeof WebSocket {
  return class extends Base {
    constructor(url: string | URL, protocols?: string | string[]) {
      super(String(url) === LOCAL_RELAY_URL ? tunnel : url, protocols)
    }
  } as typeof WebSocket // Bun's type also takes an options object, which no browser has
}
