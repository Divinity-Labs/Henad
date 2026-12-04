import type { Metadata } from 'next'
import { pageMeta } from '@/lib/site'
import { Nav } from '@/components/Nav'
import { NavAccount } from '@/components/NavAccount'
import { SendOutView } from '@/components/send-out/SendOutView'
import { MONAD_MAINNET_ID } from '@henad/core'
import { appChainId, isLocalFork } from '@/lib/chain'

export const metadata: Metadata = pageMeta({
  title: 'Send to a wallet',
  description:
    'Send AUSD or USDC from your Henad account to MetaMask, another wallet or an exchange on Monad. Your passkey signs it; Henad never holds the money.',
  path: '/send-out',
})

/** /send-out — AUSD or USDC, unchanged, to any Monad address. Same column as /send and /earn. */
export default function SendOutPage() {
  const network = isLocalFork() ? 'Local fork' : appChainId() === MONAD_MAINNET_ID ? 'Monad mainnet' : 'Monad testnet'
  return (
    <div className="flex min-h-dvh flex-col">
      <Nav right={<NavAccount />} />
      <main className="dotgrid flex flex-1 flex-col md:items-center md:px-6 md:py-12">
        <section aria-label="Send to a wallet" className="flex w-full flex-1 flex-col bg-canvas md:w-[420px] md:min-h-[728px] md:flex-none md:border md:border-hairline">
          <SendOutView network={network} />
        </section>
      </main>
    </div>
  )
}
