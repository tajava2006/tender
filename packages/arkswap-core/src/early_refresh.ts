import {
  ArkAddress,
  Estimator,
  isSubdust,
  toOffchainInputFeeParams,
  type NormalizedExtendedVirtualCoin,
  type OperatorInfo,
} from '@arkade-os/sdk'
import { hex } from '@scure/base'

// The price of a refresh before it is due, shared by the two wallets that can
// ask for one: the bridge's manual Refresh and arkswapd's `ark refresh`.
//
// A refresh is free once a coin nears expiry; before that the Ark server
// refuses it, or anyone could make it pay for rounds forever. An intent that
// pays for its round is no burden, so our arkd takes one for what it charges a
// withdrawal to the chain (same cost to it: a round, plus the amount locked
// until the old batch expires).

/** arkd refuses a refresh while every coin still has a long way to expiry (the expiry-gap rule). */
export const isNotYetDue = (message: string): boolean => /intent deferred/i.test(message)

/** Most coins one round takes from a wallet: the SDK's cap on a settlement. */
export const MAX_ROUND_INPUTS = 50

/** The server's refusal says so when it takes a fee instead (our arkd; stock arkd never does). */
export const offersEarlyRefresh = (message: string): boolean =>
  isNotYetDue(message) && /early settlement is accepted for a fee/i.test(message)

export interface EarlyRefreshQuote {
  inputs: NormalizedExtendedVirtualCoin[]
  /** Our own Ark address, where the coin comes back to. */
  address: string
  /** What goes in. */
  inputSat: number
  feeSat: number
  /** The one coin that comes back: inputSat − feeSat. */
  receiveSat: number
  /** The least that can go in — the fee plus `dustSat`, which is what would be left of it. */
  minInputSat: number
  dustSat: number
  /** inputSat reaches minInputSat. */
  enough: boolean
}

/**
 * What refreshing `vtxos` now would cost, at the server's withdrawal fee.
 * `vtxos` = wallet.getSpendableVtxos({ withRecoverable: true,
 * genericallySpendableOnly: true }), the set a free settle() folds. Null when
 * withdrawals are free: there is no price, so the server has no early refresh
 * either.
 */
export function quoteEarlyRefresh(
  arkInfo: OperatorInfo,
  vtxos: readonly NormalizedExtendedVirtualCoin[],
  address: string,
): EarlyRefreshQuote | null {
  const estimator = new Estimator(arkInfo.fees.intentFee)
  const ownScript = hex.encode(ArkAddress.decode(address).pkScript)
  const roundFee = (sat: number): number =>
    Number(estimator.evalOnchainOutput({ amount: BigInt(sat), script: ownScript }).satoshis)
  const max = arkInfo.vtxoMaxAmount ?? -1n

  // Same picks as settle(): largest first, up to the caps, nothing that costs
  // more to spend than it is worth.
  const inputs: NormalizedExtendedVirtualCoin[] = []
  let inputSat = 0
  let inputFeeSat = 0
  for (const v of [...vtxos].sort((a, b) => b.value - a.value)) {
    if (inputs.length >= MAX_ROUND_INPUTS) break
    const fee = Number(estimator.evalOffchainInput(toOffchainInputFeeParams(v)).satoshis)
    if (fee >= v.value) continue
    if (max >= 0n && BigInt(inputSat + v.value) > max) continue
    inputs.push(v)
    inputSat += v.value
    inputFeeSat += fee
  }

  // Priced on the whole amount, like a full withdrawal. The server prices the
  // smaller output, so this covers it.
  const netSat = inputSat - inputFeeSat
  const feeOnOutput = roundFee(netSat)
  const dustSat = Number(arkInfo.dust)
  if (feeOnOutput <= 0 && roundFee(dustSat) <= 0) return null

  // A proportional fee moves with the amount: walk to where it settles.
  let minNetSat = dustSat + roundFee(dustSat)
  for (let i = 0; i < 16; i++) {
    const next = dustSat + roundFee(minNetSat)
    if (next === minNetSat) break
    minNetSat = next
  }

  const feeSat = inputFeeSat + feeOnOutput
  const receiveSat = inputSat - feeSat
  return {
    inputs,
    address,
    inputSat,
    feeSat,
    receiveSat,
    minInputSat: minNetSat + inputFeeSat,
    dustSat,
    enough: receiveSat > 0 && !isSubdust(BigInt(receiveSat), arkInfo.dust),
  }
}
