import type { PrismaClient } from '@/generated/prisma/client';
import { newClient } from '@/core/db';
import { dbSystem } from '@/core/db/system';

// THE DATABASE OWNER, FOR TESTS ONLY (Knotwork, plan PR #10 section 6; D-246). The running app no longer holds the
// owner's URL: its system login (DATABASE_URL_SYSTEM) is `app_sys`, which crosses workspaces but owns nothing. A few
// things a test does are the owner's alone: emptying every table (TRUNCATE), switching a trigger off to prove it
// matters, making a throwaway role. Those go through this client.
//
// TEST_OWNER_URL is read here and in e2e/ and nowhere under src/ or scripts/ (tests/knotwork/runtime-roles.test.ts
// holds that). Unset, this is the system client, as before: with RLS off and on CI's `enforce` leg the system login
// still is the owner, so nothing changes there.
export const TEST_OWNER_URL = process.env.TEST_OWNER_URL || undefined;
export const dbOwner: PrismaClient = TEST_OWNER_URL ? newClient(TEST_OWNER_URL, 2) : dbSystem;
/** One statement as the owner (DDL, TRUNCATE). */
export const ownerSql = (q: string) => dbOwner.$executeRawUnsafe(q);
