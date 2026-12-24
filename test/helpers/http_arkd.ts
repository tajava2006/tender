import { base64, hex } from '@scure/base'
import { CSVMultisigTapscript, SingleKey, Transaction } from '@arkade-os/sdk'
import { FakeArkd } from './fake_arkd'

/** An error as arkd's gateway writes it: the code, name and message in a details entry. */
export class ArkdError extends Error {
  constructor(
    readonly code: number,
    readonly errorName: string,
    message: string,
    readonly status = 400,
  ) {
    super(message)
  }
  get body() {
    const message = `${this.errorName} (${this.code}): ${this.message}`
    return {
      code: 3,
      message,
      details: [{ '@type': 'type.googleapis.com/ark.v1.ErrorDetails', code: this.code, name: this.errorName, message, metadata: {} }],
    }
  }
}

interface Coin {
  txid: string
  vout: number
  value: number
  script: string
  spentBy: string
  arkTxid: string
}

/**
 * FakeArkd behind the REST routes a real SDK wallet talks to, so what is tested
 * is the wallet as src/wallet.ts builds it, provider chain included. Coins follow
 * arkd: spent when a tx is accepted, created when it is finalized. Anything else
 * the wallet asks (streams, boarding) is refused, which it shrugs off.
 */
export class HttpArkd extends FakeArkd {
  readonly url = 'http://arkd.invalid'
  /** an empty chain */
  readonly esploraUrl = 'http://esplora.invalid'
  readonly coins: Coin[] = []
  /** answers for other hosts and routes */
  extra: (url: string, init?: RequestInit) => Response | undefined | Promise<Response | undefined> = () => undefined
  /** submit and finalize requests, in the order they arrived */
  readonly calls: string[] = []
  /** coin lookups so far */
  indexerReads = 0
  expiresAt = Math.floor(Date.now() / 1000) + 60 * 86_400
  /** arkd's settings, as a client's X-Digest names them; another one is refused */
  digest = 'd'

  constructor(
    key: SingleKey,
    private readonly serverXOnly: Uint8Array,
  ) {
    super(key)
  }

  static async start(seed: number): Promise<HttpArkd> {
    const key = SingleKey.fromPrivateKey(Uint8Array.from([...Array(31).fill(0), seed]))
    const d = new HttpArkd(key, await key.xOnlyPublicKey())
    globalThis.fetch = ((url: string | URL | Request, init?: RequestInit) => d.fetch(String(url instanceof Request ? url.url : url), init)) as typeof fetch
    return d
  }

  get info() {
    return {
      digest: this.digest,
      signerPubkey: '02' + hex.encode(this.serverXOnly),
      forfeitPubkey: '02' + hex.encode(this.serverXOnly),
      forfeitAddress: 'bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080',
      checkpointTapscript: hex.encode(CSVMultisigTapscript.encode({ timelock: { type: 'seconds', value: 512n }, pubkeys: [this.serverXOnly] }).script),
      network: 'regtest',
      dust: '330',
      vtxoMinAmount: '1',
      vtxoMaxAmount: '-1',
      utxoMinAmount: '330',
      utxoMaxAmount: '-1',
      unilateralExitDelay: '512',
      boardingExitDelay: '1024',
      sessionDuration: '10',
      fees: { intentFee: {}, txFeeRate: '0' },
      deprecatedSigners: [],
      serviceStatus: {},
      version: 'test',
      maxTxWeight: '40000',
      maxOpReturnOutputs: '1',
    }
  }

  give(script: string, value: number): Coin {
    const coin = { txid: hex.encode(crypto.getRandomValues(new Uint8Array(32))), vout: 0, value, script, spentBy: '', arkTxid: '' }
    this.coins.push(coin)
    return coin
  }

  unspent(script: string): Coin[] {
    return this.coins.filter((c) => c.script === script && !c.spentBy)
  }

  private spend(arkTxB64: string, checkpointsB64: string[]): void {
    const arkTxid = Transaction.fromPSBT(base64.decode(arkTxB64)).id
    for (const b64 of checkpointsB64) {
      const cp = Transaction.fromPSBT(base64.decode(b64))
      const at = cp.getInput(0)
      const coin = this.coins.find((c) => c.txid === hex.encode(at.txid!) && c.vout === at.index)
      if (coin) Object.assign(coin, { spentBy: cp.id, arkTxid })
    }
  }

  private spentByAnother(arkTxB64: string, checkpointsB64: string[]): boolean {
    const arkTxid = Transaction.fromPSBT(base64.decode(arkTxB64)).id
    return checkpointsB64.some((b64) => {
      const at = Transaction.fromPSBT(base64.decode(b64)).getInput(0)
      const coin = this.coins.find((c) => c.txid === hex.encode(at.txid!) && c.vout === at.index)
      return coin !== undefined && coin.spentBy !== '' && coin.arkTxid !== arkTxid
    })
  }

  private create(arkTxid: string): void {
    if (this.coins.some((c) => c.txid === arkTxid)) return
    const tx = Transaction.fromPSBT(base64.decode(this.held.get(arkTxid)!.arkTx))
    for (let vout = 0; vout < tx.outputsLength; vout++) {
      const out = tx.getOutput(vout)
      if (Number(out.amount) > 0) this.coins.push({ txid: arkTxid, vout, value: Number(out.amount), script: hex.encode(out.script!), spentBy: '', arkTxid: '' })
    }
  }

  private vtxoJson(c: Coin) {
    return {
      outpoint: { txid: c.txid, vout: c.vout },
      amount: String(c.value),
      script: c.script,
      createdAt: String(this.expiresAt - 70 * 86_400),
      expiresAt: String(this.expiresAt),
      isSpent: c.spentBy !== '',
      spentBy: c.spentBy,
      arkTxid: c.arkTxid,
      settledBy: '',
      isSwept: false,
      isPreconfirmed: true,
      isUnrolled: false,
      commitmentTxids: ['cc'.repeat(32)],
    }
  }

  async fetch(u: string, init?: RequestInit): Promise<Response> {
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
    if (u.startsWith(this.esploraUrl)) return json(u.endsWith('/blocks') ? [{ id: '00'.repeat(32), height: 100, timestamp: 0, mediantime: 0 }] : [])
    const other = await this.extra(u, init)
    if (other) return other
    const { pathname, searchParams } = new URL(u)
    const list = (name: string) => searchParams.getAll(name).flatMap((v) => v.split(','))
    if (!u.startsWith(this.url)) throw new Error(`unexpected fetch ${u}`)
    const body = init?.body ? JSON.parse(String(init.body)) : {}
    try {
      switch (pathname) {
        case '/v1/info':
          return json(this.info)
        case '/v1/tx/submit': {
          this.calls.push('submit')
          if ((new Headers(init?.headers).get('x-digest') ?? this.digest) !== this.digest) throw new ArkdError(48, 'DIGEST_MISMATCH', 'invalid digest header')
          if (this.spentByAnother(body.signedArkTx, body.checkpointTxs)) throw new ArkdError(6, 'VTXO_ALREADY_SPENT', 'vtxo already spent')
          const lost = this.loseSubmitReplies > 0
          try {
            const res = await this.ark.submitTx(body.signedArkTx, body.checkpointTxs)
            this.spend(body.signedArkTx, body.checkpointTxs)
            return json(res)
          } catch (e) {
            if (lost) this.spend(body.signedArkTx, body.checkpointTxs)
            throw e
          }
        }
        case '/v1/tx/finalize':
          this.calls.push('finalize')
          await this.ark.finalizeTx(body.arkTxid, body.finalCheckpointTxs)
          this.create(body.arkTxid)
          return json({})
        case '/v1/indexer/vtxos': {
          this.indexerReads++
          const scripts = list('scripts')
          const outpoints = list('outpoints')
          const found = this.coins
            .filter((c) => (scripts.length > 0 ? scripts.includes(c.script) : outpoints.includes(`${c.txid}:${c.vout}`)))
            .filter((c) => searchParams.get('spendableOnly') !== 'true' || !c.spentBy)
          return json({ vtxos: found.map((c) => this.vtxoJson(c)), page: { current: 0, next: 0, total: 1 } })
        }
        case '/v1/indexer/virtualTxs':
          return json(await this.indexer.getVirtualTxs(list('txids')))
      }
    } catch (e) {
      if (e instanceof ArkdError) return json(e.body, e.status)
      const known = /^([A-Z_]+) ?\(?(\d*)\)?: (.*)$/.exec((e as Error).message)
      if (known) return json(new ArkdError(Number(known[2] || 19), known[1]!, known[3]!).body, 400)
      throw e // the connection went down
    }
    return json({ code: 5, message: 'Not Found', details: [] }, 404)
  }
}
