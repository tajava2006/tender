import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { hex } from '@scure/base'
import { CSVMultisigTapscript, DefaultVtxo, SingleKey, type ArkTxInput, type Transaction } from '@arkade-os/sdk'
import {
  acceptedCancel,
  acceptedRefund,
  AtomicVtxoScript,
  buildCancelPair,
  buildClaimPair,
  buildRefundPair,
  buildVhtlc,
  cancelSpend,
  claimAlone,
  completeCancel,
  computeClaimSplit,
  finishCancel,
  finishClaim,
  finishFunding,
  freshTxidAttempts,
  fundShared,
  isBlocktimeLocked,
  policyFor,
  presignCancel,
  presignClaim,
  receiveTimeouts,
  refundSpend,
  type AtomicOutput,
  type SharedVtxo,
  type SubmittedFunding,
} from 'arkswap-core'
import { FakeArkd, signersOf } from '../helpers/fake_arkd'

// Every offchain spend goes submit → finalize, and the two halves mean
// different things on arkd: the inputs are spent at the first, the outputs exist
// at the second. Cut in between, the same call has to finish it (F47); and our
// checkpoint signature must not leave before the server's signature on the ark
// tx is in hand (F46).

const D = 512n
const keyOf = (n: number) => SingleKey.fromPrivateKey(Uint8Array.from([...Array(31).fill(0), n]))
const [F, C, S] = [keyOf(1), keyOf(2), keyOf(3)]
const [f, c, s] = [await F.xOnlyPublicKey(), await C.xOnlyPublicKey(), await S.xOnlyPublicKey()]
const preimage = new Uint8Array(32).fill(7)
const paymentHash = new Uint8Array(createHash('sha256').update(preimage).digest())
const unroll = CSVMultisigTapscript.encode({ timelock: { type: 'seconds', value: D }, pubkeys: [s] })
const walletScript = (k: Uint8Array) => new DefaultVtxo.Script({ pubKey: k, serverPubKey: s, csvTimelock: { type: 'seconds', value: D } })
const addr = (k: Uint8Array) => walletScript(k).address('tark', s)

const fourLeaf: SharedVtxo = {
  txid: 'ab'.repeat(32),
  vout: 0,
  value: 1_000,
  script: new AtomicVtxoScript({ version: 2, funder: f, claimer: c, server: s, paymentHash, refundLocktime: 1893456000n, exitDelay: D }),
}
const t = receiveTimeouts(policyFor(86_016, 'bitcoin'), 1_893_000_000, 600)
const vhtlc: SharedVtxo = {
  txid: 'cd'.repeat(32),
  vout: 0,
  value: 5_000,
  script: buildVhtlc({ sender: f, receiver: c, server: s, paymentHash, timeouts: t, version: 2 }),
}
const split = computeClaimSplit({ funderAddress: addr(f), claimerAddress: addr(c), fundingValue: 1_000, amount: 21, dust: 330 }).outputs
const all = (k: Uint8Array, v: number): AtomicOutput[] => [{ script: addr(k).pkScript, amount: BigInt(v) }]
const coin = (n: string, value: number): ArkTxInput => ({ txid: n.repeat(32), vout: 1, value, tapLeafScript: walletScript(f).forfeit(), tapTree: walletScript(f).encode() })

const claimPresig = await presignClaim(fourLeaf, split, unroll, F)
const cancelPresig = await presignCancel(fourLeaf, all(f, 1_000), unroll, F)
const cancelCosig = await presignCancel(fourLeaf, all(f, 1_000), unroll, C)
const vhtlcCosig = await presignCancel(vhtlc, all(f, 5_000), unroll, C)
const SPENDS: Record<string, (d: FakeArkd) => Promise<string>> = {
  'the 4-leaf claim': (d) => finishClaim(fourLeaf, split, unroll, claimPresig, C, preimage, d),
  'the VHTLC claim': (d) => claimAlone(vhtlc, all(c, 5_000), unroll, C, preimage, d),
  'the 4-leaf refund': (d) => refundSpend(fourLeaf, all(f, 1_000), unroll, F, d),
  'the VHTLC refund': (d) => refundSpend(vhtlc, all(f, 5_000), unroll, F, d),
  'the cancel, presigned': (d) => finishCancel(fourLeaf, all(f, 1_000), unroll, cancelPresig, C, d),
  'the 4-leaf cancel, on arkswapd’s half': (d) => completeCancel(fourLeaf, all(f, 1_000), unroll, cancelCosig, F, d),
  'the VHTLC cancel, on arkswapd’s half': (d) => completeCancel(vhtlc, all(f, 5_000), unroll, vhtlcCosig, F, d),
  'the cancel, both keys here': (d) => cancelSpend(vhtlc, all(f, 5_000), unroll, F, C, d),
  'a funding from two coins': (d) => fundShared([coin('0a', 700), coin('0b', 400)], all(c, 1_100), unroll, F, d).then((o) => o.txid),
}

const realSetTimeout = globalThis.setTimeout
let waits: number[]
beforeEach(() => {
  waits = []
  globalThis.setTimeout = ((fn: () => void, ms?: number) => {
    waits.push(ms ?? 0)
    return realSetTimeout(fn, 0)
  }) as unknown as typeof setTimeout
})
afterEach(() => {
  globalThis.setTimeout = realSetTimeout
})

for (const [name, spend] of Object.entries(SPENDS)) {
  describe(name, () => {
    test('goes through, and the checkpoint is submitted without our signature', async () => {
      const d = new FakeArkd(S)
      const txid = await spend(d)
      expect(d.held.get(txid)?.stage).toBe('finalized')
      expect(d.submitted.flat().flatMap((p) => signersOf(p))).toEqual([])
      expect(waits).toEqual([])
    })

    test('the answer to submit is lost → finished in the same call', async () => {
      const d = new FakeArkd(S)
      d.loseSubmitReplies = 1
      const txid = await spend(d)
      expect(d.held.get(txid)?.stage).toBe('finalized')
      expect(d.submitted.length).toBe(1)
    })

    test('one finalize is lost → sent again', async () => {
      const d = new FakeArkd(S)
      d.dropFinalizes = 1
      const txid = await spend(d)
      expect(d.held.get(txid)?.stage).toBe('finalized')
      expect(d.finalizeCalls.length).toBe(2)
    })

    test('every finalize is lost → the next call finishes that same tx, and a call after that changes nothing', async () => {
      const d = new FakeArkd(S)
      d.dropFinalizes = 4
      expect(await spend(d).catch((e: Error) => e.message)).toBe('connection reset')
      expect(waits).toEqual([500, 1_500, 4_000])
      const [txid, held] = [...d.held][0]!
      expect(held.stage).toBe('accepted')
      expect(await spend(d)).toBe(txid)
      expect(held.stage).toBe('finalized')
      expect(await spend(d)).toBe(txid)
      expect(d.held.size).toBe(1)
    })

    test('no usable server signature on the ark tx → our checkpoint signature never leaves', async () => {
      const strip = (tx: Transaction) => {
        for (let i = 0; i < tx.inputsLength; i++) {
          const sigs = (tx.getInput(i).tapScriptSig ?? []).filter(([k]) => hex.encode(k.pubKey) !== hex.encode(s))
          tx.updateInput(i, { tapScriptSig: undefined })
          if (sigs.length) tx.updateInput(i, { tapScriptSig: sigs })
        }
        return tx
      }
      const garble = (tx: Transaction) => {
        const sigs = (tx.getInput(0).tapScriptSig ?? []).map(([k, sig]) => [k, hex.encode(k.pubKey) === hex.encode(s) ? sig.map((b, i) => (i === 40 ? b ^ 1 : b)) : sig] as [typeof k, Uint8Array])
        tx.updateInput(0, { tapScriptSig: undefined })
        tx.updateInput(0, { tapScriptSig: sigs })
        return tx
      }
      for (const [tamper, why] of [[strip, /[Mm]issing/], [garble, /[Ii]nvalid/]] as const) {
        const d = new FakeArkd(S)
        d.tamper = tamper
        expect(await spend(d).then(() => 'finalized', (e: Error) => e.message)).toMatch(why)
        expect(await spend(d).then(() => 'finalized', (e: Error) => e.message)).toMatch(/duplicated/) // nor from the indexer's copy
        expect(d.finalizeCalls).toEqual([])
      }
    })

    test('a refused submit surfaces arkd’s own error, not the lookup’s', async () => {
      const d = new FakeArkd(S)
      d.refuse = Object.assign(new Error('FORFEIT_CLOSURE_LOCKED'), { code: 11 })
      const e = await spend(d).catch((x: unknown) => x)
      expect(isBlocktimeLocked(e)).toBe(true)
      d.indexer.getVirtualTxs = async () => Promise.reject(new Error('indexer down'))
      expect(isBlocktimeLocked(await spend(d).catch((x: unknown) => x))).toBe(true)
      expect(d.finalizeCalls).toEqual([])
    })
  })
}

describe('completeCancel', () => {
  test('a half that is not arkswapd’s, or is over another tx, is not taken: nothing is submitted', async () => {
    const d = new FakeArkd(S)
    const why = (cosig: Awaited<ReturnType<typeof presignCancel>>) =>
      completeCancel(fourLeaf, all(f, 1_000), unroll, cosig, F, d).then(() => 'went through', (e: Error) => e.message)
    expect(await why(await presignCancel(fourLeaf, all(f, 1_000), unroll, S))).toMatch(/does not verify/)
    expect(await why(await presignCancel(fourLeaf, all(c, 1_000), unroll, C))).toMatch(/a different tx was signed/)
    expect(await why({ ...cancelCosig, checkpoint: cancelPresig.checkpoint })).toMatch(/the checkpoint presig does not verify/)
    expect(d.submitted).toEqual([])
  })
})

describe('finishFunding', () => {
  const inputs = [coin('0a', 700), coin('0b', 400)]
  test('finishes the very tx that was written down before it left, and never submits', async () => {
    const d = new FakeArkd(S)
    d.dropFinalizes = 4
    let kept: SubmittedFunding | undefined
    await fundShared(inputs, all(c, 1_100), unroll, F, d, (tx) => {
      expect(d.submitted).toEqual([])
      kept = tx
    }).catch(() => {})
    const [txid, held] = [...d.held][0]!
    expect(held.stage).toBe('accepted')
    expect(await finishFunding(kept!, F, d)).toEqual({ txid, vout: 0, value: 1_100 })
    expect(held.stage).toBe('finalized')
    expect(d.submitted.length).toBe(1)
  })
  test('one the server refused, or never saw, is none', async () => {
    const d = new FakeArkd(S)
    d.refuse = new Error('VTXO_ALREADY_SPENT')
    let kept: SubmittedFunding | undefined
    await fundShared(inputs, all(c, 1_100), unroll, F, d, (tx) => (kept = tx)).catch(() => {})
    expect(await finishFunding(kept!, F, d)).toBeUndefined()
    expect(await finishFunding(kept!, F, new FakeArkd(S))).toBeUndefined()
    expect(d.finalizeCalls).toEqual([])
  })
})

describe('acceptedCancel', () => {
  test('names the variant that spent the coin; a refund of the same outputs is not one', () => {
    const attempts = freshTxidAttempts(addr(f), 1_000, 330)
    for (const outputs of [attempts[0]!, attempts[5]!]) {
      const p = buildCancelPair(fourLeaf, outputs, unroll)
      expect(acceptedCancel(fourLeaf, attempts, unroll, { spentBy: p.checkpoint.id, arkTxId: p.arkTx.id })).toBe(outputs)
      const refund = buildRefundPair(fourLeaf, outputs, unroll)
      expect(acceptedCancel(fourLeaf, attempts, unroll, { spentBy: refund.checkpoint.id, arkTxId: refund.arkTx.id })).toBeUndefined()
    }
  })
})

describe('acceptedRefund', () => {
  const attempts = freshTxidAttempts(addr(f), 1_000, 330)
  const spentAs = (outputs: AtomicOutput[]) => {
    const p = buildRefundPair(fourLeaf, outputs, unroll)
    return { spentBy: p.checkpoint.id, arkTxId: p.arkTx.id }
  }
  test('names the variant that spent the coin, re-minted ones included', () => {
    for (const i of [0, 3, attempts.length - 1]) expect(acceptedRefund(fourLeaf, attempts, unroll, spentAs(attempts[i]!))).toBe(attempts[i]!)
  })
  test('the user’s claim, an unspent coin, or a refund we never built is none of them', () => {
    const claim = buildClaimPair(fourLeaf, split, unroll)
    expect(acceptedRefund(fourLeaf, attempts, unroll, { spentBy: claim.checkpoint.id, arkTxId: claim.arkTx.id })).toBeUndefined()
    expect(acceptedRefund(fourLeaf, attempts, unroll, { spentBy: '', arkTxId: '' })).toBeUndefined()
    expect(acceptedRefund(fourLeaf, attempts, unroll, spentAs(all(c, 1_000)))).toBeUndefined()
  })
})
