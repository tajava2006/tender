import { describe, expect, test } from 'bun:test'
import { ArkAddress } from '@arkade-os/sdk'
import { parseDestination, type DestinationContext } from '../../src/destination'
import { nofferEncode, OfferPriceType } from '../../src/clink/nip19_offer'

// Standard BOLT11 test vectors (mainnet): 2500u, and one without an amount.
const INVOICE =
  'lnbc2500u1pvjluezpp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqdq5xysxxatsyp3k7enxv4jsxqzpuaztrnwngzn3kdzw5hydlzf03qdgm2hdq27cqv3agm2awhz5se903vruatfhq77w3ls4evs3ch9zw97j25emudupq63nyw24cg27h2rspfj9srp'
const NO_AMOUNT =
  'lnbc1pvjluezpp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqdpl2pkx2ctnv5sxxmmwwd5kgetjypeh2ursdae8g6twvus8g6rfwvs8qun0dfjkxaq8rkx3yf5tcsyz3d73gafnh3cax9rn449d9p5uxz9ezhhypd0elx87sjle52x86fux2ypatgddc6k63n7erqz25le42c4u4ecky03ylcqca784w'
const BTC = 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4'
const P2WSH = 'bc1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3qccfmv3'
const SERVER = new Uint8Array(32).fill(7)
const arkOn = (server: Uint8Array): string => new ArkAddress(server, new Uint8Array(32).fill(9), 'ark').encode()
const ARK = arkOn(SERVER)
const noffer = (priceType: OfferPriceType): string =>
  nofferEncode({ pubkey: 'ab'.repeat(32), relay: 'wss://relay.example', offer: 'tip', priceType })

const ctx: DestinationContext = { network: 'bitcoin', lightning: true, arkSigner: '02' + '07'.repeat(32) }
const parse = (raw: string, over: Partial<DestinationContext> = {}) => parseDestination(raw, { ...ctx, ...over })

describe('parseDestination: bare forms', () => {
  test('each kind lands on its rail', () => {
    expect(parse(` ${INVOICE}\n`)).toEqual({ ok: true, rail: 'lightning', destination: INVOICE, needsAmount: false })
    expect(parse(ARK)).toEqual({ ok: true, rail: 'ark', destination: ARK, needsAmount: true })
    for (const address of [BTC, P2WSH, '1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2', '3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy']) {
      expect(parse(address)).toEqual({ ok: true, rail: 'onchain', destination: address, needsAmount: true })
    }
  })

  test('a noffer asks for an amount unless its price is fixed', () => {
    const open = noffer(OfferPriceType.Spontaneous)
    expect(parse(open)).toEqual({ ok: true, rail: 'clink', destination: open, needsAmount: true })
    expect(parse(noffer(OfferPriceType.Fixed))).toMatchObject({ rail: 'clink', needsAmount: false })
  })

  test('upper-case QR forms come out in lower case', () => {
    for (const code of [INVOICE, ARK, BTC, noffer(OfferPriceType.Fixed)]) {
      expect(parse(code.toUpperCase())).toMatchObject({ ok: true, destination: code })
    }
  })

  test('lightning: is stripped', () => {
    expect(parse(`lightning:${INVOICE}`)).toMatchObject({ rail: 'lightning', destination: INVOICE })
    expect(parse(`LIGHTNING:${INVOICE.toUpperCase()}`)).toMatchObject({ rail: 'lightning', destination: INVOICE })
  })

  test('anything else is refused, not taken for an onchain address', () => {
    const reason = (raw: string): string => {
      const p = parse(raw)
      return p.ok ? `accepted as ${p.rail}` : p.reason
    }
    expect(reason('  ')).toContain('required')
    expect(reason('https://example.com/pay')).toContain('not an invoice')
    expect(reason('npub1w0rthyjyp2f5gful0gm2500pwyxfrx93a85289xdz0sd6hyef33sh2cu4x')).toContain('not an invoice')
    expect(reason(BTC.slice(0, -1) + 'q')).toContain('not an invoice') // checksum
    expect(reason('tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx')).toContain('not an invoice') // testnet
    expect(reason(INVOICE.slice(0, -9))).toContain('damaged')
    expect(reason(NO_AMOUNT)).toContain('names no amount')
    expect(reason(`lightning:${NO_AMOUNT.toUpperCase()}`)).toContain('names no amount')
    expect(reason('noffer1qqqq')).toContain('invalid noffer')
    expect(reason('lightning:LNURL1DP68GURN8GHJ7')).toContain('damaged')
    expect(reason('someone@abcdef.onion')).toContain('Tor')
  })

  test('a Lightning address and an LNURL ask for an amount', () => {
    const LNURL = 'lnurl1dp68gurn8ghj7um9wfmxjcm99e3k7mf0v9cxj0m385ekvcenxc6r2c35xvukxefcv5mkvv34x5ekzd3ev56nyd3hxqurzepexejxxepnxscrvwfnv9nxzcn9xq6xyefhvgcxxcmyxymnserxfq5fns'
    expect(parse('Someone@Example.com')).toEqual({ ok: true, rail: 'lnurl', destination: 'someone@example.com', needsAmount: true })
    for (const raw of [LNURL, LNURL.toUpperCase(), `lightning:${LNURL.toUpperCase()}`]) {
      expect(parse(raw)).toEqual({ ok: true, rail: 'lnurl', destination: LNURL, needsAmount: true })
    }
    expect(parse('lnurlp://pay.example/AbC')).toMatchObject({ rail: 'lnurl', destination: 'lnurlp://pay.example/AbC' })
  })
})

describe('parseDestination: bitcoin: URIs', () => {
  test('amount is read in sats, exactly', () => {
    const sats = (amount: string) => {
      const p = parse(`bitcoin:${BTC}?amount=${amount}`)
      return p.ok ? p.amountSats : p.reason
    }
    expect(sats('0.00005')).toBe(5_000)
    expect(sats('1.1')).toBe(110_000_000)
    expect(sats('20.3')).toBe(2_030_000_000) // 20.3 * 1e8 is off in a float
    expect(sats('0.000000010')).toBe(1)
    expect(sats('2')).toBe(200_000_000)
    // Not an amount we can send: left for the payer to type.
    for (const bad of ['0.000000001', '0', '-1', '1e3', 'abc', '']) expect(sats(bad)).toBeUndefined()
  })

  test('a plain one is onchain, upper case included', () => {
    expect(parse(`bitcoin:${BTC}`)).toEqual({ ok: true, rail: 'onchain', destination: BTC, needsAmount: true })
    expect(parse(`BITCOIN:${BTC.toUpperCase()}?AMOUNT=0.001&LABEL=SHOP`)).toMatchObject({
      rail: 'onchain',
      destination: BTC,
      amountSats: 100_000,
    })
  })

  test('a combined one takes Ark on our server, then Lightning, then onchain', () => {
    const uri = (ark: string, ln: string) => `bitcoin:${BTC}?amount=0.0025&ark=${ark}&lightning=${ln}`
    expect(parse(uri(ARK, INVOICE))).toMatchObject({ rail: 'ark', destination: ARK, amountSats: 250_000 })
    const foreign = arkOn(new Uint8Array(32).fill(8))
    expect(parse(uri(foreign, INVOICE))).toMatchObject({ rail: 'lightning', destination: INVOICE })
    expect(parse(uri(ARK, INVOICE), { arkSigner: undefined })).toMatchObject({ rail: 'lightning' })
    expect(parse(uri(foreign, INVOICE), { lightning: false })).toMatchObject({ rail: 'onchain', amountSats: 250_000 })
    // The address beside an invoice with no amount can still be paid.
    expect(parse(uri(foreign, NO_AMOUNT))).toMatchObject({ rail: 'onchain', destination: BTC })
    expect(parse(uri('junk', 'LNURL1DP68GURN8GHJ7'))).toMatchObject({ rail: 'onchain' })
  })

  test('without an address: the other halves, or why not', () => {
    expect(parse(`bitcoin:?ark=${ARK}`)).toMatchObject({ rail: 'ark', destination: ARK })
    expect(parse(`bitcoin:?lightning=${INVOICE}`)).toMatchObject({ rail: 'lightning' })
    expect(parse(`bitcoin:?ark=${arkOn(new Uint8Array(32).fill(8))}`)).toEqual({
      ok: false,
      reason: 'its Ark address belongs to another Ark server',
    })
    expect(parse('bitcoin:')).toMatchObject({ ok: false })
  })

  test('an unknown req- parameter refuses the whole URI (BIP-21)', () => {
    expect(parse(`bitcoin:${BTC}?req-somethingnew=1`)).toMatchObject({ ok: false })
  })
})
