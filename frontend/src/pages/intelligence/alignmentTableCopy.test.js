import { describe, expect, it } from "vitest";
import {
  formatOutcomeDrivers,
  formatPreShipRecommendation,
  resolveAlignmentDisplay
} from "./alignmentTableCopy.js";

describe("formatOutcomeDrivers", () => {
  it("shows breached criteria when outcome rules fired", () => {
    const out = formatOutcomeDrivers({
      outcome_criteria: [{ label: "Error rate > 5%", value: 6.2, outcome: "INCIDENT" }],
      actual_outcome: "INCIDENT",
      signal_deltas: {}
    });
    expect(out.text).toBe("Error rate > 5%: 6.2");
    expect(out.expandable).toBe(true);
  });

  it("describes silent VCS window as no Git incident found rather than healthy production", () => {
    const out = formatOutcomeDrivers({
      outcome_criteria: [],
      actual_outcome: "UNKNOWN",
      signal_deltas: {
        vcs_healthy: { post: 1 },
        vcs_reverts: { post: 0 },
        vcs_hotfixes: { post: 0 },
        vcs_incident_prs: { post: 0 }
      }
    });
    expect(out.text).toBe("No Git incident found — no runtime health telemetry");
    expect(out.text.toLowerCase()).not.toContain("healthy production");
    expect(out.expandable).toBe(true);
  });

  it("shows investigating copy for open labelled PRs", () => {
    const out = formatOutcomeDrivers({
      outcome_criteria: [],
      actual_outcome: "INVESTIGATING",
      signal_deltas: { vcs_investigating_prs: { post: 1 } }
    });
    expect(out.text).toContain("Investigating");
    expect(out.text).toContain("not merged");
  });

  it("shows runtime telemetry copy when valid runtime evidence established HEALTHY", () => {
    const out = formatOutcomeDrivers({
      outcome_criteria: [],
      actual_outcome: "HEALTHY",
      signal_deltas: { accuracy: { post: 91 } }
    });
    expect(out.text).toBe("Runtime telemetry within healthy thresholds");
  });

  it("shows insufficient runtime telemetry when UNKNOWN has no VCS findings", () => {
    const out = formatOutcomeDrivers({
      outcome_criteria: [],
      actual_outcome: "UNKNOWN",
      signal_deltas: { queue_depth: { post: 12 } }
    });
    expect(out.text).toBe("Insufficient runtime telemetry");
  });
});

describe("formatPreShipRecommendation", () => {
  it("uses human labels instead of status vocabulary", () => {
    expect(formatPreShipRecommendation("UNCERTIFIED").label).toBe("Do not ship");
    expect(formatPreShipRecommendation("CERTIFIED_WITH_RISK").label).toBe("Cautious proceed");
    expect(formatPreShipRecommendation("CERTIFIED_WITH_RISK").riskIndicator).toBe(true);
    expect(formatPreShipRecommendation("CERTIFIED").label).toBe("Low risk");
  });

  it("includes frozen release facts in the tooltip", () => {
    const meta = formatPreShipRecommendation("UNCERTIFIED", {
      release_status: "UNCERTIFIED",
      shipped_without_certification: true,
      environment: "prod"
    });
    expect(meta.title).toContain("Release status: UNCERTIFIED");
    expect(meta.title).toContain("Bypassed at merge");
    expect(meta.title).toContain("Environment: prod");
  });
});

describe("resolveAlignmentDisplay", () => {
  it("distinguishes bypass merges from true cautious blocks", () => {
    const bypass = resolveAlignmentDisplay("CAUTIOUS", { shipped_without_certification: true });
    expect(bypass.label).toBe("Bypass · healthy");
    expect(bypass.label).not.toBe("Cautious");

    const cautious = resolveAlignmentDisplay("CAUTIOUS", { shipped_without_certification: false });
    expect(cautious.label).toBe("Cautious");
  });
});
