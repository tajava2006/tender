import '../../src/polyfills'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, openSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  EsploraProvider,
  InMemoryContractRepository,
  InMemoryWalletRepository,
  RestIndexerProvider,
  RestOperatorProvider,
  SingleKey,
  Wallet,
} from '@arkade-os/sdk'

// Refreshing before it is due (src/early_refresh.ts), end to end: the real
// bridge process against the operator's arkd, with production's two settings
// switched on for the drill — a settlement expiry gap and a withdrawal fee.
// Both are put back afterwards (the harness runs without either).
//
//   eval "$(test-script/regtest-swap.sh env)" && bun test test/regtest/early_refresh.test.ts

const ARKD = process.env.REGTEST_ARKD_URL
const ESPLORA = process.env.REGTEST_ESPLORA_URL ?? 'http://localhost:3000/api'
const RELAY = process.env.REGTEST_NOSTR_RELAY ?? 'ws://localhost:7777'
const PORT = 4900 + Math.floor(Math.random() * 600)
const BASE = `http://127.0.0.1:${PORT}`
const BRIDGE = resolve(import.meta.dir, '../..')

const sh = (container: string, ...args: string[]) =>
  execFileSync('docker', ['exec', container, ...args], { encoding: 'utf8' })
    .split('\n')
    .filter((l) => !l.includes('WARN'))
    .join('\n')
    .trim()
const mine = () => sh('bitcoin', 'bitcoin-cli', '-regtest', '-rpcuser=admin1', '-rpcpassword=123', '-generate', '1')
// Batches live 2 h here, so a 1 h gap leaves fresh coins "not yet due"; one
// longer than any coin's life makes every coin due.
const setGap = (secs: number) => sh('arkd', 'arkd', 'settings', 'update', '--settlement-min-expiry-gap', String(secs))
const setFee = (program: string) => sh('arkd', 'arkd', 'fees', 'intent', '--onchain-output', program)
const NOT_DUE = 3_600
const ALL_DUE = 100_000

const waitFor = async <T>(what: string, fn: () => Promise<T | undefined> | T | undefined, timeoutMs = 90_000): Promise<T> => {
  const until = Date.now() + timeoutMs
  let last: unknown
  while (Date.now() < until) {
    try {
      const v = await fn()
      if (v !== undefined && v !== false) return v as T
    } catch (err) {
      last = err
    }
    await Bun.sleep(500)
  }
  throw new Error(`timeout waiting for ${what}${last ? `: ${last}` : ''}`)
}
const page = async (path: string) => (await fetch(`${BASE}${path}`)).text()
const form = async (path: string, fields: Record<string, string>) =>
  (await fetch(`${BASE}${path}`, { method: 'POST', headers: { origin: BASE }, body: new URLSearchParams(fields) })).text()

describe.skipIf(!ARKD)('refreshing before it is due, on regtest', () => {
  const sk = randomBytes(32)
  const runtime = mkdtempSync(join(tmpdir(), 'bridge-early-refresh-'))
  let bridge: ChildProcess
  let own = ''
  /** The same key in a second wallet: what a client that ignores Tender's rules can ask arkd for. */
  let rogue: Wallet

  const boot = async () => {
    const out = openSync(join(runtime, 'bridge.log'), 'a')
    bridge = spawn('bun', ['run', join(BRIDGE, 'src/index.ts')], { cwd: runtime, stdio: ['ignore', out, out] })
    await waitFor('the bridge web server', async () => ((await fetch(`${BASE}/`)).status === 200 ? true : undefined))
  }
  const ready = () => waitFor('ready mode', async () => ((await page('/')).includes('Dashboard') ? true : undefined), 120_000)
  const db = <T>(sql: string): T[] => {
    const d = new Database(join(runtime, 'data/bridge.sqlite'), { readonly: true })
    try {
      return d.query(sql).all() as T[]
    } finally {
      d.close()
    }
  }
  const refreshes = () =>
    db<{ state: string; fee_sat: number; output_sat: number; ark_txid: string | null; error: string | null }>(
      'SELECT state, fee_sat, output_sat, ark_txid, error FROM paid_refreshes ORDER BY id',
    )
  const coins = async () => rogue.getSpendableVtxos({ withRecoverable: true })
  const total = async () => (await coins()).reduce((n, v) => n + v.value, 0)
  const receive = async (amount: number) => {
    const before = await total()
    const note = sh('arkd', 'arkd', 'note', '--amount', String(amount + 1000))
    sh('arkd', 'ark', 'redeem-notes', '-n', note, '--password', 'secret')
    mine()
    sh('arkd', 'ark', 'send', '--to', own, '--amount', String(amount), '--password', 'secret')
    await waitFor(`${amount} sats received`, async () => ((await total()) === before + amount ? true : undefined))
  }
  const press = async (offer?: string) => {
    const text = await form('/refresh', offer ? { offer } : {})
    return { text, offer: /name="offer" value="([^"]+)"/.exec(text)?.[1] }
  }
  /** The bridge sees its coins only once its own cache caught up. */
  const offered = (inputSat: number) =>
    waitFor(`an offer on ${inputSat} sats`, async () => {
      const r = await press()
      return r.offer && r.text.includes(`${inputSat.toLocaleString()} sats`) ? r : undefined
    })
  /** The exit vault holds a full proof of every coin and suspects none. */
  const vaultClean = () =>
    waitFor('the exit vault to agree with the wallet', async () => {
      const rows = db<{ txid: string; vout: number; quarantined_at: number | null; quarantine_reason: string | null }>(
        'SELECT txid, vout, quarantined_at, quarantine_reason FROM exit_vtxos',
      )
      const live = (await coins()).map((v) => `${v.txid}:${v.vout}`).sort()
      const vault = rows.map((r) => `${r.txid}:${r.vout}`).sort()
      if (rows.some((r) => r.quarantined_at !== null)) throw new Error(`quarantined: ${JSON.stringify(rows)}`)
      if (JSON.stringify(live) !== JSON.stringify(vault)) throw new Error(`live ${live} / vault ${vault}`)
      return true
    })

  beforeAll(async () => {
    mkdirSync(join(runtime, 'data'))
    writeFileSync(
      join(runtime, 'data', 'config.json'),
      JSON.stringify({
        network: 'regtest',
        arkServerUrl: ARKD,
        esploraUrls: [ESPLORA],
        httpPort: PORT,
        dbPath: './data/bridge.sqlite',
        nostrRelays: [RELAY],
      }),
    )
    setGap(NOT_DUE)
    setFee('1000.0')
    await boot()
    await form('/setup', { mode: 'paste', nsec: sk.toString('hex'), server_choice: 'hoppe' })
    await ready()
    own = (await page('/')).match(/tark1[02-9ac-hj-np-z]{50,}/)![0]
    rogue = await Wallet.create({
      identity: SingleKey.fromPrivateKey(sk),
      operatorProvider: new RestOperatorProvider(ARKD!),
      indexerProvider: new RestIndexerProvider(ARKD!),
      onchainProvider: new EsploraProvider(ESPLORA),
      storage: { walletRepository: new InMemoryWalletRepository(), contractRepository: new InMemoryContractRepository() },
      settlementConfig: false,
    })
    expect(await rogue.getAddress()).toBe(own)
  }, 300_000)

  afterAll(async () => {
    bridge?.kill('SIGTERM')
    setGap(0)
    setFee('0.0')
    await rogue?.dispose?.()
    await Bun.sleep(500)
  })

  test('too little money: says the fee + dust, with the server’s live numbers', async () => {
    await receive(1_200)
    const r = await waitFor('the bridge to see it', async () => {
      const x = await press()
      return x.text.includes('1,200 sats') ? x : undefined
    })
    expect(r.offer).toBeUndefined()
    expect(r.text).toContain('1,330 sats')
  }, 180_000)

  test('pays the fee, gets the rest back in one round, sub-dust included, and the vault raises no alarm', async () => {
    await receive(40_000)
    await receive(200)
    await vaultClean()
    const { offer, text } = await offered(41_400)
    expect(text).toContain('Refresh now for 1,000 sats')
    expect(text).toContain('40,400 sats')
    expect(refreshes()).toEqual([]) // looking at the price costs nothing

    const done = await press(offer)
    expect(done.text).toMatch(/Submitted|Done/)
    const row = await waitFor('the round', () => refreshes().find((r) => r.state !== 'pending'))
    expect(row).toMatchObject({ state: 'settled', fee_sat: 1_000, output_sat: 40_400 })
    mine()
    await waitFor('the balance', async () => ((await total()) === 40_400 ? true : undefined))
    await vaultClean()

    const history = await page('/history')
    expect(history).toContain('Early refresh')
    expect(history).toContain('40,400 sats')
    // the form again: an offer, not a second charge
    expect((await press(offer)).offer).toBeDefined()
    expect(refreshes()).toHaveLength(1)
  }, 300_000)

  test('arkd itself refuses a free or underpaid early round, sub-dust riders or not', async () => {
    const inputs = await coins()
    const sum = inputs.reduce((n, v) => n + v.value, 0)
    const ask = (amount: number) =>
      rogue.settle({ inputs, outputs: [{ address: own, amount: BigInt(amount) }] }).then(
        () => 'accepted',
        (e) => String(e),
      )
    expect(await ask(sum)).toContain('intent deferred')
    expect(await ask(sum - 999)).toContain('an early settlement is accepted for a fee of 1000 sats')
  }, 120_000)

  test('offchain sends stay free', async () => {
    const before = await total()
    const other = sh('arkd', 'ark', 'receive')
    const to = /tark1[02-9ac-hj-np-z]{50,}/.exec(other)![0]
    const sent = await form('/send/confirm', { destination: to, amount: '2000' })
    expect(sent).toContain('Sent')
    await waitFor('exactly the amount gone', async () => ((await total()) === before - 2_000 ? true : undefined))
  }, 120_000)

  test('a fee raised while the offer is open is shown again, not charged', async () => {
    const { offer } = await offered(await total())
    setFee('1500.0')
    try {
      const r = await press(offer)
      expect(r.text).toContain('Nothing was charged')
      expect(r.text).toContain('Refresh now for 1,500 sats')
      expect(refreshes()).toHaveLength(1)
    } finally {
      setFee('1000.0')
    }
  }, 120_000)

  test('killed right after paying: the record and the money agree after a restart', async () => {
    const before = await total()
    const { offer } = await offered(before)
    expect((await press(offer)).text).toMatch(/Submitted|Done/)
    bridge.kill('SIGKILL')
    // let the round it was in run out before looking
    await Bun.sleep(30_000)
    mine()
    await boot()
    await ready()
    const row = await waitFor('the interrupted refresh closed', () => refreshes().slice(1).find((r) => r.state !== 'pending'))
    const after = await waitFor('a stable balance', async () => ((await total()) > 0 ? await total() : undefined))
    console.log(`killed after paying: ${row.state}, ${before} → ${after}`)
    await vaultClean()
    const closed = refreshes()[1]!
    expect(after).toBe(closed.state === 'settled' ? before - 1_000 : before)
  }, 300_000)

  test('once a coin is due, an accepted offer is not charged: the refresh is free again', async () => {
    const before = await total()
    const { offer } = await offered(before)
    const paid = refreshes().length
    const ids = (await coins()).map((v) => v.txid)
    setGap(ALL_DUE)
    try {
      expect((await press(offer)).text).toMatch(/Submitted|Done/)
      await waitFor('fresh coins', async () => ((await coins()).every((v) => !ids.includes(v.txid)) ? true : undefined))
      mine()
      expect(await total()).toBe(before)
      expect(refreshes()).toHaveLength(paid)
      await vaultClean()
    } finally {
      setGap(NOT_DUE)
    }
  }, 180_000)

  test('without a withdrawal fee there is nothing to buy a round with', async () => {
    setFee('0.0')
    try {
      const r = await press()
      expect(r.text).toContain('Not yet · Refresh')
      expect(r.offer).toBeUndefined()
    } finally {
      setFee('1000.0')
    }
  }, 120_000)
})
