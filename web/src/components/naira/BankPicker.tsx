'use client'

import { useEffect, useId, useRef, useState } from 'react'
import { BANKS } from '@/lib/naira'

/** Two letters for the round badge: "GTBank" → GT, "First Bank" → FB, "UBA" → UB. */
function initials(name: string): string {
  const words = name.replace(/\bBank\b/i, '').trim().split(/\s+/).filter(Boolean)
  const letters = words.length > 1 ? words[0]![0]! + words[1]![0]! : (words[0] ?? name).slice(0, 2)
  return letters.toUpperCase()
}

/**
 * The bank's logo from /public/banks (named by Linq's bank code; artwork from
 * nigerianbanks.xyz, scaled to 96px), on a white disc so dark and light marks both read.
 * A bank added to the list before its logo exists gets its initials instead.
 */
function Badge({ code, name, active }: { code: string; name: string; active?: boolean }) {
  const [missing, setMissing] = useState(false)
  const ring = active ? 'ring-2 ring-purple' : 'ring-1 ring-hairline'
  if (missing) {
    return (
      <span aria-hidden className={`flex h-9 w-9 flex-none items-center justify-center rounded-full bg-surface-2 font-mono text-[11px] tracking-[.04em] text-ink ${ring}`}>
        {initials(name)}
      </span>
    )
  }
  return (
    <span aria-hidden className={`flex h-9 w-9 flex-none items-center justify-center overflow-hidden rounded-full bg-white ${ring}`}>
      {/* eslint-disable-next-line @next/next/no-img-element -- a few-KB static PNG gains nothing from next/image */}
      <img src={`/banks/${code}.png`} alt="" width={36} height={36} className="h-full w-full object-contain" onError={() => setMissing(true)} />
    </span>
  )
}

/**
 * The bank field: a row that opens a sheet with a search box and the bank list, in place of
 * the browser's own dropdown. The sheet rises from the bottom on a phone and sits in the
 * middle on a wide screen. Escape, the backdrop and the Close button all dismiss it, and
 * focus returns to the field.
 */
export function BankPicker({ value, onChange, id }: { value: string; onChange: (code: string) => void; id: string }) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const trigger = useRef<HTMLButtonElement>(null)
  const search = useRef<HTMLInputElement>(null)
  const titleId = useId()
  const chosen = BANKS.find((b) => b.code === value) ?? null

  const q = query.trim().toLowerCase()
  const shown = q ? BANKS.filter((b) => b.name.toLowerCase().includes(q)) : BANKS

  function close() {
    setOpen(false)
    setQuery('')
    trigger.current?.focus()
  }

  useEffect(() => {
    if (!open) return
    // With a mouse or trackpad, start typing straight away. On a phone, focusing the box would
    // raise the keyboard over the list people came to look at.
    if (window.matchMedia('(pointer: fine)').matches) search.current?.focus()
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false)
        setQuery('')
        trigger.current?.focus()
      }
    }
    window.addEventListener('keydown', onKey)
    const overflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      window.removeEventListener('keydown', onKey)
      document.body.style.overflow = overflow
    }
  }, [open])

  return (
    <>
      <button
        ref={trigger}
        id={id}
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(true)}
        className="press flex w-full items-center gap-3 rounded-[10px] border border-border bg-transparent px-3 py-[9px] text-left hover:border-muted"
      >
        {chosen ? <Badge code={chosen.code} name={chosen.name} active /> : <span aria-hidden className="h-9 w-9 flex-none rounded-full border border-dashed border-border" />}
        <span className={`min-w-0 flex-1 truncate text-[14px] ${chosen ? 'text-ink' : 'text-muted'}`}>{chosen ? chosen.name : 'Choose a bank'}</span>
        <svg aria-hidden width="16" height="16" viewBox="0 0 16 16" className="flex-none text-muted">
          <path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>

      {open && (
        <div className="fixed inset-0 z-50 flex items-end justify-center md:items-center" role="dialog" aria-modal="true" aria-labelledby={titleId}>
          <button type="button" aria-label="Close" tabIndex={-1} onClick={close} className="sheet-fade absolute inset-0 cursor-default bg-black/40 backdrop-blur-[2px]" />
          <div className="sheet-rise relative flex max-h-[82dvh] w-full flex-col rounded-t-[20px] border border-hairline bg-canvas shadow-[0_-12px_40px_rgba(0,0,0,.18)] md:max-h-[560px] md:w-[400px] md:rounded-[16px]">
            <div aria-hidden className="mx-auto mt-2 h-1 w-9 rounded-full bg-hairline md:hidden" />
            <div className="flex items-center justify-between px-4 pb-2 pt-3">
              <h2 id={titleId} className="label m-0 font-normal text-purple">
                Choose a bank
              </h2>
              <button type="button" onClick={close} className="label text-muted hover:text-ink">
                Close
              </button>
            </div>
            <div className="px-4 pb-3">
              <div className="flex items-center gap-2 rounded-[10px] border border-border bg-surface px-3 focus-within:border-purple">
                <svg aria-hidden width="16" height="16" viewBox="0 0 16 16" className="flex-none text-muted">
                  <circle cx="7" cy="7" r="4.5" fill="none" stroke="currentColor" strokeWidth="1.5" />
                  <path d="M10.5 10.5L14 14" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
                </svg>
                <input
                  ref={search}
                  type="search"
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="Search banks"
                  aria-label="Search banks"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && shown.length === 1) {
                      onChange(shown[0]!.code)
                      close()
                    }
                  }}
                  className="min-w-0 flex-1 bg-transparent py-[10px] text-[16px] placeholder:text-dim-2"
                  // The rounded box around it shows focus (focus-within); the site-wide square outline would double it.
                  style={{ outline: 'none' }}
                />
              </div>
            </div>
            <ul className="m-0 flex-1 list-none overflow-y-auto overscroll-contain px-2 pb-[max(12px,env(safe-area-inset-bottom))]">
              {shown.map((b) => {
                const active = b.code === value
                return (
                  <li key={b.code}>
                    <button
                      type="button"
                      aria-pressed={active}
                      onClick={() => {
                        onChange(b.code)
                        close()
                      }}
                      className={`press flex w-full items-center gap-3 rounded-[12px] px-2 py-[9px] text-left hover:bg-surface ${active ? 'bg-surface' : ''}`}
                    >
                      <Badge code={b.code} name={b.name} active={active} />
                      <span className="min-w-0 flex-1 truncate text-[15px]">{b.name}</span>
                      {active && (
                        <svg aria-hidden width="18" height="18" viewBox="0 0 18 18" className="flex-none text-purple">
                          <path d="M4 9.5l3.2 3.2L14 6" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
                        </svg>
                      )}
                    </button>
                  </li>
                )
              })}
              {shown.length === 0 && <li className="px-2 py-6 text-center text-[13px] text-muted">No bank matches “{query.trim()}”. Only the banks listed here are supported for now.</li>}
            </ul>
          </div>
        </div>
      )}
    </>
  )
}
