import { getAddress, isAddress } from 'viem'
import { HENAD, HENAD_CLAIMS, MONAD_MAINNET_ID, TOKENS } from '@henad/core'
import { appChainId, isLocalFork } from '@/lib/chain'
import { LinqError, linqCreateOrder, linqKey, linqRate, linqStatus, linqVerifyBank } from '@/lib/linq'
import { ORDER_WINDOW_MS, bankName, checkOrder, isAccountNumber, isBankCode, isNairaCoin, orderStatus, parseAmount, type NairaOrder } from '@/lib/naira'
import { RateLimiter, clientIp } from '@/lib/settle/relay'

/**
 * Naira to a Nigerian bank account, through Linq (lib/linq.ts, lib/naira.ts).
 *
 *   GET             — Linq's public rate, and whether this deployment can take orders
 *   POST verify     — the name the bank holds for an account number
 *   POST order      — create the order; answers only with an order that passed checkOrder
 *   POST status     — where an order has got to
 *
 * Only these calls reach Linq; nothing here forwards an arbitrary path. Bank details pass
 * through to Linq and are neither stored nor logged.
 */
export const dynamic = 'force-dynamic'

// A name lookup is a small privacy oracle and an order holds a deposit address at Linq, so
// both are kept slow per address. Status is polled every few seconds while a payout runs.
const verifyLimiter = new RateLimiter(12, 60_000)
const orderLimiter = new RateLimiter(6, 60_000)
const statusLimiter = new RateLimiter(90, 60_000)
// And for everyone together: one Linq key serves the whole deployment and Linq rate-limits it.
const verifyAll = new RateLimiter(60, 60_000)
const orderAll = new RateLimiter(30, 60_000)

/**
 * LINQ_ALLOWED_ADDRESSES, when set, names the only Henad accounts that may create orders
 * (comma-separated). For rehearsing on mainnet before the route is open to everyone.
 */
function allowed(address: string): boolean {
  const list = (process.env.LINQ_ALLOWED_ADDRESSES ?? '')
    .split(',')
    .map((a) => a.trim().toLowerCase())
    .filter(Boolean)
  return list.length === 0 || list.includes(address.toLowerCase())
}

const NO_STORE = { 'Cache-Control': 'private, no-store' }

function fail(status: number, error: string): Response {
  return Response.json({ error }, { status, headers: NO_STORE })
}

/** Linq is on Monad mainnet only; a fork or testnet account has nothing real to send. */
function onMainnet(): boolean {
  return appChainId() === MONAD_MAINNET_ID && !isLocalFork()
}

/**
 * The provider's own words name the real problem better than anything invented here (an
 * account that does not exist, a coin it cannot take), so they are passed on, with its name
 * taken out: who pays the bank is not something the screen says.
 */
function unnamed(message: string): string {
  // lib/linq.ts's own fallback when the provider sent no words at all.
  if (/answered \d{3}$/.test(message)) return 'That request was refused. Check the details and try again.'
  return message.replace(/\blinq(['’]s)?\b/gi, 'the payout service').replace(/\s+/g, ' ').trim()
}

function explain(error: unknown): Response {
  if (error instanceof LinqError) {
    if (error.status === 401 || error.status === 403) {
      console.error('[linq] key refused', error.status)
      return fail(503, 'Naira payouts are not set up correctly on this deployment.')
    }
    if (error.status === 429) return fail(429, 'Payouts are busy. Wait a minute and try again.')
    if (error.status === 400 || error.status === 404 || error.status === 409 || error.status === 422) return fail(422, unnamed(error.message))
    console.error('[linq]', error.status)
    return fail(502, 'The payout service did not answer just now. Try again.')
  }
  console.error('[linq]', error instanceof Error ? error.name : 'error')
  return fail(502, 'Could not reach the payout service. Try again.')
}

export async function GET(): Promise<Response> {
  try {
    const { rate, coins } = await linqRate()
    // Only the coins Henad offers: the provider's full list says who the provider is.
    return Response.json({ rate, coins: coins.filter(isNairaCoin), available: !!linqKey() && onMainnet() }, { headers: NO_STORE })
  } catch (error) {
    return explain(error)
  }
}

export async function POST(request: Request): Promise<Response> {
  const body: unknown = await request.json().catch(() => null)
  if (!body || typeof body !== 'object') return fail(400, 'Send a JSON body.')
  const b = body as Record<string, unknown>
  const ip = clientIp(request.headers)

  const key = linqKey()
  if (!key) return fail(503, 'Naira payouts are not switched on for this deployment yet.')

  try {
    if (b.action === 'verify') {
      if (!verifyLimiter.allow(ip) || !verifyAll.allow('all')) return fail(429, 'Too many lookups. Wait a minute and try again.')
      if (!isBankCode(b.bankCode) || !isAccountNumber(b.accountNumber)) return fail(400, 'Choose a bank and enter the ten-digit account number.')
      const found = await linqVerifyBank(key, b.bankCode, b.accountNumber)
      return Response.json({ accountName: found.accountName, bankName: found.bankName || bankName(b.bankCode) }, { headers: NO_STORE })
    }

    if (b.action === 'status') {
      if (!statusLimiter.allow(ip)) return fail(429, 'Checking too often. It will update shortly.')
      if (typeof b.id !== 'string' || !/^[A-Za-z0-9-]{8,100}$/.test(b.id)) return fail(400, 'That is not an order id.')
      // Null when Linq used a word nobody has seen: the screen keeps what it had.
      return Response.json({ status: orderStatus(await linqStatus(key, b.id)) }, { headers: NO_STORE })
    }

    if (b.action === 'order') {
      if (!onMainnet()) return fail(503, 'Naira payouts run on Monad mainnet only.')
      if (!orderLimiter.allow(ip) || !orderAll.allow('all')) return fail(429, 'Too many orders. Wait a minute and try again.')
      if (!isNairaCoin(b.symbol)) return fail(400, 'Choose AUSD or USDC.')
      if (b.mode !== 'ngn' && b.mode !== 'coin') return fail(400, 'Say whether the amount is naira or dollars.')
      const amount = parseAmount(typeof b.amount === 'string' ? b.amount : '', b.mode, b.symbol)
      if (!amount.ok) return fail(400, amount.reason)
      if (!isBankCode(b.bankCode) || !isAccountNumber(b.accountNumber)) return fail(400, 'Choose a bank and enter the ten-digit account number.')
      if (typeof b.from !== 'string' || !isAddress(b.from, { strict: false })) return fail(400, 'Sign in first.')
      if (typeof b.idempotencyKey !== 'string' || !/^[A-Za-z0-9_-]{16,64}$/.test(b.idempotencyKey)) return fail(400, 'The order has no reference.')
      const from = getAddress(b.from)
      if (!allowed(from)) return fail(403, 'Naira payouts are not open to this account yet.')
      const symbol = b.symbol
      const token = TOKENS[MONAD_MAINNET_ID][symbol]?.address
      if (!token) return fail(503, `${symbol} is not configured on Monad.`)

      const published = await linqRate(0)
      if (!published.coins.includes(symbol)) return fail(503, `${symbol} cannot be paid out right now.`)

      // The name is looked up again here and not taken from the browser, so the order always
      // carries the name the bank holds for that number.
      const found = await linqVerifyBank(key, b.bankCode, b.accountNumber)
      const bank = { accountName: found.accountName, bankName: found.bankName || bankName(b.bankCode) }
      const createdAt = Date.now()
      const raw = await linqCreateOrder(key, {
        coin: symbol === 'AUSD' ? 'ausd' : 'usdc',
        ...(b.mode === 'ngn' ? { amountNGN: amount.value } : { amountStableCoin: amount.value }),
        bankAccount: b.accountNumber,
        bankCode: b.bankCode,
        bankName: bank.bankName,
        accountName: bank.accountName,
        refundAddress: from,
        customerRef: from,
        idempotencyKey: b.idempotencyKey,
      })

      const forbidden = [
        from,
        ...Object.values(TOKENS[MONAD_MAINNET_ID]).map((t) => t.address),
        ...[HENAD[MONAD_MAINNET_ID]?.corridorRouter, HENAD[MONAD_MAINNET_ID]?.rateAttestation, HENAD_CLAIMS[MONAD_MAINNET_ID]?.claimEscrow, HENAD_CLAIMS[MONAD_MAINNET_ID]?.handleRegistry].filter(
          (a): a is NonNullable<typeof a> => !!a,
        ),
      ]
      const checked = checkOrder(raw, { symbol, token, mode: b.mode, amount: amount.value, publicRate: published.rate, forbidden })
      if (!checked.ok) {
        console.error('[linq] order refused:', checked.reason)
        return fail(502, `The order did not pass Henad's checks (${checked.reason}). Nothing was sent. Try again.`)
      }

      const order: NairaOrder = {
        id: checked.id,
        to: checked.to,
        symbol,
        token,
        units: checked.units.toString(),
        amountCoin: checked.amountCoin,
        amountNGN: checked.amountNGN,
        rate: checked.rate,
        expiresAt: createdAt + ORDER_WINDOW_MS,
        accountName: bank.accountName,
        bankName: bank.bankName,
        last4: b.accountNumber.slice(-4),
      }
      return Response.json(order, { headers: NO_STORE })
    }
  } catch (error) {
    return explain(error)
  }

  return fail(400, 'Unknown action.')
}
