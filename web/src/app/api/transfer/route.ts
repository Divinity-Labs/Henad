import { BaseError, createWalletClient, encodeFunctionData, fallback, http, isHex, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { MAINNET_RPCS, MONAD_MAINNET_ID, TOKENS, chainFor, transferWithAuthorizationAbi } from '@henad/core'
import { appChain, appChainId, isLocalFork } from '@/lib/chain'
import { parseTransferBody } from '@/lib/gasless'
import { checkRecipient } from '@/lib/send-out'
import { revertDataOf } from '@/lib/settle/errors'
import { RateLimiter, clientIp } from '@/lib/settle/relay'

/**
 * Submits a signed AUSD or USDC transfer and pays the gas, the way /api/relay pays for a
 * payout and /api/handle for a name (lib/gasless.ts). The account signed
 * TransferWithAuthorization under the token's own domain; this route only submits it, so it
 * can move nothing the owner did not sign.
 *
 * Simulated first, because Monad bills the gas limit even for a revert, and a transfer the
 * token would refuse (bad signature, not enough balance, expired, already used) costs the
 * relayer nothing that way.
 *
 * RELAYER_PRIVATE_KEY is read per request and never logged or echoed.
 */
export const dynamic = 'force-dynamic'

// Every transfer here costs the relayer MON and earns nothing, so it is throttled three
// ways: per caller, per sending account, and for everyone together. The counters live in
// this instance's memory, which makes them a brake rather than a wall.
const perCaller = new RateLimiter(6, 60_000)
const perAccount = new RateLimiter(12, 60 * 60_000)
const everyone = new RateLimiter(240, 60 * 60_000)

/**
 * A signed USDC transfer estimates at about 165k gas on Monad (measured on mainnet, 11 Dec
 * 2026): cold storage reads cost far more here than on Ethereum. The first cap, 200k, sat
 * under estimate-plus-margin and refused every real transfer. Anything asking for more than
 * this is not a token transfer.
 */
const TRANSFER_GAS_CAP = 400_000n

function fail(status: number, error: string): Response {
  return Response.json({ error }, { status, headers: { 'Cache-Control': 'private, no-store' } })
}

function relayerKey(): Hex | null {
  const raw = process.env.RELAYER_PRIVATE_KEY?.trim()
  return raw && isHex(raw) && raw.length === 66 ? raw : null
}

function rpcUrls(): string[] {
  const custom = process.env.NEXT_PUBLIC_MONAD_RPC_URL
  return custom ? [custom, ...MAINNET_RPCS] : [...MAINNET_RPCS]
}

const EXPIRED = 'That took too long. Try again.'
const USED = 'That transfer was already sent. Check your balance before trying again.'
const BAD_SIGNATURE = 'Your passkey signature did not match this account. Sign in again and retry.'
const NO_BALANCE = 'That is more than this account holds.'
const REFUSED = 'The transfer was refused on chain. Nothing left your account.'

/** AUSD reverts with custom errors, which arrive as four bytes and no words (read on mainnet, 11 Dec 2026). */
const AUSD_ERRORS: Record<string, string> = {
  '0xa899ef93': EXPIRED, // ExpiredAuthorization()
  '0x1dbc01d4': USED, // UsedOrCanceledAuthorization()
  '0x8baa579f': BAD_SIGNATURE, // InvalidSignature()
  '0x2ce87eeb': BAD_SIGNATURE, // InvalidAuthorization()
  '0xe450d38c': NO_BALANCE, // ERC20InsufficientBalance(address,uint256,uint256)
}

/** The token's own refusal, in words, or null when the failure was the network. */
function revertReason(error: unknown): string | null {
  const data = revertDataOf(error)
  if (data && data.length >= 10) {
    const known = AUSD_ERRORS[data.slice(0, 10).toLowerCase()]
    if (known) return known
  }
  if (!(error instanceof BaseError)) return null
  // USDC reverts with sentences: "FiatTokenV2: authorization is expired", "ERC20: transfer amount exceeds balance".
  const text = `${error.shortMessage} ${error.details ?? ''}`.toLowerCase()
  if (!text.includes('revert')) return null
  if (text.includes('expired')) return EXPIRED
  if (text.includes('used') || text.includes('canceled')) return USED
  if (text.includes('signature') || text.includes('signer')) return BAD_SIGNATURE
  if (text.includes('balance') || text.includes('insufficient')) return NO_BALANCE
  return REFUSED
}

function short(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message.split('\n')[0]}` : String(error)
}

export async function POST(request: Request): Promise<Response> {
  if (appChainId() !== MONAD_MAINNET_ID || isLocalFork()) return fail(503, 'Covered transfers run on Monad mainnet only.')
  if (!perCaller.allow(clientIp(request.headers))) return fail(429, 'Too many transfers. Wait a minute and try again.')
  const key = relayerKey()
  if (!key) return fail(503, 'Henad cannot cover the network fee on this deployment right now.')

  const parsed = parseTransferBody(await request.json().catch(() => null), Math.floor(Date.now() / 1000))
  if (!parsed.ok) return fail(400, parsed.error)
  const { symbol, from, to, value, validBefore, nonce, signature } = parsed

  const token = TOKENS[MONAD_MAINNET_ID][symbol]?.address
  if (!token) return fail(503, `${symbol} is not configured on Monad.`)
  // The same refusals the screen makes: never to a token contract, Henad's contracts, or back to the sender.
  const recipient = checkRecipient(to, from, MONAD_MAINNET_ID)
  if (!recipient.ok) return fail(400, recipient.reason)
  if (!perAccount.allow(from.toLowerCase()) || !everyone.allow('all')) return fail(429, 'Henad has covered a lot of transfers just now. Try again in a little while.')

  const relayer = privateKeyToAccount(key)
  const client = appChain()
  const data = encodeFunctionData({ abi: transferWithAuthorizationAbi, functionName: 'transferWithAuthorization', args: [from, to, value, 0n, validBefore, nonce, signature] })

  try {
    await client.call({ account: relayer.address, to: token, data })
  } catch (error) {
    const reason = revertReason(error)
    if (reason) return fail(422, reason)
    console.error('[transfer] pre-flight failed', short(error))
    return fail(502, 'Could not reach the network. Try again.')
  }

  try {
    const estimate = await client.estimateGas({ account: relayer.address, to: token, data })
    // Monad bills the whole limit, so the margin is kept small.
    const gas = (estimate * 120n) / 100n
    if (gas > TRANSFER_GAS_CAP) return fail(502, 'That transfer could not be covered just now. Try again.')
    const wallet = createWalletClient({ account: relayer, chain: chainFor(MONAD_MAINNET_ID), transport: fallback(rpcUrls().map((url) => http(url))) })
    const txHash = await wallet.sendTransaction({ to: token, data, gas })
    return Response.json({ txHash }, { headers: { 'Cache-Control': 'private, no-store' } })
  } catch (error) {
    const reason = revertReason(error)
    if (reason) return fail(422, reason)
    console.error('[transfer] send failed', short(error))
    return fail(502, 'Henad could not cover the network fee just now. Try again shortly.')
  }
}
