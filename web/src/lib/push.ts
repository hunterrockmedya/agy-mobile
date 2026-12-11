import { toHttpUrl, type SavedDevice } from '@agy-mobile/shared';

function urlBase64ToUint8Array(base64String: string): Uint8Array {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; ++i) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

export function isPushSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    'serviceWorker' in navigator &&
    'PushManager' in window &&
    'Notification' in window
  );
}

export function isIosNonStandalone(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  const isIos =
    /iphone|ipad|ipod/i.test(ua) ||
    (/Macintosh/i.test(ua) && navigator.maxTouchPoints > 1);
  const isStandalone =
    window.matchMedia('(display-mode: standalone)').matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true;
  return isIos && !isStandalone;
}

export async function getPushStatus(): Promise<boolean> {
  if (!isPushSupported()) return false;
  try {
    const reg = await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.getSubscription();
    return Boolean(sub);
  } catch {
    return false;
  }
}

export async function subscribeToPush(device: SavedDevice): Promise<boolean> {
  if (!isPushSupported()) throw new Error('Web Push not supported');

  const perm = await Notification.requestPermission();
  if (perm !== 'granted') throw new Error('Notification permission denied');

  const baseUrl = toHttpUrl(device.serverUrl);
  const cfgRes = await fetch(`${baseUrl}/api/config`);
  if (!cfgRes.ok) throw new Error('Could not fetch server push configuration');
  const cfg = (await cfgRes.json()) as { vapidPublicKey?: string };
  if (!cfg.vapidPublicKey) throw new Error('Server VAPID key missing');

  const reg = await navigator.serviceWorker.register('/sw.js');
  await navigator.serviceWorker.ready;

  let sub = await reg.pushManager.getSubscription();
  if (!sub) {
    const keyBytes = urlBase64ToUint8Array(cfg.vapidPublicKey);
    sub = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: keyBytes as BufferSource,
    });
  }

  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (device.accessToken) headers['x-access-token'] = device.accessToken;

  const subRes = await fetch(`${baseUrl}/api/push/subscribe`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      roomCode: device.roomCode,
      roomPin: device.roomPin,
      subscription: sub.toJSON(),
    }),
  });
  if (!subRes.ok) {
    const err = (await subRes.json().catch(() => ({}))) as { error?: string };
    throw new Error(err.error || `Push subscribe failed (${subRes.status})`);
  }
  return true;
}

export async function unsubscribeFromPush(device: SavedDevice): Promise<void> {
  if (!isPushSupported()) return;
  const reg = await navigator.serviceWorker.ready;
  const sub = await reg.pushManager.getSubscription();
  if (!sub) return;

  const baseUrl = toHttpUrl(device.serverUrl);
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (device.accessToken) headers['x-access-token'] = device.accessToken;

  await fetch(`${baseUrl}/api/push/unsubscribe`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      roomCode: device.roomCode,
      roomPin: device.roomPin,
      endpoint: sub.endpoint,
    }),
  }).catch(() => {});
  await sub.unsubscribe().catch(() => {});
}
