---
paths:
  - backend/migrations/**
  - supabase/migrations/**
risk: high
---

# Database Migrations

PostgreSQL and Supabase schema migrations that must remain in parity across environments.

## Sub-features

- `migration-parity` ensures backend and Supabase migration tracks stay aligned.

## How to get to it (user POV)

- Schema changes apply during backend startup or Supabase deployment.

## Driving it with proofline

Preconditions: Node 22 installed and workspace dependencies installed.

- Run `node scripts/check-migration-parity.js`.

## Gotchas

- Adding a migration to only one track breaks deployment parity.
