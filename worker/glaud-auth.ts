/** Email codes and opaque sessions, held by the private `glaud-auth` Durable Object. */
export interface AuthStore {
  get<T>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<unknown>;
  list<T>(options: { prefix: string }): Promise<Map<string, T>>;
}
type Key = { private: string; public: string };
type Challenge = { email: string; hash: string; expires: number; tries: number; flow?: string };
type Session = { email: string; expires: number; created: number };
type Counter = { count: number; next: number; expires: number };
export interface EmailAuthRpc {
  glaudPublicKey(): Promise<string>;
  glaudProof(email: string, purpose: 'session' | 'admission'): Promise<string>;
  glaudIssue(email: string): Promise<{ challenge: string; code: string } | null>;
  glaudVerify(email: string, challenge: string, code: string): Promise<string | null>;
  glaudSession(token: string): Promise<string | null>;
  glaudEnd(token: string): Promise<void>;
  glaudSweep(): Promise<number>;
  glaudAction?(email: string, purpose: 'request' | 'site-admin', method: string, path: string, body: string): Promise<string>;
  glaudRequestIssue?(email: string): Promise<{ challenge: string; code: string } | null>;
  glaudRequestVerify?(email: string, challenge: string, code: string): Promise<string | null>;
}
const bytes = (s: string) => new TextEncoder().encode(s);
const b64 = (data: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(data)));
const b64url = (data: ArrayBuffer) => b64(data).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const decode = (s: string) => Uint8Array.from(atob(s), c => c.charCodeAt(0));
const random = () => [...crypto.getRandomValues(new Uint8Array(32))].map(n => n.toString(16).padStart(2, '0')).join('');
const hash = async (s: string) => b64url(await crypto.subtle.digest('SHA-256', bytes(s)));
const equal = (a: string, b: string) => { let difference = a.length ^ b.length; for (let n = 0; n < Math.max(a.length, b.length); n++) difference |= (a.charCodeAt(n) || 0) ^ (b.charCodeAt(n) || 0); return difference === 0; };
export const normalizeEmail = (s: unknown) => {
  const email = typeof s === 'string' ? s.trim().toLowerCase() : '';
  return email.length <= 254 && /^[a-z0-9._%+\-]+@[a-z0-9.\-]+\.[a-z]{2,63}$/.test(email) ? email : null;
};

export class GlaudAuthCore {
  private keyReady?: Promise<{ key: CryptoKey; pem: string }>;
  private tail: Promise<unknown> = Promise.resolve();
  private storage: AuthStore;
  private now: () => number;
  constructor(storage: AuthStore, now = () => Date.now()) { this.storage = storage; this.now = now; }
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.tail.then(fn, fn); this.tail = result.catch(() => {}); return result;
  }
  private keys() {
    return this.keyReady ??= (async () => {
      let record = await this.storage.get<Key>('glaud:key');
      if (!record) {
        const keys = await crypto.subtle.generateKey({ name: 'RSA-PSS', modulusLength: 2048,
          publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']) as CryptoKeyPair;
        record = { private: b64(await crypto.subtle.exportKey('pkcs8', keys.privateKey)),
          public: b64(await crypto.subtle.exportKey('spki', keys.publicKey)) };
        await this.storage.put('glaud:key', record);
      }
      const key = await crypto.subtle.importKey('pkcs8', decode(record.private), { name: 'RSA-PSS', hash: 'SHA-256' }, false, ['sign']);
      return { key, pem: `-----BEGIN PUBLIC KEY-----\n${record.public.match(/.{1,64}/g)!.join('\n')}\n-----END PUBLIC KEY-----\n` };
    })();
  }
  async publicKey() { return (await this.keys()).pem; }
  async proof(email: string, purpose: 'session' | 'admission') {
    if (!normalizeEmail(email) || !['session', 'admission'].includes(purpose)) throw new Error('invalid-proof-request');
    const issued = Math.floor(this.now() / 1000);
    const payload = b64url(bytes(JSON.stringify({ iss: 'glaud-email', aud: 'glaud-api', email,
      purpose, iat: issued, exp: issued + 60 })).buffer as ArrayBuffer);
    const signature = await crypto.subtle.sign({ name: 'RSA-PSS', saltLength: 32 }, (await this.keys()).key, bytes(payload));
    return `${payload}.${b64url(signature)}`;
  }
  async action(email: string, purpose: 'request' | 'site-admin', method: string, path: string, body: string) {
    if (!normalizeEmail(email) || !['request', 'site-admin'].includes(purpose) || !['POST', 'GET'].includes(method)
      || !/^\/glaud\/api\/access\/[a-z-]+$/.test(path)) throw new Error('invalid-action');
    const iat = Math.floor(this.now() / 1000);
    const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes(body)))].map(n => n.toString(16).padStart(2, '0')).join('');
    const payload = b64url(bytes(JSON.stringify({ iss: 'glaud-email', aud: 'glaud-api', email, purpose, method, path, digest, iat, exp: iat + 60 })).buffer as ArrayBuffer);
    return `${payload}.${b64url(await crypto.subtle.sign({ name: 'RSA-PSS', saltLength: 32 }, (await this.keys()).key, bytes(payload)))}`;
  }
  issue(email: string, flow = 'login') {
    return this.serial(async () => {
      if (!normalizeEmail(email)) return null;
      const clock = this.now(), emailKey = await hash(email);
      const counter = await this.storage.get<Counter>('glaud:mail:' + emailKey);
      if (counter && counter.expires > clock && (counter.next > clock || counter.count >= 6)) return null;
      const challenge = random();
      let integer = 0;
      do { integer = crypto.getRandomValues(new Uint32Array(1))[0]; } while (integer >= 4200000000);
      const code = String(integer % 100000000).padStart(8, '0');
      const latestKey = 'glaud:latest:' + emailKey + ':' + flow;
      const previous = await this.storage.get<string>(latestKey);
      if (previous) await this.storage.delete('glaud:code:' + previous);
      const id = await hash(challenge);
      await this.storage.put('glaud:code:' + id, { email, flow, hash: await hash(`${challenge}:${email}:${code}`), expires: clock + 600000, tries: 0 });
      await this.storage.put(latestKey, id);
      await this.storage.put('glaud:mail:' + emailKey, { count: counter && counter.expires > clock ? counter.count + 1 : 1,
        next: clock + 60000, expires: counter && counter.expires > clock ? counter.expires : clock + 3600000 });
      return { challenge, code };
    });
  }
  verify(email: string, challenge: string, code: string, flow = 'login') {
    return this.serial(async () => {
      if (!normalizeEmail(email) || !/^[a-f0-9]{64}$/.test(challenge)) return null;
      const id = await hash(challenge), key = 'glaud:code:' + id;
      const entry = await this.storage.get<Challenge>(key);
      if (!entry || entry.expires < this.now() || entry.email !== email || entry.tries >= 5 || (entry.flow || 'login') !== flow) return null;
      entry.tries++;
      if (!/^\d{8}$/.test(code) || !equal(await hash(`${challenge}:${email}:${code}`), entry.hash)) {
        if (entry.tries >= 5) await this.storage.delete(key); else await this.storage.put(key, entry);
        return null;
      }
      await this.storage.delete(key);
      if (flow === 'request') return random(); // verification receipt, never a member session
      const sessions = await this.storage.list<Session>({ prefix: 'glaud:session:' });
      const own = [...sessions].filter(([, value]) => value.email === email).sort((a, b) => a[1].created - b[1].created);
      for (const [key] of own.slice(0, Math.max(0, own.length - 9))) await this.storage.delete(key);
      if (sessions.size >= 1024) { await this.sweep(); if ((await this.storage.list({ prefix: 'glaud:session:' })).size >= 1024) return null; }
      const token = random();
      await this.storage.put('glaud:session:' + await hash(token), { email, created: this.now(), expires: this.now() + 7 * 86400000 });
      return token;
    });
  }
  async session(token: string) {
    if (!/^[a-f0-9]{64}$/.test(token)) return null;
    const key = 'glaud:session:' + await hash(token), session = await this.storage.get<Session>(key);
    if (!session) return null;
    if (session.expires < this.now()) { await this.storage.delete(key); return null; }
    return this.proof(session.email, 'session');
  }
  async end(token: string) { if (/^[a-f0-9]{64}$/.test(token)) await this.storage.delete('glaud:session:' + await hash(token)); }
  async sweep() {
    let count = 0;
    for (const prefix of ['glaud:code:', 'glaud:mail:', 'glaud:session:']) {
      for (const [key, entry] of await this.storage.list<{ expires: number }>({ prefix })) {
        if (entry.expires < this.now()) { await this.storage.delete(key); count++; }
      }
    }
    for (const [key, id] of await this.storage.list<string>({ prefix: 'glaud:latest:' })) {
      if (!await this.storage.get('glaud:code:' + id)) await this.storage.delete(key);
    }
    return count;
  }
}
