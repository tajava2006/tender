import { bech32 } from '@scure/base'
import { decodeInvoice } from './lib/bolt11'

// LNURL-pay (LUD-06) and Lightning addresses (LUD-16), payer side only. Like a
// noffer, neither is a rail: the review step asks the service for an invoice
// and then pays that over Lightning (SEND_DESIGN.md §10).
//
// The service is somebody's web server, reached straight from the wallet. On
// Android the engine is a web page, so the service has to allow that (LUD-01
// asks it to); one that doesn't looks the same here as one that is down.

/** Where to ask, or null for text that is neither. Throws, with the reason, on a broken one. */
export function lnurlPayUrl(text: string): string | null {
  const address = /^([a-z0-9._+-]+)@([^\s@/?#]+)$/i.exec(text)
  if (address) return webUrl(`https://${address[2]!.toLowerCase()}/.well-known/lnurlp/${address[1]!.toLowerCase()}`)
  if (/^lnurlp:/i.test(text)) return webUrl(text.replace(/^lnurlp:(?:\/\/)?/i, 'https://'))
  if (/^lnurl1/i.test(text)) {
    let url: string
    try {
      const { words } = bech32.decode(text.toLowerCase() as `${string}1${string}`, false)
      url = new TextDecoder('utf-8', { fatal: true }).decode(bech32.fromWords(words))
    } catch {
      throw new Error('this LNURL is damaged or incomplete')
    }
    return webUrl(url)
  }
  return null
}

function webUrl(raw: string): string {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error('it leads to no valid web address')
  }
  if (url.hostname.endsWith('.onion')) throw new Error("Tender can't reach Tor (.onion) services")
  if (url.protocol !== 'https:') throw new Error('it leads to an address without https')
  if (!url.hostname.includes('.')) throw new Error('it leads to no public web address')
  if (url.searchParams.get('tag') === 'login') throw new Error('this LNURL is a login, not a payment')
  return url.href
}

export interface LnurlInvoice {
  bolt11: string
  /** Who was asked; LUD-06 wants the payer to see it. */
  domain: string
  /** The service's own words for what is being paid. */
  description: string
}

type Json = Record<string, unknown>
export type LnurlFetch = (url: string) => Promise<unknown>

const TIMEOUT_MS = 10_000

/** No headers of our own: one would cost a CORS preflight, which these servers needn't answer. */
export const fetchJson: LnurlFetch = async (url) => {
  const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS), credentials: 'omit', referrerPolicy: 'no-referrer' })
  // LUD-01: the status code means nothing, the body does.
  return res.json()
}

async function ask(get: LnurlFetch, url: string): Promise<Json> {
  const { hostname } = new URL(url)
  const body = await get(url).catch((e: unknown) => {
    console.warn(`lnurl: ${hostname}: ${e instanceof Error ? e.message : String(e)}`)
    throw new Error(`${hostname} gave no usable answer — check the address, or ask for an invoice instead`)
  })
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new Error(`${hostname} didn't answer as an LNURL service does`)
  const json = body as Json
  if (String(json.status).toUpperCase() === 'ERROR') throw new Error(`${hostname} says: ${short(json.reason) || 'error'}`)
  return json
}

const short = (v: unknown): string => (typeof v === 'string' ? v.slice(0, 200) : '')

function plainText(metadata: unknown): string {
  try {
    const entries = JSON.parse(String(metadata)) as unknown[]
    return short(entries.filter(Array.isArray).find((e) => e[0] === 'text/plain')?.[1])
  } catch {
    return ''
  }
}

/**
 * Ask the service behind `url` for an invoice of exactly `amountSats`. Every
 * throw is a sentence for the payer. The invoice's amount is what the payer
 * agreed to, so it is checked; who it pays is the service's word, as it is with
 * any address.
 */
export async function requestLnurlInvoice(url: string, amountSats: number, get: LnurlFetch = fetchJson): Promise<LnurlInvoice> {
  const domain = new URL(url).hostname
  const offer = await ask(get, url)
  if (offer.tag !== 'payRequest') {
    throw new Error(offer.tag === 'withdrawRequest' ? 'this LNURL pays out, it takes no payment' : `${domain} didn't answer with a payment request`)
  }
  const min = Number(offer.minSendable)
  const max = Number(offer.maxSendable)
  if (!(min >= 0) || !(max >= min) || typeof offer.callback !== 'string') throw new Error(`${domain} didn't answer with a complete payment request`)
  const msat = amountSats * 1000
  if (msat < min) throw new Error(`${domain} takes ${Math.ceil(min / 1000).toLocaleString()} sats or more`)
  if (msat > max) throw new Error(`${domain} takes ${Math.floor(max / 1000).toLocaleString()} sats at most`)

  const callback = new URL(webUrl(offer.callback))
  callback.searchParams.set('amount', String(msat))
  const { pr } = await ask(get, callback.href)
  let invoiced: number
  try {
    invoiced = decodeInvoice(String(pr)).amountSats
  } catch {
    throw new Error(`${domain} answered without a valid invoice`)
  }
  if (invoiced !== amountSats) throw new Error(`${domain} asked for ${invoiced.toLocaleString()} sats instead of ${amountSats.toLocaleString()} — not paying it`)
  return { bolt11: String(pr), domain, description: plainText(offer.metadata) }
}
