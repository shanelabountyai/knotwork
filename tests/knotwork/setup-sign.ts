// THE PARTNER'S SIGNATURE IN TESTS (plan step 5, D-265). Loaded for every test file (vitest setupFiles).
//
// Every designated action now answers its first call with `{ sign: [...] }` and writes nothing: in the app the
// partner's browser then unlocks their database login with the passkey, calls knotwork_sign, and submits again with
// the signed ids. Here the four action modules that hold designated actions are wrapped so a test's plain call does
// the same: on `{ sign }`, the signed-in person signs each request AS THEIR OWN DATABASE LOGIN (a real `kwp_` role, a
// real knotwork_sign call, the real trigger), then the action is called again with `signed`. Only the passkey and the
// unwrap are skipped; those have their own tests (signing-pure, signing-db, e2e/signing.spec.ts).
//
// Nothing is signed that the action did not ask for, and nobody signs who is not signed in: a helper or a stranger
// is refused by the action before it asks. A test that needs the unsigned answer, or to sign as someone else, takes
// the real module with `vi.importActual` (tests/knotwork/proven-actor.test.ts).
import { afterAll, vi } from 'vitest';

type Sign = { requestId: string; action: string; digest: string };
type Logins = typeof import('./signing-logins');

let used = false;
const logins = () => ((used = true), import('./signing-logins') as Promise<Logins>);

function wrap<M extends Record<string, unknown>>(mod: M): M {
  const out: Record<string, unknown> = { ...mod };
  for (const [name, fn] of Object.entries(mod)) {
    if (typeof fn !== 'function' || !('spec' in fn)) continue; // only actions built by orgAction carry a spec
    const action = fn as ((slug: string, input: unknown) => Promise<unknown>) & { spec: unknown };
    out[name] = Object.assign(async (slug: string, input: unknown) => {
      const first = await action(slug, input);
      if (!first || typeof first !== 'object' || !('sign' in first)) return first;
      const signs = (first as { sign: Sign[] }).sign;
      await (await logins()).signAsCurrent(slug, signs);
      return action(slug, withSigned(input, signs.map((s) => s.requestId)));
    }, { spec: action.spec });
  }
  return out as M;
}

function withSigned(input: unknown, ids: string[]): unknown {
  if (input instanceof FormData) {
    const f = new FormData();
    for (const [k, v] of input) f.append(k, v);
    for (const id of ids) f.append('signed[]', id);
    return f;
  }
  return { ...(input as object), signed: ids };
}

vi.mock('@/app/o/[org]/wedding/actions', async (orig) => wrap(await orig<Record<string, unknown>>()));
vi.mock('@/app/o/[org]/wedding/guests/actions', async (orig) => wrap(await orig<Record<string, unknown>>()));
vi.mock('@/app/o/[org]/wedding/life/actions', async (orig) => wrap(await orig<Record<string, unknown>>()));
vi.mock('@/app/o/[org]/wedding/contingency/actions', async (orig) => wrap(await orig<Record<string, unknown>>()));

afterAll(async () => {
  if (used) await (await logins()).dropTestLogins();
});
