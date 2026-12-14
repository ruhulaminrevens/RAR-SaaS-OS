-- Cluster-level roles. Run by the migration/admin connection (needs CREATEROLE; BYPASSRLS needs superuser).
-- :app_password is bound by the migration runner. Idempotent.
DO $$BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rar_owner') THEN CREATE ROLE rar_owner NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rar_auth') THEN CREATE ROLE rar_auth NOLOGIN BYPASSRLS; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rar_app') THEN CREATE ROLE rar_app LOGIN; END IF;
END$$;
ALTER ROLE rar_app NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
GRANT rar_auth TO rar_owner;
DO $$BEGIN EXECUTE format('GRANT CREATE ON DATABASE %I TO rar_owner', current_database()); END$$;
