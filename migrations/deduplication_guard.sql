BEGIN;

ALTER TABLE receipt_uploads
  ADD COLUMN IF NOT EXISTS sha256_hash varchar(64) NULL,
  ADD COLUMN IF NOT EXISTS perceptual_hash varchar(64) NULL,
  ADD COLUMN IF NOT EXISTS duplicate_of_upload_id uuid NULL REFERENCES receipt_uploads(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS duplicate_of_ticket_id uuid NULL REFERENCES tickets(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS duplicate_reason varchar(32) NULL,
  ADD COLUMN IF NOT EXISTS duplicate_distance integer NULL,
  ADD COLUMN IF NOT EXISTS duplicate_resolution varchar(32) NULL;

UPDATE receipt_uploads
SET sha256_hash = checksum
WHERE sha256_hash IS NULL
  AND checksum IS NOT NULL;

CREATE INDEX IF NOT EXISTS tickets_user_email_date_total_idx
  ON tickets (user_email, date, total_amount);

CREATE INDEX IF NOT EXISTS receipt_uploads_user_email_sha256_idx
  ON receipt_uploads (user_email, sha256_hash)
  WHERE sha256_hash IS NOT NULL;

CREATE INDEX IF NOT EXISTS receipt_uploads_user_email_phash_idx
  ON receipt_uploads (user_email, perceptual_hash)
  WHERE perceptual_hash IS NOT NULL;

COMMIT;
