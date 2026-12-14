-- Runtime grants for rar_app. Re-runnable; keep in a separate migration for review.
GRANT USAGE ON SCHEMA app TO rar_app;
GRANT EXECUTE ON FUNCTION app.current_tenant(), app.current_company(), app.current_app_user() TO rar_app;
GRANT EXECUTE ON FUNCTION app.auth_lookup(text), app.user_workspaces(uuid) TO rar_app;
GRANT SELECT (id, email, display_name, state, created_at) ON app.users TO rar_app;
GRANT SELECT ON app.tenants, app.companies, app.branches, app.memberships, app.membership_scopes,
  app.roles, app.role_permissions, app.role_assignments TO rar_app;
GRANT SELECT, INSERT ON app.audit_events TO rar_app;
GRANT SELECT, INSERT ON app.sessions TO rar_app;
GRANT UPDATE (tenant_id, company_id, last_seen_at, revoked_at) ON app.sessions TO rar_app;
