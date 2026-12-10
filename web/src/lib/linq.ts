import { createHmac, timingSafeEqual } from 'node:crypto'

/**
 * Linq's B2B offramp API, server side only (Linq-Monad integration guide, December 2026).
 * AUSD or USDC on Monad in, naira to a Nigerian bank account out. See lib/naira.ts for why
 * Henad never holds the money.
 *
 * LINQ_API_KEY and LINQ_WEBHOOK_SECRET live in the server environment and nowhere else.
 * Neither is ever logged, echoed or sent to the browser, and no bank detail is logged.
 */

/** The base URL in the guide. LINQ_BASE_URL overrides it if Linq moves hosts. */
const DEFAULT_BASE = 'https://confidential-brianna-uselinq-52e2b233.koyeb.app'
const TIMEOUT_MS = 15_000

export class LinqError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

export function linqKey(): string | null {
  return process.env.LINQ_API_KEY?.trim() || null
}

function base(): string {
  const url = (process.env.LINQ_BASE_URL?.trim() || DEFAULT_BASE).replace(/\/+$/, '')
  if (!url.startsWith('https://')) throw new LinqError(500, 'LINQ_BASE_URL must be an https address')
  return url
}

/** Linq's own words for a refusal, when it sent any, kept short. */
function reason(body: unknown, fallback: string): string {
  if (body && typeof body === 'object') {
    const b = body as Record<string, unknown>
    for (const k of ['error', 'message', 'detail']) {
      const v = b[k]
      if (typeof v === 'string' && v.trim()) return v.trim().slice(0, 200)
    }
  }
  return fallback
}

type Init = { method: 'GET' | 'POST'; key?: string; body?: unknown }

/**
 * Retry what did not land: no answer, Linq busy, or Linq rate-limiting. Safe for every call
 * here, because the reads change nothing and order creation carries an idempotency key.
 */
async function call(path: string, init: Init): Promise<unknown> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await once(path, init)
    } catch (error) {
      const transient = error instanceof LinqError && (error.status === 429 || error.status >= 500)
      if (!transient || attempt === 2) throw error
      await new Promise((r) => setTimeout(r, 400 * (attempt + 1)))
    }
  }
}

async function once(path: string, init: Init): Promise<unknown> {
  const headers: Record<string, string> = { Accept: 'application/json' }
  if (init.key) headers['X-API-Key'] = init.key
  if (init.body !== undefined) headers['Content-Type'] = 'application/json'
  let res: Response
  try {
    res = await fetch(`${base()}${path}`, {
      method: init.method,
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      cache: 'no-store',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
  } catch (error) {
    if (error instanceof LinqError) throw error
    throw new LinqError(504, 'Linq did not answer')
  }
  const body: unknown = await res.json().catch(() => null)
  if (!res.ok) throw new LinqError(res.status, reason(body, `Linq answered ${res.status}`))
  // Linq answered, but not in a shape anyone can read: trying again cannot help.
  if (body === null) throw new LinqError(422, 'Linq sent an answer that could not be read')
  return body
}

export interface LinqRate {
  /** Naira per dollar. */
  rate: number
  /** The coins this rate applies to, upper case. */
  coins: string[]
}

let cachedRate: { value: LinqRate; until: number } | null = null

/** The public rate (no key needed), held for a few seconds so a busy screen does not hammer Linq. */
export async function linqRate(maxAgeMs = 15_000): Promise<LinqRate> {
  const now = Date.now()
  if (cachedRate && cachedRate.until > now && maxAgeMs > 0) return cachedRate.value
  const body = (await call('/b2b/rate', { method: 'GET' })) as Record<string, unknown>
  const rate = body.rate
  if (typeof rate !== 'number' || !Number.isFinite(rate) || rate <= 0 || body.currency !== 'NGN') throw new LinqError(502, 'Linq sent a rate that could not be read')
  const coins = Array.isArray(body.appliesTo) ? body.appliesTo.filter((c): c is string => typeof c === 'string').map((c) => c.toUpperCase()) : []
  const value = { rate, coins }
  cachedRate = { value, until: now + 15_000 }
  return value
}

/** The name the bank holds for this account number: what the payer checks before paying. */
export async function linqVerifyBank(key: string, bankCode: string, accountNumber: string): Promise<{ accountName: string; bankName: string }> {
  const raw = (await call('/b2b/verifybank', { method: 'POST', key, body: { bankCode, accountNumber } })) as Record<string, unknown>
  // The guide names the two fields but not whether they sit at the top level.
  const body = raw.data && typeof raw.data === 'object' ? (raw.data as Record<string, unknown>) : raw
  const accountName = typeof body.accountName === 'string' ? body.accountName.trim() : ''
  // Linq leaves the bank's name empty for some banks (OPay, seen by ReeF). The caller knows which bank it asked about.
  const bankName = typeof body.bankName === 'string' ? body.bankName.trim() : ''
  if (!accountName || accountName.length > 150 || bankName.length > 150) throw new LinqError(422, 'The bank did not return a name for that account')
  return { accountName, bankName }
}

export interface LinqOrderRequest {
  coin: 'ausd' | 'usdc'
  amountNGN?: number
  amountStableCoin?: number
  bankAccount: string
  bankCode: string
  bankName: string
  accountName: string
  refundAddress: string
  customerRef: string
  idempotencyKey: string
}

/** Create the order on Monad. The caller checks the answer (lib/naira.ts checkOrder) before using it. */
export function linqCreateOrder(key: string, order: LinqOrderRequest): Promise<unknown> {
  return call('/b2b/offramp', {
    method: 'POST',
    key,
    body: {
      ...order,
      chain: 'monad',
      currency: 'NGN',
      // People hold their own keys, so what arrives is never guaranteed to match the order.
      // With manualDeposit Linq pays out on what really arrived; without it a short deposit
      // would still be paid in full, out of the business balance. Never make this optional.
      manualDeposit: true,
    },
  })
}

export async function linqStatus(key: string, id: string): Promise<unknown> {
  const body = (await call(`/b2b/status?id=${encodeURIComponent(id)}`, { method: 'GET', key })) as Record<string, unknown>
  const inner = body.data && typeof body.data === 'object' ? (body.data as Record<string, unknown>) : body
  return inner.status
}

/**
 * X-Linq-Signature is `sha256=<hex>`: HMAC-SHA256 of the raw body under the webhook secret.
 * Compared in constant time; a header of the wrong length is simply wrong (timingSafeEqual
 * throws on unequal lengths, which the guide's snippet does not guard).
 */
export function verifyLinqSignature(rawBody: string, header: string | null, secret: string): boolean {
  if (!header || !secret) return false
  const expected = Buffer.from(`sha256=${createHmac('sha256', secret).update(rawBody).digest('hex')}`)
  const given = Buffer.from(header.trim())
  return given.length === expected.length && timingSafeEqual(given, expected)
}
