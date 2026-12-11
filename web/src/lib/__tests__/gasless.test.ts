import { describe, expect, it } from 'vitest'
import { hashTypedData, recoverTypedDataAddress } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { MONAD_MAINNET_ID, TOKENS, transferWithAuthorizationTypedData, receiveWithAuthorizationTypedData } from '@henad/core'
import { RELAYED_MAX_VALIDITY_SEC, parseTransferBody } from '../gasless'

const NOW = 1_800_000_000
const FROM = '0x1111111111111111111111111111111111111111'
const TO = '0x2222222222222222222222222222222222222222'
const good = {
  symbol: 'USDC',
  from: FROM,
  to: TO,
  value: '1500000',
  validBefore: String(NOW + 600),
  nonce: `0x${'ab'.repeat(32)}`,
  signature: `0x${'cd'.repeat(65)}`,
}

describe('parseTransferBody', () => {
  it('reads a complete request', () => {
    const r = parseTransferBody(good, NOW)
    expect(r).toMatchObject({ ok: true, symbol: 'USDC', value: 1_500_000n, validBefore: BigInt(NOW + 600) })
  })

  it.each([
    ['another token', { symbol: 'USDT' }],
    ['no sender', { from: '0x1234' }],
    ['no recipient', { to: 'someone' }],
    ['an amount that is not a whole number of units', { value: '1.5' }],
    ['a negative amount', { value: '-1' }],
    ['dust the relayer does not carry', { value: '999999' }],
    ['one that has expired', { validBefore: String(NOW - 1) }],
    ['one about to expire', { validBefore: String(NOW + 10) }],
    ['one valid for hours', { validBefore: String(NOW + RELAYED_MAX_VALIDITY_SEC + 60) }],
    ['a short nonce', { nonce: '0xabcd' }],
    ['a signature of the wrong length', { signature: `0x${'cd'.repeat(64)}` }],
    ['a signature that is not hex', { signature: 'signed, honest' }],
  ])('refuses %s', (_name, change) => {
    expect(parseTransferBody({ ...good, ...change }, NOW).ok).toBe(false)
  })

  it('refuses something that is not a request', () => {
    expect(parseTransferBody(null, NOW).ok).toBe(false)
    expect(parseTransferBody('send', NOW).ok).toBe(false)
  })
})

describe('transferWithAuthorizationTypedData', () => {
  const token = TOKENS[MONAD_MAINNET_ID].AUSD!.address
  const auth = { from: FROM, to: TO, value: 1_000_000n, validAfter: 0n, validBefore: BigInt(NOW + 600), nonce: good.nonce as `0x${string}` } as const

  it('is signed under the token domain and recovers to the signer', async () => {
    const account = privateKeyToAccount(generatePrivateKey())
    const typed = transferWithAuthorizationTypedData(MONAD_MAINNET_ID, token, { ...auth, from: account.address })
    expect(typed.domain).toMatchObject({ name: 'Agora Dollar', version: '1', chainId: MONAD_MAINNET_ID, verifyingContract: token })
    const signature = await account.signTypedData(typed)
    expect(signature).toHaveLength(132)
    expect(await recoverTypedDataAddress({ ...typed, signature })).toBe(account.address)
  })

  it('is a different message from the one a payout signs, so neither can stand in for the other', () => {
    const transfer = hashTypedData(transferWithAuthorizationTypedData(MONAD_MAINNET_ID, token, auth))
    const receive = hashTypedData(receiveWithAuthorizationTypedData(MONAD_MAINNET_ID, token, auth))
    expect(transfer).not.toBe(receive)
  })
})
