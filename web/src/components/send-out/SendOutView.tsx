'use client'

import { useEffect, useState } from 'react'
import { parseUnits, type Address, type Hex } from 'viem'
import { describeTxFailure, type SourceAssetSymbol } from '@henad/core'
import { Button } from '@/components/ui/Button'
import { TokenIcon } from '@/components/ui/TokenIcon'
import { Card, Notice, StepHeader } from '@/components/send/send-ui'
import { appChainId } from '@/lib/chain'
import { shortAddress, tokens } from '@/lib/format'
import { describeAccountError, readBalance, unlockStoredAccount } from '@/lib/send-mera'
import { checkRecipient, isContract, sendOut } from '@/lib/send-out'
import { SettleError } from '@/lib/settle/errors'
import { useStoredAddress } from '@/lib/use-stored-address'

const DECIMALS = 6
const SYMBOLS: SourceAssetSymbol[] = ['AUSD', 'USDC']

/**
 * Send to a wallet: AUSD or USDC, unchanged, to any Monad address.
 *
 * Two steps on purpose. A payout names a person and shows a receipt; this sends to a string
 * of hex, and a transfer to the wrong address cannot be undone. So the address and amount
 * are read back in full on a review card before the passkey is asked for anything, and the
 * screen says plainly that the address must be on Monad.
 */
export function SendOutView({ network }: { network: string }) {
  const address = useStoredAddress()
  const chainId = appChainId()
  const [symbol, setSymbol] = useState<SourceAssetSymbol>('USDC')
  const [balances, setBalances] = useState<Partial<Record<SourceAssetSymbol, bigint>>>({})
  const [to, setTo] = useState('')
  const [amount, setAmount] = useState('')
  const [reviewing, setReviewing] = useState(false)
  const [contract, setContract] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [needsGas, setNeedsGas] = useState(false)
  const [sent, setSent] = useState<{ txHash: Hex; to: Address; amount: bigint; symbol: SourceAssetSymbol } | null>(null)

  useEffect(() => {
    if (!address) return
    let live = true
    const read = () =>
      Promise.all(SYMBOLS.map((s) => readBalance(address, s))).then(
        (b) => live && setBalances({ AUSD: b[0], USDC: b[1] }),
        () => {},
      )
    void read()
    const id = window.setInterval(() => void read(), 20_000)
    return () => {
      live = false
      window.clearInterval(id)
    }
  }, [address, sent])

  const balance = balances[symbol] ?? null
  const units = /^\d+(\.\d{1,6})?$/.test(amount.trim()) && Number(amount) > 0 ? parseUnits(amount.trim(), DECIMALS) : null
  const recipient = checkRecipient(to, address ?? null, chainId)

  const blocker = !address
    ? 'Sign in first.'
    : !recipient.ok
      ? recipient.reason
      : units === null
        ? `Enter an amount of ${symbol}.`
        : balance !== null && units > balance
          ? `That is more ${symbol} than you hold.`
          : null

  async function review() {
    if (blocker || !recipient.ok) return
    setError(null)
    setContract(await isContract(recipient.address).catch(() => false))
    setReviewing(true)
  }

  async function submit() {
    if (blocker || !recipient.ok || units === null) return
    setBusy(true)
    setError(null)
    setNeedsGas(false)
    let account
    try {
      account = await unlockStoredAccount()
    } catch (e) {
      setError(describeAccountError(e))
      setBusy(false)
      return
    }
    try {
      const r = await sendOut({ account: account.account, symbol, to: recipient.address, amount: units })
      setSent({ txHash: r.txHash, to: recipient.address, amount: units, symbol })
      setReviewing(false)
      setAmount('')
      setTo('')
    } catch (e) {
      console.error('[send-out]', e)
      if (e instanceof SettleError && e.kind === 'pending') {
        setError('The transfer was sent but has not shown up yet. Check your balance in a minute before trying again, so it is not sent twice.')
      } else if (e instanceof SettleError && (e.kind === 'sponsorship' || e.kind === 'bundler')) {
        setError('Henad could not cover the network fee just now, and this account has no MON to pay it. Try again shortly, or add a little MON.')
        setNeedsGas(true)
      } else {
        const failure = describeTxFailure(e)
        setError(failure.message)
        setNeedsGas(failure.needsGas)
      }
    } finally {
      account.end()
      setBusy(false)
    }
  }

  if (sent) {
    return (
      <div className="flex flex-1 flex-col gap-3 px-4 pb-6 pt-5">
        <StepHeader left="Sent" right={network} />
        <Card className="flex flex-col gap-2 p-4">
          <div className="font-display text-[38px] font-medium leading-none tracking-[-.035em] tabular">{tokens(sent.amount, DECIMALS, sent.symbol)}</div>
          <p className="m-0 break-all font-mono text-[12px] text-muted">to {sent.to}</p>
        </Card>
        <Notice tone="info">
          Sent on Monad.{' '}
          <a href={`https://monadscan.com/tx/${sent.txHash}`} target="_blank" rel="noreferrer" className="text-purple">
            View the transaction ↗
          </a>
        </Notice>
        <div className="flex-1" />
        <Button size="xl" block onClick={() => setSent(null)}>
          Send again
        </Button>
      </div>
    )
  }

  return (
    <div className="flex flex-1 flex-col gap-3 px-4 pb-6 pt-5">
      <StepHeader left="Send to a wallet" right={network} />

      <Card className="flex flex-col gap-[10px] p-4">
        <label className="label text-muted" htmlFor="send-out-to">
          To a Monad address
        </label>
        <input
          id="send-out-to"
          type="text"
          autoComplete="off"
          spellCheck={false}
          placeholder="0x…"
          value={to}
          disabled={reviewing}
          onChange={(e) => setTo(e.target.value)}
          className="w-full rounded-[8px] border border-border bg-transparent px-3 py-[10px] font-mono text-[13px] placeholder:text-dim-2"
        />
        <p className="m-0 text-[12px] leading-[1.5] text-grey pretty">
          MetaMask, another wallet, or an exchange deposit address. It must be on Monad: money sent to an exchange address for another network may be lost.
        </p>
      </Card>

      <Card className="flex flex-col gap-[10px] p-4">
        <div className="label flex justify-between text-muted">
          <span>You send</span>
          <span className="tabular">{balance === null ? `${symbol} —` : tokens(balance, DECIMALS, symbol)}</span>
        </div>
        <div className="flex items-center justify-between gap-3">
          <label className="flex min-w-0 flex-1 items-baseline font-display text-[38px] font-medium leading-none tracking-[-.035em]">
            <span className="sr-only">Amount of {symbol} to send</span>
            <input
              type="text"
              inputMode="decimal"
              autoComplete="off"
              placeholder="0.00"
              value={amount}
              disabled={reviewing}
              onChange={(e) => setAmount(e.target.value)}
              className="min-w-0 flex-1 bg-transparent p-0 tabular placeholder:text-dim-2"
              style={{ font: 'inherit' }}
            />
          </label>
          <span className="flex flex-none items-center gap-2 font-mono text-[12px]">
            <TokenIcon symbol={symbol} size={22} />
            {symbol}
          </span>
        </div>
        <div className="flex items-center justify-between gap-3">
          <button
            type="button"
            className="label text-purple disabled:text-muted"
            disabled={reviewing || balance === null || balance === 0n}
            onClick={() => balance !== null && setAmount((Number(balance) / 10 ** DECIMALS).toFixed(DECIMALS).replace(/\.?0+$/, ''))}
          >
            Use all
          </button>
          <div className="flex gap-[6px]">
            {SYMBOLS.map((s) => (
              <button
                key={s}
                type="button"
                disabled={reviewing}
                onClick={() => {
                  setSymbol(s)
                  setAmount('')
                  setError(null)
                }}
                aria-pressed={symbol === s}
                className={`press rounded-full border px-3 py-[5px] font-mono text-[12px] ${symbol === s ? 'border-purple text-ink' : 'border-border text-muted hover:border-muted'}`}
              >
                {s}
              </button>
            ))}
          </div>
        </div>
      </Card>

      {reviewing && recipient.ok && units !== null && (
        <Card className="flex flex-col gap-2 p-4">
          <div className="label text-muted">Check before you send</div>
          <p className="m-0 text-[14px] leading-[1.5]">
            <strong className="tabular">{tokens(units, DECIMALS, symbol)}</strong> to
          </p>
          <p className="m-0 break-all font-mono text-[13px]">{recipient.address}</p>
          <p className="m-0 text-[12px] leading-[1.5] text-grey pretty">
            On Monad. Compare the first and last characters ({shortAddress(recipient.address)}) with the wallet you are sending to. A transfer cannot be
            reversed.
          </p>
          {contract && (
            <p className="m-0 text-[12px] leading-[1.5] text-grey pretty">
              This address is a contract, not a personal wallet. That is normal for a smart wallet such as a Safe; otherwise check it is the address you meant.
            </p>
          )}
        </Card>
      )}

      {error && (
        <Notice>
          {error}
          {needsGas && (
            <>
              {' '}
              <a href="/top-up" className="text-purple">
                Top up with MON ↗
              </a>
            </>
          )}
        </Notice>
      )}

      <div className="flex-1" />
      {reviewing ? (
        <div className="flex flex-col gap-2">
          <Button size="xl" block variant={busy ? 'disabled' : 'primary'} onClick={() => void submit()}>
            {busy ? 'Sending…' : units !== null ? `Send ${tokens(units, DECIMALS, symbol)}` : 'Send'}
          </Button>
          <Button size="lg" block variant="secondary" onClick={() => !busy && setReviewing(false)}>
            Change something
          </Button>
        </div>
      ) : (
        <Button size="xl" block variant={blocker ? 'disabled' : 'primary'} onClick={() => void review()}>
          Review
        </Button>
      )}
      <p className="m-0 text-center font-mono text-[11px] text-muted">{reviewing ? 'Your passkey signs this, from your own account.' : (blocker ?? 'Nothing is sent until you confirm.')}</p>
    </div>
  )
}
