import type { OperatorInfo, Wallet } from '@arkade-os/sdk'
import { maybeArkError } from '@arkade-os/sdk'
import { policyFor, SCRIPT_VERSION, sendOffer, type SendTerms } from 'arkswap-core'
import { NotSubmitted, type Carrier } from '../submits'
import { getJson } from './http'
import type { InitResponse } from './send'

// The short way to open a send: everything /send/init answers, the wallet can
// work out itself once it knows arkswapd's terms, so the funding goes out as the
// first request instead of the second. arkswapd hands it to the Ark server
// (/send/open) after looking for reasons not to. It is a way around one round
// trip and nothing more: whatever stops it before money moved, atomicSend starts
// over with /send/init.

/** What /v1/swap/info says of sends, if we can use it. */
export function readSendTerms(raw: unknown): SendTerms | undefined {
  const t = (raw ?? {}) as SendTerms
  const positive = (n: unknown): boolean => Number.isInteger(n) && (n as number) > 0
  const usable =
    t.scriptVersion === SCRIPT_VERSION &&
    typeof t.pubkey === 'string' &&
    /^[0-9a-f]{64}$/.test(t.pubkey) &&
    typeof t.feePercent === 'number' &&
    t.feePercent >= 0 &&
    [t.windowSecs, t.payMarginSecs, t.blockTimeSecs, t.nowSecs].every(positive)
  return usable ? t : undefined
}

export interface SendTermsWatch {
  /** The push channel came up or went down (push_ws.ts). */
  onState(up: boolean): void
  /** The terms, on arkswapd's clock; undefined = open with /send/init. */
  current(): SendTerms | undefined
}

/**
 * arkswapd's terms, for as long as its push channel is up. They only change with a
 * restart, which takes the channel down, so they need no age limit of their own.
 * And with arkswapd gone there must be none: a send then has to fail at /send/init,
 * before anything moves, not halfway into a submit nobody answers.
 */
export function watchSendTerms(arkswapdUrl: string, now = () => Math.floor(Date.now() / 1000)): SendTermsWatch {
  interface Link {
    asking?: boolean
    answered?: boolean
    terms?: SendTerms
    /** arkswapd's clock minus ours: it refuses a T more than two minutes off its own. */
    ahead: number
  }
  let link: Link | undefined
  const ask = (l: Link): void => {
    if (l.asking || l.answered) return
    l.asking = true
    void getJson<{ send?: unknown }>(`${arkswapdUrl}/v1/swap/info`)
      .then((info) => {
        l.answered = true
        l.terms = readSendTerms(info.send)
        if (l.terms) l.ahead = l.terms.nowSecs - now()
      })
      .catch((err: unknown) => console.warn(`atomic send: arkswapd's terms unknown (${err instanceof Error ? err.message : err}) — asking again at the next send`))
      .finally(() => (l.asking = false))
  }
  return {
    onState(up) {
      link = up ? { ahead: 0 } : undefined
      if (link) ask(link)
    },
    current() {
      if (!link) return undefined
      ask(link)
      return link.terms && { ...link.terms, nowSecs: now() + link.ahead }
    },
  }
}

/** What a send starts from when it doesn't ask arkswapd first. */
export interface Opening {
  info: OperatorInfo
  /** What /send/init would have answered, but for the id (ours) and T (never measured down). */
  init: InitResponse
}

export async function openOurselves(wallet: Wallet, terms: SendTerms, swapId: string, amount: number): Promise<Opening> {
  const info = await wallet.arkProvider.getInfo()
  const dust = Number(info.dust)
  const { refundLocktime, feeSats, vhtlc } = sendOffer(policyFor(Number(info.unilateralExitDelay), info.network), { ...terms, amount, dust })
  return {
    info,
    init: {
      swapId,
      boltzPubkey: terms.pubkey,
      refundLocktime,
      exitDelay: String(info.unilateralExitDelay),
      feeSats,
      dust,
      vtxoMin: Number(info.vtxoMinAmount),
      script: vhtlc ? 'vhtlc' : 'atomic4',
      scriptVersion: terms.scriptVersion,
      vhtlc,
    },
  }
}

/** Answers that come from in front of arkswapd's own code, or from one that has no such route. */
const NEVER_TAKEN = [404, 405, 413, 429]

/**
 * Submits the funding through arkswapd, which writes the swap down and passes the
 * Ark server's answer back as it came. The checkpoints carry no signature of ours.
 */
export function openVia(arkswapdUrl: string, swap: { init: InitResponse; info: OperatorInfo; invoice: string; userPubkey: string }): Carrier {
  return async (arkTx, checkpoints) => {
    const { swapId, refundLocktime, feeSats, scriptVersion } = swap.init
    const res = await fetch(`${arkswapdUrl}/v1/swap/send/open`, {
      method: 'POST',
      body: JSON.stringify({
        swapId,
        invoice: swap.invoice,
        userPubkey: swap.userPubkey,
        scriptVersion,
        refundLocktime,
        feeSats,
        arkTx,
        checkpoints,
        // Of the info the script was built from: the Ark server refuses a stale one.
        digest: swap.info.digest,
      }),
    })
    const text = await res.text()
    const answer = parsed(text)
    if (res.ok && typeof answer.finalArkTx === 'string' && Array.isArray(answer.signedCheckpointTxs)) {
      return { arkTxid: String(answer.arkTxid), finalArkTx: answer.finalArkTx, signedCheckpointTxs: answer.signedCheckpointTxs as string[] }
    }
    if (answer.refused === true || NEVER_TAKEN.includes(res.status)) throw new NotSubmitted(String(answer.error ?? `HTTP ${res.status}`))
    throw maybeArkError(new Error(text)) ?? new Error(`/send/open -> ${res.status}: ${text.slice(0, 300)}`)
  }
}

function parsed(text: string): Record<string, unknown> {
  try {
    const v: unknown = JSON.parse(text)
    return typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}
