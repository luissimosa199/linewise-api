BEGIN;

CREATE TABLE IF NOT EXISTS inbox_email_connections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_email text NOT NULL,
  provider varchar(32) NOT NULL DEFAULT 'gmail',
  mailbox_email text NOT NULL,
  watch_label_id text NULL,
  watch_label_name text NULL,
  post_action varchar(32) NOT NULL DEFAULT 'keep'
    CHECK (post_action IN ('keep', 'add_processed_label', 'remove_watch_label')),
  processed_label_id text NULL,
  processed_label_name text NULL,
  is_active boolean NOT NULL DEFAULT false,
  sync_cursor text NULL,
  last_synced_at timestamptz NULL,
  last_error text NULL,
  status varchar(32) NOT NULL DEFAULT 'connected'
    CHECK (status IN ('connected', 'needs_reauth', 'error', 'disconnected')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_email, provider)
);

CREATE TABLE IF NOT EXISTS inbox_email_sync_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  connection_id uuid NOT NULL REFERENCES inbox_email_connections(id) ON DELETE CASCADE,
  user_email text NOT NULL,
  provider varchar(32) NOT NULL DEFAULT 'gmail',
  provider_message_id text NOT NULL,
  thread_id text NULL,
  from_address text NOT NULL,
  subject text NULL,
  received_at timestamptz NULL,
  status varchar(32) NOT NULL
    CHECK (status IN ('queued', 'no_attachments', 'failed')),
  attachment_count integer NOT NULL DEFAULT 0,
  receipt_upload_ids uuid[] NOT NULL DEFAULT '{}',
  error_message text NULL,
  synced_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (connection_id, provider_message_id)
);

CREATE INDEX IF NOT EXISTS inbox_email_sync_logs_user_synced_idx
  ON inbox_email_sync_logs (user_email, synced_at DESC);

COMMIT;
