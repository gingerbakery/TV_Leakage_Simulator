import { leakPathPattern, similarLeakPathPatterns } from './leak-path-pattern'
import type { Vec3 } from '@/api'
import { leakPreviewRoiMinimumSizeMm, verifiedLeakPreviewSurfacePoints, type LeakPreviewCandidate, type LeakPreviewPoint, type ObserverProbeSummary } from './leak-preview-model'

export interface ObserverPointSelection { position: Vec3; angles: [number, number] }
const key = (position: Vec3, angles: [number, number]) => JSON.stringify([position, angles])

type Observation = { cell: ObserverProbeSummary['cells'][number]; view: ObserverProbeSummary['views'][number];
  point: LeakPreviewPoint; selection: ObserverPointSelection }
export type ObserverObservationIndex = Map<string, Map<string, Observation>>

/** Build once per result/point array; selecting a Point must not rescan the CAD
 * result or reconstruct endpoint maps for every mouse click. */
export function createObserverObservationIndex(points: LeakPreviewPoint[], summary: ObserverProbeSummary | null): ObserverObservationIndex {
  const index: ObserverObservationIndex = new Map()
  if (!summary) return index
  const endpoints = new Map<string, LeakPreviewPoint[]>()
  for (const point of verifiedLeakPreviewSurfacePoints(points, summary)) {
    if (!point.candidateId || !point.observerAngles) continue
    const identity = key(point.position, point.observerAngles)
    endpoints.set(identity, [...(endpoints.get(identity) ?? []), point])
  }
  for (const cell of summary.cells) {
    const view=summary.views[cell.view_index], position=cell.representative_path?.at(-2)
    if (cell.path_validation?.status !== 'valid' || !view || !position) continue
    const angles: [number,number]=[view.horizontal_deg,view.vertical_deg], identity=key(position,angles)
    for (const point of endpoints.get(identity) ?? []) {
      let entries=index.get(point.candidateId!)
      if (!entries) { entries=new Map(); index.set(point.candidateId!,entries) }
      const previous=entries.get(identity)
      if (!previous || (cell.luminance_nit ?? 0) > (previous.cell.luminance_nit ?? 0)) entries.set(identity,{cell,view,point,selection:{position,angles}})
    }
  }
  return index
}

export function candidateObservations(candidateId: string, points: LeakPreviewPoint[], summary: ObserverProbeSummary | null, index?: ObserverObservationIndex) {
  const entries = (index ?? createObserverObservationIndex(points,summary)).get(candidateId)
  return entries ? [...entries.values()] : []
}

/** Highest retained cell mean, never a claim about untested angles or all paths. */
export function highestObservedLuminance(candidateId: string, points: LeakPreviewPoint[], summary: ObserverProbeSummary | null, index?: ObserverObservationIndex): ObserverPointSelection | null {
  if (summary?.measure !== 'luminance_cd_m2') return null
  const observations = candidateObservations(candidateId, points, summary, index)
  observations.sort((a,b) => (b.cell.luminance_nit ?? 0) - (a.cell.luminance_nit ?? 0))
  return observations[0]?.selection ?? null
}

/** Resolve a transient selection without rewriting grouped/raw optical results. */
export function resolveObserverPoint(candidate: LeakPreviewCandidate | undefined, selection: ObserverPointSelection | null,
  points: LeakPreviewPoint[], summary: ObserverProbeSummary | null, index?: ObserverObservationIndex): LeakPreviewCandidate | undefined {
  if (!candidate || !selection || !summary || !candidate.observerEvidence) return candidate
  const match = (index ?? createObserverObservationIndex(points,summary)).get(candidate.id)?.get(key(selection.position, selection.angles))
  if (!match) return candidate
  const {cell,view} = match
  const center = cell.aperture?.position ?? selection.position
  const resolution = view.grid_resolution ?? [summary.settings.resolution, summary.settings.resolution]
  const footprint = view.observer_center.map((value,i) => value +
    view.u_axis[i]*(cell.column+.5-resolution[0]/2)*view.spacing_mm[0] +
    view.v_axis[i]*(cell.row+.5-resolution[1]/2)*view.spacing_mm[1]) as Vec3
  return { ...candidate, center, representativePath: cell.representative_path,
    apertureId: cell.aperture?.id, aperturePosition: cell.aperture?.position,
    apertureMethod: cell.aperture?.method, apertureVariationMm: cell.aperture?.uncertainty_mm,
    normal: view.direction.map(value => -value) as Vec3, uAxis: view.u_axis, vAxis: view.v_axis,
    widthMm: Math.max(leakPreviewRoiMinimumSizeMm, view.spacing_mm[0]+10),
    heightMm: Math.max(leakPreviewRoiMinimumSizeMm, view.spacing_mm[1]+10),
    peakLuminanceNit: cell.luminance_nit, peakDirectLuminanceNit: cell.direct_luminance_nit,
    peakReflectedLuminanceNit: cell.reflected_luminance_nit,
    observerEvidence: { ...candidate.observerEvidence, horizontalDeg: view.horizontal_deg, verticalDeg: view.vertical_deg,
      direction: view.direction, receiverCenter: footprint, footprintCenter: footprint,
      footprintWidthMm: view.spacing_mm[0], footprintHeightMm: view.spacing_mm[1],
      directCount: cell.direct_count, reflectedCount: cell.reflected_count } }
}

/** Size the receiver from raw cells while retaining the selected path and angle. */
export function withObserverAreaFootprint(candidate: LeakPreviewCandidate, summary: ObserverProbeSummary | null,
  index: ObserverObservationIndex): LeakPreviewCandidate {
  const evidence = candidate.observerEvidence
  const observations = index.get(candidate.id)
  if (!evidence || !summary || !observations?.size) return candidate
  const { horizontalDeg, verticalDeg } = evidence
  const angles: [number, number] = [horizontalDeg, verticalDeg]
  const origin = evidence.footprintCenter ?? evidence.receiverCenter
  const axes = [candidate.uAxis, candidate.vAxis]
  const bounds = axes.map(() => ({ min: Infinity, max: -Infinity }))
  const dot = (a: Vec3, b: Vec3) => a.reduce((sum, value, i) => sum + value * b[i], 0)
  for (const cell of summary.cells) {
    const view = summary.views[cell.view_index]
    const endpoint = cell.representative_path?.at(-2)
    if (cell.path_validation?.status !== 'valid' || !endpoint ||
      view?.horizontal_deg !== horizontalDeg || view.vertical_deg !== verticalDeg ||
      !observations.has(key(endpoint, angles))) continue
    const resolution = view.grid_resolution ?? [summary.settings.resolution, summary.settings.resolution]
    const [width, height] = view.spacing_mm
    const offset = view.observer_center.map((value, i) => value - origin[i] +
      view.u_axis[i] * (cell.column + .5 - resolution[0] / 2) * width +
      view.v_axis[i] * (cell.row + .5 - resolution[1] / 2) * height) as Vec3
    axes.forEach((axis, i) => {
      const center = dot(offset, axis)
      const halfSize = (Math.abs(dot(view.u_axis, axis)) * width + Math.abs(dot(view.v_axis, axis)) * height) / 2
      bounds[i].min = Math.min(bounds[i].min, center - halfSize)
      bounds[i].max = Math.max(bounds[i].max, center + halfSize)
    })
  }
  const [u, v] = bounds
  if (!Number.isFinite(u.min) || !Number.isFinite(v.min)) return candidate
  const footprintCenter = origin.map((value, i) => value + (u.min + u.max) / 2 * candidate.uAxis[i] +
    (v.min + v.max) / 2 * candidate.vAxis[i]) as Vec3
  return { ...candidate, observerEvidence: { ...evidence, footprintCenter,
    footprintWidthMm: u.max - u.min, footprintHeightMm: v.max - v.min } }
}

/** Resolve the clicked sample, or the strongest visible sample at the displayed angle. */
export function resolveDisplayedObserverPoint(candidate: LeakPreviewCandidate | undefined, selection: ObserverPointSelection | null,
  points: LeakPreviewPoint[], summary: ObserverProbeSummary | null, index: ObserverObservationIndex,
  angle?: readonly number[] | null): LeakPreviewCandidate | undefined {
  if (angle === undefined) return resolveObserverPoint(candidate, selection, points, summary, index)
  if (!candidate || !angle) return undefined
  const matches = points.filter(point => point.candidateId === candidate.id &&
    point.observerAngles?.[0] === angle[0] && point.observerAngles?.[1] === angle[1])
  const entries = index.get(candidate.id)
  let best: Observation | undefined
  for (const point of matches) {
    const observation = entries?.get(key(point.position, point.observerAngles!))
    if (!observation) continue
    if (selection && key(selection.position, selection.angles) === key(point.position, point.observerAngles!)) {
      return resolveObserverPoint(candidate, selection, points, summary, index)
    }
    if (!best || (observation.cell.luminance_nit ?? point.relativeStrength) >
      (best.cell.luminance_nit ?? best.point.relativeStrength)) best = observation
  }
  return best && resolveObserverPoint(candidate, best.selection, points, summary, index)
}

/** Collapse visual markers while retaining the original observation for picking. */
export function groupObserverMarkers(
  points: LeakPreviewPoint[], index: ObserverObservationIndex, tolerance: number,
  selectedId: string | null = null, selection: ObserverPointSelection | null = null,
  preferredAngle?: [number, number],
): LeakPreviewPoint[] {
  const selectedKey = selection && key(selection.position, selection.angles)
  const entries = points.map(point => {
    const identity = point.observerAngles && key(point.position, point.observerAngles)
    const cell = point.candidateId && identity ? index.get(point.candidateId)?.get(identity)?.cell : undefined
    return { point, selected: Boolean(selectedKey && point.candidateId === selectedId && identity === selectedKey),
      angleMatch: Boolean(preferredAngle && point.observerAngles?.[0] === preferredAngle[0] && point.observerAngles[1] === preferredAngle[1]),
      path: cell?.representative_path, strength: cell?.luminance_nit ?? point.relativeStrength }
  }).sort((a, b) => Number(b.selected) - Number(a.selected) || Number(b.angleMatch) - Number(a.angleMatch) || b.strength - a.strength)
  const markers: LeakPreviewPoint[] = []
  const buckets = new Map<string, Array<{ pattern: ReturnType<typeof leakPathPattern>; apertureId?: string }>>()
  for (const { point, path } of entries) {
    const pattern = leakPathPattern(path, tolerance)
    if (!pattern || !point.candidateId) {
      markers.push(point)
      continue
    }
    const [x, y, z] = point.position.map(value => Math.floor(value / tolerance))
    let grouped = false
    for (let dx = -1; dx <= 1 && !grouped; dx++) {
      for (let dy = -1; dy <= 1 && !grouped; dy++) {
        for (let dz = -1; dz <= 1 && !grouped; dz++) {
          grouped = (buckets.get(`${point.candidateId}:${x+dx}:${y+dy}:${z+dz}`) ?? []).some(anchor =>
            anchor.apertureId === point.apertureId && similarLeakPathPatterns(anchor.pattern, pattern, tolerance))
        }
      }
    }
    if (grouped) continue
    markers.push(point)
    const bucket = `${point.candidateId}:${x}:${y}:${z}`
    const anchors = buckets.get(bucket)
    if (anchors) anchors.push({ pattern, apertureId: point.apertureId })
    else buckets.set(bucket, [{ pattern, apertureId: point.apertureId }])
  }
  return markers
}

/** Retain one selectable observation per sampled path pattern and direction. */
export function representativeObservations(candidateId: string, index: ObserverObservationIndex) {
  const representatives: Array<{ observation: Observation; pattern: ReturnType<typeof leakPathPattern> }> = []
  for (const observation of index.get(candidateId)?.values() ?? []) {
    const pattern = leakPathPattern(observation.cell.representative_path, 3)
    if (!representatives.some(item =>
      item.observation.view === observation.view && similarLeakPathPatterns(item.pattern, pattern, 3))) {
      representatives.push({ observation, pattern })
    }
  }
  return representatives.map(item => item.observation)
}
