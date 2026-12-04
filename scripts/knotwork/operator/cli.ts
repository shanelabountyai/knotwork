// Shared by the operator's command-line scripts: arguments, the connection, the operator's private key, and one way
// of ending. Each script names the environment variable it reads; none of these names is read anywhere under src/.
import { existsSync, readFileSync } from 'node:fs';
import type pg from 'pg';
import { importOperatorPrivateKey } from '@/lib/knotwork/signing/crypto';
import { relayAllowed } from '@/lib/knotwork/signing/relay-guard';
import { devOperatorKey } from './dev-key';
import { connect, OperatorRefusal } from './lib';

export function args(spec: readonly string[], flags: readonly string[] = []): { values: Record<string, string>; flags: Set<string> } {
  const values: Record<string, string> = {};
  const set = new Set<string>();
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const name = a.replace(/^--/, '');
    if (a.startsWith('--') && flags.includes(name)) set.add(name);
    else if (a.startsWith('--') && spec.includes(name) && argv[i + 1] !== undefined) values[name] = argv[++i]!;
    else throw new OperatorRefusal(`Unknown argument: ${a}`);
  }
  return { values, flags: set };
}
export const need = (values: Record<string, string>, name: string) => {
  const v = values[name];
  if (!v) throw new OperatorRefusal(`Missing --${name}`);
  return v;
};

/** The provisioner's URL; where spike N1 failed on the host, the owner's URL goes in the same variable. */
export function provisionerUrl(): string {
  const url = process.env.KNOTWORK_PROVISIONER_URL;
  if (!url) throw new OperatorRefusal('Set KNOTWORK_PROVISIONER_URL to the knotwork_provisioner connection string (or the owner\'s, if the host refused a provisioner: SPIKES.md, N1). Keep it in your shell, not in a file in the repository.');
  return url;
}
export function ownerUrl(): string {
  const url = process.env.KNOTWORK_OWNER_URL;
  if (!url) throw new OperatorRefusal('Set KNOTWORK_OWNER_URL to the database owner\'s connection string. Keep it in your shell, not in a file in the repository.');
  return url;
}

/** The operator's private key from KNOTWORK_OPERATOR_KEY_FILE; or, with --dev-key and a local database only, the public development key. */
export async function operatorKey(url: string, dev: boolean): Promise<CryptoKey> {
  if (dev) {
    if (!relayAllowed(url, process.env)) throw new OperatorRefusal('--dev-key is for a local database only (host localhost or 127.0.0.1, VERCEL unset): the development key is public.');
    return devOperatorKey();
  }
  const file = process.env.KNOTWORK_OPERATOR_KEY_FILE;
  if (!file || !existsSync(file)) throw new OperatorRefusal('Set KNOTWORK_OPERATOR_KEY_FILE to the private key file keygen.ts wrote (or pass --dev-key against a local database).');
  return importOperatorPrivateKey(JSON.parse(readFileSync(file, 'utf8')) as JsonWebKey);
}

/** Runs one command over one connection; a refusal is one line and exit code 1, anything else is a crash. */
export async function main(url: () => string, fn: (c: pg.Client, u: string) => Promise<void>) {
  let c: pg.Client | undefined;
  try {
    const u = url();
    c = await connect(u);
    await fn(c, u);
  } catch (e) {
    if (!(e instanceof OperatorRefusal)) throw e;
    console.error(e.message);
    process.exitCode = 1;
  } finally {
    await c?.end();
  }
}
