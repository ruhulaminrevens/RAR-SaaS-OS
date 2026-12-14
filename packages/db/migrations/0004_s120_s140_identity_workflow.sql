-- S120 identity (MFA, invitations, password reset), S130 settings/entitlements/notifications,
-- S140 approvals (maker-checker), tamper-evident audit chain. Runs as rar_owner.
SET search_path = app;

-- ===========================================================================
-- S130 company settings and module entitlements
-- ===========================================================================
ALTER TABLE companies
  ADD COLUMN trade_name text,
  ADD COLUMN fiscal_year_start_month int NOT NULL DEFAULT 7 CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
  ADD COLUMN locale text NOT NULL DEFAULT 'en' CHECK (locale IN ('en','bn')),
  ADD COLUMN tax_id text CHECK (tax_id IS NULL OR tax_id ~ '^[0-9A-Za-z-]{4,30}$'),
  ADD COLUMN address text CHECK (address IS NULL OR length(address) <= 500),
  ADD COLUMN business_template text,
  ADD COLUMN version int NOT NULL DEFAULT 1,
  ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN updated_by uuid REFERENCES users(id);

CREATE TABLE module_entitlements (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  module_id text NOT NULL CHECK (module_id ~ '^M[0-9]{2}$'),
  enabled boolean NOT NULL DEFAULT true,
  updated_by uuid REFERENCES users(id),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, module_id)
);

CREATE TABLE notifications (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  company_id uuid,
  user_id uuid NOT NULL REFERENCES users(id),
  kind text NOT NULL,
  title text NOT NULL CHECK (length(title) <= 200),
  body text CHECK (body IS NULL OR length(body) <= 2000),
  link text CHECK (link IS NULL OR link ~ '^/[A-Za-z0-9/_?=&.-]*$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  read_at timestamptz,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies(tenant_id, id)
);
CREATE INDEX notifications_inbox ON notifications (tenant_id, user_id, created_at DESC);

-- ===========================================================================
-- S120 identity: invitations, password reset, outbound mail queue
-- ===========================================================================
CREATE TABLE invitations (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  email text NOT NULL CHECK (email ~ '^[^@\s]+@[^@\s]+$'),
  role_id uuid NOT NULL,
  token_hash text NOT NULL UNIQUE,
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('pending_approval','active','accepted','revoked','rejected')),
  invited_by uuid NOT NULL REFERENCES users(id),
  approval_request_id uuid,
  expires_at timestamptz NOT NULL,
  accepted_by uuid REFERENCES users(id),
  accepted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, role_id) REFERENCES roles(tenant_id, id)
);
CREATE TABLE invitation_companies (
  tenant_id uuid NOT NULL,
  invitation_id uuid NOT NULL,
  company_id uuid NOT NULL,
  PRIMARY KEY (tenant_id, invitation_id, company_id),
  FOREIGN KEY (tenant_id, invitation_id) REFERENCES invitations(tenant_id, id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies(tenant_id, id)
);

CREATE TABLE password_resets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id),
  token_hash text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Outbound mail waits here for a mail adapter (none is configured: no paid service, no external send).
CREATE TABLE mail_outbox (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  to_email text NOT NULL,
  template text NOT NULL,
  payload jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz
);

-- ===========================================================================
-- S140 approvals: policies, requests, decisions (maker-checker)
-- ===========================================================================
CREATE TABLE approval_policies (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  kind text NOT NULL,
  required_approvals int NOT NULL DEFAULT 1 CHECK (required_approvals BETWEEN 1 AND 5),
  approver_permission text NOT NULL,
  expires_hours int NOT NULL DEFAULT 72 CHECK (expires_hours BETWEEN 1 AND 720),
  PRIMARY KEY (tenant_id, kind)
);

CREATE TABLE approval_requests (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  kind text NOT NULL,
  target text NOT NULL,
  summary text NOT NULL CHECK (length(summary) <= 300),
  payload jsonb NOT NULL,
  payload_digest text NOT NULL CHECK (payload_digest ~ '^[0-9a-f]{64}$'),
  requested_by uuid NOT NULL REFERENCES users(id),
  required_approvals int NOT NULL,
  approver_permission text NOT NULL,
  approvals_count int NOT NULL DEFAULT 0,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','approved','rejected','cancelled','expired','executed','failed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  decided_at timestamptz,
  version int NOT NULL DEFAULT 1,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies(tenant_id, id)
);
CREATE INDEX approval_requests_open ON approval_requests (tenant_id, company_id, state, created_at DESC);

CREATE TABLE approval_decisions (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  request_id uuid NOT NULL,
  decided_by uuid NOT NULL REFERENCES users(id),
  decision text NOT NULL CHECK (decision IN ('approve','reject')),
  comment text CHECK (comment IS NULL OR length(comment) <= 1000),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, request_id, decided_by),
  FOREIGN KEY (tenant_id, request_id) REFERENCES approval_requests(tenant_id, id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies(tenant_id, id)
);

-- Segregation of duties enforced by the database, not only by the API.
CREATE FUNCTION approval_decision_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE r approval_requests%ROWTYPE;
BEGIN
  SELECT * INTO r FROM approval_requests WHERE tenant_id = NEW.tenant_id AND id = NEW.request_id FOR UPDATE;
  IF NOT FOUND OR r.company_id <> NEW.company_id THEN RAISE EXCEPTION 'APPROVAL_NOT_FOUND' USING ERRCODE = '23503'; END IF;
  IF r.requested_by = NEW.decided_by THEN RAISE EXCEPTION 'SELF_APPROVAL' USING ERRCODE = '42501'; END IF;
  IF r.state <> 'pending' THEN RAISE EXCEPTION 'APPROVAL_CLOSED' USING ERRCODE = '55000'; END IF;
  IF r.expires_at <= now() THEN RAISE EXCEPTION 'APPROVAL_EXPIRED' USING ERRCODE = '55000'; END IF;
  RETURN NEW;
END$$;
CREATE TRIGGER approval_decision_guard BEFORE INSERT ON approval_decisions FOR EACH ROW EXECUTE FUNCTION approval_decision_guard();

-- Workflow state machine: only these transitions are possible; payload is immutable.
CREATE FUNCTION approval_request_transition() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.payload IS DISTINCT FROM OLD.payload OR NEW.payload_digest <> OLD.payload_digest OR NEW.requested_by <> OLD.requested_by
     OR NEW.kind <> OLD.kind OR NEW.company_id <> OLD.company_id THEN
    RAISE EXCEPTION 'APPROVAL_IMMUTABLE' USING ERRCODE = '42501';
  END IF;
  IF NEW.state <> OLD.state AND NOT (
       (OLD.state = 'pending' AND NEW.state IN ('approved','rejected','cancelled','expired'))
    OR (OLD.state = 'approved' AND NEW.state IN ('executed','failed'))) THEN
    RAISE EXCEPTION 'APPROVAL_BAD_TRANSITION % -> %', OLD.state, NEW.state USING ERRCODE = '55000';
  END IF;
  NEW.version := OLD.version + 1;
  RETURN NEW;
END$$;
CREATE TRIGGER approval_request_transition BEFORE UPDATE ON approval_requests FOR EACH ROW EXECUTE FUNCTION approval_request_transition();

-- ===========================================================================
-- S140 tamper-evident audit: per-tenant hash chain maintained by trigger
-- ===========================================================================
ALTER TABLE audit_events ADD COLUMN seq bigint, ADD COLUMN prev_hash text, ADD COLUMN hash text;
CREATE TABLE audit_chain_heads (tenant_id uuid PRIMARY KEY REFERENCES tenants(id), seq bigint NOT NULL, hash text NOT NULL);

CREATE FUNCTION audit_row_hash(prev text, e audit_events) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT encode(sha256(convert_to(concat_ws('|', prev, e.tenant_id, e.id, e.seq, coalesce(e.company_id::text, ''), coalesce(e.actor_user_id::text, ''),
    e.action, coalesce(e.target, ''), coalesce(e.request_id, ''), e.outcome, e.detail::text, to_char(e.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US')), 'UTF8')), 'hex')
$$;

CREATE FUNCTION audit_chain() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = app, pg_temp AS $$
DECLARE head audit_chain_heads%ROWTYPE;
BEGIN
  INSERT INTO audit_chain_heads (tenant_id, seq, hash) VALUES (NEW.tenant_id, 0, repeat('0', 64)) ON CONFLICT DO NOTHING;
  SELECT * INTO head FROM audit_chain_heads WHERE tenant_id = NEW.tenant_id FOR UPDATE;
  NEW.created_at := clock_timestamp();
  NEW.seq := head.seq + 1;
  NEW.prev_hash := head.hash;
  NEW.hash := audit_row_hash(head.hash, NEW);
  UPDATE audit_chain_heads SET seq = NEW.seq, hash = NEW.hash WHERE tenant_id = NEW.tenant_id;
  RETURN NEW;
END$$;
CREATE TRIGGER audit_chain BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION audit_chain();

-- Verifies the whole chain of the current tenant; returns the first broken seq or NULL.
CREATE FUNCTION audit_verify() RETURNS TABLE (checked bigint, first_broken bigint)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = app, pg_temp AS $$
DECLARE e audit_events; prev text := repeat('0', 64); n bigint := 0; expect bigint := 1;
BEGIN
  IF current_tenant() IS NULL THEN RAISE EXCEPTION 'SCOPE' USING ERRCODE = '42501'; END IF;
  FOR e IN SELECT * FROM audit_events WHERE tenant_id = current_tenant() AND seq IS NOT NULL ORDER BY seq LOOP
    n := n + 1;
    IF e.seq <> expect OR e.prev_hash <> prev OR e.hash <> audit_row_hash(prev, e) THEN
      RETURN QUERY SELECT n, e.seq; RETURN;
    END IF;
    prev := e.hash; expect := expect + 1;
  END LOOP;
  IF EXISTS (SELECT 1 FROM audit_chain_heads h WHERE h.tenant_id = current_tenant() AND h.seq <> expect - 1) THEN
    RETURN QUERY SELECT n, expect; RETURN;
  END IF;
  RETURN QUERY SELECT n, NULL::bigint;
END$$;

-- ===========================================================================
-- Identity functions (owned by rar_auth). Each validates its own inputs.
-- ===========================================================================
CREATE FUNCTION auth_mfa_state(p_user uuid) RETURNS TABLE (mfa_enabled boolean, mfa_secret_enc text, recovery_count int)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = app, pg_temp AS $$
  SELECT mfa_enabled, mfa_secret_enc, cardinality(mfa_recovery_hashes) FROM users WHERE id = p_user AND state = 'active'
$$;

CREATE FUNCTION auth_mfa_store(p_user uuid, p_secret_enc text, p_enabled boolean, p_recovery_hashes text[]) RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = app, pg_temp AS $$
  UPDATE users SET mfa_secret_enc = p_secret_enc, mfa_enabled = p_enabled, mfa_recovery_hashes = coalesce(p_recovery_hashes, '{}')
   WHERE id = p_user AND state = 'active'
$$;

-- One-time use: the code hash is removed atomically.
CREATE FUNCTION auth_mfa_use_recovery(p_user uuid, p_hash text) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = app, pg_temp AS $$
BEGIN
  UPDATE users SET mfa_recovery_hashes = array_remove(mfa_recovery_hashes, p_hash)
   WHERE id = p_user AND state = 'active' AND p_hash = ANY (mfa_recovery_hashes);
  RETURN FOUND;
END$$;

CREATE FUNCTION auth_password_hash(p_user uuid) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = app, pg_temp AS
$$ SELECT password_hash FROM users WHERE id = p_user AND state = 'active' $$;

-- Changing a password revokes every other session of that user.
CREATE FUNCTION auth_set_password(p_user uuid, p_hash text, p_keep_session uuid) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = app, pg_temp AS $$
BEGIN
  IF p_hash !~ '^scrypt\$' THEN RAISE EXCEPTION 'BAD_HASH' USING ERRCODE = '22023'; END IF;
  UPDATE users SET password_hash = p_hash, password_changed_at = now() WHERE id = p_user AND state = 'active';
  UPDATE sessions SET revoked_at = now() WHERE user_id = p_user AND revoked_at IS NULL AND id IS DISTINCT FROM p_keep_session;
END$$;

-- Always behaves the same whether or not the email exists (no account enumeration).
CREATE FUNCTION auth_request_reset(p_email text, p_token_hash text, p_link text, p_ttl_secs int) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = app, pg_temp AS $$
DECLARE u users%ROWTYPE;
BEGIN
  SELECT * INTO u FROM users WHERE lower(email) = lower(p_email) AND state = 'active';
  IF NOT FOUND THEN RETURN; END IF;
  UPDATE password_resets SET used_at = now() WHERE user_id = u.id AND used_at IS NULL;
  INSERT INTO password_resets (user_id, token_hash, expires_at) VALUES (u.id, p_token_hash, now() + make_interval(secs => p_ttl_secs));
  INSERT INTO mail_outbox (to_email, template, payload) VALUES (u.email, 'password_reset', jsonb_build_object('name', u.display_name, 'link', p_link));
END$$;

CREATE FUNCTION auth_reset_password(p_token_hash text, p_hash text) RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = app, pg_temp AS $$
DECLARE r password_resets%ROWTYPE;
BEGIN
  IF p_hash !~ '^scrypt\$' THEN RAISE EXCEPTION 'BAD_HASH' USING ERRCODE = '22023'; END IF;
  SELECT * INTO r FROM password_resets WHERE token_hash = p_token_hash AND used_at IS NULL AND expires_at > now() FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  UPDATE password_resets SET used_at = now() WHERE id = r.id;
  UPDATE users SET password_hash = p_hash, password_changed_at = now() WHERE id = r.user_id AND state = 'active';
  IF NOT FOUND THEN RETURN NULL; END IF;
  UPDATE sessions SET revoked_at = now() WHERE user_id = r.user_id AND revoked_at IS NULL;
  RETURN r.user_id;
END$$;

-- Invitations: the app creates them under RLS; reading by token and accepting need these functions.
CREATE FUNCTION invitation_lookup(p_token_hash text)
RETURNS TABLE (email text, tenant_name text, role_name text, expires_at timestamptz, user_exists boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = app, pg_temp AS $$
  SELECT i.email, t.name, r.name, i.expires_at, EXISTS (SELECT 1 FROM users u WHERE lower(u.email) = lower(i.email))
    FROM invitations i JOIN tenants t ON t.id = i.tenant_id AND t.state = 'active'
    JOIN roles r ON r.tenant_id = i.tenant_id AND r.id = i.role_id
   WHERE i.token_hash = p_token_hash AND i.state = 'active' AND i.expires_at > now()
$$;

-- Accept as an existing, signed-in user: email must match the invitation.
CREATE FUNCTION invitation_accept(p_token_hash text, p_user uuid) RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = app, pg_temp AS $$
DECLARE i invitations%ROWTYPE; u users%ROWTYPE; mid uuid;
BEGIN
  SELECT * INTO i FROM invitations WHERE token_hash = p_token_hash AND state = 'active' AND expires_at > now() FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'INVITATION_INVALID' USING ERRCODE = '22023'; END IF;
  SELECT * INTO u FROM users WHERE id = p_user AND state = 'active';
  IF NOT FOUND OR lower(u.email) <> lower(i.email) THEN RAISE EXCEPTION 'INVITATION_EMAIL_MISMATCH' USING ERRCODE = '42501'; END IF;
  INSERT INTO memberships (tenant_id, user_id) VALUES (i.tenant_id, u.id)
  ON CONFLICT (tenant_id, user_id) DO UPDATE SET state = 'active' RETURNING id INTO mid;
  INSERT INTO membership_scopes (tenant_id, membership_id, company_id)
    SELECT i.tenant_id, mid, ic.company_id FROM invitation_companies ic WHERE ic.tenant_id = i.tenant_id AND ic.invitation_id = i.id
  ON CONFLICT DO NOTHING;
  INSERT INTO role_assignments (tenant_id, membership_id, role_id) VALUES (i.tenant_id, mid, i.role_id) ON CONFLICT DO NOTHING;
  UPDATE invitations SET state = 'accepted', accepted_by = u.id, accepted_at = now() WHERE tenant_id = i.tenant_id AND id = i.id;
  RETURN i.tenant_id;
END$$;

-- Accept as a new person: creates the user with the invited email, then accepts.
CREATE FUNCTION invitation_register(p_token_hash text, p_display_name text, p_hash text) RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = app, pg_temp AS $$
DECLARE i invitations%ROWTYPE; uid uuid;
BEGIN
  IF p_hash !~ '^scrypt\$' THEN RAISE EXCEPTION 'BAD_HASH' USING ERRCODE = '22023'; END IF;
  IF length(trim(p_display_name)) NOT BETWEEN 1 AND 100 THEN RAISE EXCEPTION 'BAD_NAME' USING ERRCODE = '22023'; END IF;
  SELECT * INTO i FROM invitations WHERE token_hash = p_token_hash AND state = 'active' AND expires_at > now();
  IF NOT FOUND THEN RAISE EXCEPTION 'INVITATION_INVALID' USING ERRCODE = '22023'; END IF;
  IF EXISTS (SELECT 1 FROM users WHERE lower(email) = lower(i.email)) THEN RAISE EXCEPTION 'USER_EXISTS' USING ERRCODE = '23505'; END IF;
  INSERT INTO users (email, display_name, password_hash) VALUES (lower(i.email), trim(p_display_name), p_hash) RETURNING id INTO uid;
  PERFORM invitation_accept(p_token_hash, uid);
  RETURN uid;
END$$;

-- Queues an invitation e-mail. Only for an invitation of the caller's tenant that is active.
CREATE FUNCTION invitation_mail(p_invitation uuid, p_link text) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = app, pg_temp AS $$
DECLARE i invitations%ROWTYPE; tname text;
BEGIN
  SELECT * INTO i FROM invitations WHERE tenant_id = current_tenant() AND id = p_invitation AND state = 'active';
  IF NOT FOUND THEN RAISE EXCEPTION 'INVITATION_INVALID' USING ERRCODE = '22023'; END IF;
  SELECT name INTO tname FROM tenants WHERE id = i.tenant_id;
  INSERT INTO mail_outbox (to_email, template, payload) VALUES (i.email, 'invitation', jsonb_build_object('tenant', tname, 'link', p_link));
END$$;

-- ===========================================================================
-- RLS for the new tenant tables
-- ===========================================================================
DO $$DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['module_entitlements','notifications','invitations','invitation_companies','approval_policies','approval_requests','approval_decisions'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
  END LOOP;
END$$;
CREATE POLICY tenant_scope ON module_entitlements USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant());
CREATE POLICY tenant_scope ON invitations USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant());
CREATE POLICY tenant_scope ON invitation_companies USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant());
CREATE POLICY tenant_scope ON approval_policies USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant());
CREATE POLICY company_scope ON approval_requests USING (tenant_id = current_tenant() AND in_company(company_id))
  WITH CHECK (tenant_id = current_tenant() AND in_company(company_id));
CREATE POLICY company_scope ON approval_decisions USING (tenant_id = current_tenant() AND in_company(company_id))
  WITH CHECK (tenant_id = current_tenant() AND in_company(company_id));
-- A user reads and marks only their own notifications; the system may create one for any member of the tenant.
CREATE POLICY own_read ON notifications FOR SELECT USING (tenant_id = current_tenant() AND user_id = current_app_user());
CREATE POLICY own_update ON notifications FOR UPDATE USING (tenant_id = current_tenant() AND user_id = current_app_user());
CREATE POLICY tenant_insert ON notifications FOR INSERT WITH CHECK (
  tenant_id = current_tenant() AND EXISTS (SELECT 1 FROM memberships m WHERE m.tenant_id = notifications.tenant_id AND m.user_id = notifications.user_id));

-- ===========================================================================
-- Ownership and grants
-- ===========================================================================
GRANT CREATE ON SCHEMA app TO rar_auth;
ALTER FUNCTION audit_chain() OWNER TO rar_auth;
ALTER FUNCTION audit_verify() OWNER TO rar_auth;
ALTER FUNCTION auth_mfa_state(uuid) OWNER TO rar_auth;
ALTER FUNCTION auth_mfa_store(uuid, text, boolean, text[]) OWNER TO rar_auth;
ALTER FUNCTION auth_mfa_use_recovery(uuid, text) OWNER TO rar_auth;
ALTER FUNCTION auth_password_hash(uuid) OWNER TO rar_auth;
ALTER FUNCTION auth_set_password(uuid, text, uuid) OWNER TO rar_auth;
ALTER FUNCTION auth_request_reset(text, text, text, int) OWNER TO rar_auth;
ALTER FUNCTION auth_reset_password(text, text) OWNER TO rar_auth;
ALTER FUNCTION invitation_lookup(text) OWNER TO rar_auth;
ALTER FUNCTION invitation_accept(text, uuid) OWNER TO rar_auth;
ALTER FUNCTION invitation_register(text, text, text) OWNER TO rar_auth;
ALTER FUNCTION invitation_mail(uuid, text) OWNER TO rar_auth;
REVOKE CREATE ON SCHEMA app FROM rar_auth;

GRANT SELECT, INSERT, UPDATE ON audit_chain_heads TO rar_auth;
GRANT SELECT ON audit_events, roles TO rar_auth;
GRANT UPDATE (mfa_secret_enc, mfa_enabled, mfa_recovery_hashes, password_hash, password_changed_at) ON users TO rar_auth;
GRANT INSERT ON users TO rar_auth;
GRANT SELECT, INSERT, UPDATE (used_at) ON password_resets TO rar_auth;
GRANT INSERT ON mail_outbox TO rar_auth;
GRANT SELECT, UPDATE (state, accepted_by, accepted_at) ON invitations TO rar_auth;
GRANT SELECT ON invitation_companies TO rar_auth;
GRANT INSERT, UPDATE (state) ON memberships TO rar_auth;
GRANT INSERT ON membership_scopes, role_assignments TO rar_auth;
GRANT EXECUTE ON FUNCTION audit_row_hash(text, audit_events), user_workspaces(uuid) TO rar_auth;

REVOKE ALL ON FUNCTION audit_verify(), auth_mfa_state(uuid), auth_mfa_store(uuid, text, boolean, text[]), auth_mfa_use_recovery(uuid, text),
  auth_password_hash(uuid), auth_set_password(uuid, text, uuid), auth_request_reset(text, text, text, int), auth_reset_password(text, text),
  invitation_lookup(text), invitation_accept(text, uuid), invitation_register(text, text, text), invitation_mail(uuid, text) FROM PUBLIC;
