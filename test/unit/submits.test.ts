import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { hex } from '@scure/base'
import { ArkAddress, type Wallet } from '@arkade-os/sdk'
import { decodePsbt, isFullySigned } from 'arkswap-core'
import { listHistoryPage, recordArkSend } from '../../src/history'
import { hasOpenSubmitTo, journaledServer, onFinalizing, recoverSubmits, SubmitUnresolved } from '../../src/submits'
import { initArkWallet } from '../../src/wallet'
import { openTempDb, type TempDb } from '../helpers/db'
import { signersOf } from '../helpers/fake_arkd'
import { ArkdError, HttpArkd } from '../helpers/http_arkd'

// The wallet's own sends, through the wallet src/wallet.ts really builds: an SDK
// that stops going through the provider we journal, or goes back to handing out
// signed checkpoints with the submit, fails here.

const USER = Uint8Array.from([...Array(31).fill(0), 9])
const realFetch = globalThis.fetch
const realTimeout = globalThis.setTimeout
const real = { warn: console.warn, error: console.error, log: console.log }
let temp: TempDb
let d: HttpArkd
let wallet: Wallet
let identity: Awaited<ReturnType<typeof initArkWallet>>['identity']
let own: string
let address: string
let me: string

beforeEach(async () => {
  console.warn = console.error = console.log = () => {} // the SDK reports every stream it can't open here
  temp = openTempDb()
  d = await HttpArkd.start(3)
  // Only the retry waits are cut short; the SDK's own timers keep their pace.
  globalThis.setTimeout = ((fn: () => void, ms?: number, ...a: []) =>
    realTimeout(fn, ms !== undefined && [500, 1_500, 4_000].includes(ms) ? 0 : ms, ...a)) as unknown as typeof setTimeout
  const cfg = { arkServerUrl: d.url, network: 'regtest', esploraUrls: [d.esploraUrl] }
  ;({ wallet, address, identity } = await initArkWallet(cfg as never, USER, { db: temp.db }))
  own = hex.encode(ArkAddress.decode(address).pkScript)
  me = hex.encode(await identity.xOnlyPublicKey())
  d.give(own, 5_000)
})
afterEach(async () => {
  await wallet.dispose()
  globalThis.fetch = realFetch
  globalThis.setTimeout = realTimeout
  Object.assign(console, real)
  temp.cleanup()
})

const send = () => wallet.send({ address, amount: 1_000 })
const failure = (p: Promise<unknown>) => p.then(() => undefined, (e: Error) => e)
interface Row {
  ark_txid: string
  ark_tx: string
  server_ark_tx: string | null
  final_checkpoints: string | null
  state: string
}
const rows = () => temp.db.query<Row, []>('SELECT * FROM offchain_submits').all()
const recover = (liveMs = 0) => recoverSubmits(temp.db, journaledServer(temp.db, d.url), { identity, ownScript: own }, { liveMs })
/** Runs `see` as each request to `path` arrives, before the server acts on it. */
function watch(path: string, see: (body: { checkpointTxs: string[]; finalCheckpointTxs: string[] }, nth: number) => void): void {
  const before = d.extra
  let n = 0
  d.extra = (u, init) => {
    if (u.endsWith(path)) see(JSON.parse(String(init!.body)), ++n)
    return before(u, init)
  }
}
const age = (ms: number) => temp.db.query('UPDATE offchain_submits SET submitted_at = submitted_at - ?').run(ms)

describe('a wallet send', () => {
  test('is on disk before it leaves, without our signature on the checkpoint; the server’s is on disk before ours leaves', async () => {
    const seen: string[] = []
    watch('/v1/tx/submit', (body) => {
      expect(rows()).toMatchObject([{ state: 'open', server_ark_tx: null }])
      expect(body.checkpointTxs.flatMap((c) => signersOf(c))).toEqual([])
      seen.push('submit')
    })
    watch('/v1/tx/finalize', (body) => {
      const [row] = rows()
      expect(isFullySigned(decodePsbt(row!.server_ark_tx!))).toBe(true)
      expect(JSON.parse(row!.final_checkpoints!)).toEqual(body.finalCheckpointTxs)
      expect(body.finalCheckpointTxs.flatMap((c) => signersOf(c))).toContain(me)
      seen.push('finalize')
    })
    const txid = await send()
    expect(seen).toEqual(['submit', 'finalize'])
    expect(rows()).toMatchObject([{ ark_txid: txid, state: 'finalized' }])
    expect(d.unspent(own).map((c) => c.value)).toEqual([1_000, 4_000])
  })

  test('a refusal comes through as it is, and leaves no row', async () => {
    for (const [code, name, message] of [
      [6, 'VTXO_ALREADY_SPENT', 'vtxo already spent'],
      [1, 'INVALID_ARK_PSBT', 'invalid tx'],
      [48, 'DIGEST_MISMATCH', 'invalid digest header'],
    ] as const) {
      d.refuse = new ArkdError(code, name, message)
      const e = await failure(send())
      expect(e).not.toBeInstanceOf(SubmitUnresolved)
      expect(e?.message).toContain(name === 'DIGEST_MISMATCH' ? 'digest' : message)
      expect(rows()).toEqual([])
      expect(hasOpenSubmitTo(temp.db, own)).toBe(false)
    }
    d.refuse = undefined
    await send() // and the coin is free again
  })

  test('the answer to submit is lost → the same call goes on from the server’s copy', async () => {
    d.loseSubmitReplies = 1
    const txid = await send()
    expect(d.calls).toEqual(['submit', 'finalize'])
    expect(rows()).toMatchObject([{ ark_txid: txid, state: 'finalized' }])
    expect(isFullySigned(decodePsbt(rows()[0]!.server_ark_tx!))).toBe(true)
  })

  test('the answer is lost and so is the look at what the server holds: a refusal of the retry decides nothing', async () => {
    d.loseSubmitReplies = 1
    let blind = true
    const before = d.extra
    let submits = 0
    d.extra = (u, init) => {
      if (blind && u.includes('/virtualTx')) return new Response('', { status: 503 })
      // the coins it names are the ones our first, unanswered submit spent
      if (u.endsWith('/v1/tx/submit') && ++submits > 1) return Response.json(new ArkdError(6, 'VTXO_ALREADY_SPENT', 'vtxo already spent').body, { status: 400 })
      return before(u, init)
    }
    const e = await failure(send())
    expect(e).toBeInstanceOf(SubmitUnresolved)
    expect(rows()).toMatchObject([{ ark_txid: (e as SubmitUnresolved).arkTxid, state: 'open' }])
    blind = false
    await recover()
    expect(rows()).toMatchObject([{ state: 'finalized' }])
    expect(d.unspent(own).map((c) => c.value)).toEqual([1_000, 4_000])
  })

  test('the submit itself is lost → sent again', async () => {
    watch('/v1/tx/submit', (_b, nth) => {
      if (nth === 1) throw new Error('connection reset')
    })
    await send()
    expect(d.unspent(own).length).toBe(2)
  })

  test('the server can’t say (INTERNAL_ERROR, or nothing gets through) → unresolved, never failed; the row stays', async () => {
    d.refuse = new ArkdError(0, 'INTERNAL_ERROR', 'something went wrong', 500)
    const e = await failure(send())
    expect(e).toBeInstanceOf(SubmitUnresolved)
    expect(rows()).toMatchObject([{ ark_txid: (e as SubmitUnresolved).arkTxid, state: 'open' }])
    expect(hasOpenSubmitTo(temp.db, own)).toBe(true)
  })

  test('a server that takes the tx but keeps its signature gets no signed checkpoint, now or later', async () => {
    d.tamper = (tx) => {
      const sigs = (tx.getInput(0).tapScriptSig ?? []).filter(([k]) => hex.encode(k.pubKey) === me)
      tx.updateInput(0, { tapScriptSig: undefined })
      tx.updateInput(0, { tapScriptSig: sigs })
      return tx
    }
    expect(await failure(send())).toBeDefined()
    await recover()
    age(700_000)
    await recover()
    expect(d.calls).toEqual(['submit'])
    expect(rows()).toEqual([])
  })

  test('one finalize is lost → sent again', async () => {
    d.dropFinalizes = 1
    await send()
    expect(d.calls).toEqual(['submit', 'finalize', 'finalize'])
    expect(rows()[0]!.state).toBe('finalized')
  })

  test('every finalize is lost → unresolved; the recovery finishes that very tx, and its history row settles', async () => {
    d.dropFinalizes = 4
    const e = await failure(send())
    expect(e).toBeInstanceOf(SubmitUnresolved)
    const { arkTxid } = e as SubmitUnresolved
    expect(d.unspent(own)).toEqual([]) // the money is in neither place
    recordArkSend(temp.db, { amountSats: 1_000, destination: address, txid: arkTxid, pending: true })
    expect(listHistoryPage(temp.db).rows[0]).toMatchObject({ state: 'pending', settled_at: null })

    await recover()
    expect(d.unspent(own).map((c) => [c.txid, c.value])).toEqual([[arkTxid, 1_000], [arkTxid, 4_000]])
    expect(rows()).toMatchObject([{ ark_txid: arkTxid, state: 'finalized' }])
    expect(listHistoryPage(temp.db).rows[0]).toMatchObject({ state: 'settled', txid: arkTxid })
    expect(d.calls.filter((c) => c === 'submit').length).toBe(1)
  })

  test('an input went on chain in between → closed, its history row fails', async () => {
    d.dropFinalizes = 4
    const { arkTxid } = (await failure(send())) as SubmitUnresolved
    recordArkSend(temp.db, { amountSats: 1_000, destination: address, txid: arkTxid, pending: true })
    d.extra = (u) => (u.endsWith('/finalize') ? Response.json(new ArkdError(7, 'VTXO_ALREADY_UNROLLED', 'vtxo already unrolled').body, { status: 400 }) : undefined)
    await recover()
    expect(rows()[0]!.state).toBe('closed')
    expect(hasOpenSubmitTo(temp.db, own)).toBe(false)
    expect(listHistoryPage(temp.db).rows[0]).toMatchObject({ state: 'failed' })
  })
})

describe('recoverSubmits', () => {
  test('stopped before our checkpoint signature was made: signs it now', async () => {
    // the process ends as the submit's answer is on the way
    d.loseSubmitReplies = 1
    d.extra = (u) => {
      if (u.includes('/virtualTxs')) throw new Error('connection reset')
      return undefined
    }
    expect(await failure(send())).toBeInstanceOf(SubmitUnresolved)
    expect(rows()[0]!.final_checkpoints).toBeNull()
    d.extra = () => undefined
    // it missed the answer with the server's signature: that is stored first here too
    watch('/v1/tx/finalize', () => expect(isFullySigned(decodePsbt(rows()[0]!.server_ark_tx!))).toBe(true))
    await recover()
    expect(d.unspent(own).length).toBe(2)
    expect(rows()[0]!.state).toBe('finalized')
  })

  test('a server that shows us no signature of its own gets none of ours, whoever asks for the finalize', async () => {
    d.dropFinalizes = 4
    await failure(send())
    const [row] = rows()
    for (const stored of [null, row!.ark_tx]) {
      temp.db.query('UPDATE offchain_submits SET server_ark_tx = ?').run(stored)
      d.extra = (u) => (u.includes('/virtualTxs') ? Response.json({ txs: [row!.ark_tx] }) : undefined)
      const before = d.calls.length
      await recover()
      expect(d.calls.length).toBe(before)
      expect(rows()[0]!.state).toBe('open')
      d.extra = () => undefined
    }
    await recover()
    expect(rows()[0]!.state).toBe('finalized')
    expect(isFullySigned(decodePsbt(rows()[0]!.server_ark_tx!))).toBe(true)
  })

  test('leaves a submit under a minute old to the call that made it', async () => {
    d.dropFinalizes = 4
    await failure(send())
    await recoverSubmits(temp.db, journaledServer(temp.db, d.url), { identity, ownScript: own })
    expect(d.unspent(own)).toEqual([])
    age(61_000)
    await recoverSubmits(temp.db, journaledServer(temp.db, d.url), { identity, ownScript: own })
    expect(d.unspent(own).length).toBe(2)
  })

  test('one the server never got is kept for ten minutes, then dropped; its history row fails', async () => {
    d.extra = (u) => {
      if (u.endsWith('/submit')) throw new Error('connection reset')
      return undefined
    }
    const { arkTxid } = (await failure(send())) as SubmitUnresolved
    recordArkSend(temp.db, { amountSats: 1_000, destination: address, txid: arkTxid, pending: true })
    await recover()
    expect(rows().length).toBe(1)
    age(601_000)
    await recover()
    expect(rows()).toEqual([])
    expect(listHistoryPage(temp.db).rows[0]).toMatchObject({ state: 'failed', error: 'the Ark server never took it' })
  })

  test('the server is down: nothing is dropped, however old', async () => {
    d.dropFinalizes = 4
    await failure(send())
    temp.db.query('UPDATE offchain_submits SET final_checkpoints = NULL').run()
    age(3 * 86_400_000)
    d.extra = () => {
      throw new Error('connection refused')
    }
    await recover()
    expect(rows()[0]!.state).toBe('open')
  })

  test('a finished row goes once the vault holds the same proof as the wallet’s own coin, signed', async () => {
    const txid = await send()
    const { ark_tx, server_ark_tx } = rows()[0]!
    const mirror = (source: string) =>
      temp.db
        .query(
          `INSERT INTO exit_vtxos (txid, vout, value_sat, script, tap_tree, status, chain_json, synced_at, source) VALUES (?, 1, 4000, ?, '', 'preconfirmed', ?, 0, ?)
           ON CONFLICT(txid, vout) DO UPDATE SET source = excluded.source`,
        )
        .run(txid, own, JSON.stringify([{ txid }]), source)
    const proof = (psbt: string) => temp.db.query(`INSERT OR REPLACE INTO exit_proof_txs (txid, type, psbt_base64, first_seen_at) VALUES (?, 'ark', ?, 0)`).run(txid, psbt)
    await recover()
    expect(rows().length).toBe(1) // not mirrored yet
    mirror('wallet')
    proof(ark_tx)
    await recover()
    expect(rows().length).toBe(1) // mirrored without the server's signature
    proof(server_ark_tx!)
    mirror('atomic')
    await recover()
    expect(rows().length).toBe(1) // only as a swap's coin: that row leaves with the swap, our change may not be mirrored
    mirror('wallet')
    await recover()
    expect(rows()).toEqual([])
  })

  test('past any batch’s life everything goes', async () => {
    await send()
    age(33 * 86_400_000)
    await recover()
    expect(rows()).toEqual([])
  })
})

test('a swap spend sent again after an unanswered try: a refusal now may be about that try, so its row stays', async () => {
  const { ark } = journaledServer(temp.db, d.url)
  let tx: { arkTx: string; checkpoints: string[] } | undefined
  const before = d.extra
  d.extra = (u, init) => {
    if (u.includes('/virtualTx')) return new Response('', { status: 503 })
    if (!u.endsWith('/v1/tx/submit')) return before(u, init)
    const body = JSON.parse(String(init!.body)) as { signedArkTx: string; checkpointTxs: string[] }
    tx ??= { arkTx: body.signedArkTx, checkpoints: body.checkpointTxs }
    return Response.json(new ArkdError(6, 'VTXO_ALREADY_SPENT', 'vtxo already spent').body, { status: 400 })
  }
  await failure(send()) // only to have a tx at hand; turned down at once, so it leaves no row
  expect(rows()).toEqual([])
  const refused = d.extra
  d.extra = (u, init) => {
    if (u.endsWith('/v1/tx/submit')) throw new Error('connection reset')
    return refused(u, init)
  }
  await failure(ark.submitTx(tx!.arkTx, tx!.checkpoints))
  expect(rows()).toMatchObject([{ state: 'open' }])
  d.extra = refused
  expect((await failure(ark.submitTx(tx!.arkTx, tx!.checkpoints)))?.message).toContain('already spent')
  expect(rows()).toMatchObject([{ state: 'open' }])
})

describe('onFinalizing', () => {
  test('names the coin once both sides’ signatures are stored, before the finalize goes out — for its script alone', async () => {
    const heard: string[] = []
    const stop = onFinalizing(own, (at) => {
      expect(rows()[0]).toMatchObject({ ark_txid: at.txid, state: 'open' })
      expect(rows()[0]!.server_ark_tx).not.toBeNull()
      expect(rows()[0]!.final_checkpoints).not.toBeNull()
      expect(d.calls).toEqual(['submit'])
      heard.push(`${at.txid}:${at.vout}`)
      throw new Error('a listener must not stop the finalize')
    })
    const stopOther = onFinalizing('5120' + '11'.repeat(32), () => heard.push('other'))
    const txid = await send()
    expect(heard[0]).toBe(`${txid}:0`)
    expect(heard).not.toContain('other')
    stop()
    stopOther()
    await send()
    expect(new Set(heard.map((h) => h.split(':')[0]))).toEqual(new Set([txid]))
  })
})
