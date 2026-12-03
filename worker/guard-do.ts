// The Guard as a Durable Object (one instance, named "guard", in Western
// Europe). All the logic is in worker/guard.ts; this only hands it the
// object's own storage. Workers call its methods directly (RPC).
import { DurableObject } from 'cloudflare:workers';
import { GuardCore, type GuardStore } from './guard.ts';
import { GlaudAuthCore, type AuthStore } from './glaud-auth.ts';

export class Guard extends DurableObject {
  private core: GuardCore;
  private glaud: GlaudAuthCore;

  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env as never);
    this.core = new GuardCore(ctx.storage as unknown as GuardStore, () => Date.now());
    this.glaud = new GlaudAuthCore(ctx.storage as unknown as AuthStore);
  }

  hit(key: string, limit: number, windowS: number) { return this.core.hit(key, limit, windowS); }
  claim(key: string, ttlS: number, value?: string) { return this.core.claim(key, ttlS, value); }
  held(key: string) { return this.core.held(key); }
  settle(key: string, value: string, ttlS: number) { return this.core.settle(key, value, ttlS); }
  release(key: string) { return this.core.release(key); }
  sessionCreate(ttlS: number) { return this.core.sessionCreate(ttlS); }
  sessionCheck(id: string) { return this.core.sessionCheck(id); }
  sessionEnd(id: string) { return this.core.sessionEnd(id); }
  sessionEndAll() { return this.core.sessionEndAll(); }
  sweep() { return this.core.sweep(); }
  glaudPublicKey() { return this.glaud.publicKey(); }
  glaudProof(email: string, purpose: 'session' | 'admission') { return this.glaud.proof(email, purpose); }
  glaudIssue(email: string) { return this.glaud.issue(email); }
  glaudVerify(email: string, challenge: string, code: string) { return this.glaud.verify(email, challenge, code); }
  glaudSession(token: string) { return this.glaud.session(token); }
  glaudEnd(token: string) { return this.glaud.end(token); }
  glaudSweep() { return this.glaud.sweep(); }
  glaudAction(email: string, purpose: 'request' | 'site-admin', method: string, path: string, body: string) { return this.glaud.action(email, purpose, method, path, body); }
  glaudRequestIssue(email: string) { return this.glaud.issue(email, 'request'); }
  glaudRequestVerify(email: string, challenge: string, code: string) { return this.glaud.verify(email, challenge, code, 'request'); }
}
