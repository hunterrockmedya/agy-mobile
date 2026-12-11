import { parsePairingInput, toHttpUrl, type PairingPayload, type SavedDevice } from '@agy-mobile/shared';

const DEVICES_KEY = 'agy_mobile_devices_v1';
const ACTIVE_ID_KEY = 'agy_mobile_active_device_v1';

export function loadDevices(): SavedDevice[] {
  try {
    const raw = localStorage.getItem(DEVICES_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function saveDevices(devices: SavedDevice[]): void {
  localStorage.setItem(DEVICES_KEY, JSON.stringify(devices));
}

export function getActiveDeviceId(devices: SavedDevice[]): string | null {
  const saved = localStorage.getItem(ACTIVE_ID_KEY);
  if (saved && devices.some((d) => d.id === saved)) return saved;
  return devices[0]?.id ?? null;
}

export function setActiveDeviceId(id: string | null): void {
  if (id) localStorage.setItem(ACTIVE_ID_KEY, id);
  else localStorage.removeItem(ACTIVE_ID_KEY);
}

export function upsertDeviceFromPairing(
  devices: SavedDevice[],
  payload: PairingPayload
): { devices: SavedDevice[]; active: SavedDevice } {
  const serverUrl = toHttpUrl(payload.server || window.location.origin);
  const code = payload.code.trim().toUpperCase();
  const existingIdx = devices.findIndex(
    (d) => d.roomCode === code && toHttpUrl(d.serverUrl) === serverUrl
  );

  const now = Date.now();
  const hasPayloadKey = Boolean(payload.key && payload.key.trim());
  if (existingIdx >= 0) {
    const updated: SavedDevice = {
      ...devices[existingIdx],
      name: payload.name || devices[existingIdx].name,
      serverUrl,
      roomCode: code,
      roomPin: payload.pin.trim(),
      e2eeKey: hasPayloadKey ? payload.key!.trim() : devices[existingIdx].e2eeKey,
      keyMode: hasPayloadKey ? 'shared' : devices[existingIdx].keyMode,
      accessToken: payload.token?.trim() || devices[existingIdx].accessToken,
      lastConnectedAt: now,
    };
    const next = devices.slice();
    next[existingIdx] = updated;
    saveDevices(next);
    setActiveDeviceId(updated.id);
    return { devices: next, active: updated };
  }

  const created: SavedDevice = {
    id: crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`,
    name: payload.name || `PC (${code})`,
    serverUrl,
    roomCode: code,
    roomPin: payload.pin.trim(),
    e2eeKey: hasPayloadKey ? payload.key!.trim() : '',
    ...(hasPayloadKey ? { keyMode: 'shared' as const } : {}),
    accessToken: payload.token?.trim() || undefined,
    addedAt: now,
    lastConnectedAt: now,
  };
  const next = [created, ...devices];
  saveDevices(next);
  setActiveDeviceId(created.id);
  return { devices: next, active: created };
}

export function updateDeviceKey(devices: SavedDevice[], id: string, deviceKey: string): SavedDevice[] {
  const idx = devices.findIndex((d) => d.id === id);
  if (idx < 0) return devices;
  const next = devices.slice();
  next[idx] = {
    ...next[idx],
    e2eeKey: deviceKey,
    keyMode: 'device',
    lastConnectedAt: Date.now(),
  };
  saveDevices(next);
  return next;
}

export function removeDevice(devices: SavedDevice[], id: string): { devices: SavedDevice[]; nextActiveId: string | null } {
  const next = devices.filter((d) => d.id !== id);
  saveDevices(next);
  const nextActiveId = getActiveDeviceId(next);
  setActiveDeviceId(nextActiveId);
  return { devices: next, nextActiveId };
}

export function importPairingFromCurrentUrl(): PairingPayload | null {
  if (!window.location.hash && !window.location.search.includes('code=')) return null;
  const parsed = parsePairingInput(window.location.href);
  if (parsed) {
    // Strip secrets from browser URL immediately
    window.history.replaceState(null, '', window.location.pathname);
  }
  return parsed;
}
