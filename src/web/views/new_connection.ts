import { BUDGET_RENEWALS, type BudgetRenewal } from '../../lib/budget'
import { html, raw, type RawHtml } from '../../lib/html'
import { layout } from './layout'

const RENEWAL_LABELS: Record<BudgetRenewal, string> = {
  never: 'never — lifetime cap',
  daily: 'daily — resets at midnight',
  weekly: 'weekly — resets Monday 00:00',
  monthly: 'monthly — resets on the 1st',
}

/** Where a new connection's requests travel: the relay on this device, or the outbox set. */
export type RelayChoice = 'local' | 'usual'

/** What the operator typed, as typed: a refused form shows it again. */
export interface ConnectionFields {
  label?: string
  budgetSats?: string
  budgetRenewal?: string
}

/** The fields the new-connection and the edit form share. */
export function connectionFields(args: ConnectionFields): RawHtml {
  const renewal = args.budgetRenewal ?? 'daily'
  return html`
    <label>
      Label (optional)
      <input type="text" name="label" maxlength="80" placeholder="e.g. amethyst on phone" value="${args.label ?? ''}" />
    </label>
    <label>
      Budget in sats (optional, leave empty for unlimited)
      <input type="number" name="budget_sats" min="0" placeholder="" value="${args.budgetSats ?? ''}" />
    </label>
    <label>
      Budget renewal (ignored when no budget is set)
      <select name="budget_renewal">
        ${BUDGET_RENEWALS.map(
          (r) => html`<option value="${r}" ${r === renewal ? raw('selected') : ''}>${RENEWAL_LABELS[r]}</option>`,
        )}
      </select>
    </label>
  `
}

export function newConnectionForm(args?: ConnectionFields & {
  error?: string
  /** A relay on this device answered (src/nostr/local_relay.ts): ask whether to use it. */
  localRelay?: boolean
  relay?: RelayChoice
}): RawHtml {
  const relay = args?.relay ?? 'local'
  return layout({
    title: 'New connection',
    current: 'connections',
    body: html`
      ${args?.error ? html`<p style="color:#c00">${args.error}</p>` : null}
      <form action="/connections/new" method="post">
        ${connectionFields(args ?? {})}
        ${
          args?.localRelay
            ? html`<style>
                .relay-choice { border: 1px solid #ccc; border-radius: 4px; padding: 0.5em 0.8em }
                .relay-choice label { display: block }
                .relay-choice p { margin: 0.1em 0 0.7em 1.6em }
              </style>
              <fieldset class="relay-choice">
                <legend>Use the local relay on this device?</legend>
                <label>
                  <input type="radio" name="relay" value="local"${relay === 'local' ? raw(' checked') : ''} />
                  Yes
                </label>
                <p class="muted">Requests stay on this device, so payments answer sooner. Only for an app on this same device, and it stops working while the relay app is off.</p>
                <label>
                  <input type="radio" name="relay" value="usual"${relay === 'usual' ? raw(' checked') : ''} />
                  No
                </label>
                <p class="muted">The usual relays, over the internet. Works from any device.</p>
              </fieldset>`
            : null
        }
        <button type="submit">Create</button>
      </form>
    `,
  })
}

export function newConnectionResultView(args: {
  connectionId: number
  uri: string
  /** Absent for a connection on the local relay: only another device would scan it. */
  qrSvg?: string
}): RawHtml {
  return layout({
    title: 'Connection created',
    current: 'connections',
    body: html`
      <p>Connection #${args.connectionId} created. <a href="/connections">Back to list</a></p>

      <h2>NWC URI</h2>
      <p class="muted">Paste this into your nostr client. The client secret is embedded in the URI and is <strong>not</strong> stored on this server — save it now, or re-issue a new connection later.</p>
      <div class="uri-row">
        <pre data-nwc-uri>${args.uri}</pre>
        <button type="button" data-copy-uri>Copy</button>
      </div>

      <p data-connection-wait="${args.connectionId}">
        <span class="spinner"></span> Waiting for the client's first request…
      </p>

      ${
        args.qrSvg
          ? html`<h2>QR</h2>
              <div class="qr-box">${raw(args.qrSvg)}</div>`
          : html`<p class="muted">This connection uses the local relay, so paste it into an app on this same device. It stops working while the relay app is off.</p>`
      }

      <script>
        (function () {
          var btn = document.querySelector('[data-copy-uri]')
          var pre = document.querySelector('[data-nwc-uri]')
          if (!btn || !pre) return
          btn.addEventListener('click', function () {
            navigator.clipboard.writeText(pre.textContent).then(
              function () {
                btn.textContent = 'Copied ✓'
                setTimeout(function () { btn.textContent = 'Copy' }, 1500)
              },
              function () { btn.textContent = 'Copy failed' },
            )
          })
        })()
      </script>
    `,
  })
}
