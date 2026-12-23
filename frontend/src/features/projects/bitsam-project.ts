import { isBsdfAsset } from '@/features/materials/bsdf-asset'
import type {
  EmitterAimSpec,
  EmitterSpec,
  RayTraceConfigRequest,
  RayTraceResult,
  ReceiverSpec,
  ScenePayload,
} from '@/api'
import type {
  ActiveCad,
  LinkedSetupSection,
  FaceDisplayColor,
  ComponentTransformRule,
  MaterialAssignment,
  OpticalValueOverride,
  RayPathDisplayFilters,
  RoiClipBox,
  RoiComponentClip,
  RoiScope,
  SavedOpticalProfile,
  Vector3Value,
  WorkspaceProjectState,
  WorkspaceSnapshot,
} from '@/stores'
import { isEmitterAimValid } from '@/features/raytracing/emitter-aim'
import type {
  LeakPreviewBlocker,
  LeakPreviewIgnoreArea,
  LeakPreviewProjectState,
  SavedLeakPreviewResult,
} from '@/features/leak-preview'

export const bitsamFileExtension = '.bitsam'
export const bitsamSchemaVersion = 'bitsam-project.v1'
export const bitsamBsdfSchemaVersion = 'bitsam-project.v1-bsdf1'
export const bitsamPreviewSchemaVersion = 'bitsam-project.v1-preview1'
export const bitsamEscapeSchemaVersion = 'bitsam-project.v1-escape1'
export const bitsamDetailSchemaVersion = 'bitsam-project.v1-detail1'

/** Older builds ignore BSDF references. A distinct schema makes them reject these projects. */
export function projectSchemaVersion(
  workspace: WorkspaceProjectState,
  leakPreviewState?: LeakPreviewProjectState,
) {
  // Preview constraints change physical trace geometry. Older builds must
  // reject, rather than silently run with the apply flag but no saved boxes.
  if (leakPreviewState?.observer?.search_mode === 'full_detail') return bitsamDetailSchemaVersion
  if (leakPreviewState?.detectionMode === 'escape_directions') return bitsamEscapeSchemaVersion
  if (leakPreviewState) return bitsamPreviewSchemaVersion
  return (workspace.bsdfAssets?.length || workspace.materialAssignments.some((item) => Boolean(item.bsdfAssetId)) ||
    workspace.customOpticalProfiles?.some((item) => Boolean(item.bsdfAssetId))) ? bitsamBsdfSchemaVersion : bitsamSchemaVersion
}

const bitsamFormat = 'tv-leakage-simulator-project'
const applicationVersion = '1.0.0'

interface BitsamSceneFingerprint {
  scene_schema_version: ScenePayload['schema_version']
  face_count: number
  vertex_count: number
  component_count: number
  geometry_signature: string
}

export interface BitsamCadReference {
  display_name: string
  file_extension: string
  fingerprint: BitsamSceneFingerprint
}

export interface BitsamProject {
  format: typeof bitsamFormat
  schema_version:
    | typeof bitsamSchemaVersion
    | typeof bitsamBsdfSchemaVersion
    | typeof bitsamPreviewSchemaVersion
    | typeof bitsamEscapeSchemaVersion
    | typeof bitsamDetailSchemaVersion
  application_version: string
  saved_at: string
  project_name: string
  cad: BitsamCadReference
  case_metadata?: { name?: string; note?: string; setup_links?: Partial<Record<LinkedSetupSection, string>> }
  workspace: WorkspaceProjectState
  /** Case-scoped Preview settings and separate, optional completed evidence. */
  leak_preview?: LeakPreviewProjectState
  preview_result?: SavedLeakPreviewResult
  /** Last completed analysis, including receiver grids and stored ray paths. */
  analysis_result?: RayTraceResult | null
}

export interface BitsamCompatibility {
  compatible: boolean
  reasons: string[]
  warnings: string[]
}

export interface BitsamSettingsOnlyRestore {
  workspace: WorkspaceProjectState
  /** Last completed analysis, including receiver grids and stored ray paths. */
  analysis_result?: RayTraceResult | null
  restoredDatumEmitters: number
  restoredDatumReceivers: number
  skippedGeometryItems: number
}

export class BitsamProjectError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'BitsamProjectError'
  }
}

type UnknownRecord = Record<string, unknown>

function isRecord(value: unknown): value is UnknownRecord {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value)
  )
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function isSafeId(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 0
}

function isString(value: unknown): value is string {
  return typeof value === 'string'
}

function isBoolean(value: unknown): value is boolean {
  return typeof value === 'boolean'
}

function isStringOrNull(value: unknown): value is string | null {
  return value === null || isString(value)
}

function isNumberOrNull(value: unknown): value is number | null {
  return value === null || isFiniteNumber(value)
}

function isOneOf<T extends string>(
  value: unknown,
  allowed: readonly T[],
): value is T {
  return isString(value) && allowed.includes(value as T)
}

function isArrayOf<T>(
  value: unknown,
  guard: (item: unknown) => item is T,
): value is T[] {
  return Array.isArray(value) && value.every(guard)
}

function isIdArray(value: unknown): value is number[] {
  return isArrayOf(value, isSafeId)
}

function isVec3(value: unknown): value is [number, number, number] {
  return (
    Array.isArray(value) &&
    value.length === 3 &&
    value.every(isFiniteNumber)
  )
}

function isIndexPair(value: unknown): value is [number, number] {
  return (
    Array.isArray(value) &&
    value.length === 2 &&
    value.every(isSafeId)
  )
}

function isVec3Pair(
  value: unknown,
): value is [[number, number, number], [number, number, number]] {
  return (
    Array.isArray(value) &&
    value.length === 2 &&
    value.every(isVec3)
  )
}

function isVector3Value(value: unknown): value is Vector3Value {
  return (
    isRecord(value) &&
    isFiniteNumber(value.x) &&
    isFiniteNumber(value.y) &&
    isFiniteNumber(value.z)
  )
}

function isMaterialAssignment(
  value: unknown,
): value is MaterialAssignment {
  return (
    isRecord(value) &&
    isString(value.assignmentId) &&
    isSafeId(value.componentId) &&
    isOneOf(value.targetType, ['part', 'faces']) &&
    isIdArray(value.faceIds) &&
    isString(value.baseMaterialId) &&
    isString(value.surfaceId) &&
    isString(value.profileId) &&
    isString(value.bsdfAssetId) &&
    (value.opticalOverride === undefined ||
      isOpticalValueOverride(value.opticalOverride)) &&
    isBoolean(value.enabled)
  )
}

function isOpticalValueOverride(
  value: unknown,
): value is OpticalValueOverride {
  return (
    isRecord(value) &&
    isFiniteNumber(value.reflectance) &&
    isFiniteNumber(value.loss) &&
    isFiniteNumber(value.specularRatio) &&
    isFiniteNumber(value.diffuseRatio) &&
    (value.scatterModel === undefined || isOneOf(value.scatterModel, ['none', 'specular', 'lambertian', 'gaussian', 'mixed'])) &&
    (value.roughness === undefined || (isFiniteNumber(value.roughness) && value.roughness >= 0 && value.roughness <= 1)) &&
    (value.scatterSigmaDeg === undefined || (isFiniteNumber(value.scatterSigmaDeg) && value.scatterSigmaDeg > 0))
  )
}

function isSavedOpticalProfile(
  value: unknown,
): value is SavedOpticalProfile {
  return (
    isRecord(value) &&
    isString(value.id) &&
    isString(value.name) &&
    isString(value.baseMaterialId) &&
    isString(value.surfaceId) &&
    isString(value.bsdfAssetId) &&
    (value.opticalOverride === undefined ||
      isOpticalValueOverride(value.opticalOverride))
  )
}

function isTransformRule(
  value: unknown,
): value is ComponentTransformRule {
  return (
    isRecord(value) &&
    isString(value.ruleId) &&
    isSafeId(value.componentId) &&
    isOneOf(value.targetType, ['component', 'faces']) &&
    isOneOf(value.selectionMethod, ['click', 'box']) &&
    isIdArray(value.faceIds) &&
    isVector3Value(value.move) &&
    isVector3Value(value.tilt) &&
    (value.pivot === undefined ||
      value.pivot === null ||
      isVector3Value(value.pivot)) &&
    isBoolean(value.enabled)
  )
}

function isRoiClipBox(value: unknown): value is RoiClipBox {
  if (!isRecord(value)) return false
  if (
    value.plane !== undefined &&
    !isOneOf(value.plane, ['xy', 'yz', 'zx', 'xyz'])
  ) {
    return false
  }

  return (
    isFiniteNumber(value.xMin) &&
    isFiniteNumber(value.xMax) &&
    isFiniteNumber(value.yMin) &&
    isFiniteNumber(value.yMax) &&
    (value.zUnbounded === undefined || isBoolean(value.zUnbounded)) &&
    (value.zMin === undefined || isFiniteNumber(value.zMin)) &&
    (value.zMax === undefined || isFiniteNumber(value.zMax))
  )
}

function isRoiComponentClip(
  value: unknown,
): value is RoiComponentClip {
  return (
    isRecord(value) &&
    isSafeId(value.componentId) &&
    isString(value.componentName) &&
    isIdArray(value.faceIds) &&
    isFiniteNumber(value.areaMm2) &&
    isVector3Value(value.bboxMin) &&
    isVector3Value(value.bboxMax)
  )
}

function isRoiScope(value: unknown): value is RoiScope {
  return (
    isRecord(value) &&
    isString(value.id) &&
    isString(value.scopeId) &&
    isOneOf(value.source, ['box', 'point']) &&
    isOneOf(value.view, [
      'front_xy',
      'back_neg_xy',
      'front_yz',
      'back_neg_yz',
      'front_zx',
      'back_neg_zx',
      'coordinate',
    ]) &&
    isArrayOf(value.components, isRoiComponentClip) &&
    isBoolean(value.active) &&
    (value.clipBox === undefined || isRoiClipBox(value.clipBox)) &&
    (value.emissionOnly === undefined || typeof value.emissionOnly === 'boolean') &&
    (value.detectionOnly === undefined || typeof value.detectionOnly === 'boolean') &&
    (value.observerView === undefined || (isRecord(value.observerView) &&
      isFiniteNumber(value.observerView.horizontalDeg) && isFiniteNumber(value.observerView.verticalDeg) && isVec3(value.observerView.direction))) &&
    (value.point === undefined || isVector3Value(value.point))
  )
}

function isLeakPreviewProjectState(
  value: unknown,
): value is LeakPreviewProjectState {
  if (!isRecord(value)) return false
  if (value.displayFilter !== undefined) {
    const filter = value.displayFilter
    if (!isRecord(filter) || !(filter.maxReflections === null || isSafeId(filter.maxReflections)) ||
      !isFiniteNumber(filter.minNit) || filter.minNit < 0 || !isFiniteNumber(filter.minBrightnessRatio) ||
      filter.minBrightnessRatio < 0 || filter.minBrightnessRatio > 1 ||
      (filter.topPercent !== undefined && (!isSafeId(filter.topPercent) || filter.topPercent < 1 || filter.topPercent > 100))) return false
  }
  const isIgnoreArea = (item: unknown): item is LeakPreviewIgnoreArea =>
    isRecord(item) &&
    isString(item.id) &&
    isString(item.label) &&
    isArrayOf(item.regions, isRoiClipBox) &&
    (item.visible === undefined || isBoolean(item.visible)) &&
    isBoolean(item.enabled)
  const isBlockerRegion = (item: unknown): item is LeakPreviewBlocker =>
    isRecord(item) &&
    isString(item.id) &&
    isString(item.label) &&
    (item.visible === undefined || isBoolean(item.visible)) &&
    isBoolean(item.enabled) &&
    isVec3(item.baseCenter) &&
    isVec3(item.uAxis) &&
    isVec3(item.vAxis) &&
    isVec3(item.normal) &&
    isFiniteNumber(item.widthMm) &&
    isFiniteNumber(item.heightMm) &&
    isFiniteNumber(item.offsetMm) &&
    isFiniteNumber(item.depthMm) &&
    isBoolean(item.reverse) &&
    (item.shape === undefined || isOneOf(item.shape, ['box', 'ellipse'])) &&
    (item.sequence === undefined || (isSafeId(item.sequence) && item.sequence > 0))
  const isBlocker = (item: unknown): item is LeakPreviewBlocker =>
    isBlockerRegion(item) && (item.regions === undefined || isArrayOf(item.regions, (region): region is LeakPreviewBlocker =>
      isBlockerRegion(region) && region.regions === undefined))
  return (
    isOneOf(value.sourceMode, ['face', 'body', 'emitters']) &&
    (value.detectionMode === undefined || isOneOf(value.detectionMode, ['escape_directions', 'planar'])) &&
    (value.observer === undefined || isObserverSettings(value.observer)) &&
    (value.sourceEmitterIds === undefined || isArrayOf(value.sourceEmitterIds, isString)) &&
    isIdArray(value.sourceFaceIds) &&
    isIdArray(value.sourceComponentIds) &&
    isSafeId(value.sourceBodyFaceCount) &&
    isOneOf(value.quality, ['fast', 'balanced', 'deep']) &&
    isArrayOf(value.directions, (direction): direction is
      LeakPreviewProjectState['directions'][number] =>
      isOneOf(direction, [
        'pos_x', 'neg_x', 'pos_y', 'neg_y', 'pos_z', 'neg_z',
      ])) &&
    isBoolean(value.visualizationVisible) &&
    isBoolean(value.ignoreAreasVisible) &&
    isBoolean(value.blockersVisible) &&
    isArrayOf(value.ignoreAreas, isIgnoreArea) &&
    isArrayOf(value.blockers, isBlocker)
  )
}

function isObserverSettings(value: unknown): boolean {
  if (!isRecord(value) || !isBoolean(value.enabled)) return false
  if (value.measurement !== undefined && !isOneOf(value.measurement, ['paths', 'radiance'])) return false
  if (value.refine_angles !== undefined && !isBoolean(value.refine_angles)) return false
  if (value.min_luminance_nit !== undefined && (!isFiniteNumber(value.min_luminance_nit) || value.min_luminance_nit < 0)) return false
  if (value.sampling !== undefined && !isOneOf(value.sampling, ['fast', 'balanced', 'fine', 'manual'])) return false
  if (value.coverage !== undefined && !isOneOf(value.coverage, ['local', 'hemisphere'])) return false
  if (value.search_mode !== undefined && !isOneOf(value.search_mode, ['preview', 'full_detail'])) return false
  if (value.spacing_mm !== undefined && (!isFiniteNumber(value.spacing_mm) || value.spacing_mm < .1 || value.spacing_mm > 100)) return false
  return ([['horizontal_deg', -89.9, 89.9], ['vertical_deg', -89.9, 89.9], ['range_deg', 0, 10],
    ['step_deg', .1, 90], ['resolution', 8, 256], ['samples_per_cell', 1, value.search_mode === 'full_detail' && value.measurement === 'radiance' ? 64 : 16]] as const).every(([key, lo, hi]) => {
      const number = value[key]
      return isFiniteNumber(number) && number >= lo && number <= hi &&
        (!['resolution', 'samples_per_cell'].includes(key) || Number.isInteger(number))
    })
}

function isEmitterAim(value: unknown): boolean {
  if (value === undefined || value === null) return true
  if (!isRecord(value) || !isBoolean(value.enabled) || !isBoolean(value.show_in_viewer)
    || !isOneOf(value.shape, ['rectangle', 'circle']) || !isVec3(value.center)
    || !isVec3(value.u_axis) || !isVec3(value.v_axis)
    || !isOneOf(value.distribution, ['uniform_target_area', 'uniform_solid_angle', 'lambertian', 'gaussian']) || value.power_reference !== 'aim_region'
    || (value.gaussian_sigma_deg !== undefined && (!isFiniteNumber(value.gaussian_sigma_deg) || value.gaussian_sigma_deg <= 0))) return false
  if (value.mode !== undefined && !isOneOf(value.mode, ['area', 'sphere'])) return false
  if (!['sphere_upper_deg', 'sphere_lower_deg', 'sphere_alpha_deg', 'sphere_beta_deg'].every(
    (key) => value[key] === undefined || isFiniteNumber(value[key]),
  )) return false
  if (![value.width_mm, value.height_mm, value.radius_mm].every(isFiniteNumber)) return false
  const lengthU = Math.hypot(...value.u_axis)
  const lengthV = Math.hypot(...value.v_axis)
  const dot = value.u_axis.reduce((sum, entry, axis) => sum + entry * (value.v_axis as number[])[axis], 0)
  return lengthU > 1e-12 && lengthV > 1e-12 && Math.abs(dot / (lengthU * lengthV)) <= 1e-6
    && isEmitterAimValid(value as unknown as EmitterAimSpec)
}

function isEmitterSpec(value: unknown): value is EmitterSpec {
  return (
    isRecord(value) &&
    (value.visible === undefined || isBoolean(value.visible)) &&
    isString(value.emitter_id) &&
    (value.array_group_id === undefined || value.array_group_id === null || isString(value.array_group_id)) &&
    (value.array_index === undefined || value.array_index === null || isSafeId(value.array_index)) &&
    (value.array_power_basis === undefined || value.array_power_basis === null || isOneOf(value.array_power_basis, ['total_array', 'per_led'])) &&
    isOneOf(value.emitter_type, [
      'face',
      'datum_plane',
      'reference_plane',
    ]) &&
    isIdArray(value.face_indices) &&
    (value.source_component_ids === undefined ||
      isIdArray(value.source_component_ids)) &&
    (value.source_face_indices === undefined ||
      isIdArray(value.source_face_indices)) &&
    isOneOf(value.normal_mode, ['face_normal', 'custom']) &&
    isBoolean(value.normal_flip) &&
    (value.emission_direction === undefined ||
      isOneOf(value.emission_direction, ['forward', 'reverse', 'both'])) &&
    isEmitterAim(value.aim) &&
    (value.custom_normal === null || isVec3(value.custom_normal)) &&
    isOneOf(value.direction_distribution, [
      'lambertian',
      'isotropic',
      'gaussian',
    ]) &&
    isFiniteNumber(value.gaussian_sigma_deg) &&
    isOneOf(value.power_mode, ['set_luminance', 'total', 'power_per_area']) &&
    isFiniteNumber(value.power_lumen) &&
    (value.roi_power_reference === undefined || value.roi_power_reference === 'clipped_surface') &&
    isFiniteNumber(value.power_density_lm_per_m2) &&
    (value.luminance_nit === undefined ||
      isFiniteNumber(value.luminance_nit)) &&
    (value.center === null || isVec3(value.center)) &&
    (value.u_axis === null || isVec3(value.u_axis)) &&
    (value.v_axis === null || isVec3(value.v_axis)) &&
    isNumberOrNull(value.width_mm) &&
    isNumberOrNull(value.height_mm) &&
    isStringOrNull(value.reference_mode) &&
    isOneOf(value.surface_construction, [
      'rectangular_fit',
      'polygon_auto',
    ]) &&
    isArrayOf(value.polygon_vertices, isVec3) &&
    isIdArray(value.reference_vertex_indices) &&
    isArrayOf(value.reference_edge_vertex_indices, isIndexPair) &&
    isArrayOf(value.reference_vertex_points, isVec3) &&
    isArrayOf(value.reference_edge_points, isVec3Pair) &&
    isFiniteNumber(value.ray_count) &&
    isNumberOrNull(value.seed) &&
    isBoolean(value.enabled)
  )
}

function isReceiverViewAngles(value: unknown): boolean {
  if (!isRecord(value) || !isOneOf(value.axis, ['pos_x','neg_x','pos_y','neg_y','pos_z','neg_z'])) return false
  return ([['horizontal_deg',-90,90],['vertical_deg',-90,90],['range_deg',0,10],['step_deg',.1,90]] as const)
    .every(([key,low,high]) => isFiniteNumber(value[key]) && value[key] >= low && value[key] <= high)
}

function isReceiverSpec(value: unknown): value is ReceiverSpec {
  return (
    isRecord(value) &&
    isString(value.receiver_id) &&
    value.receiver_type === 'rectangle' &&
    (value.view_angles === undefined || isReceiverViewAngles(value.view_angles)) &&
    (value.observer_reference_path == null || (Array.isArray(value.observer_reference_path) && value.observer_reference_path.length >= 2 && value.observer_reference_path.length <= 4098 && value.observer_reference_path.every(isVec3))) &&
    (value.path_guidance_percent == null || (isFiniteNumber(value.path_guidance_percent) &&
      value.path_guidance_percent >= 1 && value.path_guidance_percent <= 95)) &&
    isString(value.display_name) &&
    isOneOf(value.placement_mode, [
      'datum_plane',
      'reference_plane',
      'current_view',
    ]) &&
    (value.source_face_indices === undefined ||
      isIdArray(value.source_face_indices)) &&
    isVec3(value.center) &&
    isVec3(value.normal) &&
    (value.u_axis === null || isVec3(value.u_axis)) &&
    (value.v_axis === null || isVec3(value.v_axis)) &&
    isFiniteNumber(value.width_mm) &&
    isFiniteNumber(value.height_mm) &&
    isIndexPair(value.resolution) &&
    isFiniteNumber(value.acceptance_angle_deg) &&
    isBoolean(value.normal_flip) &&
    isStringOrNull(value.reference_mode) &&
    isIdArray(value.reference_vertex_indices) &&
    isArrayOf(value.reference_edge_vertex_indices, isIndexPair) &&
    isArrayOf(value.reference_vertex_points, isVec3) &&
    isArrayOf(value.reference_edge_points, isVec3Pair) &&
    isNumberOrNull(value.view_distance_mm) &&
    (value.view_distance_reference === undefined || value.view_distance_reference === 'set_bounds' || value.view_distance_reference === 'leak_point') &&
    (value.base_center === null || isVec3(value.base_center)) &&
    (value.base_u_axis === null || isVec3(value.base_u_axis)) &&
    (value.base_v_axis === null || isVec3(value.base_v_axis)) &&
    (value.base_normal === null || isVec3(value.base_normal)) &&
    isVec3(value.position_offset_mm) &&
    isVec3(value.tilt_xyz_deg) &&
    isBoolean(value.enabled)
  )
}

function isRayTraceConfig(
  value: unknown,
): value is RayTraceConfigRequest {
  return (
    isRecord(value) &&
    isFiniteNumber(value.ray_count) &&
    isFiniteNumber(value.max_depth) &&
    isFiniteNumber(value.seed) &&
    isFiniteNumber(value.min_energy) &&
    (value.min_energy_basis === undefined || isOneOf(value.min_energy_basis, [
      'absolute_lumen', 'initial_ray_fraction',
    ])) &&
    isFiniteNumber(value.epsilon_mm) &&
    isFiniteNumber(value.k_abs) &&
    isFiniteNumber(value.k_brdf) &&
    isOneOf(value.termination_mode, [
      'threshold',
      'russian_roulette',
    ]) &&
    isOneOf(value.contribution_mode, ['summary', 'detailed']) &&
    (value.receiver_diagnostics === undefined || typeof value.receiver_diagnostics === 'boolean') &&
    (value.intersection_backend === undefined ||
      isOneOf(value.intersection_backend, [
        'auto',
        'brute_force',
        'bvh',
      ])) &&
    (value.compute_backend === undefined ||
      isOneOf(value.compute_backend, ['cpu', 'gpu_cuda'])) &&
    isBoolean(value.store_ray_paths) &&
    isFiniteNumber(value.max_stored_paths) &&
    (value.apply_preview_blockers === undefined ||
      isBoolean(value.apply_preview_blockers)) &&
    (value.apply_allowed_areas === undefined ||
      isBoolean(value.apply_allowed_areas))
  )
}

function isRayPathDisplayFilters(
  value: unknown,
): value is RayPathDisplayFilters {
  return (
    isRecord(value) &&
    isBoolean(value.receiver_direct) &&
    isBoolean(value.receiver_reflected) &&
    isBoolean(value.direct) &&
    isBoolean(value.specular) &&
    isBoolean(value.lambertian) &&
    isBoolean(value.gaussian) &&
    (value.bsdf === undefined || isBoolean(value.bsdf))
  )
}

function isComponentNameOverrides(
  value: unknown,
): value is Record<number, string> {
  return (
    isRecord(value) &&
    Object.entries(value).every(
      ([componentId, name]) =>
        isSafeId(Number(componentId)) && isString(name),
    )
  )
}

function isSavedRayTraceResult(value: unknown): value is RayTraceResult {
  return (
    isRecord(value) &&
    isString(value.run_id) &&
    isRayTraceConfig(value.config) &&
    isArrayOf(value.emitters, isEmitterSpec) &&
    isArrayOf(value.receivers, isReceiverSpec) &&
    Array.isArray(value.receiver_grids) &&
    Array.isArray(value.stored_paths) &&
    isFiniteNumber(value.total_rays) &&
    isFiniteNumber(value.receiver_hit_count) &&
    isFiniteNumber(value.surface_hit_count) &&
    isFiniteNumber(value.runtime_sec) &&
    isRecord(value.metrics) &&
    isRecord(value.contribution_summary)
  )
}

function isSavedPreviewResult(value: unknown): value is SavedLeakPreviewResult {
  if (!isRecord(value) || value.format !== 'leak-preview-result.v1' || !isSavedRayTraceResult(value.result) ||
    !Array.isArray(value.points) || !Array.isArray(value.candidates) ||
    value.points.length > 500_000 || value.candidates.length > 500_000 ||
    !(value.selectedCandidateId === null || isString(value.selectedCandidateId)) ||
    !(value.inputSignature === null || isString(value.inputSignature))) return false
  if (isString(value.inputSignature)) {
    try { const input: unknown = JSON.parse(value.inputSignature); if (!isRecord(input) || input.sceneToken !== null) return false } catch { return false }
  }
  const highlight = value.highlight
  if (!(highlight === null || (isRecord(highlight) && (
    (highlight.kind === 'escape' && isSafeId(highlight.bin) && highlight.bin < 4) ||
    (highlight.kind === 'observer' && isFiniteNumber(highlight.horizontal) && isFiniteNumber(highlight.vertical)))))) return false
  const ids = new Set<string>()
  for (const candidate of value.candidates) {
    if (!isRecord(candidate) || !isString(candidate.id) || ids.has(candidate.id) || !isString(candidate.label) || !isString(candidate.receiverId) ||
      !isVec3(candidate.center) || !isVec3(candidate.normal) || !isVec3(candidate.uAxis) || !isVec3(candidate.vAxis) || !isRoiClipBox(candidate.clipBox) ||
      !['widthMm','heightMm','fluxLumen','peakFluxLumen','relativeStrength','cellCount','sampledPathCount','grazingPathCount'].every((key) => isFiniteNumber(candidate[key]) && candidate[key] >= 0) ||
      !['minReflectionCount','maxReflectionCount','meanExitAngleDeg'].every((key) => candidate[key] === null || isFiniteNumber(candidate[key]))) return false
    if (candidate.representativePath !== undefined && (!Array.isArray(candidate.representativePath) || candidate.representativePath.length < 2 || !candidate.representativePath.every(isVec3))) return false
    if (candidate.peakLuminanceNit !== undefined && (!isFiniteNumber(candidate.peakLuminanceNit) || candidate.peakLuminanceNit < 0)) return false
    if (['peakDirectLuminanceNit', 'peakReflectedLuminanceNit'].some(key => candidate[key] !== undefined && (!isFiniteNumber(candidate[key]) || Number(candidate[key]) < 0))) return false
    if (candidate.groupedCount !== undefined && (!Number.isSafeInteger(candidate.groupedCount) || Number(candidate.groupedCount) < 1)) return false
    if (candidate.observerAngles !== undefined && (!Array.isArray(candidate.observerAngles) || !candidate.observerAngles.every((angle: unknown) =>
      isRecord(angle) && ['horizontalDeg','verticalDeg','directCount','reflectedCount'].every((key) => isFiniteNumber(angle[key])) &&
      Math.abs(Number(angle.horizontalDeg)) <= 90 && Math.abs(Number(angle.verticalDeg)) <= 90 &&
      Number.isSafeInteger(angle.directCount) && Number.isSafeInteger(angle.reflectedCount) &&
      Number(angle.directCount) >= 0 && Number(angle.reflectedCount) >= 0))) return false
    const observer = candidate.observerEvidence
    const footprint = candidate.detectedFootprint
    if (footprint !== undefined && (!isRecord(footprint) || !isVec3(footprint.center) ||
      !['widthMm','heightMm'].every(key => isFiniteNumber(footprint[key]) && Number(footprint[key]) > 0))) return false
    if (observer !== undefined && (!isRecord(observer) || !isOneOf(observer.axis, ['pos_x','neg_x','pos_y','neg_y','pos_z','neg_z']) ||
      !['horizontalDeg','verticalDeg','stepDeg','directCount','reflectedCount'].every((key) => isFiniteNumber(observer[key])) ||
      !isVec3(observer.direction) || !isVec3(observer.receiverCenter) || (observer.footprintCenter !== undefined && !isVec3(observer.footprintCenter)) ||
      ['footprintWidthMm', 'footprintHeightMm'].some(key => observer[key] !== undefined && (!isFiniteNumber(observer[key]) || Number(observer[key]) <= 0)))) return false
    if ((candidate.apertureMethod !== undefined && !isString(candidate.apertureMethod)) ||
      (candidate.apertureVariationMm !== undefined && (!isFiniteNumber(candidate.apertureVariationMm) || candidate.apertureVariationMm < 0)) ||
      (candidate.apertureId !== undefined && !isString(candidate.apertureId)) ||
      (candidate.aperturePosition !== undefined && !isVec3(candidate.aperturePosition))) return false
    ids.add(candidate.id)
  }
  if (value.selectedCandidateId !== null && !ids.has(value.selectedCandidateId)) return false
  return value.points.every((point: unknown) => isRecord(point) && isVec3(point.position) && isFiniteNumber(point.relativeStrength) &&
    (point.candidateId === undefined || isString(point.candidateId)) &&
    (point.apertureId === undefined || isString(point.apertureId)) &&
    (point.surfacePosition === undefined || isVec3(point.surfacePosition)) &&
    (point.observerAngles === undefined || (Array.isArray(point.observerAngles) && point.observerAngles.length === 2 && point.observerAngles.every(isFiniteNumber))) &&
    (point.angleBins === undefined || (Array.isArray(point.angleBins) && point.angleBins.length === 4 && point.angleBins.every(isFiniteNumber))))
}

function isComponentColorOverrides(
  value: unknown,
): value is Record<number, string> {
  return (
    isRecord(value) &&
    Object.entries(value).every(
      ([componentId, color]) =>
        isSafeId(Number(componentId)) &&
        isString(color) &&
        /^#[0-9a-fA-F]{6}$/.test(color),
    )
  )
}

function isFaceDisplayColor(value: unknown): value is FaceDisplayColor {
  return isRecord(value) && isSafeId(value.componentId) && isIdArray(value.faceIds) &&
    isString(value.color) && /^#[0-9a-fA-F]{6}$/.test(value.color)
}

function isWorkspaceProjectState(
  value: unknown,
): value is WorkspaceProjectState {
  return (
    isRecord(value) &&
    isIdArray(value.hiddenComponentIds) &&
    isIdArray(value.excludedComponentIds) &&
    isIdArray(value.deletedComponentIds) &&
    isComponentNameOverrides(value.componentNameOverrides) &&
    (value.componentColorOverrides === undefined ||
      isComponentColorOverrides(value.componentColorOverrides)) &&
    (value.faceColorOverrides === undefined ||
      isArrayOf(value.faceColorOverrides, isFaceDisplayColor)) &&
    isArrayOf(value.materialAssignments, isMaterialAssignment) &&
    (value.customOpticalProfiles === undefined ||
      isArrayOf(value.customOpticalProfiles, isSavedOpticalProfile)) &&
    (value.bsdfAssets === undefined || isArrayOf(value.bsdfAssets, isBsdfAsset)) &&
    isArrayOf(value.transformRules, isTransformRule) &&
    isArrayOf(value.roiScopes, isRoiScope) &&
    isFiniteNumber(value.roiScopeSequence) &&
    isArrayOf(value.emitters, isEmitterSpec) &&
    isArrayOf(value.receivers, isReceiverSpec) &&
    isRayTraceConfig(value.rayTraceConfig) &&
    isRayPathDisplayFilters(value.rayPathDisplayFilters)
  )
}

function isSceneFingerprint(
  value: unknown,
): value is BitsamSceneFingerprint {
  return (
    isRecord(value) &&
    value.scene_schema_version === 'mesh-scene.v1' &&
    isSafeId(value.face_count) &&
    isSafeId(value.vertex_count) &&
    isSafeId(value.component_count) &&
    isString(value.geometry_signature)
  )
}

function isBitsamCadReference(
  value: unknown,
): value is BitsamCadReference {
  return (
    isRecord(value) &&
    isString(value.display_name) &&
    isString(value.file_extension) &&
    isSceneFingerprint(value.fingerprint)
  )
}

function roundFingerprintValue(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000
}

function createGeometrySignature(scene: ScenePayload): string {
  const signatureSource = JSON.stringify(
    [...scene.components]
      .sort(
        (left, right) =>
          left.component_id - right.component_id,
      )
      .map((component) => ({
        component_id: component.component_id,
        object_id: component.object_id,
        face_count: component.face_count,
        bbox_min: component.bbox_min.map(roundFingerprintValue),
        bbox_max: component.bbox_max.map(roundFingerprintValue),
      })),
  )
  let hash = 0x811c9dc5
  for (let index = 0; index < signatureSource.length; index += 1) {
    hash ^= signatureSource.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return `fnv1a32:${(hash >>> 0).toString(16).padStart(8, '0')}`
}

function createSceneFingerprint(
  scene: ScenePayload,
): BitsamSceneFingerprint {
  return {
    scene_schema_version: scene.schema_version,
    face_count: scene.metadata.face_count,
    vertex_count: scene.metadata.vertex_count,
    component_count: scene.metadata.component_count,
    geometry_signature: createGeometrySignature(scene),
  }
}

function extensionFromFileName(fileName: string): string {
  const extensionIndex = fileName.lastIndexOf('.')
  return extensionIndex >= 0
    ? fileName.slice(extensionIndex).toLowerCase()
    : ''
}

function projectNameFromFileName(fileName: string): string {
  const extensionIndex = fileName.lastIndexOf('.')
  return (extensionIndex > 0
    ? fileName.slice(0, extensionIndex)
    : fileName
  ).trim()
}

function createWorkspaceProjectState(
  workspace: WorkspaceSnapshot,
): WorkspaceProjectState {
  return structuredClone({
    hiddenComponentIds: workspace.hiddenComponentIds,
    excludedComponentIds: workspace.excludedComponentIds,
    deletedComponentIds: workspace.deletedComponentIds,
    componentNameOverrides: workspace.componentNameOverrides,
    componentColorOverrides: workspace.componentColorOverrides,
    faceColorOverrides: workspace.faceColorOverrides,
    materialAssignments: workspace.materialAssignments,
    customOpticalProfiles: workspace.customOpticalProfiles,
    bsdfAssets: workspace.bsdfAssets ?? [],
    transformRules: workspace.transformRules,
    roiScopes: workspace.roiScopes,
    roiScopeSequence: workspace.roiScopeSequence,
    emitters: workspace.emitters,
    receivers: workspace.receivers,
    rayTraceConfig: workspace.rayTraceConfig,
    rayPathDisplayFilters: workspace.rayPathDisplayFilters,
  })
}

export function createBitsamProject(
  scene: ScenePayload,
  workspace: WorkspaceSnapshot,
  savedAt = new Date(),
  analysisResult?: RayTraceResult | null,
  leakPreviewState?: LeakPreviewProjectState,
  previewResult?: SavedLeakPreviewResult | null,
): BitsamProject {
  if (!workspace.activeCad) {
    throw new BitsamProjectError(
      'CAD 모델을 먼저 불러온 뒤 저장해 주세요.',
    )
  }

  const displayName = workspace.activeCad.displayName
  const activeCase = workspace.cadCases.find(
    (item) => item.caseId === workspace.activeCadCaseId,
  )
  const savedPreview = previewResult === undefined ? activeCase?.leakPreviewResult : previewResult
  const previewSettings = leakPreviewState ?? (savedPreview ? activeCase?.leakPreviewState : undefined)
  return {
    format: bitsamFormat,
    schema_version: projectSchemaVersion(workspace, previewSettings),
    application_version: applicationVersion,
    saved_at: savedAt.toISOString(),
    project_name:
      projectNameFromFileName(displayName) || 'leakage-simulation',
    cad: {
      display_name: displayName,
      file_extension: extensionFromFileName(displayName),
      fingerprint: createSceneFingerprint(scene),
    },
    case_metadata: activeCase ? { name: activeCase.name, note: activeCase.note } : undefined,
    workspace: createWorkspaceProjectState(workspace),
    leak_preview: previewSettings
      ? structuredClone(previewSettings)
      : undefined,
    analysis_result: analysisResult
      ? structuredClone(analysisResult)
      : undefined,
    preview_result: savedPreview ? structuredClone(savedPreview) : undefined,
  }
}

/** Re-saves an already loaded project when its CAD scene is not currently
 * available from the API cache. The original CAD fingerprint is retained,
 * while editable settings come from the live workspace. */
export function createBitsamProjectFromLoadedProject(
  loadedProject: BitsamProject,
  workspace: WorkspaceSnapshot,
  savedAt = new Date(),
  analysisResult?: RayTraceResult | null,
  leakPreviewState?: LeakPreviewProjectState,
  previewResult?: SavedLeakPreviewResult | null,
): BitsamProject {
  const activeCase = workspace.cadCases.find(
    (item) => item.caseId === workspace.activeCadCaseId,
  )
  const savedPreview = previewResult === undefined
    ? activeCase ? activeCase.leakPreviewResult : loadedProject.preview_result
    : previewResult
  return {
    format: bitsamFormat,
    schema_version: projectSchemaVersion(
      workspace,
      leakPreviewState ?? loadedProject.leak_preview,
    ),
    application_version: applicationVersion,
    saved_at: savedAt.toISOString(),
    project_name: loadedProject.project_name,
    cad: structuredClone(loadedProject.cad),
    case_metadata: activeCase
      ? { name: activeCase.name, note: activeCase.note }
      : structuredClone(loadedProject.case_metadata),
    workspace: createWorkspaceProjectState(workspace),
    leak_preview: leakPreviewState
      ? structuredClone(leakPreviewState)
      : structuredClone(loadedProject.leak_preview),
    analysis_result: analysisResult
      ? structuredClone(analysisResult)
      : undefined,
    preview_result: savedPreview ? structuredClone(savedPreview) : undefined,
  }
}

export function serializeBitsamProject(
  project: BitsamProject,
): string {
  return `${JSON.stringify({
    ...project,
    schema_version: projectSchemaVersion(
      project.workspace,
      project.leak_preview,
    ),
  }, null, 2)}\n`
}

export function parseBitsamProject(source: string): BitsamProject {
  let parsed: unknown
  try {
    parsed = JSON.parse(source)
  } catch {
    throw new BitsamProjectError(
      '파일 내용이 올바른 JSON 형식이 아닙니다.',
    )
  }

  if (!isRecord(parsed)) {
    throw new BitsamProjectError(
      'BITSAM 프로젝트 루트 데이터가 올바르지 않습니다.',
    )
  }
  if (parsed.format !== bitsamFormat) {
    throw new BitsamProjectError(
      'TV Leakage Simulator 프로젝트 파일이 아닙니다.',
    )
  }
  if (
    parsed.schema_version !== bitsamSchemaVersion &&
    parsed.schema_version !== bitsamBsdfSchemaVersion &&
    parsed.schema_version !== bitsamPreviewSchemaVersion &&
    parsed.schema_version !== bitsamEscapeSchemaVersion &&
    parsed.schema_version !== bitsamDetailSchemaVersion
  ) {
    throw new BitsamProjectError(
      `지원하지 않는 BITSAM 버전입니다: ${String(parsed.schema_version)}`,
    )
  }
  if (
    !isString(parsed.application_version) ||
    !isString(parsed.saved_at) ||
    Number.isNaN(Date.parse(parsed.saved_at)) ||
    !isString(parsed.project_name) ||
    !isBitsamCadReference(parsed.cad) ||
    !isWorkspaceProjectState(parsed.workspace) ||
    (parsed.leak_preview !== undefined &&
      !isLeakPreviewProjectState(parsed.leak_preview)) ||
    (parsed.case_metadata !== undefined &&
      (!isRecord(parsed.case_metadata) ||
        (parsed.case_metadata.name !== undefined && !isString(parsed.case_metadata.name)) ||
        (parsed.case_metadata.note !== undefined && !isString(parsed.case_metadata.note)) ||
        (parsed.case_metadata.setup_links !== undefined &&
          (!isRecord(parsed.case_metadata.setup_links) || Object.entries(parsed.case_metadata.setup_links).some(
            ([key, value]) => !['allowedAreas', 'blockers', 'accessoryCads'].includes(key) || !isString(value),
          ))))) ||
    (parsed.analysis_result !== undefined &&
      parsed.analysis_result !== null &&
      !isSavedRayTraceResult(parsed.analysis_result)) ||
    (parsed.preview_result !== undefined && !isSavedPreviewResult(parsed.preview_result))
  ) {
    throw new BitsamProjectError(
      'BITSAM 프로젝트의 필수 데이터가 없거나 손상되었습니다.',
    )
  }

  if (parsed.schema_version === bitsamSchemaVersion && parsed.workspace.bsdfAssets?.length) {
    throw new BitsamProjectError('BSDF 데이터를 포함한 프로젝트에는 BSDF 확장 버전 표시가 필요합니다.')
  }
  if (
    ([bitsamPreviewSchemaVersion, bitsamEscapeSchemaVersion, bitsamDetailSchemaVersion].includes(parsed.schema_version as typeof bitsamPreviewSchemaVersion | typeof bitsamEscapeSchemaVersion | typeof bitsamDetailSchemaVersion)) !==
      (parsed.leak_preview !== undefined)
  ) {
    throw new BitsamProjectError(
      'Leak Preview 조건과 프로젝트 버전 표시가 일치하지 않습니다.',
    )
  }
  if ((parsed.schema_version === bitsamEscapeSchemaVersion || parsed.schema_version === bitsamDetailSchemaVersion) !== (isRecord(parsed.leak_preview) && parsed.leak_preview.detectionMode === 'escape_directions')) {
    throw new BitsamProjectError('유출 방향 검출 방식과 프로젝트 버전 표시가 일치하지 않습니다.')
  }
  if ((parsed.schema_version === bitsamDetailSchemaVersion) !== (isRecord(parsed.leak_preview) && isRecord(parsed.leak_preview.observer) && parsed.leak_preview.observer.search_mode === 'full_detail')) {
    throw new BitsamProjectError('전체 정밀 검색 조건과 프로젝트 버전 표시가 일치하지 않습니다.')
  }
  return structuredClone(parsed) as unknown as BitsamProject
}

export async function readBitsamProjectFile(
  file: File,
): Promise<BitsamProject> {
  if (!file.name.toLowerCase().endsWith(bitsamFileExtension)) {
    throw new BitsamProjectError(
      `${bitsamFileExtension} 파일을 선택해 주세요.`,
    )
  }
  return parseBitsamProject(await file.text())
}

export function compareBitsamProjectScene(
  project: BitsamProject,
  scene: ScenePayload,
  activeCad: ActiveCad,
): BitsamCompatibility {
  const current = createSceneFingerprint(scene)
  const expected = project.cad.fingerprint
  const reasons: string[] = []
  const warnings: string[] = []

  if (current.scene_schema_version !== expected.scene_schema_version) {
    reasons.push('3D scene 데이터 버전이 다릅니다.')
  }
  if (current.face_count !== expected.face_count) {
    reasons.push(
      `면 개수가 다릅니다. 저장 ${expected.face_count.toLocaleString()} / 현재 ${current.face_count.toLocaleString()}`,
    )
  }
  if (current.vertex_count !== expected.vertex_count) {
    reasons.push(
      `정점 개수가 다릅니다. 저장 ${expected.vertex_count.toLocaleString()} / 현재 ${current.vertex_count.toLocaleString()}`,
    )
  }
  if (current.component_count !== expected.component_count) {
    reasons.push(
      `부품 개수가 다릅니다. 저장 ${expected.component_count.toLocaleString()} / 현재 ${current.component_count.toLocaleString()}`,
    )
  }
  if (current.geometry_signature !== expected.geometry_signature) {
    reasons.push('부품 ID 또는 형상 경계 정보가 다릅니다.')
  }
  if (activeCad.displayName !== project.cad.display_name) {
    warnings.push(
      `파일명이 다릅니다. 저장 ${project.cad.display_name} / 현재 ${activeCad.displayName}`,
    )
  }

  return {
    compatible: reasons.length === 0,
    reasons,
    warnings,
  }
}

/** Safely restore reusable settings when the loaded CAD geometry differs. */
export function createBitsamSettingsOnlyState(
  project: BitsamProject,
): BitsamSettingsOnlyRestore {
  const source = project.workspace
  const datumEmitters = source.emitters.filter(
    (emitter) => emitter.emitter_type === 'datum_plane',
  )
  const datumReceivers = source.receivers.filter(
    (receiver) => receiver.placement_mode === 'datum_plane',
  )
  const skippedGeometryItems =
    source.hiddenComponentIds.length +
    source.excludedComponentIds.length +
    source.deletedComponentIds.length +
    Object.keys(source.componentNameOverrides).length +
    Object.keys(source.componentColorOverrides).length +
    (source.faceColorOverrides?.length ?? 0) +
    source.materialAssignments.length +
    source.transformRules.length +
    source.roiScopes.length +
    (source.emitters.length - datumEmitters.length) +
    (source.receivers.length - datumReceivers.length)

  return {
    workspace: structuredClone({
      hiddenComponentIds: [],
      excludedComponentIds: [],
      deletedComponentIds: [],
      componentNameOverrides: {},
      componentColorOverrides: {},
      faceColorOverrides: [],
      materialAssignments: [],
      customOpticalProfiles: source.customOpticalProfiles ?? [],
      bsdfAssets: source.bsdfAssets ?? [],
      transformRules: [],
      roiScopes: [],
      roiScopeSequence: 0,
      emitters: datumEmitters,
      receivers: datumReceivers,
      rayTraceConfig: source.rayTraceConfig,
      rayPathDisplayFilters: source.rayPathDisplayFilters,
    }),
    restoredDatumEmitters: datumEmitters.length,
    restoredDatumReceivers: datumReceivers.length,
    skippedGeometryItems,
  }
}

export function bitsamDownloadFileName(project: BitsamProject): string {
  const baseName =
    project.project_name
      .replace(/[<>:"/\\|?*]/g, '_')
      .split('')
      .map((character) =>
        character.charCodeAt(0) < 32 ? '_' : character,
      )
      .join('')
      .replace(/[.\s]+$/g, '')
      .trim() || 'leakage-simulation'
  return `${baseName}${bitsamFileExtension}`
}

export function downloadBitsamProject(
  project: BitsamProject,
  serialized = serializeBitsamProject(project),
): void {
  const blob = new Blob([serialized], {
    type: 'application/vnd.bitsam+json',
  })
  const objectUrl = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = objectUrl
  anchor.download = bitsamDownloadFileName(project)
  document.body.append(anchor)
  anchor.click()
  anchor.remove()
  URL.revokeObjectURL(objectUrl)
}

export type BitsamSaveResult =
  | 'picked'
  | 'downloaded'
  | 'fallback-downloaded'
  | 'cancelled'

interface BitsamSaveFileHandle {
  createWritable(): Promise<{
    write(data: Blob): Promise<void>
    close(): Promise<void>
  }>
}

type SaveFilePickerWindow = Window & {
  showSaveFilePicker?: (options: {
    suggestedName: string
    types: Array<{
      description: string
      accept: Record<string, string[]>
    }>
  }) => Promise<BitsamSaveFileHandle>
}

/** Opens the native save-location picker when the browser supports it.
 * Older browsers retain the previous Downloads-folder fallback. */
export async function saveBitsamProject(
  project: BitsamProject,
): Promise<BitsamSaveResult> {
  const serialized = serializeBitsamProject(project)
  const picker = (window as SaveFilePickerWindow).showSaveFilePicker
  if (!picker) {
    downloadBitsamProject(project, serialized)
    return 'downloaded'
  }

  try {
    const handle = await picker.call(window, {
      suggestedName: bitsamDownloadFileName(project),
      types: [
        {
          description: 'BITSAM simulation project',
          accept: {
            'application/json': [bitsamFileExtension],
          },
        },
      ],
    })
    const writable = await handle.createWritable()
    await writable.write(
      new Blob([serialized], {
        type: 'application/vnd.bitsam+json',
      }),
    )
    await writable.close()
    return 'picked'
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') {
      return 'cancelled'
    }
    downloadBitsamProject(project, serialized)
    return 'fallback-downloaded'
  }
}
