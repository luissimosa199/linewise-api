BEGIN;

CREATE TABLE IF NOT EXISTS inbound_email_channels (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_email text NOT NULL UNIQUE,
  local_part varchar(64) NOT NULL UNIQUE,
  allow_any_sender boolean NOT NULL DEFAULT false,
  allowed_senders text[] NOT NULL DEFAULT '{}',
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS inbound_email_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_email text NOT NULL,
  resend_email_id text NOT NULL UNIQUE,
  from_address text NOT NULL,
  to_address text NOT NULL,
  sub_address_tag text NULL,
  subject text NULL,
  status varchar(32) NOT NULL
    CHECK (status IN ('queued', 'rejected_allowlist', 'no_attachments', 'failed')),
  attachment_count integer NOT NULL DEFAULT 0,
  receipt_upload_ids uuid[] NOT NULL DEFAULT '{}',
  error_message text NULL,
  received_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS inbound_email_logs_user_received_idx
  ON inbound_email_logs (user_email, received_at DESC);

COMMIT;
