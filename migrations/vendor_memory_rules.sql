BEGIN;

CREATE TABLE IF NOT EXISTS vendor_memory_rules (
  id uuid PRIMARY KEY,
  user_email text NOT NULL,
  match_tax_id varchar(64) NULL,
  match_vendor_normalized text NULL,
  canonical_vendor_name text NULL,
  default_category varchar(128) NULL,
  default_gl_account varchar(128) NULL,
  default_tax_code varchar(64) NULL,
  field_overrides jsonb NOT NULL DEFAULT '{}'::jsonb,
  auto_approve boolean NOT NULL DEFAULT false,
  retroactive boolean NOT NULL DEFAULT false,
  hit_count integer NOT NULL DEFAULT 0,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT vendor_memory_rules_match_check
    CHECK (match_tax_id IS NOT NULL OR match_vendor_normalized IS NOT NULL)
);

CREATE UNIQUE INDEX IF NOT EXISTS vendor_memory_rules_user_tax_id_uidx
  ON vendor_memory_rules (user_email, match_tax_id)
  WHERE match_tax_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS vendor_memory_rules_user_vendor_uidx
  ON vendor_memory_rules (user_email, match_vendor_normalized)
  WHERE match_vendor_normalized IS NOT NULL;

CREATE INDEX IF NOT EXISTS vendor_memory_rules_user_active_idx
  ON vendor_memory_rules (user_email, is_active, updated_at DESC);

COMMIT;
