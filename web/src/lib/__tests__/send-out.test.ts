import { describe, expect, it } from 'vitest'
import { decodeFunctionData, erc20Abi, getAddress, zeroAddress } from 'viem'
import { HENAD, HENAD_CLAIMS, MONAD_MAINNET_ID, TOKENS } from '@henad/core'
import { checkRecipient, sendOutCallData } from '../send-out'
import { executeBatchAbi } from '../settle'

const ME = '0x1111111111111111111111111111111111111111'
const METAMASK = '0x2222222222222222222222222222222222222222'
const chain = MONAD_MAINNET_ID

describe('checkRecipient', () => {
  it('accepts a wallet address and checksums it', () => {
    const r = checkRecipient(`  ${METAMASK}  `, ME, chain)
    expect(r).toEqual({ ok: true, address: getAddress(METAMASK) })
  })

  it.each([
    ['', 'Paste'],
    ['0x1234', 'not a Monad address'],
    ['hello', 'not a Monad address'],
    [zeroAddress, 'zero address'],
    [ME, 'this account'],
    [TOKENS[chain].USDC!.address, 'token contract'],
    [TOKENS[chain].AUSD!.address.toLowerCase(), 'token contract'],
    [HENAD[chain]!.corridorRouter, 'Henad’s contracts'],
    [HENAD_CLAIMS[chain]!.claimEscrow, 'Henad’s contracts'],
  ])('refuses %s', (input, reason) => {
    const r = checkRecipient(input, ME, chain)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.reason).toContain(reason)
  })
})

describe('sendOutCallData', () => {
  it('is one executeBatch call holding exactly one token transfer', () => {
    const token = TOKENS[chain].USDC!.address
    const { functionName, args } = decodeFunctionData({ abi: executeBatchAbi, data: sendOutCallData(token, getAddress(METAMASK), 5_000_000_000n) })
    expect(functionName).toBe('executeBatch')
    const calls = args[0]
    expect(calls).toHaveLength(1)
    expect(calls[0].target).toBe(token)
    expect(calls[0].value).toBe(0n)
    const inner = decodeFunctionData({ abi: erc20Abi, data: calls[0].data })
    expect(inner.functionName).toBe('transfer')
    expect(inner.args).toEqual([getAddress(METAMASK), 5_000_000_000n])
  })
})
