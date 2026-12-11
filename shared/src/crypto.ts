import type { EcdhPublicJwk, EncryptedEnvelope, PairingPayload } from './protocol.js';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function getSubtleCrypto(): SubtleCrypto {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error('Web Crypto API (crypto.subtle) is not available in this runtime.');
  }
  return subtle;
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  const base64 =
    typeof globalThis.btoa === 'function'
      ? globalThis.btoa(binary)
      : Buffer.from(bytes).toString('base64');
  return base64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function base64UrlToBytes(input: string): Uint8Array {
  const normalized = input.trim().replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (normalized.length % 4)) % 4;
  const padded = normalized + '='.repeat(padLen);
  if (typeof globalThis.atob === 'function') {
    const binary = globalThis.atob(padded);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  }
  return new Uint8Array(Buffer.from(padded, 'base64'));
}

export function generateE2EEKey(): string {
  const bytes = new Uint8Array(32);
  globalThis.crypto.getRandomValues(bytes);
  return bytesToBase64Url(bytes);
}

export async function importAesKey(keyBase64Url: string): Promise<CryptoKey> {
  const raw = base64UrlToBytes(keyBase64Url);
  if (raw.byteLength !== 32) {
    throw new Error(`Invalid E2EE key length: expected 32 bytes, got ${raw.byteLength}.`);
  }
  return getSubtleCrypto().importKey(
    'raw',
    raw as BufferSource,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

export async function keyFingerprint(keyBase64Url: string): Promise<string> {
  const raw = base64UrlToBytes(keyBase64Url);
  const digest = await getSubtleCrypto().digest('SHA-256', raw as BufferSource);
  const bytes = new Uint8Array(digest);
  return Array.from(bytes.slice(0, 4))
    .map((b) => b.toString(16).padStart(2, '0').toUpperCase())
    .join('');
}

export async function generateEcdhKeyPair(): Promise<{
  privateKey: CryptoKey;
  publicJwk: EcdhPublicJwk;
}> {
  const keyPair = await getSubtleCrypto().generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveBits']
  );
  const publicJwk = (await getSubtleCrypto().exportKey(
    'jwk',
    keyPair.publicKey
  )) as unknown as EcdhPublicJwk;
  return { privateKey: keyPair.privateKey, publicJwk };
}

export async function deriveEcdhSharedKey(
  privateKey: CryptoKey,
  peerPublicJwk: EcdhPublicJwk
): Promise<string> {
  const peerKey = await getSubtleCrypto().importKey(
    'jwk',
    peerPublicJwk as never,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    []
  );
  const sharedBits = await getSubtleCrypto().deriveBits(
    { name: 'ECDH', public: peerKey },
    privateKey,
    256
  );
  const digest = await getSubtleCrypto().digest('SHA-256', sharedBits);
  return bytesToBase64Url(new Uint8Array(digest));
}

export async function encryptJson(
  data: unknown,
  keyBase64Url: string,
  sid?: string
): Promise<EncryptedEnvelope> {
  const key = await importAesKey(keyBase64Url);
  const iv = new Uint8Array(12);
  globalThis.crypto.getRandomValues(iv);
  const plaintext = textEncoder.encode(JSON.stringify(data));
  const ciphertext = await getSubtleCrypto().encrypt(
    { name: 'AES-GCM', iv: iv as BufferSource },
    key,
    plaintext as BufferSource
  );
  const envelope: EncryptedEnvelope = {
    type: 'e2ee',
    v: 1,
    iv: bytesToBase64Url(iv),
    ct: bytesToBase64Url(new Uint8Array(ciphertext)),
  };
  if (sid) envelope.sid = sid;
  return envelope;
}

export async function decryptJson<T = unknown>(
  envelope: EncryptedEnvelope,
  keyBase64Url: string
): Promise<T> {
  if (!envelope || envelope.type !== 'e2ee' || envelope.v !== 1) {
    throw new Error('Unsupported encrypted envelope format.');
  }
  const key = await importAesKey(keyBase64Url);
  const iv = base64UrlToBytes(envelope.iv);
  const ct = base64UrlToBytes(envelope.ct);
  const plaintext = await getSubtleCrypto().decrypt(
    { name: 'AES-GCM', iv: iv as BufferSource },
    key,
    ct as BufferSource
  );
  return JSON.parse(textDecoder.decode(plaintext)) as T;
}

export function isEncryptedEnvelope(value: unknown): value is EncryptedEnvelope {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    v.type === 'e2ee' &&
    v.v === 1 &&
    typeof v.iv === 'string' &&
    typeof v.ct === 'string'
  );
}

export function generateRoomCode(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const rand = new Uint8Array(6);
  globalThis.crypto.getRandomValues(rand);
  let suffix = '';
  for (let i = 0; i < 6; i++) {
    suffix += chars.charAt(rand[i] % chars.length);
  }
  return `AGY-${suffix}`;
}

export function generatePin(): string {
  const rand = new Uint32Array(1);
  globalThis.crypto.getRandomValues(rand);
  return String(100000 + (rand[0] % 900000));
}

export function toHttpUrl(url: string): string {
  const trimmed = url.trim().replace(/\/+$/, '').replace(/\/(?:app|pwa)$/i, '');
  if (/^wss:\/\//i.test(trimmed)) return trimmed.replace(/^wss:\/\//i, 'https://');
  if (/^ws:\/\//i.test(trimmed)) return trimmed.replace(/^ws:\/\//i, 'http://');
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
}

export function toWsUrl(url: string): string {
  const trimmed = url.trim().replace(/\/+$/, '').replace(/\/(?:app|pwa)$/i, '');
  if (/^https:\/\//i.test(trimmed)) return trimmed.replace(/^https:\/\//i, 'wss://');
  if (/^http:\/\//i.test(trimmed)) return trimmed.replace(/^http:\/\//i, 'ws://');
  if (/^wss?:\/\//i.test(trimmed)) return trimmed;
  return `wss://${trimmed}`;
}

/**
 * Encodes pairing credentials in the URL hash fragment (#...) so secrets such as
 * the E2EE key, room PIN, and access token are never transmitted in HTTP requests
 * or logged by reverse proxies.
 */
export function buildPairingUrl(baseUrl: string, payload: PairingPayload): string {
  const origin = toHttpUrl(baseUrl);
  const params = new URLSearchParams();
  params.set('code', payload.code);
  params.set('pin', payload.pin);
  if (payload.key) params.set('key', payload.key);
  if (payload.server) params.set('server', toHttpUrl(payload.server));
  if (payload.token) params.set('token', payload.token);
  if (payload.name) params.set('name', payload.name);
  return `${origin}/app#${params.toString()}`;
}

export function parsePairingInput(rawInput: string): PairingPayload | null {
  const input = rawInput.trim();
  if (!input) return null;

  if (input.startsWith('{')) {
    try {
      const parsed = JSON.parse(input) as Partial<PairingPayload>;
      if (parsed.code && parsed.pin) {
        return {
          code: String(parsed.code).trim().toUpperCase(),
          pin: String(parsed.pin).trim(),
          key: parsed.key ? String(parsed.key).trim() : undefined,
          server: parsed.server ? toHttpUrl(String(parsed.server)) : undefined,
          token: parsed.token ? String(parsed.token) : undefined,
          name: parsed.name ? String(parsed.name) : undefined,
        };
      }
    } catch {
      return null;
    }
  }

  try {
    const parsedUrl = new URL(input);
    const fragment = parsedUrl.hash.startsWith('#')
      ? parsedUrl.hash.slice(1)
      : parsedUrl.hash;
    const fragParams = new URLSearchParams(fragment);
    const queryParams = parsedUrl.searchParams;

    const code = fragParams.get('code') || queryParams.get('code') || '';
    const pin = fragParams.get('pin') || queryParams.get('pin') || '';
    const key = fragParams.get('key') || queryParams.get('key') || '';
    if (!code || !pin) return null;

    const server =
      fragParams.get('server') ||
      queryParams.get('server') ||
      parsedUrl.origin;
    const token = fragParams.get('token') || queryParams.get('token') || undefined;
    const name = fragParams.get('name') || queryParams.get('name') || undefined;

    return {
      code: code.trim().toUpperCase(),
      pin: pin.trim(),
      key: key ? key.trim() : undefined,
      server: server ? toHttpUrl(server) : undefined,
      token,
      name,
    };
  } catch {
    // Support bare query/hash parameter string: code=...&pin=...&key=...
    const cleaned = input.replace(/^[#?]/, '');
    const params = new URLSearchParams(cleaned);
    const code = params.get('code');
    const pin = params.get('pin');
    const key = params.get('key');
    if (!code || !pin) return null;
    return {
      code: code.trim().toUpperCase(),
      pin: pin.trim(),
      key: key ? key.trim() : undefined,
      server: params.get('server') ? toHttpUrl(params.get('server')!) : undefined,
      token: params.get('token') || undefined,
      name: params.get('name') || undefined,
    };
  }
}
