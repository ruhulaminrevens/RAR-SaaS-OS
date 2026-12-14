-- Runtime grants for rar_app after S110–S140. Least privilege: the API uses functions for
-- sessions and identity, and has no direct access to sessions, password data or mail.
SET search_path = app;
REVOKE ALL ON sessions FROM rar_app;

GRANT EXECUTE ON FUNCTION in_company(uuid) TO rar_app;
GRANT EXECUTE ON FUNCTION rate_hit(text, int, int), rate_reset(text),
  session_create(text, text, uuid, int, boolean, text, text), session_resolve(text), session_set_context(uuid, uuid, uuid, uuid),
  session_mfa_passed(uuid, uuid), session_revoke(uuid, uuid), session_revoke_all(uuid, uuid), session_list(uuid), session_revoke_member(uuid),
  audit_verify(), auth_mfa_state(uuid), auth_mfa_store(uuid, text, boolean, text[]), auth_mfa_use_recovery(uuid, text),
  auth_password_hash(uuid), auth_set_password(uuid, text, uuid), auth_request_reset(text, text, text, int), auth_reset_password(text, text),
  invitation_lookup(text), invitation_accept(text, uuid), invitation_register(text, text, text), invitation_mail(uuid, text)
TO rar_app;

-- Company settings: only the editable columns.
GRANT UPDATE (legal_name, trade_name, base_currency, timezone, fiscal_year_start_month, locale, tax_id, address, business_template, version, updated_at, updated_by) ON companies TO rar_app;
GRANT INSERT, UPDATE (name, state) ON branches TO rar_app;

-- Membership administration (suspend / restore, approved role grants)
GRANT UPDATE (state) ON memberships TO rar_app;
GRANT INSERT ON role_assignments TO rar_app;
GRANT DELETE ON role_assignments TO rar_app;

GRANT SELECT, INSERT ON outbox_events, jobs, files TO rar_app;
GRANT UPDATE (state, finished_at) ON jobs TO rar_app;
GRANT SELECT, INSERT, UPDATE (enabled, updated_by, updated_at) ON module_entitlements TO rar_app;
GRANT SELECT, INSERT, UPDATE (read_at) ON notifications TO rar_app;
GRANT SELECT, INSERT, UPDATE (state, approval_request_id, token_hash) ON invitations TO rar_app;
GRANT SELECT, INSERT ON invitation_companies TO rar_app;
GRANT SELECT ON approval_policies TO rar_app;
GRANT SELECT, INSERT, UPDATE (state, approvals_count, decided_at) ON approval_requests TO rar_app;
GRANT SELECT, INSERT ON approval_decisions TO rar_app;

-- The job worker connects as rar_worker: it can only claim/finish jobs and relay the outbox.
-- Job handlers then run on the rar_app pool inside the job's own tenant/company scope.
GRANT USAGE ON SCHEMA app TO rar_worker;
GRANT EXECUTE ON FUNCTION jobs_claim(text, int, int), jobs_finish(uuid, uuid, text, boolean, text), outbox_relay(int) TO rar_worker;
