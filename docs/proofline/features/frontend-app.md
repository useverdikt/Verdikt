---
paths:
  - frontend/src/**
risk: medium
dependsOn:
  - backend-api
---

# Frontend Dashboard

React/Vite dashboard for viewing releases, gate status, and calibration history.

## Sub-features

- `dashboard-ui` renders release verdicts, blockers, and audit trails.

## How to get to it (user POV)

- Served by Vite (`npm --prefix frontend run dev`) and deployed via Vercel.

## Driving it with proofline

Preconditions: Node 22 installed and workspace dependencies installed.

- Run `npm --prefix frontend run lint`, `npm --prefix frontend test`, and `VITE_API_BASE=https://api.example.invalid npm --prefix frontend run build`.

## Gotchas

- Production build requires `VITE_API_BASE` to be set.
