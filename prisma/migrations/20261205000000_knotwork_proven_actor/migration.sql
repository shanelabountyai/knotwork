-- Knotwork: a Postgres login per partner, step 5 of the plan (docs/knotwork/PER-PERSON-DB-ROLES-PLAN.md, section 3,
-- "How the guards change"): GUARDS ON. Closes finding 1 of D-172 for raw SQL on the app's logins: a request is born,
-- approved, declined or withdrawn only with a signature that the acting partner's own database login made through
-- knotwork_sign (step 4), for this request and this exact content, in the last 10 minutes, and never used before.
--
-- One new trigger, after the existing three (Postgres fires same-event triggers in name order: "ConsentRequest_guard",
-- "ConsentRequest_insert_guard", "ConsentRequest_partner_guard", then this one), so every old refusal still comes first
-- with its old sentence. No existing function, trigger or grant is replaced, dropped or altered (D-196). Nothing here is
-- in the Prisma schema. Hand-written (D-04).
--
-- SECURITY DEFINER, owned by the owner: the writer (the app's login) has no right on knotwork_private, and must not.
-- Pinned search_path, pg_temp last (D-209).
--
-- | moment                     | needs                                                                               |
-- | insert                     | the proposer's unused 'propose' signature; the proposer an owner of the workspace   |
-- | pending -> approved, solo  | the proposer's 'propose' signature of this content (consumed at insert)             |
-- | pending -> approved        | the decider's unused 'approve' signature, and the proposer's 'propose' of this      |
-- |                            | content                                                                             |
-- | pending -> declined        | the decider's unused 'decline' signature                                           |
-- | pending -> withdrawn       | the proposer's unused 'withdraw' signature                                         |
-- | pending -> expired         | nothing: the sweep has no person, and expiry executes nothing                       |
-- | any update                 | "summary" never changes (the digest covers it; nothing pinned it before)            |
--
-- A signature counts only while its login is still enrolled, active, for the request's workspace: after the operator's
-- reset or sweep, a signature made with the old login no longer counts (the reset also deletes the unused ones).

CREATE FUNCTION knotwork_request_proven_actor() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  d   text;
  t   timestamptz := clock_timestamp();
  act text;
  who uuid;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW."summary" IS DISTINCT FROM OLD."summary" THEN
      RAISE EXCEPTION 'knotwork signature: what was proposed cannot be edited' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW."status" = OLD."status" OR NEW."status" = 'expired' THEN
      RETURN NEW;
    END IF;
    -- A row the table's own CHECK constraints refuse is left to them, so their sentence is still the one the writer
    -- sees (a CHECK runs after every BEFORE trigger; none of these four can be deferred). Each condition is exactly the
    -- negation of its constraint, so nothing passes here that the constraint lets through.
    IF NEW."deciderId" = NEW."proposerId"                                                                  -- two_key
       OR (NEW."status" IN ('approved', 'declined') AND (NEW."decidedAt" IS NULL
           OR (NEW."deciderId" IS NULL AND NOT (NEW."solo" AND NEW."status" = 'approved'))))              -- decided
       OR ((NEW."status" = 'approved') <> (NEW."executedAt" IS NOT NULL))                                  -- executed
       OR (NEW."solo" AND (NEW."status" <> 'approved' OR NEW."deciderId" IS NOT NULL)) THEN               -- solo
      RETURN NEW;
    END IF;
  END IF;

  d := knotwork_request_digest(NEW."id", NEW."orgId", NEW."kind"::text, NEW."proposerId", NEW."payload"::jsonb, NEW."summary");

  -- The proposer's propose signature for this content: consumed now (insert), or already consumed (an approval).
  IF TG_OP = 'INSERT' OR NEW."status" = 'approved' THEN
    IF TG_OP = 'INSERT' AND NOT EXISTS (
      SELECT 1 FROM "Membership" m WHERE m."orgId" = NEW."orgId" AND m."userId" = NEW."proposerId" AND m."role" = 'owner'
    ) THEN
      RAISE EXCEPTION 'knotwork signature: only a partner of this workspace can ask' USING ERRCODE = 'check_violation';
    END IF;
    UPDATE knotwork_private.consent_signature s SET used_at = t
     WHERE s.request_id = NEW."id" AND s.action = 'propose' AND s.user_id = NEW."proposerId" AND s.org_id = NEW."orgId"
       AND s.digest = d
       AND (CASE WHEN TG_OP = 'INSERT' THEN s.used_at IS NULL AND s.signed_at > t - interval '10 minutes' ELSE s.used_at IS NOT NULL END)
       AND EXISTS (SELECT 1 FROM knotwork_private.partner_role r
                    WHERE r.role_name = s.role_name AND r.user_id = s.user_id AND r.org_id = s.org_id AND r.state = 'active');
    IF NOT FOUND THEN
      RAISE EXCEPTION 'knotwork signature: the proposer has not signed this request' USING ERRCODE = 'check_violation';
    END IF;
    IF TG_OP = 'INSERT' OR NEW."solo" THEN
      RETURN NEW;
    END IF;
  END IF;

  -- The person deciding: the decider for an approval or a decline, the proposer for a withdrawal.
  act := CASE NEW."status" WHEN 'approved' THEN 'approve' WHEN 'declined' THEN 'decline' WHEN 'withdrawn' THEN 'withdraw' END;
  who := CASE WHEN NEW."status" = 'withdrawn' THEN OLD."proposerId" ELSE NEW."deciderId" END;
  IF act IS NULL OR who IS NULL THEN
    RAISE EXCEPTION 'knotwork signature: nobody signed this decision' USING ERRCODE = 'check_violation';
  END IF;
  UPDATE knotwork_private.consent_signature s SET used_at = t
   WHERE s.request_id = NEW."id" AND s.action = act AND s.user_id = who AND s.org_id = NEW."orgId" AND s.digest = d
     AND s.used_at IS NULL AND s.signed_at > t - interval '10 minutes'
     AND EXISTS (SELECT 1 FROM knotwork_private.partner_role r
                  WHERE r.role_name = s.role_name AND r.user_id = s.user_id AND r.org_id = s.org_id AND r.state = 'active');
  IF NOT FOUND THEN
    RAISE EXCEPTION 'knotwork signature: % has not signed this %', CASE WHEN act = 'withdraw' THEN 'the proposer' ELSE 'the decider' END, act
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION knotwork_request_proven_actor() FROM PUBLIC;

CREATE TRIGGER "ConsentRequest_proven_actor" BEFORE INSERT OR UPDATE ON "ConsentRequest"
  FOR EACH ROW EXECUTE FUNCTION knotwork_request_proven_actor();
