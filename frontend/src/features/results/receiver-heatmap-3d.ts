import type { RayTraceResult, ReceiverGrid, ReceiverSpec } from '@/api'

import {
  receiverConeLuminanceMultiplier,
  receiverHeatmapColor,
  receiverHeatmapDisplayValues,
} from './receiver-heatmap'

export type ReceiverHeatmap3dColorMode = 'color' | 'mono'

export interface ReceiverHeatmap3dScale {
  minNit: number
  maxNit: number
}

export function receiverHeatmapGridChanged(calculated: ReceiverSpec, current: ReceiverSpec): boolean {
  return calculated.width_mm !== current.width_mm ||
    calculated.height_mm !== current.height_mm ||
    calculated.resolution[0] !== current.resolution[0] ||
    calculated.resolution[1] !== current.resolution[1]
}

export function receiverGridLuminanceValues(
  grid: ReceiverGrid,
  kAbs: number,
  kBrdf: number,
  multiplier = 1,
): number[] {
  const binAreaM2 = Math.max(grid.bin_area_mm2 * 1e-6, 1e-18)
  const scale = (Math.max(0, kAbs) * Math.max(0, kBrdf)) /
    (binAreaM2 * Math.PI)
  return receiverHeatmapDisplayValues(grid).map(
    (value) => value * scale * multiplier,
  )
}

export function receiverHeatmap3dCommonPeak(result: RayTraceResult): number {
  let peak = 0
  for (const receiver of result.receivers) {
    const grid = result.receiver_grids.find((item) => item.receiver_id === receiver.receiver_id)
    if (!grid) continue
    const values = receiverGridLuminanceValues(
      grid,
      result.config.k_abs,
      result.config.k_brdf,
      receiverConeLuminanceMultiplier(receiver.acceptance_angle_deg),
    )
    for (const value of values) peak = Math.max(peak, value)
  }
  return peak
}

export function receiverHeatmap3dRgba(
  values: number[],
  scale: ReceiverHeatmap3dScale,
  colorMode: ReceiverHeatmap3dColorMode = 'color',
): Uint8ClampedArray {
  const pixels = new Uint8ClampedArray(values.length * 4)
  const span = Math.max(scale.maxNit - scale.minNit, 1e-12)
  for (let index = 0; index < values.length; index += 1) {
    const normalized = Math.sqrt(Math.min(1, Math.max(
      0,
      (values[index] - scale.minNit) / span,
    )))
    const gray = Math.round(normalized * 255)
    const [red, green, blue] =
      colorMode === 'mono'
        ? [gray, gray, gray]
        : receiverHeatmapColor(normalized)
    const offset = index * 4
    pixels[offset] = red
    pixels[offset + 1] = green
    pixels[offset + 2] = blue
    pixels[offset + 3] = 255
  }
  return pixels
}
