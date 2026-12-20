import React, { useEffect, useState } from "react";
import { apiFetchInit, resolveApiOrigin } from "../settingsClient.js";
import { messageFromApiBody } from "../../../lib/apiErrorCopy.js";
import { summarizeAuditIntegrity } from "../../../lib/auditIntegrityDisplay.js";

export default function GovernancePanel({ section, wsId, toast }) {
  const [webhookUrl, setWebhookUrl] = useState("");
  const [webhookSecret, setWebhookSecret] = useState("");
  const [webhookEvents, setWebhookEvents] = useState("CERTIFIED,UNCERTIFIED,CERTIFIED_WITH_OVERRIDE");
  const [webhookSaved, setWebhookSaved] = useState(false);
  const [webhookSaving, setWebhookSaving] = useState(false);

  const [gateMode, setGateMode] = useState("default");
  const [evidenceIndependenceMode, setEvidenceIndependenceMode] = useState("off");
  const [riskAdaptiveMode, setRiskAdaptiveMode] = useState("off");
  const [escalationEmail, setEscalationEmail] = useState("");
  const [escalationSlaHours, setEscalationSlaHours] = useState(24);
  const [policySaving, setPolicySaving] = useState(false);

  const [integrityResult, setIntegrityResult] = useState(null);
  const [integrityLoading, setIntegrityLoading] = useState(false);

  const apiBase = resolveApiOrigin();

  useEffect(() => {
    if (section !== "governance" || !wsId) return;
    fetch(`${apiBase}/api/workspaces/${wsId}/policies`, apiFetchInit())
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        const p = data?.policies;
        if (!p) return;
        setGateMode(p.gate_mode === "strict" ? "strict" : "default");
        setEvidenceIndependenceMode(
          p.evidence_independence_mode === "require_independent_verifier" ||
            p.evidence_independence_mode === "require_external_source"
            ? p.evidence_independence_mode
            : "off"
        );
        setRiskAdaptiveMode(
          p.risk_adaptive_signals_mode === "advisory" || p.risk_adaptive_signals_mode === "enforce"
            ? p.risk_adaptive_signals_mode
            : "off"
        );
        setEscalationEmail(p.escalation_notify_email || "");
        setEscalationSlaHours(Number(p.escalation_sla_hours) || 24);
      })
      .catch(() => {});
    fetch(`${apiBase}/api/workspaces/${wsId}/outbound-webhook`, apiFetchInit())
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (data) {
          setWebhookUrl(data.url || "");
          setWebhookEvents(data.events || "CERTIFIED,UNCERTIFIED,CERTIFIED_WITH_OVERRIDE");
          setWebhookSaved(true);
        }
      })
      .catch(() => {});
  }, [section, wsId, apiBase]);

  async function saveWebhook() {
    if (!wsId || !webhookUrl) return;
    setWebhookSaving(true);
    try {
      const res = await fetch(
        `${apiBase}/api/workspaces/${wsId}/outbound-webhook`,
        apiFetchInit({
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ url: webhookUrl, secret: webhookSecret || undefined, events: webhookEvents })
        })
      );
      if (res.ok) {
        setWebhookSaved(true);
        toast("Outbound webhook saved");
      } else {
        const e = await res.json();
        toast(messageFromApiBody(e, "Save failed"));
      }
    } catch {
      toast("Network error");
    } finally {
      setWebhookSaving(false);
    }
  }

  async function deleteWebhook() {
    if (!wsId) return;
    try {
      await fetch(`${apiBase}/api/workspaces/${wsId}/outbound-webhook`, apiFetchInit({ method: "DELETE" }));
      setWebhookUrl("");
      setWebhookSecret("");
      setWebhookSaved(false);
      toast("Outbound webhook removed");
    } catch {
      toast("Network error");
    }
  }

  async function saveAgentPolicies() {
    if (!wsId) return;
    setPolicySaving(true);
    try {
      const res = await fetch(
        `${apiBase}/api/workspaces/${wsId}/policies`,
        apiFetchInit({
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            gate_mode: gateMode,
            evidence_independence_mode: evidenceIndependenceMode,
            risk_adaptive_signals_mode: riskAdaptiveMode,
            escalation_notify_email: escalationEmail.trim() || null,
            escalation_sla_hours: Number(escalationSlaHours) || 24
          })
        })
      );
      if (res.ok) toast("Agent gate & escalation settings saved");
      else {
        const e = await res.json();
        toast(messageFromApiBody(e, "Save failed"));
      }
    } catch {
      toast("Network error");
    } finally {
      setPolicySaving(false);
    }
  }

  async function runIntegrityCheck() {
    if (!wsId) return;
    setIntegrityLoading(true);
    setIntegrityResult(null);
    try {
      const res = await fetch(`${apiBase}/api/workspaces/${wsId}/audit/integrity`, apiFetchInit());
      if (res.ok) setIntegrityResult(await res.json());
      else setIntegrityResult({ error: "Check failed" });
    } catch {
      setIntegrityResult({ error: "Network error" });
    } finally {
      setIntegrityLoading(false);
    }
  }

  const CELL = { borderBottom: "1px solid var(--border)", padding: "9px 12px", fontSize: 12.5, color: "var(--mid)" };
  const HEAD = {
    ...CELL,
    color: "var(--dim)",
    fontSize: 11,
    fontFamily: "var(--mono)",
    fontWeight: 600,
    letterSpacing: "0.06em",
    paddingTop: 6,
    paddingBottom: 6,
    background: "rgba(255,255,255,0.015)"
  };

  return (
    <div className={`section${section === "governance" ? " active" : ""}`} id="panel-governance">
      <div className="section-header">
        <div className="section-eyebrow">Trust &amp; Integrity</div>
        <h1 className="section-h1">Governance</h1>
        <p className="section-desc">
          Cryptographic signing, baseline hardening, outbound verdict delivery, and audit integrity enforcement. These settings define the trust boundary of every certification Verdikt issues.
        </p>
      </div>

      <div className="sblock">
        <div className="sblock-head">
          <div>
            <div className="sblock-title">
              Outbound verdict webhook
              {webhookSaved && (
                <span
                  style={{
                    marginLeft: 8,
                    fontSize: 10,
                    fontFamily: "var(--mono)",
                    color: "var(--green)",
                    background: "rgba(16,185,129,0.1)",
                    padding: "1px 6px",
                    borderRadius: 3,
                    verticalAlign: "middle"
                  }}
                >
                  ACTIVE
                </span>
              )}
            </div>
            <div className="sblock-desc">
              Verdikt will POST a signed verdict payload to this URL whenever a release is certified or rejected. Use to close the CI/CD loop without polling.
            </div>
          </div>
        </div>
        <div className="sblock-body">
          <div className="field" style={{ maxWidth: 480 }}>
            <label className="field-label">Endpoint URL</label>
            <input
              className="inp mono"
              placeholder="https://your-pipeline.example.com/verdikt-hook"
              value={webhookUrl}
              onChange={(e) => setWebhookUrl(e.target.value)}
              style={{ marginTop: 6 }}
            />
          </div>
          <div className="field" style={{ maxWidth: 480, marginTop: 12 }}>
            <label className="field-label">
              Signing secret <span style={{ color: "var(--dim)", fontWeight: 400 }}>(optional)</span>
            </label>
            <input
              className="inp mono"
              type="password"
              placeholder="Your webhook secret — Verdikt signs with HMAC-SHA256"
              value={webhookSecret}
              onChange={(e) => setWebhookSecret(e.target.value)}
              style={{ marginTop: 6 }}
            />
            <div className="field-hint">
              Verdikt will send <code style={{ fontSize: 11 }}>X-Verdikt-Signature: sha256=…</code> on each delivery.
            </div>
          </div>
          <div className="field" style={{ maxWidth: 480, marginTop: 12 }}>
            <label className="field-label">Subscribed events</label>
            <input className="inp mono" value={webhookEvents} onChange={(e) => setWebhookEvents(e.target.value)} style={{ marginTop: 6 }} />
            <div className="field-hint">
              Comma-separated. Options: <code style={{ fontSize: 11 }}>CERTIFIED, UNCERTIFIED, CERTIFIED_WITH_OVERRIDE</code>
            </div>
          </div>
        </div>
        <div className="sblock-footer" style={{ display: "flex", gap: 10 }}>
          <button type="button" className="btn-primary" onClick={saveWebhook} disabled={webhookSaving || !webhookUrl}>
            {webhookSaving ? "Saving…" : "Save webhook"}
          </button>
          {webhookSaved && (
            <button type="button" className="btn-secondary" onClick={deleteWebhook} style={{ color: "var(--red)" }}>
              Remove
            </button>
          )}
        </div>
      </div>

      <div className="sblock">
        <div className="sblock-head">
          <div>
            <div className="sblock-title">Agent gate &amp; escalations</div>
            <div className="sblock-desc">
              Default merge gate for <code>check_gate</code> and who gets emailed when an agent escalates.
            </div>
          </div>
        </div>
        <div className="sblock-body">
          <div className="field" style={{ maxWidth: 480 }}>
            <label className="field-label">Default gate mode</label>
            <select className="inp" value={gateMode} onChange={(e) => setGateMode(e.target.value)} style={{ marginTop: 6 }}>
              <option value="default">Default — allow certified with override</option>
              <option value="strict">Strict — certified only (no override)</option>
            </select>
            <div className="field-hint">Agents can still pass <code>?mode=strict</code> per call; this is the workspace default.</div>
          </div>
          <div className="field" style={{ maxWidth: 480, marginTop: 12 }}>
            <label className="field-label">Evidence independence policy</label>
            <select
              className="inp"
              value={evidenceIndependenceMode}
              onChange={(e) => setEvidenceIndependenceMode(e.target.value)}
              style={{ marginTop: 6 }}
            >
              <option value="off">Off — allow self-reported signals (default)</option>
              <option value="require_independent_verifier">
                Require independent verifier — block self-reported &amp; simulator signals
              </option>
              <option value="require_external_source">
                Require external source — integration pulls &amp; signed webhooks only
              </option>
            </select>
            <div className="field-hint">
              Controls whether an agent can satisfy the merge gate with signals from its own session or key, or must use independent external verification.
            </div>
          </div>
          <div className="field" style={{ maxWidth: 480, marginTop: 12 }}>
            <label className="field-label">Risk-adaptive required signals</label>
            <select
              className="inp"
              value={riskAdaptiveMode}
              onChange={(e) => setRiskAdaptiveMode(e.target.value)}
              style={{ marginTop: 6 }}
            >
              <option value="off">Off — use static required signals only (default)</option>
              <option value="advisory">Advisory — classify PR risk &amp; recommend signals without blocking</option>
              <option value="enforce">
                Enforce — dynamically require adopted risk-domain signals on sensitive diffs
              </option>
            </select>
            <div className="field-hint">
              Elevates adopted security, dependency, API contract, and AI signals when a PR touches sensitive paths (e.g. <code>auth/</code>, <code>migrations/</code>, lockfiles, OpenAPI/proto specs, or prompt files).
            </div>
          </div>
          <div className="field" style={{ maxWidth: 480, marginTop: 12 }}>
            <label className="field-label">Escalation notify email</label>
            <input
              className="inp mono"
              placeholder="release-manager@company.com"
              value={escalationEmail}
              onChange={(e) => setEscalationEmail(e.target.value)}
              style={{ marginTop: 6 }}
            />
            <div className="field-hint">Comma-separated. Falls back to VP/Release Manager roles if empty.</div>
          </div>
          <div className="field" style={{ maxWidth: 240, marginTop: 12 }}>
            <label className="field-label">Escalation SLA (hours)</label>
            <input
              className="inp mono"
              type="number"
              min={1}
              max={168}
              value={escalationSlaHours}
              onChange={(e) => setEscalationSlaHours(e.target.value)}
              style={{ marginTop: 6 }}
            />
          </div>
        </div>
        <div className="sblock-footer">
          <button type="button" className="btn-primary" onClick={() => void saveAgentPolicies()} disabled={policySaving}>
            {policySaving ? "Saving…" : "Save agent policies"}
          </button>
        </div>
      </div>

      <div className="sblock">
        <div className="sblock-head">
          <div>
            <div className="sblock-title">Audit log integrity</div>
            <div className="sblock-desc">
              Verify that no audit records have been modified since they were written. Each row is content-hashed at write time with SHA-256.
            </div>
          </div>
        </div>
        <div className="sblock-body">
          {integrityResult && !integrityResult.error && (() => {
            const summary = summarizeAuditIntegrity(integrityResult);
            if (!summary) return null;
            const palette =
              summary.tone === "valid_linear"
                ? { bg: "rgba(16,185,129,0.07)", border: "rgba(16,185,129,0.2)", fg: "var(--green)", icon: "✓" }
                : summary.tone === "valid_dag_forked"
                  ? { bg: "rgba(245,158,11,0.08)", border: "rgba(245,158,11,0.25)", fg: "#f59e0b", icon: "⑂" }
                  : { bg: "rgba(239,68,68,0.07)", border: "rgba(239,68,68,0.2)", fg: "#ef4444", icon: "⚠" };
            const rows = [
              { label: "Evidence valid", value: summary.valid ? "True" : "False" },
              { label: "Hashes valid", value: summary.hashesValid ? "True" : "False" },
              { label: "DAG valid", value: summary.dagValid ? "True" : "False" },
              { label: "Linear chain", value: summary.linearChain ? "True" : "False" },
              { label: "Historical forks", value: String(summary.forkCount) },
              { label: "Off-canonical-path events", value: String(summary.offPathCount) },
              {
                label: "Hash formats",
                value: `Node ${summary.hashFormats.node_json_stringify} • SQL-era ${summary.hashFormats.postgres_json_text}`
              }
            ];
            return (
              <div style={{ marginBottom: 12 }}>
                <div
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 10,
                    padding: "10px 14px",
                    background: palette.bg,
                    border: `1px solid ${palette.border}`,
                    borderRadius: 8,
                    marginBottom: 10
                  }}
                >
                  <span style={{ fontSize: 15, color: palette.fg }}>{palette.icon}</span>
                  <div>
                    <div style={{ fontSize: 13, fontWeight: 600, color: palette.fg }}>
                      {summary.summaryHeading}
                    </div>
                    <div style={{ fontSize: 12, color: "var(--dim)", marginTop: 2 }}>
                      {summary.summaryDetail}
                    </div>
                  </div>
                </div>
                <div
                  style={{
                    display: "grid",
                    gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))",
                    gap: 8
                  }}
                >
                  {rows.map((item) => (
                    <div
                      key={item.label}
                      style={{
                        padding: "8px 10px",
                        border: "1px solid var(--border)",
                        borderRadius: 6,
                        background: "rgba(255,255,255,0.015)"
                      }}
                    >
                      <div style={{ fontSize: 11, color: "var(--dim)", fontFamily: "var(--mono)" }}>{item.label}</div>
                      <div style={{ fontSize: 12.5, fontWeight: 600, color: "var(--mid)", marginTop: 2 }}>
                        {item.value}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            );
          })()}
          {integrityResult?.error && <div style={{ color: "var(--red)", fontSize: 13, marginBottom: 12 }}>{integrityResult.error}</div>}
          {(() => {
            const issueRows = [
              ...(integrityResult?.tampered || []),
              ...(integrityResult?.broken_chain || []),
              ...(integrityResult?.duplicate_hashes || []),
              ...(integrityResult?.missing_hash || [])
            ];
            if (!issueRows.length) return null;
            return (
              <div style={{ overflowX: "auto", marginBottom: 12 }}>
                <table style={{ width: "100%", borderCollapse: "collapse" }}>
                  <thead>
                    <tr>
                      <th style={HEAD}>Row ID</th>
                      <th style={HEAD}>Event type</th>
                      <th style={HEAD}>Created</th>
                      <th style={HEAD}>Reason</th>
                    </tr>
                  </thead>
                  <tbody>
                    {issueRows.map((r, idx) => (
                      <tr key={`${r.id}-${r.reason}-${idx}`}>
                        <td style={CELL}>{r.id}</td>
                        <td style={CELL}>
                          <code style={{ fontSize: 11 }}>{r.event_type || "—"}</code>
                        </td>
                        <td style={CELL}>{r.created_at?.slice(0, 19) || "—"}</td>
                        <td style={{ ...CELL, color: "#ef4444" }}>{r.reason}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            );
          })()}
        </div>
        <div className="sblock-footer">
          <button type="button" className="btn-secondary" onClick={runIntegrityCheck} disabled={integrityLoading}>
            {integrityLoading ? "Verifying…" : "Run integrity check"}
          </button>
        </div>
      </div>

      <div className="sblock">
        <div className="sblock-head">
          <div>
            <div className="sblock-title">Cryptographic certification signing</div>
            <div className="sblock-desc">
              Every CERTIFIED or CERTIFIED_WITH_OVERRIDE verdict is signed at issuance. HMAC-SHA256 remains the default and is not a third-party signature. When <code style={{ fontSize: 11 }}>CERT_ED25519_PRIVATE_KEY</code> is set, new records use Ed25519 and the public key is published at{" "}
              <code style={{ fontSize: 11 }}>/api/public/cert-keys</code>. Download the cert bundle from the public record and run <code style={{ fontSize: 11 }}>npm run verdikt:verify -- bundle.json</code> offline — that replays frozen inputs + this engine version, not just the signature. HMAC bundles still replay the engine; only Ed25519 is independently signed.
            </div>
          </div>
        </div>
        <div className="sblock-body">
          <div
            style={{
              background: "rgba(16,185,129,0.06)",
              border: "1px solid rgba(16,185,129,0.15)",
              borderRadius: 8,
              padding: "12px 16px",
              fontSize: 13,
              color: "var(--mid)",
              lineHeight: 1.65
            }}
          >
            <span style={{ color: "var(--green)", fontWeight: 600 }}>Always on. </span>
            Signatures are computed automatically — no configuration required. Each signed record includes a{" "}
            <code style={{ fontSize: 11 }}>payload_hash</code> and <code style={{ fontSize: 11 }}>signature</code> that can be embedded in your CI/CD gate check or audit report.
          </div>
        </div>
      </div>
    </div>
  );
}
