"use strict";

/**
 * Recompute historical production alignments and production_adjustment_cache
 * using the corrected runtime-health classifier, and report any historical
 * threshold changes linked to false CAUTIOUS outcomes (read-only).
 *
 * Dry-run by default. Pass --execute to persist changes.
 *
 * Examples:
 *   node backend/scripts/recompute-production-alignments.js --workspace-id ws_123
 *   node backend/scripts/recompute-production-alignments.js --all-workspaces
 *   node backend/scripts/recompute-production-alignments.js --all-workspaces --execute --backup ./alignment-backup.json
 */

const fs = require("fs");
const path = require("path");
const { closePool } = require("../src/database");
const {
  listWorkspacesWithProductionData,
  analyzeWorkspaceProductionAlignments,
  recomputeWorkspaceProductionAlignments
} = require("../src/services/productionOutcomeRecalculation");

function readArg(name) {
  const prefix = `--${name}=`;
  const inline = process.argv.find((arg) => arg.startsWith(prefix));
  if (inline) return inline.slice(prefix.length);
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : null;
}

async function main() {
  const workspaceId = readArg("workspace-id");
  const allWorkspaces = process.argv.includes("--all-workspaces");
  const execute = process.argv.includes("--execute");
  const backupPath = readArg("backup");

  if (!workspaceId && !allWorkspaces) {
    throw new Error("Either --workspace-id <id> or --all-workspaces is required");
  }

  const workspaceIds = workspaceId ? [workspaceId] : await listWorkspacesWithProductionData();
  const results = [];
  const backups = [];

  for (const ws of workspaceIds) {
    if (!execute) {
      results.push(await analyzeWorkspaceProductionAlignments(ws));
    } else {
      const res = await recomputeWorkspaceProductionAlignments(ws, {
        actorName: "operator_recompute_production_alignments",
        includeBackup: Boolean(backupPath)
      });
      if (res.backup) {
        backups.push(res.backup);
        delete res.backup;
      }
      results.push(res);
    }
  }

  if (execute && backupPath) {
    const resolved = path.resolve(backupPath);
    fs.writeFileSync(resolved, JSON.stringify({ generated_at: new Date().toISOString(), workspaces: backups }, null, 2));
  }

  console.log(
    JSON.stringify(
      {
        mode: execute ? "execute" : "dry_run",
        workspaces_scanned: workspaceIds.length,
        ...(execute && backupPath ? { backup_path: path.resolve(backupPath) } : {}),
        results
      },
      null,
      2
    )
  );
}

main()
  .catch((error) => {
    console.error(error?.message || error);
    process.exitCode = 1;
  })
  .finally(() => closePool());
