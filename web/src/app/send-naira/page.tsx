import type { Metadata } from 'next'
import { notFound } from 'next/navigation'
import { pageMeta } from '@/lib/site'
import { Nav } from '@/components/Nav'
import { NavAccount } from '@/components/NavAccount'
import { NairaView } from '@/components/naira/NairaView'
import { MONAD_MAINNET_ID } from '@henad/core'
import { appChainId, isLocalFork } from '@/lib/chain'
import { linqKey } from '@/lib/linq'

// Not indexed, not in the sitemap and not linked from the app until it is launched.
export const metadata: Metadata = pageMeta({
  title: 'Send naira to a bank',
  description: 'Send AUSD or USDC from your Henad account and have naira paid into a Nigerian bank account. Your passkey signs it; Henad never holds the money.',
  path: '/send-naira',
  index: false,
})

export const dynamic = 'force-dynamic'

/**
 * /send-naira — AUSD or USDC in, naira to a Nigerian bank account, paid out by Linq.
 * The page exists in production only once LINQ_API_KEY is set; without it, it is a 404.
 */
export default function SendNairaPage() {
  if (!linqKey() && process.env.NODE_ENV === 'production') notFound()
  const network = isLocalFork() ? 'Local fork' : appChainId() === MONAD_MAINNET_ID ? 'Monad mainnet' : 'Monad testnet'
  return (
    <div className="flex min-h-dvh flex-col">
      <Nav right={<NavAccount />} />
      <main className="dotgrid flex flex-1 flex-col md:items-center md:px-6 md:py-12">
        <section aria-label="Send naira to a bank" className="flex w-full flex-1 flex-col bg-canvas md:w-[420px] md:min-h-[728px] md:flex-none md:border md:border-hairline">
          <NairaView network={network} />
        </section>
      </main>
    </div>
  )
}
