-- Risk-adaptive required signals: opt-in workspace policy + per-release risk profile snapshot.
-- Modes: 'off' (default) | 'advisory' | 'enforce'.
ALTER TABLE workspace_policies
  ADD COLUMN IF NOT EXISTS risk_adaptive_signals_mode TEXT NOT NULL DEFAULT 'off',
  ADD COLUMN IF NOT EXISTS risk_rules_json TEXT;

ALTER TABLE releases
  ADD COLUMN IF NOT EXISTS risk_profile_json TEXT;
