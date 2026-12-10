import { verifyLinqSignature } from '@/lib/linq'

/**
 * Linq's order webhooks (order.processing, order.completed, order.failed).
 *
 * Henad keeps no database of orders: the screen follows an order by asking Linq for its
 * status. So this endpoint has one job, which is to be a correct receiver. It checks the
 * signature on the raw body, answers 2xx well inside Linq's ten seconds, and records only
 * the event name and the start of the order id. Nothing in the body is trusted or stored.
 */
export const dynamic = 'force-dynamic'

export async function POST(request: Request): Promise<Response> {
  const secret = process.env.LINQ_WEBHOOK_SECRET?.trim()
  if (!secret) return Response.json({ error: 'Webhooks are not set up on this deployment.' }, { status: 503 })

  const raw = await request.text()
  if (raw.length > 100_000 || !verifyLinqSignature(raw, request.headers.get('x-linq-signature'), secret)) {
    return Response.json({ error: 'Bad signature.' }, { status: 401 })
  }

  let event = 'unknown'
  let order = ''
  try {
    const body = JSON.parse(raw) as Record<string, unknown>
    const data = body.data && typeof body.data === 'object' ? (body.data as Record<string, unknown>) : body
    if (typeof body.event === 'string') event = body.event.slice(0, 40)
    else if (typeof body.type === 'string') event = body.type.slice(0, 40)
    const id = data.orderId ?? data.id ?? body.orderId
    if (typeof id === 'string') order = id.slice(0, 8)
  } catch {
    // A signed body that is not JSON is still acknowledged; there is nothing to act on.
  }
  console.info('[linq] webhook', event, order)
  return Response.json({ ok: true })
}
