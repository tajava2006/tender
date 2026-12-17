import type { Logger } from '../log.ts'
import type { LndClient } from './client.ts'

// One slow or dropped answer is not an outage; two in a row is.
const DOWN_AFTER_MISSES = 2

/**
 * Whether LND answers, asked every few seconds. Without LND arkswapd can do no
 * new swap, so to its users that is arkswapd being down: while this says no,
 * the public API refuses new business and drops the push sockets (http.ts).
 * Locked, unreachable and "its certificate changed" all count — GetInfo fails
 * on each. Starts as down, until the first answer.
 */
export class LndLiveness {
  private answered = false
  private misses = 0
  private checking = false
  private timer?: ReturnType<typeof setInterval>

  constructor(
    private readonly d: {
      lnd: Pick<LndClient, 'getInfo'>
      log: Logger
      /** It stopped answering after it had been. */
      onDown: () => void
    },
    private readonly intervalMs = 15_000,
  ) {}

  get up(): boolean {
    return this.answered
  }

  start(): void {
    if (this.timer) return
    void this.check()
    this.timer = setInterval(() => void this.check(), this.intervalMs)
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
  }

  /** One look. Skipped while the previous one still waits for its deadline. */
  async check(): Promise<void> {
    if (this.checking) return
    this.checking = true
    try {
      await this.d.lnd.getInfo()
      this.misses = 0
      if (!this.answered) this.d.log.info('lnd answers: taking swaps')
      this.answered = true
    } catch (e) {
      this.misses++
      if (!this.answered || this.misses < DOWN_AFTER_MISSES) return
      this.answered = false
      this.d.log.warn(`lnd stopped answering, refusing new swaps until it does: ${(e as Error).message}`)
      this.d.onDown()
    } finally {
      this.checking = false
    }
  }
}
