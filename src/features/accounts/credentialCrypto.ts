import crypto from 'crypto';
import type { CredentialSource } from '../../../shared/schemas/trading';

export interface BybitCredentialPair {
  apiKey: string;
  apiSecret: string;
}

export interface ResolvedCredentials {
  apiKey: string;
  apiSecret: string;
  apiKeyMasked: string;
  hasCredentials: boolean;
}

const AES_ALGORITHM = 'aes-256-gcm';
const IV_BYTES = 12;

export function deriveEncryptionKey(rawSecret: string): Buffer {
  const trimmed = rawSecret.trim();
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, 'hex');
  }
  return crypto.createHash('sha256').update(`apexsleeve-account-key:${trimmed}`).digest();
}

export function encryptCredentials(pair: BybitCredentialPair, key: Buffer): string {
  if (key.length !== 32) {
    throw new Error('Encryption key must be 32 bytes (256 bits)');
  }
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv(AES_ALGORITHM, key, iv);
  const plaintext = JSON.stringify({
    apiKey: pair.apiKey,
    apiSecret: pair.apiSecret,
  });
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted.toString('hex')}`;
}

export function decryptCredentials(payload: string, key: Buffer): BybitCredentialPair {
  if (key.length !== 32) {
    throw new Error('Encryption key must be 32 bytes (256 bits)');
  }
  const parts = payload.split(':');
  if (parts.length !== 3) {
    throw new Error('Invalid encrypted credential envelope');
  }
  const [ivHex, tagHex, ciphertextHex] = parts;
  const iv = Buffer.from(ivHex, 'hex');
  const authTag = Buffer.from(tagHex, 'hex');
  const ciphertext = Buffer.from(ciphertextHex, 'hex');
  const decipher = crypto.createDecipheriv(AES_ALGORITHM, key, iv);
  decipher.setAuthTag(authTag);
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  const parsed = JSON.parse(decrypted) as Partial<BybitCredentialPair>;
  if (typeof parsed.apiKey !== 'string' || typeof parsed.apiSecret !== 'string') {
    throw new Error('Corrupted credential payload');
  }
  return {
    apiKey: parsed.apiKey,
    apiSecret: parsed.apiSecret,
  };
}

export function maskApiKey(apiKey: string): string {
  const clean = apiKey.trim();
  if (!clean) return '';
  if (clean.length <= 6) {
    return `${clean.slice(0, 2)}••••`;
  }
  if (clean.length <= 10) {
    return `${clean.slice(0, 3)}••••${clean.slice(-2)}`;
  }
  return `${clean.slice(0, 4)}••••${clean.slice(-4)}`;
}

export function resolveAccountCredentials(params: {
  credentialSource: CredentialSource;
  envPrefix: string;
  encryptedCredentials: string | null;
  encryptionKey: Buffer;
  envSource?: NodeJS.ProcessEnv;
}): ResolvedCredentials {
  const envMap = params.envSource ?? process.env;

  if (params.credentialSource === 'ENV') {
    const prefix = params.envPrefix.trim();
    if (!prefix) {
      return { apiKey: '', apiSecret: '', apiKeyMasked: '', hasCredentials: false };
    }
    const apiKey = (envMap[`${prefix}_API_KEY`] ?? '').trim();
    const apiSecret = (envMap[`${prefix}_API_SECRET`] ?? '').trim();
    const hasCredentials = Boolean(apiKey && apiSecret);
    return {
      apiKey: hasCredentials ? apiKey : '',
      apiSecret: hasCredentials ? apiSecret : '',
      apiKeyMasked: hasCredentials ? maskApiKey(apiKey) : '',
      hasCredentials,
    };
  }

  if (params.credentialSource === 'STORED' && params.encryptedCredentials) {
    try {
      const pair = decryptCredentials(params.encryptedCredentials, params.encryptionKey);
      const apiKey = pair.apiKey.trim();
      const apiSecret = pair.apiSecret.trim();
      const hasCredentials = Boolean(apiKey && apiSecret);
      return {
        apiKey: hasCredentials ? apiKey : '',
        apiSecret: hasCredentials ? apiSecret : '',
        apiKeyMasked: hasCredentials ? maskApiKey(apiKey) : '',
        hasCredentials,
      };
    } catch {
      return { apiKey: '', apiSecret: '', apiKeyMasked: '', hasCredentials: false };
    }
  }

  return { apiKey: '', apiSecret: '', apiKeyMasked: '', hasCredentials: false };
}
