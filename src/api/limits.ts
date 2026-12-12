/** MAX limits count starts, not completed requests. Use a monotonic clock so
 * wall-clock corrections cannot release a burst or strand the queue. */
export const MAX_REQUESTS_PER_BOT_PER_SECOND = 30;
export const MAX_SENDS_PER_CHAT_PER_SECOND = 2;

let sequence = 0;
type Waiting = { order: number; tryStart: (from?: Budget) => void };

/** A single key. Its only timer wakes pending attempts or forgets an idle window. */
class Budget {
  private readonly starts: number[] = [];
  private readonly answers = new Set<Waiting>();
  private readonly regular = new Set<Waiting>();
  private timer?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly forget: () => void,
  ) {}

  private get waiting(): boolean {
    return this.answers.size > 0 || this.regular.size > 0;
  }

  private prune(now: number): void {
    while (this.starts.length && this.starts[0] + this.windowMs <= now) this.starts.shift();
  }

  blocked(now: number, from?: Budget): boolean {
    // A request arriving right at expiry must not jump the queue before our
    // wake-up timer gets to run. The job being woken has already waited here.
    if (from !== this && this.waiting) return true;
    this.prune(now);
    return this.starts.length >= this.limit;
  }

  spend(now: number): void {
    this.starts.push(now);
    this.arm();
  }

  wait(job: Waiting, priority: boolean): () => void {
    const queue = priority ? this.answers : this.regular;
    const first = !this.waiting;
    queue.add(job);
    if (first) this.arm();
    return () => {
      queue.delete(job);
      if (!this.waiting) this.arm();
    };
  }

  private arm(): void {
    clearTimeout(this.timer);
    if (!this.starts.length) {
      this.forget();
      return;
    }
    const start = this.waiting ? this.starts[0] : this.starts[this.starts.length - 1];
    this.timer = setTimeout(() => this.wake(), start + this.windowMs - performance.now());
    // Never hold the process open just for pruning, but a pending request needs its timer.
    if (!this.waiting) this.timer.unref();
  }

  private wake(): void {
    // A queued request may now be blocked by its other budget. Recheck both,
    // without holding this slot or delaying eligible work for another chat.
    for (const queue of [this.answers, this.regular]) {
      // A job can move between bot and chat queues. Its original position,
      // not the order in which the two timers fired, determines FIFO.
      for (const job of [...queue].sort((a, b) => a.order - b.order)) {
        if (this.blocked(performance.now(), this)) break;
        if (queue.delete(job)) job.tryStart(this);
      }
    }
    this.prune(performance.now());
    this.arm();
  }
}

/** Keyed sliding windows. A key is removed after its last start ages out. */
export class MaxChatSendLimiter {
  private readonly budgets = new Map<string, Budget>();

  constructor(
    private readonly limit = MAX_SENDS_PER_CHAT_PER_SECOND,
    private readonly windowMs = 1000,
  ) {}

  /** @internal Look up without allocating anything until a request actually starts. */
  blocked(key: string, now: number, from?: Budget): Budget | undefined {
    const budget = this.budgets.get(key);
    return budget?.blocked(now, from) ? budget : undefined;
  }

  /** @internal */
  spend(key: string, now: number): void {
    let budget = this.budgets.get(key);
    if (!budget) {
      budget = new Budget(this.limit, this.windowMs, () => this.budgets.delete(key));
      this.budgets.set(key, budget);
    }
    budget.spend(now);
  }

  acquire(key: string, signal?: AbortSignal): Promise<void> {
    return schedule([{ limiter: this, key }], async () => {}, false, signal);
  }
}

type Constraint = { limiter: MaxChatSendLimiter; key: string };

/** Check and debit all applicable windows together, immediately before dispatch.
 * Reserving a chat slot before waiting for a bot slot (or vice versa) would
 * allow a second burst when the backlog is finally released. */
function schedule<T>(
  constraints: Constraint[],
  run: () => Promise<T>,
  priority: boolean,
  signal?: AbortSignal,
): Promise<T> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    let dequeue: (() => void) | undefined;
    const abort = () => {
      dequeue?.();
      reject(signal?.reason);
    };
    const job: Waiting = {
      order: sequence++,
      tryStart(from?: Budget) {
        if (signal?.aborted) return abort();
        const now = performance.now();
        for (const { limiter, key } of constraints) {
          const blocked = limiter.blocked(key, now, from);
          if (blocked) {
            dequeue = blocked.wait(job, priority);
            return;
          }
        }
        signal?.removeEventListener('abort', abort);
        for (const { limiter, key } of constraints) limiter.spend(key, now);
        try {
          resolve(run());
        } catch (error) {
          // A deferred start runs on a timer, outside the Promise executor.
          reject(error);
        }
      },
    };
    signal?.addEventListener('abort', abort, { once: true });
    job.tryStart();
  });
}

let bots = new MaxChatSendLimiter(MAX_REQUESTS_PER_BOT_PER_SECOND);
let chats = new MaxChatSendLimiter();

export function scheduleMaxRequest<T>(
  tokenKey: string,
  run: () => Promise<T>,
  opts: {
    chat?: string;
    sendLimiter?: MaxChatSendLimiter | null;
    answer?: boolean;
    signal?: AbortSignal;
  } = {},
): Promise<T> {
  const constraints = [{ limiter: bots, key: tokenKey }];
  if (opts.chat && opts.sendLimiter !== null) {
    constraints.push({ limiter: opts.sendLimiter ?? chats, key: tokenKey + ':' + opts.chat });
  }
  return schedule(constraints, run, !!opts.answer, opts.signal);
}

/** @internal The fetch seam and both process-wide budgets are reset between tests. */
export function resetMaxSendLimiterForTests(): void {
  bots = new MaxChatSendLimiter(MAX_REQUESTS_PER_BOT_PER_SECOND);
  chats = new MaxChatSendLimiter();
}
