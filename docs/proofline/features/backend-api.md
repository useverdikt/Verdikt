---
paths:
  - backend/src/**
  - shared/**
risk: high
---

# Backend API & Gate Engine

Core Express API, authentication, release lifecycle, signal ingestion, and verdict gate evaluation.

## Sub-features

- `gate-verdict` evaluates release signals and produces certified merge/block verdicts.
- `release-lifecycle` creates, tracks, and audits release records and governance briefs.

## How to get to it (user POV)

- Call HTTP endpoints on `backend/src/server.js` or inspect verdict state via the dashboard or MCP tools.

## Driving it with proofline

Preconditions: Node 22 installed and workspace dependencies installed.

- Run `npm --prefix backend run lint` and `npm --prefix backend test` with Postgres 16 available.

## Gotchas

- Backend tests require `DATABASE_URL` / `TEST_DATABASE_URL` pointing at Postgres 16 and `GEMINI_LIVE_TEST=0`.
