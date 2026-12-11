import { createWalletClient, encodeFunctionData, erc20Abi, getAddress, http, isAddress, zeroAddress, type Address, type Hex, type LocalAccount } from 'viem'
import { HENAD, HENAD_CLAIMS, MONAD_MAINNET_ID, TOKENS, chainFor, transferWithAuthorizationTypedData, type MonadChainId, type SourceAssetSymbol } from '@henad/core'
import { appChain, appChainId, isLocalFork } from './chain'
import { RELAYED_MIN_UNITS, RELAYED_VALIDITY_SEC, type RelayedTransferRequest } from './gasless'
import { sourceToken } from './send-mera'
import { executeBatchAbi, sendCallsViaEip7702 } from './settle'
import { SettleError } from './settle/errors'

/**
 * Send dollars out: AUSD or USDC, unchanged, from a Henad account to any Monad address
 * (MetaMask, an exchange deposit address, another wallet).
 *
 * Sponsored first, through the same EIP-7702 userOp and bundler proxy a payout uses. When
 * the paymaster will not sponsor, Henad's relayer submits a transfer the passkey signed
 * (ERC-3009, lib/gasless.ts) and pays the gas itself, so an account holding no MON can still
 * send. Only when both are unavailable, and the account does hold MON, does it fall back to
 * an ordinary transfer that pays its own gas. Whichever way, the passkey signs one transfer
 * to one address, and Henad never holds the money.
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
  /** Whether Henad paid the gas (paymaster or relayer), or the account paid it in MON. */
  sponsored: boolean
}

/** The relayer answered, and the answer was no for a reason trying again will not change. */
class RelayRefused extends Error {}

function randomNonce(): Hex {
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  return `0x${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`
}

/**
 * Sign a TransferWithAuthorization and hand it to /api/transfer, which pays the gas.
 * Throws RelayRefused when the chain itself would refuse the transfer, SettleError('pending')
 * when it was submitted but not yet seen, and SettleError('relayer') when the relayer could
 * not take it at all.
 */
async function sendViaRelayer(args: { account: LocalAccount; symbol: SourceAssetSymbol; token: Address; to: Address; amount: bigint }): Promise<Hex> {
  const { account, symbol, token, to, amount } = args
  const validBefore = BigInt(Math.floor(Date.now() / 1000) + RELAYED_VALIDITY_SEC)
  const nonce = randomNonce()
  const signature = await account.signTypedData(
    transferWithAuthorizationTypedData(appChainId(), token, { from: account.address, to, value: amount, validAfter: 0n, validBefore, nonce }),
  )
  const body: RelayedTransferRequest = { symbol, from: account.address, to, value: amount.toString(), validBefore: validBefore.toString(), nonce, signature }

  let res: Response
  try {
    res = await fetch('/api/transfer', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  } catch (cause) {
    throw new SettleError('relayer', 'Could not reach the relayer.', { cause })
  }
  const json = (await res.json().catch(() => null)) as { txHash?: unknown; error?: unknown } | null
  if (!res.ok || typeof json?.txHash !== 'string') {
    const message = typeof json?.error === 'string' ? json.error : `The relayer returned ${res.status}.`
    if (res.status === 400 || res.status === 422) throw new RelayRefused(message)
    throw new SettleError('relayer', message)
  }
  const txHash = json.txHash as Hex
  try {
    const receipt = await appChain().waitForTransactionReceipt({ hash: txHash, timeout: 30_000 })
    if (receipt.status !== 'success') throw new RelayRefused('The transfer was refused on chain. Nothing left your account.')
  } catch (error) {
    if (error instanceof RelayRefused) throw error
    throw new SettleError('pending', 'The transfer was sent but has not shown up yet.', { cause: error })
  }
  return txHash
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

    // The relayer next: it pays the gas for a transfer this passkey signs. Mainnet only,
    // and not for dust (lib/gasless.ts).
    let relayerDown = false
    if (chainId === MONAD_MAINNET_ID && !isLocalFork() && amount >= RELAYED_MIN_UNITS) {
      try {
        const txHash = await sendViaRelayer({ account, symbol, token, to, amount })
        return { txHash, sponsored: true }
      } catch (relayError) {
        if (relayError instanceof RelayRefused) throw new Error(relayError.message)
        // Submitted but unseen: it may still land, so nothing else may be tried.
        if (relayError instanceof SettleError && relayError.kind === 'pending') throw relayError
        relayerDown = true
        console.warn('[send-out] relayer unavailable', relayError instanceof Error ? relayError.message : '')
      }
    }

    const mon = await appChain().getBalance({ address: account.address })
    if (mon < DIRECT_GAS_FLOOR) throw error
    console.warn('[send-out] paying gas in MON', relayerDown ? 'after the relayer failed' : error.message)
  }

  const wallet = createWalletClient({ account, chain: chainFor(chainId), transport: http(process.env.NEXT_PUBLIC_MONAD_RPC_URL) })
  const txHash = await wallet.writeContract({ address: token, abi: erc20Abi, functionName: 'transfer', args: [to, amount] })
  const receipt = await appChain().waitForTransactionReceipt({ hash: txHash, timeout: 30_000 })
  if (receipt.status !== 'success') throw new Error('The transfer was refused on chain. Nothing left your account.')
  return { txHash, sponsored: false }
}
