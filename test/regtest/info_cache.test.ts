import '../../src/polyfills'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Database } from 'bun:sqlite'
import { configFrom } from '../../src/config'
import { watchSendTerms } from '../../src/atomic/open'
import { openDatabase } from '../../src/host/bun_db'
import { sendLightning } from '../../src/ln_send'
import { initArkWallet, type ArkContext } from '../../src/wallet'

// The server info the wallet keeps (src/wallet.ts), against the real arkd:
// payments in a row read it once, and when the operator changes a setting under
// it the payment is refused before any coin moves. One that opened on arkswapd's
// terms (/send/open) starts over by itself with what the refusal brought.
//
//   eval "$(test-script/regtest-swap.sh env)" && bun test test/regtest/info_cache.test.ts
//
// It moves one of arkd's settings (the withdrawal fee) and puts it back, and
// restarts arkswapd each time: run it alone.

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
/** arkswapd keeps the info too, for a minute: restarted, it has what is set now, and its claim isn't refused. */
const setFee = async (program: string) => {
  sh('exec', 'arkd', 'arkd', 'fees', 'intent', '--onchain-output', program)
  sh('restart', 'arkswapd')
  while (!(await fetch(`${ARKSWAPD_URL}/v1/swap/info`).then((r) => r.ok, () => false))) await Bun.sleep(300)
}

describe.skipIf(!ARKSWAPD_URL)('kept server info on regtest', () => {
  let ark: ArkContext
  let db: Database
  let infoReads = 0
  let submits = 0
  const swapd: string[] = []
  const terms = watchSendTerms(ARKSWAPD_URL ?? '')
  const realFetch = globalThis.fetch

  const pay = (amt: number) => {
    const inv = peer('addinvoice', '--amt', String(amt))
    return {
      hash: inv.r_hash as string,
      done: sendLightning(
        { lightning: { arkswapdUrl: ARKSWAPD_URL!, terms: terms.current }, wallet: ark.wallet, arkServerUrl: ARKD, db },
        inv.payment_request,
      ),
    }
  }
  const coins = async () => (await ark.wallet.getSpendableVtxos()).map((v) => `${v.txid}:${v.vout}:${v.value}`).sort()
  /** The file runs well inside the time info is kept. */
  const freshlyKept = async () => {
    await ark.wallet.arkProvider.getInfo()
    infoReads = submits = 0
    swapd.length = 0
  }

  beforeAll(async () => {
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url instanceof Request ? url.url : url)
      if (u === `${ARKD}/v1/info`) infoReads++
      if (u === `${ARKD}/v1/tx/submit`) submits++
      if (u.startsWith(`${ARKSWAPD_URL}/v1/swap/send/`)) swapd.push(u.split('/').pop()!)
      return realFetch(url, init)
    }) as unknown as typeof fetch
    db = openDatabase(join(mkdtempSync(join(tmpdir(), 'bridge-infocache-')), 'bridge.sqlite'))
    ark = await initArkWallet(configFrom({ network: 'regtest', arkServerUrl: ARKD, esploraUrls: [ESPLORA] }), randomBytes(32), { db })
    const note = sh('exec', 'arkd', 'arkd', 'note', '--amount', '31000')
    sh('exec', 'arkd', 'ark', 'redeem-notes', '-n', note, '--password', 'secret')
    sh('exec', 'arkd', 'ark', 'send', '--to', ark.address, '--amount', '30000', '--password', 'secret')
    for (let i = 0; i < 60 && (await ark.wallet.getBalance()).available < 30_000; i++) await Bun.sleep(1000)
    expect((await ark.wallet.getBalance()).available).toBe(30_000)
  }, 300_000)

  afterAll(async () => {
    globalThis.fetch = realFetch
    await setFee('0.0')
    await ark?.wallet.dispose()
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
    await setFee('1000.0')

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

  test('the same while opening on known terms: arkd refuses through arkswapd, the send starts over and pays', async () => {
    terms.onState(true)
    while (terms.current() === undefined) await Bun.sleep(50)
    await freshlyKept()
    const plain = pay(21)
    await plain.done
    expect(swapd).toEqual(['open', 'fund'])
    expect([infoReads, submits]).toEqual([0, 0])

    await setFee('2000.0')
    swapd.length = 0
    const p = pay(21)
    await p.done
    expect(peer('lookupinvoice', p.hash).state).toBe('SETTLED')
    expect(swapd).toEqual(['open', 'init', 'fund'])
    expect([infoReads, submits]).toEqual([1, 1]) // the refusal's refresh is what the second try used
  }, 300_000)
})
