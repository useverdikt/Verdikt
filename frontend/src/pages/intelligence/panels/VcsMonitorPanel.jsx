import React, { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { apiGet } from "../../../lib/apiClient.js";
import { C } from "../theme.js";
import { btnStyle, thStyle, tdStyle } from "../styles.js";
import { Card, Spinner, EmptyState, ErrorState } from "../ui.jsx";
import { panelErrorMessage } from "../panelLoad.js";

const WINDOW_STATUS_META = {
  pending:   { color: "#7a788b", label: "Pending first scan",   icon: "⏳" },
  scanning:  { color: "#f5a623", label: "Actively monitoring",  icon: "⊙" },
  complete:  { color: "#22c87a", label: "Window closed",        icon: "✓" },
  no_vcs:    { color: "#7a788b", label: "No VCS integration",   icon: "—" },
  no_sha:    { color: "#7a788b", label: "No commit SHA",        icon: "—" },
  error:     { color: "#ef4444", label: "Scan error",           icon: "✗" }
};
const INFERRED_OUTCOME_META = {
  NO_INCIDENT_FOUND: { color: "#7a788b", icon: "✓", label: "No Git incident found" },
  HEALTHY:           { color: "#7a788b", icon: "✓", label: "No Git incident found" },
  DEGRADED:          { color: "#f5a623", icon: "⚠", label: "DEGRADED" },
  INCIDENT:          { color: "#ef4444", icon: "✗", label: "INCIDENT" },
  INVESTIGATING:     { color: "#a78bfa", icon: "◎", label: "INVESTIGATING" },
  UNKNOWN:           { color: "#7a788b", icon: "?", label: "UNKNOWN" }
};

export function VcsMonitorPanel({ wsId }) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    let active = true;
    try {
      const result = await apiGet(`/api/workspaces/${wsId}/vcs-monitor`);
      if (active) setData(result);
    } catch (err) {
      if (active) { setData(null); setError(panelErrorMessage(err, "Could not load VCS monitor data.")); }
    } finally {
      if (active) setLoading(false);
    }
    return () => { active = false; };
  }, [wsId]);

  useEffect(() => { load(); }, [load]);

  const byStatus   = data?.by_status ?? {};
  const byOutcome  = data?.by_outcome ?? {};
  const windows    = data?.windows ?? [];
  const active     = (byStatus.pending ?? 0) + (byStatus.scanning ?? 0);

  return (
    <Card
      title="VCS Production Monitor"
      eyebrow="AUTOMATIC INFERENCE · ZERO USER ACTION"
      action={
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          {active > 0 && (
            <span style={{ fontSize: 11, color: C.amber, fontFamily: C.mono, letterSpacing: "0.04em" }}>
              ⊙ {active} window{active !== 1 ? "s" : ""} active
            </span>
          )}
          <button onClick={load} disabled={loading} style={btnStyle(C.accent)}>
            {loading ? "Loading…" : "Refresh"}
          </button>
        </div>
      }
    >
      {/* How it works banner */}
      <div style={{ marginBottom: 10, fontSize: 12 }}>
        <Link
          to="/intelligence/alignment"
          style={{ fontFamily: C.mono, fontWeight: 600, color: C.accentL, textDecoration: "none" }}
        >
          View production alignment table →
        </Link>
      </div>
      <div style={{ marginBottom: 16, padding: "10px 14px", borderRadius: 8, background: C.raise, border: `1px solid ${C.border}`, fontSize: 12, color: C.muted, lineHeight: 1.6 }}>
        <strong style={{ color: C.text }}>How this works:</strong> After each prod merge, Verdikt opens a 2-hour window on your connected repo.
        <strong style={{ color: C.text }}> Confirmed</strong> Git signals require the release commit SHA in the finding text, or a matching release PR relationship (the finding is the release PR, or the text <code>Reverts #N</code> for that PR).
        Heuristic regex or label matches stay on the window and are not scored.
        Open confirmed labelled PRs are <strong style={{ color: C.text }}>investigating</strong> only — they do not trigger MISS on their own.
        A window with <strong style={{ color: C.text }}>no Git incident found</strong> does not classify production as <code>HEALTHY</code> without runtime telemetry.
      </div>

      {loading && !data ? <Spinner /> : error ? (
        <ErrorState msg={error} onRetry={load} />
      ) : windows.length === 0 ? (
        <EmptyState msg="No monitoring windows yet. Windows open automatically on each new certified verdict." />
      ) : (
        <>
          {/* Summary stats */}
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(100px, 1fr))", gap: 8, marginBottom: 16 }}>
            {[
              { label: "Total monitored", value: data.total, color: C.text },
              { label: "No Git incident found", value: (byOutcome.NO_INCIDENT_FOUND ?? 0) + (byOutcome.HEALTHY ?? 0), color: C.muted },
              { label: "Degraded (hotfix)", value: byOutcome.DEGRADED ?? 0, color: C.amber },
              { label: "Investigating (open PR)", value: byOutcome.INVESTIGATING ?? 0, color: "#a78bfa" },
              { label: "Incident (revert / merged)", value: byOutcome.INCIDENT ?? 0, color: C.red },
              { label: "Active windows", value: active, color: C.amber }
            ].map(({ label, value, color }) => (
              <div key={label} style={{ background: C.raise, border: `1px solid ${C.border}`, borderRadius: 8, padding: "10px 12px" }}>
                <div style={{ fontSize: 20, fontWeight: 800, color, fontFamily: C.mono, lineHeight: 1 }}>{value}</div>
                <div style={{ fontSize: 9, color: C.dim, marginTop: 4, letterSpacing: "0.04em", textTransform: "uppercase", lineHeight: 1.4 }}>{label}</div>
              </div>
            ))}
          </div>

          {/* Per-release window table */}
          <div style={{ overflowX: "auto" }}>
            <table style={{ width: "100%", borderCollapse: "collapse" }}>
              <thead>
                <tr>
                  {["Release", "Status", "Inferred outcome", "VCS signals", "Window closes"].map(h => (
                    <th key={h} style={thStyle}>{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {windows.map((w) => {
                  const sm = WINDOW_STATUS_META[w.status] || WINDOW_STATUS_META.pending;
                  const om = w.inferred_outcome ? (INFERRED_OUTCOME_META[w.inferred_outcome] || INFERRED_OUTCOME_META.UNKNOWN) : null;
                  const sigs = w.inferred_signals || {};
                  const windowEndDate = w.monitoring_end ? new Date(w.monitoring_end) : null;
                  const isPast = windowEndDate && windowEndDate < new Date();
                  return (
                    <tr key={w.release_id}>
                      <td style={tdStyle}>
                        <code style={{ fontSize: 11, fontFamily: C.mono }}>{w.version || w.release_id?.slice(0, 8) || "—"}</code>
                      </td>
                      <td style={tdStyle}>
                        <span style={{ color: sm.color, fontSize: 12, fontFamily: C.mono }}>
                          {sm.icon} {sm.label}
                        </span>
                      </td>
                      <td style={tdStyle}>
                        {om ? (
                          <span style={{ color: om.color, fontWeight: 700, fontSize: 12, fontFamily: C.mono }}>
                            {om.icon} {om.label || w.inferred_outcome}
                          </span>
                        ) : (
                          <span style={{ color: C.dim, fontSize: 11 }}>—</span>
                        )}
                      </td>
                      <td style={tdStyle}>
                        <div style={{ display: "flex", gap: 5, flexWrap: "wrap" }}>
                          {Object.entries(sigs).filter(([k, v]) => typeof v === "number" && v > 0 && k !== "vcs_healthy").map(([k, v]) => {
                            const signalColor =
                              k === "vcs_reverts" || k === "vcs_incident_prs"
                                ? C.red
                                : k === "vcs_investigating_prs"
                                  ? "#a78bfa"
                                  : C.amber;
                            return (
                              <span key={k} style={{ fontSize: 10, fontFamily: C.mono, color: signalColor, background: signalColor + "15", border: `1px solid ${signalColor}30`, borderRadius: 4, padding: "1px 6px" }}>
                                {k.replace("vcs_", "")}={v}
                              </span>
                            );
                          })}
                          {(sigs.vcs_healthy === 1 || (w.status === "complete" && Object.entries(sigs).every(([k, v]) => k === "vcs_healthy" || !v))) && (
                            <span style={{ fontSize: 10, color: C.dim, fontFamily: C.mono }}>no Git incident found</span>
                          )}
                          {Object.keys(sigs).length === 0 && <span style={{ color: C.dim, fontSize: 11 }}>not yet scanned</span>}
                        </div>
                      </td>
                      <td style={tdStyle}>
                        <span style={{ fontSize: 11, color: isPast ? C.dim : C.amber, fontFamily: C.mono }}>
                          {windowEndDate ? windowEndDate.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "—"}
                          {isPast ? " (closed)" : ""}
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </>
      )}
    </Card>
  );
}