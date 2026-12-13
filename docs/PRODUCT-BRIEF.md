# Linewise — Product & Architecture Brief

**Tagline:** Chat-to-Webhook & ERP Document Router — turn WhatsApp snaps, forwarded emails, and PDFs into math-verified line items in seconds.
**Repositories:** [linewise-api](https://github.com/luissimosa199/linewise-api) (API and worker), [linewise-page](https://github.com/luissimosa199/linewise-page) (web app), [local-inference](https://github.com/luissimosa199/local-inference) (optional local model gateway)
**Target stack:** NestJS · TypeScript · Next.js · PostgreSQL / MongoDB · Redis / BullMQ · OpenCV / Sharp

> **Status legend.** This document describes the *target* product. See [Current state](#0-current-state-vs-target) for what exists today.

---

## 0. Current state vs target

Today a shopper can sign in, photograph a receipt, inspect the extracted lines and save the purchase to their own history. The next product should let a bookkeeper receive that same document from a team member, resolve any uncertain amounts and send a verified record to the accounting system without retyping it.

| Area | Today | Target (Linewise) |
|---|---|---|
| Intake | One JPEG, PNG or WebP per authenticated web upload. The old Cencosud HTML import is disabled. | WhatsApp, forwarded email, REST, multi-photo receipts, PDFs and ZIP batches |
| Extraction | A PostgreSQL queue feeds a worker that reads the photo from object storage. The default two passes transcribe the image and structure the text. | Shared image preparation, hybrid PDF routing, tenant-defined schemas and field provenance |
| Review | The Spanish UI previews products and discounts. A completed job can still have missing prices or a missing total. | Spanish and English review with editable fields, visible discrepancies and explicit confirmation |
| Delivery | The user saves a ticket and sees personal history and statistics. | Deliver confirmed documents to signed webhooks, spreadsheets, archives and draft ERP entries with retry and replay |
| Stack | Next.js 16, NestJS 12, JWT, TypeORM, PostgreSQL and an OpenAI-compatible inference provider | Add source and destination adapters, queuing with BullMQ/Redis, an OAuth vault and metering |

### What to validate before expanding intake

The worker handles camera orientation and resizing. It can also crop and rotate sideways receipts when the paper stands out against a dark background and the description column contains more ink than the price column. The benchmark uses a separate pipeline with perspective correction and text orientation detection. Both call the same extractor with different image inputs. A benchmark score therefore cannot establish live upload accuracy.

In the December 7, 2026 local report, Qwen3-VL 4B returned structured results for 17 photos. Line amounts and adjustments matched the extracted total for 12. Five lacked enough amounts to check. Several images show the same purchase. Arithmetic agreement alone cannot establish that the model read the printed prices correctly.

The next milestone is to run the same preparation on real uploads and evaluation fixtures. Compare against hand-checked quantities, unit prices, line totals, discounts and the amount paid. Measure latency and cost per correct document when comparing local and hosted models. A missing total or unexplained difference should send the document to review before delivery.

For example, a receipt showing an ARS 89.110,57 subtotal and discounts of ARS 8.250,00 and ARS 1.260,00 must reconcile to ARS 79.600,57. Reading the discounts as 8,25 and 1,26 should flag the result even when the model returns valid JSON.

---

## 1. Executive Summary & Market Wedge

The audience, pricing and turnaround times below are product hypotheses to test.

Small business owners, field operators, freelancers, and bookkeepers hate logging into heavy accounting software to upload receipts and supplier invoices — they already live in **WhatsApp** and **Email** on their phones. Existing tools split into two flawed extremes:

- **Chat-first consumer apps** ($5–$13/mo) trap extracted data inside their own basic expense UI with weak line-item accuracy and no programmable webhooks.
- **Enterprise OCR APIs** ($49–$500/mo minimums) lack out-of-the-box mobile chat capture and charge steep per-page or per-seat taxes.

**Linewise** bridges that gap as a **phone-native, schema-strict Document-to-Anything Router** ($15–$39/mo flat/credit tiers, unlimited team senders). Users forward a photo, multi-photo album of a long receipt, voice note, or PDF invoice via **WhatsApp**, **Email**, or **REST API**. Linewise rectifies, stitches, extracts, reconciles line-item math, applies learned vendor rules, and pushes clean JSON, spreadsheets, auto-renamed archives, and draft ERP bills to downstream systems.

---

## 2. Core Pipeline Architecture

A decoupled **3-interface plugin architecture** backed by a durable fan-out job queue, so every intake source and delivery sink operates independently with retries and dead-letter protection:

```text
[WhatsApp / Email / REST / Batch ZIP]
                 │
                 ▼
       1. SourceAdapter (normalize to canonical IngestJob + media buffers)
                 │
                 ▼
       2. ExtractionPipeline
           ├─ Multi-Photo Strip Rectifier & Whitespace Seam Stitcher
           ├─ Hybrid Digital/Scanned PDF Router
           ├─ Strict JSON / Per-Tenant Custom Zod Schema Extractor
           ├─ Deterministic Math & Tax Reconciliation
           ├─ Hybrid Vector Vendor Clustering & Damaged-Receipt Gap Recovery
           └─ Perceptual + Metadata Deduplication Guard
                 │
                 ▼
       3. SinkAdapter (parallel fan-out on document.confirmed)
           ├─ HMAC-Signed Webhooks + Replay Inspector
           ├─ Google Sheets Sync (Receipts + Line_Items tabs)
           ├─ Auto-Renaming Cloud Archiver (Google Drive / BYO S3-R2)
           ├─ NetSuite & QuickBooks Online (Draft Bills / Expenses + Attachments)
           └─ Scheduled Excel (.xlsx) & CSV Digests
```

---

## 3. Feature Specifications

### A. Core Extraction & Intelligence Engine
- **Strict JSON & dynamic custom schemas:** typed outputs (`vendor`, `tax_id`, `date`, `currency`, `line_items[]`, `subtotal`, `tax`, `discounts`, `total`, `confidence`); tenants bind custom JSON/Zod schemas per inbox or API key.
- **Multi-photo receipt rectification, ordering & seam stitching:** accepts out-of-order, rotated, or multi-photo captures of long thermal receipts; auto-rotates to upright portrait, perspective-warps the paper strip away from dark backgrounds, orders strips via `ORB`/`SIFT` + 1D normalized cross-correlation, and slices at lowest-energy whitespace gaps between text lines to produce one clean merged archive image, while extracting OCR at native strip resolution.
- **Hybrid digital & scanned PDF extraction:** inspects PDFs per page — extracting layout-preserved `(x, y)` coordinates from born-digital text layers while rendering scanned pages at high DPI into the vision-chunking pipeline, propagating page-1 supplier headers across multi-page tables.
- **Deterministic math & tax reconciliation:** verifies `sum(line_items) + tax - discount == total` and flags mismatched rows with confidence scores rather than silently corrupting downstream ledgers.
- **Hybrid vector vendor clustering & damaged-receipt gap recovery:** stores three signals per confirmed receipt — a visual embedding of the top ~30% header/logo crop, a structural layout/text embedding, and normalized SKU/barcode sets — to identify merchants on torn or faded scans, pull a clean golden template for few-shot imputation, and tag inferred fields with explicit provenance metadata.
- **Per-tenant vendor & category memory:** learns `tax_id` / `vendor_name` → default GL account, tax code, and field overrides whenever a user confirms or edits a document, auto-applying those rules on future uploads.
- **Perceptual & metadata deduplication:** blocks accidental double-forwards using perceptual image hashing combined with a composite `(vendor + date + total)` key.
- **Batch ZIP & multi-invoice PDF splitter:** unpacks `.zip` archives and splits multi-invoice PDFs into discrete `IngestJob` records with streaming progress.

### B. Intake Channels (`SourceAdapters`)
- **WhatsApp capture (MVP via Baileys, swappable to Cloud API):** zero-app phone capture supporting single photos, multi-photo albums, PDFs, and voice notes; replies in ~3–5 seconds with a parsed summary card and interactive `[Confirm]` / `[Edit Category]` actions. Built behind a `WhatsAppProvider` interface for migration from Baileys to the official Meta Cloud API.
- **Inbound email forwarding (`@in.linewise.app`):** unique per-workspace addresses (Postmark/Resend/Mailgun webhook) parsing PDF/image attachments and HTML invoices (e.g. Uber, AWS, SaaS billing emails).
- **Sync & async REST API (`POST /v1/extract`):** multipart, base64, or signed URLs; `?mode=sync` (<4s) and `?mode=async` (`202 Accepted` + `job_id` + callback URL) to avoid ERP timeout limits (e.g. NetSuite's ~45s HTTP window).

### C. Outbound Integrations (`SinkAdapters`)
- **HMAC-signed outbound webhooks & replay inspector:** `HMAC-SHA256` signed JSON, exponential backoff, dead-letter queue, delivery logs, 1-click replay endpoint.
- **1-click Google Sheets sync (`drive.file` scope):** appends confirmed documents to a master `Receipts` tab and a linked `Line_Items` tab, auto-creating headers.
- **Auto-renaming cloud file archiver (Google Drive + BYO S3/R2):** renames `IMG_4821.jpg` → `2026-12-12_VendorName_$42.50.pdf` and files into `YYYY/MM/` folders.
- **Direct accounting & ERP sync (NetSuite & QuickBooks Online):** stages confirmed expenses and vendor bills as drafts with mapped GL/tax codes and attaches the merged receipt image/PDF.
- **Scheduled Excel (`.xlsx`) & CSV digest export:** accountant-ready reports filtered by date range, vendor, or category via scheduled email or API download.

### D. Auth, Billing, Growth & Quality Assurance
- **Multi-provider OAuth 2.0 & credential vault:** Google (`openid`, `email`, `profile`, `drive.file`), Meta, and GitHub login with refresh-token rotation and encrypted storage for third-party integration tokens.
- **API keys, credit metering & billing:** self-serve API keys, monthly document quotas (free 25-doc trial + credit packs), Stripe/LemonSqueezy subscription webhooks.
- **Zero-signup "Receipt-to-JSON" playground:** dropzone on `linewise-page` to test a receipt immediately and inspect the JSON output, math check, and sample webhook payload.
- **Automated extraction eval suite (`npm run eval`):** CI smoke tier (<60s) and full regression harness backed by **CORD v2**, **SROIE**, **WildReceipt**, **FATURA**, **Invoice Extraction Benchmark**, and **Extract Bench**, plus local multi-photo receipt fixtures (see `samples/`).

---

## 4. Phased Delivery Roadmap

### Wave 1: Core engine & prerequisites (autonomous `lws` sandboxes)
1. `wi-01-oauth-scaffolding` — Google, Meta & GitHub OAuth + encrypted credential vault
2. `wi-02-plugin-architecture` — `SourceAdapter`, `ExtractionPipeline`, `SinkAdapter` + durable fan-out queue
3. `wi-03-dynamic-json-schemas` — strict JSON output + per-tenant custom Zod/JSON schema registry
4. `wi-04-chunked-math-reconciliation` — chunked extraction + deterministic subtotal/tax check
5. `wi-05-vendor-category-memory` — per-tenant vendor GL/category rule learning & auto-application
6. `wi-06-deduplication` — perceptual image hash + composite metadata duplicate guard
7. `wi-07-batch-zip-pdf-splitter` — `.zip` and multi-invoice PDF splitter
8. `wi-08-sync-async-rest-api` — `POST /v1/extract` (`?mode=sync` / `?mode=async`)
9. `wi-09-signed-webhooks-replay` — `HMAC-SHA256` webhooks, retries, delivery logs & replay
10. `wi-10-receipt-strip-stitcher` — multi-photo dewarping, auto-ordering & seam stitching
11. `wi-11-hybrid-pdf-extractor` — digital text-layer + high-DPI scanned PDF hybrid router
12. `wi-12-vector-vendor-recovery` — 3-vector merchant clustering & gap imputation
13. `wi-13-extraction-eval-harness` — CI smoke & full benchmark regression (`npm run eval`)

### Wave 2: MVP channels, sinks & launch
- WhatsApp MVP (`Baileys` provider with `Cloud API` swap interface)
- Inbound email forwarding (`@in.linewise.app`)
- Google Sheets sync & auto-renaming Google Drive / S3-R2 archiver (`drive.file` scope)
- NetSuite & QuickBooks Online draft bill/expense sync
- Scheduled `.xlsx` / `.csv` digests
- API key metering, billing & zero-signup playground landing page

### Wave 3: Fast-follow & deferred
- **Wave 3:** Streamable HTTP MCP server (`extract_document`, `query_receipts`), Xero & Odoo sinks, Google Drive / Dropbox folder watchers.
- **Deferred:** Telegram bot, Slack/Discord bots, iOS Shortcut / mobile PWA share target, native n8n/Make/Zapier triggers, Airtable & Notion sync.
