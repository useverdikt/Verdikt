# Verdikt verification map

Critical-features-only verification map for the Proofline advisory pilot.

## Baseline preconditions
- Postgres 16 available via `DATABASE_URL` for backend integration tests.

## Driving conventions
- Prefer deterministic checks wired in `proofline.config.json`; attach readback artifacts under `.proofline/scratch/` when proving high-risk runtime behaviour.

## Proof and skip reporting
- Attach observable readbacks via `proofline evidence attach --feature <id> --kind readback --path <artifact>`.

## Feature entry contract
Each feature file declares `paths:`, `risk:`, optional `dependsOn:`, an H1 title, a summary paragraph, and four H2 sections (`Sub-features`, `How to get to it (user POV)`, `Driving it with proofline`, `Gotchas`).

## Features
- [Backend API & Gate Engine](./backend-api.md)
- [Database Migrations](./db-migrations.md)
- [MCP Server](./mcp-server.md)
- [Frontend Dashboard](./frontend-app.md)
