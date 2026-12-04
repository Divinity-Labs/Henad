import { createWalletClient, encodeFunctionData, erc20Abi, getAddress, http, isAddress, zeroAddress, type Address, type Hex, type LocalAccount } from 'viem'
import { HENAD, HENAD_CLAIMS, TOKENS, chainFor, type MonadChainId, type SourceAssetSymbol } from '@henad/core'
import { appChain, appChainId } from './chain'
import { sourceToken } from './send-mera'
import { executeBatchAbi, sendCallsViaEip7702 } from './settle'
import { SettleError } from './settle/errors'

/**
 * Send dollars out: AUSD or USDC, unchanged, from a Henad account to any Monad address
 * (MetaMask, an exchange deposit address, another wallet).
 *
 * Sponsored first, through the same EIP-7702 userOp and bundler proxy a payout uses, so an
 * account holding no MON can still send. When sponsorship is refused and the account does
 * hold MON, it falls back to an ordinary transfer that pays its own gas. Either way it is a
 * single ERC-20 `transfer` signed by the passkey, and Henad never holds the money.
 */

/** Two transfers' worth of MON: below this the direct fallback cannot pay for itself. */
export const DIRECT_GAS_FLOOR = 2_000_000_000_000_000n

export type RecipientCheck = { ok: true; address: Address } | { ok: false; reason: string }

/**
 * Refuse the addresses that would lose the money: not an address, the zero address, the
 * sender, a token contract, or one of Henad's own contracts, none of which can send a
 * token back out.
 */
export function checkRecipient(raw: string, from: Address | null, chainId: MonadChainId): RecipientCheck {
  const value = raw.trim()
  if (!value) return { ok: false, reason: 'Paste the Monad address to send to.' }
  if (!isAddress(value, { strict: false })) return { ok: false, reason: 'That is not a Monad address. It starts with 0x and has 42 characters.' }
  const address = getAddress(value)
  const lower = address.toLowerCase()
  if (address === zeroAddress) return { ok: false, reason: 'That is the zero address. Money sent there is gone for good.' }
  if (from && lower === from.toLowerCase()) return { ok: false, reason: 'That is this account. Paste the other wallet’s address.' }
  const tokens = Object.values(TOKENS[chainId] ?? {}).map((t) => t.address.toLowerCase())
  if (tokens.includes(lower)) return { ok: false, reason: 'That is a token contract, not a wallet. Money sent there cannot be recovered.' }
  const own = [HENAD[chainId]?.corridorRouter, HENAD[chainId]?.rateAttestation, HENAD_CLAIMS[chainId]?.claimEscrow, HENAD_CLAIMS[chainId]?.handleRegistry]
  if (own.some((a) => a && a.toLowerCase() === lower)) return { ok: false, reason: 'That is one of Henad’s contracts, not a wallet. Money sent there cannot be recovered.' }
  return { ok: true, address }
}

/** userOp callData for one transfer: `executeBatch([token.transfer(to, amount)])`. */
export function sendOutCallData(token: Address, to: Address, amount: bigint): Hex {
  const data = encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [to, amount] })
  return encodeFunctionData({ abi: executeBatchAbi, functionName: 'executeBatch', args: [[{ target: token, value: 0n, data }]] })
}

/** Whether the recipient holds contract code that is not an EIP-7702 delegation: worth a warning, not a refusal. */
export async function isContract(address: Address): Promise<boolean> {
  const code = await appChain().getCode({ address })
  return !!code && code !== '0x' && !code.toLowerCase().startsWith('0xef0100')
}

export interface SendOutResult {
  txHash: Hex
  /** Whether Henad's sponsor paid the gas, or the account paid it in MON. */
  sponsored: boolean
}

export async function sendOut(args: { account: LocalAccount; symbol: SourceAssetSymbol; to: Address; amount: bigint }): Promise<SendOutResult> {
  const { account, symbol, to, amount } = args
  if (amount <= 0n) throw new Error('Enter an amount to send.')
  const chainId = appChainId()
  const token = sourceToken(symbol).address

  try {
    const txHash = await sendCallsViaEip7702(sendOutCallData(token, to, amount), account, {
      chainId,
      revertMessage: 'The transfer was refused on chain. Check the amount is not more than you hold.',
    })
    return { txHash, sponsored: true }
  } catch (error) {
    // Only a refused or unreachable sponsor falls back. A transfer the chain itself refused
    // would be refused again, and a userOp that was sent but not yet seen must not be sent twice.
    if (!(error instanceof SettleError) || (error.kind !== 'sponsorship' && error.kind !== 'bundler')) throw error
    const mon = await appChain().getBalance({ address: account.address })
    if (mon < DIRECT_GAS_FLOOR) throw error
    console.warn('[send-out] sponsorship unavailable, paying gas in MON', error.message)
  }

  const wallet = createWalletClient({ account, chain: chainFor(chainId), transport: http(process.env.NEXT_PUBLIC_MONAD_RPC_URL) })
  const txHash = await wallet.writeContract({ address: token, abi: erc20Abi, functionName: 'transfer', args: [to, amount] })
  const receipt = await appChain().waitForTransactionReceipt({ hash: txHash, timeout: 30_000 })
  if (receipt.status !== 'success') throw new Error('The transfer was refused on chain. Nothing left your account.')
  return { txHash, sponsored: false }
}
