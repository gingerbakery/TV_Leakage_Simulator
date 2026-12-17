import { expandBlockerGroups } from './blocker-groups'
import type { LeakPreviewBlocker } from './leak-preview-model'

/** Compare analysis values independently of JSON property insertion order.
 * Arrays retain their order: emitter/transform ordering can affect execution.
 */
export function previewSignature(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => {
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      return Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
    }
    return item
  })
}

/** Only settings consumed by full-detail Preview affect its saved evidence. */
export function previewPrecisionConfig(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(['max_depth', 'epsilon_mm', 'k_abs', 'k_brdf',
    'angle_dependent_reflectance', 'min_energy', 'min_energy_basis', 'termination_mode',
    'store_ray_paths', 'max_stored_paths', 'compute_backend'].map(key =>
    [key, key === 'max_stored_paths' && typeof value[key] === 'number' ? Math.min(4000, value[key]) : value[key]]))
}

export function samePreviewSignature(a: string | null, b: string | null): boolean {
  if (a === b) return true
  if (!a || !b) return false
  try {
    const normalize = (signature: string) => {
      const value = JSON.parse(signature)
      if (value?.precisionConfig) value.precisionConfig = previewPrecisionConfig(value.precisionConfig)
      // Preview supplies its own total budget and only consumes emitter counts
      // as allocation weights. A proportional forward budget change is equivalent.
      if (Array.isArray(value?.existingEmitters) && value.existingEmitters.length > 0) {
        const weights = value.existingEmitters.map((emitter: Record<string, unknown>) => Math.max(1, Number(emitter.ray_count)))
        const total = weights.reduce((sum: number, weight: number) => sum + weight, 0)
        if (!Number.isFinite(total)) return signature
        value.existingEmitters = value.existingEmitters.map((emitter: Record<string, unknown>, index: number) =>
          ({ ...emitter, ray_count: weights[index] / total }))
      }
      return previewSignature(value)
    }
    return normalize(a) === normalize(b)
  } catch {
    return false
  }
}

export function previewBlockerInputs(blockers: LeakPreviewBlocker[]) {
  return expandBlockerGroups(blockers).map(({ visible: _visible, label: _label, ...blocker }) => blocker)
}

export function previewBlockersChanged(signature: string | null, blockers: LeakPreviewBlocker[]): boolean {
  if (!signature) return false
  try {
    const saved = JSON.parse(signature)?.blockers
    return Array.isArray(saved) && previewSignature(saved) !== previewSignature(previewBlockerInputs(blockers))
  } catch {
    return false
  }
}
