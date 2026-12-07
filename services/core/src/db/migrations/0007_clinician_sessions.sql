-- Phase 5: clinician backend-for-frontend sessions and OIDC sign-in (ADR-0008 §5, §8).
--
-- The clinician web app holds no token: the core issues an HttpOnly session cookie whose SHA-384
-- hash is stored here. Sessions are organization-scoped rows under FORCE ROW LEVEL SECURITY; the
-- cookie is resolved before the organization is known through a narrow SECURITY DEFINER function
-- owned by glanis_lookup, as for device tokens and link codes (migrations 0005 and 0006).

-- 1. An OpenID Connect identity (issuer, subject) signs in to at most one clinician account.
ALTER TABLE clinicians
  ADD COLUMN oidc_issuer text,
  ADD COLUMN oidc_subject text,
  ADD CONSTRAINT clinicians_oidc_identity_pair CHECK ((oidc_issuer IS NULL) = (oidc_subject IS NULL));
CREATE UNIQUE INDEX clinicians_oidc_identity ON clinicians (oidc_issuer, oidc_subject) WHERE oidc_issuer IS NOT NULL;

-- 2. Server-side sessions. Only the token's hash is stored; revocation and expiry are server-side.
CREATE TABLE clinician_sessions (
  id              text PRIMARY KEY,
  token_hash      text NOT NULL UNIQUE,
  organization_id text NOT NULL REFERENCES organizations(id),
  clinician_id    text NOT NULL REFERENCES clinicians(id),
  method          text NOT NULL CHECK (method IN ('oidc', 'dev')),
  created_at      timestamptz NOT NULL,
  last_seen_at    timestamptz NOT NULL,
  expires_at      timestamptz NOT NULL,
  revoked_at      timestamptz,
  CHECK (expires_at > created_at)
);
CREATE INDEX clinician_sessions_expiry ON clinician_sessions (organization_id, expires_at);

ALTER TABLE clinician_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE clinician_sessions FORCE  ROW LEVEL SECURITY;
CREATE POLICY clinician_sessions_tenant ON clinician_sessions
  FOR ALL
  USING (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''))
  WITH CHECK (organization_id = NULLIF(current_setting('glanis.organization_id', true), ''));
-- The session lookup reads by token hash only, through its SECURITY DEFINER function.
GRANT SELECT ON clinician_sessions TO glanis_lookup;
CREATE POLICY clinician_sessions_lookup ON clinician_sessions FOR SELECT TO glanis_lookup USING (true);

-- 3. OIDC authorization requests in flight. They precede authentication, so they belong to no
--    organization. The browser's login-state cookie carries only a random reference whose hash keys
--    the row; the callback consumes the row once (DELETE ... RETURNING), so a replayed callback fails.
--    previous_session_hash is the token hash of the session the browser held when the sign-in began:
--    the provider's cross-site redirect back carries no SameSite=Strict cookie, so the callback
--    revokes that session from here.
CREATE TABLE oidc_login_states (
  ref_hash      text PRIMARY KEY,
  state         text NOT NULL,
  nonce         text NOT NULL,
  code_verifier text NOT NULL,
  previous_session_hash text,
  created_at    timestamptz NOT NULL,
  expires_at    timestamptz NOT NULL
);
CREATE INDEX oidc_login_states_expiry ON oidc_login_states (expires_at);

-- 4. Pre-organization lookups. Each takes a credential (a hash, a verified OIDC identity or a
--    development account id) and returns only the organization and the principal.
CREATE FUNCTION glanis_lookup_clinician_session(p_token_hash text, p_now timestamptz)
RETURNS TABLE(
  session_id text,
  organization_id text,
  clinician_id text,
  display_name text,
  role text,
  method text,
  created_at timestamptz,
  last_seen_at timestamptz,
  expires_at timestamptz
)
LANGUAGE sql SECURITY DEFINER STABLE AS $$
  SELECT s.id, s.organization_id, c.id, c.display_name, c.role, s.method, s.created_at, s.last_seen_at, s.expires_at
    FROM clinician_sessions s
    JOIN clinicians c ON c.id = s.clinician_id AND c.organization_id = s.organization_id
   WHERE s.token_hash = p_token_hash
     AND s.revoked_at IS NULL
     AND s.expires_at > p_now
     AND c.active;
$$;

CREATE FUNCTION glanis_lookup_clinician_oidc(p_issuer text, p_subject text)
RETURNS TABLE(id text, organization_id text, display_name text, role text)
LANGUAGE sql SECURITY DEFINER STABLE AS $$
  SELECT id, organization_id, display_name, role
    FROM clinicians
   WHERE oidc_issuer = p_issuer AND oidc_subject = p_subject AND active;
$$;

-- Development sign-in reaches only seeded development accounts (those with a development token),
-- never an account provisioned for real use.
CREATE FUNCTION glanis_lookup_dev_clinician(p_clinician_id text)
RETURNS TABLE(id text, organization_id text, display_name text, role text)
LANGUAGE sql SECURITY DEFINER STABLE AS $$
  SELECT id, organization_id, display_name, role
    FROM clinicians
   WHERE id = p_clinician_id AND dev_token IS NOT NULL AND active;
$$;

-- The development account list no longer exposes tokens: the web app signs in by account id.
CREATE FUNCTION glanis_list_dev_clinician_accounts()
RETURNS TABLE(id text, display_name text, role text, organization_name text)
LANGUAGE sql SECURITY DEFINER STABLE AS $$
  SELECT c.id, c.display_name, c.role, o.name AS organization_name
    FROM clinicians c
    JOIN organizations o ON o.id = c.organization_id
   WHERE c.dev_token IS NOT NULL AND c.active
   ORDER BY o.name, c.display_name;
$$;

DO $$
DECLARE
  fn text;
  fns text[] := ARRAY[
    'glanis_lookup_clinician_session(text, timestamptz)',
    'glanis_lookup_clinician_oidc(text, text)',
    'glanis_lookup_dev_clinician(text)',
    'glanis_list_dev_clinician_accounts()'
  ];
BEGIN
  -- As in 0005: the new owner needs CREATE on the schema for the ownership change, only meanwhile.
  EXECUTE format('GRANT CREATE ON SCHEMA %I TO glanis_lookup', current_schema());
  FOREACH fn IN ARRAY fns LOOP
    EXECUTE format('ALTER FUNCTION %I.%s SET search_path = pg_catalog, %I, pg_temp', current_schema(), fn, current_schema());
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %I.%s FROM PUBLIC', current_schema(), fn);
    EXECUTE format('ALTER FUNCTION %I.%s OWNER TO glanis_lookup', current_schema(), fn);
  END LOOP;
  -- The token-listing function from 0005 is replaced by the account list above. It belongs to
  -- glanis_lookup, so it is dropped under that role.
  SET LOCAL ROLE glanis_lookup;
  EXECUTE format('DROP FUNCTION %I.glanis_list_dev_clinicians()', current_schema());
  RESET ROLE;
  EXECUTE format('REVOKE CREATE ON SCHEMA %I FROM glanis_lookup', current_schema());
END $$;
