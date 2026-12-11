import type { Address, Hex } from 'viem'
import type { SourceAssetSymbol } from '@henad/core'
import type { AmountMode, NairaOrder, OrderStatus } from './naira'

/** Browser side of the naira payout: calls to /api/naira, and the orders this browser remembers. */

export interface NairaRate {
  rate: number
  coins: string[]
  available: boolean
}

async function read<T>(res: Response): Promise<T> {
  const body = (await res.json().catch(() => null)) as (T & { error?: string }) | null
  if (!res.ok || !body) throw new Error(body?.error ?? 'Something went wrong. Try again.')
  return body
}

function post<T>(body: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
  return fetch('/api/naira', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal }).then((r) => read<T>(r))
}

export function fetchRate(): Promise<NairaRate> {
  return fetch('/api/naira', { cache: 'no-store' }).then((r) => read<NairaRate>(r))
}

export function verifyBank(bankCode: string, accountNumber: string, signal?: AbortSignal): Promise<{ accountName: string; bankName: string }> {
  return post({ action: 'verify', bankCode, accountNumber }, signal)
}

export function createOrder(args: { symbol: SourceAssetSymbol; mode: AmountMode; amount: string; bankCode: string; accountNumber: string; from: Address }): Promise<NairaOrder> {
  // One reference per attempt: a retry of the same request can never make a second order.
  const idempotencyKey = crypto.randomUUID()
  return post({ action: 'order', ...args, idempotencyKey })
}

export function fetchStatus(id: string): Promise<{ status: OrderStatus | null }> {
  return post({ action: 'status', id })
}

/**
 * A payout this browser started, kept so a reload does not lose track of money in flight.
 * It holds the bank's name for the account and the last four digits, as the contacts list
 * does for people; the full account number is never kept.
 */
export interface SavedPayout {
  id: string
  at: number
  symbol: SourceAssetSymbol
  units: string
  amountNGN: number
  accountName: string
  bankName: string
  last4: string
  txHash: Hex | null
  status: OrderStatus
}

const KEY = 'henad.naira'
const KEEP = 10

export function loadPayouts(): SavedPayout[] {
  try {
    const raw: unknown = JSON.parse(window.localStorage.getItem(KEY) ?? '[]')
    return Array.isArray(raw) ? (raw.filter((p) => p && typeof p === 'object' && typeof (p as SavedPayout).id === 'string') as SavedPayout[]) : []
  } catch {
    return []
  }
}

export function savePayout(payout: SavedPayout): SavedPayout[] {
  const next = [payout, ...loadPayouts().filter((p) => p.id !== payout.id)].slice(0, KEEP)
  try {
    window.localStorage.setItem(KEY, JSON.stringify(next))
  } catch {
    // Storage full or blocked: the payout still runs, it just is not remembered here.
  }
  return next
}
