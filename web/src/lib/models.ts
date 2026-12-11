import type { ModelInfo } from '@agy-mobile/shared';

const PREFERRED_MODEL_KEY = 'agy_mobile_preferred_model';

export function loadPreferredModel(): string | null {
  try {
    return localStorage.getItem(PREFERRED_MODEL_KEY);
  } catch {
    return null;
  }
}

export function savePreferredModel(model: string): void {
  try {
    localStorage.setItem(PREFERRED_MODEL_KEY, model);
  } catch {}
}

export function getModelFamily(label: string): string {
  const cleaned = label.replace(/\s*\([^)]+\)\s*$/, '').trim();
  return cleaned || label.trim() || 'Other';
}

export function groupModelsByFamily(
  models: ModelInfo[]
): Array<{ family: string; items: ModelInfo[] }> {
  const groups = new Map<string, ModelInfo[]>();
  for (const m of models) {
    const family = getModelFamily(m.label || m.model);
    let bucket = groups.get(family);
    if (!bucket) {
      bucket = [];
      groups.set(family, bucket);
    }
    bucket.push(m);
  }
  return Array.from(groups, ([family, items]) => ({ family, items }));
}
