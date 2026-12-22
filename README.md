# LineWise API

Backend API and background inference worker for **LineWise** (paired with [`linewise-page`](https://github.com/luissimosa199/linewise-page)). Built with NestJS, TypeORM, PostgreSQL, S3-compatible object storage, OpenAI-compatible VLM/LLM extraction, and Resend.

## Local development

Use the Node.js version pinned in `.nvmrc`, then install dependencies:

```bash
npm ci
```

Run the API server in watch mode:

```bash
npm run start:dev
```

Build and run unit tests:

```bash
npm run build
npm test
```

Run the receipt inference worker (separate process consuming queued rows from `receipt_uploads`):

```bash
node dist/receipt-uploads/receipt-inference.worker.js
```

## Database migrations

Migrations live in `migrations/` and are executed in a fixed sequence by `src/migrations/run-migrations.ts` (`ORDERED_MIGRATIONS`), guarded by PostgreSQL advisory lock `40928173` and SHA-256 checksum verification (with automatic `\r\n` normalization for legacy Windows CRLF checkouts).

- **Build hook:** `npm run build` triggers `postbuild` (`node dist/migrations/run-migrations.js`).
- **Containers:** Both `Dockerfile` and `Dockerfile.vercel` run `node dist/migrations/run-migrations.js && exec node dist/main.js`.
- **Environment matrix:**
  - `NODE_ENV=production` or `VERCEL_ENV=production`: runs automatically unless `RUN_MIGRATIONS=false`.
  - `VERCEL_ENV=preview`: always skipped unless `--force` is passed.
  - Local dev / staging: opt-in via `RUN_MIGRATIONS=true` or `--force`.
- **Append-only rule:** Never edit an already-shipped SQL file in `migrations/`; add a new `.sql` file and append its filename to `ORDERED_MIGRATIONS`.

Current ordered migrations:

1. `receipt_uploads.sql`
2. `receipt_inference.sql`
3. `receipt_user_email.sql`
4. `receipt_ticket_link.sql`
5. `reviewed_bills.sql`
6. `vendor_memory_rules.sql`
7. `custom_schemas.sql`
8. `inbound_email_channel.sql`
9. `password_reset_tokens.sql`
10. `deduplication_guard.sql`

## HTTP API surface

All routes except auth and inbound webhooks require `Authorization: Bearer <jwt>` (`JwtAuthGuard`) and are strictly scoped to `req.user.username` (`user_email`).

### Auth (`src/app.controller.ts`, `src/auth/`)

- `POST /auth/register` — create account
- `POST /auth/login` — issue JWT access token
- `GET /profile` — return authenticated user profile
- `POST /auth/forgot-password` — send password reset email via Resend (30-minute TTL, rate-limited to 3 requests / 15 minutes)
- `POST /auth/reset-password` — consume reset token and update password

### Receipt uploads & ingestion (`src/receipt-uploads/`)

- `POST /receipt-uploads` — upload an image or multi-page PDF (up to 15 MiB). Accepts UUID v4 or v5 `Idempotency-Key` header and optional `?force=true` to bypass the two-tier deduplication guard.
- `GET /receipt-uploads` — list all unfiled receipt uploads for the authenticated account (no 100-item cap).
- `GET /receipt-uploads/:id` — get upload job status, `parse_result`, duplicate metadata, and linked `ticket_id`.
- `GET /receipt-uploads/:id/preview` — stream display preview (prefers `<object_key>.display.webp` for page 1 with fallback to `.processed.jpg`; supports `?page=N` for multi-page PDFs).
- `GET /receipt-uploads/:id/original` — stream original uploaded file.
- `POST /receipt-uploads/:id/save` — persist extracted receipt to `tickets`, applying active vendor rules and storing provenance/review decisions.
- `POST /receipt-uploads/:id/resolve-duplicate` — resolve a flagged duplicate upload with `{ "action": "keep_both" | "discard" }`.
- `DELETE /receipt-uploads/:id` — delete upload row and stored original, `.display.webp`, and `.processed.jpg`/page preview objects.

### Tickets, items & stats (`src/tickets/`, `src/items/`, `src/stats/`)

- `GET /tickets` — server-paginated ticket list with `q`, `status`, `source`, `currency`, `sort`, `page`, `limit`, deterministic `id` tie-breaker, and source-scoped `by_source` (`photo` vs `ticket`) summary counts.
- `GET /tickets/:id` — fetch single ticket with line items, discounts, review metadata, and original extraction snapshot.
- `PATCH /tickets/:id` — persist reviewed bill edits while preserving original extractions; supports `learn_vendor_rule: true`.
- `PATCH /tickets/bulk-review` — bulk-update review status (`{ review_status, source?, ids? }`).
- `DELETE /tickets/:id` — delete a saved ticket.
- `GET /items` — search/list saved line items.
- `GET /stats` — account-level spend and discount aggregations separated by currency.

### Vendor memory rules (`src/vendor-memory/`)

- `GET /vendor-rules` — list tenant vendor rules.
- `POST /vendor-rules` — create or upsert a vendor rule (matches by normalized tax ID first, then normalized vendor name; optional retroactive backfill).
- `PATCH /vendor-rules/:id` — update an existing rule.
- `DELETE /vendor-rules/:id` — delete a rule.
- `POST /vendor-rules/learn-from-ticket/:ticketId` — derive and upsert a rule from an owned ticket.

### Custom schemas (`src/schemas/`)

- `GET /schemas` — list active custom schemas (optional `?scope_type=tenant|inbox|api_key`).
- `GET /schemas/:id` — get schema by ID.
- `POST /schemas` — register a JSON Schema Draft 2020-12 extension (max 64 KiB, max depth 8, max 100 properties, local `#/` `$ref` only).
- `PATCH /schemas/:id` — update schema and increment `version`.
- `DELETE /schemas/:id` — soft-deactivate schema.
- `POST /schemas/:id/validate` — dry-run payload validation with field-level error paths.

### Inbound email & webhooks (`src/channels/email/`)

- `GET /channels/email/config` — get tenant inbound forwarding address and sender allowlist.
- `PATCH /channels/email/config` — update sender allowlist and channel settings.
- `GET /channels/email/logs` — list recent inbound email ingestion logs.
- `POST /webhooks/resend/inbound` — Resend inbound webhook endpoint verified via Svix signature (requires `rawBody: true` in `src/main.ts`).

### Legacy

- `GET /fetch-html` — deprecated (`410 Gone`).

## Environment variables

| Category | Variable | Default / Notes |
| --- | --- | --- |
| Core & Auth | `PORT` | `3001` |
| Core & Auth | `SECRET` | JWT signing secret (required) |
| Core & Auth | `APP_BASE_URL` | `http://localhost:3000` (used for password reset links) |
| PostgreSQL | `PG_HOST`, `PG_PORT`, `PG_USERNAME`, `PG_PASSWORD`, `PG_DATABASE` | Primary TypeORM connection |
| PostgreSQL | `DATABASE_URL` | Optional connection URI fallback used by `run-migrations.ts` |
| PostgreSQL | `PG_SSL`, `PG_SSL_REJECT_UNAUTHORIZED` | TLS configuration for managed Postgres |
| PostgreSQL | `RUN_MIGRATIONS` | Override auto-migration gate (`true` / `false`) |
| Object Storage | `AWS_ENDPOINT_URL_S3`, `AWS_REGION` | S3-compatible endpoint and region |
| Object Storage | `RECEIPT_AWS_ACCESS_KEY_ID` / `AWS_ACCESS_KEY_ID` | S3 access key |
| Object Storage | `RECEIPT_AWS_SECRET_ACCESS_KEY` / `AWS_SECRET_ACCESS_KEY` | S3 secret key |
| Object Storage | `RECEIPT_BUCKET` | `uploads` |
| Worker & Inference | `RECEIPT_WORKER_DATABASE_URL` | Postgres URI for the background worker |
| Worker & Inference | `RECEIPT_INFERENCE_BASE_URL` | `http://127.0.0.1:8765/v1` (OpenAI-compatible endpoint) |
| Worker & Inference | `RECEIPT_INFERENCE_API_KEY` | Inference provider bearer token |
| Worker & Inference | `RECEIPT_INFERENCE_OCR_MODEL` | `qwen-vision` |
| Worker & Inference | `RECEIPT_INFERENCE_STRUCTURING_MODEL` | Model used for pass 2 in `two-pass` mode |
| Worker & Inference | `RECEIPT_INFERENCE_MODE` | `two-pass` (default) or `single-pass` |
| Worker & Inference | `RECEIPT_INFERENCE_TIMEOUT_MS` | Per-request inference timeout |
| Deduplication | `DEDUP_PHASH_MAX_DISTANCE` | `6` (Hamming distance threshold for perceptual hash matches) |
| Email (Resend) | `RESEND_API_KEY` | Required for password resets and inbound email retrieval |
| Email (Resend) | `RESEND_FROM_EMAIL` | `LineWise <onboarding@resend.dev>` |
| Email (Resend) | `RESEND_WEBHOOK_SECRET` | Svix signing secret for `POST /webhooks/resend/inbound` |
| Email (Resend) | `INBOUND_EMAIL_DOMAIN` | `in.linewise.app` |
