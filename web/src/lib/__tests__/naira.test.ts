import { createHmac } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { MONAD_MAINNET_ID, TOKENS } from '@henad/core'
import { verifyLinqSignature } from '../linq'
import { BANKS, advanceStatus, checkOrder, coinUnits, isAccountNumber, isBankCode, orderStatus, parseAmount, type OrderWant } from '../naira'

const AUSD = TOKENS[MONAD_MAINNET_ID].AUSD!.address
const USDC = TOKENS[MONAD_MAINNET_ID].USDC!.address
const ME = '0x1111111111111111111111111111111111111111'
const DEPOSIT = '0x9a1F000000000000000000000000000000c42E00'

/** The response in Linq's guide, with a full deposit address. */
const guideOrder = {
  id: '3f7c1b2a-84e9-4c11-b3d2-0a9f7e123456',
  walletAddress: DEPOSIT,
  chain: 'monad',
  coin: 'ausd',
  coinType: AUSD,
  amountStableCoin: 13.48,
  amountNGN: 20000,
  rate: 1484.11,
  currency: 'NGN',
  status: 'initiated',
}

const want: OrderWant = { symbol: 'AUSD', token: AUSD, mode: 'ngn', amount: 20000, publicRate: 1484.11, forbidden: [ME, AUSD, USDC] }

describe('checkOrder', () => {
  it('accepts the order from the guide and turns the amount into exact units', () => {
    const r = checkOrder(guideOrder, want)
    expect(r).toMatchObject({ ok: true, id: guideOrder.id, units: 13_480_000n, amountNGN: 20000, rate: 1484.11 })
  })

  it('accepts a dollar-amount order', () => {
    const r = checkOrder({ ...guideOrder, amountStableCoin: 2, amountNGN: 2968.22 }, { ...want, mode: 'coin', amount: 2 })
    expect(r).toMatchObject({ ok: true, units: 2_000_000n })
  })

  it.each([
    ['an order on Sui, which is what a missing chain field gives', { chain: 'sui' }, 'not on Monad'],
    ['another coin', { coin: 'usdc' }, 'not in AUSD'],
    ['another contract for the coin', { coinType: USDC }, 'different AUSD contract'],
    ['a payout that is not naira', { currency: 'GHS' }, 'naira'],
    ['a deposit address that is not one', { walletAddress: '0x9a1F...c42E' }, 'not a Monad address'],
    ['the payer as the deposit address', { walletAddress: ME }, 'not one money can be sent to'],
    ['a token contract as the deposit address', { walletAddress: AUSD.toLowerCase() }, 'not one money can be sent to'],
    ['no amount', { amountStableCoin: 0 }, 'no amount'],
    ['an amount sent as text', { amountStableCoin: '13.48' }, 'no amount'],
    ['a different naira amount', { amountNGN: 25000 }, 'not the one asked for'],
    ['a rate far from the published one', { rate: 1200, amountStableCoin: 16.67 }, 'rate moved'],
    ['ten times the coins for the same naira', { amountStableCoin: 134.8 }, 'do not match the rate'],
    ['no id', { id: '' }, 'no id'],
  ])('refuses %s', (_name, change, reason) => {
    const r = checkOrder({ ...guideOrder, ...change }, want)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.reason).toContain(reason)
  })

  it('refuses a dollar order that asks for more than was entered', () => {
    const r = checkOrder({ ...guideOrder, amountStableCoin: 3, amountNGN: 4452.33 }, { ...want, mode: 'coin', amount: 2 })
    expect(r.ok).toBe(false)
  })

  it('holds a naira order to the dollar ceiling too', () => {
    const r = checkOrder({ ...guideOrder, amountStableCoin: 600, amountNGN: 890466 }, { ...want, amount: 890466 })
    expect(r).toEqual({ ok: false, reason: 'the amount is over the limit' })
  })

  it('refuses something that is not an order', () => {
    expect(checkOrder(null, want).ok).toBe(false)
    expect(checkOrder('ok', want).ok).toBe(false)
  })
})

describe('amounts', () => {
  it('reads whole naira, with or without commas', () => {
    expect(parseAmount('20,000', 'ngn', 'AUSD')).toEqual({ ok: true, value: 20000 })
    expect(parseAmount(' 1500 ', 'ngn', 'AUSD')).toEqual({ ok: true, value: 1500 })
  })

  it.each([
    ['', 'ngn'],
    ['20000.50', 'ngn'],
    ['1000', 'ngn'],
    ['9000000', 'ngn'],
    ['-5', 'ngn'],
    ['1.234', 'coin'],
    ['0.50', 'coin'],
    ['5000', 'coin'],
    ['abc', 'coin'],
  ] as const)('refuses %s as %s', (raw, mode) => {
    expect(parseAmount(raw, mode, 'USDC').ok).toBe(false)
  })

  it('turns Linq’s decimal into six-decimal units without float drift', () => {
    expect(coinUnits(13.48)).toBe(13_480_000n)
    expect(coinUnits(0.1 + 0.2)).toBe(300_000n)
    expect(coinUnits(1.005)).toBe(1_005_000n)
    expect(coinUnits(Number.NaN)).toBeNull()
    expect(coinUnits(-1)).toBeNull()
    expect(coinUnits('13.48')).toBeNull()
  })
})

describe('bank fields', () => {
  it('knows a ten-digit account number and a bank code', () => {
    expect(isAccountNumber('1234567890')).toBe(true)
    expect(isAccountNumber('123456789')).toBe(false)
    expect(isAccountNumber('12345678901')).toBe(false)
    expect(isAccountNumber('12345 7890')).toBe(false)
    expect(isBankCode('033')).toBe(true)
    expect(isBankCode('33')).toBe(false)
    expect(isBankCode("033'; --")).toBe(false)
  })

  it('lists each bank once, with a usable code', () => {
    expect(new Set(BANKS.map((b) => b.code)).size).toBe(BANKS.length)
    expect(BANKS.every((b) => isBankCode(b.code))).toBe(true)
  })
})

describe('orderStatus', () => {
  // The strings Veil and ReeF have seen from Linq.
  it.each([
    ['initiated', 'waiting'],
    ['processing: wallet worker on it..', 'waiting'],
    ['processing: in bank queue', 'processing'],
    ['processing', 'processing'],
    ['disbursed', 'completed'],
    ['settled in treasury', 'completed'],
    ['completed', 'completed'],
    ['failed', 'failed'],
    ['timeout: no deposit', 'failed'],
    ['refunded', 'failed'],
    ['expired', 'failed'],
    ['reversed', 'failed'],
    ['something new', null],
    [undefined, null],
  ])('reads %s as %s', (raw, status) => {
    expect(orderStatus(raw)).toBe(status)
  })

  it('only moves forward', () => {
    expect(advanceStatus('waiting', 'processing')).toBe('processing')
    expect(advanceStatus('processing', 'waiting')).toBe('processing')
    expect(advanceStatus('processing', null)).toBe('processing')
    expect(advanceStatus('completed', 'failed')).toBe('completed')
    expect(advanceStatus('failed', 'processing')).toBe('failed')
    expect(advanceStatus('failed', 'completed')).toBe('completed')
  })
})

describe('verifyLinqSignature', () => {
  const secret = 'test-secret-not-a-real-one'
  const body = '{"event":"order.completed","orderId":"3f7c1b2a"}'
  const good = `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`

  it('accepts the HMAC of the raw body', () => {
    expect(verifyLinqSignature(body, good, secret)).toBe(true)
  })

  it('refuses a changed body, a wrong secret, a short header and no header', () => {
    expect(verifyLinqSignature(`${body} `, good, secret)).toBe(false)
    expect(verifyLinqSignature(body, good, 'another-secret')).toBe(false)
    expect(verifyLinqSignature(body, 'sha256=abc', secret)).toBe(false)
    expect(verifyLinqSignature(body, null, secret)).toBe(false)
    expect(verifyLinqSignature(body, good, '')).toBe(false)
  })
})
