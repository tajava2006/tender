import { canRecoverOnchain, canSpendOffchain, isSubdust, isVtxoExpiringSoon, type ExtendedVirtualCoin, type RenewalSplitContext } from '@arkade-os/sdk'
import { MAX_ROUND_INPUTS, isNotYetDue, offersEarlyRefresh, quoteEarlyRefresh, type EarlyRefreshQuote } from 'arkswap-core'
import type { Logger } from './log.ts'

// The float's upkeep. Every receive is funded from arkswapd's own coins
// (D10), and a coin past its batch expiry is swept by arkd: it can no longer
// fund anything until it is recovered in a round, so a float nobody renews
// turns every receive into a 503 one tree-expiry after the last top-up. The
// Boltz fork never had this problem because fulmine renewed its wallet.
//
// Renewal goes through the SDK's own VtxoManager (settlementConfig: false — we
// call it, it never runs by itself) with a split that keeps the float's
// SHAPE: receives spend whole coins, so one consolidated coin would let only
// one receive be in flight at a time.

/**
 * Serializes everything that picks float coins: receive funding and renewal.
 * Without it the two can pick the same coin — arkd then accepts one spend and
 * rejects the other, and a renewal round could fail for a coin a receive just
 * spent. Funding holds it for one offchain tx; renewal for one round.
 */
export class FloatLock {
  private tail: Promise<unknown> = Promise.resolve()

  run<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.tail.then(fn, fn)
    this.tail = next.catch(() => {})
    return next
  }
}

/**
 * Pieces for a renewal of `values` (the due coins) out of `ctx.subtotal`: one
 * output per coin of at least dust, at its own value; sub-dust value and any
 * fee difference fold into the largest piece; past `maxOutputs` the smallest
 * pieces merge. Every piece stays >= dust and the pieces sum to the subtotal
 * (net of the per-output fee the context reports). Pure, so it is tested
 * without a round.
 */
export function shapePlan(values: readonly number[], ctx: Pick<RenewalSplitContext, 'subtotal' | 'dust' | 'outputFeeOn' | 'hasAssets'>, maxOutputs: number): bigint[] {
  const dust = ctx.dust
  if (ctx.hasAssets) return [ctx.subtotal]
  let pieces = values.map(BigInt).filter((v) => v >= dust).sort((a, b) => (a < b ? 1 : a > b ? -1 : 0))
  if (pieces.length === 0) return [ctx.subtotal]
  while (pieces.length > maxOutputs) {
    const a = pieces.pop()!
    pieces[pieces.length - 1]! += a
    pieces.sort((x, y) => (x < y ? 1 : x > y ? -1 : 0))
  }
  // Fit to what the inputs are worth: output fees come out of the subtotal.
  const fees = pieces.reduce((n, p) => n + ctx.outputFeeOn(p), 0n)
  const target = ctx.subtotal - fees
  const diff = target - pieces.reduce((n, p) => n + p, 0n)
  pieces[0]! += diff
  // A fee bigger than the largest piece's margin: merge down until it fits.
  while (pieces.length > 1 && pieces[0]! < dust) {
    const a = pieces.pop()!
    pieces[0]! += a
  }
  return pieces
}

/**
 * `n` even pieces of the round's subtotal (net of the per-output fees), each at
 * least dust — fewer when the subtotal can't give `n` that size. The operator's
 * reshape (arkswap-cli ark refresh --split): receives spend whole coins, so a
 * float squeezed into one coin (an offboard's change) can fund one at a time.
 */
export function evenPlan(ctx: Pick<RenewalSplitContext, 'subtotal' | 'dust' | 'outputFeeOn' | 'hasAssets'>, n: number): bigint[] {
  if (ctx.hasAssets || n <= 1) return [ctx.subtotal]
  for (let k = Math.floor(n); k > 1; k--) {
    const fees = ctx.outputFeeOn(ctx.subtotal / BigInt(k)) * BigInt(k)
    const net = ctx.subtotal - fees
    const each = net / BigInt(k)
    if (each < ctx.dust) continue
    const pieces = Array.from({ length: k }, () => each)
    pieces[0]! += net - each * BigInt(k)
    return pieces
  }
  return [ctx.subtotal]
}

/**
 * Whether a renewal of `due` can get a round from arkd. The SDK counts every
 * sub-dust coin as due and every swept one as recoverable, but arkd's expiry
 * gap admits an intent only when some input is a real coin — offchain-
 * spendable (so not swept: sub-dust is swept from birth), at least dust —
 * nearing expiry; the rest ride along (SUBDUST_GRIEFING.md in the operator
 * workspace). Without such a coin the round is deferred, so asking every pass
 * only fills the log; the riders go with the next real renewal. The bridge's
 * auto-refresh asks the same question (src/auto_refresh.ts needsRefresh).
 */
export function renewalAnchored(due: readonly ExtendedVirtualCoin[], dust: bigint, thresholdMs: number, now = new Date()): boolean {
  return due.some((v) => canSpendOffchain(v, { timestamp: now }) && !isSubdust(v, dust) && isVtxoExpiringSoon(v, thresholdMs))
}

/**
 * The coins one round takes out of `due`: the real ones first, soonest expiry
 * first, then what can only ride along, largest first, up to the cap. Left to
 * itself the SDK puts swept coins first, and sub-dust is swept from birth — 50
 * payments' worth of change filled the round, the coin arkd admits it for
 * stayed out, and the renewal was deferred on every pass. Riders past the cap
 * go with the next one.
 */
export function roundCoins(due: readonly ExtendedVirtualCoin[], dust: bigint, now = new Date()): ExtendedVirtualCoin[] {
  const real = (v: ExtendedVirtualCoin) => canSpendOffchain(v, { timestamp: now }) && !isSubdust(v, dust)
  const expiry = (v: ExtendedVirtualCoin) => v.expiresAt?.getTime() ?? Number.MAX_SAFE_INTEGER
  return [
    ...due.filter(real).sort((a, b) => expiry(a) - expiry(b)),
    ...due.filter((v) => !real(v)).sort((a, b) => b.value - a.value),
  ].slice(0, MAX_ROUND_INPUTS)
}

/** Swept or expired float coins worth recovering on their own: dust or more (sub-dust waits for a renewal to ride). */
export function recoverableAtLeastDust(coins: readonly ExtendedVirtualCoin[], dust: bigint, now = new Date()): boolean {
  return coins.some((v) => canRecoverOnchain(v, { timestamp: now }) && !isSubdust(v, dust))
}

export interface RenewNowOptions {
  /** Every coin, not just the due ones. */
  all: boolean
  /** Reshape into this many even coins. */
  split?: number
  /** The fee the operator agreed to pay arkd if the refresh is not due yet. */
  payFeeSat?: number
}

/** What the operator's refresh came to: a round, or the price of one that isn't due. */
export type RenewNowResult =
  /** `left`: coins past the round's cap, for the next one. */
  | { round: string; coins: number; sats: number; outputs: string; feeSat?: number; left?: number }
  | { notYetDue: string; offer: { coins: number; sats: number; feeSat: number; receiveSat: number; outputs: string[] } }

export interface FloatManager {
  /** The SDK wallet over the float (the operator CLI's sends and offboards). */
  wallet?(): Promise<import('@arkade-os/sdk').Wallet>
  getExpiringVtxos(thresholdMs?: number): Promise<ExtendedVirtualCoin[]>
  /** Renew exactly these coins (those still unspent), in one round. */
  renewVtxos(
    coins: readonly ExtendedVirtualCoin[],
    options?: { thresholdSeconds?: number; split?: { maxOutputs: number; plan(ctx: RenewalSplitContext): readonly bigint[] } },
  ): Promise<string>
  recoverVtxos(): Promise<string>
  /** The price of a round for `coins` before any of them is due (null = arkd has none). */
  quoteEarly?(coins: readonly ExtendedVirtualCoin[]): Promise<EarlyRefreshQuote | null>
  /** Exactly these coins into these amounts on our own address; what is missing is the fee. */
  settle?(inputs: EarlyRefreshQuote['inputs'], amounts: readonly bigint[]): Promise<string>
}

/** One renewal pass, run from the scanner. Never throws — upkeep failing must not stop the swap scan. */
export class FloatRenewer {
  constructor(
    private readonly d: {
      manager: FloatManager
      lock: FloatLock
      /** Renew a coin once its batch has less than this left. */
      /** Seconds of batch life left at which a coin renews; may need arkd's info (read per pass). */
      thresholdSecs: number | (() => Promise<number>)
      /** arkd's dust (read per pass — arkd may be down at boot). */
      dust: () => Promise<bigint>
      /** Most outputs one renewal creates (arkd bounds a round's weight). */
      maxOutputs?: number
      log: Logger
    },
  ) {}

  /**
   * The operator's refresh (arkswap-cli ark refresh): the coins due now, as the
   * pass would — or `all` of them, each into a fresh batch at its own value.
   * Throws (unlike pass) so the CLI shows why nothing happened.
   *
   * Free first, always. arkd defers an intent with no coin inside its expiry
   * gap, but our arkd takes one then for its withdrawal fee (arkswap-core's
   * early_refresh.ts): that comes back as an offer, and is paid only on a call
   * that agrees to it (`payFeeSat`, the most it may cost). pass() never pays.
   */
  async renewNow({ all, split, payFeeSat }: RenewNowOptions): Promise<RenewNowResult> {
    const { manager, lock, log } = this.d
    const thresholdSecs = all ? 100 * 365 * 86_400 : await this.threshold()
    const maxOutputs = this.d.maxOutputs ?? 16
    return lock.run(async () => {
      const due = await manager.getExpiringVtxos(thresholdSecs * 1000)
      if (due.length === 0) throw new Error(all ? 'the float holds no renewable coin' : `no coin is due (renewal threshold ${thresholdSecs}s of batch life left) — use --all to renew every coin`)
      const picked = roundCoins(due, await this.d.dust())
      const values = picked.map((v) => v.value)
      const outputs = split ? `${split} even coins (fewer if a piece would be under dust)` : 'each coin at its own value'
      let refusal: string
      try {
        const round = await manager.renewVtxos(picked, {
          thresholdSeconds: thresholdSecs,
          split: {
            maxOutputs: Math.max(maxOutputs, split ?? 0),
            plan: (ctx) => (split ? evenPlan(ctx, split) : shapePlan(values, ctx, maxOutputs)),
          },
        })
        const sats = values.reduce((n, v) => n + v, 0)
        log.info(`float: operator renewed ${picked.length} coin(s) (${sats} sats) in round ${round}${split ? `, split into ${split}` : ''}`)
        return { round, coins: picked.length, sats, outputs, ...(due.length > picked.length ? { left: due.length - picked.length } : {}) }
      } catch (e) {
        refusal = (e as Error).message
        if (!offersEarlyRefresh(refusal) || !manager.quoteEarly || !manager.settle) throw e
      }

      const quote = await manager.quoteEarly(due)
      if (!quote) throw new Error(refusal)
      const coins = quote.inputs.length
      if (!quote.enough) {
        throw new Error(
          `not due yet, and refreshing early takes at least ${quote.minInputSat} sats: arkd's fee (${quote.minInputSat - quote.dustSat}) plus the ${quote.dustSat} a coin has to hold — these coins are worth ${quote.inputSat}`,
        )
      }
      // The fee covers the whole round: arkd charges no more for several outputs.
      const ctx = {
        subtotal: BigInt(quote.receiveSat),
        dust: BigInt(quote.dustSat),
        outputFeeOn: () => 0n,
        hasAssets: quote.inputs.some((v) => (v.assets?.length ?? 0) > 0),
      }
      const pieces = split ? evenPlan(ctx, split) : shapePlan(quote.inputs.map((v) => v.value), ctx, maxOutputs)
      if (payFeeSat === undefined || quote.feeSat > payFeeSat) {
        return {
          notYetDue:
            payFeeSat === undefined
              ? "no coin is near expiry, so arkd won't refresh these for free yet — it will for a fee"
              : `the price went up from the ${payFeeSat} sats agreed to — nothing was paid`,
          offer: { coins, sats: quote.inputSat, feeSat: quote.feeSat, receiveSat: quote.receiveSat, outputs: pieces.map(String) },
        }
      }
      const round = await manager.settle(quote.inputs, pieces)
      log.info(`float: operator paid ${quote.feeSat} sats to renew ${coins} coin(s) (${quote.inputSat} sats) early in round ${round}${split ? `, split into ${split}` : ''}`)
      return { round, coins, sats: quote.inputSat, outputs, feeSat: quote.feeSat }
    })
  }

  private async threshold(): Promise<number> {
    return typeof this.d.thresholdSecs === 'number' ? this.d.thresholdSecs : await this.d.thresholdSecs()
  }

  async pass(): Promise<{ renewed?: string; recovered?: string }> {
    const { manager, lock, log } = this.d
    const out: { renewed?: string; recovered?: string } = {}
    let due: ExtendedVirtualCoin[]
    let dust: bigint
    let thresholdSecs: number
    try {
      thresholdSecs = await this.threshold()
      ;[due, dust] = await Promise.all([manager.getExpiringVtxos(thresholdSecs * 1000), this.d.dust()])
    } catch (e) {
      log.warn(`float: cannot read the float, retrying next pass: ${(e as Error).message}`)
      return out
    }
    if (renewalAnchored(due, dust, thresholdSecs * 1000)) {
      try {
        const coins = roundCoins(due, dust)
        const values = coins.map((v) => v.value)
        out.renewed = await lock.run(() =>
          manager.renewVtxos(coins, {
            thresholdSeconds: thresholdSecs,
            split: { maxOutputs: this.d.maxOutputs ?? 16, plan: (ctx) => shapePlan(values, ctx, this.d.maxOutputs ?? 16) },
          }),
        )
        log.info(`float: renewed ${coins.length} coin(s) (${values.reduce((n, v) => n + v, 0)} sats) in round ${out.renewed}`)
        // The swept and sub-dust coins rode along: nothing is left to recover.
        return out
      } catch (e) {
        const msg = (e as Error).message
        if (isNotYetDue(msg) || /below dust threshold/i.test(msg)) log.debug(`float: renewal not admitted yet: ${msg}`)
        else log.warn(`float: renewal failed, retrying next pass: ${msg}`)
      }
    }
    // Coins already swept (arkswapd was down past an expiry): back into a fresh
    // batch. Only a real coin is worth a round of its own — and arkd's expiry
    // gap still defers one with nothing near expiry beside it; then it rides
    // the next renewal, like the sub-dust change does.
    if (recoverableAtLeastDust(due, dust)) {
      try {
        out.recovered = await lock.run(() => manager.recoverVtxos())
        log.info(`float: recovered swept coins in round ${out.recovered}`)
      } catch (e) {
        const msg = (e as Error).message
        if (isNotYetDue(msg) || /no recoverable vtxos|dust threshold/i.test(msg)) log.debug(`float: recovery not admitted yet: ${msg}`)
        else log.warn(`float: recovery failed: ${msg}`)
      }
    }
    return out
  }
}

/**
 * The SDK wallet + VtxoManager over arkswapd's own key, built on first use: the
 * scanner runs from boot, arkd may not answer yet, and a renewal that cannot
 * start yet just retries next pass. The wallet must land on exactly the
 * script arkswapd funds from — otherwise renewed coins would leave the float
 * (still ours, but invisible to funding) — so a mismatch disables renewal.
 */
export function lazyFloatManager(deps: {
  identity: import('@arkade-os/sdk').SingleKey
  operator: import('@arkade-os/sdk').OperatorProvider
  indexer: import('@arkade-os/sdk').IndexerProvider
  /** arkswapd's own funding address (ArkSigner.receiveAddress). */
  expectedAddress: () => Promise<string>
  /** Chain tip height from our own LND — the only chain read renewal makes. */
  chainHeight: () => Promise<number>
}): FloatManager {
  // The SDK reads the chain tip to evaluate height-based expiry. Without an
  // explicit provider it would default to a public esplora (mempool.space on
  // mainnet) — a third party arkswapd has no business querying — so the tip
  // comes from our own LND. Its contract watcher also polls the wallet's
  // boarding address (getCoins, watchAddresses); arkswapd never boards, so
  // those answer "nothing" quietly instead of a warning every pass (SM-94).
  // Every other onchain call refuses loudly (arkswapd never broadcasts here).
  const onchainProvider = new Proxy(
    {
      getChainTip: async () => ({ height: await deps.chainHeight(), time: Math.floor(Date.now() / 1000), hash: '' }),
      getCoins: async () => [],
      watchAddresses: async () => () => {},
    },
    {
      get(target, prop) {
        if (prop in target) return (target as Record<string | symbol, unknown>)[prop]
        if (prop === 'then') return undefined
        return () => {
          throw new Error(`arkswapd's renewal wallet has no onchain provider (${String(prop)})`)
        }
      },
    },
  )
  let built: Promise<{ wallet: import('@arkade-os/sdk').Wallet; manager: import('@arkade-os/sdk').VtxoManager }> | undefined
  // The manager picks its own coins from the wallet's list: show it only `coins`.
  const holding = (wallet: import('@arkade-os/sdk').Wallet, coins: readonly ExtendedVirtualCoin[]) => {
    const keys = new Set(coins.map((v) => `${v.txid}:${v.vout}`))
    return new Proxy(wallet, {
      get(target, prop) {
        if (prop === 'getSpendableVtxos') {
          return async (...args: Parameters<typeof target.getSpendableVtxos>) =>
            (await target.getSpendableVtxos(...args)).filter((v) => keys.has(`${v.txid}:${v.vout}`))
        }
        const value = Reflect.get(target, prop, target) as unknown
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
  }
  const get = () => {
    built ??= (async () => {
      const { InMemoryContractRepository, InMemoryWalletRepository, VtxoManager, Wallet } = await import('@arkade-os/sdk')
      const wallet = await Wallet.create({
        identity: deps.identity,
        operatorProvider: deps.operator,
        indexerProvider: deps.indexer,
        onchainProvider: onchainProvider as never,
        storage: { walletRepository: new InMemoryWalletRepository(), contractRepository: new InMemoryContractRepository() },
        settlementConfig: false,
      })
      const [got, want] = [await wallet.getAddress(), await deps.expectedAddress()]
      if (got !== want) throw new Error(`renewal disabled: the SDK wallet address ${got} is not arkswapd's funding address ${want}`)
      return { wallet, manager: new VtxoManager(wallet, false) }
    })()
    // A failed build (arkd down) is retried next pass; a mismatch keeps failing loudly.
    built.catch(() => (built = undefined))
    return built
  }
  return {
    wallet: async () => (await get()).wallet,
    getExpiringVtxos: async (ms) => (await get()).manager.getExpiringVtxos(ms),
    renewVtxos: async (coins, options) => {
      const { wallet } = await get()
      const { VtxoManager } = await import('@arkade-os/sdk')
      return new VtxoManager(holding(wallet, coins), false).renewVtxos(undefined, options as never)
    },
    recoverVtxos: async () => (await get()).manager.recoverVtxos(),
    quoteEarly: async (coins) => {
      const { wallet } = await get()
      return quoteEarlyRefresh(await deps.operator.getInfo(), coins as EarlyRefreshQuote['inputs'], await wallet.getAddress())
    },
    settle: async (inputs, amounts) => {
      const { wallet } = await get()
      const address = await wallet.getAddress()
      return wallet.settle({ inputs, outputs: amounts.map((amount) => ({ address, amount })) })
    },
  }
}
