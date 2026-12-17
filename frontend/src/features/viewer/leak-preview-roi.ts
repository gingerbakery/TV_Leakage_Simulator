import type { RoiScope } from '@/stores'
import type { LeakPreviewPoint } from '@/features/leak-preview/leak-preview-model'
import { emitterPointInRoi } from './emitter-roi-display'

export const localForwardRoiLabel = 'Preview ROI 국부'
export const precisionPreviewRoiLabel = 'Preview ROI'

export function previewDisplayRois(scopes: RoiScope[]): RoiScope[] {
  return scopes.filter(scope => !(scope.source === 'box' &&
    ((scope.observerView && scope.scopeId.startsWith(localForwardRoiLabel + ' ')) ||
      (scope.emissionOnly && scope.scopeId.startsWith(precisionPreviewRoiLabel + ' ')))))
}

/** Display filtering only: preserve the detection result for ROI toggles. */
export function leakPreviewPointsInRoi(points: LeakPreviewPoint[], scopes: RoiScope[]): LeakPreviewPoint[] {
  const boxes = scopes.flatMap((scope) => scope.active && scope.clipBox ? [scope.clipBox] : [])
  if (boxes.length === 0) return points
  return points.filter((point) => {
    const [x,y,z] = point.surfacePosition ?? point.position
    return emitterPointInRoi({ x, y, z }, boxes)
  })
}
