import {
  CLTVMultisigTapscript,
  ConditionCSVMultisigTapscript,
  ConditionMultisigTapscript,
  CSVMultisigTapscript,
  MultisigTapscript,
  VtxoScript,
  type RelativeTimelock,
  type TapLeafScript,
} from '@arkade-os/sdk'
import { hex } from '@scure/base'
import { hashlockCondition, type ScriptVersion } from './script'

// The VHTLC dust+ swaps lock to (PROTOCOL.md). The SDK carried it as
// VHTLC.Script (v1) and VHTLC.ScriptV2 until 0.5.22 dropped both for its
// solver's UnifiedHTLC, whose extra covenant leaves let the arkd operator spend
// alone — so the six leaves live here now, built from the SDK's tapscript
// pieces in the SDK's order: version 1 is byte-identical to VHTLC.Script,
// version 2 to VHTLC.ScriptV2 (test/unit/vhtlc_script.test.ts pins both
// against SDK 0.5.11 output). These bytes are the protocol: change them only
// as a new ScriptVersion, never in place.

export interface VhtlcScriptOptions {
  sender: Uint8Array
  receiver: Uint8Array
  server: Uint8Array
  /** HASH160 of the preimage = ripemd160(H). */
  preimageHash: Uint8Array
  /** T: absolute CLTV of refundWithoutReceiver. */
  refundLocktime: bigint
  unilateralClaimDelay: RelativeTimelock
  unilateralRefundDelay: RelativeTimelock
  unilateralRefundWithoutReceiverDelay: RelativeTimelock
  version: ScriptVersion
}

export class VhtlcScript extends VtxoScript {
  readonly claimScript: string
  readonly refundScript: string
  readonly refundWithoutReceiverScript: string
  readonly unilateralClaimScript: string
  readonly unilateralRefundScript: string
  readonly unilateralRefundWithoutReceiverScript: string

  constructor(readonly options: VhtlcScriptOptions) {
    validate(options)
    const { sender, receiver, server, preimageHash, refundLocktime, version } = options
    const condition = hashlockCondition(preimageHash, version)

    const claim = ConditionMultisigTapscript.encode({ conditionScript: condition, pubkeys: [receiver, server] }).script
    const refund = MultisigTapscript.encode({ pubkeys: [sender, receiver, server] }).script
    const refundWithoutReceiver = CLTVMultisigTapscript.encode({ absoluteTimelock: refundLocktime, pubkeys: [sender, server] }).script
    const unilateralClaim = ConditionCSVMultisigTapscript.encode({
      conditionScript: condition,
      timelock: options.unilateralClaimDelay,
      pubkeys: [receiver],
    }).script
    const unilateralRefund = CSVMultisigTapscript.encode({ timelock: options.unilateralRefundDelay, pubkeys: [sender, receiver] }).script
    const unilateralRefundWithoutReceiver = CSVMultisigTapscript.encode({
      timelock: options.unilateralRefundWithoutReceiverDelay,
      pubkeys: [sender],
    }).script

    // The order fixes the taproot tree, so the address: the SDK's.
    super([claim, refund, refundWithoutReceiver, unilateralClaim, unilateralRefund, unilateralRefundWithoutReceiver])
    this.claimScript = hex.encode(claim)
    this.refundScript = hex.encode(refund)
    this.refundWithoutReceiverScript = hex.encode(refundWithoutReceiver)
    this.unilateralClaimScript = hex.encode(unilateralClaim)
    this.unilateralRefundScript = hex.encode(unilateralRefund)
    this.unilateralRefundWithoutReceiverScript = hex.encode(unilateralRefundWithoutReceiver)
  }

  /** receiver + server + preimage. */
  claim(): TapLeafScript {
    return this.findLeaf(this.claimScript)
  }
  /** sender + receiver + server, no timelock. */
  refund(): TapLeafScript {
    return this.findLeaf(this.refundScript)
  }
  /** sender + server after T. */
  refundWithoutReceiver(): TapLeafScript {
    return this.findLeaf(this.refundWithoutReceiverScript)
  }
  /** receiver + preimage after CSV d_c. */
  unilateralClaim(): TapLeafScript {
    return this.findLeaf(this.unilateralClaimScript)
  }
  /** sender + receiver after CSV d_r. */
  unilateralRefund(): TapLeafScript {
    return this.findLeaf(this.unilateralRefundScript)
  }
  /** sender alone after CSV d_s. */
  unilateralRefundWithoutReceiver(): TapLeafScript {
    return this.findLeaf(this.unilateralRefundWithoutReceiverScript)
  }
}

function validate(o: VhtlcScriptOptions): void {
  for (const [name, key] of [
    ['sender', o.sender],
    ['receiver', o.receiver],
    ['server', o.server],
  ] as const) {
    if (!key || key.length !== 32) throw new Error(`Invalid public key length (${name})`)
  }
  if (typeof o.refundLocktime !== 'bigint' || o.refundLocktime <= 0n) throw new Error('refund locktime must be greater than 0')
  for (const [name, d] of [
    ['unilateral claim delay', o.unilateralClaimDelay],
    ['unilateral refund delay', o.unilateralRefundDelay],
    ['unilateral refund without receiver delay', o.unilateralRefundWithoutReceiverDelay],
  ] as const) {
    if (!d || typeof d.value !== 'bigint' || d.value <= 0n) throw new Error(`${name} must be greater than 0`)
    if (d.type === 'seconds' && (d.value < 512n || d.value % 512n !== 0n)) throw new Error(`${name}: seconds timelock must be a multiple of 512, at least 512`)
  }
}
