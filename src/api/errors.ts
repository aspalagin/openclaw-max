export class MaxApiError extends Error {
  /** MAX error code from the response body, e.g. "attachment.not.ready" */
  public code?: string;
  /** Parsed Retry-After (ms), when the response carried one */
  public retryAfterMs?: number;

  constructor(
    message: string,
    public status: number,
    public body?: unknown,
  ) {
    super(message);
    this.name = 'MaxApiError';
    if (body && typeof body === 'object') {
      const code = (body as Record<string, unknown>).code;
      if (typeof code === 'string') this.code = code;
    }
  }
}

/** A completed request refused by MAX, not an HTTP failure eligible for a send fallback. */
export class MaxApiResultError extends Error {
  constructor(
    message: string,
    public status: number,
    public code?: string | null,
  ) {
    super(message);
    this.name = 'MaxApiResultError';
  }
}

/** A MAX error code as it may appear in the log: a short dotted identifier. */
const LOGGABLE_ERROR_CODE = /^[A-Za-z0-9][\w.-]{0,63}$/;
/** A localization key MAX puts in `message`, e.g. "Key: errors.process.attachment.movie.not.owner". */
const LOGGABLE_ERROR_KEY = /^Key:\s*(errors\.[\w.-]{1,100})$/;

/**
 * The machine-readable part of a MAX error response for the log: `code`
 * (e.g. "proto.payload") and, when `message` is a bare localization key, that
 * key. Free-form `message` text is left out: MAX documents it only as a
 * human-readable description and some messages quote the request (e.g. "Path
 * /chats is not recognized"), so it may echo user data. Accepts the parsed
 * body or the raw response text; an empty or non-JSON body yields "".
 * @internal exported for testing.
 */
export function describeMaxErrorBody(body: unknown): string {
  let parsed = body;
  if (typeof body === 'string') {
    try {
      parsed = JSON.parse(body);
    } catch {
      return '';
    }
  }
  if (!parsed || typeof parsed !== 'object') return '';
  const { code, message } = parsed as { code?: unknown; message?: unknown };
  const parts: string[] = [];
  if (typeof code === 'string' && LOGGABLE_ERROR_CODE.test(code)) parts.push(`code=${code}`);
  const key =
    typeof message === 'string' ? LOGGABLE_ERROR_KEY.exec(message.trim())?.[1] : undefined;
  if (key) parts.push(`key=${key}`);
  return parts.join(' ');
}

/**
 * A request that hit the client-side deadline (our AbortController), as opposed
 * to a caller-supplied stop signal. Carries the stalled phase so the send path
 * can decide whether one retry on a fresh connection is safe.
 */
export class MaxRequestTimeoutError extends Error {
  constructor(
    public method: string,
    public path: string,
    public elapsedMs: number,
    public phase: 'awaiting-response' | 'reading-body',
  ) {
    super(`MAX API ${method} ${path} timed out after ${elapsedMs}ms (phase=${phase})`);
    this.name = 'MaxRequestTimeoutError';
  }
}
