import crypto from 'crypto';
import type Database from 'better-sqlite3';
import type { NextFunction, Request, Response } from 'express';
import type { AuthStatus } from '../../shared/schemas/trading';

interface CredentialRow {
  password_hash: string;
  salt: string;
  created_at: number;
}

interface LoginThrottleEntry {
  failedCount: number;
  windowStartedAt: number;
  lockedUntil: number;
}

export class AuthService {
  private readonly sessionSigningKey: Buffer;
  private readonly tokenTtlMs = 12 * 60 * 60 * 1000;
  private readonly maxFailedAttempts = 5;
  private readonly throttleWindowMs = 15 * 60 * 1000;
  private readonly loginThrottle = new Map<string, LoginThrottleEntry>();

  constructor(
    private readonly db: Database.Database,
    private readonly envSecret: string
  ) {
    const trimmed = envSecret.trim();
    this.sessionSigningKey =
      trimmed.length > 0
        ? crypto.createHash('sha256').update(`apexsleeve-session-key:${trimmed}`).digest()
        : crypto.randomBytes(32);
  }

  public checkLoginRateLimit(clientKey: string): { allowed: boolean; retryAfterSec: number } {
    const now = Date.now();
    const entry = this.loginThrottle.get(clientKey);
    if (!entry) {
      return { allowed: true, retryAfterSec: 0 };
    }
    if (entry.lockedUntil > now) {
      return {
        allowed: false,
        retryAfterSec: Math.max(1, Math.ceil((entry.lockedUntil - now) / 1000)),
      };
    }
    if (now - entry.windowStartedAt > this.throttleWindowMs) {
      this.loginThrottle.delete(clientKey);
    }
    return { allowed: true, retryAfterSec: 0 };
  }

  private recordLoginFailure(clientKey: string): void {
    const now = Date.now();
    const existing = this.loginThrottle.get(clientKey);
    if (!existing || now - existing.windowStartedAt > this.throttleWindowMs) {
      this.loginThrottle.set(clientKey, {
        failedCount: 1,
        windowStartedAt: now,
        lockedUntil: 0,
      });
      return;
    }
    const nextCount = existing.failedCount + 1;
    this.loginThrottle.set(clientKey, {
      failedCount: nextCount,
      windowStartedAt: existing.windowStartedAt,
      lockedUntil: nextCount >= this.maxFailedAttempts ? now + this.throttleWindowMs : 0,
    });
  }

  private clearLoginFailures(clientKey: string): void {
    this.loginThrottle.delete(clientKey);
  }

  private getStoredCredential(): CredentialRow | undefined {
    return this.db
      .prepare('SELECT password_hash, salt, created_at FROM auth_credentials WHERE id = 1')
      .get() as CredentialRow | undefined;
  }

  public getStatus(authHeader?: string): AuthStatus {
    const hasEnv = this.envSecret.trim().length > 0;
    const stored = this.getStoredCredential();
    const configured = hasEnv || Boolean(stored);
    const source: AuthStatus['source'] = hasEnv
      ? 'ENV'
      : stored
        ? 'CLAIMED'
        : 'UNCONFIGURED';
    const authenticated = this.verifyAuthorizationHeader(authHeader);
    return { configured, source, authenticated };
  }

  public claimInitialPasscode(passcode: string): { token: string } {
    if (this.envSecret.trim().length > 0) {
      throw new Error('APP_AUTH_SECRET is managed by environment variables');
    }
    const existing = this.getStoredCredential();
    if (existing) {
      throw new Error('Operator passcode has already been claimed');
    }
    if (passcode.trim().length < 6) {
      throw new Error('Passcode must be at least 6 characters');
    }

    const salt = crypto.randomBytes(16).toString('hex');
    const derived = crypto.scryptSync(passcode, salt, 64).toString('hex');
    this.db
      .prepare(
        'INSERT INTO auth_credentials (id, password_hash, salt, created_at) VALUES (1, ?, ?, ?)'
      )
      .run(derived, salt, Date.now());

    return { token: this.issueSessionToken() };
  }

  public login(passcode: string, clientKey: string = 'default'): { token: string } | null {
    if (this.envSecret.trim().length > 0) {
      if (this.safeEqual(passcode, this.envSecret)) {
        this.clearLoginFailures(clientKey);
        return { token: this.issueSessionToken() };
      }
      this.recordLoginFailure(clientKey);
      return null;
    }

    const stored = this.getStoredCredential();
    if (!stored) {
      this.recordLoginFailure(clientKey);
      return null;
    }

    const derived = crypto.scryptSync(passcode, stored.salt, 64).toString('hex');
    if (this.safeEqual(derived, stored.password_hash)) {
      this.clearLoginFailures(clientKey);
      return { token: this.issueSessionToken() };
    }
    this.recordLoginFailure(clientKey);
    return null;
  }

  public verifyAuthorizationHeader(header?: string): boolean {
    if (!header || !header.startsWith('Bearer ')) {
      return false;
    }
    const token = header.slice('Bearer '.length).trim();
    if (!token) {
      return false;
    }

    // Allow direct APP_AUTH_SECRET Bearer token for automated Tailscale / CLI calls
    if (this.envSecret.trim().length > 0 && this.safeEqual(token, this.envSecret)) {
      return true;
    }

    return this.verifySessionToken(token);
  }

  public requireAuth = (req: Request, res: Response, next: NextFunction): void => {
    const status = this.getStatus(req.header('authorization'));
    if (!status.configured) {
      res.status(401).json({
        error: 'Operator passcode not configured yet. Claim a passcode to enable write actions.',
        code: 'AUTH_SETUP_REQUIRED',
      });
      return;
    }
    if (!status.authenticated) {
      res.status(401).json({
        error: 'Authentication required for write operations.',
        code: 'UNAUTHORIZED',
      });
      return;
    }
    next();
  };

  private issueSessionToken(): string {
    const exp = Date.now() + this.tokenTtlMs;
    const nonce = crypto.randomBytes(12).toString('hex');
    const payload = `${exp}.${nonce}`;
    const sig = crypto
      .createHmac('sha256', this.sessionSigningKey)
      .update(payload)
      .digest('hex');
    return `${payload}.${sig}`;
  }

  private verifySessionToken(token: string): boolean {
    const parts = token.split('.');
    if (parts.length !== 3) {
      return false;
    }
    const [expStr, nonce, sig] = parts;
    const exp = Number(expStr);
    if (!Number.isFinite(exp) || Date.now() > exp || !nonce) {
      return false;
    }
    const payload = `${expStr}.${nonce}`;
    const expectedSig = crypto
      .createHmac('sha256', this.sessionSigningKey)
      .update(payload)
      .digest('hex');
    return this.safeEqual(sig, expectedSig);
  }

  private safeEqual(a: string, b: string): boolean {
    const bufA = Buffer.from(a, 'utf8');
    const bufB = Buffer.from(b, 'utf8');
    if (bufA.length !== bufB.length) {
      return false;
    }
    return crypto.timingSafeEqual(bufA, bufB);
  }
}
