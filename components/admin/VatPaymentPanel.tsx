'use client'

import { useEffect, useId, useState } from 'react'
import { useAdminPath } from '@/components/admin/AdminPathContext'
import { formatDate, poundsFromString, today } from './format'
import { input, muted } from './ui'

// "This return has been paid", on a filed return.
//
// Asks which account the money went from (or the refund came into) and when,
// then posts the "VAT paid to HMRC" entry for box 5 and marks the return paid
// in one go. The amount is shown, never typed: it is what was filed.

export type VatPayment = {
  status: 'unpaid' | 'part_paid' | 'paid' | 'unknown'
  markedByOwner: boolean
  entry: {
    id: string
    date: string
    amount: string
    direction: 'income' | 'expense'
    bankAccountId: string | null
    bankAccountName: string | null
  } | null
}

type BankAccount = { id: string; name: string; archived: boolean }

export default function VatPaymentPanel({
  periodId,
  direction,
  amount,
  payment,
  canRecord,
  onRecorded,
}: {
  periodId: string
  direction: 'pay' | 'reclaim' | 'nil'
  amount: string
  payment: VatPayment | null
  canRecord: boolean
  onRecorded: () => void
}) {
  const adminPath = useAdminPath()
  const formId = useId()
  const [open, setOpen] = useState(false)
  const [accounts, setAccounts] = useState<BankAccount[] | null>(null)
  const [bankAccountId, setBankAccountId] = useState('')
  const [paidDate, setPaidDate] = useState(today())
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!open || accounts) return
    let cancelled = false
    fetch('/api/m/uk-bookkeeping/admin/bank-accounts')
      .then((response) => (response.ok ? response.json() : Promise.reject(new Error('not ok'))))
      .then((payload: { accounts?: BankAccount[] }) => {
        if (cancelled) return
        const usable = (payload.accounts ?? []).filter((a) => !a.archived)
        setAccounts(usable)
        // One account is not a question worth asking twice.
        if (usable.length === 1) setBankAccountId(usable[0]!.id)
      })
      .catch(() => {
        if (!cancelled) setError('Your accounts could not be loaded. Check the connection and try again.')
      })
    return () => {
      cancelled = true
    }
  }, [open, accounts])

  if (direction === 'nil') return null

  const pay = direction === 'pay'
  const entry = payment?.entry ?? null

  if (entry) {
    return (
      <p style={{ margin: '0.75rem 0 0', fontSize: 'var(--text-sm)' }}>
        <strong>{pay ? 'Paid' : 'Refund received'}</strong>: {poundsFromString(entry.amount)} on{' '}
        {formatDate(entry.date)}
        {entry.bankAccountName ? ` ${pay ? 'from' : 'into'} ${entry.bankAccountName}` : ''}.{' '}
        <a href={`/${adminPath}/m/uk-bookkeeping/transactions/${entry.id}`}>See the entry</a>
      </p>
    )
  }

  const hmrcSaysPaid = payment?.status === 'paid' && !payment.markedByOwner
  const lead = payment?.status === 'paid'
    ? payment.markedByOwner
      ? `Marked ${pay ? 'paid' : 'refunded'}, but the entry recording it has since been deleted.`
      : `HMRC say this has been ${pay ? 'paid' : 'refunded'}. Nothing is in your books for it yet.`
    : null

  if (!canRecord) {
    return lead ? <p style={{ margin: '0.75rem 0 0', fontSize: 'var(--text-sm)' }}>{lead}</p> : null
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    if (!bankAccountId) {
      setError(pay ? 'Choose the account it was paid from.' : 'Choose the account the refund went into.')
      return
    }
    setBusy(true)
    setError(null)
    try {
      const response = await fetch(`/api/m/uk-bookkeeping/admin/periods/${periodId}/payment`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ bankAccountId, paidDate }),
      })
      const payload = await response.json().catch(() => ({}))
      if (!response.ok) {
        setError(payload.error ?? 'That did not work.')
        return
      }
      setOpen(false)
      onRecorded()
    } catch {
      setError('That did not reach the server. Check the connection and try again.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div style={{ marginTop: '0.75rem' }}>
      {lead && <p style={{ margin: '0 0 0.5rem', fontSize: 'var(--text-sm)' }}>{lead}</p>}
      {!open ? (
        <button className="btn btn-sm" onClick={() => setOpen(true)}>
          {hmrcSaysPaid || lead
            ? 'Record the payment'
            : pay
              ? 'Mark as paid'
              : 'Mark refund as received'}
        </button>
      ) : (
        <form
          onSubmit={submit}
          aria-labelledby={`${formId}-title`}
          style={{
            border: '1px solid var(--color-border)',
            borderRadius: 8,
            padding: '0.875rem 1rem',
            background: 'var(--color-bg)',
          }}
        >
          <p id={`${formId}-title`} style={{ margin: '0 0 0.75rem', fontSize: 'var(--text-sm)' }}>
            {pay
              ? `Records ${poundsFromString(amount)} paid to HMRC and marks this return paid.`
              : `Records the ${poundsFromString(amount)} refund from HMRC and marks it received.`}
          </p>
          <div style={{ display: 'flex', gap: '0.75rem', flexWrap: 'wrap', alignItems: 'flex-end' }}>
            <label style={{ display: 'grid', gap: '0.25rem', fontSize: 'var(--text-sm)' }}>
              {pay ? 'Paid from' : 'Paid into'}
              <select
                value={bankAccountId}
                onChange={(e) => setBankAccountId(e.target.value)}
                disabled={busy || !accounts}
                required
                style={{ ...input, minWidth: '14rem' }}
              >
                <option value="">{accounts ? 'Choose an account…' : 'Loading…'}</option>
                {accounts?.map((account) => (
                  <option key={account.id} value={account.id}>
                    {account.name}
                  </option>
                ))}
              </select>
            </label>
            <label style={{ display: 'grid', gap: '0.25rem', fontSize: 'var(--text-sm)' }}>
              On
              <input
                type="date"
                value={paidDate}
                max={today()}
                onChange={(e) => setPaidDate(e.target.value)}
                disabled={busy}
                required
                style={input}
              />
            </label>
          </div>
          {accounts && accounts.length === 0 && (
            <p style={{ ...muted, margin: '0.5rem 0 0' }}>
              There are no accounts to pay from yet. Add one in the bookkeeping settings first.
            </p>
          )}
          {error && (
            <p role="alert" style={{ margin: '0.5rem 0 0', fontSize: 'var(--text-sm)', color: 'var(--color-danger, var(--color-text))' }}>
              {error}
            </p>
          )}
          <div style={{ display: 'flex', gap: '0.5rem', marginTop: '0.75rem' }}>
            <button type="submit" className="btn btn-sm btn-primary" disabled={busy || !bankAccountId}>
              {pay ? 'Mark paid' : 'Mark received'}
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={busy}
              onClick={() => {
                setOpen(false)
                setError(null)
              }}
            >
              Cancel
            </button>
          </div>
        </form>
      )}
    </div>
  )
}
