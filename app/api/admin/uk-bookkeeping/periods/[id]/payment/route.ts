import { NextRequest, NextResponse } from 'next/server'
import { toErrorResponse } from '@/modules/uk-bookkeeping/lib/errors'
import { requireBookkeepingUser } from '@/modules/uk-bookkeeping/lib/permissions'
import { VatPaymentBody } from '@/modules/uk-bookkeeping/lib/validation'
import { recordVatPayment } from '@/modules/uk-bookkeeping/lib/vat-payment'

// Mark a filed return paid (or its refund received), naming the account, and
// post the cashbook entry for box 5 alongside. For the owner who files through
// other software and so never hears from HMRC here that the bill was settled.
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const gate = await requireBookkeepingUser('bookkeeping.record')
  if (gate.error) return gate.error

  const parsed = VatPaymentBody.safeParse(await request.json().catch(() => null))
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0]?.message ?? 'Nothing was sent.' }, { status: 400 })
  }

  const { id } = await params
  try {
    return NextResponse.json({ payment: await recordVatPayment(id, parsed.data, gate.user) })
  } catch (error) {
    return toErrorResponse(error)
  }
}
