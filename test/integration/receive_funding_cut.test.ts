import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { hex } from '@scure/base'
import { receiveTimeouts, policyFor } from 'arkswap-core'
import { ReceiveService } from '../../packages/arkswapd/api/receive.ts'
import { SwapLocks } from '../../packages/arkswapd/api/http_error.ts'
import { ArkSigner } from '../../packages/arkswapd/ark/signer.ts'
import { createLogger } from '../../packages/arkswapd/log.ts'
import { SwapStore } from '../../packages/arkswapd/store.ts'
import { ArkdError, HttpArkd } from '../helpers/http_arkd'

// arkswapd funds a receive while the payer's HTLC is held. arkd marks the float
// coins spent when it takes that tx and creates the shared coin at finalize; cut
// off in between, a retry must finish that tx, not fund a second time beside it
// and leave the first coins in neither place.

const PEER = Uint8Array.from([...Array(31).fill(0), 11])
const USER = '4646ae5047316b4230d0086c8acec687f00b1cd9d1dc634f6cb358ac0a9a8fff'
const real = { fetch: globalThis.fetch, setTimeout: globalThis.setTimeout }
let d: HttpArkd
let store: SwapStore
let service: ReceiveService
let float: string
const cancelled: string[] = []

beforeEach(async () => {
  globalThis.setTimeout = ((fn: () => void, ms?: number, ...a: []) =>
    real.setTimeout(fn, ms !== undefined && [500, 1_500, 4_000].includes(ms) ? 0 : ms, ...a)) as unknown as typeof setTimeout
  cancelled.length = 0
  d = await HttpArkd.start(3)
  const signer = new ArkSigner(PEER, d.url)
  float = hex.encode((await signer.selfScript()).pkScript)
  d.give(float, 20_000)
  d.give(float, 30_000)
  store = SwapStore.open(':memory:')
  service = new ReceiveService({
    store,
    signer,
    lnd: { cancelHoldInvoice: async (h: string) => void cancelled.push(h) } as never,
    knobs: { sendWindowSecs: 324_000, receiveWindowSecs: 21_600, payMarginSecs: 600, blockTimeSecs: 600, sendFeePercent: 0.5 },
    log: createLogger('error'),
    locks: new SwapLocks(),
    emit: () => {},
  })
})
afterEach(() => {
  service.close()
  store.close()
  globalThis.fetch = real.fetch
  globalThis.setTimeout = real.setTimeout
})

const total = () => d.coins.filter((c) => !c.spentBy).reduce((n, c) => n + c.value, 0)
const held = (amount: number) => {
  const now = Math.floor(Date.now() / 1000)
  const t = amount >= 330 ? receiveTimeouts(policyFor(512, 'regtest'), now, 21_600) : undefined
  store.create({
    id: 'r',
    direction: 'receive',
    paymentHash: 'ab'.repeat(32),
    amount,
    refundLocktime: t?.refundLocktime ?? now + 21_600,
    userPubkey: USER,
    selfDelay: 512n,
    invoice: 'lnbc',
    scriptVersion: 2,
    vhtlc: t && { claimDelaySecs: t.claimDelaySecs, refundDelaySecs: t.refundDelaySecs, refundNoReceiverDelaySecs: t.refundNoReceiverDelaySecs },
  })
}

for (const [name, amount] of [['sub-dust (4-leaf)', 21], ['dust+ (VHTLC)', 5_000]] as const) {
  describe(name, () => {
    test('its finalize is cut off → the next attempt finishes that funding', async () => {
      held(amount)
      d.dropFinalizes = 4
      await expect(service.onHoldAccepted('r')).rejects.toThrow()
      expect(store.get('r')).toMatchObject({ state: 'invoice_issued', fundingOutpoint: null })
      expect(total()).toBeLessThan(50_000)

      await service.onHoldAccepted('r')
      const [[txid]] = [...d.held] as [[string, unknown]]
      expect(store.get('r')).toMatchObject({ state: 'funded', fundingOutpoint: `${txid}:0` })
      expect(store.get('r')!.fundingValue).toBe(d.coins.find((c) => c.txid === txid && c.vout === 0)!.value)
      expect(d.calls.filter((c) => c === 'submit').length).toBe(1)
      expect(total()).toBe(50_000)
      expect(cancelled).toEqual([])
    })

    test('refused by arkd → nothing is held up: the next attempt funds afresh', async () => {
      held(amount)
      d.refuse = new ArkdError(6, 'VTXO_ALREADY_SPENT', 'vtxo already spent')
      await expect(service.onHoldAccepted('r')).rejects.toThrow('already spent')
      d.refuse = undefined
      d.held.clear()
      await service.onHoldAccepted('r')
      expect(store.get('r')!.state).toBe('funded')
      expect(total()).toBe(50_000)
    })
  })
}
