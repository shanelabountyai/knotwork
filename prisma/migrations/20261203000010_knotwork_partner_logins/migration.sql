-- Knotwork: a Postgres login per partner, step 4 of the plan (docs/knotwork/PER-PERSON-DB-ROLES-PLAN.md, PR #10):
-- schema and enrolment, NOT YET REQUIRED. Nothing in this file refuses anything that was allowed before: no trigger
-- is added to "ConsentRequest", and no existing function, trigger or grant is replaced, dropped or altered (D-196).
-- The trigger that will require a signature (ConsentRequest_proven_actor) is step 5 and is not here (D-217).
-- The two tables at the top are in the Prisma schema; everything under the line is not. Hand-written (D-04).

-- CreateEnum
CREATE TYPE "PartnerEnrolmentState" AS ENUM ('pending', 'approved');

-- CreateTable
CREATE TABLE "PartnerCredential" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "credentialId" TEXT NOT NULL,
    "wrappedKey" TEXT NOT NULL,
    "label" TEXT NOT NULL DEFAULT '',
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PartnerCredential_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PartnerEnrolment" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "sealedKey" TEXT NOT NULL,
    "state" "PartnerEnrolmentState" NOT NULL DEFAULT 'pending',
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decidedAt" TIMESTAMPTZ(6),

    CONSTRAINT "PartnerEnrolment_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "PartnerCredential_credentialId_key" ON "PartnerCredential"("credentialId");

-- CreateIndex
CREATE INDEX "PartnerCredential_userId_idx" ON "PartnerCredential"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "PartnerEnrolment_userId_key" ON "PartnerEnrolment"("userId");

-- AddForeignKey
ALTER TABLE "PartnerCredential" ADD CONSTRAINT "PartnerCredential_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PartnerEnrolment" ADD CONSTRAINT "PartnerEnrolment_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------------------------------------------------
-- Not in the Prisma schema.

-- Both tables hold ciphertext only (a password wrapped under a passkey's key; the same password sealed to the
-- operator's public key). The app's login may write them, so cap what a row can hold.
ALTER TABLE "PartnerCredential" ADD CONSTRAINT "PartnerCredential_size_check" CHECK (length("credentialId") BETWEEN 1 AND 1400 AND length("wrappedKey") BETWEEN 1 AND 400 AND length("label") <= 80);
ALTER TABLE "PartnerEnrolment" ADD CONSTRAINT "PartnerEnrolment_size_check" CHECK (length("sealedKey") <= 800);
-- An approved enrolment keeps no sealed password (the operator's script empties it in the statement that approves).
ALTER TABLE "PartnerEnrolment" ADD CONSTRAINT "PartnerEnrolment_approved_check" CHECK (("state" = 'approved') = ("decidedAt" IS NOT NULL) AND ("state" <> 'approved' OR "sealedKey" = ''));

-- The group every partner login is a member of. A role is not part of a database: it outlives this one, and CI's
-- shadow database replays every migration on the same server, so it is created only if absent.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'knotwork_partner') THEN
    CREATE ROLE knotwork_partner NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
  END IF;
END $$;

-- What only the database's owner (and, by the operator's role script, knotwork_provisioner) may touch. The app's
-- logins get NOTHING here: no USAGE on the schema, no right on either table. It is its own schema so that neither
-- CI's enforce step nor scripts/db-setup.ts, which grant on schema public only, can hand it to the app by accident.
CREATE SCHEMA knotwork_private;
REVOKE ALL ON SCHEMA knotwork_private FROM PUBLIC;

-- Which login is which person, and for WHICH WORKSPACE. One row per login and workspace: a login is good for the
-- workspaces the operator enrolled it for and no other, whatever "Membership" says (the app can write "Membership").
-- No foreign keys on purpose: when a workspace or an account is deleted the row stays until the operator's sweep
-- drops the role with it (the app cannot drop a role and must not be able to).
CREATE TABLE knotwork_private.partner_role (
  role_name   name        NOT NULL,
  user_id     uuid        NOT NULL,
  org_id      uuid        NOT NULL,
  state       text        NOT NULL DEFAULT 'active',
  -- A demo login has a PUBLIC password. Whether a login is one is recorded here, where the app's logins cannot
  -- write, never read from "User"."isDemo" alone: the operator's scripts refuse to give a public password to, or
  -- re-point, a login this table does not mark as a demo, and refuse to enrol a real partner on one that it does.
  demo        boolean     NOT NULL DEFAULT false,
  enrolled_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT partner_role_pkey PRIMARY KEY (role_name, org_id),
  CONSTRAINT partner_role_state_check CHECK (state IN ('active', 'retired')),
  CONSTRAINT partner_role_name_check CHECK (role_name::text = 'kwp_' || replace(user_id::text, '-', ''))
);

-- One row per request, action and user, so one partner cannot occupy another's slot. Written only by knotwork_sign.
-- Nothing reads it yet: the trigger that will is step 5.
CREATE TABLE knotwork_private.consent_signature (
  request_id uuid        NOT NULL,
  action     text        NOT NULL,
  user_id    uuid        NOT NULL,
  org_id     uuid        NOT NULL,
  role_name  name        NOT NULL,
  digest     text        NOT NULL,
  signed_at  timestamptz NOT NULL,
  used_at    timestamptz,
  CONSTRAINT consent_signature_pkey PRIMARY KEY (request_id, action, user_id),
  CONSTRAINT consent_signature_action_check CHECK (action IN ('propose', 'approve', 'decline', 'withdraw')),
  CONSTRAINT consent_signature_digest_check CHECK (digest ~ '^[0-9a-f]{64}$')
);
CREATE INDEX consent_signature_user_idx ON knotwork_private.consent_signature (user_id, signed_at);
REVOKE ALL ON ALL TABLES IN SCHEMA knotwork_private FROM PUBLIC;

-- The digest of a request's content: what a partner signs, and what step 5's trigger will compute again on the row
-- being written. SHA-256 over one fixed text form: the six values as a jsonb array (jsonb prints its keys in one
-- order, with one spacing, whatever order the writer used). It covers "summary", the sentence a partner reads before
-- approving, which no guard pins today. Reads no table; anyone may call it.
CREATE FUNCTION knotwork_request_digest(request_id uuid, org_id uuid, kind text, proposer_id uuid, payload jsonb, summary text)
RETURNS text LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT encode(sha256(convert_to(jsonb_build_array('knotwork request v1', request_id, org_id, kind, proposer_id, payload, summary)::text, 'UTF8')), 'hex')
$$;

-- The one thing a partner login can do. SECURITY DEFINER (the caller has no right on knotwork_private), so it reads
-- session_user, never current_user: inside a definer function current_user is the function's owner, and SET ROLE
-- moves current_user but not session_user. The app's logins, the owner and the provisioner map to no person and are
-- refused; so is a login that is retired, or not enrolled for this workspace.
-- A signature alone changes nothing: it is a row no guard reads until the app's own write arrives (step 5).
CREATE FUNCTION knotwork_sign(action text, org_id uuid, request_id uuid, digest text)
RETURNS timestamptz LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  who knotwork_private.partner_role%ROWTYPE;
  t   timestamptz := clock_timestamp();
BEGIN
  IF action IS NULL OR org_id IS NULL OR request_id IS NULL OR digest IS NULL THEN
    RAISE EXCEPTION 'knotwork sign: every argument is required' USING ERRCODE = 'check_violation';
  END IF;
  SELECT * INTO who FROM knotwork_private.partner_role r WHERE r.role_name = session_user AND r.org_id = knotwork_sign.org_id AND r.state = 'active';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'knotwork sign: this login is not enrolled for that workspace' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF action NOT IN ('propose', 'approve', 'decline', 'withdraw') THEN
    RAISE EXCEPTION 'knotwork sign: unknown action' USING ERRCODE = 'check_violation';
  END IF;
  IF digest !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'knotwork sign: the digest is 64 lowercase hex characters' USING ERRCODE = 'check_violation';
  END IF;
  -- This person's signatures that were never used and have lapsed (10 minutes) are of no further use to anyone.
  DELETE FROM knotwork_private.consent_signature s WHERE s.user_id = who.user_id AND s.used_at IS NULL AND s.signed_at < t - interval '10 minutes';
  -- A small number of unused signatures at a time: a login cannot fill the table.
  IF (SELECT count(*) FROM knotwork_private.consent_signature s WHERE s.user_id = who.user_id AND s.used_at IS NULL) >= 20 THEN
    RAISE EXCEPTION 'knotwork sign: too many signatures are waiting to be used; try again in a few minutes' USING ERRCODE = 'check_violation';
  END IF;
  -- Signing the same request and action again (the content changed, or the first try lapsed) replaces the unused
  -- signature. A used one is never replaced.
  INSERT INTO knotwork_private.consent_signature AS s (request_id, action, user_id, org_id, role_name, digest, signed_at)
  VALUES (knotwork_sign.request_id, knotwork_sign.action, who.user_id, who.org_id, who.role_name, knotwork_sign.digest, t)
  ON CONFLICT ON CONSTRAINT consent_signature_pkey DO UPDATE SET digest = EXCLUDED.digest, org_id = EXCLUDED.org_id, role_name = EXCLUDED.role_name, signed_at = EXCLUDED.signed_at
    WHERE s.used_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'knotwork sign: that signature has already been used' USING ERRCODE = 'check_violation';
  END IF;
  RETURN t;
END;
$$;
-- Functions are executable by everyone by default. This one is for the partner group only.
REVOKE ALL ON FUNCTION knotwork_sign(text, uuid, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION knotwork_sign(text, uuid, uuid, text) TO knotwork_partner;
