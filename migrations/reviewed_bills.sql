BEGIN;

ALTER TABLE tickets
  ADD COLUMN IF NOT EXISTS currency varchar(8) NOT NULL DEFAULT 'ARS',
  ADD COLUMN IF NOT EXISTS tax_id varchar(64) NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS category varchar(128) NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS taxes numeric(10, 2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS perceptions numeric(10, 2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS review_status varchar(32) NOT NULL DEFAULT 'needs_review',
  ADD COLUMN IF NOT EXISTS review_decisions jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS provenance jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS receipt_upload_id uuid NULL REFERENCES receipt_uploads(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS revision integer NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS last_idempotency_key varchar(64) NULL;

UPDATE tickets t
SET receipt_upload_id = r.id
FROM receipt_uploads r
WHERE r.ticket_id = t.id
  AND t.receipt_upload_id IS NULL;

UPDATE tickets
SET provenance = jsonb_build_object(
  'source',
  CASE
    WHEN receipt_upload_id IS NOT NULL THEN 'receipt_upload'
    ELSE 'legacy_html'
  END
)
WHERE provenance = '{}'::jsonb;

CREATE INDEX IF NOT EXISTS tickets_user_email_currency_idx
  ON tickets (user_email, currency);

CREATE INDEX IF NOT EXISTS tickets_receipt_upload_id_idx
  ON tickets (receipt_upload_id)
  WHERE receipt_upload_id IS NOT NULL;

COMMIT;
