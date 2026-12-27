import { describe, expect, test } from 'bun:test'
import { bech32 } from '@scure/base'
import { lnurlPayUrl, requestLnurlInvoice, type LnurlFetch } from '../../src/lnurl'
import { INVOICE_2000_SAT, INVOICE_21_SAT, INVOICE_NO_AMOUNT } from '../helpers/mocks'

const lnurl = (url: string): string => bech32.encode('lnurl', bech32.toWords(new TextEncoder().encode(url)), false)
const refusal = (text: string): string => {
  try {
    return `taken as ${lnurlPayUrl(text)}`
  } catch (e) {
    return (e as Error).message
  }
}

describe('lnurlPayUrl', () => {
  test('LUD-01 test vector', () => {
    expect(
      lnurlPayUrl('LNURL1DP68GURN8GHJ7UM9WFMXJCM99E3K7MF0V9CXJ0M385EKVCENXC6R2C35XVUKXEFCV5MKVV34X5EKZD3EV56NYD3HXQURZEPEXEJXXEPNXSCRVWFNV9NXZCN9XQ6XYEFHVGCXXCMYXYMNSERXFQ5FNS'),
    ).toBe('https://service.com/api?q=3fc3645b439ce8e7f2553a69e5267081d96dcd340693afabe04be7b0ccd178df')
  })

  test('a Lightning address, whatever its case', () => {
    expect(lnurlPayUrl('Satoshi+tips@Bitcoin.org')).toBe('https://bitcoin.org/.well-known/lnurlp/satoshi+tips')
  })

  test('lnurlp: keeps the case of its path', () => {
    expect(lnurlPayUrl('lnurlp://pay.example/p/AbC?x=1')).toBe('https://pay.example/p/AbC?x=1')
  })

  test('other text is not ours to judge', () => {
    for (const text of [INVOICE_2000_SAT, 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4', 'https://pay.example/x', 'no one@example.com']) {
      expect(lnurlPayUrl(text)).toBeNull()
    }
  })

  test('refused with the reason', () => {
    expect(refusal(lnurl('http://pay.example/x'))).toContain('without https')
    expect(refusal(lnurl('http://abcdef.onion/x'))).toContain('Tor')
    expect(refusal(lnurl('https://pay.example/x?tag=login&k1=00'))).toContain('login')
    expect(refusal(lnurl('javascript:alert(1)'))).toContain('without https')
    expect(refusal(lnurl('not a url'))).toContain('no valid web address')
    expect(refusal('someone@localhost')).toContain('no public web address')
    expect(refusal('lnurl1dp68gurn8ghj7')).toContain('damaged')
  })
})

describe('requestLnurlInvoice', () => {
  const URL_ = 'https://pay.example/.well-known/lnurlp/a'
  const offer = {
    tag: 'payRequest',
    callback: 'https://api.pay.example/cb?id=7',
    minSendable: 1_000,
    maxSendable: 5_000_000,
    metadata: '[["text/identifier","a@pay.example"],["text/plain","tea for a"]]',
  }
  const serve = (first: unknown, second: unknown = { pr: INVOICE_2000_SAT, routes: [] }) => {
    const asked: string[] = []
    const get: LnurlFetch = async (url) => {
      asked.push(url)
      const answer = asked.length === 1 ? first : second
      if (answer instanceof Error) throw answer
      return answer
    }
    return { asked, get }
  }
  const failure = async (first: unknown, second?: unknown, sats = 2_000): Promise<{ message: string; asked: number }> => {
    const s = serve(first, second)
    const message = await requestLnurlInvoice(URL_, sats, s.get).then(() => 'paid', (e: Error) => e.message)
    return { message, asked: s.asked.length }
  }

  test('asks for the amount in msat, beside the parameters the callback has', async () => {
    const s = serve(offer)
    expect(await requestLnurlInvoice(URL_, 2_000, s.get)).toEqual({ bolt11: INVOICE_2000_SAT, domain: 'pay.example', description: 'tea for a' })
    expect(s.asked).toEqual([URL_, 'https://api.pay.example/cb?id=7&amount=2000000'])
  })

  test('an invoice for another amount is not handed on', async () => {
    expect((await failure(offer, { pr: INVOICE_21_SAT })).message).toContain('21 sats instead of 2,000')
    expect((await failure(offer, { pr: INVOICE_NO_AMOUNT })).message).toContain('0 sats instead of 2,000')
    expect((await failure(offer, { pr: 'lnbc1nonsense' })).message).toContain('without a valid invoice')
    expect((await failure(offer, {})).message).toContain('without a valid invoice')
  })

  test('its limits hold before an invoice is asked for', async () => {
    expect(await failure({ ...offer, minSendable: 2_000_500 })).toEqual({ message: 'pay.example takes 2,001 sats or more', asked: 1 })
    expect(await failure({ ...offer, maxSendable: 1_999_999 })).toEqual({ message: 'pay.example takes 1,999 sats at most', asked: 1 })
  })

  test('what is not a payment request is refused by name', async () => {
    expect((await failure({ tag: 'withdrawRequest' })).message).toContain('pays out')
    expect((await failure({ tag: 'login' })).message).toContain("didn't answer with a payment request")
    expect((await failure({ ...offer, callback: undefined })).message).toContain('complete payment request')
    expect((await failure({ ...offer, maxSendable: 'x' })).message).toContain('complete payment request')
    expect((await failure({ ...offer, callback: 'http://api.pay.example/cb' })).message).toContain('without https')
    expect((await failure('<html>')).message).toContain('LNURL service')
    expect((await failure(null)).message).toContain('LNURL service')
  })

  test("the service's own error is shown, a silent one named", async () => {
    expect((await failure({ status: 'ERROR', reason: 'no such user' })).message).toBe('pay.example says: no such user')
    expect((await failure(offer, { status: 'ERROR', reason: 'busy' })).message).toBe('api.pay.example says: busy')
    expect((await failure(new TypeError('Failed to fetch'))).message).toContain('gave no usable answer')
  })

  test('unreadable metadata costs the description, not the payment', async () => {
    for (const metadata of ['{', '[1,"x"]', undefined]) {
      expect((await requestLnurlInvoice(URL_, 2_000, serve({ ...offer, metadata }).get)).description).toBe('')
    }
  })
})
