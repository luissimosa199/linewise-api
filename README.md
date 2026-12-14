# Linewise API and receipt worker

Linewise aims to turn documents received by chat, email or API into verified line items that teams can send to accounting systems. Today, the [web app](https://github.com/luissimosa199/linewise-page) uses this NestJS 12 API to upload one receipt photo, preview extracted data and save a ticket in the signed-in user's history.

## From a photo to a ticket

1. On `/scan`, the browser prepares an image up to 4 MiB. The Next.js proxy reads the HttpOnly `token` cookie and passes a bearer JWT to the API.
2. The [upload service](src/receipt-uploads/receipt-uploads.service.ts) records ownership in PostgreSQL and writes the original upload to a private S3-compatible bucket. The job moves from `uploading` to `awaiting_parser`.
3. A [separate worker](src/receipt-uploads/receipt-inference.worker.ts) claims the job, sets `processing`, downloads the image, and runs extraction. In the default two-pass mode it first transcribes the receipt, then structures that text. It writes `tickets`, `items` and `adjustments` to `receipt_uploads.parse_result`. Terminal failures have status `failed`.
4. **`saved` means a preview exists.** Check the quantities, prices, discounts and final total before calling the save endpoint. The service can accept incomplete results and substitute zero for missing line amounts. A successful save links the upload to a `ticket_id`. Repeating the save returns the linked ticket.

## HTTP API

Register with `POST /auth/register` using a name, email and password of at least six characters. Send email and password to `POST /auth/login` to obtain `access_token`. Use `Authorization: Bearer <access_token>` for every route below. Passport derives the account identity from the JWT.

| Request | Behavior |
| --- | --- |
| `GET /profile` | Return the authenticated identity. |
| `POST /receipt-uploads` | Send multipart field `photo` (JPEG, PNG or WebP, up to 8 MiB) and a UUID v4 in `Idempotency-Key`. Reuse the key only for an identical retry by the same account. |
| `GET /receipt-uploads` | Return the newest 100 unfiled jobs belonging to this account, excluding incomplete transfers. Each entry uses the same shape as the status endpoint. |
| `GET /receipt-uploads/:id` | Poll the owner's job for status, parsed data, error and linked ticket ID. |
| `GET /receipt-uploads/:id/original` | Return the original JPEG, PNG or WebP for the owner of a completed upload. |
| `GET /receipt-uploads/:id/preview` | Return the processed JPEG for the owner of a completed upload. A missing preview, pending upload or different owner returns 404. |
| `POST /receipt-uploads/:id/save` | Add the parsed receipt to the owner's ticket history. |
| `GET /tickets?page=1&limit=10` | List the user's tickets. |
| `GET /tickets/:id`, `DELETE /tickets/:id` | Retrieve or remove one owned ticket. |
| `GET /items?term=coffee` | Search the user's line items. |
| `GET /stats/mainStats`, `GET /stats/:stat` | Read account statistics. |

The [legacy guard](src/global/guards/deprecated.guard.ts) returns HTTP 410 for the old HTML intake routes `GET /fetch-html`, `POST /tickets` and `POST /tickets/save`.

## Run locally

Use Node.js 24.22.3 from [`.nvmrc`](.nvmrc). With nvm-windows, run `nvm install 24.22.3` and `nvm use 24.22.3`. Configure the API and worker in their environment or an untracked `.env.local`. Both processes need the same development database and bucket.

| Component | Configuration |
| --- | --- |
| API | `PG_HOST`, `PG_PORT`, `PG_USERNAME`, `PG_PASSWORD`, `PG_DATABASE` and JWT signing key `SECRET`. `PORT` defaults to 3001. |
| API and worker | `AWS_ENDPOINT_URL_S3`, `AWS_REGION`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`. Set `RECEIPT_BUCKET` on the API to override `uploads`. |
| Worker | `RECEIPT_WORKER_DATABASE_URL` and `RECEIPT_INFERENCE_API_KEY`. See provider settings below. |
| Web app | Set `NEXT_PUBLIC_LINEWISE_APP_URL` to the API origin, typically `http://localhost:3001`. |

Start with a PostgreSQL development branch containing the application's base tables. TypeORM schema synchronization is disabled. Apply the receipt migrations in order before starting the API. Existing uploads without an owner remain inaccessible through the authenticated endpoints.

1. [Upload jobs](migrations/receipt_uploads.sql)
2. [Inference queue](migrations/receipt_inference.sql)
3. [Ticket linkage](migrations/receipt_ticket_link.sql)
4. [Account ownership](migrations/receipt_user_email.sql)

```sh
npm ci
npm run build
npm run start
```

In another terminal, run `npm run receipts:worker`. Rebuild after changing the worker because the command runs compiled JavaScript from `dist/`. The [Vercel container](Dockerfile.vercel) starts only the HTTP API.

**Deployment detail.** The [storage client](src/receipt-uploads/receipt-storage.ts) reads `RECEIPT_AWS_ACCESS_KEY_ID` and `RECEIPT_AWS_SECRET_ACCESS_KEY` first, then falls back to the standard AWS variables. Set both receipt-specific variables in Vercel when the container omits the standard credentials.

### Choose an inference provider

The [provider](src/receipt-uploads/inference-provider.ts) sends OpenAI-compatible Chat Completions requests. For local inference, run Ollama and the [local gateway](https://github.com/luissimosa199/local-inference), then set `RECEIPT_INFERENCE_API_KEY` to the gateway's `INFERENCE_API_KEY`. The default base URL is `http://127.0.0.1:8765/v1` and the default model alias is `qwen-vision`.

To evaluate a hosted provider, set `RECEIPT_INFERENCE_BASE_URL` to its HTTPS API base, supply its key and choose a vision model with `RECEIPT_INFERENCE_OCR_MODEL`. In `two-pass` mode, `RECEIPT_INFERENCE_STRUCTURING_MODEL` defaults to the OCR model. Set `RECEIPT_INFERENCE_MODE=single-pass` for direct image-to-JSON extraction. `RECEIPT_INFERENCE_TIMEOUT_MS` controls the request timeout.

## Verify extraction quality

```sh
npm test
npm run test:geometry
npm run build
npm run receipts:benchmark -- ../samples --output results/receipt-report.html
```

Point the benchmark at a local photo directory. Compare providers with `--base-url`, `--ocr-model`, `--structuring-model` and `--mode`. The report includes image stages, two-pass OCR text, structured results, arithmetic checks, latency and token usage when available. Cached results live in `results/inference-cache/`.

| Path | Image preparation |
| --- | --- |
| [Worker](src/receipt-uploads/document-image.ts) | Applies camera orientation and contrast filtering. It uses detected paper corners for perspective correction and the denser description column to infer reading direction. Nearly horizontal receipts on dark backgrounds use a simpler crop. |
| [Benchmark](scripts/receipt-benchmark/receipt-report.mjs) | Shares paper detection and perspective correction with the worker. It uses Tesseract for orientation and estimates paper brightness across the page. |

The worker stores the processed JPEG beside the original under `<object_key>.processed.jpg` in the same private bucket. It reduces previews above 4 MiB for the web proxy. The original stays intact. Include both objects in any retention or deletion policy. If the preview is missing, the scan page keeps the selected photo visible. Existing uploads do not need a database migration.

Both paths use the [same extractor](src/receipt-uploads/receipt-extractor.ts). The December 7 local Qwen3-VL 4B report produced structured output for 17 photos. In 12 cases the line amounts and adjustments matched the total. Five lacked enough amounts to check. This historical result measures internal arithmetic consistency on those photos. Measuring field accuracy requires independently verified expected values.

## Where Linewise is headed

The goal is to let a team forward a receipt or invoice once, resolve ambiguous fields and deliver confirmed data to several destinations. For example, a bookkeeper could review an uncertain discount, send a draft bill to accounting and archive the original with a link back to the transaction.

- **Extraction and review.** Share image preparation between live jobs and evaluations. Compare accuracy, latency and cost on labeled examples. Flag missing or inconsistent totals for correction. Add multi-photo stitching, per-page digital and scanned PDF handling, and vendor-assisted recovery with provenance and confidence for inferred fields.
- **Document routing.** Introduce tenant-specific schemas, duplicate detection, `POST /v1/extract`, signed webhooks and delivery replay. Confirmation would trigger delivery to configured destinations.
- **Channels and integrations.** Add WhatsApp and email intake, spreadsheets, archives and draft accounting entries. The [product brief](docs/PRODUCT-BRIEF.md) describes the proposed architecture, delivery waves and longer-term integrations.
