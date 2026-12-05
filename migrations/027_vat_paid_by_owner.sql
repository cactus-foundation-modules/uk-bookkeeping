-- ===========================================================================
-- 027_vat_paid_by_owner.sql - let the owner say a filed return has been paid,
-- and remember the cashbook entry that records the payment.
--
-- Until now bk_vat_payment_status only ever held HMRC's view, read from their
-- liabilities - which tells an owner who files through other software (and so
-- may never connect to HMRC from here) nothing at all. They can now mark the
-- return paid themselves, naming the account it went from, and the module posts
-- the "VAT paid to HMRC" entry for box 5 in the same breath.
--
-- payment_transaction_id is the entry that was posted. Deliberately no foreign
-- key: an entry the owner later deletes simply leaves the return paid with no
-- entry behind it, and the screen offers to record one again. A key here would
-- also tie this table's teardown order to bk_transactions for no gain.
--
-- paid_marked_by_user_id is who said so. NULL means HMRC said so.
--
-- Idempotent, and never edited after release - see 001_initial.sql's header.
-- ===========================================================================

ALTER TABLE "bk_vat_payment_status"
  ADD COLUMN IF NOT EXISTS "payment_transaction_id" TEXT,
  ADD COLUMN IF NOT EXISTS "paid_marked_by_user_id" TEXT;
