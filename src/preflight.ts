// The Android worker is a page to Chrome, so its first request to a URL waits for
// a CORS preflight — a round trip of its own — whose answer Chrome then keeps for
// two hours at most. A payment calls each of its URLs once: after a quiet spell
// every step of it would pay for one, right where the coins are already moving.

/** The headers the SDK puts on a submit and a finalize; names are all a preflight asks about. */
const ARK_TX_HEADERS = { 'content-type': 'application/json', 'x-digest': '-', 'x-sdk-version': '-', 'x-build-version': '-' }

/**
 * Get the preflights of a payment's later requests answered while its first ones
 * are on the way: a GET that names the same headers gets the same one, and does
 * nothing at a POST route. Fire-and-forget; a no-op where there are no preflights
 * (Bun). Sent every time: keeping count of what Chrome still remembers would cost
 * more than the small requests. arkswapd's own requests need none (atomic/http.ts).
 */
export function warmPreflights(arkServerUrl: string, steps: readonly ('submit' | 'finalize')[]): void {
  if (!('WorkerGlobalScope' in globalThis)) return
  for (const step of steps) void fetch(`${arkServerUrl}/v1/tx/${step}`, { headers: ARK_TX_HEADERS }).catch(() => {})
}
