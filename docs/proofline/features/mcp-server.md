---
paths:
  - mcp/src/**
risk: medium
dependsOn:
  - backend-api
---

# MCP Server

The `@useverdikt/mcp` server exposing release certification tools to coding agents.

## Sub-features

- `mcp-tools` maps MCP tool calls to backend release and gate APIs.

## How to get to it (user POV)

- Connected via stdio MCP client (`npm --prefix mcp start`).

## Driving it with proofline

Preconditions: Node 22 installed and workspace dependencies installed.

- Run `npm --prefix mcp test`.

## Gotchas

- Depends on `backend-api` response shapes; backend changes can break MCP clients.
