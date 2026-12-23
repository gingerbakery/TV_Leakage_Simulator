import type { AxisVector, IndexPair, Vec3 } from './common'

export type EmitterType = 'face' | 'datum_plane' | 'reference_plane'
export type EmitterNormalMode = 'face_normal' | 'custom'
export type EmitterDistribution = 'lambertian' | 'isotropic' | 'gaussian'
export type EmitterPowerMode =
  | 'set_luminance'
  | 'total'
  | 'power_per_area'
export type EmitterSurfaceConstruction = 'rectangular_fit' | 'polygon_auto'

export interface EmitterAimSpec {
  enabled: boolean
  shape: 'rectangle' | 'circle'
  center: Vec3
  u_axis: Vec3
  v_axis: Vec3
  width_mm: number
  height_mm: number
  radius_mm: number
  show_in_viewer: boolean
  distribution: 'uniform_target_area' | 'uniform_solid_angle' | 'lambertian' | 'gaussian'
  /** Aim angular intensity width; independent of the dormant base distribution. */
  gaussian_sigma_deg?: number
  power_reference: 'aim_region'
  mode?: 'area' | 'sphere'
  sphere_upper_deg?: number
  sphere_lower_deg?: number
  sphere_alpha_deg?: number
  sphere_beta_deg?: number
}

export interface EmitterSpec {
  /** Display only; never controls emission or trace input. */
  visible?: boolean
  emitter_id: string
  /** Optional UI grouping for independently traced LED-face emitters. */
  array_group_id?: string | null
  array_index?: number | null
  array_power_basis?: 'total_array' | 'per_led' | null
  emitter_type: EmitterType
  face_indices: number[]
  /** Compact Body-emitter source reference; expanded by the API scene cache. */
  source_component_ids?: number[]
  /** CAD faces used to place a datum plane; display/edit reference only. */
  source_face_indices?: number[]
  normal_mode: EmitterNormalMode
  normal_flip: boolean
  /** Plane emission side. Missing means legacy normal_flip behavior. */
  emission_direction?: 'forward' | 'reverse' | 'both'
  custom_normal: Vec3 | null
  direction_distribution: EmitterDistribution
  gaussian_sigma_deg: number
  power_mode: EmitterPowerMode
  power_lumen: number
  /** For total power, interpret the value on the ROI-clipped emitting surface. */
  roi_power_reference?: 'clipped_surface'
  power_density_lm_per_m2: number
  /** SET/screen luminance input. Optional for older saved projects. */
  luminance_nit?: number
  center: Vec3 | null
  u_axis: Vec3 | null
  v_axis: Vec3 | null
  width_mm: number | null
  height_mm: number | null
  reference_mode: string | null
  surface_construction: EmitterSurfaceConstruction
  polygon_vertices: Vec3[]
  reference_vertex_indices: number[]
  reference_edge_vertex_indices: IndexPair[]
  reference_vertex_points: Vec3[]
  reference_edge_points: [Vec3, Vec3][]
  ray_count: number
  seed: number | null
  enabled: boolean
  aim?: EmitterAimSpec | null
}

export type ReceiverType = 'rectangle'
export type ReceiverPlacementMode =
  | 'datum_plane'
  | 'reference_plane'
  | 'current_view'

export interface ReceiverViewAngles {
  axis: 'pos_x' | 'neg_x' | 'pos_y' | 'neg_y' | 'pos_z' | 'neg_z'
  horizontal_deg: number
  vertical_deg: number
  range_deg: number
  step_deg: number
}

export interface ReceiverSpec {
  /** Frontend placement/sweep settings; resolved to physical planes before tracing. */
  view_angles?: ReceiverViewAngles
  receiver_id: string
  receiver_type: ReceiverType
  display_name: string
  placement_mode: ReceiverPlacementMode
  /** CAD faces used to place this receiver; display/edit reference only. */
  source_face_indices?: number[]
  center: Vec3
  normal: Vec3
  u_axis: Vec3 | null
  v_axis: Vec3 | null
  width_mm: number
  height_mm: number
  resolution: IndexPair
  acceptance_angle_deg: number
  normal_flip: boolean
  reference_mode: string | null
  reference_vertex_indices: number[]
  reference_edge_vertex_indices: IndexPair[]
  reference_vertex_points: Vec3[]
  reference_edge_points: [Vec3, Vec3][]
  view_distance_mm: number | null
  view_distance_reference?: 'set_bounds' | 'leak_point'
  /** Diagnostic evidence only; never adds hits or flux to the simulation. */
  observer_reference_path?: Vec3[] | null
  path_guidance_percent?: number | null
  base_center: Vec3 | null
  base_u_axis: Vec3 | null
  base_v_axis: Vec3 | null
  base_normal: Vec3 | null
  position_offset_mm: Vec3
  tilt_xyz_deg: Vec3
  /** Tilt pivot in absolute model coordinates. Null = tilt rotates the
   *  receiver in place around its own (post-offset) center. */
  pivot: Vec3 | null
  enabled: boolean
}

export type ScatterModel =
  | 'none'
  | 'specular'
  | 'lambertian'
  | 'gaussian'
  | 'mixed'

export interface OpticalProfile {
  profile_id: string
  reflectance: number
  absorption: number | null
  specular_ratio: number
  diffuse_ratio: number
  scatter_model: ScatterModel
  roughness: number
  gaussian_sigma_deg: number
  bsdf_asset_id: string | null
  notes: string
}

export interface OpticalAssignment {
  assignment_id: string
  target_type: 'part' | 'faces'
  component_id: number
  profile_id: string
  face_indices: number[]
  priority: number
  enabled: boolean
}

export interface TransformRule {
  rule_id: string
  target_type: 'component'
  object_id: number
  label: string
  enabled: boolean
  move: AxisVector
  tilt: AxisVector
  /** Tilt pivot in absolute model coordinates. Omitted = bounding-box center. */
  pivot?: AxisVector
}

export type TerminationMode = 'threshold' | 'russian_roulette'
export type ContributionMode = 'summary' | 'detailed'
export type IntersectionBackend = 'auto' | 'brute_force' | 'bvh'
export type ComputeBackend = 'cpu' | 'gpu_cuda'
export type PrimarySamplingStrategy = 'source' | 'receiver_mis'
export type BounceSamplingStrategy = 'source' | 'receiver_mis'

export interface RayTraceConfig {
  receiver_diagnostics?: boolean
  ray_count: number
  max_depth: number
  seed: number
  min_energy: number
  min_energy_basis?: 'absolute_lumen' | 'initial_ray_fraction'
  epsilon_mm: number
  k_abs: number
  k_brdf: number
  angle_dependent_reflectance: boolean
  termination_mode: TerminationMode
  contribution_mode: ContributionMode
  intersection_backend: IntersectionBackend
  compute_backend: ComputeBackend
  store_ray_paths: boolean
  max_stored_paths: number
  /** Frontend-only iterative run control; not sent to the trace backend. */
  auto_convergence?: boolean
  convergence_target_percent?: number
  max_convergence_multiplier?: number
  /** Frontend-only switch: include enabled Preview Blockers in precision runs. */
  apply_preview_blockers?: boolean
  /** Frontend-only switch: exclude enabled Allowed Areas from precision results. */
  apply_allowed_areas?: boolean
  primary_sampling_strategy?: PrimarySamplingStrategy
  receiver_importance_fraction?: number
  bounce_sampling_strategy?: BounceSamplingStrategy
  bounce_receiver_importance_fraction?: number
}

export type RayTraceConfigRequest = Omit<
  RayTraceConfig,
  'intersection_backend'
> & {
  /**
   * The current legacy UI omits this field and uses the backend's `auto` default.
   */
  intersection_backend?: IntersectionBackend
}

export interface RayTraceRequest {
  resume_scope?: string
  restart_from_beginning?: boolean
  scene_token: string
  project_name: string
  /** Preview runs may use the already-loaded display tessellation. */
  geometry_mode?: 'precision' | 'preview'
  analysis_roi?: { detection_only?: boolean; emission_only?: boolean; face_indices: number[]; clip_boxes: NonNullable<RayTraceRequest['roi_clip_boxes']> }
  observer_probe?: Omit<import('@/features/leak-preview/leak-preview-model').LeakPreviewObserverSettings, 'enabled' | 'sampling'>
  escape_collection?: {
    direction: 'pos_x' | 'neg_x' | 'pos_y' | 'neg_y' | 'pos_z' | 'neg_z'
    minimum: Vec3
    maximum: Vec3
    allowed_regions: import('@/stores').RoiClipBox[]
  }
  preview_blockers?: Array<{
    shape?: 'box' | 'ellipse'
    blocker_id: string
    center: Vec3
    u_axis: Vec3
    v_axis: Vec3
    normal: Vec3
    width_mm: number
    height_mm: number
    depth_mm: number
    enabled: boolean
  }>
  emitters: EmitterSpec[]
  receivers: ReceiverSpec[]
  optical_profiles: OpticalProfile[]
  bsdf_assets?: import('@/features/materials/bsdf-asset').BsdfAsset[]
  optical_assignments: OpticalAssignment[]
  transform_rules: TransformRule[]
  excluded_component_ids: number[]
  roi_faces?: number[]
  /** Exact axis-aligned ROI volumes. The backend clips boundary triangles to
   * these boxes so viewer highlighting and emitted ray origins agree. */
  roi_clip_boxes?: Array<{
    z_unbounded?: boolean
    x_min: number
    x_max: number
    y_min: number
    y_max: number
    z_min: number
    z_max: number
  }>
  config: Omit<
    RayTraceConfigRequest,
    | 'auto_convergence'
    | 'convergence_target_percent'
    | 'max_convergence_multiplier'
  >
}

export interface RayHit {
  face_index: number
  component_id: number | null
  material_id: string | null
  point: Vec3
  normal: Vec3
  distance_mm: number
  incoming_energy_lumen: number
  outgoing_energy_lumen: number
  depth: number
  event_type: string
  receiver_id: string | null
  optical_profile_id: string | null
  reflectance: number | null
  scatter_model: ScatterModel | null
  optical_assignment_source: string | null
  ray_kind: string | null
  receiver_flux_lumen?: number | null
}

export interface ReceiverGrid {
  receiver_id: string
  resolution: IndexPair
  bin_area_mm2: number
  flux_lumen: number[][]
  hit_count: number
  flux_squared_lumen2?: number
  flux_squared_lumen2_grid?: number[][]
}

type ContributionBreakdown = Record<string, Record<string, unknown>>

export interface RayTraceContributionSummary {
  schema_version: 'rt-contribution.v1'
  direct_receiver_hit_count: number
  direct_receiver_flux_lumen: number
  reflected_receiver_hit_count: number
  reflected_receiver_flux_lumen: number
  receivers: ContributionBreakdown
  components: ContributionBreakdown
  faces: ContributionBreakdown
  materials: ContributionBreakdown
  lobes: ContributionBreakdown
  depths: ContributionBreakdown
}

export interface RayTraceResult {
  run_id: string
  config: RayTraceConfig
  emitters: EmitterSpec[]
  receivers: ReceiverSpec[]
  receiver_grids: ReceiverGrid[]
  optical_profiles: OpticalProfile[]
  total_rays: number
  receiver_hit_count: number
  surface_hit_count: number
  terminated_ray_count: number
  contribution_summary: RayTraceContributionSummary
  runtime_sec: number
  stored_paths: RayHit[][]
  metrics: Record<string, unknown>
}

interface RayTraceJobProgress {
  resume_available?: boolean
  resume_count?: number
  resumed_from_job_id?: string
  result_reused_from_job_id?: string
  resume_unavailable_reason?: string
  job_id: string
  processed_rays: number
  total_rays: number
  progress: number
  elapsed_sec: number
  estimated_remaining_sec: number | null
  rays_per_sec: number
  created_at: number
  phase_detail?: string
  stop_requested?: boolean
  stopped_early?: boolean
  geometry_cache_hit?: boolean
  preparation_elapsed_sec?: number
  trace_elapsed_sec?: number
  post_elapsed_sec?: number
  total_elapsed_sec?: number
}

export interface QueuedRayTraceJob extends RayTraceJobProgress {
  status: 'queued'
  phase: 'queued' | 'stopping'
}

export interface RunningRayTraceJob extends RayTraceJobProgress {
  status: 'running'
  phase: 'preparing' | 'tracing' | 'aggregating' | 'serializing' | 'stopping'
}

export interface CompletedRayTraceJob extends RayTraceJobProgress {
  status: 'completed'
  phase: 'completed' | 'stopped'
  result: RayTraceResult
  completed_at: number
}

export interface CancelledRayTraceJob extends RayTraceJobProgress {
  status: 'cancelled'
  phase: 'stopped'
  completed_at: number
}

export interface FailedRayTraceJob extends RayTraceJobProgress {
  status: 'failed'
  phase: 'failed'
  error: string
  completed_at: number
}

export type RayTraceJob =
  | QueuedRayTraceJob
  | RunningRayTraceJob
  | CompletedRayTraceJob
  | CancelledRayTraceJob
  | FailedRayTraceJob
