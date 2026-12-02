import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Client } from 'pg'
import {
  connectionUri,
  createTestDatabase,
  createTestRole,
  dropStaleTestObjects,
  dropTestDatabase,
  dropTestRole,
  testServerFromEnv,
  type TestRole,
  type TestServer,
} from '@/lib/backup/test-database'

// Recording a batch of statement lines as transfers, against a real database.
//
// Everything behind it is raw SQL that no typecheck, lint or build ever runs:
// the journal insert, the batched UNNEST into bk_reconciliations with its
// partial-index ON CONFLICT, and the candidate lookup that stops the other half
// of a transfer being recorded twice. So it is run: a mixed in-and-out batch on
// the current account, then the savings account's own line for one of them,
// which must tie to the transfer already written rather than write a second.
//
// Gated like the other live tests, and it makes and drops only cactus_rt_*.
const ENABLED = process.env.RUN_LEDGER_GUARDS === '1' || process.env.RUN_BACKUP_ROUNDTRIP === '1'
if (ENABLED) {
  try {
    ;(process as unknown as { loadEnvFile: (path: string) => void }).loadEnvFile('.env')
  } catch {
    // No .env - testServerFromEnv below fails the suite loudly rather than here.
  }
}
const suite = ENABLED ? describe : describe.skip

suite('recording statement lines as transfers, against a real database', () => {
  let server: TestServer
  let role: TestRole
  let admin: Client
  const databaseName = `cactus_rt_bulkxfer_${process.pid}`
  const roleName = `cactus_rt_role_bulkxfer_${process.pid}`

  let lib: {
    createBankAccount: typeof import('./bank-accounts').createBankAccount
    recordTransfersFromBankLines: typeof import('./transfers').recordTransfersFromBankLines
  }

  const migrationsDirectory = join(__dirname, '..', 'migrations')
  const migrationFiles = (): string[] =>
    readdirSync(migrationsDirectory).filter((name) => name.endsWith('.sql')).sort()

  let currentId = ''
  let savingsId = ''

  async function statementLine(bankAccountId: string, date: string, amount: string, fingerprint: string) {
    const result = await admin.query<{ id: string }>(
      `INSERT INTO "bk_bank_transactions" ("bank_account_id", "date", "details", "counterparty", "amount", "fingerprint")
       VALUES ($1, $2, 'TFR', 'TFR', $3, $4) RETURNING "id"`,
      [bankAccountId, date, amount, fingerprint],
    )
    return result.rows[0]!.id
  }

  async function lineStatus(id: string) {
    const result = await admin.query<{ status: string }>(
      `SELECT "status" FROM "bk_bank_transactions" WHERE "id" = $1`,
      [id],
    )
    return result.rows[0]!.status
  }

  async function transferCount() {
    const result = await admin.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM "bk_journals" WHERE "kind" = 'transfer'`,
    )
    return Number(result.rows[0]!.count)
  }

  beforeAll(async () => {
    server = testServerFromEnv()
    await dropStaleTestObjects(server)
    role = await createTestRole(server, roleName)
    await createTestDatabase(server, databaseName, role)

    const uri = connectionUri(server, databaseName, role)
    admin = new Client({ connectionString: `${uri}&uselibpqcompat=true` })
    await admin.connect()
    await admin.query('CREATE EXTENSION IF NOT EXISTS pgcrypto')
    for (const file of migrationFiles()) {
      await admin.query(readFileSync(join(migrationsDirectory, file), 'utf8'))
    }

    process.env.DATABASE_URL = uri
    process.env.DIRECT_URL = uri
    lib = {
      createBankAccount: (await import('./bank-accounts')).createBankAccount,
      recordTransfersFromBankLines: (await import('./transfers')).recordTransfersFromBankLines,
    }

    currentId = (await lib.createBankAccount({ name: 'Current account', kind: 'bank' })).id
    savingsId = (await lib.createBankAccount({ name: 'Savings', kind: 'bank' })).id
  }, 300_000)

  afterAll(async () => {
    const { prisma } = await import('@/lib/db/prisma')
    await prisma.$disconnect().catch(() => undefined)
    await admin?.end().catch(() => undefined)
    if (server) {
      await dropTestDatabase(server, databaseName).catch(() => undefined)
      await dropTestRole(server, roleName).catch(() => undefined)
    }
  }, 120_000)

  let outId = ''
  let inId = ''

  it('writes one transfer per line, each going the way its own line went', async () => {
    outId = await statementLine(currentId, '2026-03-02', '-250.00', 'out-1')
    inId = await statementLine(currentId, '2026-03-05', '40.00', 'in-1')

    const outcome = await lib.recordTransfersFromBankLines([outId, inId], savingsId, null)
    expect(outcome).toMatchObject({ done: 2, failed: [], created: 2, matchedExisting: 0 })

    expect(await lineStatus(outId)).toBe('reconciled')
    expect(await lineStatus(inId)).toBe('reconciled')

    const journals = await admin.query<{
      bank_transaction_id: string
      amount: string
      from_bank_account_id: string
      to_bank_account_id: string
      debits: string
      status: string
    }>(
      `SELECT r."bank_transaction_id", r."amount"::text AS amount,
              j."from_bank_account_id", j."to_bank_account_id", j."status",
              (SELECT SUM(l."debit")::text FROM "bk_journal_lines" l WHERE l."journal_id" = j."id") AS debits
       FROM "bk_reconciliations" r JOIN "bk_journals" j ON j."id" = r."journal_id"
       WHERE r."bank_transaction_id" = ANY($1::text[])`,
      [[outId, inId]],
    )
    const byLine = new Map(journals.rows.map((row) => [row.bank_transaction_id, row]))

    // Money out of the current account went into savings, signed negative here.
    expect(byLine.get(outId)).toMatchObject({
      amount: '-250.00',
      from_bank_account_id: currentId,
      to_bank_account_id: savingsId,
      debits: '250.00',
      status: 'posted',
    })
    // Money in came out of savings.
    expect(byLine.get(inId)).toMatchObject({
      amount: '40.00',
      from_bank_account_id: savingsId,
      to_bank_account_id: currentId,
      debits: '40.00',
      status: 'posted',
    })
  })

  it('ties the other half to the transfer already in the books rather than writing a second', async () => {
    const before = await transferCount()
    const savingsLine = await statementLine(savingsId, '2026-03-03', '250.00', 'sav-in-1')

    const outcome = await lib.recordTransfersFromBankLines([savingsLine], currentId, null)
    expect(outcome).toMatchObject({ done: 1, failed: [], created: 0, matchedExisting: 1 })
    expect(await transferCount()).toBe(before)
    expect(await lineStatus(savingsLine)).toBe('reconciled')

    // Both ends of the one movement now point at the same transfer.
    const ends = await admin.query<{ journal_id: string }>(
      `SELECT DISTINCT "journal_id" FROM "bk_reconciliations" WHERE "bank_transaction_id" = ANY($1::text[])`,
      [[outId, savingsLine]],
    )
    expect(ends.rows).toHaveLength(1)
  })

  it('refuses a line already explained and a line on the chosen account itself, and does the rest', async () => {
    const fresh = await statementLine(currentId, '2026-04-01', '-12.34', 'out-2')
    const onSavings = await statementLine(savingsId, '2026-04-02', '-5.00', 'sav-out-2')
    const before = await transferCount()

    const outcome = await lib.recordTransfersFromBankLines([outId, onSavings, fresh], savingsId, null)
    expect(outcome.done).toBe(1)
    expect(outcome.created).toBe(1)
    expect(outcome.failed.map((item) => item.id).sort()).toEqual([outId, onSavings].sort())
    expect(await transferCount()).toBe(before + 1)
    expect(await lineStatus(onSavings)).toBe('unreconciled')
  })
})
