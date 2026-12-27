import { html, raw, type RawHtml } from '../../lib/html'
import type { HistoryRow } from '../../history'
import { qrSvg } from '../qr'
import { layout } from './layout'
import { copyable, localTime } from './ui'

/** The dashboard's form for a one-time Lightning invoice. */
export function invoiceForm(): RawHtml {
  return html`
    <form method="post" action="/invoice" data-busy="Creating…">
      <label>Amount (sats)
        <input type="number" name="amount" min="1" step="1" inputmode="numeric" required />
      </label>
      <label>Description (optional)
        <input type="text" name="description" maxlength="200" autocomplete="off" />
      </label>
      <button type="submit">Create invoice</button>
    </form>`
}

/** Swapped into the open page when the receive settles (core.ts, 'invoice-paid'). */
export const INVOICE_PAID: RawHtml = html`
  <p class="pill settled" style="display:inline-block">Received</p>`

function status(row: HistoryRow, bolt11: string, expiresAt: number): RawHtml {
  if (row.state === 'settled') return INVOICE_PAID
  if (row.state === 'failed') return html`<p class="pill failed" style="display:inline-block">Not received</p><p>${row.error ?? ''}</p>`
  if (row.state === 'expired' || expiresAt * 1000 <= Date.now()) {
    return html`<p class="pill preconfirmed" style="display:inline-block">Expired</p><p>Nobody can pay this invoice any more. Make a new one.</p>`
  }
  // Upper case makes a smaller QR (alphanumeric mode); every wallet reads it.
  return html`
    <p class="pill pending" style="display:inline-block">Waiting for payment</p>
    <div class="qr-box">${raw(qrSvg(bolt11.toUpperCase()))}</div>
    <p>${copyable(bolt11, `${bolt11.slice(0, 24)}…${bolt11.slice(-8)}`)} <span class="muted">— tap to copy</span></p>
    <p class="muted">Can be paid until ${localTime(expiresAt * 1000)}. Keep Tender running until the money is in: it claims the payment itself. If it can't, the payer gets the money back.</p>`
}

export function invoiceView(args: { row: HistoryRow; bolt11: string; expiresAt: number } | { error: string }): RawHtml {
  return layout({
    title: 'Invoice',
    current: 'dashboard',
    body:
      'error' in args
        ? html`
            <h2>Lightning invoice</h2>
            <p class="bad">${args.error}</p>
            ${invoiceForm()}
            <p><a href="/">Back to the dashboard</a></p>`
        : html`
            <h2>${(args.row.amount_msat / 1000).toLocaleString()} sats</h2>
            ${args.row.description ? html`<p>${args.row.description}</p>` : ''}
            <div data-invoice="${args.row.ref}">${status(args.row, args.bolt11, args.expiresAt)}</div>
            <p><a href="/">Back to the dashboard</a></p>`,
  })
}
