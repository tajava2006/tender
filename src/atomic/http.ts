// arkswapd REST helpers shared by the atomic send/receive orchestration
// (send.ts / receive.ts). Bridge-only (NOT vendored to arkswapd) — kept here so
// the two flows don't each carry their own copy.

/** arkswapd answered, with a refusal. */
export class HttpStatusError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

/**
 * POST JSON to arkswapd; throws HttpStatusError (status + body) on a non-2xx. No
 * content-type is named: arkswapd doesn't look, and naming JSON makes Chrome ask
 * permission first, a round trip of its own.
 */
export async function postJson<T>(url: string, body: unknown): Promise<T> {
  const res = await fetch(url, { method: 'POST', body: JSON.stringify(body) })
  if (!res.ok) {
    throw new HttpStatusError(res.status, `${url} -> ${res.status}: ${await res.text().catch(() => '')}`)
  }
  return (await res.json()) as T
}

/** GET JSON from arkswapd; throws with status on a non-2xx. */
export async function getJson<T>(url: string): Promise<T> {
  const res = await fetch(url)
  if (!res.ok) throw new Error(`${url} -> ${res.status}`)
  return (await res.json()) as T
}
