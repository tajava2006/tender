# arkswapd

An atomic swap provider between Ark vtxos and Lightning — the server side of
the bridge's Lightning: **every send and every receive, any amount**
(decisions D10 and D11 in the operator's migration plan). Split out of the
Boltz fork's `SubdustAtomicRouter`, named `subdustd` until 2026-11-29 (from
when it only did sub-dust). The protocol it speaks lives in
[`packages/arkswap-core`](../arkswap-core) — the same code the bridge imports,
so the two ends cannot drift. Two scripts, picked by amount (`usesVhtlc`):

- **dust and above: the VHTLC** (`packages/arkswap-core/PROTOCOL.md`).
  Both sides have a unilateral leaf — the receiver claims on chain with the
  preimage after d_c, the sender takes it back alone after d_s > d_c — so
  neither side can keep both the payment and the coin, and an operator that
  censors one side's offchain spend doesn't win either. Each side checks the
  other's timeouts before it commits. The windows budget for an unroll of up to
  20 levels; a deeper funding coin is still used, and its on-chain fallback is
  then best-effort (no depth cap — a cap failed swaps between refreshes).
- **below dust: the 4-leaf shared vtxo** of `docs/archive/ATOMIC_SUBDUST_PLAN.md`, presigned
  claim/cancel pairs and a split delta (a VHTLC output below dust can't exist).
  Its claimer has no unilateral path: a funder who unrolls mid-payment keeps
  up to `a` — less than dust, and less than the unroll's own CPFPs.

Its REST API is `/v1/swap/{send,receive}/…` and `/v1/swap/info`, plus the `/v1/ws` push channel
(until 2026-11-29 `/v2/subdust/atomic/…` and `/v2/ws`, the Boltz fork's
paths). arkswapd imports nothing from the bridge — only `arkswap-core` (a
unit test holds that line: its image carries `packages/` alone).

## Run

```bash
bun run arkswapd <config.json>       # = bun run packages/arkswapd/main.ts <config.json>
```

Docker: build with the bridge repo root as context
(`docker build -f packages/arkswapd/Dockerfile .`), mount the config at
`/config/arkswapd.json`. The image's HEALTHCHECK probes `/healthz` on the port
in that same file.

`/healthz` is liveness only. An unreachable LND or arkd refuses new swaps on
the paths that need them; it does not restart the process, which still has
old swaps to settle and refund.

While LND doesn't answer (stopped, locked, or its certificate changed — asked
every 15 s, down after two misses), arkswapd looks down to a wallet: `init`, the
fee rule and `/v1/ws` answer 503 and the open push sockets are closed, which is
what turns the bridge's Services panel to "down". Status, fund, cancel and
settle of existing swaps keep answering. The log says `lnd stopped answering`,
then `lnd answers: taking swaps`.

The API carries no authentication, and doesn't need it to be served in public:
every call that moves money is gated by the protocol, not by who asks — `fund`
pays only against a verified funding on arkd, `cancel` needs the funder's
presigs and a dead payment, `settle` needs the preimage (and only settles our
own hold invoice), and receive funds only once a real HTLC is held. A shared
secret would be no gate anyway: a wallet's default URL is public code. What a
public deployment does need is a reverse proxy with per-IP rate limits — `init`
costs LND work for free (a receive holds an invoice subscription for the whole
window). The operator API (below) is a separate listener on the container's
127.0.0.1, never reachable through the API port.

Any origin may call it: every response carries `Access-Control-Allow-Origin: *`,
and `OPTIONS` answers the preflight a JSON POST needs (cached 2 h; the bridge
names no content type and so needs none — nobody here looks at it). A wallet in
a browser page, or the bridge's Android worker, is a cross-origin caller, and
with no cookies or other ambient credentials a wildcard exposes nothing curl
couldn't get. A reverse proxy in front must pass these headers through, not add
its own: two `Access-Control-Allow-Origin` headers fail the check.

`GET /v1/swap/info` → `{network, arkSignerPubkey}`: the Ark server this
arkswapd swaps on, named by arkd's signer key (503 while arkd is unreachable).
A wallet pairs on it — the bridge's `/setup` refuses an arkswapd whose key
isn't its Ark server's, since a swap funded on another Ark server is invisible
here and waits for its refund.

It also serves `send`: our Ark key, script version, fee percent, send window,
pay margin, block time, and our clock (`nowSecs`). With those a wallet computes
the offer `/send/init` would give (`sendOffer` in arkswap-core, which both ends
run) and can open a send with `/send/open`. They change only with a restart, and
a restart drops the push channel, which is how a wallet knows to read them again.

## Send API (ARK → LN)

The request and response shapes are the Boltz fork's. Errors come back as
`{ error }`, 400 unless noted. Both inits take the client's `scriptVersion`
(the swap scripts' hashlock version, arkswap-core `PROTOCOL.md`): a swap opens
only on the current one, which the answer and the status echo, and any other is
refused with "update the wallet" before anything is minted or funded.

| endpoint | does |
|---|---|
| `POST /v1/swap/send/init` `{invoice, userPubkey, scriptVersion}` | `{swapId, boltzPubkey, refundLocktime, exitDelay, boltzScriptDelay, feeSats, dust, vtxoMin, script, scriptVersion, vhtlc?}`. `script` is `vhtlc` (dust+) or `atomic4`; a VHTLC comes with its three CSV delays. T is sized from a route measurement, capped by `sendWindowSecs` — except for one of our own receive invoices (below). Calling it again for an unfunded invoice returns the same swap. An own invoice that is no longer payable (paid, being paid, expired) is refused here, before anything is funded |
| `POST …/send/open` `{swapId, invoice, userPubkey, scriptVersion, refundLocktime, feeSats, arkTx, checkpoints, digest}` | `init` and the funding's submit in one request. The wallet picks the id (32 hex), T and the fee, and hands over the signed ark tx with **unsigned** checkpoints. Everything that could speak against the swap is checked first; then the row is written, the tx goes to arkd under the wallet's `X-Digest`, and arkd's answer comes back as it is, status and body. An error with `refused: true` says nothing went to arkd. One without it (502: arkd gave no answer) leaves that open. The same request again is the same swap |
| `POST …/send/fund` `{swapId, presigs?, fundingOutpoint?}` | Finds the funding through arkd's indexer — for up to 5 s, since the wallet calls this while its finalize is still on the way (at most 32 requests wait at once; past that it looks once) — verifies it (and the presigs — a VHTLC has none), pays, then claims. Returns `{status:'claimed', preimage, claimTxid}` or `{status:'failed', error}` |
| `POST …/send/cancel` `{swapId, fundingOutpoint, outputs, signOnly: true}` | Our two signatures on the funder's unwind, only when the cancel gate says the payment is dead: `{status:'cancelled', cosig}`. The funder submits it. The swap is closed before they are returned, and asking again returns them again. Otherwise `{status:'refused', error}`. A wallet from before `signOnly` sends `presigs` instead, and we submit: `{status:'cancelled', cancelTxid}` |
| `GET …/send/status?swapId=` | `{state, preimage?}` |
| `GET …/send/fees` | `{feePercent}` — the fee rule (`feeSats = ceil(a × feePercent / 100)`, frozen per swap at init), so a client can price a send before init. arkswapd pays the routing out of it |

Where this differs from the fork:

- **`fund` answers 503 when the LN outcome is unknown.** That happens when the
  payment stream dropped, or LND refused the request before sending anything.
  The swap stays `ln_inflight`, and `resolveInflight` decides it from LND's own
  record (`trackPayment` snapshot): never sent or FAILED → `failed`,
  SUCCEEDED → claim with LND's preimage, still in flight → ask again later.
  The bridge already treats a non-2xx `fund` as "poll the status endpoint".
- **Fund, cancel and resolve take a per-swap lock.** A cancel that arrives
  while a `fund` has not reached LND yet is refused. In the fork, LND had no
  record at that moment, so the gate allowed the unwind, and the payment
  then went out with nothing left to claim.
- **Fee and exit delay are frozen at init.** The presigned split is rebuilt
  from the stored row, not from current config or arkd info.
- **`open` is a shortcut, not a second protocol.** It refuses where `init` would
  do something cleverer, and the wallet then calls `init`: a T more than two
  minutes off ours, another fee, another script (keys, delays, version), an own
  receive invoice. T is looked at last, right before the submit, so a request
  that sat somewhere for minutes is never submitted after the wallet gave up on
  it. Nothing is paid here: that is `fund`, with all of its checks. To switch it
  off, answer 404 for the path in the reverse proxy; put it under the same rate
  limit as `init`.

## Receive API (LN → ARK)

| endpoint | does |
|---|---|
| `POST …/receive/init` `{amount, paymentHash, userPubkey, scriptVersion, descriptionHash?, description?}` | `{swapId, invoice, script, scriptVersion}`: a hold invoice for any positive amount (D10). `description` is the memo, refused beside `descriptionHash` (BOLT11 carries one or the other). 503 when the float cannot fund the amount right now. Final CLTV is `⌈receiveWindow / blockTime⌉ + 18`, so the held HTLC outlives T (F10). The same hash returns the same invoice while it is unpaid (F17) |
| `GET …/receive/status?swapId=` | `{state, fundingOutpoint?, presigs?, boltzPubkey, refundLocktime, exitDelay, boltzScriptDelay}`, which is what the receiver needs to verify and claim |
| `POST …/receive/settle` `{swapId, preimage}` | `{settled: true}`. Settling again is idempotent (F12) |

Once the payer's HTLC is held, arkswapd funds the shared vtxo from its float.
It spends coins whole, ascending, and adopts a coin already on the shared
script after a crash (F15). The tx is on the row (`funding_tx`) before it goes
out, so one that arkd accepted and we never finalized is finished rather than
funded again. Then it presigns the claim. Detection is a
subscription (fast path); the resume pass (`resumeInvoiceIssued`) covers
restarts (F14).

Two additions over the fork:

- **init answers 503 when the float cannot fund the amount now.** No invoice
  is issued that nobody could fund.
- **An accepted HTLC that provably cannot be funded is cancelled at once.**
  The payer gets the HTLC back immediately. The fork held it until LND
  timed it out.

## One user paying another (`lnd/internal.ts`)

Users of one arkswapd pay each other's invoices without Lightning — a receive's
607-block final CLTV doesn't fit under a send's cap. `InternalLightning` wraps
LND for the send and receive services and the on-chain executor; for any other
invoice it passes straight through.

That includes an invoice the same LND issued for something else (a Lightning
address on the node): LND pays it out and back through a peer
(`allow_self_payment`). It needs a peer that forwards over the channel the HTLC
came in on — CLN does, LND only with `allow-circular-route` — or two channels
that make a loop, with the amount available on both sides; otherwise the send
fails and is refunded.

- `/send/init` on an own receive's invoice (same BOLT11, either case) sizes T
  past that receive's preimage horizon (`receivePreimageHorizon` + payMargin,
  ~91 h on mainnet), not from a route, and not capped by `sendWindowSecs`.
- `/send/fund` marks the receive as this send's (`internal_send`, once, only
  while the receive is `invoice_issued` and the real invoice OPEN), cancels the
  real hold invoice and funds the receive from the float. It then waits up to
  60 s for the receiver's claim: claimed → `{status:'claimed', preimage}` as
  usual; not yet → 503 "outcome unknown", and the scanner's `resolveInflight`
  claims once the receiver does.
- LND's answers are read off the two rows (send `ln_inflight` + receive unpaid
  or funded → IN_FLIGHT; receive settled → SUCCEEDED with its preimage;
  receive failed or refunded → FAILED), so the cancel gate, scanner and
  executor work unchanged. The real hold invoice is only ever cancelled.
- The fee is the ordinary send fee.
- The store keeps one send and one receive per payment hash (`UNIQUE
  (payment_hash, direction)`, migration v4 — before it, the payer's `/send/init`
  hit the receive's row).

The timing, and why each side stays safe: `packages/arkswap-core/PROTOCOL.md`
"One user paying another".

## Push channel

`/v1/ws` on the API port serves the subset of the Boltz sidecar's `swap.update`
WebSocket that the bridge's client (`src/atomic/push_ws.ts`) speaks. The
client derives `${arkswapdUrl}/v1/ws`, so the bridge needs no separate setting
for it. On a subscribe, arkswapd replays the current
status of every known id, then pushes each transition. It is purely an
accelerator: the bridge's 30s reconciler stays the source of truth. Limits:
100 ids per message, 1,000 subscriptions per connection.

## Scanner (durable path)

The request handlers and the invoice subscription are fast paths. On boot and
every 60s, `scanner.ts` walks the non-terminal rows and pushes each one forward
from chain and LND state alone, under the per-swap lock:

| rows | action |
|---|---|
| send `ln_inflight` | `resolveInflight`: paid → claim with LND's preimage, dead → `failed` (F6, F25) |
| receive `invoice_issued` | held → fund, cancelled → `failed` (F14) |
| receive `funded` | Spent by the user's claim → harvest the preimage from that tx and settle (F1). Unspent and **chain MTP > T** → refund to our script, then cancel the hold invoice (F2). Every refund attempt is verified through the indexer; an ACK that never registers re-mints a fresh txid |
| receive `refund_wait` | Cancel the hold invoice and finish. Retried until LND answers (F16) |

A pass is skipped while the previous one is still running (F13). An unknown
MTP refunds nothing.

## On-chain enforcement (VHTLC)

The VHTLC's unilateral paths only matter if someone acts on them. With a
`chain` backend configured, the executor (`onchain.ts`) does, every scanner pass:

- **detects an unroll** of a swap's VHTLC — its txid on chain (earliest, and
  works with arkd gone) or arkd's unrolled flag — and pushes the rest of the
  unroll itself (`Unroll.Session`, CPFPs from the fuel address);
- **send** (we are the receiver): if LND paid, claims on chain with the
  preimage after d_c; never paid → nothing of ours, the funder refunds;
- **receive** (we are the sender): the user's on-chain claim shows the
  preimage → settle the hold invoice at once; no claim → take the VHTLC back
  after d_s and cancel the HTLC only once that refund is confirmed;
- watches its own spend until confirmed, re-broadcasts with a higher fee when
  it sits or a counterparty spend competes;
- **sweeps our own coins an unroll dragged on chain**: the Ark tx that funds a
  VHTLC carries our change, and whoever unrolls the VHTLC puts it on chain
  too. arkd's `spendableOnly` omits unrolled vtxos, so they are read from the
  script's full history (every 10 min, and right after an unroll we saw) and
  swept to the fuel address after the exit delay.

**Fuel:** a P2TR of the arkswapd key, logged at boot with its balance (a
warning when empty). It pays unroll CPFPs and receives what the executor takes
on chain. Keep a little there — without it a deadline-bound unroll can't move.
Without `chain` at all, boot warns and an unrolled VHTLC goes unenforced.

Reading the fuel's coins (each CPFP, `balance`, `onchain utxos`/`send`/`sweep`):
bitcoind has no address index, so by default it is `scantxoutset` — the whole
UTXO set, minutes on mainnet. With `chain.bitcoind.wallet` (below) it is a
watch-only wallet holding just the fuel address: the wallet says which outputs
ever paid it, `gettxout` says which are still unspent on chain (the scan's
answer, not the wallet's own spent-tracking — that keeps a coin "spent" by a
CPFP child the mempool evicted). Boot checks the wallet against one scan and
keeps scanning, with a warning, if it doesn't watch the address or misses a
coin; a wallet that stops answering falls back to the scan per read.

## Operator CLI (`arkswap-cli`)

What arkswapd holds and moving it, `lncli`-style. The CLI is a thin client:
every command is one call to the running daemon's admin API, which owns the
key and the float lock — a send takes the float's coins under the same lock
receive funding and renewal use, so it can't spend a coin a receive is being
funded with.

```sh
docker exec -it arkswapd arkswap-cli help            # every command
docker exec -it arkswapd arkswap-cli help ark send   # one command, in detail
```

On the host, an alias saves typing (`docker exec` needs `-it` to ask before
sending): `alias arkswap-cli='docker exec -it arkswapd arkswap-cli'`.

| command | does |
|---|---|
| `getinfo` | network, arkd / LND / chain backend, the two addresses, knobs, swap counts |
| `balance` | float (spendable / recoverable / unrolled / what a receive could use now), fuel, LN channels (local = sends, remote = receives), money in unfinished swaps |
| `swaps [--direction] [--state] [--limit]` · `swap <id\|hash>` | recent swaps / one swap row |
| `ark address` · `ark vtxos [--all]` | the float's top-up address / its coins (state, batch expiry) |
| `ark send <ark-addr> <sats>` | offchain send, our coin selection (no sub-dust change), no fee |
| `ark sweep <ark-addr>` | every spendable coin, no change |
| `ark offboard <btc-addr> <sats\|all>` | collaborative exit in a round; arkd's onchain-output fee comes on top of `<sats>`, out of the total with `all` |
| `ark refresh [--all] [--split <n>]` | renew now: the coins due (what the automatic renewal does), or every coin. Not due yet → arkd's price, and a question |
| `onchain address` · `utxos` · `feerate` | the fuel address / its coins / the backend's estimate |
| `onchain send <btc-addr> <sats> [--fee-rate]` | exact fee, change home (under dust → fee), RBF |
| `onchain sweep <btc-addr> [--fee-rate]` | every fuel coin, one output = total − rate × vsize of that exact tx |

- **Spending commands print their plan, then ask.** `--dry-run` stops at the
  plan; `--yes` skips the question (required when stdin isn't a terminal).
- **The fuel pays unroll CPFPs.** `onchain send/sweep` warn when they empty it,
  and refuse while a swap is being enforced on chain (`--force` overrides).
- **Renewal is automatic** (the scanner, every pass, at the float renewal
  threshold — ≈ 3.1 d of batch life on mainnet). `ark refresh` only runs it now;
  `--all` is free once one coin is inside arkd's expiry gap. Before that our arkd
  takes a round for its withdrawal fee (one fee, however many coins come back):
  the free one is tried first, then the CLI shows the price and asks; `--yes`
  pays without asking. The fee comes off the largest coin. Nothing automatic pays.
- **A round takes 50 coins**: the real ones first, then sub-dust change, largest
  first. What didn't fit (`left` in the output) rides the next round; sub-dust
  alone gets none from arkd for free.
- **Output is JSON** (sats as integers), so it pipes into `jq`.

How it is reached: the admin API listens on **127.0.0.1 inside the container**
only (`config.admin.port`, default 9011) — other containers on the network can't
reach it — and wants the cookie arkswapd writes at boot beside its database
(`arkswapd.cookie`, mode 600, removed at shutdown), like bitcoind's `.cookie`.
The CLI finds both through `/config/arkswapd.json` (`--config` to point
elsewhere).

## Ark key

arkswapd has its own key and its own float. It funds every receive from that
float, and send proceeds (`a` + fee) land back on it, so sends refill what
receives spend. The float has to cover the largest receive you expect
(amount + dust in eligible coins).

```bash
bun run arkswapd:keygen /data/arkswapd.key   # once; refuses to overwrite
```

- **Back the file up.** It is a hex secret with mode 600, and the only copy.
- **Boot never creates a key.** A missing or malformed file refuses boot. A
  wrong volume mount must not silently start a fresh, empty wallet.
- **Top-up address:** logged at boot (`receive/top-up address …`) once arkd
  answers.
- **Exit delay:** the key's script uses arkd's advertised exit delay. The
  Boltz fork's 605184 override existed only because it shared fulmine's key.
- **Funding:** a receive spends the smallest eligible coins whole, ascending,
  until `dust + a` is covered. Eligible means spendable, at least dust, and
  outliving T plus the margin.
- **Renewal:** a float coin renews at `floatRenewThresholdSecs` of batch life
  left — 1.25 × what a VHTLC receive needs (its T + the on-chain margin),
  never below two receive windows; ≈ 3.1d on mainnet. It has to stay inside
  arkd's expiry gap, or arkd defers the renewal. Only a real coin (at least
  dust, not swept) nearing that point starts one: the sub-dust change and any
  swept coin ride along with it, so a float holding only those asks arkd for
  nothing (arkd would defer such a round every pass).

## LND

Direct gRPC (`packages/arkswapd/lnd/client.ts`, protos vendored from LND v0.21.5-beta),
the same RPCs the Boltz fork used. Give it a least-privilege macaroon:

```bash
lncli bakemacaroon invoices:read invoices:write offchain:read offchain:write info:read onchain:read \
  --save_to arkswapd.macaroon
```

- **Dialing by IP works.** Bun refuses an IP as the TLS server name, so for an
  IP socket the client names the cert `localhost`, which every LND cert
  carries. The cert file is still the only trusted root.
- **`onchain:read` is for the clock.** It lets arkswapd read block headers
  (chainkit) to compute the chain's median time past. arkd enforces refund
  CLTVs against MTP, and wall clock runs ahead of it. The macaroon still
  cannot create addresses or send coins.
- **Boot checks the chain.** If LND reports a different chain than
  `config.network`, the process exits. An unreachable LND does not stop boot.
- **A thrown `sendPayment` is not a failure.** Only a returned `FAILED` is
  terminal. A throw can be a dropped stream with the HTLC still in flight, or
  a request LND refused before sending anything. Look the payment up with
  `trackPayment` to tell which.
- **Cancel gate** (`cancel_gate.ts`): co-signing a failed send's unwind is
  allowed only when LND says the payment is terminally `FAILED`, or that it
  never saw the hash. An unreachable or hung LND refuses: every unary call
  and snapshot has a deadline.

Regtest check (arkade-regtest stack running):

```bash
ARKSWAPD_LND_CERT=… ARKSWAPD_LND_MACAROON=… [ARKSWAPD_LND_PEER_CERT=…] bun run test:regtest
```

## Config

One JSON file, no env vars. Unknown keys are rejected, so a misspelled knob
fails boot instead of silently falling back to its default. Boot also refuses
when the LND cert, macaroon or key file is unreadable.

```json
{
  "network": "bitcoin",
  "arkdUrl": "http://arkd:7070",
  "lnd": {
    "socket": "172.28.0.1:10009",
    "certPath": "/lnd/tls.cert",
    "macaroonPath": "/secrets/arkswapd.macaroon"
  },
  "keyPath": "/data/arkswapd.key",
  "dbPath": "/data/arkswapd.sqlite",
  "http": { "host": "0.0.0.0", "port": 9010 },
  "logLevel": "info",
  "chain": {
    "bitcoind": { "url": "http://172.28.0.1:8332", "user": "arkswapd", "passwordPath": "/secrets/bitcoind.password", "wallet": "arkswapd-fuel" }
  },
  "swap": {
    "sendWindowSecs": 324000,
    "receiveWindowSecs": 21600,
    "payMarginSecs": 600,
    "blockTimeSecs": 600,
    "sendFeePercent": 0.5
  }
}
```

Required: `network`, `arkdUrl`, `lnd.*`, `keyPath`, `dbPath`. `http` defaults to
`127.0.0.1:9010` (set `0.0.0.0` in a container), `logLevel` to `info`, and every
`swap` knob to the value below.

`admin` is `{ "port": 9011 }` by default — the operator CLI's API, always on the
container's 127.0.0.1.

`chain` is exactly one of `bitcoind` (JSON-RPC; needs `txindex=1` — the
executor looks transactions up by txid — and finds spenders by scanning blocks)
or `esplora` (`{ "url": … }`; must name spenders, as mempool.space does). The
bitcoind password lives in its own file, read at boot. Optional, but without it
the VHTLC's on-chain paths go unenforced.

`chain.bitcoind.wallet` (optional) names a watch-only wallet on that node that
holds the fuel address — fuel reads come from it instead of a UTXO-set scan
(see Fuel). Once, with the node's own credentials:

```sh
bitcoin-cli -named createwallet wallet_name=arkswapd-fuel disable_private_keys=true blank=true load_on_startup=true
bitcoin-cli getdescriptorinfo "addr(<fuel address>)"     # → "descriptor": "addr(…)#checksum"
bitcoin-cli -rpcwallet=arkswapd-fuel importdescriptors '[{"desc":"addr(…)#checksum","timestamp":"now"}]'
```

`"now"` finds no coin older than two hours: if the fuel already holds some,
give the time of the first deposit instead (or `rescanblockchain <height>`
after). Restart arkswapd — the check runs at boot and logs `fuel reads come
from wallet …` or why not. Its RPC user needs `getaddressinfo` and
`listsinceblock` on top of the rest; bitcoind's whitelist is per method, not
per wallet, so they read every wallet loaded on the node (history, never keys
or spends).

### Knobs (`swap` block)

Defaults are the tuned mainnet values. How each couples to the rest of the
stack (arkd's gap, the bridge's refresh window) is the operator workspace's
`SETTINGS.md`.

| key | default | meaning |
|---|---|---|
| `sendWindowSecs` | 324000 (90h) | ceiling of the send's T. T is sized per invoice from a `queryRoutes` measurement (route + 36 blocks, at least 1 h) and falls back to this when the measurement fails. Bounds the LN pay budget: `cltvLimit = (T − payMargin) / blockTime`. Above the bridge's 96 h the bridge refuses the offer |
| `receiveWindowSecs` | 21600 (6h) | how long a receive's invoice stays payable. The VHTLC's T adds the claim window to it (PROTOCOL.md R1); a sub-dust receive's T is this. The float renewal threshold derives from it |
| `payMarginSecs` | 600 | send: no new LN pay starts within this many seconds of T. Sub-dust receive: a funding input must outlive T by this much |
| `blockTimeSecs` | 600 | seconds per block for the cltv ⇄ time conversion of the LN budget |
| `sendFeePercent` | 0.5 | send fee, `feeSats = ⌈a × pct / 100⌉`, frozen at init, added to arkswapd's output; routing is paid out of it |

Boot-time checks:

- **Refused:** `payMarginSecs >= sendWindowSecs` (no LN budget left, every send would fail), non-integer or non-positive windows, `sendFeePercent` outside `[0, 100)`.
- **Warned (mainnet only):** a send cltv budget under 288 blocks (long routes become NO_ROUTE), `sendFeePercent` 0 (we would front routing fees for free).

`payMarginSecs >= receiveWindowSecs` is allowed: receive uses the margin only as
funding headroom (the regtest drills run 60/60).
