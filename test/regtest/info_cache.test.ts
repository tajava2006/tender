import '../../src/polyfills'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Database } from 'bun:sqlite'
import { configFrom } from '../../src/config'
import { openDatabase } from '../../src/host/bun_db'
import { sendLightning } from '../../src/ln_send'
import { initArkWallet, type ArkContext } from '../../src/wallet'

// The server info the wallet keeps for a minute (src/wallet.ts), against the
// real arkd: payments in a row read it once, and when the operator changes a
// setting under it the payment is refused before any coin moves.
//
//   eval "$(test-script/regtest-swap.sh env)" && bun test test/regtest/info_cache.test.ts
//
// It moves one of arkd's settings (the withdrawal fee) and puts it back.

const ARKSWAPD_URL = process.env.ARKSWAPD_URL
const ARKD = process.env.REGTEST_ARKD_URL ?? 'http://localhost:7070'
const ESPLORA = process.env.REGTEST_ESPLORA_URL ?? 'http://localhost:3000/api'

const sh = (...args: string[]) =>
  execFileSync('docker', args, { encoding: 'utf8' })
    .split('\n')
    .filter((l) => !l.includes('WARN'))
    .join('\n')
    .trim()
const peer = (...args: string[]): any => JSON.parse(sh('exec', 'lnd-peer', 'lncli', '--network=regtest', ...args))
const setFee = (program: string) => sh('exec', 'arkd', 'arkd', 'fees', 'intent', '--onchain-output', program)

describe.skipIf(!ARKSWAPD_URL)('kept server info on regtest', () => {
  let ark: ArkContext
  let db: Database
  let infoReads = 0
  let submits = 0
  const realFetch = globalThis.fetch

  const pay = (amt: number) => {
    const inv = peer('addinvoice', '--amt', String(amt))
    return {
      hash: inv.r_hash as string,
      done: sendLightning(
        { lightning: { arkswapdUrl: ARKSWAPD_URL! }, wallet: ark.wallet, arkServerUrl: ARKD, db },
        inv.payment_request,
      ),
    }
  }
  const coins = async () => (await ark.wallet.getSpendableVtxos()).map((v) => `${v.txid}:${v.vout}:${v.value}`).sort()
  /** Info kept as of now, whatever the boot and the renewal poll left. */
  const freshlyKept = async () => {
    await Bun.sleep(61_000)
    await ark.wallet.arkProvider.getInfo()
    infoReads = submits = 0
  }

  beforeAll(async () => {
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url instanceof Request ? url.url : url)
      if (u === `${ARKD}/v1/info`) infoReads++
      if (u === `${ARKD}/v1/tx/submit`) submits++
      return realFetch(url, init)
    }) as unknown as typeof fetch
    ark = await initArkWallet(configFrom({ network: 'regtest', arkServerUrl: ARKD, esploraUrls: [ESPLORA] }), randomBytes(32))
    const note = sh('exec', 'arkd', 'arkd', 'note', '--amount', '31000')
    sh('exec', 'arkd', 'ark', 'redeem-notes', '-n', note, '--password', 'secret')
    sh('exec', 'arkd', 'ark', 'send', '--to', ark.address, '--amount', '30000', '--password', 'secret')
    for (let i = 0; i < 60 && (await ark.wallet.getBalance()).available < 30_000; i++) await Bun.sleep(1000)
    expect((await ark.wallet.getBalance()).available).toBe(30_000)
    db = openDatabase(join(mkdtempSync(join(tmpdir(), 'bridge-infocache-')), 'bridge.sqlite'))
  }, 300_000)

  afterAll(async () => {
    globalThis.fetch = realFetch
    setFee('0.0')
    await ark?.wallet.dispose()
    // arkswapd keeps the info for a minute too: a drill that pays before it has
    // the setting back gets its claim refused once (paid, claimed on the retry).
    await Bun.sleep(61_000)
  }, 90_000)

  test('two payments that leave change, sub-dust and dust+, read the info not once more', async () => {
    await freshlyKept()
    for (const amt of [21, 5_000]) {
      const p = pay(amt)
      await p.done
      expect(peer('lookupinvoice', p.hash).state).toBe('SETTLED')
    }
    expect(submits).toBe(2)
    expect(infoReads).toBe(0)
  }, 300_000)

  test('a setting changed under it: refused with every coin still ours, and the next payment goes through', async () => {
    await freshlyKept()
    const before = await coins()
    setFee('1000.0')

    const refused = pay(21)
    const err = await refused.done.then(
      () => null,
      (e: Error) => e,
    )
    console.log(`  refused with: ${err?.name}: ${err?.message}`)
    expect(err).not.toBeNull()
    expect(submits).toBe(1)
    expect(peer('lookupinvoice', refused.hash).state).toBe('OPEN')
    expect(await coins()).toEqual(before)
    // The refusal's own refresh, and the live read of the check that nothing landed.
    expect(infoReads).toBe(2)

    const next = pay(21)
    await next.done
    expect(peer('lookupinvoice', next.hash).state).toBe('SETTLED')
    expect(infoReads).toBe(2) // paid from what the refusal refreshed
  }, 300_000)
})
