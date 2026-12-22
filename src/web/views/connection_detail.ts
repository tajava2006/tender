import { nextRenewalSec } from '../../lib/budget'
import { html, raw, type RawHtml } from '../../lib/html'
import { layout } from './layout'
import { connectionFields, type ConnectionFields } from './new_connection'
import { copyable, localTime } from './ui'
import type { Connection } from '../../nostr/connections'
import type { TransactionRow } from '../../lib/transaction'
import { renderRelayDetail, type RelayStatus } from '../../lib/relay_status'

function statePill(state: string): RawHtml {
  const cls = state === 'settled' ? 'settled' : state === 'failed' ? 'failed' : 'pending'
  return html`<span class="pill ${cls}">${state}</span>`
}

// stored as unix seconds; localTime wants ms and renders in the viewer's tz.
function formatDate(unix: number): RawHtml {
  return localTime(unix * 1000)
}

function formatBudget(c: Connection, spentNowMsat: number): string {
  const spentSats = Math.floor(spentNowMsat / 1000)
  if (c.budgetMsat === null) return `${spentSats.toLocaleString()} sats spent · ∞ (unlimited)`
  const sats = Math.floor(c.budgetMsat / 1000)
  const base = `${spentSats.toLocaleString()} / ${sats.toLocaleString()} sats`
  return c.budgetRenewal === 'never' ? base : `${base} · ${c.budgetRenewal}`
}

function editForm(conn: Connection, refused?: ConnectionFields & { error: string }): RawHtml {
  const fields: ConnectionFields = refused ?? {
    label: conn.label ?? undefined,
    budgetSats: conn.budgetMsat === null ? undefined : String(Math.floor(conn.budgetMsat / 1000)),
    // Unlimited (made before a budget was required): the stored renewal means nothing.
    budgetRenewal: conn.budgetMsat === null ? undefined : conn.budgetRenewal,
  }
  return html`
    <details${refused ? raw(' open') : ''}>
      <summary>Edit label and budget</summary>
      ${refused ? html`<p class="bad">${refused.error}</p>` : null}
      <form action="/connections/${conn.id}/edit" method="post" style="margin-top:0.8em">
        ${connectionFields(fields)}
        <p class="muted" style="margin:0">
          Applies from the next payment. What was already spent counts: if it is over the new
          budget, payments are refused until the next reset. "Never" has no reset and counts
          everything since the connection was created (${Math.floor(conn.spentMsat / 1000).toLocaleString()} sats).
        </p>
        <button type="submit">Save</button>
      </form>
    </details>
  `
}

export function connectionDetailView(args: {
  conn: Connection
  /** Current-window spend (lib/budget cycleSpentMsat). */
  spentNowMsat: number
  transactions: TransactionRow[]
  relays: RelayStatus[]
  /** An edit that was refused: why, and what was typed. */
  refused?: ConnectionFields & { error: string }
}): RawHtml {
  const { conn, transactions, relays } = args
  const isRevoked = conn.revokedAt !== null
  const renewsAt = isRevoked ? null : nextRenewalSec(conn.budgetRenewal, new Date())

  return layout({
    title: `Connection #${conn.id}${conn.label ? ` — ${conn.label}` : ''}`,
    current: 'connections',
    body: html`
      <p><a href="/connections">← Back to connections</a></p>

      <h2>Details</h2>
      <table>
        <tr><th>Label</th><td>${conn.label ?? html`<span class="muted">(no label)</span>`}</td></tr>
        <tr><th>State</th><td>${isRevoked
          ? html`<span class="pill failed">revoked at ${formatDate(conn.revokedAt!)}</span>`
          : html`<span class="pill settled">active</span>`}</td></tr>
        <tr><th>Created</th><td class="muted">${formatDate(conn.createdAt)}</td></tr>
        <tr><th>Spent / budget</th><td>${formatBudget(conn, args.spentNowMsat)}</td></tr>
        ${renewsAt !== null
          ? html`<tr><th>Budget resets</th><td class="muted">${formatDate(renewsAt)}</td></tr>`
          : null}
        <tr><th>Service pubkey</th><td><code>${conn.servicePubkeyHex}</code></td></tr>
        <tr><th>Client pubkey</th><td><code>${conn.clientPubkeyHex}</code></td></tr>
      </table>

      ${isRevoked ? null : editForm(conn, args.refused)}

      <h2>Relays</h2>
      <p class="muted">
        Relays this connection uses for NWC traffic. The list is fixed at
        creation time — to change it, revoke the connection and create a
        new one.
      </p>
      <table>
        <tbody data-connection-relay-detail="${conn.id}">
          ${renderRelayDetail(relays)}
        </tbody>
      </table>

      <h2>NWC transactions</h2>
      <p class="muted">
        Amount is the invoice's face value — the number both sides agreed
        on. Fee is the Ark ↔ Lightning swap service charge, paid by this
        wallet, never by the counterparty: a send actually debits amount +
        fee (the swap service's fixed share, which covers Lightning routing); receives
        carry no fee, so whoever pays your invoice pays exactly its face
        value and that much lands here.
      </p>
      ${transactions.length === 0
        ? html`<p class="muted">No NWC activity on this connection yet.</p>`
        : html`
            <table>
              <tr>
                <th>When</th>
                <th></th>
                <th class="num">Amount</th>
                <th class="num">Fee</th>
                <th>State</th>
                <th>Description</th>
              </tr>
              ${transactions.map((r) => html`
                <tr>
                  <td class="muted">${formatDate(r.created_at)}</td>
                  <td>${r.type === 'incoming' ? '↓' : '↑'}</td>
                  <td class="num">${Math.floor(r.amount_msat / 1000).toLocaleString()} sats</td>
                  <td class="num">${r.fees_paid_msat == null ? '-' : Math.floor(r.fees_paid_msat / 1000).toLocaleString() + ' sats'}</td>
                  <td>${statePill(r.state)}</td>
                  <td>${r.description ?? (r.error ? html`<span class="muted">${r.error}</span>` : html`<span class="muted">${copyable(r.payment_hash, `${r.payment_hash.slice(0, 12)}…`)}</span>`)}</td>
                </tr>
              `)}
            </table>
          `}
    `,
  })
}
