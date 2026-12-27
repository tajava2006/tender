import { ArkAddress, getNetwork, isValidArkAddress } from '@arkade-os/sdk'
import { hex } from '@scure/base'
import { Address } from '@scure/btc-signer'
import type { Network } from './config'
import { nofferDecode, OfferPriceType } from './clink/nip19_offer'
import { decodeInvoice, NO_AMOUNT } from './lib/bolt11'
import { lnurlPayUrl } from './lnurl'

// What the Send tab was given — typed, pasted or read off a QR code — turned
// into one destination on one rail. Both ways in go through here, and so does
// the confirm step: the rail is never taken from the page. SEND_DESIGN.md §2.

// 'clink' is a noffer (CLINK Offers): not a payment rail of its own, but a
// deferred bolt11 source — the review step resolves it to an invoice and then
// pays it over Lightning. See SEND_DESIGN.md §9. 'lnurl' is the same for a
// Lightning address or an LNURL (§10).
export type Rail = 'lightning' | 'ark' | 'onchain' | 'clink' | 'lnurl'

export interface DestinationContext {
  network: Network
  /** This wallet has a Lightning rail; without one a combined QR's invoice is no use. */
  lightning: boolean
  /**
   * Our Ark server's signer key (getInfo's hex). An offchain send only reaches
   * addresses on the same server, so a combined QR's Ark address is taken only
   * when this matches; unknown counts as no match.
   */
  arkSigner?: string
}

export type ParsedDestination =
  | {
      ok: true
      rail: Rail
      /** The bare invoice / noffer / address: no URI scheme (but lnurlp:, which is the form itself), bech32 in lower case. */
      destination: string
      /** The payer types the amount: not fixed by an invoice or a fixed-price offer. */
      needsAmount: boolean
      /** The amount a bitcoin: URI asks for. */
      amountSats?: number
    }
  | { ok: false; reason: string }

const no = (reason: string): ParsedDestination => ({ ok: false, reason })

export function parseDestination(raw: string, ctx: DestinationContext): ParsedDestination {
  const text = raw.trim()
  if (!text) return no('destination is required')
  const scheme = /^(bitcoin|lightning):(?:\/\/)?/i.exec(text)
  if (!scheme) return parseBare(text, ctx.network)
  const rest = text.slice(scheme[0].length)
  return scheme[1]!.toLowerCase() === 'bitcoin' ? parseBitcoinUri(rest, ctx) : parseBare(rest, ctx.network)
}

// A QR in upper case is smaller (alphanumeric mode), so many wallets print
// bech32 that way. Base58 is case-sensitive and stays as it is.
const BECH32_UPPER = /^(LN|NOFFER1|T?ARK1|BC1|TB1|BCRT1)[0-9A-Z]+$/

function parseBare(text: string, network: Network): ParsedDestination {
  const dest = BECH32_UPPER.test(text) ? text.toLowerCase() : text
  const lower = dest.toLowerCase()

  if (lower.startsWith('noffer1')) {
    try {
      const fixed = nofferDecode(dest).priceType === OfferPriceType.Fixed
      return { ok: true, rail: 'clink', destination: dest, needsAmount: !fixed }
    } catch (err) {
      return no(`invalid noffer: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  try {
    if (lnurlPayUrl(dest) !== null) return { ok: true, rail: 'lnurl', destination: lower.startsWith('lnurlp:') ? dest : lower, needsAmount: true }
  } catch (err) {
    return no(err instanceof Error ? err.message : String(err))
  }
  if (lower.startsWith('lno1')) return no('BOLT12 offers are not supported — ask for an invoice')
  if (/^ln(bc|tb|sb)/.test(lower)) {
    let amountSats: number
    try {
      amountSats = decodeInvoice(dest).amountSats
    } catch {
      return no('this Lightning invoice is damaged or incomplete')
    }
    return amountSats > 0 ? { ok: true, rail: 'lightning', destination: dest, needsAmount: false } : no(NO_AMOUNT)
  }
  if (isValidArkAddress(dest)) return { ok: true, rail: 'ark', destination: dest, needsAmount: true }
  if (isOnchainAddress(dest, network)) return { ok: true, rail: 'onchain', destination: dest, needsAmount: true }
  return no('not an invoice, Lightning address, noffer, Ark address or onchain address this wallet can pay')
}

function isOnchainAddress(address: string, network: Network): boolean {
  try {
    Address(getNetwork(network)).decode(address)
    return true
  } catch {
    return false
  }
}

/**
 * BIP-21, including the combined form wallets show as one QR: an onchain
 * address with `ark=` and `lightning=` beside it. Takes the cheapest one this
 * wallet can pay — Ark (free), Lightning, then onchain.
 */
function parseBitcoinUri(rest: string, ctx: DestinationContext): ParsedDestination {
  const q = rest.indexOf('?')
  const address = q < 0 ? rest : rest.slice(0, q)
  const params = new Map<string, string>()
  for (const [key, value] of new URLSearchParams(q < 0 ? '' : rest.slice(q + 1))) {
    const k = key.toLowerCase()
    if (!params.has(k)) params.set(k, value)
  }
  // BIP-21: a req- parameter we don't know makes the whole URI unusable.
  const required = [...params.keys()].find((k) => k.startsWith('req-'))
  if (required) return no(`this payment request needs something Tender doesn't support (${required})`)
  const amountSats = btcToSats(params.get('amount') ?? '')

  const ark = parseBare(params.get('ark') ?? '', ctx.network)
  const isArk = ark.ok && ark.rail === 'ark'
  if (isArk && onOurServer(ark.destination, ctx.arkSigner)) return { ...ark, amountSats }

  const ln = parseBare(params.get('lightning') ?? '', ctx.network)
  // An invoice without an amount can't be paid here, the address beside it can.
  if (ctx.lightning && ln.ok && ln.rail === 'lightning') return ln

  const onchain = parseBare(address, ctx.network)
  if (onchain.ok && onchain.rail === 'onchain') return { ...onchain, amountSats }
  if (isArk) return no('its Ark address belongs to another Ark server')
  return no('this bitcoin: request holds nothing this wallet can pay')
}

function onOurServer(arkAddress: string, signer: string | undefined): boolean {
  // getInfo gives the compressed key, an address holds the x-only one.
  return signer !== undefined && hex.encode(ArkAddress.decode(arkAddress).serverPubKey) === signer.slice(-64)
}

// From the digits, not through a float. Undefined for anything that isn't a
// whole number of sats: the payer then types the amount.
function btcToSats(btc: string): number | undefined {
  const m = /^(\d{1,8})(?:\.(\d*))?$/.exec(btc)
  if (!m) return undefined
  const decimals = (m[2] ?? '').replace(/0+$/, '')
  if (decimals.length > 8) return undefined
  return Number(m[1]! + decimals.padEnd(8, '0')) || undefined
}
