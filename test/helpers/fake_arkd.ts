import { base64, hex } from '@scure/base'
import { SingleKey, Transaction, verifyTapscriptSignatures } from '@arkade-os/sdk'
import type { ArkServer } from 'arkswap-core'

const decode = (b64: string) => Transaction.fromPSBT(base64.decode(b64))
const encode = (tx: Transaction) => base64.encode(tx.toPSBT())
export const signersOf = (b64: string, input = 0): string[] =>
  (decode(b64).getInput(input).tapScriptSig ?? []).map(([d]) => hex.encode(d.pubKey))

interface Held {
  arkTx: string
  checkpoints: Map<string, string>
  stage: 'refused' | 'accepted' | 'finalized'
}

/**
 * arkd's side of an offchain tx, as v0.9.28 behaves: submit signs and marks the
 * inputs spent, only finalize creates the outputs; a tx it already took is
 * refused as a duplicate, a finalized one finalizes again; the indexer serves
 * whatever was submitted — a refused tx too, without the server's signature.
 * The knobs cut the connection, or turn the server against us, at one step.
 */
export class FakeArkd implements ArkServer {
  readonly held = new Map<string, Held>()
  /** checkpoint PSBTs as they arrived, per call */
  readonly submitted: string[][] = []
  readonly finalizeCalls: string[][] = []
  /** the next submits are accepted, but the answer never arrives */
  loseSubmitReplies = 0
  /** the next finalize requests never arrive */
  dropFinalizes = 0
  /** submits are refused with this error */
  refuse: Error | undefined
  /** changes the ark tx the server hands out */
  tamper: (arkTx: Transaction) => Transaction = (t) => t

  constructor(private readonly key: SingleKey) {}

  readonly ark = {
    submitTx: async (arkTxB64: string, checkpointsB64: string[]) => {
      this.submitted.push(checkpointsB64)
      const arkTx = decode(arkTxB64)
      const id = arkTx.id
      if (['accepted', 'finalized'].includes(this.held.get(id)?.stage ?? '')) throw new Error(`INVALID_ARK_PSBT (4): duplicated offchain tx ${id}`)
      const unsigned = new Map(checkpointsB64.map((c) => [decode(c).id, c]))
      if (this.refuse) {
        this.held.set(id, { arkTx: arkTxB64, checkpoints: unsigned, stage: 'refused' })
        throw this.refuse
      }
      const finalArkTx = encode(this.tamper(await this.key.sign(arkTx)))
      const checkpoints = new Map<string, string>()
      for (const [txid, c] of unsigned) checkpoints.set(txid, encode(await this.key.sign(decode(c), [0])))
      this.held.set(id, { arkTx: finalArkTx, checkpoints, stage: 'accepted' })
      if (this.loseSubmitReplies > 0) {
        this.loseSubmitReplies--
        throw new Error('connection reset')
      }
      return { arkTxid: id, finalArkTx, signedCheckpointTxs: [...checkpoints.values()].reverse() } // arkd's order is a map's
    },
    finalizeTx: async (txid: string, checkpointsB64: string[]) => {
      this.finalizeCalls.push(checkpointsB64)
      if (this.dropFinalizes > 0) {
        this.dropFinalizes--
        throw new Error('connection reset')
      }
      const held = this.held.get(txid)
      if (!held || held.stage === 'refused') throw new Error(`TX_NOT_FOUND: offchain tx ${txid} not found`)
      if (held.stage === 'finalized') return
      if (checkpointsB64.length !== held.checkpoints.size) throw new Error('invalid number of checkpoint txs')
      for (const c of checkpointsB64) {
        const tx = decode(c)
        if (!held.checkpoints.has(tx.id)) throw new Error(`unexpected checkpoint tx ${tx.id}`)
        verifyTapscriptSignatures(tx, 0, [hex.encode(await this.key.xOnlyPublicKey())])
        held.checkpoints.set(tx.id, c)
      }
      held.stage = 'finalized'
    },
  }

  readonly indexer = {
    getVirtualTxs: async (txids: string[]) => ({
      txs: [...this.held].flatMap(([id, h]) => [
        ...(txids.includes(id) ? [h.arkTx] : []),
        ...[...h.checkpoints].filter(([c]) => txids.includes(c)).map(([, b64]) => b64),
      ]),
    }),
  }
}
