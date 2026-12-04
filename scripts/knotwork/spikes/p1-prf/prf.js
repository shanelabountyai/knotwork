// Spike P1: WebAuthn PRF on real devices (plan section 3, "The passkey flow"; section 7, step 2).
// The same three moves the enrolment page makes: create with the prf extension; get() with a fixed salt; derive an
// AES-GCM key from the PRF value (HKDF) and prove it wraps and unwraps a test value. Capability flags are not
// trusted: the only test is whether a real value came back and unwrapped (plan, "PRF support").
const out = document.getElementById('out');
const say = (t) => { out.textContent += `${t}\n`; };
const enc = new TextEncoder();
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const SALT = await crypto.subtle.digest('SHA-256', enc.encode('knotwork spike P1 salt v1'));
const KEY = 'knotwork-spike-p1';

const fingerprint = async (prf) => hex(await crypto.subtle.digest('SHA-256', prf)).slice(0, 16);
async function wrappingKey(prf) {
  const base = await crypto.subtle.importKey('raw', prf, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info: enc.encode('knotwork spike P1 wrap v1') }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
const saved = () => { try { return JSON.parse(localStorage.getItem(KEY) ?? 'null'); } catch { return null; } };
const save = (v) => { try { localStorage.setItem(KEY, JSON.stringify(v)); } catch { /* private window: the page still works until it is closed */ } memory = v; };
let memory = saved();

function header() {
  out.textContent = '';
  say(`origin: ${location.origin}   secure context: ${window.isSecureContext}`);
  say(`browser: ${navigator.userAgent}`);
  say('');
}

async function wrapTest(prf) {
  const key = await wrappingKey(prf);
  const state = memory ?? {};
  if (!state.wrapped) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const secret = crypto.getRandomValues(new Uint8Array(32)); // stands in for the database password K
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, secret);
    save({ ...state, wrapped: b64(ct), iv: b64(iv), check: hex(await crypto.subtle.digest('SHA-256', secret)).slice(0, 16) });
    say('P1.c a test secret was wrapped under this PRF value and kept on this page (ciphertext only).');
    return;
  }
  try {
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(state.iv) }, key, unb64(state.wrapped));
    const same = hex(await crypto.subtle.digest('SHA-256', pt)).slice(0, 16) === state.check;
    say(`${same ? 'PASS' : 'FAIL'}  P1.c the secret wrapped earlier unwraps with this PRF value`);
  } catch {
    say('FAIL  P1.c the secret wrapped earlier does NOT unwrap with this PRF value (a different passkey, or a different value for the same passkey)');
  }
}

document.getElementById('create').addEventListener('click', async () => {
  header();
  try {
    const cred = await navigator.credentials.create({ publicKey: {
      rp: { name: 'Knotwork spike P1' },
      user: { id: crypto.getRandomValues(new Uint8Array(16)), name: 'spike-p1@knotwork.test', displayName: 'Knotwork spike P1' },
      challenge: crypto.getRandomValues(new Uint8Array(32)),
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
      extensions: { prf: { eval: { first: SALT } } },
    } });
    const prf = cred.getClientExtensionResults().prf;
    say(`P1.a created. authenticator attachment: ${cred.authenticatorAttachment ?? 'not reported'}; transports: ${(cred.response.getTransports?.() ?? []).join(', ') || 'not reported'}`);
    say(`P1.a prf.enabled reported at creation: ${prf?.enabled ?? 'no prf result at all'}`);
    save({ id: b64(cred.rawId) });
    if (prf?.results?.first) {
      say(`P1.a a PRF value came back AT CREATION. fingerprint: ${await fingerprint(prf.results.first)}`);
      await wrapTest(prf.results.first);
    } else {
      say('P1.a no PRF value at creation (some authenticators give one only on use). Press 2.');
    }
  } catch (e) {
    say(`FAIL  P1.a create was refused: ${e.name}: ${e.message}`);
  }
});

async function use(allowSaved) {
  header();
  if (allowSaved && !memory?.id) return say('No passkey was made on this page yet. Press 1 first, or press 3.');
  try {
    const cred = await navigator.credentials.get({ publicKey: {
      challenge: crypto.getRandomValues(new Uint8Array(32)),
      userVerification: 'required',
      ...(allowSaved && { allowCredentials: [{ type: 'public-key', id: unb64(memory.id) }] }),
      extensions: { prf: { eval: { first: SALT } } },
    } });
    const first = cred.getClientExtensionResults().prf?.results?.first;
    say(`P1.b used a passkey. attachment: ${cred.authenticatorAttachment ?? 'not reported'}; the one made on this page: ${memory?.id === b64(cred.rawId) ? 'yes' : 'no'}`);
    if (!first) return say('FAIL  P1.b NO PRF value came back. Knotwork would refuse this device (Shane\'s answer 2: no recovery code, no server-held password).');
    const fp = await fingerprint(first);
    say(`PASS  P1.b a PRF value came back. fingerprint: ${fp}`);
    if (memory?.lastFp && memory.lastId === b64(cred.rawId)) say(`${memory.lastFp === fp ? 'PASS' : 'FAIL'}  P1.b the same passkey gave the ${memory.lastFp === fp ? 'same' : 'a DIFFERENT'} value as last time on this page (${memory.lastFp})`);
    if (memory?.id === b64(cred.rawId)) await wrapTest(first);
    save({ ...(memory ?? {}), lastFp: fp, lastId: b64(cred.rawId) });
    say('');
    say('To compare two devices that share one synced passkey: press 3 on each and compare the fingerprints by eye.');
  } catch (e) {
    say(`FAIL  P1.b get was refused: ${e.name}: ${e.message}`);
  }
}
document.getElementById('use').addEventListener('click', () => use(true));
document.getElementById('any').addEventListener('click', () => use(false));
document.getElementById('forget').addEventListener('click', () => { try { localStorage.removeItem(KEY); } catch { /* nothing kept */ } memory = null; header(); say('Forgotten. The passkey itself is still in your password manager; delete it there.'); });
