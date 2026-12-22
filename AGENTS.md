# AGENTS.md — `linewise-api`

Cold-start reference for coding agents working in `luissimosa199/linewise-api`.

## 1. Runtime & Commands

- **Node.js:** Follow `.nvmrc`; install with `npm ci`.
- **Dev server:** `npm run start:dev`
- **Build:** `npm run build` (triggers `postbuild` -> `node dist/migrations/run-migrations.js`; set `RUN_MIGRATIONS=false` if building without DB access in a production-like env).
- **Unit tests:** `npm test` (Jest via `ts-jest`, `rootDir: "src"`, matches `*.spec.ts`). Run a single suite with `npx jest src/path/to/file.spec.ts`.
- **Migrations (manual):** `node dist/migrations/run-migrations.js --force` (after `npm run build`).
- **Receipt worker:** `node dist/receipt-uploads/receipt-inference.worker.js`.

## 2. Module & File Map

| Path | Responsibility |
| --- | --- |
| `src/main.ts` | NestJS bootstrap; enables `rawBody: true` (required for Svix signature verification on Resend webhooks). |
| `src/app.module.ts` | Root module wiring TypeORM, `ConfigModule` (`.env.local`, `.env`), and all feature modules. |
| `src/app.controller.ts` | Auth routes (`/auth/login`, `/auth/register`, `/profile`, `/auth/forgot-password`, `/auth/reset-password`). |
| `src/auth/` | JWT strategy, `JwtAuthGuard`, `PasswordResetService` (Resend delivery, 30m TTL, 3 req / 15m rate limit). |
| `src/receipt-uploads/` | Upload intake (`receipt-uploads.controller.ts`, `receipt-uploads.service.ts`), S3 storage (`receipt-storage.ts`), display WebP pipeline (`receipt-display.ts`), two-tier dedup (`dedup-guard.service.ts`), extraction (`receipt-extractor.ts`, `receipt-normalization.ts`, `document-image.ts`), and background worker (`receipt-inference.worker.ts`). |
| `src/tickets/` | Saved tickets CRUD, server-side filtering/sorting, `by_source` summary, reviewed bill edits (`PATCH /tickets/:id`), and bulk review (`PATCH /tickets/bulk-review`). |
| `src/items/` | Line-item search (`GET /items`). |
| `src/stats/` | Currency-separated spend & discount aggregations (`GET /stats`). |
| `src/vendor-memory/` | Per-tenant vendor & category rules (`@Controller('vendor-rules')`), auto-applied during save and optionally retroactively. |
| `src/schemas/` | Strict Zod canonical document schema (`canonical-document.schema.ts`) and Postgres custom JSON Schema registry (`schemas.controller.ts`, `schemas.service.ts`, Ajv 2020-12). |
| `src/channels/email/` | Resend inbound email forwarding config/logs (`@Controller('channels/email')`) and Svix-verified webhook (`@Controller('webhooks/resend')`). |
| `src/migrations/run-migrations.ts` | Advisory-locked, checksum-verified migration runner and `ORDERED_MIGRATIONS` manifest. |
| `migrations/*.sql` | Append-only SQL migration files. |

## 3. Database & Migration Invariants

1. **Append-only migrations:** Never modify an already-merged `.sql` file in `migrations/`. Always add a new standalone `.sql` file and append its filename to `ORDERED_MIGRATIONS` in `src/migrations/run-migrations.ts`.
2. **Checksum verification:** `run-migrations.ts` computes SHA-256 over normalized `\n` line endings (self-healing legacy CRLF rows in `schema_migrations`) and fails startup on drift.
3. **Advisory lock:** Concurrent deploys serialize on `ADVISORY_LOCK_KEY = 40928173`.
4. **Migration gating:** Auto-runs when `NODE_ENV=production` or `VERCEL_ENV=production` (unless `RUN_MIGRATIONS=false`); skipped on `VERCEL_ENV=preview` unless `--force`; opt-in on local/staging via `RUN_MIGRATIONS=true` or `--force`.
5. **Parallel task caution:** Avoid running parallel branches that both append to `ORDERED_MIGRATIONS` or heavily edit `src/receipt-uploads/receipt-uploads.service.ts` without rebasing.

## 4. Extraction, Storage & Dedup Conventions

- **Upload limits & IDs:** Max upload size is `15 MiB`. `Idempotency-Key` and upload IDs accept UUID v4 or v5.
- **Multi-page PDFs:** Treated as a single unified upload (`<object_key>.page-N.jpg`); `GET /receipt-uploads/:id/preview?page=N` serves individual pages.
- **Display vs. OCR imagery:** `src/receipt-uploads/receipt-display.ts` (`B-Fast-800`) produces `<object_key>.display.webp` for UI previews (preferred on page 1 with fallback to `.processed.jpg`). Keep display WebP generation strictly decoupled from the OCR JPEG pipeline.
- **Cleanup on delete:** `DELETE /receipt-uploads/:id` must remove the DB row plus the original object, `.display.webp`, and all `.processed.jpg` / page preview keys.
- **Two-tier deduplication:** `src/receipt-uploads/dedup-guard.service.ts` checks exact SHA-256 and perceptual hash (`DEDUP_PHASH_MAX_DISTANCE`, default `6`). Bypass via `POST /receipt-uploads?force=true`; resolve flagged duplicates via `POST /receipt-uploads/:id/resolve-duplicate` (`keep_both` | `discard`).
- **Argentine Tax ID (CUIT) & default categories:** Extraction normalizes vendor Tax IDs (CUIT) and emits zero-config default GL category suggestions with provenance `category_source: 'llm_suggested'` for first-time vendors without overriding explicit user edits or vendor memory rules.

## 5. Security & Tenancy Invariants

- **Tenant isolation:** Every read, update, and delete on tickets, uploads, vendor rules, custom schemas, and email channels must filter by `user_email = $n` derived from `req.user.username` (never trust a client-supplied email).
- **Webhook raw body:** Keep `rawBody: true` in `src/main.ts` so `ResendWebhookController` can verify Svix signatures against the raw bytes.
- **Custom JSON Schema safety:** `assertValidCustomJsonSchema` enforces max 64 KiB payload, max nesting depth 8, max 100 properties, top-level `type: "object"`, and local `#/` `$ref` only. Validation errors flag `review_status: 'needs_review'` without stripping extracted data.
- **Rule precedence:** Custom schema resolution follows `api_key > inbox > tenant > canonical-only`. Vendor rule matching prefers normalized `match_tax_id` over `match_vendor_normalized` and never clobbers explicitly user-edited fields.

## 6. Branching & PR Conventions

- Default production branch is `master`; pre-release integration branch is `staging`.
- Never push directly to `master` or `staging`; open PRs with focused unit tests (`*.spec.ts`) covering happy paths, tenant isolation, and edge cases.
