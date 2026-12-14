-- S110: company-level isolation, lifecycle states, least-privilege session/identity functions,
-- transactional outbox, background jobs and file metadata. Runs as rar_owner.
SET search_path = app;

-- ---------------------------------------------------------------------------
-- Lifecycle and settings columns
-- ---------------------------------------------------------------------------
ALTER TABLE tenants
  ADD COLUMN enforce_mfa_privileged boolean NOT NULL DEFAULT true,
  ADD COLUMN jobs_paused boolean NOT NULL DEFAULT false;

ALTER TABLE users
  ADD COLUMN mfa_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN mfa_secret_enc text,
  ADD COLUMN mfa_recovery_hashes text[] NOT NULL DEFAULT '{}',
  ADD COLUMN password_changed_at timestamptz NOT NULL DEFAULT now();

ALTER TABLE roles ADD COLUMN is_privileged boolean NOT NULL DEFAULT false;

ALTER TABLE sessions
  ADD COLUMN mfa_pending boolean NOT NULL DEFAULT false,
  ADD COLUMN user_agent text,
  ADD COLUMN ip text;

-- ---------------------------------------------------------------------------
-- Company-level isolation: company-owned rows are visible only inside the
-- selected company; tenant-wide rows only to the tenant.
-- ---------------------------------------------------------------------------
CREATE FUNCTION in_company(p_company uuid) RETURNS boolean LANGUAGE sql STABLE AS
$$ SELECT p_company IS NOT DISTINCT FROM app.current_company() AND app.current_company() IS NOT NULL $$;

-- Companies: the current company, plus companies the current user is scoped to (for the switcher).
DROP POLICY tenant_scope ON companies;
CREATE POLICY company_visible ON companies USING (
  tenant_id = current_tenant() AND (
    id = current_company()
    OR EXISTS (SELECT 1 FROM memberships m JOIN membership_scopes s ON s.tenant_id = m.tenant_id AND s.membership_id = m.id
                WHERE m.tenant_id = companies.tenant_id AND m.user_id = current_app_user() AND m.state = 'active' AND s.company_id = companies.id))
) WITH CHECK (tenant_id = current_tenant());

DROP POLICY tenant_scope ON branches;
CREATE POLICY company_scope ON branches USING (tenant_id = current_tenant() AND in_company(company_id))
  WITH CHECK (tenant_id = current_tenant() AND in_company(company_id));

-- Audit rows with a company are visible only in that company; tenant-level rows (company NULL) tenant-wide.
DROP POLICY tenant_scope ON audit_events;
CREATE POLICY audit_scope ON audit_events USING (tenant_id = current_tenant() AND (company_id IS NULL OR in_company(company_id)))
  WITH CHECK (tenant_id = current_tenant() AND (company_id IS NULL OR in_company(company_id)));

-- ---------------------------------------------------------------------------
-- Transactional outbox (written in the same transaction as the business change)
-- ---------------------------------------------------------------------------
CREATE TABLE outbox_events (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  company_id uuid,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  topic text NOT NULL CHECK (topic ~ '^[a-z][a-z0-9_.-]{2,80}$'),
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  actor_user_id uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  dispatched_at timestamptz,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies(tenant_id, id)
);
CREATE INDEX outbox_pending ON outbox_events (created_at) WHERE dispatched_at IS NULL;

-- ---------------------------------------------------------------------------
-- Background jobs. Handlers always run as rar_app inside the job's own scope.
-- ---------------------------------------------------------------------------
CREATE TABLE jobs (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  company_id uuid,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  kind text NOT NULL CHECK (kind ~ '^[a-z][a-z0-9_.:-]{2,80}$'),
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  actor_user_id uuid REFERENCES users(id),
  state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','running','succeeded','dead','cancelled')),
  attempts int NOT NULL DEFAULT 0,
  max_attempts int NOT NULL DEFAULT 5 CHECK (max_attempts BETWEEN 1 AND 20),
  run_at timestamptz NOT NULL DEFAULT now(),
  locked_by text,
  locked_until timestamptz,
  last_error text,
  idempotency_key text,
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies(tenant_id, id)
);
CREATE UNIQUE INDEX jobs_idempotency ON jobs (tenant_id, coalesce(company_id, '00000000-0000-0000-0000-000000000000'), kind, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX jobs_ready ON jobs (run_at) WHERE state = 'queued';

-- ---------------------------------------------------------------------------
-- File metadata. Bytes live in object storage under a server-generated key.
-- ---------------------------------------------------------------------------
CREATE TABLE files (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  content_type text NOT NULL,
  size_bytes bigint NOT NULL CHECK (size_bytes >= 0),
  sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  storage_key text NOT NULL UNIQUE,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies(tenant_id, id)
);

DO $$DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['outbox_events','jobs','files'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
  END LOOP;
END$$;
CREATE POLICY company_scope ON outbox_events USING (tenant_id = current_tenant() AND (company_id IS NULL OR in_company(company_id)))
  WITH CHECK (tenant_id = current_tenant() AND (company_id IS NULL OR in_company(company_id)));
CREATE POLICY company_scope ON jobs USING (tenant_id = current_tenant() AND (company_id IS NULL OR in_company(company_id)))
  WITH CHECK (tenant_id = current_tenant() AND (company_id IS NULL OR in_company(company_id)));
CREATE POLICY company_scope ON files USING (tenant_id = current_tenant() AND in_company(company_id))
  WITH CHECK (tenant_id = current_tenant() AND in_company(company_id));

-- ---------------------------------------------------------------------------
-- Shared rate limiting (works across API processes; no Redis needed)
-- ---------------------------------------------------------------------------
CREATE TABLE rate_limits (
  key text PRIMARY KEY,
  window_start timestamptz NOT NULL,
  hits int NOT NULL
);

CREATE FUNCTION rate_hit(p_key text, p_max int, p_window_secs int) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = app, pg_temp AS $$
DECLARE n int;
BEGIN
  INSERT INTO rate_limits AS r (key, window_start, hits) VALUES (p_key, now(), 1)
  ON CONFLICT (key) DO UPDATE SET
    hits = CASE WHEN r.window_start <= now() - make_interval(secs => p_window_secs) THEN 1 ELSE r.hits + 1 END,
    window_start = CASE WHEN r.window_start <= now() - make_interval(secs => p_window_secs) THEN now() ELSE r.window_start END
  RETURNING hits INTO n;
  RETURN n <= p_max;
END$$;

CREATE FUNCTION rate_reset(p_key text) RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = app, pg_temp AS $$ DELETE FROM rate_limits WHERE key = p_key $$;

-- ---------------------------------------------------------------------------
-- Session functions. rar_app no longer touches the sessions table directly.
-- ---------------------------------------------------------------------------
CREATE FUNCTION session_create(p_token_hash text, p_csrf_hash text, p_user uuid, p_ttl_secs int, p_mfa_pending boolean, p_user_agent text, p_ip text)
RETURNS uuid LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = app, pg_temp AS $$
DECLARE sid uuid;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM users WHERE id = p_user AND state = 'active') THEN RAISE EXCEPTION 'USER_INACTIVE' USING ERRCODE = '42501'; END IF;
  INSERT INTO sessions (token_hash, csrf_hash, user_id, expires_at, mfa_pending, user_agent, ip)
  VALUES (p_token_hash, p_csrf_hash, p_user, now() + make_interval(secs => p_ttl_secs), p_mfa_pending, left(p_user_agent, 300), left(p_ip, 64))
  RETURNING id INTO sid;
  RETURN sid;
END$$;

-- Resolves a live session and re-validates the user, tenant and company on every call.
-- A context whose tenant is suspended, company archived or membership scope removed is cleared.
CREATE FUNCTION session_resolve(p_token_hash text)
RETURNS TABLE (session_id uuid, user_id uuid, tenant_id uuid, company_id uuid, csrf_hash text, mfa_pending boolean)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = app, pg_temp AS $$
DECLARE s sessions%ROWTYPE; ok boolean;
BEGIN
  SELECT * INTO s FROM sessions x WHERE x.token_hash = p_token_hash AND x.revoked_at IS NULL AND x.expires_at > now();
  IF NOT FOUND THEN RETURN; END IF;
  IF NOT EXISTS (SELECT 1 FROM users u WHERE u.id = s.user_id AND u.state = 'active') THEN
    UPDATE sessions SET revoked_at = now() WHERE id = s.id;
    RETURN;
  END IF;
  IF s.company_id IS NOT NULL THEN
    SELECT EXISTS (SELECT 1 FROM user_workspaces(s.user_id) w WHERE w.tenant_id = s.tenant_id AND w.company_id = s.company_id) INTO ok;
    IF NOT ok THEN
      UPDATE sessions SET tenant_id = NULL, company_id = NULL WHERE id = s.id;
      s.tenant_id := NULL; s.company_id := NULL;
    END IF;
  END IF;
  UPDATE sessions SET last_seen_at = now() WHERE id = s.id AND last_seen_at < now() - interval '1 minute';
  RETURN QUERY SELECT s.id, s.user_id, s.tenant_id, s.company_id, s.csrf_hash, s.mfa_pending;
END$$;

-- Context can only be set to a workspace the database itself agrees the user can enter.
CREATE FUNCTION session_set_context(p_session uuid, p_user uuid, p_tenant uuid, p_company uuid) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = app, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM user_workspaces(p_user) w WHERE w.tenant_id = p_tenant AND w.company_id = p_company) THEN RETURN false; END IF;
  UPDATE sessions SET tenant_id = p_tenant, company_id = p_company
   WHERE id = p_session AND user_id = p_user AND revoked_at IS NULL AND NOT mfa_pending;
  RETURN FOUND;
END$$;

CREATE FUNCTION session_mfa_passed(p_session uuid, p_user uuid) RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = app, pg_temp AS
$$ UPDATE sessions SET mfa_pending = false WHERE id = p_session AND user_id = p_user AND revoked_at IS NULL $$;

CREATE FUNCTION session_revoke(p_session uuid, p_user uuid) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = app, pg_temp AS $$
BEGIN
  UPDATE sessions SET revoked_at = now() WHERE id = p_session AND user_id = p_user AND revoked_at IS NULL;
  RETURN FOUND;
END$$;

CREATE FUNCTION session_revoke_all(p_user uuid, p_except uuid) RETURNS int
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = app, pg_temp AS $$
DECLARE n int;
BEGIN
  UPDATE sessions SET revoked_at = now() WHERE user_id = p_user AND revoked_at IS NULL AND id IS DISTINCT FROM p_except;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END$$;

CREATE FUNCTION session_list(p_user uuid)
RETURNS TABLE (id uuid, created_at timestamptz, last_seen_at timestamptz, expires_at timestamptz, user_agent text, ip text, company_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = app, pg_temp AS $$
  SELECT id, created_at, last_seen_at, expires_at, user_agent, ip, company_id FROM sessions
   WHERE user_id = p_user AND revoked_at IS NULL AND expires_at > now() ORDER BY last_seen_at DESC
$$;

-- Tenant admin revokes a member's sessions: only for users who are members of the caller's tenant.
CREATE FUNCTION session_revoke_member(p_user uuid) RETURNS int
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = app, pg_temp AS $$
DECLARE n int;
BEGIN
  IF current_tenant() IS NULL OR NOT EXISTS (SELECT 1 FROM memberships WHERE tenant_id = current_tenant() AND user_id = p_user) THEN
    RAISE EXCEPTION 'NOT_A_MEMBER' USING ERRCODE = '42501';
  END IF;
  UPDATE sessions SET revoked_at = now() WHERE user_id = p_user AND revoked_at IS NULL;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END$$;

-- ---------------------------------------------------------------------------
-- Job queue functions (owned by rar_jobs). Claim skips paused tenants, archived
-- companies and suspended tenants; returns only what the handler needs.
-- ---------------------------------------------------------------------------
CREATE FUNCTION jobs_claim(p_worker text, p_limit int, p_lease_secs int)
RETURNS TABLE (tenant_id uuid, company_id uuid, id uuid, kind text, payload jsonb, actor_user_id uuid, attempts int)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = app, pg_temp AS $$
BEGIN
  RETURN QUERY
  WITH ready AS (
    SELECT j.tenant_id, j.id FROM jobs j
      JOIN tenants t ON t.id = j.tenant_id AND t.state = 'active' AND NOT t.jobs_paused
      LEFT JOIN companies c ON c.tenant_id = j.tenant_id AND c.id = j.company_id
     WHERE (j.state = 'queued' AND j.run_at <= now() OR j.state = 'running' AND j.locked_until < now())
       AND (j.company_id IS NULL OR c.state = 'active')
     ORDER BY j.run_at
     LIMIT p_limit
     FOR UPDATE OF j SKIP LOCKED
  )
  UPDATE jobs j SET state = 'running', attempts = j.attempts + 1, locked_by = p_worker, locked_until = now() + make_interval(secs => p_lease_secs)
    FROM ready WHERE j.tenant_id = ready.tenant_id AND j.id = ready.id
  RETURNING j.tenant_id, j.company_id, j.id, j.kind, j.payload, j.actor_user_id, j.attempts;
END$$;

-- Success, or retry with exponential backoff, or dead-letter after max_attempts.
CREATE FUNCTION jobs_finish(p_tenant uuid, p_id uuid, p_worker text, p_ok boolean, p_error text) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = app, pg_temp AS $$
DECLARE j jobs%ROWTYPE; next_state text;
BEGIN
  SELECT * INTO j FROM jobs WHERE tenant_id = p_tenant AND id = p_id AND locked_by = p_worker AND state = 'running' FOR UPDATE;
  IF NOT FOUND THEN RETURN 'lost_lease'; END IF;
  IF p_ok THEN next_state := 'succeeded';
  ELSIF j.attempts >= j.max_attempts THEN next_state := 'dead';
  ELSE next_state := 'queued';
  END IF;
  UPDATE jobs SET state = next_state, locked_by = NULL, locked_until = NULL,
         last_error = CASE WHEN p_ok THEN NULL ELSE left(p_error, 1000) END,
         run_at = CASE WHEN next_state = 'queued' THEN now() + make_interval(secs => least(3600, (2 ^ j.attempts)::int)) ELSE run_at END,
         finished_at = CASE WHEN next_state IN ('succeeded','dead') THEN now() ELSE NULL END
   WHERE tenant_id = p_tenant AND id = p_id;
  RETURN next_state;
END$$;

-- Outbox relay: turns undispatched events into idempotent jobs ("event:<topic>") in one transaction.
CREATE FUNCTION outbox_relay(p_limit int) RETURNS int
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = app, pg_temp AS $$
DECLARE n int;
BEGIN
  WITH ev AS (
    SELECT tenant_id, id FROM outbox_events WHERE dispatched_at IS NULL ORDER BY created_at LIMIT p_limit FOR UPDATE SKIP LOCKED
  ), marked AS (
    UPDATE outbox_events o SET dispatched_at = now() FROM ev WHERE o.tenant_id = ev.tenant_id AND o.id = ev.id
    RETURNING o.tenant_id, o.company_id, o.id, o.topic, o.payload, o.actor_user_id
  )
  INSERT INTO jobs (tenant_id, company_id, kind, payload, actor_user_id, idempotency_key)
  SELECT tenant_id, company_id, 'event:' || topic, payload || jsonb_build_object('eventId', id), actor_user_id, id::text FROM marked
  ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END$$;

-- ---------------------------------------------------------------------------
-- Ownership and grants for the new functions
-- ---------------------------------------------------------------------------
GRANT CREATE ON SCHEMA app TO rar_auth, rar_jobs;
ALTER FUNCTION rate_hit(text, int, int) OWNER TO rar_auth;
ALTER FUNCTION rate_reset(text) OWNER TO rar_auth;
ALTER FUNCTION session_create(text, text, uuid, int, boolean, text, text) OWNER TO rar_auth;
ALTER FUNCTION session_resolve(text) OWNER TO rar_auth;
ALTER FUNCTION session_set_context(uuid, uuid, uuid, uuid) OWNER TO rar_auth;
ALTER FUNCTION session_mfa_passed(uuid, uuid) OWNER TO rar_auth;
ALTER FUNCTION session_revoke(uuid, uuid) OWNER TO rar_auth;
ALTER FUNCTION session_revoke_all(uuid, uuid) OWNER TO rar_auth;
ALTER FUNCTION session_list(uuid) OWNER TO rar_auth;
ALTER FUNCTION session_revoke_member(uuid) OWNER TO rar_auth;
ALTER FUNCTION jobs_claim(text, int, int) OWNER TO rar_jobs;
ALTER FUNCTION jobs_finish(uuid, uuid, text, boolean, text) OWNER TO rar_jobs;
ALTER FUNCTION outbox_relay(int) OWNER TO rar_jobs;
REVOKE CREATE ON SCHEMA app FROM rar_auth, rar_jobs;

GRANT SELECT, INSERT, UPDATE ON rate_limits TO rar_auth;
GRANT DELETE ON rate_limits TO rar_auth;
GRANT SELECT, INSERT, UPDATE (tenant_id, company_id, last_seen_at, revoked_at, mfa_pending) ON sessions TO rar_auth;
GRANT SELECT ON users, tenants, companies, memberships, membership_scopes TO rar_auth;
GRANT USAGE ON SCHEMA app TO rar_jobs;
GRANT SELECT, INSERT, UPDATE ON jobs TO rar_jobs;
GRANT SELECT, UPDATE (dispatched_at) ON outbox_events TO rar_jobs;
GRANT SELECT ON tenants, companies TO rar_jobs;
GRANT EXECUTE ON FUNCTION current_tenant(), current_company(), current_app_user(), in_company(uuid) TO rar_auth, rar_jobs;

REVOKE ALL ON FUNCTION rate_hit(text, int, int), rate_reset(text), session_create(text, text, uuid, int, boolean, text, text),
  session_resolve(text), session_set_context(uuid, uuid, uuid, uuid), session_mfa_passed(uuid, uuid), session_revoke(uuid, uuid),
  session_revoke_all(uuid, uuid), session_list(uuid), session_revoke_member(uuid), jobs_claim(text, int, int),
  jobs_finish(uuid, uuid, text, boolean, text), outbox_relay(int) FROM PUBLIC;
