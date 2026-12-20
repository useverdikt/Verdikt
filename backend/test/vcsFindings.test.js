"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  classifyPullRequest,
  classifyCommitMessage,
  findingsToSignals,
  findingsToScoringSignals,
  deriveInferredOutcome,
  shouldIngestSignals,
  textContainsCommitSha
} = require("../src/services/vcsFindings");

describe("vcsFindings integrity-first", () => {
  const sinceMs = Date.parse("2026-06-18T18:00:00.000Z");
  const untilMs = Date.parse("2026-06-18T20:00:00.000Z");
  const commitSha = "abcdef1234567890abcdef1234567890abcdef12";

  it("records a merged incident-labelled PR without SHA as heuristic", () => {
    const hit = classifyPullRequest(
      {
        number: 172,
        title: "dogfood incident",
        labels: [{ name: "incident" }],
        state: "closed",
        created_at: "2026-06-18T18:30:00.000Z",
        merged_at: "2026-06-18T18:45:00.000Z"
      },
      { sinceMs, untilMs, commitSha, releasePrNumber: 170 }
    );
    assert.equal(hit.bucket, "incident_prs_merged");
    assert.equal(hit.entry.match_kind, "heuristic");
  });

  it("confirms a merged incident PR when the body contains the release SHA", () => {
    const hit = classifyPullRequest(
      {
        number: 172,
        title: "dogfood incident",
        body: `Rollback for ${commitSha}`,
        labels: [{ name: "incident" }],
        state: "closed",
        created_at: "2026-06-18T18:30:00.000Z",
        merged_at: "2026-06-18T18:45:00.000Z"
      },
      { sinceMs, untilMs, commitSha, releasePrNumber: 170 }
    );
    assert.equal(hit.entry.match_kind, "confirmed");
  });

  it("does not treat a bare #PR reference as confirmed attribution", () => {
    const hit = classifyPullRequest(
      {
        number: 172,
        title: "incident follow-up for #170",
        body: "See #170",
        labels: [{ name: "incident" }],
        state: "closed",
        created_at: "2026-06-18T18:30:00.000Z",
        merged_at: "2026-06-18T18:45:00.000Z"
      },
      { sinceMs, untilMs, commitSha, releasePrNumber: 170 }
    );
    assert.equal(hit.entry.match_kind, "heuristic");
  });

  it("confirms a finding that is the release PR itself", () => {
    const hit = classifyPullRequest(
      {
        number: 170,
        title: "dogfood incident",
        labels: [{ name: "incident" }],
        state: "closed",
        created_at: "2026-06-18T18:30:00.000Z",
        merged_at: "2026-06-18T18:45:00.000Z"
      },
      { sinceMs, untilMs, commitSha, releasePrNumber: 170 }
    );
    assert.equal(hit.entry.match_kind, "confirmed");
  });

  it("open incident PR is investigating only", () => {
    const hit = classifyPullRequest(
      {
        number: 172,
        title: "dogfood incident",
        labels: [{ name: "incident" }],
        state: "open",
        created_at: "2026-06-18T18:30:00.000Z",
        merged_at: null
      },
      { sinceMs, untilMs, commitSha }
    );
    assert.equal(hit.bucket, "investigating_prs");
    assert.equal(hit.entry.match_kind, "heuristic");
  });

  it("closed unmerged incident PR is ignored", () => {
    const hit = classifyPullRequest(
      {
        number: 172,
        title: "dogfood incident",
        labels: [{ name: "incident" }],
        state: "closed",
        created_at: "2026-06-18T18:30:00.000Z",
        merged_at: null
      },
      { sinceMs, untilMs }
    );
    assert.equal(hit, null);
  });

  it("PR opened before window is ignored", () => {
    const hit = classifyPullRequest(
      {
        number: 99,
        title: "old",
        labels: [{ name: "incident" }],
        state: "open",
        created_at: "2026-06-18T12:00:00.000Z",
        merged_at: null
      },
      { sinceMs, untilMs }
    );
    assert.equal(hit, null);
  });

  it("hotfix commit without release identity is heuristic", () => {
    const hit = classifyCommitMessage("hotfix: patch auth", "abc1234", commitSha);
    assert.equal(hit.kind, "hotfix");
    assert.equal(hit.match_kind, "heuristic");
  });

  it("confirms a revert that names the release SHA or reverts the release PR", () => {
    const shaHit = classifyCommitMessage(`Revert "ship" ${commitSha.slice(0, 12)}`, "fff1111", commitSha, 170);
    assert.equal(shaHit.match_kind, "confirmed");
    const prHit = classifyCommitMessage("Revert accidental merge\n\nReverts #170", "fff2222", commitSha, 170);
    assert.equal(prHit.match_kind, "confirmed");
    const incidental = classifyCommitMessage("Revert unrelated\n\nSee #170", "fff3333", commitSha, 170);
    assert.equal(incidental.match_kind, "heuristic");
  });

  it("matches an unambiguous SHA prefix of at least 7 characters", () => {
    assert.equal(textContainsCommitSha(`fixed ${commitSha.slice(0, 7)}`, commitSha), true);
    assert.equal(textContainsCommitSha("fixed abc12", commitSha), false);
  });

  it("requires hexadecimal token boundaries for SHA matching", () => {
    assert.equal(textContainsCommitSha(`fixed ${commitSha}`, commitSha), true);
    assert.equal(textContainsCommitSha(`fixed (${commitSha.slice(0, 12)})`, commitSha), true);
    assert.equal(textContainsCommitSha(`fixed a${commitSha}`, commitSha), false);
    assert.equal(textContainsCommitSha(`fixed ${commitSha}f`, commitSha), false);
    assert.equal(textContainsCommitSha(`fixed a${commitSha.slice(0, 7)}`, commitSha), false);
    assert.equal(textContainsCommitSha(`fixed ${commitSha.slice(0, 7)}zz`, commitSha), true);
  });

  it("heuristic findings stay on the window and do not score", () => {
    const findings = {
      revert_commits: [],
      hotfix_commits: [{ sha: "abc", message: "hotfix: patch auth", match_kind: "heuristic" }],
      incident_prs_merged: [{ number: 172, match_kind: "heuristic" }],
      investigating_prs: []
    };
    const recorded = findingsToSignals(findings);
    const scoring = findingsToScoringSignals(findings);
    assert.equal(recorded.vcs_hotfixes, 1);
    assert.equal(recorded.vcs_incident_prs, 1);
    assert.equal(scoring.vcs_hotfixes, 0);
    assert.equal(scoring.vcs_incident_prs, 0);
    assert.equal(deriveInferredOutcome(scoring, true), "NO_INCIDENT_FOUND");
    assert.equal(shouldIngestSignals(scoring, true), false);
  });

  it("investigating-only yields INVESTIGATING outcome not INCIDENT", () => {
    const signals = findingsToScoringSignals({
      revert_commits: [],
      hotfix_commits: [],
      incident_prs_merged: [],
      investigating_prs: [{ number: 1, match_kind: "confirmed" }]
    });
    assert.equal(deriveInferredOutcome(signals, false), "INVESTIGATING");
    assert.equal(shouldIngestSignals(signals, false), true);
  });

  it("clears investigating when a previously scored open PR returns to zero", () => {
    const signals = findingsToScoringSignals({
      revert_commits: [],
      hotfix_commits: [],
      incident_prs_merged: [],
      investigating_prs: []
    });
    assert.equal(shouldIngestSignals(signals, false, { previousInvestigating: 1 }), true);
    assert.equal(shouldIngestSignals(signals, true, { previousInvestigating: 1 }), true);
    assert.equal(shouldIngestSignals(signals, true, { previousInvestigating: 0 }), false);
  });

  it("merged confirmed incident PR yields INCIDENT outcome", () => {
    const signals = findingsToScoringSignals({
      revert_commits: [],
      hotfix_commits: [],
      incident_prs_merged: [{ number: 1, match_kind: "confirmed" }],
      investigating_prs: []
    });
    assert.equal(deriveInferredOutcome(signals, false), "INCIDENT");
  });

  it("closed silent window yields NO_INCIDENT_FOUND and does not ingest health observations", () => {
    const signals = findingsToSignals({
      revert_commits: [],
      hotfix_commits: [],
      incident_prs_merged: [],
      investigating_prs: []
    });
    assert.equal(deriveInferredOutcome(signals, true), "NO_INCIDENT_FOUND");
    assert.equal(shouldIngestSignals(signals, true), false);
  });
});
