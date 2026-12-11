import test from 'node:test';
import assert from 'node:assert/strict';
import {
  generateE2EEKey,
  generateEcdhKeyPair,
  deriveEcdhSharedKey,
  encryptJson,
  decryptJson,
  keyFingerprint,
  buildPairingUrl,
  parsePairingInput,
  generateRoomCode,
  generatePin,
  toHttpUrl,
  toWsUrl,
} from './crypto.js';

test('E2EE encrypt/decrypt round-trip with Unicode and nested payload', async () => {
  const key = generateE2EEKey();
  const payload = {
    type: 'rpc_response',
    id: 'req-42',
    result: {
      title: 'Türkçe karakter testi: ğüşöçı İÖÜ',
      nested: [1, true, { code: 'console.log("merhaba")' }],
    },
  };

  const envelope = await encryptJson(payload, key);
  assert.equal(envelope.type, 'e2ee');
  assert.equal(envelope.v, 1);
  assert.ok(envelope.iv.length > 10);
  assert.ok(envelope.ct.length > 10);

  const decrypted = await decryptJson<typeof payload>(envelope, key);
  assert.deepEqual(decrypted, payload);
});

test('E2EE fails with wrong key or tampered ciphertext', async () => {
  const key1 = generateE2EEKey();
  const key2 = generateE2EEKey();
  const envelope = await encryptJson({ hello: 'world' }, key1);

  await assert.rejects(() => decryptJson(envelope, key2));

  const tampered = {
    ...envelope,
    ct: envelope.ct.slice(0, -2) + (envelope.ct.endsWith('AA') ? 'BB' : 'AA'),
  };
  await assert.rejects(() => decryptJson(tampered, key1));
});

test('keyFingerprint produces stable 8-hex-char identifier', async () => {
  const key = generateE2EEKey();
  const fp1 = await keyFingerprint(key);
  const fp2 = await keyFingerprint(key);
  assert.equal(fp1, fp2);
  assert.match(fp1, /^[0-9A-F]{8}$/);
});

test('buildPairingUrl stores secrets in hash fragment, never query string', () => {
  const key = generateE2EEKey();
  const code = generateRoomCode();
  const pin = generatePin();
  assert.match(code, /^AGY-[A-Z0-9]{6}$/);
  assert.match(pin, /^\d{6}$/);

  const url = buildPairingUrl('https://agy.example.com', {
    code,
    pin,
    key,
    token: 'secret-token',
    name: 'Work Laptop',
  });

  const parsedUrl = new URL(url);
  assert.equal(parsedUrl.pathname, '/app');
  assert.equal(parsedUrl.search, '');
  assert.ok(parsedUrl.hash.startsWith('#'));

  const parsed = parsePairingInput(url);
  assert.ok(parsed);
  assert.equal(parsed.code, code);
  assert.equal(parsed.pin, pin);
  assert.equal(parsed.key, key);
  assert.equal(parsed.token, 'secret-token');
  assert.equal(parsed.name, 'Work Laptop');
  assert.equal(parsed.server, 'https://agy.example.com');
});

test('ECDH P-256 key agreement derives identical 256-bit key and encrypts with sid', async () => {
  const mobile = await generateEcdhKeyPair();
  const desktop = await generateEcdhKeyPair();

  const mobileKey = await deriveEcdhSharedKey(mobile.privateKey, desktop.publicJwk);
  const desktopKey = await deriveEcdhSharedKey(desktop.privateKey, mobile.publicJwk);

  assert.equal(mobileKey, desktopKey);
  assert.ok(mobileKey.length >= 43);

  const msg = { type: 'rpc_request', id: 'ecdh-1', method: 'getAllTrajectories' };
  const envelope = await encryptJson(msg, mobileKey, 'sid-test-1');
  assert.equal(envelope.sid, 'sid-test-1');

  const decrypted = await decryptJson<typeof msg>(envelope, desktopKey);
  assert.deepEqual(decrypted, msg);
});

test('toHttpUrl and toWsUrl strip trailing /app and /pwa paths', () => {
  assert.equal(toHttpUrl('https://agymobile.cv/app/'), 'https://agymobile.cv');
  assert.equal(toHttpUrl('https://agymobile.cv/pwa'), 'https://agymobile.cv');
  assert.equal(toWsUrl('https://agymobile.cv/app'), 'wss://agymobile.cv');
  assert.equal(toWsUrl('https://agymobile.cv/pwa/'), 'wss://agymobile.cv');

  const pairing = buildPairingUrl('https://agymobile.cv/app', {
    code: 'AGY-234567',
    pin: '123456',
  });
  assert.equal(new URL(pairing).pathname, '/app');
});
