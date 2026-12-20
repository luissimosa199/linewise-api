BEGIN;

CREATE TABLE IF NOT EXISTS custom_schemas (
  id uuid PRIMARY KEY,
  user_email text NOT NULL,
  scope_type varchar(24) NOT NULL
    CHECK (scope_type IN ('tenant', 'inbox', 'api_key')),
  scope_id text NULL,
  name varchar(128) NOT NULL,
  version integer NOT NULL DEFAULT 1,
  json_schema jsonb NOT NULL,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS custom_schemas_user_scope_idx
  ON custom_schemas (user_email, scope_type, scope_id)
  WHERE is_active = true;

CREATE INDEX IF NOT EXISTS custom_schemas_user_active_idx
  ON custom_schemas (user_email, updated_at DESC)
  WHERE is_active = true;

COMMIT;
