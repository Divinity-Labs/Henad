import { getAddress, isAddress, parseUnits, zeroAddress, type Address } from 'viem'
import type { SourceAssetSymbol } from '@henad/core'

/**
 * Naira to a Nigerian bank account, through Linq's B2B offramp.
 *
 * Linq gives each order its own Monad address and a five-minute window. The payer sends the
 * exact AUSD or USDC there from their own Henad account, and Linq pays naira to the bank
 * account on the order. Henad never holds the money: it forwards the order to Linq and the
 * passkey signs one ordinary transfer.
 *
 * This file is the part with no secrets in it, shared by the server route, the screen and
 * the tests: the limits, the bank list, and the checks an order must pass before anyone is
 * shown an address to pay.
 */

export const NAIRA_COINS: SourceAssetSymbol[] = ['AUSD', 'USDC']
export const COIN_DECIMALS = 6

/** Linq expects the deposit within five minutes of creating the order. */
export const ORDER_WINDOW_MS = 5 * 60_000
/** Do not start a transfer this close to the end: unlocking and landing it takes seconds. */
export const SEND_CUTOFF_MS = 45_000

/**
 * Henad's own guard rails, the same per-order range ReeF runs with on Linq: $1 to $500.
 * The naira bounds are that range at roughly today's rate; the dollar ceiling is enforced
 * again on the order Linq sends back, whichever way the amount was typed.
 */
export const COIN_MIN = 1
export const COIN_MAX = 500
export const NGN_MIN = 1_500
export const NGN_MAX = 700_000

/** How far an order's rate may sit from Linq's public rate before Henad refuses to show it. */
const RATE_TOLERANCE = 0.03

/**
 * Bank codes as Linq expects them, taken from the list ReeF already runs in production
 * (the banks named in Linq's API guide). They are the interbank codes, which for the
 * fintechs are not the ones Paystack uses. Linq supports 32 banks in all; the rest belong
 * here once Linq sends its full list. A wrong code cannot lose money: the account name is
 * looked up and shown before any order exists.
 */
export const BANKS: { code: string; name: string }[] = [
  { code: '044', name: 'Access Bank' },
  { code: '214', name: 'FCMB' },
  { code: '070', name: 'Fidelity Bank' },
  { code: '011', name: 'First Bank' },
  { code: '058', name: 'GTBank' },
  { code: '090267', name: 'Kuda' },
  { code: '090405', name: 'Moniepoint' },
  { code: '100004', name: 'OPay' },
  { code: '100033', name: 'PalmPay' },
  { code: '076', name: 'Polaris Bank' },
  { code: '039', name: 'Stanbic IBTC' },
  { code: '232', name: 'Sterling Bank' },
  { code: '033', name: 'UBA' },
  { code: '035', name: 'Wema Bank' },
  { code: '057', name: 'Zenith Bank' },
]

export function bankName(code: string): string {
  return BANKS.find((b) => b.code === code)?.name ?? ''
}

export function isBankCode(v: unknown): v is string {
  return typeof v === 'string' && /^\d{3,6}$/.test(v)
}

/** Nigerian account numbers (NUBAN) are ten digits. */
export function isAccountNumber(v: unknown): v is string {
  return typeof v === 'string' && /^\d{10}$/.test(v)
}

export function isNairaCoin(v: unknown): v is SourceAssetSymbol {
  return v === 'AUSD' || v === 'USDC'
}

export type AmountMode = 'ngn' | 'coin'

export type AmountCheck = { ok: true; value: number } | { ok: false; reason: string }

/** The amount as typed: whole naira the recipient gets, or dollars-and-cents the payer sends. */
export function parseAmount(raw: string, mode: AmountMode, symbol: string): AmountCheck {
  const text = raw.trim().replace(/,/g, '')
  if (mode === 'ngn') {
    if (!/^\d{1,9}$/.test(text)) return { ok: false, reason: 'Enter the naira amount, in whole naira.' }
    const value = Number(text)
    if (value < NGN_MIN) return { ok: false, reason: `The smallest amount is ${naira(NGN_MIN)}.` }
    if (value > NGN_MAX) return { ok: false, reason: `The largest amount for now is ${naira(NGN_MAX)}.` }
    return { ok: true, value }
  }
  if (!/^\d{1,6}(\.\d{1,2})?$/.test(text)) return { ok: false, reason: `Enter an amount of ${symbol}, to the cent.` }
  const value = Number(text)
  if (value < COIN_MIN) return { ok: false, reason: `The smallest amount is ${COIN_MIN} ${symbol}.` }
  if (value > COIN_MAX) return { ok: false, reason: `The largest amount for now is ${COIN_MAX.toLocaleString('en-GB')} ${symbol}.` }
  return { ok: true, value }
}

export function naira(amount: number): string {
  return `₦${amount.toLocaleString('en-NG', { maximumFractionDigits: 2 })}`
}

/** Linq's decimal coin amount as token units. Null when it is not a usable amount. */
export function coinUnits(amount: unknown): bigint | null {
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0 || amount > 1e9) return null
  const units = parseUnits(amount.toFixed(COIN_DECIMALS), COIN_DECIMALS)
  return units > 0n ? units : null
}

export type OrderStatus = 'waiting' | 'processing' | 'completed' | 'failed'

/**
 * Linq reports status as free text, not a fixed set. These are the strings Veil and ReeF
 * have seen from it: "initiated"; "processing: wallet worker on it.." (still watching for
 * the deposit); "processing: in bank queue" (deposit seen, payout queued); "disbursed" and
 * "settled in treasury" (paid); "failed", "timeout…", and the endings "refunded",
 * "expired", "cancelled" and "reversed". Null for a word nobody has seen, so the screen
 * keeps what it had.
 */
export function orderStatus(raw: unknown): OrderStatus | null {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  if (!s) return null
  if (s.includes('disbursed') || s.includes('settled') || s.includes('complete') || s === 'paid' || s === 'success') return 'completed'
  if (/fail|timeout|expire|refund|cancel|revers/.test(s)) return 'failed'
  if (s.includes('initiated') || s.includes('pending') || s.includes('wallet worker')) return 'waiting'
  if (s.includes('process') || s.includes('bank queue')) return 'processing'
  return null
}

/**
 * A status only moves forward. Paid is final. A failure may still become paid, because
 * money arriving is the strongest fact (a payout Linq first reported failed, then completed
 * on retry), and nothing goes back to waiting.
 */
export function advanceStatus(current: OrderStatus, next: OrderStatus | null): OrderStatus {
  if (next === null || current === 'completed') return current
  if (next === 'completed') return next
  if (current === 'failed') return current
  if (current === 'processing' && next === 'waiting') return current
  return next
}

/** An order that has passed every check and is safe to show to the payer. */
export interface NairaOrder {
  id: string
  /** Linq's deposit address for this order, on Monad. */
  to: Address
  symbol: SourceAssetSymbol
  token: Address
  /** Exactly what to send, in token units, as a decimal string (bigint does not survive JSON). */
  units: string
  amountCoin: number
  amountNGN: number
  /** Naira per dollar, as Linq priced this order. */
  rate: number
  /** When the five-minute window closes, in ms since the epoch, by the server's clock. */
  expiresAt: number
  accountName: string
  bankName: string
  /** The last four digits of the account number, for the review card. */
  last4: string
}

export interface OrderWant {
  symbol: SourceAssetSymbol
  token: Address
  mode: AmountMode
  amount: number
  /** Linq's public rate, read by Henad at the same moment. */
  publicRate: number
  /** Addresses a deposit must never go to: the payer, the token contracts, Henad's contracts. */
  forbidden: string[]
}

export type OrderCheck =
  | { ok: true; id: string; to: Address; units: bigint; amountCoin: number; amountNGN: number; rate: number }
  | { ok: false; reason: string }

function near(a: number, b: number, tolerance: number): boolean {
  return Math.abs(a - b) <= tolerance * Math.max(Math.abs(a), Math.abs(b))
}

/**
 * Linq's answer against what was asked for. The guide says to check the chain and the coin
 * contract before showing anything to the payer; this also checks the address is somewhere
 * money can go, that the amounts are the ones requested, and that the price is Linq's own
 * public rate and not a surprise. Any failure means nobody is shown an address.
 */
export function checkOrder(raw: unknown, want: OrderWant): OrderCheck {
  if (!raw || typeof raw !== 'object') return { ok: false, reason: 'no order came back' }
  const o = raw as Record<string, unknown>
  if (typeof o.id !== 'string' || o.id.length < 8 || o.id.length > 100) return { ok: false, reason: 'the order has no id' }
  if (typeof o.chain !== 'string' || o.chain.toLowerCase() !== 'monad') return { ok: false, reason: 'the order is not on Monad' }
  if (typeof o.coin !== 'string' || o.coin.toLowerCase() !== want.symbol.toLowerCase()) return { ok: false, reason: `the order is not in ${want.symbol}` }
  if (typeof o.coinType !== 'string' || o.coinType.toLowerCase() !== want.token.toLowerCase()) return { ok: false, reason: `the order names a different ${want.symbol} contract` }
  if (typeof o.currency === 'string' && o.currency.toUpperCase() !== 'NGN') return { ok: false, reason: 'the order does not pay out in naira' }

  if (typeof o.walletAddress !== 'string' || !isAddress(o.walletAddress, { strict: false })) return { ok: false, reason: 'the deposit address is not a Monad address' }
  const to = getAddress(o.walletAddress)
  if (to === zeroAddress || want.forbidden.some((a) => a.toLowerCase() === to.toLowerCase())) return { ok: false, reason: 'the deposit address is not one money can be sent to' }

  const units = coinUnits(o.amountStableCoin)
  const amountCoin = o.amountStableCoin as number
  const amountNGN = o.amountNGN
  const rate = o.rate
  if (units === null) return { ok: false, reason: 'the order has no amount to send' }
  if (typeof amountNGN !== 'number' || !Number.isFinite(amountNGN) || amountNGN <= 0) return { ok: false, reason: 'the order has no naira amount' }
  if (typeof rate !== 'number' || !Number.isFinite(rate) || rate <= 0) return { ok: false, reason: 'the order has no rate' }

  if (want.mode === 'ngn' && Math.abs(amountNGN - want.amount) > 1) return { ok: false, reason: 'the naira amount is not the one asked for' }
  if (want.mode === 'coin' && Math.abs(amountCoin - want.amount) > 0.011) return { ok: false, reason: `the ${want.symbol} amount is not the one asked for` }

  // Held to the same ceiling the request was, whichever way the amount was typed.
  if (amountCoin > COIN_MAX * 1.02) return { ok: false, reason: 'the amount is over the limit' }

  if (!near(rate, want.publicRate, RATE_TOLERANCE)) return { ok: false, reason: 'the rate moved away from the published one' }
  // Dollars times the rate should be the naira, give or take Linq's rounding to the cent.
  const slack = Math.max(0.011 * rate + 1, amountNGN * 0.001)
  if (Math.abs(amountCoin * rate - amountNGN) > slack) return { ok: false, reason: 'the amounts do not match the rate' }

  return { ok: true, id: o.id, to, units, amountCoin, amountNGN, rate }
}
