import { expect, test } from 'bun:test'
import type { HistoryRow } from '../../src/history'
import { invoiceView } from '../../src/web/views/invoice'
import { INVOICE_2000_SAT } from '../helpers/mocks'

const now = Math.floor(Date.now() / 1000)
const page = (state: HistoryRow['state'], expiresAt: number, error: string | null = null): string =>
  invoiceView({
    row: { id: 1, kind: 'invoice', direction: 'in', state, amount_msat: 2_000_000, fees_msat: null, description: null, ref: 'ab', txid: null, txid2: null, error, created_at: now, settled_at: null },
    bolt11: INVOICE_2000_SAT,
    expiresAt,
  }).value

test('the code is shown only while it can still be paid', () => {
  const open = page('pending', now + 600)
  expect(open).toContain('Waiting for payment')
  expect(open).toContain(`data-copy="${INVOICE_2000_SAT}"`)
  for (const [html, word] of [
    [page('pending', now - 1), 'Expired'],
    [page('expired', now - 1), 'Expired'],
    [page('settled', now + 600), 'Received'],
    [page('failed', now + 600, 'gone back'), 'gone back'],
  ] as const) {
    expect(html).toContain(word)
    expect(html).not.toContain(INVOICE_2000_SAT)
  }
})
