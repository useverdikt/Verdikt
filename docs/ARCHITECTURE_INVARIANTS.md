# Architecture and invariants

This is the short operating contract for Verdikt. Detailed API and deployment instructions live in `backend/README.md`; this file records the boundaries and rules that should not be weakened accidentally.

## System boundaries

- `frontend/` is the React/Vite browser application. It calls the HTTP API and does not own certification decisions. Live release, override, share, certification-record, expanded detail, and verdicted list-row signal dots must display `release.status` and persisted `failed_signals`. COLLECTING rows still preview received values against current sliders. Browser `calcVerdict` / `evaluateSignal` are demo or what-if simulation only.
- `backend/src/routes/` handles HTTP parsing, authentication, authorization, and response mapping.
- `backend/src/services/` owns release, signal, verdict, gate, audit, integration, and notification behavior.
- `backend/src/database/` is the PostgreSQL access layer. PostgreSQL is the source of truth.
- `backend/src/jobs/` contains bounded background sweeps. Production API replicas do not run these by default; dedicated workers do.
- `shared/` contains signal-domain constants used by both frontend and backend.
- `mcp/` is an API client for agent runtimes; it must not duplicate verdict logic.
- High-risk route bodies are parsed through shared Zod schemas after authentication/authorization and before service or database work. Validation errors use the canonical API error envelope and expose field paths/codes, never submitted values.

## Certification flow

1. A release is opened against a stable identity, normally a commit SHA.
2. Signals are ingested idempotently and validated against workspace definitions.
3. The backend computes the verdict and freezes certification evidence.
4. Gate APIs translate that state to `collecting`, `merge`, `self_heal`, `escalate`, `recover_certification`, or `revoked`.
5. Overrides require a human session, justification, and an audit record. Revocation is the same human-only path and does not rewrite frozen snapshots.
6. Production outcomes can calibrate future thresholds, but auto-application remains explicit policy.

## Security and tenancy

- Every protected route must resolve both caller identity and workspace/release access. Database RLS is defense in depth; service credentials do not replace application authorization.
- Human control-plane mutations require the secure cookie session plus CSRF protection. Agent access keys are limited to explicitly audited agent operations. CSRF is a triple match: `X-CSRF-Token`, the readable CSRF cookie, and the `csrf` claim on the session JWT, compared timing-safe. Login always runs a bcrypt compare (dummy hash when the email is unknown) so missing accounts are not faster than real ones.
- `GITHUB_WEBHOOK_SECRET` is an **app-level** trust boundary for `POST /api/hooks/github`. A GitHub App has one webhook URL and one signing secret for all installations; tenant isolation happens after verify via repo→workspace mapping. A compromised secret can forge `pull_request` events for any connected repo until rotation. Per-workspace HMAC secrets apply to CI/eval ingest (`/integrations/ci`, `/integrations/evals`) only.
- Postgres TLS validates server certificates when SSL is enabled. `DATABASE_SSL_REJECT_UNAUTHORIZED=0` is a non-production emergency only; production-like startup refuses it. Supabase hosts use the bundled official Root 2021 CA. Other providers must set `DATABASE_SSL_CA` (or `DATABASE_SSL_CA_FILE`). `sslmode` is stripped from `DATABASE_URL` so node-postgres cannot discard the `ssl` object.
- `INTERNAL_WORKSPACE_VIEWER_EMAILS` is a local/test convenience only and must be empty in production-like environments.
- `JWT_SECRET`, `CERT_SIGNING_KEY`, and webhook secrets are separate trust domains. Certification signatures must never be derived from the login secret.
- Integration and VCS credentials are encrypted at rest with AES-256-GCM through `ENCRYPTION_MASTER_KEY`.
- VCS monitoring may infer healthy production evidence only after every required provider read succeeds. Authentication/configuration failures are terminal `error` states; retryable provider failures remain `scanning`. Neither failure mode may emit production observations.

## Data, concurrency, and background work

- Signal ingestion is idempotent. Retries must not create duplicate evidence, append audits, or re-evaluate verdicts. Every push boundary, including signed CI/eval webhooks, checks duplicate replay before rejecting a verdict-locked release.
- Push-based manual, API, CI, and mapped-integration signals share `ingestReleaseSignals` for validation-aware persistence, idempotency race handling, and verdict evaluation. Routes retain authentication, release-lock errors, and response decoration. Pull/CSV replacement flows remain separate because they intentionally replace a source snapshot. A supplied `commit_sha` is an integrity boundary for ingest resolution and GitHub merge promotion: do not fall back to another release on the same PR/version, and do not promote every release for that PR.
- Terminal verdict intelligence persists exact `failed_signals` and `threshold_failed_signals` arrays. Gate reads reuse threshold failures only with frozen snapshot evidence; live UNCERTIFIED gates recalculate so post-verdict threshold changes retain existing semantics. Legacy snapshots without the field also fall back safely. Assistive LLM enrichment may update summary/recommended_actions only when `ifVerdictGeneratedAt` still matches the stored verdict `generated_at`; a newer verdict wins and the stale garnish is dropped.
- Audit rows are append-only and serialized per workspace with a PostgreSQL advisory transaction lock. `verifyAuditIntegrity` is read-only and shares `@useverdikt/shared/auditChain` with audit exports and offline `verdikt-verify chain`. Verification supports both runtime Node `JSON.stringify` hashes (used by all new writes) and historical migration-028 PostgreSQL `json_build_object(...)::text` hashes (derived at verify time, rejected if a SQL-only hash appears after a Node-era row), and models each workspace as a hash DAG with explicit `hashes_valid`, `dag_valid`, `linear_chain`, and `valid` fields (duplicate `row_hash`, missing hashes, and unresolved pointers fail closed). Scheduled monitoring (`auditIntegrityCheck.js` / `npm run audit:verify`) keeps a separate read-only baseline of known historical pre-lock forks so any new or altered fork still fails monitoring and emails `OPS_NOTIFY_EMAIL` when Resend is configured. See `docs/PITR_AUDIT_INTEGRITY_DRILL.md`.
- Repeated gate polls coalesce only when the recorded result, release, actor, and agent session are unchanged. The first result, every changed result, and an unchanged five-minute heartbeat append hash-chained audit rows; compare-and-append runs under the workspace audit lock.
- Expanded frontend release detail is owned by the workspace-scoped TanStack `releaseDetail` query. The local release list may keep summary/display projections but must not become a second store for intelligence, certification, or delta detail.
- Cross-replica release events use PostgreSQL `LISTEN/NOTIFY`; in-process events are insufficient for production coordination.
- Multi-replica rate limits require Redis. Set `API_REPLICA_COUNT` or `REQUIRE_DISTRIBUTED_RATE_LIMITS=1` so startup fails closed when `REDIS_URL` is absent. After boot, Redis errors in that mode deny the request instead of falling back to per-process memory.
- Sweeps query only actionable rows, use deterministic ordering, and process bounded batches. A failure for one release must not stop the remainder of the batch.
- Expired collection-window work uses short PostgreSQL transactions to acquire durable, owner-scoped leases before evaluation. Never hold the claim transaction open during verdict work; failed workers recover through lease expiry. Roll out `observe` before `enforce`.
- VCS monitoring sweeps acquire durable, owner-scoped leases in short transactions before any provider reads or evidence ingestion. Provider I/O runs after commit; successful scans release their lease, and unexpected failures retain it until expiry for crash-safe recovery.
- Escalation SLA sweeps lease overdue requests before side effects. The first breach transition and its audit append are atomic; reminder timestamps require the active claim owner so worker replicas cannot concurrently notify the same escalation.
- Certification-snapshot retry completion, rescheduling, and exhaustion require the active lease owner. A newer snapshot enqueue clears any older claim before replacing queued evidence. Startup backfills use a separate owner-scoped lease so replicas cannot reconstruct the same missing snapshot concurrently.
- External delivery intent is inserted into `outbound_effect_outbox` in the same transaction as the terminal verdict, human override, or human revoke. Each release event records only effects executed by its legacy path (or the primary worker after cutover) and uses a stable idempotency key. Default `OUTBOX_MODE` remains `shadow`; do not set production to `primary` until the 7–14 day readiness window passes.
- Authoritative Slack, release-callback, and outbound-webhook JSON deliveries use the shared bounded HTTP helper and make exactly one network attempt. Do not add automatic POST retries without a receiver-supported idempotency contract.
- Shadow outbox workers use owner-scoped leases, bounded retries, and dead letters. Shadow processing may compare database evidence but must never perform network delivery. When `OUTBOX_MODE=primary`, the same leased worker performs delivery and legacy post-verdict/override network sends are skipped to avoid double-send.
- Outbox delivery ownership cannot advance from shadow on worker liveness alone. A 7–14 day workspace-scoped readiness window must have a meaningful eligible sample, zero mismatches/dead letters/stale backlog/failed legacy deliveries, at least 99% legacy observation coverage, and p95 comparison latency below five minutes. Payload equality never converts a non-2xx or failed legacy delivery into a match. Aggregate readiness reads never expose payloads or destinations.
- Human sessions may export the workspace audit chain (`GET /api/workspaces/:id/audit/export`) including `prev_hash` / `row_hash`. Paginated `/audit` remains hash-free. Writes still go only through `writeAudit`.

## Database changes

- Every schema change must have matching migrations in `backend/migrations/postgres/` and `supabase/migrations/`.
- API and worker startup serialize migration discovery and execution with the same PostgreSQL transaction-scoped advisory lock. All pending files run in that transaction so transaction-pooling proxies pin every migration query to the lock-owning backend; commit or rollback releases the lock automatically.
- Migrations are forward-only, ordered, and transactional where PostgreSQL permits.
- Run `npm run check:migrations` before merge.

## Release safety

- A successful CI run is necessary but not sufficient: protected release PRs also pass the Verdikt gate.
- A gate request containing `commit_sha` may resolve only that commit (full or matching 7+ character prefix). It must never fall back to another release for the same PR, ref, or version; CI and MCP clients fail closed when the returned SHA differs.
- Certification snapshots and signatures are immutable evidence. HMAC v2 (`CERT_SIGNING_KEY`) is the default; HMAC v1 (`JWT_SECRET`) remains read-only verifiable. When `CERT_ED25519_PRIVATE_KEY` is set, new records use Ed25519 plus a frozen snapshot bundle and `engine_version`. HMAC chips and `/cert/verify` confirm Verdikt's stored record — they are not third-party signatures. Ed25519 keys are published at `/api/public/cert-keys`.
- Public certification records are opt-in per workspace and must expose only the fields allowed by workspace policy. Slug/version URLs are convenience; `/cert/id/:releaseId` is the immutable permalink.
- Human revocation sets `CERTIFICATION_REVOKED`, blocks the gate (`action: revoked`), and appends a hash-chained audit event. Frozen `certification_snapshots` are not updated.
