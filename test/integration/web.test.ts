import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { nip19 } from 'nostr-tools'
import type { Config } from '../../src/config'
import { ARK_SERVER_URL, ARKSWAPD_URL } from '../../src/defaults'
import type { ServerSet } from '../../src/server_config'
import { createAccount, loadAccount } from '../../src/account'
import type { AppStateRef } from '../../src/web/server'
import { startWebServer, type WebServer } from '../../src/host/bun_web'
import type { NostrService } from '../../src/nostr/service'
import type { OfferService } from '../../src/clink/offers'
import type { OutboxWatcher } from '../../src/nostr/outbox'
import { SseHub } from '../../src/lib/sse'
import { schnorr } from '@noble/curves/secp256k1.js'
import { listPaidRefreshes } from '../../src/paid_refreshes'
import { SqliteAtomicSwapRepository } from '../../src/atomic'
import { openTempDb, type TempDb } from '../helpers/db'
import type { ProofSyncService } from '../../src/exit/sync_service'
import type { ExitEngine } from '../../src/exit/engine'
import type { IntentTap } from '../../src/refresh'
import {
  getProofPsbts,
  getVaultVtxo,
  quarantineVtxo,
  storeVtxoWithProofs,
} from '../../src/exit/vault'
import { ArkAddress, ChainTxType } from '@arkade-os/sdk'
import { finalizeEvent, generateSecretKey, getPublicKey, type Event } from 'nostr-tools/pure'
import { nofferEncode, OfferPriceType } from '../../src/clink/nip19_offer'
import { decryptContent, encryptContent } from '../../src/nostr/crypto'
import {
  INVOICE_2000_SAT,
  emptyBalance,
  invoiceWithHash,
  makeArkProviderStub,
  makeSwrCaches,
  makeWalletStub,
} from '../helpers/mocks'

// Bun.serve binds to a real port. Use 0 to ask the OS for any free one so
// concurrent test files don't collide.
const STUB_NOSTR: NostrService = {
  registerConnection: async () => {},
  unregisterConnection: () => {},
  getRelayStatus: (urls) => urls.map((url) => ({ url, connected: false })),
  stop: async () => {},
}

// Shared pool isn't exercised by these web tests (only /send's CLINK resolve
// uses it). A bare cast is enough to satisfy the ready-state shape.
// Readiness tile reads snapshot(); web tests never run a real sync pass.
const STUB_EXIT_ENGINE: ExitEngine = {
  startExit: () => {},
  sweep: async () => {
    throw new Error('stub')
  },
  resume: () => {},
  feeRate: async () => 2,
  explorer: async () => {
    throw new Error('stub')
  },
  fundingStatus: async () => ({ address: 'bc1pstubfunding', balanceSat: 5_000 }),
  stepBoostInfo: async () => null,
  boostStep: async () => {
    throw new Error('stub')
  },
  sweepBoostInfo: async () => null,
  boostSweep: async () => {
    throw new Error('stub')
  },
  destStatus: () => null,
  issueDest: () => ({ ok: false, reason: 'stub' }),
  verifyDest: () => ({ ok: false, reason: 'stub' }),
  clearDest: () => {},
  exitSummary: () => ({ total: 0, swept: 0, unresolved: 0 }),
  finalSend: async () => {
    throw new Error('stub')
  },
  finalSendInfo: async () => null,
  boostFinalSend: async () => {
    throw new Error('stub')
  },
  snapshot: () => ({ ops: [], active: null }),
  onUpdate: () => () => {},
  stop: () => {},
}

const STUB_PROOF_SYNC: ProofSyncService = {
  trigger: () => {},
  snapshot: () => ({
    stats: {
      vtxoCount: 0,
      readyCount: 0,
      exitingCount: 0,
      exitingSat: 0,
      quarantinedCount: 0,
      expiredCount: 0,
      inGraceCount: 0,
      proofTxCount: 0,
      proofBytes: 0,
      lastSyncedAt: null,
      soonestExpiresAt: null,
    },
    claim: null,
    lastRun: null,
    running: false,
  }),
  onUpdate: () => () => {},
  stop: () => {},
}

const STUB_POOL = {} as unknown as import('nostr-tools/pool').SimplePool

const STUB_OFFERS: OfferService = {
  snapshot: () => ({ noffer: 'noffer1stub', relay: 'wss://r' }),
  getRelayStatus: () => ({ url: 'wss://r', connected: false }),
  regenerate: () => {},
  stop: () => {},
}

const STUB_OUTBOX: OutboxWatcher = {
  getOutboxRelays: () => ['wss://r'],
  getOutboxSource: () => 'operator',
  isResolved: () => true,
  setPrimaryPubkey: () => {},
  getDmRelays: () => [],
  hasDmRelayList: () => false,
  getBootstrapRelayStatus: () => [],
  getOutboxRelayStatus: () => [{ url: 'wss://r', connected: false }],
  onOutboxChange: () => () => {},
  stop: async () => {},
}

// No registration is ever announced: the stub wallet's settle() resolves at once.
const STUB_INTENT_TAP: IntentTap = { onRegistered: () => () => {} }

const CFG: Config = {
  network: 'bitcoin',
  arkServerUrl: 'https://stub',
  esploraUrls: ['https://stub-esplora'],
  httpBind: '127.0.0.1',
  httpPort: 0,
}

// arkswapd's fee rule, all the /send review asks of it, and its receive/init.
const FAKE_ARKSWAPD = Bun.serve({
  port: 0,
  fetch: async (req) => {
    const { pathname } = new URL(req.url)
    if (pathname === '/v1/swap/send/fees') return Response.json({ feePercent: 0.002 })
    if (pathname === '/v1/swap/receive/init') {
      const { amount, paymentHash, scriptVersion, description } = (await req.json()) as { amount: number; paymentHash: string; scriptVersion: number; description?: string }
      if (description === 'no float') return Response.json({ error: 'cannot fund this right now' }, { status: 503 })
      return Response.json(
        { swapId: `r-${paymentHash.slice(0, 8)}`, invoice: invoiceWithHash(paymentHash), script: amount >= 330 ? 'vhtlc' : 'atomic4', scriptVersion },
        { status: 201 },
      )
    }
    return new Response('not found', { status: 404 })
  },
})

// Pre-built ready-mode AppState so the web server skips the /setup gate.
// The setup flow itself has its own test below.
function readyState(): AppStateRef {
  const balance = emptyBalance({ available: 1234, recoverable: 0 })
  const wallet = makeWalletStub({ balance, address: 'tark1stubaddress' })
  return {
    current: {
      mode: 'ready',
      arkServerUrl: 'https://stub',
      wallet,
      intentTap: STUB_INTENT_TAP,
      // arkswapd's fee rule: 0.002% → 5 sats on the 250,000-sat review invoice.
      lightning: { arkswapdUrl: FAKE_ARKSWAPD.url.origin },
      nostr: STUB_NOSTR,
      offers: STUB_OFFERS,
      pool: STUB_POOL,
      caches: makeSwrCaches(wallet, balance),
      arkAddress: 'tark1stubaddress',
      boardingAddress: 'bc1qstubboarding',
      onboardingFeeProgram: '1000.0',
      arkProvider: makeArkProviderStub(),
      proofSync: STUB_PROOF_SYNC,
      exitEngine: STUB_EXIT_ENGINE,
    },
  }
}

describe('web server', () => {
  let temp: TempDb
  let web: WebServer
  let base: string
  let localRelayUp = false
  let lnurlAnswers: Record<string, unknown> = {}

  beforeAll(async () => {
    temp = openTempDb()
    web = startWebServer({
      cfg: CFG,
      db: temp.db,
      state: readyState(),
      sseHub: new SseHub(),
      outbox: STUB_OUTBOX,
      bootReady: async () => {},
      localRelay: async () => localRelayUp,
      lnurlFetch: async (url) => {
        if (!(url in lnurlAnswers)) throw new TypeError(`nothing at ${url}`)
        return lnurlAnswers[url]
      },
    })
    base = web.url
  })

  afterAll(async () => {
    await web.stop()
    temp.cleanup()
  })

  test('dashboard renders with balance and connection count', async () => {
    const res = await fetch(`${base}/`)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/html')
    const body = await res.text()
    expect(body).toContain('Dashboard')
    expect(body).toContain('tark1stubaddress')
    expect(body).toContain('1,234') // available sats from stub
  })

  test('connections list (empty)', async () => {
    const res = await fetch(`${base}/connections`)
    expect(res.status).toBe(200)
    const body = await res.text()
    expect(body).toContain('Connections')
  })

  test('new-connection form', async () => {
    const res = await fetch(`${base}/connections/new`)
    expect(res.status).toBe(200)
    const body = await res.text()
    expect(body).toContain('<form')
    expect(body.toLowerCase()).toContain('label')
  })

  test('the nsec is never served after setup — /settings is gone', async () => {
    // Deterministic, valid (non-zero, < n) secp256k1 key for stable assertions.
    const sk = new Uint8Array(32).fill(7)
    createAccount(temp.db, sk)
    // The settings page used to render npub + nsec on every visit. Now no GET
    // does: only a confirmed POST to /backup/key (tested below).
    expect((await fetch(`${base}/settings`)).status).toBe(404)
    for (const path of ['/', '/connections']) {
      const body = await (await fetch(`${base}${path}`)).text()
      expect(body).not.toContain(nip19.nsecEncode(sk))
    }
  })

  test('/backup downloads the database behind the CSRF guard', async () => {
    if (!loadAccount(temp.db)) createAccount(temp.db, new Uint8Array(32).fill(7))
    const page = await (await fetch(`${base}/backup`)).text()
    expect(page).toContain('action="/backup/download"')

    expect((await fetch(`${base}/backup/download`)).status).toBe(404) // no GET
    const foreign = await fetch(`${base}/backup/download`, { method: 'POST', headers: { origin: 'https://evil.example' } })
    expect(foreign.status).toBe(403)

    // No Origin, like every other POST in this file (CFG.httpPort is 0 here).
    const res = await fetch(`${base}/backup/download`, { method: 'POST', redirect: 'manual' })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-disposition')).toMatch(/^attachment; filename="tender-npub1[a-z0-9]{7}-\d{8}-\d{6}\.sqlite"$/)
    const bytes = new Uint8Array(await res.arrayBuffer())
    expect(new TextDecoder().decode(bytes.subarray(0, 15))).toBe('SQLite format 3')
    // The image is the live database: the account the earlier test created is in it.
    const { Database } = await import('bun:sqlite')
    const copy = Database.deserialize(bytes)
    expect(copy.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM accounts').get()?.n).toBe(1)
    copy.close()
  })

  test('/backup/key shows the key only on a confirmed, same-origin POST, never cached', async () => {
    if (!loadAccount(temp.db)) createAccount(temp.db, new Uint8Array(32).fill(7))
    const sk = loadAccount(temp.db)!.privateKey
    const nsec = nip19.nsecEncode(sk)
    const page = await (await fetch(`${base}/backup`)).text()
    expect(page).toContain('action="/backup/key"')
    expect(page).not.toContain(nsec)

    const post = (fields: Record<string, string>, headers: Record<string, string> = {}) =>
      fetch(`${base}/backup/key`, { method: 'POST', body: new URLSearchParams(fields), headers, redirect: 'manual' })
    expect((await fetch(`${base}/backup/key`)).status).toBe(404) // no GET
    expect((await post({ which: 'nostr', confirm: 'on' }, { origin: 'https://evil.example' })).status).toBe(403)
    const unconfirmed = await post({ which: 'nostr' })
    expect(unconfirmed.status).toBe(400)
    expect(await unconfirmed.text()).not.toContain(nsec)

    const shown = await post({ which: 'nostr', confirm: 'on' })
    expect(shown.status).toBe(200)
    expect(shown.headers.get('cache-control')).toBe('no-store')
    expect(await shown.text()).toContain(nsec)

    const btc = await post({ which: 'bitcoin', confirm: 'on' })
    const body = await btc.text()
    // The same derivation as scripts/show-btc-key.ts (src/recovery.ts), on the bridge's network.
    const { bitcoinKey } = await import('../../src/recovery')
    const key = bitcoinKey(sk, CFG.network)
    expect(key.address).toMatch(/^bc1p/)
    expect(body).toContain(key.wif)
    expect(body).toContain(key.descriptor)
    expect(body).toContain(key.address)
  })

  test('connection detail returns 404 for nonexistent id', async () => {
    const res = await fetch(`${base}/connections/9999`)
    expect(res.status).toBe(404)
  })

  test('unknown route is 404', async () => {
    const res = await fetch(`${base}/nope`)
    expect(res.status).toBe(404)
  })

  test('POST /connections/new creates a connection and renders the URI/QR', async () => {
    const form = new FormData()
    form.set('label', 'test-client')
    form.set('budget_sats', '1000')
    const res = await fetch(`${base}/connections/new`, { method: 'POST', body: form })
    expect(res.status).toBe(200)
    const body = await res.text()
    expect(body).toContain('nostr+walletconnect://')
    expect(body).toContain('<svg') // QR rendered inline

    // And the row exists with the label we passed.
    const row = temp.db
      .query<{ label: string }, []>(`SELECT label FROM connections ORDER BY id DESC LIMIT 1`)
      .get()
    expect(row?.label).toBe('test-client')
  })

  describe('a relay on this device', () => {
    afterEach(() => {
      localRelayUp = false
    })
    const lastRelays = () =>
      JSON.parse(temp.db.query<{ r: string }, []>('SELECT relays_json AS r FROM connections ORDER BY id DESC LIMIT 1').get()!.r)
    const count = () => temp.db.query<{ n: number }, []>('SELECT count(*) AS n FROM connections').get()!.n
    const create = (fields: Record<string, string>) =>
      fetch(`${base}/connections/new`, { method: 'POST', body: new URLSearchParams({ budget_sats: '1000', ...fields }) })

    test('none answers: the form does not mention it, and the usual relays go in', async () => {
      expect(await (await fetch(`${base}/connections/new`)).text()).not.toContain('local relay')
      const body = await (await create({ label: 'usual' })).text()
      expect(lastRelays()).toEqual(['wss://r'])
      expect(body).toContain('<svg')
    })

    test('one answers: asked about, yes preselected; yes puts it in alone', async () => {
      localRelayUp = true
      const form = await (await fetch(`${base}/connections/new`)).text()
      expect(form).toContain('Use the local relay on this device?')
      expect(form).toMatch(/value="local" checked/)
      expect(form).not.toMatch(/value="usual" checked/)

      const body = await (await create({ label: 'here', relay: 'local' })).text()
      expect(lastRelays()).toEqual(['ws://127.0.0.1:4869/'])
      const uri = /nostr\+walletconnect:[^<]+/.exec(body)![0].replaceAll('&amp;', '&')
      expect(new URL(uri).searchParams.getAll('relay')).toEqual(['ws://127.0.0.1:4869/'])
      // Another device's camera would get a connection that can't work there.
      expect(body).not.toContain('<svg')
    })

    test('one answers, but no: the usual relays, as before', async () => {
      localRelayUp = true
      await create({ relay: 'usual' })
      expect(lastRelays()).toEqual(['wss://r'])
    })

    test('gone by the time the form is sent: refused, nothing created', async () => {
      const before = count()
      const res = await create({ label: 'kept', relay: 'local' })
      expect(res.status).toBe(400)
      const body = await res.text()
      expect(body).toContain('stopped answering')
      expect(body).toContain('value="kept"')
      expect(count()).toBe(before)
    })

    test('a refused budget keeps the answer', async () => {
      localRelayUp = true
      const body = await (await create({ relay: 'usual', budget_sats: 'twelve' })).text()
      expect(body).toMatch(/value="usual" checked/)
    })
  })

  test('POST /connections/new rejects bad budget input with 400', async () => {
    for (const bad of ['twelve', '-1', '1.5', '', null]) {
      const form = new FormData()
      form.set('label', 'no-budget')
      if (bad !== null) form.set('budget_sats', bad)
      const res = await fetch(`${base}/connections/new`, { method: 'POST', body: form })
      expect(res.status).toBe(400)
      expect(await res.text()).toContain('budget must be')
    }
    expect(temp.db.query(`SELECT count(*) AS n FROM connections WHERE label = 'no-budget'`).get()).toEqual({ n: 0 })
    expect(await (await fetch(`${base}/connections/new`)).text()).toMatch(/name="budget_sats"[^>]* required/)
  })

  test('POST /connections/new rejects an unknown budget renewal with 400', async () => {
    const form = new FormData()
    form.set('budget_sats', '1000')
    form.set('budget_renewal', 'hourly')
    const res = await fetch(`${base}/connections/new`, { method: 'POST', body: form })
    expect(res.status).toBe(400)
    const body = await res.text()
    expect(body).toContain('renewal')
  })

  test('POST /connections/new persists the chosen renewal', async () => {
    const form = new FormData()
    form.set('budget_sats', '1000')
    form.set('budget_renewal', 'weekly')
    const res = await fetch(`${base}/connections/new`, { method: 'POST', body: form })
    expect(res.status).toBe(200)
    const row = temp.db
      .query<{ budget_renewal: string }, []>(
        `SELECT budget_renewal FROM connections ORDER BY id DESC LIMIT 1`,
      )
      .get()
    expect(row?.budget_renewal).toBe('weekly')
  })

  test('list and detail render the renewal + window spend', async () => {
    const form = new FormData()
    form.set('label', 'renewal-render')
    form.set('budget_sats', '1000')
    form.set('budget_renewal', 'weekly')
    await fetch(`${base}/connections/new`, { method: 'POST', body: form })
    const row = temp.db
      .query<{ id: number }, []>(`SELECT id FROM connections ORDER BY id DESC LIMIT 1`)
      .get()

    const list = await (await fetch(`${base}/connections`)).text()
    expect(list).toContain('0 / 1,000 sats · weekly')

    const detail = await (await fetch(`${base}/connections/${row?.id}`)).text()
    expect(detail).toContain('0 / 1,000 sats · weekly')
    expect(detail).toContain('Budget resets')
  })

  test('a new connection starts on the daily renewal', async () => {
    const body = await (await fetch(`${base}/connections/new`)).text()
    expect(body).toMatch(/value="daily" selected/)
    expect(body.match(/ selected/g)).toHaveLength(1)
  })

  describe('editing a connection', () => {
    const row = (id: number) =>
      temp.db
        .query<{ label: string | null; budget_msat: number | null; budget_renewal: string }, [number]>(
          'SELECT label, budget_msat, budget_renewal FROM connections WHERE id = ?',
        )
        .get(id)!
    const make = async (fields: Record<string, string>): Promise<number> => {
      await fetch(`${base}/connections/new`, { method: 'POST', body: new URLSearchParams({ budget_sats: '1000', ...fields }) })
      return temp.db.query<{ id: number }, []>('SELECT id FROM connections ORDER BY id DESC LIMIT 1').get()!.id
    }
    const edit = (id: number | string, fields: Record<string, string>, headers?: Record<string, string>) =>
      fetch(`${base}/connections/${id}/edit`, { method: 'POST', body: new URLSearchParams(fields), redirect: 'manual', headers })

    test('the form shows the current values; saving changes them', async () => {
      const id = await make({ label: 'old "name"', budget_sats: '1000', budget_renewal: 'weekly' })
      const form = await (await fetch(`${base}/connections/${id}`)).text()
      expect(form).toContain('value="old &quot;name&quot;"')
      expect(form).toMatch(/name="budget_sats"[^>]* value="1000"/)
      expect(form).toMatch(/value="weekly" selected/)

      const res = await edit(id, { label: 'new name', budget_sats: '300', budget_renewal: 'daily' })
      expect(res.status).toBe(303)
      expect(res.headers.get('location')).toBe(`/connections/${id}`)
      expect(row(id)).toEqual({ label: 'new name', budget_msat: 300_000, budget_renewal: 'daily' })
      expect(await (await fetch(`${base}/connections`)).text()).toContain('new name')
    })

    test('an emptied label goes; an emptied budget is refused', async () => {
      const id = await make({ label: 'x', budget_renewal: 'monthly' })
      expect((await edit(id, { label: '', budget_sats: '', budget_renewal: 'monthly' })).status).toBe(400)
      expect(row(id).label).toBe('x')
      await edit(id, { label: '', budget_sats: '1000', budget_renewal: 'monthly' })
      expect(row(id)).toEqual({ label: null, budget_msat: 1_000_000, budget_renewal: 'monthly' })
    })

    test('an unlimited connection from before stays so until it is saved with a budget', async () => {
      const id = await make({ label: 'old' })
      temp.db.query(`UPDATE connections SET budget_msat = NULL, budget_renewal = 'never' WHERE id = ?`).run(id)
      const page = await (await fetch(`${base}/connections/${id}`)).text()
      expect(page).toContain('∞ (unlimited)')
      expect(page).toMatch(/name="budget_sats"[^>]* value=""/)
      expect(page).toMatch(/value="daily" selected/)
      expect((await edit(id, { label: 'new', budget_sats: '' })).status).toBe(400)
      expect(row(id)).toEqual({ label: 'old', budget_msat: null, budget_renewal: 'never' })
    })

    test('a cap under what was spent: both pages show it', async () => {
      const id = await make({ budget_sats: '10000', budget_renewal: 'daily' })
      temp.db
        .query(
          `INSERT INTO transactions (connection_id, type, request_event_id, invoice, payment_hash, amount_msat, state, created_at)
           VALUES (?, 'outgoing', 'evt-edit-spent', 'lnbc1', 'hash-edit-spent', 5000000, 'settled', ?)`,
        )
        .run(id, Math.floor(Date.now() / 1000))
      await edit(id, { budget_sats: '1000', budget_renewal: 'daily' })
      for (const path of ['/connections', `/connections/${id}`]) {
        expect(await (await fetch(base + path)).text()).toContain('5,000 / 1,000 sats · daily')
      }
    })

    test('a bad budget is refused with what was typed, and changes nothing', async () => {
      const id = await make({ label: 'keep', budget_sats: '1000', budget_renewal: 'daily' })
      const res = await edit(id, { label: 'typed', budget_sats: '-5', budget_renewal: 'weekly' })
      expect(res.status).toBe(400)
      const body = await res.text()
      expect(body).toContain('budget must be')
      expect(body).toContain('<details open>')
      expect(body).toContain('value="typed"')
      expect(row(id)).toEqual({ label: 'keep', budget_msat: 1_000_000, budget_renewal: 'daily' })
    })

    test('not from another site, nor on a revoked or missing connection', async () => {
      const id = await make({ label: 'keep' })
      expect((await edit(id, { label: 'evil' }, { origin: 'https://evil.example' })).status).toBe(403)
      await fetch(`${base}/connections/${id}/revoke`, { method: 'POST' })
      expect((await edit(id, { label: 'late' })).status).toBe(404)
      expect(await (await fetch(`${base}/connections/${id}`)).text()).not.toContain('Edit label and budget')
      expect((await edit(999_999, { label: 'x' })).status).toBe(404)
      expect(row(id).label).toBe('keep')
    })
  })

  test('GET /send renders the form + breakdown', async () => {
    const res = await fetch(`${base}/send`)
    expect(res.status).toBe(200)
    const body = await res.text()
    expect(body).toContain('Send')
    expect(body).toContain('data-send-form')
    expect(body).toContain('Balance breakdown')
    // Consolidate-all Refresh is commented out (647bf09, arkd expiry-gap
    // gating — arkade-os/arkd#1119); restore this assertion together with
    // the send.ts UI block and the /refresh route.
    // expect(body).toContain('Refresh all')
  })

  test('POST /send (review) with empty destination is 400', async () => {
    const form = new FormData()
    form.set('destination', '')
    const res = await fetch(`${base}/send`, { method: 'POST', body: form })
    expect(res.status).toBe(400)
  })

  test('POST /send (review) onchain max with no funds is 400 (below dust)', async () => {
    const form = new FormData()
    form.set('destination', 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4')
    form.set('max', '1')
    const res = await fetch(`${base}/send`, { method: 'POST', body: form })
    expect(res.status).toBe(400)
    const body = await res.text()
    expect(body.toLowerCase()).toContain('dust')
  })

  test('POST /send (review) onchain with amount shows the breakdown, no row yet', async () => {
    const form = new FormData()
    form.set('destination', 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4')
    form.set('amount', '5000')
    const res = await fetch(`${base}/send`, { method: 'POST', body: form })
    expect(res.status).toBe(200)
    const body = await res.text()
    expect(body).toContain('Recipient receives')
    expect(body).toContain('Total leaving wallet')
    expect(body).toContain('Confirm')
    expect(body).toContain('/send/confirm')

    // Review must not move funds: no offboard row written.
    const count = temp.db.query<{ c: number }, []>(`SELECT COUNT(*) AS c FROM offboards`).get()
    expect(count?.c).toBe(0)
  })

  test('POST /send (review) takes a bitcoin: URI, with its amount', async () => {
    const form = new FormData()
    form.set('destination', 'BITCOIN:BC1QW508D6QEJXTDG4Y5R3ZARVARY0C5XW7KV8F3T4?amount=0.00005')
    const res = await fetch(`${base}/send`, { method: 'POST', body: form })
    expect(res.status).toBe(200)
    const body = await res.text()
    expect(body).toContain('5,000 sats')
    expect(body).toContain('name="destination" value="bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4"')
    expect(body).toContain('name="amount" value="5000"')
  })

  test('a destination that is none is refused at review and at confirm', async () => {
    for (const path of ['/send', '/send/confirm']) {
      const body = new URLSearchParams({ destination: 'https://example.com', amount: '5000' })
      const res = await fetch(`${base}${path}`, { method: 'POST', body })
      expect(res.status).toBe(400)
      expect(await res.text()).toContain('not an invoice')
    }
    expect(temp.db.query<{ c: number }, []>(`SELECT COUNT(*) AS c FROM offboards`).get()?.c).toBe(0)
  })

  describe('a Lightning address', () => {
    const post = (path: string, fields: Record<string, string>) => fetch(`${base}${path}`, { method: 'POST', body: new URLSearchParams(fields) })
    const offer = { tag: 'payRequest', callback: 'https://pay.example/cb', minSendable: 1_000, maxSendable: 10_000_000, metadata: '[["text/plain","tea <b>"]]' }
    const rows = () => temp.db.query<{ n: number }, []>('SELECT (SELECT count(*) FROM history) + (SELECT count(*) FROM offboards) AS n').get()!.n
    afterEach(() => {
      lnurlAnswers = {}
    })

    test('is reviewed as the invoice its server made', async () => {
      lnurlAnswers = { 'https://pay.example/.well-known/lnurlp/alice': offer, 'https://pay.example/cb?amount=2000000': { pr: INVOICE_2000_SAT } }
      const res = await post('/send', { destination: 'Alice@pay.example', amount: '2000' })
      const body = await res.text()
      expect(res.status).toBe(200)
      expect(body).toContain(`name="destination" value="${INVOICE_2000_SAT}"`)
      expect(body).toContain('name="memo" value="to alice@pay.example"')
      expect(body).toContain('tea &lt;b&gt;')
      expect(body).toContain('2,000 sats')
    })

    test('a server that asks for another amount, or none that answers, stops at the review', async () => {
      lnurlAnswers = { 'https://pay.example/.well-known/lnurlp/alice': offer, 'https://pay.example/cb?amount=3000000': { pr: INVOICE_2000_SAT } }
      for (const [fields, why] of [
        [{ destination: 'alice@pay.example', amount: '3000' }, 'instead of 3,000'],
        [{ destination: 'alice@pay.example', amount: '' }, 'enter an amount'],
        [{ destination: 'bob@pay.example', amount: '3000' }, 'no usable answer'],
      ] as const) {
        const res = await post('/send', fields)
        expect(res.status).toBe(400)
        expect(await res.text()).toContain(why)
      }
    })

    test('the confirm step pays invoices only: an address or a noffer there moves nothing', async () => {
      const before = rows()
      for (const destination of ['alice@pay.example', nofferEncode({ pubkey: 'ab'.repeat(32), relay: 'wss://r', offer: 'o', priceType: OfferPriceType.Spontaneous })]) {
        const res = await post('/send/confirm', { destination, amount: '5000' })
        expect(res.status).toBe(400)
        expect(await res.text()).toContain('review it first')
      }
      expect(rows()).toBe(before)
    })
  })

  describe('an invoice made here', () => {
    const create = (fields: Record<string, string>, headers: Record<string, string> = {}) =>
      fetch(`${base}/invoice`, { method: 'POST', body: new URLSearchParams(fields), headers, redirect: 'manual' })
    const invoices = () => temp.db.query<{ n: number }, []>(`SELECT count(*) AS n FROM history WHERE kind = 'invoice'`).get()!.n

    test('the dashboard has the form', async () => {
      expect(await (await fetch(`${base}/`)).text()).toContain('action="/invoice"')
    })

    test('leads to its own page, is in History, and turns to Received with its swap', async () => {
      const res = await create({ amount: '500', description: 'two <teas>' })
      expect(res.status).toBe(303)
      const path = res.headers.get('location')!
      expect(path).toMatch(/^\/invoice\/[0-9a-f]{64}$/)
      const hash = path.split('/').pop()!
      const page = async () => (await fetch(`${base}${path}`)).text()
      const open = await page()
      expect(open).toContain('500 sats')
      expect(open).toContain('two &lt;teas&gt;')
      expect(open).toContain(`data-invoice="${hash}"`)
      expect(open).not.toContain('Received')

      const repo = new SqliteAtomicSwapRepository(temp.db)
      for (const s of ['funded', 'claimed', 'settled'] as const) repo.transition(repo.getByPaymentHash(hash)!.id, s)
      expect(await page()).toContain('Received')
      expect(await (await fetch(`${base}/history`)).text()).toContain('two &lt;teas&gt;')
    })

    test('refused without an amount, from another site, or when arkswapd has none to give', async () => {
      const before = invoices()
      for (const amount of ['', '0', '-5', '1.5', 'x']) expect((await create({ amount })).status).toBe(400)
      expect((await create({ amount: '5', description: 'é'.repeat(320) })).status).toBe(400)
      expect((await create({ amount: '500' }, { origin: 'https://evil.example' })).status).toBe(403)
      const dry = await create({ amount: '500', description: 'no float' })
      expect(dry.status).toBe(502)
      expect(await dry.text()).toContain('cannot fund this right now')
      expect(invoices()).toBe(before)
      expect((await fetch(`${base}/invoice/${'0'.repeat(64)}`)).status).toBe(404)
    })
  })

  test('POST /send/parse says what a scanned code is', async () => {
    const parse = async (destination: string) =>
      (await fetch(`${base}/send/parse`, { method: 'POST', body: new URLSearchParams({ destination }) })).json()
    expect(await parse('bitcoin:bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4?amount=0.00005')).toEqual({
      ok: true,
      rail: 'onchain',
      destination: 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4',
      needsAmount: true,
      amountSats: 5000,
    })
    expect(await parse('nonsense')).toMatchObject({ ok: false })
  })

  test('the scanner: a button and a script where the host has one', async () => {
    const without = await (await fetch(`${base}/send`)).text()
    expect(without).not.toContain('<dialog')
    expect((await fetch(`${base}/assets/qr-scan.js`)).status).toBe(404)

    const withScanner = startWebServer({
      cfg: CFG,
      db: temp.db,
      state: readyState(),
      sseHub: new SseHub(),
      outbox: STUB_OUTBOX,
      bootReady: async () => {},
      qrScanner: async () => 'export const scanQr = 1',
    })
    try {
      const page = await (await fetch(`${withScanner.url}/send`)).text()
      expect(page).toContain('<dialog')
      // A quote lost in the template literal takes the whole form's script down.
      for (const [, script] of page.matchAll(/<script>([\s\S]*?)<\/script>/g)) expect(() => new Function(script!)).not.toThrow()
      const js = await fetch(`${withScanner.url}/assets/qr-scan.js`)
      expect(js.headers.get('content-type')).toContain('text/javascript')
      expect(await js.text()).toBe('export const scanQr = 1')
    } finally {
      await withScanner.stop()
    }
  })

  test('POST /send (review) lightning shows amount + fee + total', async () => {
    const invoice =
      'lnbc2500u1pvjluezpp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqdq5xysxxatsyp3k7enxv4jsxqzpuaztrnwngzn3kdzw5hydlzf03qdgm2hdq27cqv3agm2awhz5se903vruatfhq77w3ls4evs3ch9zw97j25emudupq63nyw24cg27h2rspfj9srp'
    const form = new FormData()
    form.set('destination', invoice)
    const res = await fetch(`${base}/send`, { method: 'POST', body: form })
    expect(res.status).toBe(200)
    const body = await res.text()
    expect(body).toContain('Lightning payment')
    expect(body).toContain('Fee')
    expect(body).toContain('5 sats')
    expect(body).toContain('Total leaving wallet')
    expect(body).toContain('250,005 sats')
  })

  // The payee's side of a noffer: remembers what it was asked for and answers
  // with the 2,000-sat invoice whatever that was.
  const payee = () => {
    const key = generateSecretKey()
    const asked: unknown[] = []
    let deliver: ((e: Event) => void) | undefined
    const pool = {
      subscribeMany: (_r: string[], _f: unknown, h: { onevent: (e: Event) => void }) => {
        deliver = h.onevent
        return { close: () => {} }
      },
      publish: (_r: string[], e: Event) => {
        asked.push(JSON.parse(decryptContent('nip44_v2', key, e.pubkey, e.content)).amount_sats)
        const content = encryptContent('nip44_v2', key, e.pubkey, JSON.stringify({ bolt11: INVOICE_2000_SAT }))
        deliver?.(finalizeEvent({ kind: 21001, created_at: 0, tags: [], content }, key))
        return [Promise.resolve('ok')]
      },
    }
    const noffer = (priceType: OfferPriceType) =>
      nofferEncode({ pubkey: getPublicKey(key), relay: 'wss://relay.example', offer: 'o', priceType })
    return { asked, noffer, pool: pool as unknown as import('nostr-tools/pool').SimplePool }
  }
  const coin = (value: number) =>
    ({ txid: 'aa'.repeat(32), vout: 0, value, isSpent: false, isSwept: false, isUnrolled: false, expiresAt: new Date(Date.now() + 20 * 86_400_000) }) as never
  const reviewNoffer = async (coins: number[], fields: Record<string, string>, priceType = OfferPriceType.Spontaneous) => {
    const p = payee()
    const state = readyState()
    if (state.current.mode !== 'ready') throw new Error('unreachable')
    state.current.pool = p.pool
    state.current.wallet = makeWalletStub({ balance: emptyBalance({ available: 0 }), address: 'tark1stub', vtxos: coins.map(coin) })
    const web = startWebServer({ cfg: CFG, db: temp.db, state, sseHub: new SseHub(), outbox: STUB_OUTBOX, bootReady: async () => {} })
    try {
      const body = new URLSearchParams({ destination: p.noffer(priceType), ...fields })
      return { text: await (await fetch(`${web.url}/send`, { method: 'POST', body })).text(), asked: p.asked }
    } finally {
      await web.stop()
    }
  }

  test('noffer Max asks for the amount that empties the wallet now, not the one the page filled in', async () => {
    // 2,001 = 2,000 + the 1-sat fee.
    const { text, asked } = await reviewNoffer([1_200, 801], { amount: '1234', max: '1' })
    expect(asked).toEqual([2_000])
    expect(text).toContain('2,001 sats')
    expect(text).toContain('This is the whole balance')
    expect(text).toContain('<table class="review">')
  })

  test('noffer Max refuses to strand sub-dust, before asking the payee for anything', async () => {
    const { text, asked } = await reviewNoffer([2_001, 100], { amount: '2000', max: '1' })
    expect(text).toContain('Max is disabled: 100 sats')
    expect(asked).toEqual([])
  })

  test('a fixed-price offer sets its own amount, Max or not', async () => {
    const { text, asked } = await reviewNoffer([9_000], { amount: '', max: '1' }, OfferPriceType.Fixed)
    expect(asked).toEqual([undefined])
    expect(text).toContain('2,001 sats')
    expect(text).not.toContain('This is the whole balance')
  })

  test('an offer that prices itself is reviewed at its own amount, and is no drain', async () => {
    const { text, asked } = await reviewNoffer([9_000], { amount: '', max: '1' }, OfferPriceType.Variable)
    expect(asked).toEqual([8_999])
    expect(text).toContain('2,001 sats')
    expect(text).not.toContain('This is the whole balance')
  })

  test('POST /send/confirm onchain records a pending offboard and acks', async () => {
    const form = new FormData()
    form.set('destination', 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4')
    form.set('amount', '5000')
    const res = await fetch(`${base}/send/confirm`, { method: 'POST', body: form })
    expect(res.status).toBe(200)
    const body = await res.text()
    expect(body).toContain('Offboard submitted')

    const row = temp.db
      .query<{ address: string; amount_sat: number }, []>(
        `SELECT address, amount_sat FROM offboards ORDER BY id DESC LIMIT 1`,
      )
      .get()
    expect(row?.address).toBe('bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4')
    expect(row?.amount_sat).toBe(5000) // recipient-net; fee 0 under empty intent-fee program
  })

  // The page carries the server's answer (src/refresh.ts); the stub settle()
  // lands at once, so the answer here is the finished round.
  test('POST /refresh shows the Ark server answer', async () => {
    const res = await fetch(`${base}/refresh`, { method: 'POST' })
    expect(res.status).toBe(200)
    const body = await res.text()
    expect(body).toContain('Done · Refresh')
    expect(body).toContain('settletxid-stub')
  })

  describe('refreshing before it is due', () => {
    const OWN = new ArkAddress(
      schnorr.getPublicKey(new Uint8Array(32).fill(1)),
      schnorr.getPublicKey(new Uint8Array(32).fill(2)),
      'ark',
    ).encode()
    const DEFERRED = 'INVALID_INTENT_PROOF (23): intent deferred: no input warrants a settlement now'
    const OFFERED = `${DEFERRED}, an early settlement is accepted for a fee of 1000 sats`
    type Settle = { inputs: { value: number }[]; outputs: { address: string; amount: bigint }[] }

    /** A wallet whose server refuses the free refresh with `refusal` (null = takes it). */
    const open = async (opts: { coins?: number[]; refusal?: string | null; paid?: () => Promise<string> } = {}) => {
      const t = openTempDb()
      const state = readyState()
      if (state.current.mode !== 'ready') throw new Error('unreachable')
      const server = { refusal: opts.refusal === undefined ? OFFERED : opts.refusal, onchainOutput: '1000.0', free: 0, paid: [] as Settle[] }
      const wallet = makeWalletStub({ address: OWN, vtxos: (opts.coins ?? [50_000, 99]).map(coin) })
      wallet.settle = (async (params?: Settle) => {
        if (!params) {
          server.free++
          if (server.refusal !== null) throw new Error(server.refusal)
          return 'free-round'
        }
        server.paid.push(params)
        return opts.paid ? opts.paid() : 'paid-round'
      }) as unknown as typeof wallet.settle
      state.current.wallet = wallet
      state.current.arkProvider = {
        getInfo: () => makeArkProviderStub({ intentFee: { onchainOutput: server.onchainOutput } }).getInfo(),
      } as typeof state.current.arkProvider
      const web = startWebServer({ cfg: CFG, db: t.db, state, sseHub: new SseHub(), outbox: STUB_OUTBOX, bootReady: async () => {} })
      const press = async (offer?: string) => {
        const res = await fetch(`${web.url}/refresh`, { method: 'POST', body: new URLSearchParams(offer ? { offer } : {}) })
        const text = await res.text()
        return { status: res.status, text, offer: /name="offer" value="([^"]+)"/.exec(text)?.[1] }
      }
      return {
        server,
        press,
        rows: () => listPaidRefreshes(t.db),
        history: async () => (await fetch(`${web.url}/history`)).text(),
        close: async () => {
          await web.stop()
          t.cleanup()
        },
      }
    }

    test('the price comes first; accepting it pays exactly that, once', async () => {
      const w = await open()
      try {
        const first = await w.press()
        expect(first.status).toBe(200)
        expect(first.text).toContain('Refresh now for 1,000 sats')
        expect(first.text).toContain('49,099 sats')
        expect(w.server.paid).toHaveLength(0)
        expect(w.rows()).toHaveLength(0)

        const done = await w.press(first.offer)
        expect(done.text).toContain('Done · Refresh')
        expect(w.server.free).toBe(2) // asked for the free one again first
        expect(w.server.paid).toHaveLength(1)
        expect(w.server.paid[0]!.inputs.map((v) => v.value)).toEqual([50_000, 99])
        expect(w.server.paid[0]!.outputs).toEqual([{ address: OWN, amount: 49_099n }])
        expect(w.rows()).toMatchObject([{ state: 'settled', arkTxid: 'paid-round', feeSat: 1000, outputSat: 49_099 }])
        const history = await w.history()
        expect(history).toContain('Early refresh')
        expect(history).toContain('49,099 sats')

        // the same form again only shows a new offer
        const again = await w.press(first.offer)
        expect(again.text).toContain('Refresh now for')
        expect(w.server.paid).toHaveLength(1)
      } finally {
        await w.close()
      }
    })

    test('a refresh that became free while the offer was open costs nothing', async () => {
      const w = await open()
      try {
        const { offer } = await w.press()
        w.server.refusal = null
        expect((await w.press(offer)).text).toContain('free-round')
        expect(w.server.paid).toHaveLength(0)
        expect(w.rows()).toHaveLength(0)
      } finally {
        await w.close()
      }
    })

    test('a raised fee is shown again, not charged', async () => {
      const w = await open()
      try {
        const { offer } = await w.press()
        w.server.onchainOutput = '1500.0'
        const res = await w.press(offer)
        expect(res.text).toContain('The price changed since the last page. Nothing was charged.')
        expect(res.text).toContain('Refresh now for 1,500 sats')
        expect(w.server.paid).toHaveLength(0)
        await w.press(res.offer)
        expect(w.server.paid[0]!.outputs[0]!.amount).toBe(48_599n)
      } finally {
        await w.close()
      }
    })

    test('too little money: says from how much, and what would be left of it', async () => {
      const w = await open({ coins: [1_200] })
      try {
        const res = await w.press()
        expect(res.text).toContain('1,330 sats')
        expect(res.text).toContain('330 sats')
        expect(res.offer).toBeUndefined()
        w.server.onchainOutput = '2000.0'
        expect((await w.press()).text).toContain('2,330 sats')
      } finally {
        await w.close()
      }
    })

    test('a server that takes no fee gets the plain answer', async () => {
      const w = await open({ refusal: DEFERRED })
      try {
        const res = await w.press()
        expect(res.text).toContain('Not yet · Refresh')
        expect(res.text).not.toContain('Refresh now for')
      } finally {
        await w.close()
      }
    })

    test('a paid refresh the server refuses: nothing charged, on record as failed', async () => {
      const w = await open({ paid: async () => { throw new Error('not enough liquidity for an early settlement now') } })
      try {
        const res = await w.press((await w.press()).offer)
        expect(res.status).toBe(400)
        expect(res.text).toContain('Nothing was charged')
        expect(res.text).toContain('not enough liquidity')
        expect(w.rows()).toMatchObject([{ state: 'failed', arkTxid: null }])
        expect((await w.press()).offer).toBeDefined() // and it can be tried again
      } finally {
        await w.close()
      }
    })

    test('while one is under way, pressing again starts nothing', async () => {
      let land!: (txid: string) => void
      const round = new Promise<string>((resolve) => (land = resolve))
      const w = await open({ paid: () => round })
      try {
        const { offer } = await w.press()
        const paying = w.press(offer)
        while (w.server.paid.length === 0) await Bun.sleep(5)
        const second = await w.press()
        expect(second.text).toContain('Already under way')
        expect(w.server.free).toBe(2)
        land('paid-round')
        await paying
        expect(w.server.paid).toHaveLength(1)
        expect((await w.press()).text).toContain('Refresh now for')
      } finally {
        await w.close()
      }
    })
  })
})

describe('web server — setup mode', () => {
  let temp: TempDb
  let web: WebServer
  let base: string
  let bootedWith: Uint8Array | null = null

  beforeAll(() => {
    temp = openTempDb()
    const state: AppStateRef = { current: { mode: 'setup' } }
    web = startWebServer({
      cfg: CFG,
      db: temp.db,
      state,
      sseHub: new SseHub(),
      outbox: STUB_OUTBOX,
      // Stub the server probe so /setup doesn't make real network calls to the
      // default (mainnet) URLs during tests. Rejection is covered separately.
      validateServer: async () => ({ ok: true }),
      bootReady: async (pk) => {
        // Don't actually bring up wallet/Lightning/nostr in tests — just record
        // the key the route handed us and flip mode like index.ts would.
        bootedWith = pk
        const wallet = makeWalletStub({ address: 'tark1stub' })
        state.current = {
          mode: 'ready',
          arkServerUrl: 'https://stub',
          wallet,
          intentTap: STUB_INTENT_TAP,
              nostr: STUB_NOSTR,
          offers: STUB_OFFERS,
          pool: STUB_POOL,
          caches: makeSwrCaches(wallet, emptyBalance()),
          arkAddress: 'tark1stub',
          boardingAddress: 'bc1qstubboarding',
          onboardingFeeProgram: '1000.0',
          arkProvider: makeArkProviderStub(),
          proofSync: STUB_PROOF_SYNC,
          exitEngine: STUB_EXIT_ENGINE,
        }
      },
    })
    base = web.url
  })

  afterAll(async () => {
    await web.stop()
    temp.cleanup()
  })

  test('non-setup routes redirect to /setup before an account exists', async () => {
    const res = await fetch(`${base}/`, { redirect: 'manual' })
    expect(res.status).toBe(303)
    expect(res.headers.get('location')).toBe('/setup')
  })

  test('GET /setup renders the form', async () => {
    const res = await fetch(`${base}/setup`)
    expect(res.status).toBe(200)
    const body = await res.text()
    expect(body).toContain('Ark server URL')
    expect(body).toContain('Lightning swap server (arkswapd) URL')
    expect(body).not.toContain('Boltz')
    expect(body).toContain('Generate new nsec')
  })

  test('POST /setup with bogus nsec returns the form with an error', async () => {
    const form = new FormData()
    form.set('mode', 'paste')
    form.set('nsec', 'not-an-nsec')
    const res = await fetch(`${base}/setup`, { method: 'POST', body: form })
    expect(res.status).toBe(400)
    const body = await res.text()
    expect(body).toContain('Could not parse nsec')
    // No account row should have been written for a parse failure.
    const row = temp.db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM accounts').get()
    expect(row?.c).toBe(0)
  })

  test('POST /setup with a valid generated key flips to ready mode', async () => {
    const form = new FormData()
    form.set('mode', 'generate')
    const res = await fetch(`${base}/setup`, { method: 'POST', body: form, redirect: 'manual' })
    expect(res.status).toBe(200)
    const body = await res.text()
    expect(body).toContain('nsec1') // generated nsec is shown on success page
    expect(bootedWith).not.toBeNull()
    expect(bootedWith!.length).toBe(32)

    // Account row exists, and GET / now serves the dashboard instead of redirecting.
    const accountRow = temp.db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM accounts').get()
    expect(accountRow?.c).toBe(1)
    // the fresh-start server row was written alongside the account (defaults,
    // since the form left the URL fields blank)
    const serverRow = temp.db
      .query<{ c: number }, []>('SELECT COUNT(*) AS c FROM bridge_server')
      .get()
    expect(serverRow?.c).toBe(1)
    const dashRes = await fetch(`${base}/`)
    expect(dashRes.status).toBe(200)
    const dashBody = await dashRes.text()
    expect(dashBody).toContain('Dashboard')
  })

  test('GET /setup once configured redirects to /', async () => {
    const res = await fetch(`${base}/setup`, { redirect: 'manual' })
    expect(res.status).toBe(303)
    expect(res.headers.get('location')).toBe('/')
  })
})

// The server choice is immutable once it sticks (change = drain + fresh
// sqlite), so /setup must persist NOTHING unless the set validates AND the
// wallet actually comes up. Both halves are covered here with an injected
// validator / bootReady so no real network is touched.
describe('web server — setup validation & rollback', () => {
  test('a rejected server set returns 400 and persists nothing', async () => {
    const temp = openTempDb()
    const state: AppStateRef = { current: { mode: 'setup' } }
    const web = startWebServer({
      cfg: CFG,
      db: temp.db,
      state,
      sseHub: new SseHub(),
      outbox: STUB_OUTBOX,
      validateServer: async () => ({ ok: false, reason: 'Ark server reports network regtest' }),
      bootReady: async () => {
        throw new Error('bootReady must not run when validation fails')
      },
    })
    try {
      const form = new FormData()
      form.set('mode', 'generate')
      const res = await fetch(`${web.url}/setup`, { method: 'POST', body: form })
      expect(res.status).toBe(400)
      expect(await res.text()).toContain('reports network regtest')
      const accounts = temp.db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM accounts').get()
      const servers = temp.db
        .query<{ c: number }, []>('SELECT COUNT(*) AS c FROM bridge_server')
        .get()
      expect(accounts?.c).toBe(0)
      expect(servers?.c).toBe(0)
      expect(state.current.mode).toBe('setup')
    } finally {
      await web.stop()
      temp.cleanup()
    }
  })

  test('a failed bring-up rolls back BOTH the account and the server row', async () => {
    const temp = openTempDb()
    const state: AppStateRef = { current: { mode: 'setup' } }
    const web = startWebServer({
      cfg: CFG,
      db: temp.db,
      state,
      sseHub: new SseHub(),
      outbox: STUB_OUTBOX,
      validateServer: async () => ({ ok: true }),
      bootReady: async () => {
        throw new Error('ASP unreachable')
      },
    })
    try {
      const form = new FormData()
      form.set('mode', 'generate')
      const res = await fetch(`${web.url}/setup`, { method: 'POST', body: form })
      expect(res.status).toBe(500)
      expect(await res.text()).toContain('failed to start the wallet')
      const accounts = temp.db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM accounts').get()
      const servers = temp.db
        .query<{ c: number }, []>('SELECT COUNT(*) AS c FROM bridge_server')
        .get()
      expect(accounts?.c).toBe(0)
      expect(servers?.c).toBe(0)
      expect(state.current.mode).toBe('setup')
    } finally {
      await web.stop()
      temp.cleanup()
    }
  })
})

// The Ark server and its arkswapd are chosen, validated and stored as a pair.
describe('web server — setup server pair', () => {
  const run = async (fields: Record<string, string>) => {
    const temp = openTempDb()
    const state: AppStateRef = { current: { mode: 'setup' } }
    const validated: ServerSet[] = []
    const web = startWebServer({
      cfg: CFG,
      db: temp.db,
      state,
      sseHub: new SseHub(),
      outbox: STUB_OUTBOX,
      validateServer: async (set) => {
        validated.push(set)
        return { ok: false, reason: 'stop before bring-up' }
      },
      bootReady: async () => {
        throw new Error('bootReady must not run when validation fails')
      },
    })
    try {
      const form = new FormData()
      form.set('mode', 'generate')
      for (const [k, v] of Object.entries(fields)) form.set(k, v)
      const res = await fetch(`${web.url}/setup`, { method: 'POST', body: form })
      const servers = temp.db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM bridge_server').get()
      return { status: res.status, body: await res.text(), validated, rows: servers?.c }
    } finally {
      await web.stop()
      temp.cleanup()
    }
  }

  test("the operator's choice validates the operator's Ark server with its arkswapd", async () => {
    const r = await run({ server_choice: 'hoppe' })
    expect(r.validated).toEqual([{ arkServerUrl: ARK_SERVER_URL, arkswapdUrl: ARKSWAPD_URL }])
  })

  test('a custom pair is validated as typed (trailing slash trimmed)', async () => {
    const r = await run({ server_choice: 'custom', ark_url: 'https://ark.x/', arkswapd_url: 'https://swap.x/' })
    expect(r.validated).toEqual([{ arkServerUrl: 'https://ark.x', arkswapdUrl: 'https://swap.x' }])
  })

  test('a custom Ark server without its arkswapd is refused before validation; nothing persisted', async () => {
    const r = await run({ server_choice: 'custom', ark_url: 'https://ark.x' })
    expect(r.status).toBe(400)
    expect(r.body).toContain('Enter both URLs')
    expect(r.body).toContain('https://ark.x') // the typed URL survives the re-render
    expect(r.validated).toEqual([])
    expect(r.rows).toBe(0)
  })
})

describe('web server — degraded mode', () => {
  let temp: TempDb
  let web: WebServer
  let base: string

  beforeAll(() => {
    temp = openTempDb()
    // one exit-ready vtxo in the vault — the page must render it from
    // sqlite alone (no wallet object exists in this mode)
    storeVtxoWithProofs(
      temp.db,
      {
        txid: 'a'.repeat(64),
        vout: 0,
        source: 'wallet',
        valueSat: 1000,
        script: '5120' + 'ab'.repeat(32),
        tapTree: 'c0de',
        status: 'preconfirmed',
        expiresAt: null,
        chain: [
          {
            txid: 'a'.repeat(64),
            type: ChainTxType.ARK,
            expiresAt: '',
            spends: ['c'.repeat(64)],
          },
          { txid: 'c'.repeat(64), type: ChainTxType.COMMITMENT, expiresAt: '', spends: [] },
        ],
      },
      [{ txid: 'a'.repeat(64), type: ChainTxType.ARK, psbtB64: 'psbt' }],
    )
    const state: AppStateRef = {
      current: {
        mode: 'degraded',
        error: 'getInfo: ConnectionRefused',
        since: Math.floor(Date.now() / 1000) - 120,
        attempts: 3,
        onchainAddress: 'bc1pstubfunding',
        exitEngine: STUB_EXIT_ENGINE,
      },
    }
    web = startWebServer({
      cfg: CFG,
      db: temp.db,
      state,
      sseHub: new SseHub(),
      outbox: STUB_OUTBOX,
      bootReady: async () => {},
    })
    base = web.url
  })

  afterAll(async () => {
    await web.stop()
    temp.cleanup()
  })

  test('/ renders the degraded status page from local data only', async () => {
    const res = await fetch(`${base}/`)
    expect(res.status).toBe(200)
    const body = await res.text()
    expect(body).toContain('unreachable')
    expect(body).toContain('getInfo: ConnectionRefused')
    expect(body).toContain('bc1pstubfunding')
    expect(body).toContain('1/1 vtxos exit-ready')
  })

  test('ready-only routes bounce to the status page', async () => {
    for (const path of ['/send', '/connections']) {
      const res = await fetch(`${base}${path}`, { redirect: 'manual' })
      expect(res.status).toBe(303)
      expect(res.headers.get('location')).toBe('/')
    }
  })

  test('/setup bounces to / — the account already exists', async () => {
    const res = await fetch(`${base}/setup`, { redirect: 'manual' })
    expect(res.status).toBe(303)
    expect(res.headers.get('location')).toBe('/')
  })

  test('/exit renders from the vault with the ASP dead', async () => {
    const res = await fetch(`${base}/exit`)
    expect(res.status).toBe(200)
    const body = await res.text()
    expect(body).toContain('Degraded mode')
    expect(body).toContain('one vtxo at a time')
    expect(body).toContain('1,000 sats') // the seeded vault vtxo
    expect(body).toContain('exit cost')
  })

  test('/exit carries the final-send section; route wiring rejects a stub issue', async () => {
    const res = await fetch(`${base}/exit`)
    const body = await res.text()
    expect(body).toContain('Final send')
    expect(body).toContain('show-btc-key')
    // stub engine refuses to issue → the error page, not a 500
    const post = await fetch(`${base}/exit/dest`, {
      method: 'POST',
      body: new URLSearchParams({ address: 'bc1qqq' }),
    })
    expect(post.status).toBe(400)
    expect(await post.text()).toContain('Challenge failed')
  })

  test('/exit/:txid/:vout renders DB-only and arms the client probe loop', async () => {
    // the stub engine's explorer() throws, so a 200 here proves the page
    // render never touched esplora — statuses are the fill-in loop's job
    const res = await fetch(`${base}/exit/${'a'.repeat(64)}/0`)
    expect(res.status).toBe(200)
    const body = await res.text()
    expect(body).toContain(`data-step="${'a'.repeat(64)}"`)
    expect(body).toContain('data-probe-note')
    expect(body).toContain(`/exit/${'a'.repeat(64)}/0/step/`)
    expect(body).toContain('not broadcast yet')
  })

  test('step endpoint answers 503 when no esplora resolves', async () => {
    const res = await fetch(`${base}/exit/${'a'.repeat(64)}/0/step/${'a'.repeat(64)}`)
    expect(res.status).toBe(503)
  })
})

describe('web server — exit step endpoint', () => {
  const TXID = 'a'.repeat(64)
  let temp: TempDb
  let web: WebServer
  let base: string

  beforeAll(() => {
    temp = openTempDb()
    storeVtxoWithProofs(
      temp.db,
      {
        txid: TXID,
        vout: 0,
        valueSat: 1000,
        source: 'wallet',
        script: '5120' + 'ab'.repeat(32),
        tapTree: 'c0de',
        status: 'preconfirmed',
        expiresAt: null,
        chain: [
          { txid: TXID, type: ChainTxType.ARK, expiresAt: '', spends: ['c'.repeat(64)] },
          { txid: 'c'.repeat(64), type: ChainTxType.COMMITMENT, expiresAt: '', spends: [] },
        ],
      },
      [{ txid: TXID, type: ChainTxType.ARK, psbtB64: 'psbt' }],
    )
    // explorer that has seen nothing — every probe answers "not broadcast"
    const explorer = {
      getTxStatus: async () => {
        throw new Error('not found')
      },
      getChainTip: async () => ({ height: 100, time: 60_000, hash: 'h' }),
    }
    const state: AppStateRef = {
      current: {
        mode: 'degraded',
        error: 'getInfo: ConnectionRefused',
        since: Math.floor(Date.now() / 1000) - 120,
        attempts: 3,
        onchainAddress: 'bc1pstubfunding',
        exitEngine: {
          ...STUB_EXIT_ENGINE,
          explorer: async () => explorer as unknown as Awaited<ReturnType<ExitEngine['explorer']>>,
        },
      },
    }
    web = startWebServer({
      cfg: CFG,
      db: temp.db,
      state,
      sseHub: new SseHub(),
      outbox: STUB_OUTBOX,
      bootReady: async () => {},
    })
    base = web.url
  })

  afterAll(async () => {
    await web.stop()
    temp.cleanup()
  })

  test('serves the probed step as status + rendered li', async () => {
    const res = await fetch(`${base}/exit/${TXID}/0/step/${TXID}`)
    expect(res.status).toBe(200)
    const d = (await res.json()) as { status: string; stepHtml: string; waitHtml?: string }
    expect(d.status).toBe('pending')
    expect(d.stepHtml).toContain(`data-step="${TXID}"`)
    expect(d.stepHtml).toContain('not broadcast yet')
    expect(d.waitHtml).toBeUndefined()
  })

  test('404 for txids outside the vtxo chain (no open esplora proxy)', async () => {
    const res = await fetch(`${base}/exit/${TXID}/0/step/${'b'.repeat(64)}`)
    expect(res.status).toBe(404)
    // commitment entries are metadata, not probeable steps
    const res2 = await fetch(`${base}/exit/${TXID}/0/step/${'c'.repeat(64)}`)
    expect(res2.status).toBe(404)
  })
})

describe('web server — exit forget', () => {
  const TXID = 'd'.repeat(64)
  let temp: TempDb
  let web: WebServer
  let base: string

  const seedRow = (): void => {
    storeVtxoWithProofs(
      temp.db,
      {
        txid: TXID,
        vout: 0,
        valueSat: 1000,
        source: 'wallet',
        script: '5120' + 'ab'.repeat(32),
        tapTree: 'c0de',
        status: 'preconfirmed',
        expiresAt: null,
        chain: [
          { txid: TXID, type: ChainTxType.ARK, expiresAt: '', spends: ['c'.repeat(64)] },
          { txid: 'c'.repeat(64), type: ChainTxType.COMMITMENT, expiresAt: '', spends: [] },
        ],
      },
      [{ txid: TXID, type: ChainTxType.ARK, psbtB64: 'psbt' }],
    )
  }

  beforeAll(() => {
    temp = openTempDb()
    seedRow()
    const state: AppStateRef = {
      current: {
        mode: 'degraded',
        error: 'getInfo: ConnectionRefused',
        since: Math.floor(Date.now() / 1000) - 120,
        attempts: 3,
        onchainAddress: 'bc1pstubfunding',
        exitEngine: STUB_EXIT_ENGINE,
      },
    }
    web = startWebServer({
      cfg: CFG,
      db: temp.db,
      state,
      sseHub: new SseHub(),
      outbox: STUB_OUTBOX,
      bootReady: async () => {},
    })
    base = web.url
  })

  afterAll(async () => {
    await web.stop()
    temp.cleanup()
  })

  test('404 when the vtxo is not in the vault', async () => {
    const res = await fetch(`${base}/exit/${'e'.repeat(64)}/0/forget`, {
      method: 'POST',
      redirect: 'manual',
    })
    expect(res.status).toBe(404)
  })

  test('409 on a live (non-quarantined) row — a misclick must not shred proofs', async () => {
    const res = await fetch(`${base}/exit/${TXID}/0/forget`, {
      method: 'POST',
      redirect: 'manual',
    })
    expect(res.status).toBe(409)
    expect(getVaultVtxo(temp.db, TXID, 0)).not.toBeNull()
    expect(getProofPsbts(temp.db, [TXID]).size).toBe(1)
  })

  test('quarantined row: deletes it and its orphaned proofs, bounces to /exit', async () => {
    quarantineVtxo(temp.db, TXID, 0, 'test quarantine')
    const res = await fetch(`${base}/exit/${TXID}/0/forget`, {
      method: 'POST',
      redirect: 'manual',
    })
    expect(res.status).toBe(303)
    expect(res.headers.get('location')).toContain('/exit')
    expect(getVaultVtxo(temp.db, TXID, 0)).toBeNull()
    expect(getProofPsbts(temp.db, [TXID]).size).toBe(0)
    seedRow() // restore for any later test in this block
  })
})
