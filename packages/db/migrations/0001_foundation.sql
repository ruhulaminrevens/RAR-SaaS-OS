-- S110/S120 foundation: tenants, companies, branches, identity, memberships, RBAC, sessions, audit.
-- Runs as rar_owner (table owner). The runtime role rar_app is NOT owner and has NOBYPASSRLS.
CREATE SCHEMA app AUTHORIZATION rar_owner;
SET search_path = app;

CREATE FUNCTION current_tenant() RETURNS uuid LANGUAGE sql STABLE AS
$$ SELECT nullif(current_setting('app.tenant_id', true), '')::uuid $$;
CREATE FUNCTION current_company() RETURNS uuid LANGUAGE sql STABLE AS
$$ SELECT nullif(current_setting('app.company_id', true), '')::uuid $$;
CREATE FUNCTION current_app_user() RETURNS uuid LANGUAGE sql STABLE AS
$$ SELECT nullif(current_setting('app.user_id', true), '')::uuid $$;

-- Global identity (not tenant-owned). password_hash is never granted to rar_app.
CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL,
  display_name text NOT NULL,
  password_hash text NOT NULL,
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('active','locked','disabled')),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX users_email_key ON users (lower(email));

CREATE TABLE tenants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9-]{3,40}$'),
  name text NOT NULL,
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('active','suspended')),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE companies (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  code text NOT NULL,
  legal_name text NOT NULL,
  base_currency char(3) NOT NULL DEFAULT 'BDT',
  timezone text NOT NULL DEFAULT 'Asia/Dhaka',
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('active','archived')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (id),
  UNIQUE (tenant_id, code)
);

CREATE TABLE branches (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  code text NOT NULL,
  name text NOT NULL,
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('active','archived')),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, company_id, code),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies(tenant_id, id)
);

CREATE TABLE memberships (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id),
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('active','suspended','revoked')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, user_id)
);

-- Company scope of a membership (S110: "membership_scopes").
CREATE TABLE membership_scopes (
  tenant_id uuid NOT NULL,
  membership_id uuid NOT NULL,
  company_id uuid NOT NULL,
  PRIMARY KEY (tenant_id, membership_id, company_id),
  FOREIGN KEY (tenant_id, membership_id) REFERENCES memberships(tenant_id, id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies(tenant_id, id)
);

CREATE TABLE roles (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  code text NOT NULL,
  name text NOT NULL,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, code)
);

-- permission: catalog code such as "command-center.executive-overview.read", or a
-- module wildcard "command-center.*", or "*" (tenant owner template only).
CREATE TABLE role_permissions (
  tenant_id uuid NOT NULL,
  role_id uuid NOT NULL,
  permission text NOT NULL CHECK (permission ~ '^(\*|[a-z0-9-]+(\.[a-z0-9-]+)*(\.\*)?)$'),
  effect text NOT NULL DEFAULT 'allow' CHECK (effect IN ('allow','deny')),
  PRIMARY KEY (tenant_id, role_id, permission),
  FOREIGN KEY (tenant_id, role_id) REFERENCES roles(tenant_id, id)
);

-- company_id NULL = all companies the membership is scoped to.
CREATE TABLE role_assignments (
  tenant_id uuid NOT NULL,
  membership_id uuid NOT NULL,
  role_id uuid NOT NULL,
  company_id uuid,
  FOREIGN KEY (tenant_id, membership_id) REFERENCES memberships(tenant_id, id),
  FOREIGN KEY (tenant_id, role_id) REFERENCES roles(tenant_id, id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies(tenant_id, id)
);
CREATE UNIQUE INDEX role_assignments_key ON role_assignments (tenant_id, membership_id, role_id, coalesce(company_id, '00000000-0000-0000-0000-000000000000'));

-- Sessions: only a SHA-256 of the opaque token is stored.
CREATE TABLE sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash text NOT NULL UNIQUE,
  csrf_hash text NOT NULL,
  user_id uuid NOT NULL REFERENCES users(id),
  tenant_id uuid,
  company_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies(tenant_id, id)
);

-- Append-only audit trail (rar_app: INSERT/SELECT only).
CREATE TABLE audit_events (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  company_id uuid,
  actor_user_id uuid REFERENCES users(id),
  action text NOT NULL,
  target text,
  request_id text,
  outcome text NOT NULL DEFAULT 'success' CHECK (outcome IN ('success','denied','failure')),
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies(tenant_id, id)
);
CREATE INDEX audit_events_recent ON audit_events (tenant_id, company_id, created_at DESC);

-- Row level security: every tenant-owned table is scoped by app.tenant_id.
DO $$DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['companies','branches','memberships','membership_scopes','roles','role_permissions','role_assignments','audit_events'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_scope ON %I USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant())', t);
  END LOOP;
END$$;
ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenants FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_self ON tenants USING (id = current_tenant());
ALTER TABLE users ENABLE ROW LEVEL SECURITY;
ALTER TABLE users FORCE ROW LEVEL SECURITY;
CREATE POLICY user_visible ON users USING (
  id = current_app_user()
  OR EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = users.id AND m.tenant_id = current_tenant())
);

-- Identity lookups that must work before a tenant is selected. SECURITY DEFINER,
-- owned by rar_auth (NOLOGIN, BYPASSRLS, read-only grants), fixed search_path, narrow outputs.
CREATE FUNCTION auth_lookup(p_email text)
RETURNS TABLE (user_id uuid, password_hash text, display_name text, state text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = app, pg_temp AS $$
  SELECT id, password_hash, display_name, state FROM users WHERE lower(email) = lower(p_email)
$$;

-- Workspaces (tenant + company pairs) the user can enter.
CREATE FUNCTION user_workspaces(p_user uuid)
RETURNS TABLE (tenant_id uuid, tenant_slug text, tenant_name text, company_id uuid, company_code text, company_name text, base_currency char(3))
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = app, pg_temp AS $$
  SELECT t.id, t.slug, t.name, c.id, c.code, c.legal_name, c.base_currency
    FROM memberships m
    JOIN tenants t ON t.id = m.tenant_id AND t.state = 'active'
    JOIN membership_scopes s ON s.tenant_id = m.tenant_id AND s.membership_id = m.id
    JOIN companies c ON c.tenant_id = s.tenant_id AND c.id = s.company_id AND c.state = 'active'
   WHERE m.user_id = p_user AND m.state = 'active'
   ORDER BY t.name, c.legal_name
$$;
REVOKE ALL ON FUNCTION auth_lookup(text), user_workspaces(uuid) FROM PUBLIC;

GRANT USAGE ON SCHEMA app TO rar_auth;
GRANT SELECT ON users, tenants, companies, memberships, membership_scopes TO rar_auth;
GRANT CREATE ON SCHEMA app TO rar_auth;
ALTER FUNCTION auth_lookup(text) OWNER TO rar_auth;
ALTER FUNCTION user_workspaces(uuid) OWNER TO rar_auth;
REVOKE CREATE ON SCHEMA app FROM rar_auth;
