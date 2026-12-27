import type { OperatorInfo, ExtendedVirtualCoin } from '@arkade-os/sdk'
import { html, raw, type RawHtml } from '../../lib/html'
import { layout } from './layout'
import { copyable, localTime } from './ui'
import type { OffboardRow } from '../../offboards'
import {
  classifyVtxos,
  isExpiringSoon,
  lnMax,
  offboardFeeSat,
  offboardMaxSat,
  type SendData,
  type VtxoBuckets,
} from '../../send'
import { AUTO_REFRESH_THRESHOLD_SECONDS } from '../../auto_refresh'
import { lnDrainInvoiceSat, type EarlyRefreshQuote } from 'arkswap-core'

// "3 days" / "12 hours" / "90 minutes" — the largest unit that divides
// cleanly, for the Refresh copy here and the FAQ's refresh answer.
export const RENEW_WINDOW_LABEL =
  AUTO_REFRESH_THRESHOLD_SECONDS % 86_400 === 0
    ? `${AUTO_REFRESH_THRESHOLD_SECONDS / 86_400} day${AUTO_REFRESH_THRESHOLD_SECONDS / 86_400 === 1 ? '' : 's'}`
    : AUTO_REFRESH_THRESHOLD_SECONDS % 3600 === 0
      ? `${AUTO_REFRESH_THRESHOLD_SECONDS / 3600} hour${AUTO_REFRESH_THRESHOLD_SECONDS / 3600 === 1 ? '' : 's'}`
      : `${Math.round(AUTO_REFRESH_THRESHOLD_SECONDS / 60)} minutes`

function fmtSats(n: number): string {
  return `${n.toLocaleString()} sats`
}

function expiryHint(v: ExtendedVirtualCoin): RawHtml {
  const expiry = v.expiresAt
  if (!expiry) return html`<span class="muted">—</span>`
  const ms = expiry.getTime() - Date.now()
  if (ms <= 0) return html`<span class="muted">expired</span>`
  const days = Math.floor(ms / 86_400_000)
  const hours = Math.floor((ms % 86_400_000) / 3_600_000)
  const label = days > 0 ? `${days}d ${hours}h` : `${hours}h`
  return isExpiringSoon(v)
    ? html`<span class="pill pending">${label}</span>`
    : html`<span class="muted">${label}</span>`
}

function vtxoRows(vtxos: ExtendedVirtualCoin[], tag: RawHtml): RawHtml {
  return html`${vtxos.map(
    (v) => html`
      <tr>
        <td class="num">${fmtSats(v.value)}</td>
        <td>${tag}</td>
        <td>${expiryHint(v)}</td>
        <td class="muted">${copyable(`${v.txid}:${v.vout}`, `${v.txid.slice(0, 8)}…:${v.vout}`)}</td>
      </tr>`,
  )}`
}

/** VTXO breakdown table (SEND_DESIGN.md §7). Three rail-aware buckets. */
function breakdownTable(buckets: VtxoBuckets): RawHtml {
  const total = buckets.spendable.length + buckets.subdust.length + buckets.recoverable.length
  if (total === 0) {
    return html`<p class="muted">No VTXOs.</p>`
  }
  return html`
    <table>
      <tr><th class="num">Value</th><th>Bucket</th><th>Expiry</th><th>VTXO</th></tr>
      ${vtxoRows(buckets.spendable, html`<span class="pill settled">spendable</span>`)}
      ${vtxoRows(buckets.subdust, html`<span class="pill preconfirmed">sub-dust</span>`)}
      ${vtxoRows(buckets.recoverable, html`<span class="pill preconfirmed">swept/expired</span>`)}
    </table>
    <p class="muted" style="margin-top:0.8em">
      Offchain-spendable <strong>${fmtSats(buckets.spendableSat)}</strong>
      · recoverable via round <strong>${fmtSats(buckets.subdustSat + buckets.recoverableSat)}</strong>
      · total <strong>${fmtSats(buckets.roundTotalSat)}</strong>
    </p>
    <p class="muted">
      "Recoverable via round" (sub-dust + swept/expired) can't be spent by Ark/LN send —
      only an onchain offboard or Refresh consolidates it back into spendable funds. It is
      not lost.
    </p>`
}

function stateClass(state: OffboardRow['state']): string {
  return state === 'settled' ? 'settled' : state === 'failed' ? 'failed' : 'pending'
}

/**
 * Recent offboards table. Exported so the SSE channel can swap just this region
 * into [data-offboards] when a pending exit settles or fails.
 */
export function renderOffboardsFragment(rows: OffboardRow[]): RawHtml {
  if (rows.length === 0) {
    return html`<p class="muted">No onchain exits yet.</p>`
  }
  return html`
    <table>
      <tr>
        <th>When</th>
        <th class="num">Amount</th>
        <th>State</th>
        <th>Destination</th>
        <th>Txid / error</th>
      </tr>
      ${rows.map(
        (r) => html`
          <tr>
            <td class="muted">${localTime(r.created_at * 1000)}</td>
            <td class="num">${fmtSats(r.amount_sat)}${r.is_max ? html` <span class="muted">(max)</span>` : ''}</td>
            <td><span class="pill ${stateClass(r.state)}">${r.state}</span></td>
            <td class="muted">${copyable(r.address, `${r.address.slice(0, 12)}…`)}</td>
            <td class="muted">
              ${r.ark_txid ? copyable(r.ark_txid, `${r.ark_txid.slice(0, 10)}…`) : ''}
              ${r.error ? html`<span title="${r.error}">${r.error.slice(0, 40)}</span>` : ''}
            </td>
          </tr>`,
      )}
    </table>`
}

/**
 * Standing "how do I empty this wallet" guidance, independent of the Max
 * button. Onchain: the offboard rail is the one path that always works — a
 * settlement round consumes sub-dust and swept/expired VTXOs directly, no
 * Refresh needed. Lightning: the atomic send can fund exactly invoice + fee
 * (no change), so it empties the spendable balance when the invoice is the
 * amount lnDrainInvoiceSat finds — not at the few totals the rounded-up fee
 * can't hit. Amounts come from arkInfo and arkswapd's fee rule, never hardcoded.
 */
function drainHint(arkInfo: OperatorInfo, buckets: VtxoBuckets, lnFeePercent: number | null): RawHtml {
  if (buckets.roundTotalSat === 0) return html``
  const fee = offboardFeeSat(arkInfo, buckets.roundTotalSat)
  const dust = Number(arkInfo.dust)
  const max = offboardMaxSat(arkInfo, buckets)
  const onchain =
    max === null
      ? html`
          <p class="muted">
            <strong>Emptying the wallet — onchain:</strong> not possible right now — total
            ${fmtSats(buckets.roundTotalSat)} minus the withdraw fee (${fmtSats(fee)}) is below
            dust (${fmtSats(dust)}), so no valid onchain output can be made. Top the wallet up
            first, then sweep.
          </p>`
      : html`
          <p class="muted">
            <strong>Emptying the wallet — onchain:</strong> an offboard (Max) always works — it
            sweeps every VTXO including sub-dust and swept/expired, no Refresh needed, and the
            destination receives <strong>${fmtSats(max)}</strong> (total
            ${fmtSats(buckets.roundTotalSat)} − withdraw fee ${fmtSats(fee)}). A <em>partial</em>
            onchain send must leave either nothing or at least ${fmtSats(dust)} behind — change
            of 1–${(dust - 1).toLocaleString()} sats is rejected before anything moves.
          </p>`

  return html`${onchain}${lnDrainHint(buckets, lnFeePercent)}`
}

function lnDrainHint(buckets: VtxoBuckets, lnFeePercent: number | null): RawHtml {
  if (lnFeePercent === null) return html``
  // Sub-dust and swept coins can't fund a Lightning send; a Refresh (free, so
  // the total holds) turns them into one spendable coin first.
  const needsRefresh = buckets.subdustSat + buckets.recoverableSat > 0
  const total = needsRefresh ? buckets.roundTotalSat : buckets.spendableSat
  const invoice = lnDrainInvoiceSat(total, lnFeePercent)
  const refreshFirst = needsRefresh
    ? html`Hit Refresh first (free, the total doesn't change) — sub-dust/swept funds can't back a
        Lightning send. Then `
    : html``
  if (invoice === null) {
    return html`
      <p class="muted">
        <strong>Emptying the wallet — Lightning:</strong> not exactly at ${fmtSats(total)} — no invoice
        amount plus its ${lnFeePercent}% fee (rounded up) lands on that total, and a leftover sat can't
        stay behind as change. Use the onchain withdraw above, or try again once the balance moves.
      </p>`
  }
  return html`
    <p class="muted">
      <strong>Emptying the wallet — Lightning:</strong> ${refreshFirst}pay an invoice of exactly
      <strong>${fmtSats(invoice)}</strong> — with the ${lnFeePercent}% fee
      (${fmtSats(total - invoice)}) that is ${fmtSats(total)}, the whole balance. Any other amount
      must leave either nothing or at least a dust coin behind. If the confirm step refuses it, Refresh
      first — coins whose batch expires inside the send window can't fund it.
    </p>`
}

/**
 * Inner content of the [data-breakdown] slot. Rendered from the SWR snapshot
 * at page load and swapped in via SSE when the send-data cache refreshes — the
 * whole table is replaced (no diffing the VTXO set). `null` = first load before
 * the cache is warm.
 */
export function renderBreakdownFragment(value: SendData | null): RawHtml {
  if (!value) return html`<p class="muted">Loading…</p>`
  const buckets = classifyVtxos(value.vtxos, value.arkInfo.dust)
  return html`${breakdownTable(buckets)}${drainHint(value.arkInfo, buckets, value.lnFeePercent)}`
}

export function sendView(args: {
  value: SendData | null
  offboards: OffboardRow[]
  /** The host has the scanner script: offer the camera. */
  canScan?: boolean
  error?: string
}): RawHtml {
  const buckets = args.value ? classifyVtxos(args.value.vtxos, args.value.arkInfo.dust) : null
  // Max exists to *empty* the wallet. An Ark-send "max" of just the spendable
  // bucket would leave sub-dust/swept behind — worse for the user than no
  // button (the leftovers are the annoying part to deal with later) — so the
  // button is offered only when there's nothing it would strand. The leftover
  // total is passed separately so the hint can say why Max is missing.
  const arkLeftoverSat = buckets ? buckets.subdustSat + buckets.recoverableSat : 0
  const arkSendMaxSat = buckets && arkLeftoverSat === 0 ? buckets.spendableSat : 0
  const offboardMax = args.value && buckets ? offboardMaxSat(args.value.arkInfo, buckets) : null
  const offboardMaxAttr = offboardMax ?? 0
  const ln = args.value && buckets ? lnMax(buckets, args.value.lnFeePercent) : null
  const lnMaxSat = ln && 'sat' in ln ? ln.sat : 0
  const lnMaxHint =
    ln === null || buckets === null
      ? ''
      : 'sat' in ln
        ? `Max empties the wallet: ${fmtSats(ln.sat)} + ${fmtSats(buckets.spendableSat - ln.sat)} fee.`
        : ln.reason
  return layout({
    title: 'Send',
    current: 'send',
    body: html`
      ${args.error ? html`<p class="pill failed" style="display:inline-block">${args.error}</p>` : ''}

      <form method="post" action="/send" data-send-form
            data-ark-max="${arkSendMaxSat}"
            data-ark-leftover="${arkLeftoverSat}"
            data-offboard-max="${offboardMaxAttr}"
            data-ln-max="${lnMaxSat}"
            data-ln-max-hint="${lnMaxHint}">
        <label for="destination">Destination</label>
        <div class="scan-row">
          <input type="text" id="destination" name="destination" placeholder="invoice · Lightning address · noffer · Ark address · onchain address"
                 autocomplete="off" required data-destination />
          ${args.canScan ? html`<button type="button" data-scan>Scan QR</button>` : ''}
        </div>
        <p class="bad" data-dest-error hidden></p>
        <p class="muted" data-rail-hint>Paste an invoice, noffer, Ark address, or onchain address.</p>
        <label data-amount-row>
          Amount (sats)
          <input type="number" name="amount" min="1" step="1" inputmode="numeric" data-amount />
        </label>
        <input type="hidden" name="max" value="" data-max-flag />
        <p>
          <button type="button" data-max-btn style="display:none">Max</button>
          <span class="muted" data-fee-hint></span>
        </p>
        <button type="submit">Review</button>
      </form>
      ${args.canScan
        ? html`
            <dialog class="scan" data-scan-dialog>
              <video data-scan-video playsinline muted></video>
              <p class="muted">Point the camera at an invoice, noffer, Ark address, or onchain address.</p>
              <button type="button" data-scan-cancel>Cancel</button>
            </dialog>`
        : ''}

      <h2>Refresh</h2>
      <p class="muted">
        Consolidate <strong>every</strong> VTXO (incl. sub-dust + swept) into one fresh VTXO,
        resetting the expiry clock. This is the only way to make sub-dust/swept funds
        offchain-spendable again without going onchain, and it costs you nothing — the
        server pays the round's onchain fee.
      </p>
      <p class="muted">
        You rarely need this button: while Tender is running, the moment any VTXO
        comes within <strong>${RENEW_WINDOW_LABEL}</strong> of expiry this same
        consolidate-all refresh runs automatically — everything folds into one fresh
        VTXO, not just the expiring one. And because every round costs the server an
        onchain transaction, a free refresh is only admitted once some VTXO is actually
        approaching expiry. Press this earlier and the server may offer to do it for a
        fee instead — you see the price first, and nothing is charged unless you accept.
        The automatic refresh never pays.
      </p>
      <form method="post" action="/refresh" onsubmit="return confirm('Consolidate all VTXOs into one fresh VTXO?')">
        <button type="submit">Refresh all</button>
      </form>

      <h2>Balance breakdown</h2>
      <div data-breakdown>${renderBreakdownFragment(args.value)}</div>

      <h2>Onchain exits</h2>
      <div data-offboards>${renderOffboardsFragment(args.offboards)}</div>

      ${raw(SEND_SCRIPT)}
    `,
  })
}

/**
 * Review/confirm step before any funds move. Shows the parsed destination,
 * amount, fee, and total leaving the wallet; the confirm button re-posts the
 * same params to /send/confirm where the rail actually executes.
 */
export function sendConfirmView(args: {
  title: string
  destination: string
  amountField: string
  isMax: boolean
  rows: { label: string; value: string }[]
  note?: string
  /** What History calls the payment, when the invoice itself doesn't say. */
  memo?: string
}): RawHtml {
  return layout({
    title: 'Confirm send',
    current: 'send',
    body: html`
      <h2>${args.title}</h2>
      <table class="review">
        ${args.rows.map(
          (r) => html`<tr><th>${r.label}</th><td class="num">${r.value}</td></tr>`,
        )}
      </table>
      ${args.note ? html`<p class="muted">${args.note}</p>` : ''}
      <form
        method="post"
        action="/send/confirm"
        onsubmit="var b = this.querySelector('button'); if (b.disabled) return false; b.disabled = true; b.textContent = 'Sending…';"
      >
        <input type="hidden" name="destination" value="${args.destination}" />
        <input type="hidden" name="amount" value="${args.amountField}" />
        <input type="hidden" name="max" value="${args.isMax ? '1' : ''}" />
        ${args.memo ? html`<input type="hidden" name="memo" value="${args.memo}" />` : ''}
        <p>
          <button type="submit">Confirm &amp; send</button>
          <a href="/send" style="margin-left:1em">Cancel</a>
        </p>
      </form>
    `,
  })
}

/** Blocking result for Ark / LN sends (instant–seconds). 'pending' = an earlier send of the same thing is still running. */
export function sendResultView(args: {
  label: string
  ok: boolean | 'pending'
  detail: string
}): RawHtml {
  const [pill, word] = args.ok === 'pending' ? ['pending', 'In progress'] : args.ok ? ['settled', 'Sent'] : ['failed', 'Failed']
  return layout({
    title: 'Send',
    current: 'send',
    body: html`
      <p class="pill ${pill}" style="display:inline-block">
        ${word} · ${args.label}
      </p>
      <pre>${args.detail}</pre>
      <p><a href="/send">Back to send</a></p>
    `,
  })
}

/** The Ark server's answer to a manual Refresh (POST /refresh). */
export function refreshResultView(args: {
  pill: 'settled' | 'pending' | 'preconfirmed' | 'failed'
  word: string
  detail: string
}): RawHtml {
  return layout({
    title: 'Send',
    current: 'send',
    body: html`
      <p class="pill ${args.pill}" style="display:inline-block">${args.word} · Refresh</p>
      <p>${args.detail}</p>
      <p><a href="/send">Back to send</a></p>
    `,
  })
}

/**
 * The free refresh was refused for being early, and the server takes a fee
 * instead (src/early_refresh.ts). `offerId` null = too little money for it.
 */
export function refreshOfferView(args: {
  quote: EarlyRefreshQuote
  offerId: string | null
  /** The price went up after the last offer was shown. */
  repriced: boolean
}): RawHtml {
  const { quote: q, offerId } = args
  return layout({
    title: 'Send',
    current: 'send',
    body: html`
      <p class="pill preconfirmed" style="display:inline-block">Not yet · Refresh</p>
      <p>
        Your coins still have plenty of time before they expire, so the free refresh isn't
        due. It happens on its own within <strong>${RENEW_WINDOW_LABEL}</strong> of expiry,
        and it stays free.
      </p>
      ${args.repriced
        ? html`<p class="bad">The price changed since the last page. Nothing was charged.</p>`
        : ''}
      ${offerId !== null
        ? html`
            <h2>Refresh now for ${fmtSats(q.feeSat)}</h2>
            <p class="muted">
              Worth it when you just received an amount from someone else and don't want to
              leave it unconfirmed until then. If all you hold is already refreshed money and
              its change, this buys you nothing.
            </p>
            <table class="review">
              <tr><th>Going in</th><td class="num">${fmtSats(q.inputSat)}</td></tr>
              <tr><th>Fee to the Ark server</th><td class="num">${fmtSats(q.feeSat)}</td></tr>
              <tr><th>Coming back to you</th><td class="num">${fmtSats(q.receiveSat)}</td></tr>
            </table>
            <form
              method="post"
              action="/refresh"
              onsubmit="var b = this.querySelector('button'); if (b.disabled) return false; b.disabled = true; b.textContent = 'Refreshing…';"
            >
              <input type="hidden" name="offer" value="${offerId}" />
              <p>
                <button type="submit">Pay ${fmtSats(q.feeSat)} &amp; refresh now</button>
                <a href="/send" style="margin-left:1em">Cancel</a>
              </p>
            </form>`
        : html`
            <h2>Refreshing early</h2>
            <p>
              The Ark server would do it now for ${fmtSats(q.minInputSat - q.dustSat)}, from
              <strong>${fmtSats(q.minInputSat)}</strong> up. At exactly that, you would get
              ${fmtSats(q.dustSat)} back, the least a coin can hold. You have
              ${fmtSats(q.inputSat)}.
            </p>
            <p><a href="/send">Back to send</a></p>`}
    `,
  })
}

/** Fire-and-forget acknowledgement for a long-running round (offboard). */
export function submittedView(args: { title: string; lines: RawHtml }): RawHtml {
  return layout({
    title: 'Send',
    current: 'send',
    body: html`
      <p class="pill pending" style="display:inline-block">${args.title}</p>
      ${args.lines}
      <p class="muted">
        This waits for a settlement round to commit — it can take several minutes. Balance
        updates live once the round finalizes.
      </p>
      <p><a href="/send">Back to send</a></p>
    `,
  })
}

// Client-side rail detection + Max button. Authoritative classification still
// happens server-side on submit (src/destination.ts); this is only to show the right
// affordance as the operator types. Heuristic by prefix: lnbc/lntb = LN,
// ark1/tark1 = Ark, else onchain.
const SEND_SCRIPT = `<script>
(function () {
  var form = document.querySelector('[data-send-form]');
  if (!form) return;
  var dest = form.querySelector('[data-destination]');
  var amountRow = form.querySelector('[data-amount-row]');
  var amount = form.querySelector('[data-amount]');
  var maxBtn = form.querySelector('[data-max-btn]');
  var maxFlag = form.querySelector('[data-max-flag]');
  var railHint = form.querySelector('[data-rail-hint]');
  var feeHint = form.querySelector('[data-fee-hint]');
  var arkMax = parseInt(form.getAttribute('data-ark-max') || '0', 10);
  var arkLeftover = parseInt(form.getAttribute('data-ark-leftover') || '0', 10);
  var offboardMax = parseInt(form.getAttribute('data-offboard-max') || '0', 10);
  var lnMax = parseInt(form.getAttribute('data-ln-max') || '0', 10);
  function rail(v) {
    var s = (v || '').trim().toLowerCase();
    if (!s) return null;
    if (s.indexOf('noffer1') === 0) return 'clink';
    if (s.indexOf('@') > 0 || s.indexOf('lnurl') === 0) return 'lnurl';
    if (s.indexOf('ln') === 0) return 'lightning';
    if (s.indexOf('ark1') === 0 || s.indexOf('tark1') === 0) return 'ark';
    return 'onchain';
  }
  // Parse the amount straight out of the bolt11 HRP so the operator sees what
  // they're paying the moment they paste — the amount field is hidden for LN
  // (it's fixed by the invoice), and we never want a blind "send". Authoritative
  // amount/fee still come from the server's decode on the review step.
  function bolt11Sats(v) {
    var m = /^ln(?:bc|tb|bcrt|sb)([0-9]+)([munp]?)1/i.exec((v || '').trim());
    if (!m) return null;
    var mult = { m: 1e5, u: 1e2, n: 0.1, p: 1e-4 }[m[2].toLowerCase()];
    if (mult === undefined) mult = 1e8; // no multiplier = whole BTC
    return Math.round(parseInt(m[1], 10) * mult * 1000) / 1000;
  }
  function update() {
    var r = rail(dest.value);
    if (r === 'lightning') {
      amountRow.style.display = 'none';
      amount.required = false;
      maxBtn.style.display = 'none';
      var sats = bolt11Sats(dest.value);
      railHint.textContent = sats != null
        ? 'Lightning — paying ' + sats.toLocaleString() + ' sats (fixed by the invoice). You will review before sending.'
        : 'Lightning — amount is taken from the invoice. You will review before sending.';
      feeHint.textContent = '';
      return;
    }
    if (r === 'clink') {
      amountRow.style.display = '';
      // Fixed-price offers need no amount; the server requires it otherwise.
      amount.required = false;
      maxBtn.style.display = lnMax > 0 ? '' : 'none';
      maxBtn.dataset.fill = String(lnMax);
      railHint.textContent = 'CLINK offer (noffer) — enter an amount (required unless the offer is fixed-price). Resolved to a Lightning invoice.';
      feeHint.textContent = form.getAttribute('data-ln-max-hint');
      return;
    }
    if (r === 'lnurl') {
      amountRow.style.display = '';
      amount.required = true;
      maxBtn.style.display = lnMax > 0 ? '' : 'none';
      maxBtn.dataset.fill = String(lnMax);
      railHint.textContent = 'Lightning address / LNURL — enter an amount. Its server is asked for an invoice, and you review that before sending.';
      feeHint.textContent = form.getAttribute('data-ln-max-hint');
      return;
    }
    amountRow.style.display = '';
    amount.required = true;
    if (r === 'ark') {
      // arkMax is 0 whenever sub-dust/swept exists (server-side gating): a
      // spendable-only "max" would strand those, betraying what Max is for.
      maxBtn.style.display = arkMax > 0 ? '' : 'none';
      maxBtn.dataset.fill = String(arkMax);
      railHint.textContent = 'Ark offchain send — instant, free. Sub-dust/swept funds are not included.';
      feeHint.textContent = arkLeftover > 0
        ? 'Max is disabled: ' + arkLeftover.toLocaleString() + ' sats of sub-dust/swept funds exist and an Ark send would strand them. Refresh first, or enter an amount to send spendable funds only.'
        : '';
    } else if (r === 'onchain') {
      maxBtn.style.display = offboardMax > 0 ? '' : 'none';
      maxBtn.dataset.fill = String(offboardMax);
      railHint.textContent = 'Onchain — collaborative offboard (one settlement round, ~minutes). Includes sub-dust/swept.';
      feeHint.textContent = offboardMax > 0 ? 'Max sweeps everything minus the withdraw fee.' : 'Total minus fee is below dust — cannot offboard.';
    } else {
      maxBtn.style.display = 'none';
      railHint.textContent = 'Paste an invoice, Lightning address, noffer, Ark address, or onchain address.';
      feeHint.textContent = '';
    }
  }
  // Editing the amount by hand clears the max flag — only the Max button (full
  // drain) sets it, because offboard MUST omit the amount for a true drain (a
  // numeric "max" would be treated as gross and leave a fee-sized change vtxo).
  amount.addEventListener('input', function () { maxFlag.value = ''; });
  dest.addEventListener('input', function () { maxFlag.value = ''; complain(''); update(); });
  maxBtn.addEventListener('click', function () {
    if (maxBtn.dataset.fill) amount.value = maxBtn.dataset.fill;
    maxFlag.value = '1';
  });

  // --- Scanned codes and pasted URIs: the server says what they are, and the
  // form is filled in with the bare destination and the amount asked for.
  var destError = form.querySelector('[data-dest-error]');
  var filledAmount = '';
  function complain(msg) { destError.textContent = msg; destError.hidden = !msg; }
  function fill(text) {
    return fetch('/send/parse', { method: 'POST', body: new URLSearchParams({ destination: text }) })
      .then(function (res) { return res.json(); })
      .then(function (p) {
        if (!p.ok) { complain(p.reason); return null; }
        dest.value = p.destination;
        // An amount the last code asked for doesn't carry over to this one.
        if (p.amountSats || amount.value === filledAmount) amount.value = p.amountSats || '';
        filledAmount = p.amountSats ? amount.value : '';
        maxFlag.value = '';
        complain('');
        update();
        return p;
      })
      .catch(function () { complain('Could not read that — the wallet did not answer.'); return null; });
  }
  dest.addEventListener('paste', function () {
    setTimeout(function () { if (dest.value.indexOf(':') > 0) fill(dest.value); }, 0);
  });

  var scanBtn = form.querySelector('[data-scan]');
  if (scanBtn) {
    var dialog = document.querySelector('[data-scan-dialog]');
    var video = dialog.querySelector('[data-scan-video]');
    var scan = null;
    var cameraError = function (err) {
      if (err && err.name === 'NotAllowedError') return 'No camera permission — allow the camera for Tender in the browser, or in the app settings on a phone.';
      if (err && err.name === 'NotFoundError') return 'No camera found.';
      return 'The camera did not start: ' + (err && err.message || err);
    };
    scanBtn.addEventListener('click', function () {
      var mine = scan = new AbortController();
      complain('');
      dialog.showModal();
      import('/assets/qr-scan.js')
        .then(function (m) { return m.scanQr(video, mine.signal); })
        .then(function (text) {
          if (mine.signal.aborted) return;
          dialog.close();
          return fill(text).then(function (p) {
            if (!p) return;
            // An invoice leaves nothing to type, so go on to the review page
            // (no money moves there); an address still needs its amount.
            if (!p.needsAmount) form.requestSubmit();
            else if (!p.amountSats) amount.focus();
          });
        })
        .catch(function (err) {
          if (mine.signal.aborted) return;
          dialog.close();
          complain(cameraError(err));
        });
    });
    // Cancel, Esc, a finished scan and leaving the page all end here, and the
    // camera goes off with the abort.
    dialog.addEventListener('close', function () { if (scan) scan.abort(); });
    dialog.querySelector('[data-scan-cancel]').addEventListener('click', function () { dialog.close(); });
    document.addEventListener('visibilitychange', function () { if (document.hidden && dialog.open) dialog.close(); });
  }
  update();
})();
</script>`
