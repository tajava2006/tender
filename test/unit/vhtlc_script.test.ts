import { describe, expect, test } from 'bun:test'
import { hex } from '@scure/base'
import { sha256 } from '@noble/hashes/sha2.js'
import { AtomicVtxoScript, buildVhtlc, ripemd160, VhtlcScript, type ScriptVersion } from 'arkswap-core'

// The VHTLC left the SDK in 0.5.22 and lives in arkswap-core now. These bytes
// were printed by SDK 0.5.11 — VHTLC.Script (v1), VHTLC.ScriptV2 (v2) and the
// 4-leaf as it stood — for the same inputs: a swap made on either version must
// rebuild to the exact address its coins sit at, whatever the SDK does next.
// Keys are the generator's 1×/2×/3× (privkeys 1, 2, 3), H = sha256(0x44 × 32).
const SENDER = hex.decode('79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798')
const RECEIVER = hex.decode('c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5')
const SERVER = hex.decode('f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9')
const H = sha256(new Uint8Array(32).fill(0x44))
const T = 1_800_000_000
const timeouts = { refundLocktime: T, claimDelaySecs: 86528, refundDelaySecs: 87040, refundNoReceiverDelaySecs: 88064 }

const SDK_0_5_11 = {
  1: {
    pkScript: '51202b96907c992a04098cfdd76624871d265c4dde057c50026ea89c6c5d8f82926e',
    claim: 'a914444aad09fee6d7b23bf6b2bf583674b5c0b8037d876920c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5ad20f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9ac',
    refund: '2079be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798ad20c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5ad20f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9ac',
    refundWithoutReceiver: '0400d2496bb1752079be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798ad20f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9ac',
    unilateralClaim: 'a914444aad09fee6d7b23bf6b2bf583674b5c0b8037d876903a90040b27520c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5ac',
    unilateralRefund: '03aa0040b2752079be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798ad20c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5ac',
    unilateralRefundWithoutReceiver: '03ac0040b2752079be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798ac',
  },
  2: {
    pkScript: '5120b641581e63eb138cdbbe7a3c2bb372731080be627e2fc65490e98cfbe940f2c1',
    claim: '82012088a914444aad09fee6d7b23bf6b2bf583674b5c0b8037d876920c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5ad20f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9ac',
    refund: '2079be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798ad20c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5ad20f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9ac',
    refundWithoutReceiver: '0400d2496bb1752079be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798ad20f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9ac',
    unilateralClaim: '82012088a914444aad09fee6d7b23bf6b2bf583674b5c0b8037d876903a90040b27520c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5ac',
    unilateralRefund: '03aa0040b2752079be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798ad20c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5ac',
    unilateralRefundWithoutReceiver: '03ac0040b2752079be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798ac',
  },
} as const
const FOUR_LEAF_V1 = {
    pkScript: '51203d591e93b93ab89e6e17cb4531ce34174f627510a1f0cb998a4125702af476d2',
    claim: 'a914444aad09fee6d7b23bf6b2bf583674b5c0b8037d87692079be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798ad20c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5ad20f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9ac',
    refund: '0400d2496bb1752079be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798ad20f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9ac',
    cancel: '2079be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798ad20c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5ad20f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9ac',
    uexit: '03a90040b2752079be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798ac',
} as const

const vhtlc = (version: ScriptVersion) =>
  buildVhtlc({ sender: SENDER, receiver: RECEIVER, server: SERVER, paymentHash: H, timeouts, version })

describe('VhtlcScript = the SDK VHTLC it replaced, byte for byte', () => {
  for (const version of [1, 2] as const) {
    test(`version ${version} matches SDK 0.5.11's ${version === 1 ? 'VHTLC.Script' : 'VHTLC.ScriptV2'}`, () => {
      const s = vhtlc(version)
      const want = SDK_0_5_11[version]
      expect(hex.encode(s.pkScript)).toBe(want.pkScript)
      expect(s.claimScript).toBe(want.claim)
      expect(s.refundScript).toBe(want.refund)
      expect(s.refundWithoutReceiverScript).toBe(want.refundWithoutReceiver)
      expect(s.unilateralClaimScript).toBe(want.unilateralClaim)
      expect(s.unilateralRefundScript).toBe(want.unilateralRefund)
      expect(s.unilateralRefundWithoutReceiverScript).toBe(want.unilateralRefundWithoutReceiver)
    })
  }

  test('the leaf accessors return those leaves', () => {
    const s = vhtlc(2)
    const body = (leaf: ReturnType<VhtlcScript['claim']>) => hex.encode(leaf[1].subarray(0, leaf[1].length - 1))
    expect(body(s.claim())).toBe(s.claimScript)
    expect(body(s.refund())).toBe(s.refundScript)
    expect(body(s.refundWithoutReceiver())).toBe(s.refundWithoutReceiverScript)
    expect(body(s.unilateralClaim())).toBe(s.unilateralClaimScript)
    expect(body(s.unilateralRefund())).toBe(s.unilateralRefundScript)
    expect(body(s.unilateralRefundWithoutReceiver())).toBe(s.unilateralRefundWithoutReceiverScript)
  })

  test('version 2 differs only in the two hashlocked leaves, by the size check', () => {
    const [v1, v2] = [vhtlc(1), vhtlc(2)]
    expect(v2.claimScript).toBe(`82012088${v1.claimScript}`)
    expect(v2.unilateralClaimScript).toBe(`82012088${v1.unilateralClaimScript}`)
    expect(v2.refundScript).toBe(v1.refundScript)
    expect(v2.refundWithoutReceiverScript).toBe(v1.refundWithoutReceiverScript)
    expect(v2.unilateralRefundScript).toBe(v1.unilateralRefundScript)
    expect(v2.unilateralRefundWithoutReceiverScript).toBe(v1.unilateralRefundWithoutReceiverScript)
  })

  test('the SDK checks it carried are kept', () => {
    const base = {
      sender: SENDER,
      receiver: RECEIVER,
      server: SERVER,
      preimageHash: ripemd160(H),
      refundLocktime: BigInt(T),
      unilateralClaimDelay: { type: 'seconds' as const, value: 86528n },
      unilateralRefundDelay: { type: 'seconds' as const, value: 87040n },
      unilateralRefundWithoutReceiverDelay: { type: 'seconds' as const, value: 88064n },
      version: 2 as const,
    }
    expect(() => new VhtlcScript({ ...base, sender: new Uint8Array(33) })).toThrow(/sender/)
    expect(() => new VhtlcScript({ ...base, preimageHash: H })).toThrow(/20 bytes/)
    expect(() => new VhtlcScript({ ...base, refundLocktime: 0n })).toThrow(/refund locktime/)
    expect(() => new VhtlcScript({ ...base, unilateralClaimDelay: { type: 'seconds', value: 1000n } })).toThrow(/multiple of 512/)
    expect(() => new VhtlcScript({ ...base, unilateralRefundDelay: { type: 'blocks', value: 0n } })).toThrow(/greater than 0/)
    expect(() => new VhtlcScript({ ...base, version: 3 as never })).toThrow(/unknown script version/)
  })
})

describe('the 4-leaf on version 1 = the script swaps were made with before versions', () => {
  test('matches SDK 0.5.11-era output', () => {
    const s = new AtomicVtxoScript({
      funder: SENDER,
      claimer: RECEIVER,
      server: SERVER,
      paymentHash: H,
      refundLocktime: BigInt(T),
      exitDelay: 86528n,
      version: 1,
    })
    expect(hex.encode(s.pkScript)).toBe(FOUR_LEAF_V1.pkScript)
    expect(s.claimLeafHex).toBe(FOUR_LEAF_V1.claim)
    expect(s.refundLeafHex).toBe(FOUR_LEAF_V1.refund)
    expect(s.cancelLeafHex).toBe(FOUR_LEAF_V1.cancel)
    expect(s.uexitLeafHex).toBe(FOUR_LEAF_V1.uexit)
  })
})
