'use client'

import { useEffect, useState } from 'react'
import { describeTxFailure, type SourceAssetSymbol } from '@henad/core'
import { Button } from '@/components/ui/Button'
import { TokenIcon } from '@/components/ui/TokenIcon'
import { Card, Notice, Rows, StepHeader } from '@/components/send/send-ui'
import { BankPicker } from './BankPicker'
import { appChainId } from '@/lib/chain'
import { tokens } from '@/lib/format'
import {
  COIN_DECIMALS,
  COIN_MIN,
  NAIRA_COINS,
  ORDER_WINDOW_MS,
  SEND_CUTOFF_MS,
  advanceStatus,
  isAccountNumber,
  isBankCode,
  naira,
  parseAmount,
  type AmountMode,
  type NairaOrder,
} from '@/lib/naira'
import { createOrder, fetchRate, fetchStatus, loadPayouts, savePayout, verifyBank, type NairaRate, type SavedPayout } from '@/lib/naira-client'
import { describeAccountError, readBalance, unlockStoredAccount } from '@/lib/send-mera'
import { checkRecipient, sendOut } from '@/lib/send-out'
import { SettleError } from '@/lib/settle/errors'
import { useStoredAddress } from '@/lib/use-stored-address'

/** A payout still in flight is picked up again after a reload for this long. */
const RESUME_MS = 30 * 60_000
const POLL_MS = 4_000
/** One cent of a six-decimal coin, in token units. */
const CENT = 10_000n

const field = 'w-full rounded-[8px] border border-border bg-transparent px-3 py-[10px] text-[14px] placeholder:text-dim-2'

function clock(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

/**
 * Send naira to a bank: AUSD or USDC from a Henad account, naira into a Nigerian bank
 * account, paid out by Linq.
 *
 * Three steps, each one earning the next. The bank's own name for the account is shown
 * before an amount can be priced. Pricing creates Linq's order, which fixes the exact amount
 * and starts a five-minute clock, and all of it is read back on one card. Only then does the
 * passkey sign a single transfer to that order's address. After that the screen follows the
 * order until the naira lands or the coins come back.
 */
export function NairaView({ network }: { network: string }) {
  const address = useStoredAddress()
  const chainId = appChainId()

  const [rate, setRate] = useState<NairaRate | null>(null)
  const [rateError, setRateError] = useState<string | null>(null)
  const [balances, setBalances] = useState<Partial<Record<SourceAssetSymbol, bigint>>>({})

  const [bankCode, setBankCode] = useState('')
  const [accountNumber, setAccountNumber] = useState('')
  const [holder, setHolder] = useState<{ key: string; accountName: string; bankName: string } | null>(null)
  const [holderError, setHolderError] = useState<{ key: string; message: string } | null>(null)

  const [symbol, setSymbol] = useState<SourceAssetSymbol>('AUSD')
  const [mode, setMode] = useState<AmountMode>('ngn')
  const [amount, setAmount] = useState('')

  const [order, setOrder] = useState<{ order: NairaOrder; deadline: number } | null>(null)
  const [now, setNow] = useState(() => Date.now())
  const [pricing, setPricing] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [needsGas, setNeedsGas] = useState(false)
  const [payout, setPayout] = useState<SavedPayout | null>(null)

  // Linq's public rate, refreshed while the form is open.
  useEffect(() => {
    let live = true
    const read = () =>
      fetchRate().then(
        (r) => live && (setRate(r), setRateError(null)),
        (e: unknown) => live && setRateError(e instanceof Error ? e.message : 'Could not read the rate.'),
      )
    void read()
    const id = window.setInterval(() => void read(), 30_000)
    return () => {
      live = false
      window.clearInterval(id)
    }
  }, [])

  useEffect(() => {
    if (!address) return
    let live = true
    const read = () =>
      Promise.all(NAIRA_COINS.map((s) => readBalance(address, s))).then(
        (b) => live && setBalances({ AUSD: b[0], USDC: b[1] }),
        () => {},
      )
    void read()
    const id = window.setInterval(() => void read(), 20_000)
    return () => {
      live = false
      window.clearInterval(id)
    }
  }, [address, payout?.status])

  // Pick up a payout that was in flight when the page was last closed.
  useEffect(() => {
    const last = loadPayouts()[0]
    // Read once on mount: storage is not available while rendering on the server.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (last && (last.status === 'waiting' || last.status === 'processing') && Date.now() - last.at < RESUME_MS) setPayout(last)
  }, [])

  // The bank's name for the account, looked up as soon as both fields are complete.
  const bankKey = isBankCode(bankCode) && isAccountNumber(accountNumber) ? `${bankCode}:${accountNumber}` : null
  useEffect(() => {
    if (!bankKey || !rate?.available) return
    const [code, number] = bankKey.split(':') as [string, string]
    const abort = new AbortController()
    const timer = window.setTimeout(() => {
      verifyBank(code, number, abort.signal).then(
        (r) => setHolder({ key: bankKey, ...r }),
        (e: unknown) => {
          if (abort.signal.aborted) return
          setHolderError({ key: bankKey, message: e instanceof Error ? e.message : 'Could not check that account.' })
        },
      )
    }, 450)
    return () => {
      abort.abort()
      window.clearTimeout(timer)
    }
  }, [bankKey, rate?.available])
  const verified = holder && holder.key === bankKey ? holder : null
  const verifyError = holderError && holderError.key === bankKey ? holderError.message : null

  // The countdown on a priced order.
  useEffect(() => {
    if (!order) return
    const id = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(id)
  }, [order])

  // Follow the order until the naira lands or the payout fails.
  const tracking = payout && (payout.status === 'waiting' || payout.status === 'processing') ? payout.id : null
  useEffect(() => {
    if (!tracking) return
    let live = true
    const id = window.setInterval(() => {
      fetchStatus(tracking).then(
        (r) => {
          if (!live) return
          setPayout((p) => {
            if (!p || p.id !== tracking) return p
            const status = advanceStatus(p.status, r.status)
            if (status === p.status) return p
            const next = { ...p, status }
            savePayout(next)
            return next
          })
        },
        () => {},
      )
    }, POLL_MS)
    return () => {
      live = false
      window.clearInterval(id)
    }
  }, [tracking])

  const balance = balances[symbol] ?? null
  const parsed = parseAmount(amount, mode, symbol)
  const estimate = parsed.ok && rate ? (mode === 'ngn' ? parsed.value / rate.rate : parsed.value * rate.rate) : null
  const needCoin = parsed.ok ? (mode === 'coin' ? parsed.value : estimate) : null
  // Compared in whole cents, the unit an order is made in, so nothing turns on a float.
  const short = balance !== null && needCoin !== null && BigInt(Math.ceil(needCoin * 100 - 1e-6)) > balance / CENT
  // What can actually be sent: the balance cut down to the cent, never rounded up. A balance
  // of 1.8996 shown as "1.90" would refuse an order for 1.90 and not say why.
  const spendable = balance === null ? null : (Number(balance / CENT) / 100).toFixed(2)

  const blocker = !address
    ? 'Sign in first.'
    : rate && !rate.available
      ? 'Naira payouts are not switched on here yet.'
      : !rate
        ? (rateError ?? 'Reading the rate…')
        : !rate.coins.includes(symbol)
          ? `${symbol} cannot be paid out right now.`
          : !bankKey
            ? 'Choose the bank and enter the ten-digit account number.'
            : !verified
              ? (verifyError ?? 'Checking the account name…')
              : !parsed.ok
                ? parsed.reason
                : short
                  ? `That is more ${symbol} than you hold.`
                  : null

  const remaining = order ? order.deadline - now : 0
  const expired = !!order && remaining < SEND_CUTOFF_MS

  async function price() {
    if (blocker || !address || !bankKey) return
    setPricing(true)
    setError(null)
    setNeedsGas(false)
    try {
      const asked = Date.now()
      const o = await createOrder({ symbol, mode, amount: amount.trim().replace(/,/g, ''), bankCode, accountNumber, from: address })
      // The clock runs from when the order was asked for, by this browser's own clock.
      setNow(Date.now())
      setOrder({ order: o, deadline: asked + ORDER_WINDOW_MS })
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not price that. Try again.')
    } finally {
      setPricing(false)
    }
  }

  async function submit() {
    if (!order || !address || busy) return
    const o = order.order
    if (order.deadline - Date.now() < SEND_CUTOFF_MS) {
      setNow(Date.now())
      return
    }
    const units = BigInt(o.units)
    // The server checked this address already; check again here, next to the signature.
    const recipient = checkRecipient(o.to, address, chainId)
    if (!recipient.ok) {
      setError('The deposit address did not pass Henad’s checks. Nothing was sent.')
      return
    }
    const held = balances[o.symbol]
    if (held !== undefined && units > held) {
      setError(`That is more ${o.symbol} than you hold.`)
      return
    }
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
    const saved: SavedPayout = {
      id: o.id,
      at: Date.now(),
      symbol: o.symbol,
      units: o.units,
      amountNGN: o.amountNGN,
      accountName: o.accountName,
      bankName: o.bankName,
      last4: o.last4,
      txHash: null,
      status: 'waiting',
    }
    try {
      if (order.deadline - Date.now() < SEND_CUTOFF_MS / 2) throw new Error('This price ran out while the passkey was open. Nothing was sent. Get a new price.')
      const r = await sendOut({ account: account.account, symbol: o.symbol, to: recipient.address, amount: units })
      savePayout({ ...saved, txHash: r.txHash })
      setPayout({ ...saved, txHash: r.txHash })
      setOrder(null)
      setAmount('')
    } catch (e) {
      console.error('[naira]', e instanceof Error ? e.name : 'error')
      if (e instanceof SettleError && e.kind === 'pending') {
        // It may well have gone. Follow the order, which knows, and do not offer to send again.
        savePayout(saved)
        setPayout(saved)
        setOrder(null)
        setAmount('')
      } else if (e instanceof SettleError && (e.kind === 'sponsorship' || e.kind === 'bundler')) {
        setError('Henad could not cover the network fee just now, and this account has no MON to pay it. Try again shortly, or add a little MON.')
        setNeedsGas(true)
      } else if (e instanceof SettleError || !(e instanceof Error) || !e.message.startsWith('This price')) {
        const failure = describeTxFailure(e)
        setError(failure.message)
        setNeedsGas(failure.needsGas)
      } else {
        setError(e.message)
      }
    } finally {
      account.end()
      setBusy(false)
    }
  }

  if (payout) {
    const sent = tokens(BigInt(payout.units), COIN_DECIMALS, payout.symbol)
    const to = `${payout.accountName}, ${payout.bankName} ••••${payout.last4}`
    return (
      <div className="flex flex-1 flex-col gap-3 px-4 pb-6 pt-5">
        <StepHeader left={payout.status === 'completed' ? 'Paid' : payout.status === 'failed' ? 'Not paid' : 'On its way'} right={network} />
        <Card className="flex flex-col gap-2 p-4">
          <div className="font-display text-[38px] font-medium leading-none tracking-[-.035em] tabular">{naira(payout.amountNGN)}</div>
          <p className="m-0 text-[13px] text-muted">to {to}</p>
        </Card>
        <Rows
          rows={[
            { k: 'You sent', v: sent },
            {
              k: 'Transfer',
              v: payout.txHash ? (
                <a href={`https://monadscan.com/tx/${payout.txHash}`} target="_blank" rel="noreferrer" className="text-purple">
                  On Monad ↗
                </a>
              ) : (
                'Not seen yet'
              ),
            },
            {
              k: 'Bank payout',
              v: payout.status === 'completed' ? 'Paid' : payout.status === 'failed' ? 'Failed' : payout.status === 'processing' ? 'Paying the bank' : 'Waiting to see the transfer',
              strong: true,
            },
          ]}
        />
        {payout.status === 'completed' && <Notice tone="info">The naira has been paid. Banks usually show it within a minute or two.</Notice>}
        {payout.status === 'failed' && (
          <Notice>
            {payout.txHash
              ? `The bank payout did not go through. The ${sent} comes back to your Henad account automatically. If it has not arrived within the hour, contact Henad with order ${payout.id.slice(0, 8)}.`
              : `This order was not paid. If ${payout.symbol} left your account, it comes back automatically. Check your balance before trying again.`}
          </Notice>
        )}
        {(payout.status === 'waiting' || payout.status === 'processing') && (
          <Notice tone="info">
            {payout.txHash
              ? 'You can leave this page. It picks the payout up again when you come back.'
              : 'The transfer was sent but has not shown up yet. Do not send again: this page will show what happened.'}
          </Notice>
        )}
        <p className="m-0 font-mono text-[11px] text-muted">Order {payout.id.slice(0, 8)}</p>
        <div className="flex-1" />
        <Button size="xl" block variant={payout.status === 'completed' || payout.status === 'failed' ? 'primary' : 'secondary'} onClick={() => setPayout(null)}>
          {payout.status === 'completed' || payout.status === 'failed' ? 'Send again' : 'Start another'}
        </Button>
      </div>
    )
  }

  if (order) {
    const o = order.order
    return (
      <div className="flex flex-1 flex-col gap-3 px-4 pb-6 pt-5">
        <StepHeader left="Check before you send" right={network} />
        <Card className="flex flex-col gap-2 p-4">
          <div className="label text-muted">They get</div>
          <div className="font-display text-[38px] font-medium leading-none tracking-[-.035em] tabular">{naira(o.amountNGN)}</div>
          <p className="m-0 text-[14px] leading-[1.4]">{o.accountName}</p>
          <p className="m-0 text-[12px] text-muted">
            {o.bankName} ••••{o.last4}
          </p>
        </Card>
        <Rows
          rows={[
            { k: 'You send', v: tokens(BigInt(o.units), COIN_DECIMALS, o.symbol), strong: true },
            { k: 'Rate', v: `${naira(o.rate)} per dollar` },
            { k: 'Network fee', v: 'Covered by Henad' },
            { k: expired ? 'Price' : 'Price held for', v: expired ? 'Ran out' : clock(remaining - SEND_CUTOFF_MS) },
          ]}
        />
        <p className="m-0 text-[12px] leading-[1.5] text-grey pretty">
          Check the name is the person you mean to pay. Your passkey sends the {o.symbol} from your own account, and the naira is paid into the bank account. If the
          bank payout fails, the {o.symbol} comes back to your account.
        </p>

        {expired && !error && <Notice>This price has run out, so nothing can be sent against it. Get a new one.</Notice>}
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
        <div className="flex flex-col gap-2">
          {expired ? (
            <Button
              size="xl"
              block
              variant={pricing ? 'disabled' : 'primary'}
              onClick={() => {
                setOrder(null)
                void price()
              }}
            >
              {pricing ? 'Pricing…' : 'Get a new price'}
            </Button>
          ) : (
            <Button size="xl" block variant={busy ? 'disabled' : 'primary'} onClick={() => void submit()}>
              {busy ? 'Sending…' : `Send ${tokens(BigInt(o.units), COIN_DECIMALS, o.symbol)}`}
            </Button>
          )}
          <Button
            size="lg"
            block
            variant="secondary"
            onClick={() => {
              if (busy) return
              setOrder(null)
              setError(null)
            }}
          >
            Change something
          </Button>
        </div>
        <p className="m-0 text-center font-mono text-[11px] text-muted">Your passkey signs this, from your own account.</p>
      </div>
    )
  }

  return (
    <div className="flex flex-1 flex-col gap-3 px-4 pb-6 pt-5">
      <StepHeader left="Send naira to a bank" right={network} />

      <Card className="flex flex-col gap-[10px] p-4">
        <label className="label text-muted" htmlFor="naira-bank">
          Bank in Nigeria
        </label>
        <BankPicker id="naira-bank" value={bankCode} onChange={setBankCode} />
        <label className="label text-muted" htmlFor="naira-account">
          Account number
        </label>
        <input
          id="naira-account"
          type="text"
          inputMode="numeric"
          autoComplete="off"
          maxLength={10}
          placeholder="10 digits"
          value={accountNumber}
          onChange={(e) => setAccountNumber(e.target.value.replace(/\D/g, '').slice(0, 10))}
          className={`${field} font-mono tabular`}
        />
        <p className="m-0 text-[12px] leading-[1.5] text-grey pretty" aria-live="polite">
          {verified ? (
            <>
              The bank says this account belongs to <strong className="text-ink">{verified.accountName}</strong>.
            </>
          ) : verifyError && bankKey ? (
            verifyError
          ) : bankKey && rate?.available ? (
            'Checking the account name…'
          ) : (
            'The bank’s name for the account is shown here before you pay.'
          )}
        </p>
      </Card>

      <Card className="flex flex-col gap-[10px] p-4">
        <div className="label flex justify-between text-muted">
          <span>{mode === 'ngn' ? 'They get' : 'You send'}</span>
          {spendable !== null && Number(spendable) >= COIN_MIN ? (
            <button
              type="button"
              className="label tabular text-purple"
              onClick={() => {
                setMode('coin')
                setAmount(spendable)
                setError(null)
              }}
            >
              Use all {spendable} {symbol}
            </button>
          ) : (
            <span className="tabular">{spendable === null ? `${symbol} —` : `${spendable} ${symbol}`}</span>
          )}
        </div>
        <div className="flex items-center justify-between gap-3">
          <label className="flex min-w-0 flex-1 items-baseline font-display text-[38px] font-medium leading-none tracking-[-.035em]">
            <span className="sr-only">{mode === 'ngn' ? 'Naira the recipient gets' : `Amount of ${symbol} to send`}</span>
            {mode === 'ngn' && <span className="text-muted">₦</span>}
            <input
              type="text"
              inputMode={mode === 'ngn' ? 'numeric' : 'decimal'}
              autoComplete="off"
              placeholder={mode === 'ngn' ? '0' : '0.00'}
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              className="min-w-0 flex-1 bg-transparent p-0 tabular placeholder:text-dim-2"
              style={{ font: 'inherit' }}
            />
          </label>
          {mode === 'coin' && (
            <span className="flex flex-none items-center gap-2 font-mono text-[12px]">
              <TokenIcon symbol={symbol} size={22} />
              {symbol}
            </span>
          )}
        </div>
        <p className="m-0 font-mono text-[11px] text-muted tabular">
          {!rate
            ? (rateError ?? 'Reading the rate…')
            : estimate === null
              ? `${naira(rate.rate)} per dollar`
              : mode === 'ngn'
                ? `About ${estimate.toFixed(2)} ${symbol} at ${naira(rate.rate)} per dollar`
                : `About ${naira(Math.floor(estimate))} at ${naira(rate.rate)} per dollar`}
        </p>
        <div className="flex items-center justify-between gap-3">
          <button
            type="button"
            className="label text-purple"
            onClick={() => {
              setMode(mode === 'ngn' ? 'coin' : 'ngn')
              setAmount('')
              setError(null)
            }}
          >
            {mode === 'ngn' ? 'Enter dollars instead' : 'Enter naira instead'}
          </button>
          <div className="flex gap-[6px]">
            {NAIRA_COINS.map((s) => (
              <button
                key={s}
                type="button"
                onClick={() => {
                  setSymbol(s)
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

      {error && <Notice>{error}</Notice>}

      <div className="flex-1" />
      <Button size="xl" block variant={blocker || pricing ? 'disabled' : 'primary'} onClick={() => void price()}>
        {pricing ? 'Pricing…' : 'Get the exact amount'}
      </Button>
      <p className="m-0 text-center font-mono text-[11px] text-muted">{blocker ?? 'Nothing is sent until you confirm.'}</p>
    </div>
  )
}
