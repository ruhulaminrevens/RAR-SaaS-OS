-- Cluster-level roles. Run by the migration/admin connection (needs CREATEROLE; BYPASSRLS needs superuser).
-- Idempotent. Roles:
--   rar_owner : owns every schema object; used only by migrations (NOLOGIN, assumed via SET ROLE)
--   rar_app   : runtime API role; LOGIN, NOBYPASSRLS, minimum table grants
--   rar_auth  : NOLOGIN, BYPASSRLS; owns narrow SECURITY DEFINER identity/session/audit functions
--   rar_worker: job worker login; may only call jobs_claim / jobs_finish / outbox_relay
--   rar_jobs  : NOLOGIN, BYPASSRLS; owns job-queue claim/complete and outbox relay functions
--   rar_ledger: NOLOGIN, NOBYPASSRLS; owns the S210 posting engine functions (RLS still applies)
--   rar_stock : NOLOGIN, NOBYPASSRLS; owns the S220 stock engine functions (RLS still applies)
DO $$BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rar_owner') THEN CREATE ROLE rar_owner NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rar_auth') THEN CREATE ROLE rar_auth NOLOGIN BYPASSRLS; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rar_jobs') THEN CREATE ROLE rar_jobs NOLOGIN BYPASSRLS; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rar_ledger') THEN CREATE ROLE rar_ledger NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rar_stock') THEN CREATE ROLE rar_stock NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rar_app') THEN CREATE ROLE rar_app LOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rar_worker') THEN CREATE ROLE rar_worker LOGIN; END IF;
END$$;
ALTER ROLE rar_app NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
ALTER ROLE rar_worker NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
GRANT rar_auth TO rar_owner;
GRANT rar_jobs TO rar_owner;
GRANT rar_ledger TO rar_owner;
ALTER ROLE rar_ledger NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
GRANT rar_stock TO rar_owner;
ALTER ROLE rar_stock NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
DO $$BEGIN EXECUTE format('GRANT CREATE ON DATABASE %I TO rar_owner', current_database()); END$$;
