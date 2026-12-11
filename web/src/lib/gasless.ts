import { getAddress, isAddress, isHex, type Address, type Hex } from 'viem'
import type { SourceAssetSymbol } from '@henad/core'

/**
 * The relayer-paid transfer: AUSD or USDC from a Henad account to any Monad address, with
 * the gas paid by Henad's relayer.
 *
 * The account signs one ERC-3009 TransferWithAuthorization; /api/transfer only submits it,
 * so the relayer can move nothing the owner did not sign, to nowhere but the address they
 * signed for. It is what "Send to a wallet" and the naira payout fall back to when the
 * paymaster will not sponsor, so an account holding no MON can still send.
 *
 * This file is the part both sides share: the request shape and the checks on it.
 */

/**
 * The smallest transfer the relayer pays for, in token units ($1). Each one costs the relayer
 * real MON and earns nothing, so dust is not carried: that would be free gas for anyone
 * shuffling cents between their own wallets.
 */
export const RELAYED_MIN_UNITS = 1_000_000n

/** A signed transfer stays usable for at most this long. */
export const RELAYED_MAX_VALIDITY_SEC = 15 * 60
/** What the browser asks for: long enough to land, short enough that a lost one soon expires. */
export const RELAYED_VALIDITY_SEC = 10 * 60

export interface RelayedTransferRequest {
  symbol: SourceAssetSymbol
  from: Address
  to: Address
  /** token units, as a decimal string */
  value: string
  /** unix seconds, as a decimal string */
  validBefore: string
  nonce: Hex
  signature: Hex
}

export type ParsedTransfer =
  | { ok: true; symbol: SourceAssetSymbol; from: Address; to: Address; value: bigint; validBefore: bigint; nonce: Hex; signature: Hex }
  | { ok: false; error: string }

const UINT = /^(0|[1-9]\d{0,29})$/

/** The request as it arrived, or why it cannot be one. Says nothing about the chain. */
export function parseTransferBody(body: unknown, nowSec: number): ParsedTransfer {
  if (!body || typeof body !== 'object') return { ok: false, error: 'That request was incomplete.' }
  const b = body as Record<string, unknown>
  if (b.symbol !== 'AUSD' && b.symbol !== 'USDC') return { ok: false, error: 'Choose AUSD or USDC.' }
  if (typeof b.from !== 'string' || !isAddress(b.from, { strict: false })) return { ok: false, error: 'That request has no sender.' }
  if (typeof b.to !== 'string' || !isAddress(b.to, { strict: false })) return { ok: false, error: 'That request has no recipient.' }
  if (typeof b.value !== 'string' || !UINT.test(b.value)) return { ok: false, error: 'That request has no amount.' }
  if (typeof b.validBefore !== 'string' || !UINT.test(b.validBefore)) return { ok: false, error: 'That request has no expiry.' }
  if (typeof b.nonce !== 'string' || !isHex(b.nonce) || b.nonce.length !== 66) return { ok: false, error: 'That request has no reference.' }
  if (typeof b.signature !== 'string' || !isHex(b.signature) || b.signature.length !== 132) return { ok: false, error: 'That request is not signed.' }

  const value = BigInt(b.value)
  if (value < RELAYED_MIN_UNITS) return { ok: false, error: `Henad covers the network fee for sends of 1 ${b.symbol} or more.` }
  const validBefore = BigInt(b.validBefore)
  if (validBefore <= BigInt(nowSec) + 30n) return { ok: false, error: 'That took too long. Try again.' }
  if (validBefore > BigInt(nowSec + RELAYED_MAX_VALIDITY_SEC)) return { ok: false, error: 'That request is valid for too long.' }

  return { ok: true, symbol: b.symbol, from: getAddress(b.from), to: getAddress(b.to), value, validBefore, nonce: b.nonce, signature: b.signature }
}
