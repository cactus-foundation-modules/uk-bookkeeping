import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db/prisma'
import type { SessionUser } from '@/lib/auth/session'
import { appendAudit } from './audit'
import { getCategoryByCode } from './categories'
import { BookkeepingError, PeriodStateError } from './errors'
import { assertDatesNotInClosedPeriod } from './guards'
import { formatMoney, toMoney } from './money'
import { requirePeriod, toDateOnly } from './periods'
import { assertBankAccountUsable, insertTransactionRows, type TransactionInput } from './transactions'
import type { VatBoxes } from './types'
import { netVatDirection } from './vat-boxes'

// "This return has been paid", said by the owner rather than read from HMRC.
//
// The owner who files through other software never connects to HMRC from here,
// so nothing would ever tell these books the bill was settled. Marking it paid
// asks which account the money went from (or a refund came into) and posts the
// cashbook entry for box 5 in the same database transaction as the mark: a
// return marked paid with no entry, or an entry with the return still unpaid,
// is the half-done state this exists to prevent.
//
// The amount is never typed. It is box 5 of the frozen submitted snapshot -
// the figure that was actually filed - and the direction is the return's own.

export type VatPaymentDetail = {
  status: 'unpaid' | 'part_paid' | 'paid' | 'unknown'
  /** True when the owner marked it paid here, false when HMRC said so. */
  markedByOwner: boolean
  /** The entry that records the payment, if it still exists. */
  entry: {
    id: string
    date: string
    amount: string
    direction: 'income' | 'expense'
    bankAccountId: string | null
    bankAccountName: string | null
  } | null
}

type DetailRow = {
  status: VatPaymentDetail['status']
  paid_marked_by_user_id: string | null
  entry_id: string | null
  entry_date: Date | null
  entry_direction: 'income' | 'expense' | null
  entry_amount: Prisma.Decimal | null
  bank_account_id: string | null
  bank_account_name: string | null
}

export async function getVatPayment(periodId: string): Promise<VatPaymentDetail | null> {
  const [row] = await prisma.$queryRaw<DetailRow[]>`
    SELECT s."status", s."paid_marked_by_user_id",
           t."id" AS "entry_id", t."settled_date" AS "entry_date", t."direction" AS "entry_direction",
           (SELECT SUM(l."gross_amount") FROM "bk_transaction_lines" l WHERE l."transaction_id" = t."id") AS "entry_amount",
           t."bank_account_id", b."name" AS "bank_account_name"
    FROM "bk_vat_payment_status" s
    LEFT JOIN "bk_transactions" t ON t."id" = s."payment_transaction_id"
    LEFT JOIN "bk_bank_accounts" b ON b."id" = t."bank_account_id"
    WHERE s."period_id" = ${periodId}
    LIMIT 1
  `
  if (!row) return null
  return {
    status: row.status,
    markedByOwner: row.paid_marked_by_user_id !== null,
    entry: row.entry_id
      ? {
          id: row.entry_id,
          date: row.entry_date ? toDateOnly(row.entry_date) : '',
          amount: formatMoney(row.entry_amount ?? '0'),
          direction: row.entry_direction ?? 'expense',
          bankAccountId: row.bank_account_id,
          bankAccountName: row.bank_account_name,
        }
      : null,
  }
}

function parsePaidDate(value: string): Date {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new BookkeepingError('invalid', 'The date it was paid is not a date we can read.')
  }
  const parsed = new Date(`${value}T00:00:00.000Z`)
  if (Number.isNaN(parsed.getTime()) || toDateOnly(parsed) !== value) {
    throw new BookkeepingError('invalid', 'The date it was paid is not a date we can read.')
  }
  if (value > toDateOnly(new Date())) {
    throw new BookkeepingError('invalid', 'That date has not happened yet. Record the payment once it has gone.')
  }
  return parsed
}

/**
 * Mark a filed return paid (or its refund received) and post the entry for it.
 *
 * Allowed once per return. A return HMRC already reports as paid can still have
 * its entry recorded here, because HMRC saying so posts nothing to these books.
 * If the entry is later deleted, the return can be marked again.
 */
export async function recordVatPayment(
  periodId: string,
  input: { bankAccountId: string; paidDate: string },
  user: SessionUser | null,
): Promise<VatPaymentDetail> {
  const period = await requirePeriod(periodId)
  if (period.status !== 'submitted') {
    throw new PeriodStateError('Only a return that has been filed can be marked as paid.')
  }

  const [snapshot] = await prisma.$queryRaw<{ boxes: VatBoxes }[]>`
    SELECT "boxes" FROM "bk_period_snapshots"
    WHERE "period_id" = ${period.id} AND "kind" = 'submitted'
    ORDER BY "chain_index" DESC LIMIT 1
  `
  if (!snapshot) {
    throw new PeriodStateError('There is no filed copy of this return to take the amount from.')
  }
  const direction = netVatDirection(snapshot.boxes)
  const amount = toMoney(snapshot.boxes.netVatDue)
  if (direction === 'nil' || amount.isZero()) {
    throw new PeriodStateError('This return came to nothing, so there is nothing to pay.')
  }

  if (!input.bankAccountId) {
    throw new BookkeepingError('invalid', 'Choose the account it was paid from.')
  }
  await assertBankAccountUsable(input.bankAccountId)
  const paidOn = parsePaidDate(input.paidDate)
  await assertDatesNotInClosedPeriod(paidOn, paidOn)

  const category = await getCategoryByCode('vat-payment')
  if (!category) {
    throw new BookkeepingError(
      'invalid',
      'The "VAT paid to or refunded by HMRC" category is missing, so there is nowhere to record this.',
    )
  }

  const range = `${toDateOnly(period.start_date)} to ${toDateOnly(period.end_date)}`
  const description = direction === 'pay' ? `VAT return ${range}` : `VAT refund, return ${range}`
  const gross = formatMoney(amount)
  const entry: TransactionInput = {
    entryType: 'normal',
    direction: direction === 'pay' ? 'expense' : 'income',
    taxPointDate: input.paidDate,
    settledDate: input.paidDate,
    counterparty: 'HMRC',
    description,
    reference: period.hmrc_charge_ref_number,
    status: 'posted',
    evidenceNotRequired: true,
    source: 'vat-return',
    sourceRef: period.id,
    bankAccountId: input.bankAccountId,
    lines: [
      {
        categoryId: category.id,
        description,
        vatTreatment: 'outside_scope',
        vatRateCode: 'outside_scope',
        vatRatePercent: '0',
        netAmount: gross,
        vatAmount: '0.00',
        grossAmount: gross,
      },
    ],
  }

  const transactionId = await prisma.$transaction(async (tx) => {
    const id = await insertTransactionRows(tx, entry, user)
    // The claim. Two clicks, or two people, both get as far as inserting an
    // entry; the row lock on the status row lets exactly one of them through,
    // and the loser's entry goes with its rollback.
    const claimed = await tx.$executeRaw`
      INSERT INTO "bk_vat_payment_status"
        ("period_id", "status", "original_amount", "outstanding_amount", "paid_seen_at",
         "payment_transaction_id", "paid_marked_by_user_id")
      VALUES (${period.id}, 'paid', ${gross}::numeric, 0, NOW(), ${id}, ${user?.id ?? null})
      ON CONFLICT ("period_id") DO UPDATE SET
        "status" = 'paid',
        "original_amount" = COALESCE("bk_vat_payment_status"."original_amount", EXCLUDED."original_amount"),
        "outstanding_amount" = 0,
        "paid_seen_at" = COALESCE("bk_vat_payment_status"."paid_seen_at", NOW()),
        "payment_transaction_id" = EXCLUDED."payment_transaction_id",
        "paid_marked_by_user_id" = COALESCE("bk_vat_payment_status"."paid_marked_by_user_id", EXCLUDED."paid_marked_by_user_id"),
        "checked_at" = NOW()
      WHERE "bk_vat_payment_status"."payment_transaction_id" IS NULL
         OR NOT EXISTS (
           SELECT 1 FROM "bk_transactions" t
           WHERE t."id" = "bk_vat_payment_status"."payment_transaction_id"
         )
    `
    if (claimed === 0) {
      throw new PeriodStateError('The payment for this return has already been recorded.')
    }
    return id
  })

  await appendAudit({
    action: 'transaction.created',
    entityType: 'transaction',
    entityId: transactionId,
    summary: `${direction === 'pay' ? 'Expense' : 'Income'} recorded for HMRC`,
    detail: { after: entry },
    user,
  })
  await appendAudit({
    action: 'period.marked-paid',
    entityType: 'vat_period',
    entityId: period.id,
    summary: `VAT return for ${range} marked ${direction === 'pay' ? 'paid' : 'refunded'}, ${gross} on ${input.paidDate}`,
    detail: { transactionId, bankAccountId: input.bankAccountId, amount: gross, direction },
    user,
  })

  return (await getVatPayment(period.id))!
}
