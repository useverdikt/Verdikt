-- Enforceable evidence independence policy on workspace_policies (opt-in, default 'off').
-- Allowed values: 'off' | 'require_independent_verifier' | 'require_external_source'.
ALTER TABLE workspace_policies
  ADD COLUMN IF NOT EXISTS evidence_independence_mode TEXT NOT NULL DEFAULT 'off';
