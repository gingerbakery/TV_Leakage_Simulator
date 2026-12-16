from __future__ import annotations

from collections import deque
import copy
from dataclasses import dataclass, field, replace
from numbers import Integral
from typing import Callable, Dict, List, Optional, Tuple
import math
import os
import random
import time
from types import SimpleNamespace

import numpy as np

from . import native_cpu_ordered_reducer as native_ordered_reducer
from . import native_cpu_transport
from . import native_cpu_sampling
from . import gpu_cuda_pair_scene as pair_scene_backend
from .primary_prefetch import PrimaryPrefetchStats, managed_primary_prefetch, prefetch_primary_batches
from .bsdf_guard import bind_bsdf_profiles
from .bsdf_packed import pack_bsdf_profiles, PackedBsdf, PACKED_CONTRACT
from .termination import emitter_termination_config, termination_summary
from .receiver_binning import CONTRACT as RECEIVER_BIN_CONTRACT, receiver_bin_index, receiver_bin_indices
from .geometry import (
    HitRecord,
    RayBatch as IntersectionRayBatch,
    RayHitBatch,
    TriangleMesh,
    vec_add,
    vec_cross,
    vec_dot,
    vec_len,
    vec_mul,
    vec_norm,
    vec_reflect,
    vec_sub,
    clamp01,
)
from .native_cpu_intersection import NativeCpuProviderError, NativeCpuUnavailable
from .native_cpu_counter_wavefront import (
    CONTRACT_VERSION as COUNTER_WAVEFRONT_CONTRACT,
    RNG_ALGORITHM as COUNTER_WAVEFRONT_RNG_ALGORITHM,
    CounterWavefrontPlanInput,
    CounterWavefrontPlanResult,
    NativeCpuCounterWavefrontProviderError,
    NativeCpuCounterWavefrontUnavailable,
    plan_counter_native_cpu,
    plan_counter_reference,
)
from .gpu_cuda_intersection import (
    GpuCudaProviderError,
    GpuCudaUnavailable,
    PROVIDER_CONTRACT as GPU_CUDA_INTERSECTION_CONTRACT,
)
from .gpu_cuda_resident_wavefront import (
    GpuResidentPathSelection,
    GpuResidentWavefrontBatch,
    GpuResidentWavefrontContext,
    GpuResidentWavefrontExecution,
    GpuResidentWavefrontProviderError,
    GpuResidentWavefrontUnavailable,
    GpuResidentEventWindowExceeded,
    event_window_batch_size,
    PROVIDER_CONTRACT as GPU_RESIDENT_WAVEFRONT_CONTRACT,
    STATE_LAYOUT as GPU_RESIDENT_WAVEFRONT_STATE_LAYOUT,
    trace_resident_wavefront_gpu_cuda,
)
from .gpu_cuda_summary_accumulator import (
    GpuSummaryAccumulatorRequest,
    PROVIDER_CONTRACT as GPU_SUMMARY_ACCUMULATOR_CONTRACT,
)
from .native_cpu_wavefront import (
    LOBE_GAUSSIAN as NATIVE_WAVEFRONT_LOBE_GAUSSIAN,
    LOBE_BSDF as NATIVE_WAVEFRONT_LOBE_BSDF,
    LOBE_LAMBERTIAN as NATIVE_WAVEFRONT_LOBE_LAMBERTIAN,
    LOBE_SPECULAR as NATIVE_WAVEFRONT_LOBE_SPECULAR,
    SCATTER_NONE as NATIVE_WAVEFRONT_SCATTER_NONE,
    SCATTER_BSDF as NATIVE_WAVEFRONT_SCATTER_BSDF,
    SCATTER_SPECULAR as NATIVE_WAVEFRONT_SCATTER_SPECULAR,
    STATUS_ATTEMPTED as NATIVE_WAVEFRONT_STATUS_ATTEMPTED,
    STATUS_BELOW_ENERGY as NATIVE_WAVEFRONT_STATUS_BELOW_ENERGY,
    STATUS_DEPTH_LIMITED as NATIVE_WAVEFRONT_STATUS_DEPTH_LIMITED,
    STATUS_DISABLED as NATIVE_WAVEFRONT_STATUS_DISABLED,
    STATUS_EMITTED as NATIVE_WAVEFRONT_STATUS_EMITTED,
    STATUS_ROULETTE_SURVIVED as NATIVE_WAVEFRONT_STATUS_ROULETTE_SURVIVED,
    STATUS_ROULETTE_TERMINATED as NATIVE_WAVEFRONT_STATUS_ROULETTE_TERMINATED,
    TERMINATION_RUSSIAN_ROULETTE as NATIVE_WAVEFRONT_TERMINATION_RUSSIAN_ROULETTE,
    TERMINATION_THRESHOLD as NATIVE_WAVEFRONT_TERMINATION_THRESHOLD,
    NativeCpuWavefrontProviderError,
    NativeCpuWavefrontUnavailable,
    WavefrontPlanInput,
    WavefrontPlanResult,
    plan_deterministic_native_cpu,
    scatter_codes_from_names,
)
from .types import EmitterConfig, GapRule, MaterialProfile, ReceiverMetrics, RunConfig, ReceiverPatchConfig, Vec3, fresh_run_id
from .types import EmitterSpec, OpticalAssignment, OpticalProfile, RayHit, RayTraceConfig, RayTraceContributionSummary, RayTraceResult, ReceiverGrid, ReceiverSpec
from .types import SimulationOutput, RunResultSummary, random_unit_vector
from .gap import GapSample, sample_gap_profiles
from .optics import OpticalPropertyResolver, ResolvedOpticalFaces, UNASSIGNED_PROFILE_ID
from .reflection import (
    ReflectionSample,
    effective_surface_reflectance,
    sample_reflection_direction,
)
from .fast_sampling import (
    ReceiverImportanceGeometry,
    build_face_emitter_batch_geometry,
    iter_face_emitter_receiver_mis_batches,
    iter_face_emitter_ray_batches,
    iter_virtual_plane_receiver_mis_batches,
    iter_virtual_plane_ray_batches,
    supports_fast_virtual_plane_sampling,
)
from .wavefront_event_tape import (
    MAX_BATCH_EVENT_SLOTS,
    bounded_wavefront_batch_size,
    EVENT_TAPE_CONTRACT as WAVEFRONT_EVENT_TAPE_CONTRACT,
    LOBE_GAUSSIAN as TAPE_LOBE_GAUSSIAN,
    LOBE_BSDF as TAPE_LOBE_BSDF,
    LOBE_LAMBERTIAN as TAPE_LOBE_LAMBERTIAN,
    LOBE_NONE as TAPE_LOBE_NONE,
    LOBE_SPECULAR as TAPE_LOBE_SPECULAR,
    PATH_PAYLOAD_FULL as TAPE_PATH_PAYLOAD_FULL,
    PATH_PAYLOAD_OMITTED as TAPE_PATH_PAYLOAD_OMITTED,
    PrimaryMajorEventTape,
    PrimaryMajorEventTapeBuilder,
    RAY_KIND_DIRECT as TAPE_RAY_KIND_DIRECT,
    RAY_KIND_GAUSSIAN as TAPE_RAY_KIND_GAUSSIAN,
    RAY_KIND_BSDF as TAPE_RAY_KIND_BSDF,
    RAY_KIND_LAMBERTIAN as TAPE_RAY_KIND_LAMBERTIAN,
    RAY_KIND_SPECULAR as TAPE_RAY_KIND_SPECULAR,
    STATE_LAYOUT as WAVEFRONT_STATE_LAYOUT,
    STATUS_ATTEMPTED as TAPE_STATUS_ATTEMPTED,
    STATUS_BELOW_ENERGY as TAPE_STATUS_BELOW_ENERGY,
    STATUS_DEPTH_LIMITED as TAPE_STATUS_DEPTH_LIMITED,
    STATUS_DISABLED as TAPE_STATUS_DISABLED,
    STATUS_EMITTED as TAPE_STATUS_EMITTED,
    STATUS_ROULETTE_SURVIVED as TAPE_STATUS_ROULETTE_SURVIVED,
    STATUS_ROULETTE_TERMINATED as TAPE_STATUS_ROULETTE_TERMINATED,
    StableActiveRaySoA,
    TERMINAL_BLOCKED as TAPE_TERMINAL_BLOCKED,
    TERMINAL_ESCAPED as TAPE_TERMINAL_ESCAPED,
    TERMINAL_RECEIVER as TAPE_TERMINAL_RECEIVER,
)
from .aim_sampling import AIM_SAMPLING_CONTRACT, AIM_SPHERE_SAMPLING_CONTRACT, AIM_ANGULAR_SAMPLING_CONTRACT, sample_aim_ray, validate_emitter_aim
from .aim_angular_sampling import AimSamplingStats
from .fast_sampling import uses_angular_aim_area


RECEIVER_FLUX_CONTRACT = "geometric_incident_flux_v2"


@dataclass
class EngineInput:
    source_file: Optional[str]
    mesh: TriangleMesh
    emitters: List[EmitterConfig]
    gap_rules: List[GapRule]
    receivers: List[ReceiverPatchConfig]
    materials: Dict[str, MaterialProfile]
    config: RunConfig
    project_name: str = "TV-Leakage-V1"
    source_is_synthetic: bool = False
    import_note: str = ""


@dataclass
class RayPathEvent:
    hit_face: int
    hit_pos: Vec3
    energy: float
    depth: int
    is_receiver: bool


@dataclass
class DirectRayTraceInput:
    mesh: TriangleMesh
    emitters: List[EmitterSpec]
    receivers: List[ReceiverSpec]
    optical_profiles: List[OpticalProfile]
    config: RayTraceConfig
    project_name: str = "TV-Leakage-RT2C"
    optical_assignments: List[OpticalAssignment] = field(default_factory=list)
    geometry_cache_hit: bool = False
    bsdf_assets: List[Dict] = field(default_factory=list)
    escape_collection: Optional[Dict] = None
    observer_probe: Optional[Dict] = None
    analysis_roi: Optional[Dict] = None
    share_receiver_plane: bool = False


@dataclass(slots=True)
class ReceiverFrame:
    receiver: ReceiverSpec
    normal: Vec3
    u_axis: Vec3
    v_axis: Vec3
    half_width: float
    half_height: float
    inverse_width: float
    inverse_height: float
    minimum_acceptance_cosine: float
    columns: int
    rows: int
    roi_boxes: tuple = ()
    shared_measurements: tuple[_SharedReceiverMeasurement, ...] = ()


@dataclass(slots=True)
class _SharedReceiverMeasurement:
    frame: ReceiverFrame
    grid: ReceiverGrid
    contribution: Dict
    flux: np.ndarray = field(init=False)
    squared_flux: np.ndarray = field(init=False)

    def __post_init__(self):
        self.flux = np.zeros_like(self.grid.flux_lumen, dtype=np.float64)
        self.squared_flux = np.zeros_like(self.flux)

    def record(self, arrival, power, depth, ray_kind):
        cosine, u, v, scale = arrival
        frame = self.frame
        if cosine < frame.minimum_acceptance_cosine:
            return
        row = receiver_bin_index(v, frame.half_height, frame.inverse_height, frame.rows, scale)
        column = receiver_bin_index(u, frame.half_width, frame.inverse_width, frame.columns, scale)
        self.flux[row, column] += power
        self.squared_flux[row, column] += power**2
        self.grid.hit_count += 1
        self.grid.flux_squared_lumen2 += power**2
        self._add_contribution(1, power, depth, ray_kind)

    def record_batch(self, arrivals, powers, depth, ray_kinds):
        frame = self.frame
        accepted = arrivals[:, 0] >= frame.minimum_acceptance_cosine
        if not np.any(accepted):
            return
        _, u, v, scale = arrivals[accepted].T
        rows = receiver_bin_indices(v, frame.half_height, frame.inverse_height, frame.rows, scale)
        columns = receiver_bin_indices(u, frame.half_width, frame.inverse_width, frame.columns, scale)
        powers = powers[accepted]
        ray_kinds = ray_kinds[accepted]
        squared_powers = powers**2
        np.add.at(self.flux, (rows, columns), powers)
        np.add.at(self.squared_flux, (rows, columns), squared_powers)
        self.grid.hit_count += len(powers)
        self.grid.flux_squared_lumen2 += float(squared_powers.sum())
        if depth == 0:
            self._add_contribution(len(powers), float(powers.sum()), depth, "direct")
            return
        for kind in np.unique(ray_kinds):
            selected = powers[ray_kinds == kind]
            self._add_contribution(len(selected), float(selected.sum()), depth, _tape_ray_kind_name(int(kind)))

    def materialize(self):
        self.grid.flux_lumen = self.flux.tolist()
        self.grid.flux_squared_lumen2_grid = self.squared_flux.tolist()

    def _add_contribution(self, count, power, depth, ray_kind):
        entry = self.contribution
        buckets = [entry["total"], entry["direct" if depth == 0 else "reflected"],
                   _receiver_depth_contribution(entry["depths"], depth)]
        if depth > 0:
            buckets.append(entry["lobes"][ray_kind])
        for bucket in buckets:
            bucket["hit_count"] += count
            bucket["flux_lumen"] += power


@dataclass(slots=True)
class ReceiverHitCandidate:
    grid: ReceiverGrid
    row: int
    column: int
    received_power_lumen: float
    point: Vec3
    normal: Vec3
    distance_mm: float
    incoming_power_lumen: float
    receiver_id: str
    depth: int
    ray_kind: str
    shared_measurements: tuple[_SharedReceiverMeasurement, ...] = ()
    shared_arrival: Optional[tuple[float, float, float, float]] = None

    def to_ray_hit(self) -> RayHit:
        return RayHit(
            face_index=-1,
            component_id=None,
            material_id=None,
            point=self.point,
            normal=self.normal,
            distance_mm=self.distance_mm,
            incoming_energy_lumen=self.incoming_power_lumen,
            outgoing_energy_lumen=0.0,
            depth=self.depth,
            event_type="receiver",
            receiver_id=self.receiver_id,
            ray_kind=self.ray_kind,
            receiver_flux_lumen=self.received_power_lumen,
        )


@dataclass(slots=True)
class _ReceiverHitBatch:
    """Numeric nearest-receiver result aligned with an input ray batch."""

    distances_mm: np.ndarray
    receiver_indices: np.ndarray
    rows: np.ndarray
    columns: np.ndarray
    received_power_lumen: np.ndarray
    points: np.ndarray
    shared_arrivals: Optional[np.ndarray] = None

    def __len__(self) -> int:
        return len(self.distances_mm)


@dataclass(slots=True)
class _ReflectionDecision:
    emission: Optional[Tuple[ReflectionSample, float]] = None
    attempted: bool = False
    depth_limited: bool = False
    below_energy: bool = False
    roulette_terminated: bool = False
    roulette_survived: bool = False
    disabled: bool = False


@dataclass(slots=True)
class _SingleBouncePlan:
    origin: Vec3
    direction: Vec3
    ray_power: float
    source_face: int
    direct_receiver: Optional[ReceiverHitCandidate]
    primary_surface_hit: Optional[HitRecord]
    reflection_decision: Optional[_ReflectionDecision] = None
    reflected_origin: Optional[Vec3] = None
    reflected_receiver: Optional[ReceiverHitCandidate] = None
    secondary_surface_hit: Optional[HitRecord] = None


@dataclass(slots=True)
class _MultiBounceSurfaceStep:
    face_index: int
    point: Vec3
    normal: Vec3
    distance_mm: float
    incoming_direction: Vec3
    incoming_power_lumen: float
    reflected_power_lumen: float
    depth: int
    ray_kind: str
    reflection_decision: _ReflectionDecision


@dataclass(slots=True)
class _MultiBounceWavefrontRay:
    primary_index: int
    initial_origin: Vec3
    initial_direction: Vec3
    initial_power_lumen: float
    initial_source_face: int
    reflection_seed: int
    reflection_rng: Optional[random.Random]
    current_origin: Vec3
    current_direction: Vec3
    current_power_lumen: float
    current_source_face: int = -1
    current_depth: int = 0
    current_ray_kind: str = "direct"
    counter_rng_used: bool = False
    steps: List[_MultiBounceSurfaceStep] = field(default_factory=list)
    terminal_kind: Optional[str] = None
    terminal_receiver: Optional[ReceiverHitCandidate] = None
    terminal_depth: int = 0


@dataclass(slots=True)
class _IntersectionDispatchStats:
    receiver_diagnostics: Optional[object] = field(default=None, repr=False)
    intersection_backend: str = "auto"
    requested_provider: str = "auto"
    escape_collector: Optional[object] = field(default=None, repr=False)
    scalar_query_count: int = 0
    reference_scalar_query_count: int = 0
    batch_count: int = 0
    batch_max_size: int = 0
    batch_ray_count: int = 0
    elapsed_sec: float = 0.0
    intersection_query_wall_sec: float = 0.0
    reference_batch_count: int = 0
    reference_batch_sec: float = 0.0
    native_attempt_count: int = 0
    native_attempt_ray_count: int = 0
    native_success_count: int = 0
    native_success_ray_count: int = 0
    native_scalar_success_count: int = 0
    native_batch_success_count: int = 0
    native_execute_sec: float = 0.0
    native_scene_build_sec: float = 0.0
    native_jit_compile_sec: float = 0.0
    native_provider_version: Optional[str] = None
    native_cpu_parallel_batch_count: int = 0
    native_cpu_parallel_max_workers: int = 1
    native_available: Optional[bool] = None
    native_provider_disabled: bool = False
    fallback_count: int = 0
    fallback_ray_count: int = 0
    fallback_phase: Optional[str] = None
    fallback_reason: Optional[str] = None
    unavailable_reason: Optional[str] = None
    gpu_cuda_scene_upload_sec: float = 0.0
    gpu_cuda_workspace_prepare_sec: float = 0.0
    gpu_cuda_input_upload_sec: float = 0.0
    gpu_cuda_jit_launch_sec: float = 0.0
    gpu_cuda_kernel_sec: float = 0.0
    gpu_cuda_output_download_sec: float = 0.0
    gpu_cuda_device_name: Optional[str] = None
    gpu_cuda_compute_capability: Optional[str] = None
    gpu_cuda_device_id: Optional[int] = None
    gpu_cuda_toolkit_layout: Optional[str] = None
    gpu_cuda_device_scene_reuse_count: int = 0
    gpu_cuda_workspace_reuse_count: int = 0
    gpu_cuda_hybrid_cpu_below_rays: int = 0
    gpu_cuda_hybrid_cpu_attempt_count: int = 0
    gpu_cuda_hybrid_cpu_attempt_ray_count: int = 0
    gpu_cuda_hybrid_cpu_success_count: int = 0
    gpu_cuda_hybrid_cpu_success_ray_count: int = 0
    gpu_cuda_hybrid_cpu_execute_sec: float = 0.0
    gpu_cuda_hybrid_cpu_failure_count: int = 0
    gpu_cuda_hybrid_cpu_failure_reason: Optional[str] = None
    gpu_cuda_hybrid_cpu_disabled: bool = False
    gpu_cuda_hybrid_bypass_count: int = 0
    gpu_cuda_hybrid_bypass_ray_count: int = 0
    gpu_cuda_gpu_attempt_count: int = 0
    gpu_cuda_gpu_attempt_ray_count: int = 0
    gpu_cuda_gpu_success_count: int = 0
    gpu_cuda_gpu_success_ray_count: int = 0
    gpu_cuda_available_state: Optional[bool] = None
    gpu_cuda_numba_version: Optional[str] = None

    def record_gpu_resident_execution(
        self,
        execution: GpuResidentWavefrontExecution,
    ) -> None:
        """Account one fused resident launch as committed CUDA work."""

        logical_rows = int(execution.logical_intersection_rows)
        max_active = max(execution.active_ray_count_by_depth, default=0)
        self.batch_count += 1
        self.batch_max_size = max(self.batch_max_size, max_active)
        self.batch_ray_count += logical_rows
        self.elapsed_sec += execution.total_sec
        self.native_attempt_count += 1
        self.native_attempt_ray_count += logical_rows
        self.native_success_count += 1
        self.native_success_ray_count += logical_rows
        self.native_batch_success_count += 1
        self.native_execute_sec += execution.kernel_sec
        self.native_jit_compile_sec += execution.jit_compile_sec
        self.native_provider_version = execution.numba_version
        self.native_available = True
        self.gpu_cuda_available_state = True
        self.gpu_cuda_gpu_attempt_count += 1
        self.gpu_cuda_gpu_attempt_ray_count += logical_rows
        self.gpu_cuda_gpu_success_count += 1
        self.gpu_cuda_gpu_success_ray_count += logical_rows
        self.gpu_cuda_numba_version = execution.numba_version
        self.gpu_cuda_scene_upload_sec += execution.scene_upload_sec
        self.gpu_cuda_workspace_prepare_sec += execution.workspace_prepare_sec
        self.gpu_cuda_input_upload_sec += execution.input_upload_sec
        self.gpu_cuda_kernel_sec += execution.kernel_sec
        self.gpu_cuda_output_download_sec += execution.output_download_sec
        self.gpu_cuda_device_name = execution.device_name
        self.gpu_cuda_compute_capability = execution.compute_capability
        self.gpu_cuda_device_id = execution.device_id
        self.gpu_cuda_toolkit_layout = execution.toolkit_layout
        self.gpu_cuda_device_scene_reuse_count += int(
            execution.reused_device_scene
        )
        self.gpu_cuda_workspace_reuse_count += int(execution.reused_workspace)

    def compute_execution_diagnosis(
        self,
        gpu_compute_requested: bool,
    ) -> Tuple[str, Optional[str]]:
        """Summarize the requested device against committed trace work."""

        gpu_requested = (
            gpu_compute_requested or self.requested_provider == "gpu_cuda"
        )
        if not gpu_requested:
            return "cpu", None

        gpu_succeeded = self.gpu_cuda_gpu_success_count > 0
        cpu_committed = bool(
            self.gpu_cuda_hybrid_cpu_success_count
            or self.reference_scalar_query_count
            or self.reference_batch_count
        )
        if gpu_succeeded:
            if not cpu_committed:
                return "gpu_active", None
            reason = self.fallback_reason or self.unavailable_reason
            if reason is None and self.gpu_cuda_hybrid_cpu_success_count:
                reason = "gpu_cuda_hybrid_small_waves"
            return "gpu_mixed", reason or "gpu_cuda_partial_cpu_path"

        if self.requested_provider != "gpu_cuda":
            reason = "gpu_cuda_provider_overridden"
        elif self.fallback_reason:
            reason = self.fallback_reason
        elif self.unavailable_reason:
            reason = self.unavailable_reason
        elif self.gpu_cuda_hybrid_cpu_success_count:
            reason = "gpu_cuda_below_hybrid_threshold"
        elif self.gpu_cuda_hybrid_cpu_failure_reason:
            reason = self.gpu_cuda_hybrid_cpu_failure_reason
        elif not (self.scalar_query_count or self.batch_count):
            reason = "gpu_cuda_no_intersection_work"
        else:
            reason = "gpu_cuda_no_successful_batch"
        return "gpu_requested_cpu_only", reason

    def intersect_scalar(
        self,
        mesh: TriangleMesh,
        origin: Vec3,
        direction: Vec3,
        *,
        ignore_face: Optional[int] = None,
        min_t: float = 1e-8,
        max_t: Optional[float] = None,
    ) -> Optional[HitRecord]:
        started = time.perf_counter()
        self.scalar_query_count += 1
        if self.requested_provider == "gpu_cuda":
            # PERF-3C deliberately exposes only a batch CUDA contract.  A
            # scalar launch would be substantially slower and would also
            # probe GPUs in code paths that cannot benefit from one.
            # This is a normal per-query CPU selection, not a provider
            # failure: a later batch in the same mixed-emitter run may still
            # use the GPU.
            self.unavailable_reason = "gpu_cuda_scalar_uses_python_cpu"
        if self.requested_provider == "numba_cpu" and not self.native_provider_disabled:
            self.native_attempt_count += 1
            self.native_attempt_ray_count += 1
            try:
                hit, execution = mesh.intersect_ray_native_cpu(
                    origin,
                    direction,
                    ignore_face=ignore_face,
                    min_t=min_t,
                    max_t=max_t,
                    backend=self.intersection_backend,
                )
            except NativeCpuUnavailable as exc:
                self.native_available = False
                self.native_provider_disabled = True
                self.unavailable_reason = exc.reason_code
            except NativeCpuProviderError as exc:
                self.native_available = True
                self.native_provider_disabled = True
                self.fallback_count += 1
                self.fallback_ray_count += 1
                self.fallback_phase = exc.phase
                self.fallback_reason = exc.reason_code
            except Exception:
                self.native_available = True
                self.native_provider_disabled = True
                self.fallback_count += 1
                self.fallback_ray_count += 1
                self.fallback_phase = "execute"
                self.fallback_reason = "native_unexpected_failure"
            else:
                self.native_available = True
                self.native_success_count += 1
                self.native_success_ray_count += 1
                self.native_scalar_success_count += 1
                self.native_scene_build_sec = max(
                    self.native_scene_build_sec,
                    execution.scene_build_sec,
                )
                self.native_jit_compile_sec += execution.jit_compile_sec
                self.native_provider_version = execution.numba_version
                self.intersection_query_wall_sec += time.perf_counter() - started
                return hit
        self.reference_scalar_query_count += 1
        hit = mesh.intersect_ray(
            origin,
            direction,
            ignore_face=ignore_face,
            min_t=min_t,
            max_t=max_t,
            backend=self.intersection_backend,
        )
        self.intersection_query_wall_sec += time.perf_counter() - started
        return hit

    def intersect_batch(
        self,
        mesh: TriangleMesh,
        rays: IntersectionRayBatch,
        *,
        allow_hybrid_cpu: bool = True,
    ) -> RayHitBatch:
        started = time.perf_counter()
        ray_count = len(rays)
        hits: Optional[RayHitBatch] = None
        execution = None
        used_gpu_cuda = False
        used_hybrid_cpu = False
        if (
            self.requested_provider in {"numba_cpu", "gpu_cuda"}
            and not self.native_provider_disabled
        ):
            self.native_attempt_count += 1
            self.native_attempt_ray_count += ray_count
            if (
                self.requested_provider == "gpu_cuda"
                and allow_hybrid_cpu
                and self.gpu_cuda_hybrid_cpu_below_rays > 0
                and ray_count < self.gpu_cuda_hybrid_cpu_below_rays
                and not self.gpu_cuda_hybrid_cpu_disabled
            ):
                self.gpu_cuda_hybrid_cpu_attempt_count += 1
                self.gpu_cuda_hybrid_cpu_attempt_ray_count += ray_count
                hybrid_started = time.perf_counter()
                try:
                    hits, execution = mesh.intersect_rays_native_cpu(
                        rays,
                        backend=self.intersection_backend,
                    )
                except (NativeCpuUnavailable, NativeCpuProviderError) as exc:
                    self.gpu_cuda_hybrid_cpu_failure_count += 1
                    self.gpu_cuda_hybrid_cpu_failure_reason = exc.reason_code
                    self.gpu_cuda_hybrid_cpu_disabled = True
                    hits = None
                    execution = None
                except Exception:
                    self.gpu_cuda_hybrid_cpu_failure_count += 1
                    self.gpu_cuda_hybrid_cpu_failure_reason = (
                        "gpu_cuda_hybrid_cpu_unexpected_failure"
                    )
                    self.gpu_cuda_hybrid_cpu_disabled = True
                    hits = None
                    execution = None
                else:
                    used_hybrid_cpu = True
                    self.gpu_cuda_hybrid_cpu_success_count += 1
                    self.gpu_cuda_hybrid_cpu_success_ray_count += ray_count
                    self.gpu_cuda_hybrid_cpu_execute_sec += (
                        time.perf_counter() - hybrid_started
                    )

            if (
                self.requested_provider == "gpu_cuda"
                and not allow_hybrid_cpu
                and self.gpu_cuda_hybrid_cpu_below_rays > 0
                and ray_count < self.gpu_cuda_hybrid_cpu_below_rays
            ):
                self.gpu_cuda_hybrid_bypass_count += 1
                self.gpu_cuda_hybrid_bypass_ray_count += ray_count

            try:
                if self.requested_provider == "gpu_cuda" and hits is None:
                    self.gpu_cuda_gpu_attempt_count += 1
                    self.gpu_cuda_gpu_attempt_ray_count += ray_count
                    hits, execution = mesh.intersect_rays_gpu_cuda(
                        rays,
                        backend=self.intersection_backend,
                    )
                    used_gpu_cuda = True
                elif self.requested_provider == "numba_cpu":
                    hits, execution = mesh.intersect_rays_native_cpu(
                        rays,
                        backend=self.intersection_backend,
                    )
            except (NativeCpuUnavailable, GpuCudaUnavailable) as exc:
                self.native_available = False
                self.native_provider_disabled = True
                self.unavailable_reason = exc.reason_code
                if self.requested_provider == "gpu_cuda":
                    self.gpu_cuda_available_state = False
            except (NativeCpuProviderError, GpuCudaProviderError) as exc:
                self.native_available = True
                self.native_provider_disabled = True
                self.fallback_count += 1
                self.fallback_ray_count += ray_count
                self.fallback_phase = exc.phase
                self.fallback_reason = exc.reason_code
                if self.requested_provider == "gpu_cuda":
                    self.gpu_cuda_available_state = True
            except Exception:
                self.native_available = True
                self.native_provider_disabled = True
                self.fallback_count += 1
                self.fallback_ray_count += ray_count
                self.fallback_phase = "execute"
                self.fallback_reason = "native_unexpected_failure"
                if self.requested_provider == "gpu_cuda":
                    self.gpu_cuda_available_state = True
            else:
                if execution is not None:
                    self.native_available = True
                    self.native_success_count += 1
                    self.native_success_ray_count += ray_count
                    self.native_batch_success_count += 1
                    self.native_execute_sec += float(
                        getattr(execution, "execute_sec", 0.0)
                        or getattr(execution, "kernel_sec", 0.0)
                    )
                    self.native_scene_build_sec = max(
                        self.native_scene_build_sec,
                        execution.scene_build_sec,
                    )
                    self.native_jit_compile_sec += execution.jit_compile_sec
                    self.native_provider_version = execution.numba_version
                    workers = int(getattr(execution, "parallel_workers", 1))
                    self.native_cpu_parallel_batch_count += int(workers > 1)
                    self.native_cpu_parallel_max_workers = max(self.native_cpu_parallel_max_workers, workers)
                if used_gpu_cuda and execution is not None:
                    self.gpu_cuda_available_state = True
                    self.gpu_cuda_gpu_success_count += 1
                    self.gpu_cuda_gpu_success_ray_count += ray_count
                    self.gpu_cuda_numba_version = execution.numba_version
                    self.gpu_cuda_scene_upload_sec += execution.scene_upload_sec
                    self.gpu_cuda_workspace_prepare_sec += (
                        execution.workspace_prepare_sec
                    )
                    self.gpu_cuda_input_upload_sec += execution.input_upload_sec
                    self.gpu_cuda_jit_launch_sec += execution.jit_compile_sec
                    self.gpu_cuda_kernel_sec += execution.kernel_sec
                    self.gpu_cuda_output_download_sec += (
                        execution.output_download_sec
                    )
                    self.gpu_cuda_device_name = execution.device_name
                    self.gpu_cuda_compute_capability = (
                        execution.compute_capability
                    )
                    self.gpu_cuda_device_id = execution.device_id
                    self.gpu_cuda_toolkit_layout = execution.toolkit_layout
                    self.gpu_cuda_device_scene_reuse_count += int(
                        execution.reused_device_scene
                    )
                    self.gpu_cuda_workspace_reuse_count += int(
                        execution.reused_workspace
                    )

        if hits is None:
            reference_started = time.perf_counter()
            hits = mesh.intersect_rays(
                rays,
                backend=self.intersection_backend,
            )
            self.reference_batch_count += 1
            self.reference_batch_sec += time.perf_counter() - reference_started

        self.batch_count += 1
        self.batch_max_size = max(self.batch_max_size, ray_count)
        self.batch_ray_count += ray_count
        elapsed = time.perf_counter() - started
        self.elapsed_sec += elapsed
        self.intersection_query_wall_sec += elapsed
        return hits

    def to_summary(self) -> Dict[str, object]:
        if self.batch_count and self.scalar_query_count:
            dispatch = "mixed"
        elif self.batch_count:
            dispatch = "batch"
        else:
            dispatch = "scalar"
        reference_used = bool(
            self.reference_scalar_query_count or self.reference_batch_count
        )
        if self.requested_provider == "gpu_cuda":
            committed_providers = set()
            if self.gpu_cuda_gpu_success_count:
                committed_providers.add("gpu_cuda")
            if self.gpu_cuda_hybrid_cpu_success_count:
                committed_providers.add("numba_cpu")
            if reference_used:
                committed_providers.add("python_cpu")
            if not committed_providers:
                effective_provider = "not_used"
            elif len(committed_providers) == 1:
                effective_provider = next(iter(committed_providers))
            else:
                effective_provider = "mixed"
        elif self.native_success_count and reference_used:
            effective_provider = "mixed"
        elif self.native_success_count:
            effective_provider = self.requested_provider
        elif reference_used:
            effective_provider = "python_cpu"
        else:
            effective_provider = "not_used"
        return {
            "intersection_dispatch": dispatch,
            "intersection_batch_count": self.batch_count,
            "intersection_batch_max_size": self.batch_max_size,
            "intersection_ray_count": self.batch_ray_count + self.scalar_query_count,
            "intersection_scalar_query_count": self.scalar_query_count,
            "intersection_sec": self.elapsed_sec,
            "intersection_query_wall_sec": self.intersection_query_wall_sec,
            "intersection_timing_scope": "batch_dispatch_only",
            "requested_intersection_provider": self.requested_provider,
            "intersection_provider": effective_provider,
            "reference_scalar_query_count": self.reference_scalar_query_count,
            "reference_batch_count": self.reference_batch_count,
            "reference_batch_sec": self.reference_batch_sec,
            "native_available": self.native_available,
            "native_used": self.native_success_count > 0,
            "native_batch": self.native_batch_success_count > 0,
            "native_provider_version": self.native_provider_version,
            "native_provider_disabled": self.native_provider_disabled,
            "native_attempt_count": self.native_attempt_count,
            "native_attempt_ray_count": self.native_attempt_ray_count,
            "native_success_count": self.native_success_count,
            "native_success_ray_count": self.native_success_ray_count,
            "native_scalar_success_count": self.native_scalar_success_count,
            "native_batch_success_count": self.native_batch_success_count,
            "native_scene_build_sec": self.native_scene_build_sec,
            "native_jit_compile_sec": self.native_jit_compile_sec,
            "native_execute_sec": self.native_execute_sec,
            "native_cpu_parallel_batch_count": self.native_cpu_parallel_batch_count,
            "native_cpu_parallel_max_workers": self.native_cpu_parallel_max_workers,
            "intersection_fallback_count": self.fallback_count,
            "intersection_fallback_ray_count": self.fallback_ray_count,
            "intersection_fallback_phase": self.fallback_phase,
            "intersection_fallback_reason": self.fallback_reason,
            "intersection_provider_unavailable_reason": self.unavailable_reason,
            "gpu_cuda_requested": self.requested_provider == "gpu_cuda",
            "gpu_cuda_available": (
                self.gpu_cuda_available_state
                if self.requested_provider == "gpu_cuda"
                else None
            ),
            "gpu_cuda_used": (
                self.requested_provider == "gpu_cuda"
                and self.gpu_cuda_gpu_success_count > 0
            ),
            "gpu_cuda_contract": (
                GPU_CUDA_INTERSECTION_CONTRACT
                if self.requested_provider == "gpu_cuda"
                else "not_requested"
            ),
            "gpu_cuda_strict_float64": (
                True if self.requested_provider == "gpu_cuda" else None
            ),
            "gpu_cuda_device_name": self.gpu_cuda_device_name,
            "gpu_cuda_compute_capability": self.gpu_cuda_compute_capability,
            "gpu_cuda_device_id": self.gpu_cuda_device_id,
            "gpu_cuda_numba_version": (
                self.gpu_cuda_numba_version
                if self.requested_provider == "gpu_cuda"
                else None
            ),
            "gpu_cuda_toolkit_layout": self.gpu_cuda_toolkit_layout,
            "gpu_cuda_scene_upload_sec": self.gpu_cuda_scene_upload_sec,
            "gpu_cuda_workspace_prepare_sec": (
                self.gpu_cuda_workspace_prepare_sec
            ),
            "gpu_cuda_input_upload_sec": self.gpu_cuda_input_upload_sec,
            "gpu_cuda_jit_launch_sec": self.gpu_cuda_jit_launch_sec,
            "gpu_cuda_kernel_sec": self.gpu_cuda_kernel_sec,
            "gpu_cuda_output_download_sec": self.gpu_cuda_output_download_sec,
            "gpu_cuda_device_scene_reuse_count": (
                self.gpu_cuda_device_scene_reuse_count
            ),
            "gpu_cuda_workspace_reuse_count": (
                self.gpu_cuda_workspace_reuse_count
            ),
            "gpu_cuda_execution_policy": (
                "not_requested"
                if self.requested_provider != "gpu_cuda"
                else (
                    "hybrid_numba_cpu_small_wave_v1"
                    if self.gpu_cuda_hybrid_cpu_below_rays > 0
                    else "gpu_only_v1"
                )
            ),
            "gpu_cuda_hybrid_cpu_below_rays": (
                self.gpu_cuda_hybrid_cpu_below_rays
            ),
            "gpu_cuda_hybrid_cpu_attempt_count": (
                self.gpu_cuda_hybrid_cpu_attempt_count
            ),
            "gpu_cuda_hybrid_cpu_attempt_ray_count": (
                self.gpu_cuda_hybrid_cpu_attempt_ray_count
            ),
            "gpu_cuda_hybrid_cpu_success_count": (
                self.gpu_cuda_hybrid_cpu_success_count
            ),
            "gpu_cuda_hybrid_cpu_success_ray_count": (
                self.gpu_cuda_hybrid_cpu_success_ray_count
            ),
            "gpu_cuda_hybrid_cpu_execute_sec": (
                self.gpu_cuda_hybrid_cpu_execute_sec
            ),
            "gpu_cuda_hybrid_cpu_failure_count": (
                self.gpu_cuda_hybrid_cpu_failure_count
            ),
            "gpu_cuda_hybrid_cpu_failure_reason": (
                self.gpu_cuda_hybrid_cpu_failure_reason
            ),
            "gpu_cuda_hybrid_cpu_disabled": (
                self.gpu_cuda_hybrid_cpu_disabled
            ),
            "gpu_cuda_hybrid_bypass_count": (
                self.gpu_cuda_hybrid_bypass_count
            ),
            "gpu_cuda_hybrid_bypass_ray_count": (
                self.gpu_cuda_hybrid_bypass_ray_count
            ),
            "gpu_cuda_gpu_attempt_count": self.gpu_cuda_gpu_attempt_count,
            "gpu_cuda_gpu_attempt_ray_count": (
                self.gpu_cuda_gpu_attempt_ray_count
            ),
            "gpu_cuda_gpu_success_count": self.gpu_cuda_gpu_success_count,
            "gpu_cuda_gpu_success_ray_count": (
                self.gpu_cuda_gpu_success_ray_count
            ),
        }


@dataclass(slots=True)
class _GpuResidentWavefrontStats:
    requested_mode: str
    effective_mode: str
    selection_reason: str
    attempt_count: int = 0
    attempt_primary_count: int = 0
    success_count: int = 0
    success_primary_count: int = 0
    logical_intersection_rows: int = 0
    fallback_count: int = 0
    fallback_primary_count: int = 0
    fallback_phase: Optional[str] = None
    fallback_reason: Optional[str] = None
    provider_disabled: bool = False
    bindings_upload_sec: float = 0.0
    workspace_prepare_sec: float = 0.0
    input_upload_sec: float = 0.0
    jit_compile_sec: float = 0.0
    kernel_sec: float = 0.0
    output_download_sec: float = 0.0
    tape_build_sec: float = 0.0
    total_sec: float = 0.0
    device_name: Optional[str] = None
    compute_capability: Optional[str] = None
    reused_bindings_count: int = 0
    reused_workspace_count: int = 0
    accumulator_success_count: int = 0
    accumulator_jit_compile_sec: float = 0.0
    accumulator_state_upload_sec: float = 0.0
    accumulator_kernel_sec: float = 0.0
    accumulator_output_download_sec: float = 0.0
    accumulator_input_bytes: int = 0
    accumulator_output_bytes: int = 0
    accumulator_reused_state_count: int = 0
    accumulator_partition_count: int = 1
    accumulator_partition_workspace_bytes: int = 0
    accumulator_aggregation_contract: Optional[str] = None
    accumulator_receiver_moment_contract: Optional[str] = None
    accumulator_receiver_moment_workspace_bytes: int = 0
    accumulator_receiver_flux_contract: Optional[str] = None
    accumulator_receiver_flux_workspace_bytes: int = 0
    accumulator_receiver_hit_hint_count: int = 0
    receiver_hit_hint_download_bytes: int = 0
    emission_hint_download_bytes: int = 0
    accumulator_emitted_flux_contract: Optional[str] = None
    accumulator_emitted_flux_workspace_bytes: int = 0
    accumulator_receiver_uniform_kernel_count: int = 0
    accumulator_receiver_grid_contract: Optional[str] = None
    accumulator_receiver_grid_workspace_bytes: int = 0
    accumulator_receiver_reduction_skipped_count: int = 0
    selected_path_count: int = 0
    skipped_path_count: int = 0
    path_select_sec: float = 0.0
    path_retrace_sec: float = 0.0
    path_download_sec: float = 0.0
    workspace_contract: Optional[str] = None
    workspace_peak_bytes: int = 0
    event_geometry_capacity: int = 0
    event_record_depth: int = 0
    event_max_batch_size: int = 0
    event_window_contract: Optional[str] = None
    event_window_retry_count: int = 0
    event_window_retry_max_record_depth: int = 0
    event_window_retry_max_next_depth: int = 0
    event_window_retried_primary_count: int = 0
    event_window_abandoned_kernel_sec: float = 0.0
    event_window_abandoned_total_sec: float = 0.0
    pair_bvh_selected_batches: int = 0
    pair_scene_prepare_sec: float = 0.0

    def record_window_retry(self, error):
        self.event_window_retry_count += 1
        self.event_window_retry_max_record_depth = max(self.event_window_retry_max_record_depth, error.record_depth)
        self.event_window_retry_max_next_depth = max(self.event_window_retry_max_next_depth, error.next_depth)
        self.event_window_retried_primary_count += error.ray_count
        self.event_window_abandoned_kernel_sec += error.kernel_sec
        self.event_window_abandoned_total_sec += error.total_sec
        self.workspace_peak_bytes = max(self.workspace_peak_bytes, error.workspace_bytes)

    def record_attempt(self, primary_count: int) -> None:
        self.attempt_count += 1
        self.attempt_primary_count += int(primary_count)

    def record_success(
        self,
        primary_count: int,
        execution: GpuResidentWavefrontExecution,
    ) -> None:
        self.success_count += 1
        self.success_primary_count += int(primary_count)
        self.logical_intersection_rows += execution.logical_intersection_rows
        self.pair_bvh_selected_batches += int(execution.pair_bvh_selected)
        self.pair_scene_prepare_sec += execution.pair_scene_prepare_sec
        self.bindings_upload_sec += execution.bindings_upload_sec
        self.workspace_prepare_sec += execution.workspace_prepare_sec
        self.input_upload_sec += execution.input_upload_sec
        self.jit_compile_sec += execution.jit_compile_sec
        self.kernel_sec += execution.kernel_sec
        self.output_download_sec += execution.output_download_sec
        self.tape_build_sec += execution.tape_build_sec
        self.total_sec += execution.total_sec
        self.device_name = execution.device_name
        self.compute_capability = execution.compute_capability
        self.reused_bindings_count += int(execution.reused_device_bindings)
        self.reused_workspace_count += int(execution.reused_workspace)
        self.selected_path_count += execution.selected_path_count
        self.skipped_path_count += execution.skipped_path_count
        self.path_select_sec += execution.path_select_sec
        self.path_retrace_sec += execution.path_retrace_sec
        self.path_download_sec += execution.path_download_sec
        self.workspace_contract = execution.workspace_contract
        self.workspace_peak_bytes = max(
            self.workspace_peak_bytes,
            execution.workspace_bytes,
        )
        self.event_geometry_capacity = max(
            self.event_geometry_capacity,
            execution.event_geometry_capacity,
        )
        self.event_record_depth = max(self.event_record_depth, execution.event_record_depth)
        self.event_max_batch_size = max(self.event_max_batch_size, primary_count)
        self.receiver_hit_hint_download_bytes += execution.receiver_hit_hint_download_bytes
        self.emission_hint_download_bytes += execution.emission_hint_download_bytes
        if execution.event_window_contract is not None:
            self.event_window_contract = execution.event_window_contract
        if execution.summary_execution is not None:
            accumulator = execution.summary_execution
            self.accumulator_emitted_flux_contract = accumulator.emitted_flux_contract
            self.accumulator_receiver_uniform_kernel_count += int(accumulator.receiver_uniform_kernel_used)
            self.accumulator_receiver_grid_contract = accumulator.receiver_grid_contract
            self.accumulator_receiver_grid_workspace_bytes = max(self.accumulator_receiver_grid_workspace_bytes, accumulator.receiver_grid_workspace_bytes)
            self.accumulator_emitted_flux_workspace_bytes = max(self.accumulator_emitted_flux_workspace_bytes, accumulator.emitted_flux_workspace_bytes)
            self.accumulator_receiver_moment_contract = accumulator.receiver_moment_contract
            self.accumulator_receiver_moment_workspace_bytes = max(
                self.accumulator_receiver_moment_workspace_bytes, accumulator.receiver_moment_workspace_bytes,
            )
            self.accumulator_receiver_flux_contract = accumulator.receiver_flux_contract
            self.accumulator_receiver_hit_hint_count += int(accumulator.receiver_hit_hint_used)
            self.accumulator_receiver_reduction_skipped_count += int(accumulator.receiver_reduction_skipped)
            self.accumulator_receiver_flux_workspace_bytes = max(
                self.accumulator_receiver_flux_workspace_bytes, accumulator.receiver_flux_workspace_bytes,
            )
            self.accumulator_partition_count = max(self.accumulator_partition_count, accumulator.partition_count)
            self.accumulator_partition_workspace_bytes = max(self.accumulator_partition_workspace_bytes, accumulator.partition_workspace_bytes)
            if self.accumulator_aggregation_contract is None:
                self.accumulator_aggregation_contract = accumulator.accumulation_contract
            elif self.accumulator_aggregation_contract != accumulator.accumulation_contract:
                self.accumulator_aggregation_contract = "mixed_fp64_summary_v1"
            self.accumulator_success_count += 1
            self.accumulator_jit_compile_sec += accumulator.jit_compile_sec
            self.accumulator_state_upload_sec += accumulator.state_upload_sec
            self.accumulator_kernel_sec += accumulator.kernel_sec
            self.accumulator_output_download_sec += (
                accumulator.output_download_sec
            )
            self.accumulator_input_bytes += accumulator.input_bytes
            self.accumulator_output_bytes += accumulator.output_bytes
            self.accumulator_reused_state_count += int(
                accumulator.reused_device_state
            )

    def record_failure(
        self,
        primary_count: int,
        phase: str,
        reason: str,
    ) -> None:
        self.fallback_count += 1
        self.fallback_primary_count += int(primary_count)
        self.fallback_phase = phase
        self.fallback_reason = reason
        self.provider_disabled = True
        self.effective_mode = "host_roundtrip"
        self.selection_reason = "gpu_resident_failed_closed_to_host"

    def to_summary(self) -> Dict[str, object]:
        return {
            "requested_wavefront_residency": self.requested_mode,
            "wavefront_residency": (
                "gpu_resident"
                if self.success_count > 0 and self.fallback_count == 0
                else (
                    "mixed"
                    if self.success_count > 0 and self.fallback_count > 0
                    else self.effective_mode
                )
            ),
            "wavefront_residency_selection_reason": self.selection_reason,
            "gpu_resident_wavefront_contract": GPU_RESIDENT_WAVEFRONT_CONTRACT,
            "gpu_resident_wavefront_strict_float64": True,
            "gpu_pair_bvh_selected_batches": self.pair_bvh_selected_batches,
            "gpu_pair_bvh_contract": pair_scene_backend.PAIR_BVH_CONTRACT if self.pair_bvh_selected_batches else None,
            "gpu_pair_scene_prepare_sec": self.pair_scene_prepare_sec,
            "gpu_event_window_contract": self.event_window_contract,
            "gpu_event_record_depth": self.event_record_depth,
            "gpu_event_max_batch_size": self.event_max_batch_size,
            "gpu_event_window_retry_count": self.event_window_retry_count,
            "gpu_event_window_retry_max_record_depth": self.event_window_retry_max_record_depth,
            "gpu_event_window_retry_max_next_depth": self.event_window_retry_max_next_depth,
            "gpu_event_window_retried_primary_count": self.event_window_retried_primary_count,
            "gpu_event_window_abandoned_kernel_sec": self.event_window_abandoned_kernel_sec,
            "gpu_event_window_abandoned_total_sec": self.event_window_abandoned_total_sec,
            "gpu_resident_wavefront_attempt_count": self.attempt_count,
            "gpu_resident_wavefront_attempt_primary_count": (
                self.attempt_primary_count
            ),
            "gpu_resident_wavefront_success_count": self.success_count,
            "gpu_resident_wavefront_success_primary_count": (
                self.success_primary_count
            ),
            "gpu_resident_wavefront_logical_intersection_rows": (
                self.logical_intersection_rows
            ),
            "gpu_resident_wavefront_fallback_count": self.fallback_count,
            "gpu_resident_wavefront_fallback_primary_count": (
                self.fallback_primary_count
            ),
            "gpu_resident_wavefront_fallback_phase": self.fallback_phase,
            "gpu_resident_wavefront_fallback_reason": self.fallback_reason,
            "gpu_resident_wavefront_provider_disabled": self.provider_disabled,
            "gpu_resident_wavefront_bindings_upload_sec": (
                self.bindings_upload_sec
            ),
            "gpu_resident_wavefront_workspace_prepare_sec": (
                self.workspace_prepare_sec
            ),
            "gpu_resident_wavefront_input_upload_sec": self.input_upload_sec,
            "gpu_resident_wavefront_jit_compile_sec": self.jit_compile_sec,
            "gpu_resident_wavefront_kernel_sec": self.kernel_sec,
            "gpu_resident_wavefront_output_download_sec": (
                self.output_download_sec
            ),
            "gpu_resident_wavefront_tape_build_sec": self.tape_build_sec,
            "gpu_resident_wavefront_total_sec": self.total_sec,
            "gpu_resident_wavefront_device_name": self.device_name,
            "gpu_resident_wavefront_compute_capability": (
                self.compute_capability
            ),
            "gpu_resident_wavefront_reused_bindings_count": (
                self.reused_bindings_count
            ),
            "gpu_resident_wavefront_reused_workspace_count": (
                self.reused_workspace_count
            ),
            "gpu_summary_accumulator_contract": (
                GPU_SUMMARY_ACCUMULATOR_CONTRACT
            ),
            "gpu_summary_accumulator_success_count": (
                self.accumulator_success_count
            ),
            "gpu_summary_partition_count": self.accumulator_partition_count,
            "gpu_summary_partition_workspace_bytes": self.accumulator_partition_workspace_bytes,
            "gpu_summary_aggregation_contract": self.accumulator_aggregation_contract,
            "gpu_summary_receiver_moment_contract": self.accumulator_receiver_moment_contract,
            "gpu_summary_receiver_moment_workspace_bytes": self.accumulator_receiver_moment_workspace_bytes,
            "gpu_summary_receiver_flux_contract": self.accumulator_receiver_flux_contract,
            "gpu_summary_receiver_flux_workspace_bytes": self.accumulator_receiver_flux_workspace_bytes,
            "gpu_summary_accumulator_state_upload_sec": (
                self.accumulator_state_upload_sec
            ),
            "gpu_summary_accumulator_jit_compile_sec": (
                self.accumulator_jit_compile_sec
            ),
            "gpu_summary_accumulator_kernel_sec": self.accumulator_kernel_sec,
            "gpu_summary_accumulator_output_download_sec": (
                self.accumulator_output_download_sec
            ),
            "gpu_summary_accumulator_input_bytes": (
                self.accumulator_input_bytes
            ),
            "gpu_summary_accumulator_output_bytes": (
                self.accumulator_output_bytes
            ),
            "gpu_summary_receiver_hit_hint_count": self.accumulator_receiver_hit_hint_count,
            "gpu_resident_receiver_hit_hint_download_bytes": self.receiver_hit_hint_download_bytes,
            "gpu_resident_emission_hint_download_bytes": self.emission_hint_download_bytes,
            "gpu_summary_emitted_flux_contract": self.accumulator_emitted_flux_contract,
            "gpu_summary_emitted_flux_workspace_bytes": self.accumulator_emitted_flux_workspace_bytes,
            "gpu_summary_receiver_uniform_kernel_count": self.accumulator_receiver_uniform_kernel_count,
            "gpu_summary_receiver_grid_contract": self.accumulator_receiver_grid_contract,
            "gpu_summary_receiver_grid_workspace_bytes": self.accumulator_receiver_grid_workspace_bytes,
            "gpu_summary_receiver_reduction_skipped_count": self.accumulator_receiver_reduction_skipped_count,
            "gpu_summary_accumulator_reused_state_count": (
                self.accumulator_reused_state_count
            ),
            "gpu_summary_selected_path_count": self.selected_path_count,
            "gpu_summary_skipped_path_count": self.skipped_path_count,
            "gpu_summary_path_select_sec": self.path_select_sec,
            "gpu_summary_path_retrace_sec": self.path_retrace_sec,
            "gpu_summary_path_download_sec": self.path_download_sec,
            "gpu_resident_workspace_contract": self.workspace_contract,
            "gpu_resident_workspace_peak_bytes": self.workspace_peak_bytes,
            "gpu_resident_event_geometry_capacity": (
                self.event_geometry_capacity
            ),
        }


@dataclass(slots=True)
class _PrimarySamplingStats:
    requested_strategy: str
    receiver_fraction: float
    applied_emitter_count: int = 0
    fallback_emitter_count: int = 0
    fallback_reasons: Dict[str, int] = field(default_factory=dict)
    sampled_ray_count: int = 0
    receiver_directed_ray_count: int = 0
    weight_sum: float = 0.0
    weight_square_sum: float = 0.0
    minimum_weight: float = float("inf")
    maximum_weight: float = 0.0

    def record_fallback(self, reason: str) -> None:
        self.fallback_emitter_count += 1
        self.fallback_reasons[reason] = self.fallback_reasons.get(reason, 0) + 1

    def record_batch(self, weights: np.ndarray, directed_count: int) -> None:
        values = np.ascontiguousarray(weights, dtype=np.float64)
        if values.ndim != 1 or not np.all(np.isfinite(values)):
            raise ValueError("primary sampling weights must be a finite vector")
        self.sampled_ray_count += len(values)
        self.receiver_directed_ray_count += int(directed_count)
        if not len(values):
            return
        self.weight_sum += float(np.sum(values, dtype=np.float64))
        self.weight_square_sum += float(
            np.sum(values * values, dtype=np.float64)
        )
        self.minimum_weight = min(self.minimum_weight, float(np.min(values)))
        self.maximum_weight = max(self.maximum_weight, float(np.max(values)))

    def to_summary(self) -> Dict[str, object]:
        effective_strategy = "source"
        if self.applied_emitter_count:
            effective_strategy = (
                self.requested_strategy
                if self.fallback_emitter_count == 0
                else "mixed"
            )
        effective_sample_size = (
            self.weight_sum * self.weight_sum / self.weight_square_sum
            if self.weight_square_sum > 0.0
            else 0.0
        )
        return {
            "primary_sampling_contract": "receiver_directed_primary_mis_v1",
            "requested_primary_sampling_strategy": self.requested_strategy,
            "primary_sampling_strategy": effective_strategy,
            "receiver_importance_fraction": self.receiver_fraction,
            "primary_sampling_applied_emitter_count": (
                self.applied_emitter_count
            ),
            "primary_sampling_fallback_emitter_count": (
                self.fallback_emitter_count
            ),
            "primary_sampling_fallback_reasons": dict(self.fallback_reasons),
            "primary_sampling_ray_count": self.sampled_ray_count,
            "primary_sampling_receiver_directed_ray_count": (
                self.receiver_directed_ray_count
            ),
            "primary_sampling_receiver_directed_fraction": (
                self.receiver_directed_ray_count / self.sampled_ray_count
                if self.sampled_ray_count
                else 0.0
            ),
            "primary_sampling_weight_mean": (
                self.weight_sum / self.sampled_ray_count
                if self.sampled_ray_count
                else 1.0
            ),
            "primary_sampling_weight_min": (
                self.minimum_weight
                if self.sampled_ray_count
                else 1.0
            ),
            "primary_sampling_weight_max": (
                self.maximum_weight
                if self.sampled_ray_count
                else 1.0
            ),
            "primary_sampling_effective_sample_size": effective_sample_size,
            "primary_sampling_effective_sample_ratio": (
                effective_sample_size / self.sampled_ray_count
                if self.sampled_ray_count
                else 1.0
            ),
        }


@dataclass(slots=True)
class _BounceSamplingStats:
    requested_strategy: str
    receiver_fraction: float
    eligible_surface_count: int = 0
    receiver_directed_ray_count: int = 0
    zero_weight_count: int = 0
    unsupported_surface_count: int = 0
    fallback_reasons: Dict[str, int] = field(default_factory=dict)
    weight_sum: float = 0.0
    weight_square_sum: float = 0.0
    minimum_weight: float = float("inf")
    maximum_weight: float = 0.0

    def record_fallback(self, reason: str, count: int = 1) -> None:
        self.fallback_reasons[reason] = (
            self.fallback_reasons.get(reason, 0) + int(count)
        )

    def record_plan(self, result: CounterWavefrontPlanResult) -> None:
        eligible = np.asarray(result.importance_eligible_mask, dtype=np.bool_)
        unsupported_count = int(
            np.count_nonzero(result.importance_unsupported_mask)
        )
        self.unsupported_surface_count += unsupported_count
        if unsupported_count:
            self.record_fallback("unsupported_scatter_model", unsupported_count)
        count = int(np.count_nonzero(eligible))
        if not count:
            return
        values = np.asarray(result.importance_weights[eligible], dtype=np.float64)
        self.eligible_surface_count += count
        self.receiver_directed_ray_count += int(
            np.count_nonzero(result.importance_directed_mask & eligible)
        )
        self.zero_weight_count += int(
            np.count_nonzero(result.importance_zero_weight_mask & eligible)
        )
        self.weight_sum += float(np.sum(values, dtype=np.float64))
        self.weight_square_sum += float(np.sum(values * values, dtype=np.float64))
        self.minimum_weight = min(self.minimum_weight, float(np.min(values)))
        self.maximum_weight = max(self.maximum_weight, float(np.max(values)))

    def record_gpu_execution(self, execution: GpuResidentWavefrontExecution) -> None:
        count = int(execution.bounce_importance_eligible_count)
        self.eligible_surface_count += count
        self.receiver_directed_ray_count += int(
            execution.bounce_importance_directed_count
        )
        self.zero_weight_count += int(execution.bounce_importance_zero_weight_count)
        unsupported_count = int(execution.bounce_importance_unsupported_count)
        self.unsupported_surface_count += unsupported_count
        if unsupported_count:
            self.record_fallback("unsupported_scatter_model", unsupported_count)
        if not count:
            return
        self.weight_sum += float(execution.bounce_importance_weight_sum)
        self.weight_square_sum += float(
            execution.bounce_importance_weight_square_sum
        )
        self.minimum_weight = min(
            self.minimum_weight,
            float(execution.bounce_importance_weight_min),
        )
        self.maximum_weight = max(
            self.maximum_weight,
            float(execution.bounce_importance_weight_max),
        )

    def to_summary(self) -> Dict[str, object]:
        effective_strategy = "source"
        if self.eligible_surface_count:
            effective_strategy = (
                "receiver_mis"
                if not self.fallback_reasons and not self.unsupported_surface_count
                else "mixed"
            )
        effective_sample_size = (
            self.weight_sum * self.weight_sum / self.weight_square_sum
            if self.weight_square_sum > 0.0
            else 0.0
        )
        return {
            "bounce_sampling_contract": (
                "receiver_directed_bsdf_lambertian_bounce_mis_v2"
            ),
            "requested_bounce_sampling_strategy": self.requested_strategy,
            "bounce_sampling_strategy": effective_strategy,
            "bounce_receiver_importance_fraction": self.receiver_fraction,
            "bounce_sampling_eligible_surface_count": self.eligible_surface_count,
            "bounce_sampling_receiver_directed_ray_count": (
                self.receiver_directed_ray_count
            ),
            "bounce_sampling_receiver_directed_fraction": (
                self.receiver_directed_ray_count / self.eligible_surface_count
                if self.eligible_surface_count
                else 0.0
            ),
            "bounce_sampling_zero_weight_count": self.zero_weight_count,
            "bounce_sampling_unsupported_surface_count": (
                self.unsupported_surface_count
            ),
            "bounce_sampling_fallback_reasons": dict(self.fallback_reasons),
            "bounce_sampling_weight_mean": (
                self.weight_sum / self.eligible_surface_count
                if self.eligible_surface_count
                else 1.0
            ),
            "bounce_sampling_weight_min": (
                self.minimum_weight if self.eligible_surface_count else 1.0
            ),
            "bounce_sampling_weight_max": (
                self.maximum_weight if self.eligible_surface_count else 1.0
            ),
            "bounce_sampling_effective_sample_size": effective_sample_size,
            "bounce_sampling_effective_sample_ratio": (
                effective_sample_size / self.eligible_surface_count
                if self.eligible_surface_count
                else 1.0
            ),
        }


@dataclass(slots=True)
class _WavefrontPlannerStats:
    """Run-local capability, fallback and timing state for reflection planning."""

    requested_provider: str = "auto"
    rng_contract: str = "per_primary_seeded_v1"
    logical_row_count: int = 0
    python_sidecar_row_count: int = 0
    native_attempt_count: int = 0
    native_attempt_row_count: int = 0
    native_success_count: int = 0
    native_success_row_count: int = 0
    native_face_table_prepare_sec: float = 0.0
    native_input_prepare_sec: float = 0.0
    native_dispatch_sec: float = 0.0
    native_execute_sec: float = 0.0
    native_result_validation_sec: float = 0.0
    native_parallel_batch_count: int = 0
    native_parallel_max_workers: int = 1
    native_jit_compile_sec: float = 0.0
    native_provider_version: Optional[str] = None
    native_available: Optional[bool] = None
    native_provider_disabled: bool = False
    fallback_count: int = 0
    fallback_row_count: int = 0
    fallback_phase: Optional[str] = None
    fallback_reason: Optional[str] = None
    unavailable_reason: Optional[str] = None
    face_tables_prepared: bool = False
    face_reflectance: Optional[np.ndarray] = None
    face_roughness: Optional[np.ndarray] = None
    face_scatter: Optional[np.ndarray] = None
    counter_face_tables_prepared: bool = False
    face_specular_ratio: Optional[np.ndarray] = None
    face_gaussian_sigma_deg: Optional[np.ndarray] = None
    bsdf_packed: Optional[PackedBsdf] = None
    bsdf_face_ids: Optional[np.ndarray] = None

    @property
    def native_requested(self) -> bool:
        return self.requested_provider == "numba_cpu"

    def prepare_face_tables(
        self,
        resolved_optical_by_face: List,
    ) -> Optional[Tuple[np.ndarray, np.ndarray, np.ndarray]]:
        if not self.native_requested and self.rng_contract != "counter_rng_v2":
            return None
        if self.native_provider_disabled and not self.face_tables_prepared:
            return None
        if self.face_tables_prepared:
            assert self.face_reflectance is not None
            assert self.face_roughness is not None
            assert self.face_scatter is not None
            return (
                self.face_reflectance,
                self.face_roughness,
                self.face_scatter,
            )

        started = time.perf_counter()
        try:
            palette_tables = (
                resolved_optical_by_face.numeric_tables(scatter_codes_from_names)
                if isinstance(resolved_optical_by_face, ResolvedOpticalFaces) else None
            )
            reflectance = palette_tables[0] if palette_tables is not None else np.asarray(
                [
                    resolved.profile.reflectance
                    for resolved in resolved_optical_by_face
                ],
                dtype=np.float64,
            )
            roughness = palette_tables[1] if palette_tables is not None else np.asarray(
                [resolved.profile.roughness for resolved in resolved_optical_by_face],
                dtype=np.float64,
            )
            scatter = palette_tables[2] if palette_tables is not None else scatter_codes_from_names(
                ("bsdf" if resolved.profile.bsdf_asset_id else resolved.profile.scatter_model)
                for resolved in resolved_optical_by_face
            )
            reflectance.setflags(write=False)
            roughness.setflags(write=False)
        except Exception:
            self.record_input_prepare_failure(0)
            return None
        finally:
            self.native_face_table_prepare_sec += time.perf_counter() - started

        self.face_tables_prepared = True
        self.face_reflectance = reflectance
        self.face_roughness = roughness
        self.face_scatter = scatter
        if palette_tables is not None:
            self.face_specular_ratio, self.face_gaussian_sigma_deg = palette_tables[3:]
            self.counter_face_tables_prepared = True
        return reflectance, roughness, scatter

    def prepare_counter_face_tables(
        self,
        resolved_optical_by_face: List,
    ) -> Optional[
        Tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray, np.ndarray]
    ]:
        """Build the complete face table required by ``counter_rng_v2``."""

        base = self.prepare_face_tables(resolved_optical_by_face)
        if base is None:
            return None
        if self.counter_face_tables_prepared:
            assert self.face_specular_ratio is not None
            assert self.face_gaussian_sigma_deg is not None
            return (*base, self.face_specular_ratio, self.face_gaussian_sigma_deg)
        started = time.perf_counter()
        try:
            specular_ratio = np.asarray(
                [
                    resolved.profile.specular_ratio
                    for resolved in resolved_optical_by_face
                ],
                dtype=np.float64,
            )
            gaussian_sigma = np.asarray(
                [
                    resolved.profile.gaussian_sigma_deg
                    for resolved in resolved_optical_by_face
                ],
                dtype=np.float64,
            )
            specular_ratio.setflags(write=False)
            gaussian_sigma.setflags(write=False)
        except Exception:
            self.record_input_prepare_failure(0)
            return None
        finally:
            self.native_face_table_prepare_sec += time.perf_counter() - started
        self.counter_face_tables_prepared = True
        self.face_specular_ratio = specular_ratio
        self.face_gaussian_sigma_deg = gaussian_sigma
        return (*base, specular_ratio, gaussian_sigma)

    def plan_native(
        self,
        batch: WavefrontPlanInput,
    ) -> Optional[WavefrontPlanResult]:
        row_count = len(batch)
        if row_count == 0:
            return None
        self.native_attempt_count += 1
        self.native_attempt_row_count += row_count
        started = time.perf_counter()
        try:
            execution = plan_deterministic_native_cpu(batch)
            try:
                result = execution.result
                valid_result = (
                    len(result) == row_count
                    and bool(np.all(result.supported_mask))
                )
            except Exception as exc:
                raise NativeCpuWavefrontProviderError(
                    "result_validation",
                    "native_wavefront_invalid_output",
                ) from exc
            if not valid_result:
                raise NativeCpuWavefrontProviderError(
                    "result_validation",
                    "native_wavefront_unsupported_output",
                )
        except NativeCpuWavefrontUnavailable as exc:
            self.native_available = False
            self.native_provider_disabled = True
            self.unavailable_reason = exc.reason_code
        except NativeCpuWavefrontProviderError as exc:
            self.native_available = True
            self.native_provider_disabled = True
            self.fallback_count += 1
            self.fallback_row_count += row_count
            self.fallback_phase = exc.phase
            self.fallback_reason = exc.reason_code
        except Exception:
            self.native_available = True
            self.native_provider_disabled = True
            self.fallback_count += 1
            self.fallback_row_count += row_count
            self.fallback_phase = "execute"
            self.fallback_reason = "native_wavefront_unexpected_failure"
        else:
            self.native_available = True
            self.native_success_count += 1
            self.native_success_row_count += row_count
            self.native_execute_sec += execution.execute_sec
            self.native_jit_compile_sec += execution.jit_compile_sec
            self.native_provider_version = execution.numba_version
            self.native_dispatch_sec += time.perf_counter() - started
            return result
        self.native_dispatch_sec += time.perf_counter() - started
        return None

    def plan_counter_native(
        self,
        batch: CounterWavefrontPlanInput,
    ) -> Optional[CounterWavefrontPlanResult]:
        row_count = len(batch)
        if row_count == 0:
            return None
        self.native_attempt_count += 1
        self.native_attempt_row_count += row_count
        started = time.perf_counter()
        try:
            execution = plan_counter_native_cpu(batch)
            result = execution.result
            if len(result) != row_count or not bool(np.all(result.supported_mask)):
                raise NativeCpuCounterWavefrontProviderError(
                    "result_validation",
                    "native_counter_wavefront_unsupported_output",
                )
        except NativeCpuCounterWavefrontUnavailable as exc:
            self.native_available = False
            self.native_provider_disabled = True
            self.unavailable_reason = exc.reason_code
        except NativeCpuCounterWavefrontProviderError as exc:
            self.native_available = True
            self.native_provider_disabled = True
            self.fallback_count += 1
            self.fallback_row_count += row_count
            self.fallback_phase = exc.phase
            self.fallback_reason = exc.reason_code
        except Exception:
            self.native_available = True
            self.native_provider_disabled = True
            self.fallback_count += 1
            self.fallback_row_count += row_count
            self.fallback_phase = "execute"
            self.fallback_reason = "native_counter_wavefront_unexpected_failure"
        else:
            self.native_available = True
            self.native_success_count += 1
            self.native_success_row_count += row_count
            self.native_execute_sec += execution.execute_sec
            self.native_result_validation_sec += execution.result_validation_sec
            workers = int(getattr(execution, "parallel_workers", 1))
            self.native_parallel_batch_count += int(workers > 1)
            self.native_parallel_max_workers = max(self.native_parallel_max_workers, workers)
            self.native_jit_compile_sec += execution.jit_compile_sec
            self.native_provider_version = execution.numba_version
            self.native_dispatch_sec += time.perf_counter() - started
            return result
        self.native_dispatch_sec += time.perf_counter() - started
        return None

    def record_python_rows(self, row_count: int) -> None:
        self.python_sidecar_row_count += row_count

    def record_input_prepare_failure(self, row_count: int) -> None:
        self.native_provider_disabled = True
        self.fallback_count += 1
        self.fallback_row_count += row_count
        self.fallback_phase = "input_prepare"
        self.fallback_reason = "native_wavefront_input_prepare_failed"

    def to_summary(self) -> Dict[str, object]:
        if self.native_success_row_count and self.python_sidecar_row_count:
            effective_provider = "mixed"
        elif self.native_success_row_count:
            effective_provider = "numba_cpu"
        elif self.python_sidecar_row_count:
            effective_provider = "python_cpu"
        else:
            effective_provider = "not_used"
        return {
            "requested_wavefront_planner": self.requested_provider,
            "wavefront_planner": effective_provider,
            "wavefront_planner_contract": (
                COUNTER_WAVEFRONT_CONTRACT
                if self.rng_contract == "counter_rng_v2"
                else "deterministic_reflection_v1"
            ),
            "wavefront_planner_rng_algorithm": (
                COUNTER_WAVEFRONT_RNG_ALGORITHM
                if self.rng_contract == "counter_rng_v2"
                else "python_random_mt19937_v1"
            ),
            "wavefront_planner_logical_row_count": self.logical_row_count,
            "wavefront_planner_python_sidecar_row_count": (
                self.python_sidecar_row_count
            ),
            "wavefront_planner_native_available": self.native_available,
            "wavefront_planner_native_parallel_batch_count": self.native_parallel_batch_count,
            "wavefront_planner_native_parallel_max_workers": self.native_parallel_max_workers,
            "wavefront_planner_native_used": self.native_success_count > 0,
            "wavefront_planner_native_provider_version": (
                self.native_provider_version
            ),
            "wavefront_planner_native_provider_disabled": (
                self.native_provider_disabled
            ),
            "wavefront_planner_native_attempt_count": self.native_attempt_count,
            "wavefront_planner_native_attempt_row_count": (
                self.native_attempt_row_count
            ),
            "wavefront_planner_native_success_count": self.native_success_count,
            "wavefront_planner_native_success_row_count": (
                self.native_success_row_count
            ),
            "wavefront_planner_native_face_table_prepare_sec": (
                self.native_face_table_prepare_sec
            ),
            "wavefront_planner_native_input_prepare_sec": (
                self.native_input_prepare_sec
            ),
            "wavefront_planner_native_dispatch_sec": self.native_dispatch_sec,
            "wavefront_planner_native_execute_sec": self.native_execute_sec,
            "wavefront_planner_native_result_validation_sec": (
                self.native_result_validation_sec
            ),
            "wavefront_planner_native_jit_compile_sec": (
                self.native_jit_compile_sec
            ),
            "wavefront_planner_fallback_count": self.fallback_count,
            "wavefront_planner_fallback_row_count": self.fallback_row_count,
            "wavefront_planner_fallback_phase": self.fallback_phase,
            "wavefront_planner_fallback_reason": self.fallback_reason,
            "wavefront_planner_unavailable_reason": self.unavailable_reason,
        }


@dataclass(slots=True)
class _OrderedReducerBindings:
    """Validated run-local numeric bindings shared by reducer tape calls."""

    face_profile_slots: np.ndarray
    profile_unassigned: np.ndarray
    profile_resolved_by_slot: List
    profile_slot_by_id: Dict[str, int]
    receiver_columns: np.ndarray
    grid_offsets: np.ndarray


@dataclass(frozen=True, slots=True)
class _OrderedSummaryLayout:
    profile_count: int
    receiver_count: int
    depth_count: int
    grid_cell_count: int


@dataclass(slots=True)
class _WavefrontReducerStats:
    """Run-local selection, circuit-breaker, and accounting for tape reduction."""

    requested_provider: str = "auto"
    selection_reason: str = "no_eligible_soa_tape"
    logical_tape_count: int = 0
    logical_primary_count: int = 0
    logical_event_count: int = 0
    python_tape_count: int = 0
    python_primary_count: int = 0
    python_event_count: int = 0
    native_attempt_count: int = 0
    native_attempt_primary_count: int = 0
    native_attempt_event_count: int = 0
    native_success_count: int = 0
    native_success_primary_count: int = 0
    native_success_event_count: int = 0
    native_available: Optional[bool] = None
    native_provider_version: Optional[str] = None
    native_provider_disabled: bool = False
    fallback_count: int = 0
    fallback_primary_count: int = 0
    fallback_event_count: int = 0
    fallback_phase: Optional[str] = None
    fallback_reason: Optional[str] = None
    unavailable_reason: Optional[str] = None
    native_prepare_sec: float = 0.0
    native_dispatch_sec: float = 0.0
    native_jit_compile_sec: float = 0.0
    native_execute_sec: float = 0.0
    native_result_validation_sec: float = 0.0
    native_apply_sec: float = 0.0
    native_path_sec: float = 0.0
    bindings: Optional[_OrderedReducerBindings] = None
    commit_policy: str = "per_tape"
    retained_result: Optional[native_ordered_reducer.OrderedSummaryResult] = None
    retained_profile_touch_slots: List[int] = field(default_factory=list)
    retained_profile_touch_faces: List[int] = field(default_factory=list)
    retained_reflection_depth_touch: List[int] = field(default_factory=list)
    retained_contribution_depth_touch: List[int] = field(default_factory=list)
    retained_receiver_depth_touch_receivers: List[int] = field(
        default_factory=list
    )
    retained_receiver_depth_touch_depths: List[int] = field(default_factory=list)
    retained_tape_count: int = 0
    retained_primary_count: int = 0
    retained_event_count: int = 0
    final_flush_count: int = 0
    final_flush_sec: float = 0.0
    fallback_flush_count: int = 0

    @property
    def native_requested(self) -> bool:
        return self.requested_provider == "numba_cpu"

    def configure_selection(
        self,
        *,
        pipeline: str,
        detailed_contributions: bool,
        max_depth: int,
    ) -> None:
        if pipeline != "soa_event_tape":
            self.selection_reason = "not_soa_event_tape"
        elif self.requested_provider == "auto":
            self.selection_reason = "auto_python_no_probe"
        elif self.requested_provider == "python_cpu":
            self.selection_reason = "explicit_python"
        elif detailed_contributions:
            self.selection_reason = "detailed_contributions_unsupported"
        else:
            self.selection_reason = "eligible_explicit_numba"

    def record_logical(self, primary_count: int, event_count: int) -> None:
        self.logical_tape_count += 1
        self.logical_primary_count += primary_count
        self.logical_event_count += event_count

    def record_python(self, primary_count: int, event_count: int) -> None:
        self.python_tape_count += 1
        self.python_primary_count += primary_count
        self.python_event_count += event_count

    def record_attempt(self, primary_count: int, event_count: int) -> None:
        self.native_attempt_count += 1
        self.native_attempt_primary_count += primary_count
        self.native_attempt_event_count += event_count

    def record_success(
        self,
        primary_count: int,
        event_count: int,
    ) -> None:
        self.native_success_count += 1
        self.native_success_primary_count += primary_count
        self.native_success_event_count += event_count

    def record_execution(
        self,
        execution: native_ordered_reducer.NativeCpuOrderedReducerExecution,
    ) -> None:
        self.native_available = True
        self.native_provider_version = execution.numba_version
        self.native_jit_compile_sec += execution.jit_compile_sec
        self.native_execute_sec += execution.execute_sec
        self.native_result_validation_sec += execution.result_validation_sec

    def record_failed_execution(
        self,
        error: native_ordered_reducer.NativeCpuOrderedReducerProviderError,
    ) -> None:
        self.native_jit_compile_sec += error.jit_compile_sec
        self.native_execute_sec += error.execute_sec
        self.native_result_validation_sec += error.result_validation_sec
        if error.numba_version is not None:
            self.native_provider_version = error.numba_version

    def record_unavailable(
        self,
        reason: str,
    ) -> None:
        self.native_available = False
        self.native_provider_disabled = True
        self.selection_reason = "numba_unavailable"
        self.unavailable_reason = reason

    def record_fallback(
        self,
        primary_count: int,
        event_count: int,
        phase: str,
        reason: str,
    ) -> None:
        if phase != "input_prepare":
            self.native_available = True
        self.native_provider_disabled = True
        self.selection_reason = "native_circuit_open"
        self.fallback_count += 1
        self.fallback_primary_count += primary_count
        self.fallback_event_count += event_count
        self.fallback_phase = phase
        self.fallback_reason = reason

    def to_summary(self) -> Dict[str, object]:
        if self.native_success_count and self.python_tape_count:
            effective_provider = "mixed"
        elif self.native_success_count:
            effective_provider = "numba_cpu"
        elif self.python_tape_count:
            effective_provider = "python_cpu"
        else:
            effective_provider = "not_used"
        selection_reason = self.selection_reason
        if (
            self.logical_tape_count == 0
            and selection_reason
            not in {"not_soa_event_tape", "no_eligible_soa_tape"}
        ):
            selection_reason = "no_eligible_soa_tape"
        return {
            "requested_wavefront_reducer": self.requested_provider,
            "wavefront_reducer": effective_provider,
            "wavefront_reducer_selection_reason": selection_reason,
            "wavefront_reducer_native_available": self.native_available,
            "wavefront_reducer_native_used": self.native_success_count > 0,
            "wavefront_reducer_native_provider_version": (
                self.native_provider_version
            ),
            "wavefront_reducer_native_provider_disabled": (
                self.native_provider_disabled
            ),
            "wavefront_reducer_native_attempt_count": self.native_attempt_count,
            "wavefront_reducer_native_attempt_primary_count": (
                self.native_attempt_primary_count
            ),
            "wavefront_reducer_native_attempt_event_count": (
                self.native_attempt_event_count
            ),
            "wavefront_reducer_native_success_count": self.native_success_count,
            "wavefront_reducer_native_success_primary_count": (
                self.native_success_primary_count
            ),
            "wavefront_reducer_native_success_event_count": (
                self.native_success_event_count
            ),
            "wavefront_reducer_python_tape_count": self.python_tape_count,
            "wavefront_reducer_python_primary_count": self.python_primary_count,
            "wavefront_reducer_python_event_count": self.python_event_count,
            "wavefront_reducer_logical_tape_count": self.logical_tape_count,
            "wavefront_reducer_logical_primary_count": self.logical_primary_count,
            "wavefront_reducer_logical_event_count": self.logical_event_count,
            "wavefront_reducer_fallback_count": self.fallback_count,
            "wavefront_reducer_fallback_primary_count": (
                self.fallback_primary_count
            ),
            "wavefront_reducer_fallback_event_count": self.fallback_event_count,
            "wavefront_reducer_fallback_phase": self.fallback_phase,
            "wavefront_reducer_fallback_reason": self.fallback_reason,
            "wavefront_reducer_unavailable_reason": self.unavailable_reason,
            "wavefront_reducer_native_prepare_sec": self.native_prepare_sec,
            "wavefront_reducer_native_dispatch_sec": self.native_dispatch_sec,
            "wavefront_reducer_native_jit_compile_sec": (
                self.native_jit_compile_sec
            ),
            "wavefront_reducer_native_execute_sec": self.native_execute_sec,
            "wavefront_reducer_native_result_validation_sec": (
                self.native_result_validation_sec
            ),
            "wavefront_reducer_native_apply_sec": self.native_apply_sec,
            "wavefront_reducer_native_path_sec": self.native_path_sec,
            "wavefront_reducer_commit_policy": self.commit_policy,
            "wavefront_reducer_retained_tape_count": self.retained_tape_count,
            "wavefront_reducer_retained_primary_count": (
                self.retained_primary_count
            ),
            "wavefront_reducer_retained_event_count": self.retained_event_count,
            "wavefront_reducer_final_flush_count": self.final_flush_count,
            "wavefront_reducer_final_flush_sec": self.final_flush_sec,
            "wavefront_reducer_fallback_flush_count": (
                self.fallback_flush_count
            ),
            "wavefront_reducer_native_timing_scope": (
                "prepare_external_plus_dispatch_including_jit_wait_and_validation"
            ),
        }


_DEFAULT_INTERSECTION_BATCH_SIZE = 1024


def run_simulation(engine_input: EngineInput) -> SimulationOutput:
    start_time = time.time()
    rng = random.Random(engine_input.config.seed)
    gap_samples: Dict[int, GapSample] = sample_gap_profiles(engine_input.gap_rules, rng, engine_input.mesh)
    receiver_area = _build_receiver_area(engine_input.mesh, engine_input.receivers)
    receiver_irradiance: Dict[str, float] = {r.receiver_id: 0.0 for r in engine_input.receivers}
    receiver_hits: Dict[str, int] = {r.receiver_id: 0 for r in engine_input.receivers}
    run_id = fresh_run_id("run")
    hit_count = 0
    total_rays = 0

    face_to_receiver = _build_face_to_receiver_map(engine_input.receivers)

    emitter_rays = max(1, engine_input.config.ray_count)
    power_scale = 1.0 / float(emitter_rays)

    for emitter in engine_input.emitters:
        if not emitter.enabled:
            continue
        for _ in range(emitter_rays):
            total_rays += 1
            if emitter.emitter_type == "face":
                hit = _emit_from_face(engine_input.mesh, emitter, rng)
                if hit is None:
                    continue
                origin, direction = hit
            elif emitter.emitter_type == "volume_box":
                hit = _emit_from_box(emitter, rng)
                if hit is None:
                    continue
                origin, direction = hit
            elif emitter.emitter_type == "volume_sphere":
                hit = _emit_from_sphere(emitter, rng)
                if hit is None:
                    continue
                origin, direction = hit
            else:
                continue

            path_count = _trace_path(
                mesh=engine_input.mesh,
                origin=origin,
                direction=direction,
                energy=emitter.strength * power_scale,
                max_depth=engine_input.config.max_depth,
                materials=engine_input.materials,
                rng=rng,
                gap_samples=gap_samples,
                face_to_receiver=face_to_receiver,
                receiver_area=receiver_area,
                receiver_irradiance=receiver_irradiance,
                receiver_hits=receiver_hits,
            )
            if path_count > 0:
                hit_count += path_count

    runtime = time.time() - start_time
    metrics = _build_metrics(
        receiver_area=receiver_area,
        receiver_irradiance=receiver_irradiance,
        receiver_hits=receiver_hits,
        config=engine_input.config,
    )

    summary = RunResultSummary(
        run_id=run_id,
        total_rays=total_rays,
        hit_count=hit_count,
        max_depth=engine_input.config.max_depth,
        runtime_sec=runtime,
        metadata={
            "source_is_synthetic": engine_input.source_is_synthetic,
            "import_note": engine_input.import_note,
        },
    )

    return SimulationOutput(
        run_id=run_id,
        project_name=engine_input.project_name,
        source_file=engine_input.source_file,
        summary=summary,
        receiver_metrics=metrics,
        mesh_info={
            "face_count": len(engine_input.mesh.faces),
            "vertex_count": len(engine_input.mesh.vertices),
        },
        emitter_count=len(engine_input.emitters),
        gap_rule_count=len(engine_input.gap_rules),
    )


def _path_reaches_receiver(path: List[RayHit]) -> bool:
    return bool(path) and path[-1].event_type == "receiver"


def _shared_receiver_paths(paths, frame, measurements, limit):
    """Reuse sampled paths for the receiver views that accept their arrival."""
    if not measurements:
        return paths
    receiver_id = frame.receiver.receiver_id
    accepted_paths = {key: [] for key in (receiver_id, *measurements)}
    for path in paths:
        if len(path) < 2 or not _path_reaches_receiver(path):
            continue
        accepted_paths[receiver_id].append(path)
        direction = path[-2].normal if path[-2].event_type == "emitter" else vec_norm(
            vec_sub(path[-1].point, path[-2].point)
        )
        cosine = max(0.0, -vec_dot(direction, frame.normal))
        for key, measurement in measurements.items():
            if cosine >= measurement.frame.minimum_acceptance_cosine:
                accepted_paths[key].append(path)
    samples = []
    for index in range(max(map(len, accepted_paths.values()), default=0)):
        for key, candidates in accepted_paths.items():
            if index < len(candidates):
                path = candidates[index]
                samples.append(path if key == receiver_id else [*path[:-1], replace(path[-1], receiver_id=key)])
                if len(samples) == limit:
                    return samples
    samples.extend(path for path in paths if not _path_reaches_receiver(path))
    return samples[:limit]


def _store_completed_path(
    stored_paths: List[List[RayHit]],
    path: List[RayHit],
    max_stored_paths: int,
) -> None:
    """Keep Receiver-reaching paths ahead of diagnostic dead-end paths.

    Paths are still bounded by ``max_stored_paths``. Once full, a newly
    completed Receiver path replaces the oldest stored path that ended as
    blocked/escaped/terminated. Quantitative metrics never depend on this
    visualization-only collection.
    """
    if max_stored_paths <= 0 or not path:
        return
    completed_path = list(path)
    if len(stored_paths) < max_stored_paths:
        stored_paths.append(completed_path)
        return
    if not _path_reaches_receiver(completed_path):
        return
    for index, stored_path in enumerate(stored_paths):
        if not _path_reaches_receiver(stored_path):
            stored_paths[index] = completed_path
            return


@dataclass(slots=True)
class _WavefrontStoredPathQuota:
    """O(1) view of the bounded Receiver-priority path store.

    The legacy helper scans for the oldest dead-end path only when an actual
    Receiver replacement occurs. Wavefront planning must additionally decide
    whether a candidate is worth materializing; caching the ordered dead-end
    indices avoids rescanning up to ``max_stored_paths`` for every Receiver.
    """

    paths: List[List[RayHit]]
    max_paths: int
    dead_end_indices: deque[int]

    @classmethod
    def from_paths(
        cls,
        paths: List[List[RayHit]],
        max_paths: int,
    ) -> "_WavefrontStoredPathQuota":
        return cls(
            paths=paths,
            max_paths=max_paths,
            dead_end_indices=deque(
                index
                for index, path in enumerate(paths)
                if not _path_reaches_receiver(path)
            ),
        )

    def can_store(self, terminal_kind: Optional[str]) -> bool:
        if self.max_paths <= 0:
            return False
        if len(self.paths) < self.max_paths:
            return True
        return terminal_kind == "receiver" and bool(self.dead_end_indices)

    def store(self, path: List[RayHit], _terminal_kind: Optional[str]) -> None:
        if self.max_paths <= 0 or not path:
            return
        completed_path = list(path)
        reaches_receiver = _path_reaches_receiver(completed_path)
        if len(self.paths) < self.max_paths:
            path_index = len(self.paths)
            self.paths.append(completed_path)
            if not reaches_receiver:
                self.dead_end_indices.append(path_index)
            return
        if not reaches_receiver or not self.dead_end_indices:
            return
        replace_index = self.dead_end_indices.popleft()
        self.paths[replace_index] = completed_path


def _stored_path_payload_required(
    stored_paths: List[List[RayHit]],
    max_stored_paths: int,
) -> bool:
    """Whether a future tape can still change the bounded path store."""

    if max_stored_paths <= 0:
        return False
    if len(stored_paths) < max_stored_paths:
        return True
    return any(not _path_reaches_receiver(path) for path in stored_paths)


def _ray_power_values(
    ray_power: float | np.ndarray,
    ray_count: int,
) -> np.ndarray:
    if np.isscalar(ray_power):
        values = np.full(ray_count, float(ray_power), dtype=np.float64)
    else:
        values = np.ascontiguousarray(ray_power, dtype=np.float64)
        if values.shape != (ray_count,):
            raise ValueError("ray_power must have one value per primary ray")
    if not np.all(np.isfinite(values)) or np.any(values < 0.0):
        raise ValueError("ray_power must be finite and non-negative")
    return values


@managed_primary_prefetch
def validate_path_guidance(receivers: List[ReceiverSpec], config: RayTraceConfig) -> None:
    if not any(receiver.path_guidance_percent is not None for receiver in receivers):
        return
    if len(receivers) != 1:
        raise ValueError("경로 유도는 활성 Receiver 한 개에서 사용할 수 있습니다.")
    if config.termination_mode == "threshold" and config.min_energy > 0:
        raise ValueError("경로 유도에는 Minimum energy 0 또는 Russian Roulette 종료 방식이 필요합니다.")


def run_direct_ray_trace(
    trace_input: DirectRayTraceInput,
    progress_callback: Optional[Callable[[int, int], None]] = None,
    should_stop: Optional[Callable[[], bool]] = None,
    *,
    intersection_dispatch: str = "auto",
    intersection_batch_size: Optional[int] = None,
    intersection_provider: str = "auto",
    wavefront_planner: str = "auto",
    wavefront_pipeline: str = "auto",
    wavefront_reducer: str = "auto",
    wavefront_rng: str = "auto",
    wavefront_reducer_commit: str = "auto",
    wavefront_residency: str = "auto",
    diagnostic_primary_ray: Optional[tuple] = None,
    diagnostic_primary_index: int = 0,
    gpu_accumulator: str = "auto",
    gpu_workspace: str = "auto",
    pause_callback: Optional[Callable[[RayTraceResult], bool]] = None,
) -> RayTraceResult:
    if trace_input.analysis_roi and trace_input.analysis_roi.get("detection_boxes"):
        # Keep CUDA BVH intersections, but route Receiver acceptance through
        # the shared host ROI predicate instead of rectangle-only fused kernels.
        scalar_roi_reference = intersection_dispatch == "scalar"
        intersection_dispatch = "scalar" if scalar_roi_reference else "batch"
        intersection_provider = "gpu_cuda" if trace_input.config.compute_backend == "gpu_cuda" else "python_cpu"
        wavefront_pipeline = "object_reference" if scalar_roi_reference else "soa_event_tape"
        wavefront_rng = "per_primary_seeded_v1" if scalar_roi_reference else "counter_rng_v2"
        wavefront_planner = wavefront_reducer = "python_cpu"
        wavefront_residency = "host_roundtrip"
        gpu_accumulator = "host"
    observer_plans = None
    if trace_input.observer_probe is not None:
        from .observer_probe import validate_settings, sampling_plan
        validate_settings(trace_input.observer_probe)
        if trace_input.observer_probe.get("measurement") == "radiance":
            from .observer_probe import _source_geometry
            from .observer_radiance import validate_sources
            validate_sources(_source_geometry(trace_input.mesh, trace_input.emitters))
        if trace_input.escape_collection is None:
            raise ValueError("Observer probing requires escape collection bounds")
        bounds = trace_input.escape_collection
        observer_plans = sampling_plan(trace_input.observer_probe, bounds["minimum"], bounds["maximum"],
            bounds["direction"], sum(1 for emitter in trace_input.emitters if emitter.enabled), trace_input.config.epsilon_mm)
    if trace_input.escape_collection is not None:
        if trace_input.config.primary_sampling_strategy != "source" or trace_input.config.bounce_sampling_strategy != "source":
            raise ValueError("Directional escape collection requires Source sampling")
        scalar_reference = intersection_dispatch == "scalar"
        if scalar_reference and trace_input.config.compute_backend != "cpu":
            raise ValueError("Scalar escape reference requires CPU")
        if not scalar_reference and intersection_batch_size is None:
            intersection_batch_size = 8192
        intersection_dispatch = "scalar" if scalar_reference else "batch"
        intersection_provider = "gpu_cuda" if trace_input.config.compute_backend == "gpu_cuda" else "python_cpu"
        wavefront_pipeline = "object_reference" if scalar_reference else "soa_event_tape"
        wavefront_planner = wavefront_reducer = "python_cpu"
        wavefront_rng = "per_primary_seeded_v1" if scalar_reference else "counter_rng_v2"
        wavefront_reducer_commit = "per_tape"
        # The existing CUDA BVH accelerates intersections; transport and exact
        # escape reductions share the host implementation for CPU/GPU parity.
        wavefront_residency = "host_roundtrip"
    bound_profiles, bsdf_models = bind_bsdf_profiles(
        trace_input.optical_profiles, trace_input.bsdf_assets, trace_input.config,
    )
    trace_input = replace(trace_input, optical_profiles=bound_profiles)
    bsdf_legacy_reference = bool(bsdf_models and (
        intersection_dispatch == "scalar" or wavefront_pipeline == "object_reference"
        or wavefront_rng == "per_primary_seeded_v1"
    ))
    if bsdf_legacy_reference:
        if trace_input.config.bounce_sampling_strategy == "receiver_mis":
            raise ValueError("BSDF receiver MIS requires the batch counter-RNG pipeline")
        # Explicit scalar diagnostics retain the independent CPU reference;
        # native analytic-only planners must never silently replace the table.
        if trace_input.config.compute_backend == "gpu_cuda" or intersection_provider == "gpu_cuda" or wavefront_residency == "gpu_resident":
            raise ValueError("BSDF scalar diagnostics require CPU; use the automatic batch pipeline for CUDA")
        if wavefront_pipeline == "soa_event_tape" or wavefront_rng == "counter_rng_v2":
            raise ValueError("BSDF transport does not support native event-tape/counter-RNG overrides")
        intersection_dispatch = "scalar"
        intersection_provider = "python_cpu"
        wavefront_pipeline = "object_reference"
        wavefront_planner = wavefront_reducer = "python_cpu"
        wavefront_rng = "per_primary_seeded_v1"
        wavefront_reducer_commit = "per_tape"
        wavefront_residency = "host_roundtrip"
    if intersection_dispatch not in {"auto", "scalar", "batch"}:
        raise ValueError("intersection_dispatch must be auto, scalar, or batch")
    if intersection_provider not in {
        "auto",
        "python_cpu",
        "numba_cpu",
        "gpu_cuda",
    }:
        raise ValueError(
            "intersection_provider must be auto, python_cpu, numba_cpu, or gpu_cuda"
        )
    if wavefront_planner not in {"auto", "python_cpu", "numba_cpu"}:
        raise ValueError(
            "wavefront_planner must be auto, python_cpu, or numba_cpu"
        )
    if wavefront_pipeline not in {"auto", "object_reference", "soa_event_tape"}:
        raise ValueError(
            "wavefront_pipeline must be auto, object_reference, or soa_event_tape"
        )
    if wavefront_reducer not in {"auto", "python_cpu", "numba_cpu"}:
        raise ValueError(
            "wavefront_reducer must be auto, python_cpu, or numba_cpu"
        )
    if wavefront_rng not in {
        "auto",
        "per_primary_seeded_v1",
        "counter_rng_v2",
    }:
        raise ValueError(
            "wavefront_rng must be auto, per_primary_seeded_v1, or counter_rng_v2"
        )
    if wavefront_reducer_commit not in {
        "auto",
        "per_tape",
        "run_accumulator",
    }:
        raise ValueError(
            "wavefront_reducer_commit must be auto, per_tape, or run_accumulator"
        )
    if wavefront_residency not in {
        "auto",
        "host_roundtrip",
        "gpu_resident",
    }:
        raise ValueError(
            "wavefront_residency must be auto, host_roundtrip, or gpu_resident"
        )
    if gpu_accumulator not in {"auto", "host", "gpu"}:
        raise ValueError("gpu_accumulator must be auto, host, or gpu")
    if gpu_workspace not in {"auto", "compact", "full"}:
        raise ValueError("gpu_workspace must be auto, compact, or full")

    gpu_compute_requested = (
        getattr(trace_input.config, "compute_backend", "cpu") == "gpu_cuda"
    )
    configured_acceleration_structure = (
        trace_input.config.intersection_backend
    )
    effective_acceleration_structure = (
        "bvh"
        if (
            gpu_compute_requested
            and configured_acceleration_structure == "auto"
        )
        else configured_acceleration_structure
    )
    production_pipeline_auto_requested = all(
        value == "auto"
        for value in (
            intersection_dispatch,
            intersection_provider,
            wavefront_planner,
            wavefront_pipeline,
            wavefront_reducer,
            wavefront_rng,
            wavefront_reducer_commit,
        )
    )
    cpu_transport_auto_requested = (
        not gpu_compute_requested
        and production_pipeline_auto_requested
        and os.environ.get("LEAKAGE_CPU_TRANSPORT", "auto") in {"auto", "fused"}
    )
    cpu_transport_adaptive_requested = cpu_transport_auto_requested and intersection_batch_size is None
    if intersection_batch_size is None:
        intersection_batch_size = (
            65536 if gpu_compute_requested else
            32768 if cpu_transport_auto_requested else
            8192 if production_pipeline_auto_requested else
            _DEFAULT_INTERSECTION_BATCH_SIZE
        )
    elif (
        isinstance(intersection_batch_size, bool)
        or not isinstance(intersection_batch_size, Integral)
        or intersection_batch_size <= 0
    ):
        raise ValueError("intersection_batch_size must be a positive integer")
    intersection_batch_size = int(intersection_batch_size)
    requested_intersection_batch_size = intersection_batch_size
    intersection_batch_size = bounded_wavefront_batch_size(
        intersection_batch_size, trace_input.config.max_depth
    )

    requested_intersection_dispatch = intersection_dispatch
    requested_intersection_provider = intersection_provider
    requested_wavefront_planner = wavefront_planner
    requested_wavefront_pipeline = wavefront_pipeline
    requested_wavefront_reducer = wavefront_reducer
    requested_wavefront_rng = wavefront_rng
    requested_wavefront_reducer_commit = wavefront_reducer_commit
    requested_wavefront_residency = wavefront_residency
    # CPU and GPU production runs must consume the same Monte Carlo samples.
    # Keeping different legacy scalar and GPU wavefront RNG streams made rare
    # receiver hits look like a device-accuracy defect even though the FP64
    # intersection kernels agreed. Runtime kwargs may still request a legacy
    # diagnostic path explicitly, but the production all-``auto`` call selects
    # this shared deterministic contract and changes only the intersection
    # device.
    if gpu_compute_requested or production_pipeline_auto_requested:
        if intersection_dispatch == "auto":
            intersection_dispatch = "batch"
        if intersection_provider == "auto":
            intersection_provider = (
                "gpu_cuda" if gpu_compute_requested else "numba_cpu"
            )
        if wavefront_pipeline == "auto":
            wavefront_pipeline = "soa_event_tape"
        if wavefront_planner == "auto":
            wavefront_planner = "numba_cpu"
        if wavefront_reducer == "auto":
            wavefront_reducer = "numba_cpu"
        if wavefront_rng == "auto":
            wavefront_rng = "counter_rng_v2"
        if wavefront_reducer_commit == "auto":
            wavefront_reducer_commit = "run_accumulator"
    else:
        if wavefront_rng == "auto":
            wavefront_rng = "per_primary_seeded_v1"
        if wavefront_reducer_commit == "auto":
            wavefront_reducer_commit = "per_tape"
    if wavefront_residency == "auto":
        wavefront_residency = (
            "gpu_resident"
            if gpu_compute_requested and production_pipeline_auto_requested
            else "host_roundtrip"
        )
    if trace_input.config.receiver_diagnostics:
        # Observe actual host segments; keep the selected intersection device,
        # source distributions and counter RNG. Never replay or inject a path.
        wavefront_residency = "host_roundtrip"
        wavefront_pipeline = "soa_event_tape"
        wavefront_rng = "counter_rng_v2"
    if bsdf_models and trace_input.config.bounce_sampling_strategy == "receiver_mis":
        # CUDA intersections remain available; measured MIS transport runs on CPU.
        wavefront_residency = "host_roundtrip"
    monte_carlo_contract = (
        "cpu_gpu_deterministic_batch_v1"
        if (
            intersection_dispatch == "batch"
            and wavefront_pipeline == "soa_event_tape"
            and wavefront_rng == "counter_rng_v2"
            and wavefront_reducer_commit == "run_accumulator"
        )
        else "custom_runtime_override"
    )
    start_time = time.time()
    rng = random.Random(trace_input.config.seed)
    primary_preparation_baseline = native_cpu_sampling.snapshot()
    primary_prefetch_stats = PrimaryPrefetchStats()
    aim_sampling_stats = AimSamplingStats()
    intersection_stats = _IntersectionDispatchStats(
        intersection_backend=effective_acceleration_structure,
        requested_provider=intersection_provider,
        gpu_cuda_hybrid_cpu_below_rays=(
            8192
            if gpu_compute_requested and intersection_provider == "gpu_cuda" and not trace_input.config.receiver_diagnostics
            else 0
        ),
    )
    wavefront_planner_stats = _WavefrontPlannerStats(
        requested_provider=wavefront_planner,
        rng_contract=wavefront_rng,
    )
    wavefront_reducer_stats = _WavefrontReducerStats(
        requested_provider=wavefront_reducer,
        commit_policy=wavefront_reducer_commit,
    )
    all_receiver_frames = [_build_receiver_frame(receiver) for receiver in trace_input.receivers if receiver.enabled]
    receiver_frames = all_receiver_frames
    shared_measurements = {}
    if trace_input.share_receiver_plane:
        widest_frame = min(all_receiver_frames, key=lambda frame: frame.minimum_acceptance_cosine)
        receiver_frames = [widest_frame]
    if trace_input.analysis_roi:
        for frame in all_receiver_frames:
            frame.roi_boxes = tuple(trace_input.analysis_roi.get("detection_boxes", []))
    if trace_input.config.receiver_diagnostics:
        from .receiver_diagnostics import ReceiverDiagnostics
        intersection_stats.receiver_diagnostics = ReceiverDiagnostics(receiver_frames)
    guided_frames = [
        frame for frame in receiver_frames
        if frame.receiver.path_guidance_percent is not None
    ] if diagnostic_primary_ray is None and trace_input.escape_collection is None else []
    optical_resolver = OpticalPropertyResolver(
        trace_input.mesh,
        trace_input.optical_profiles,
        trace_input.optical_assignments,
    )
    optical_started = time.perf_counter()
    optical_table_mode = os.environ.get('LEAKAGE_OPTICAL_TABLES', 'auto')
    resolved_optical_by_face = (
        optical_resolver.resolve_all()
        if optical_table_mode != 'off' and (len(trace_input.mesh.faces) >= 256 or optical_table_mode == 'on')
        else [optical_resolver.resolve(face_index) for face_index in range(len(trace_input.mesh.faces))]
    )
    optical_resolution_sec = time.perf_counter() - optical_started
    primary_strategy = trace_input.config.primary_sampling_strategy
    primary_fraction = trace_input.config.receiver_importance_fraction
    guidance_status = "disabled"
    guidance_samples = 0
    guidance_runtime_sec = 0.
    guidance_path = None
    if guided_frames:
        validate_path_guidance([frame.receiver for frame in receiver_frames], trace_input.config)
        # Preview guidance reweights the emitter direction only. The normal
        # transport pipeline still evaluates any BSDF at the actual surface hit.
        frame = guided_frames[0]
        guidance_path = frame.receiver.observer_reference_path
        guidance_status = "saved_path"
        if guidance_path is None:
            from .sensor_comparison import discover_receiver_guidance_path
            guidance_started = time.perf_counter()
            guidance_path, guidance_status, guidance_samples = discover_receiver_guidance_path(
                trace_input, frame, resolved_optical_by_face, should_stop)
            guidance_runtime_sec = time.perf_counter() - guidance_started
        if guidance_path:
            primary_strategy = "preview_path_mis"
            primary_fraction = frame.receiver.path_guidance_percent / 100
        else:
            primary_strategy = "source"
    primary_sampling_stats = _PrimarySamplingStats(
        requested_strategy=primary_strategy,
        receiver_fraction=primary_fraction,
    )
    bounce_sampling_stats = _BounceSamplingStats(
        requested_strategy=trace_input.config.bounce_sampling_strategy,
        receiver_fraction=(
            trace_input.config.bounce_receiver_importance_fraction
        ),
    )
    receiver_importance_geometry = (
        _build_receiver_importance_geometry(receiver_frames)
        if (
            trace_input.config.primary_sampling_strategy == "receiver_mis"
            or trace_input.config.bounce_sampling_strategy == "receiver_mis"
        )
        else None
    )
    primary_importance_geometry = receiver_importance_geometry
    if guidance_path:
        frame = guided_frames[0]
        path = guidance_path
        if len(path) > 2:
            toward_source = vec_sub(path[0], path[1])
            if vec_dot(toward_source, toward_source) <= trace_input.config.epsilon_mm**2:
                raise ValueError("경로 유도에 사용할 첫 반사 구간의 길이가 너무 짧습니다.")
            normal = vec_norm(toward_source)
            u, v, _ = _orthonormal_basis(normal)
            path_length = math.fsum(
                math.sqrt(vec_dot(delta, delta))
                for delta in (vec_sub(end, start) for start, end in zip(path, path[1:]))
            )
            footprint_scale = math.sqrt(vec_dot(toward_source, toward_source)) / path_length
            target = ReceiverSpec(
                "preview_launch_target", center=path[1], normal=normal,
                u_axis=u, v_axis=v,
                width_mm=1.0 + frame.receiver.width_mm * footprint_scale,
                height_mm=1.0 + frame.receiver.height_mm * footprint_scale,
            )
            frame = _build_receiver_frame(target)
        primary_importance_geometry = _build_receiver_importance_geometry([frame], full_rectangle=True)
    receiver_grids = {
        receiver.receiver_id: ReceiverGrid.empty(receiver)
        for receiver in trace_input.receivers
        if receiver.enabled
    }
    if trace_input.share_receiver_plane:
        for frame in all_receiver_frames:
            if frame is widest_frame:
                continue
            receiver_id = frame.receiver.receiver_id
            shared_measurements[receiver_id] = _SharedReceiverMeasurement(
                frame, receiver_grids.pop(receiver_id),
                _empty_receiver_contribution(receiver_id),
            )
        widest_frame.shared_measurements = tuple(shared_measurements.values())
    escape_collector = None
    if trace_input.escape_collection is not None:
        from .escape_collection import EscapeCollector
        escape_collector = EscapeCollector(trace_input.escape_collection, trace_input.receivers, receiver_grids, trace_input.config.epsilon_mm)
        intersection_stats.escape_collector = escape_collector
        receiver_frames = []  # Do not terminate transport at an envelope's first crossing.
    stored_paths: List[List[RayHit]] = []
    total_rays = 0
    fast_primary_ray_count = 0
    face_batch_primary_ray_count = 0
    scalar_primary_ray_count = 0
    receiver_hit_count = 0
    surface_hit_count = 0
    terminated_ray_count = 0
    optical_summary = {
        "surface_hit_count": 0,
        "unassigned_surface_hit_count": 0,
        "profile_hits": {},
    }
    reflection_summary = _empty_reflection_summary(trace_input.config)
    termination_thresholds = []
    source_power_lumen = 0.0
    contribution_summary = _empty_contribution_summary(trace_input.receivers)
    detailed_contributions = trace_input.config.contribution_mode == "detailed"
    face_contribution_cache: List[Optional[Dict]] = (
        [None for _ in trace_input.mesh.faces]
        if detailed_contributions
        else []
    )
    execution_path = (
        "single_bounce_fast"
        if trace_input.config.max_depth <= 1
        else "multi_bounce"
    )
    expected_ray_count = sum(
        emitter.ray_count for emitter in trace_input.emitters if emitter.enabled
    )
    observer_progress_callback = None
    if observer_plans is not None and progress_callback is not None:
        report_combined_progress = progress_callback
        expected_observer_count = sum(plan["grid_samples"]+plan["targeted_samples"] for plan in observer_plans)
        progress_callback = lambda completed, total: report_combined_progress(completed, total+expected_observer_count)
        observer_progress_callback = lambda completed, total: report_combined_progress(expected_ray_count+completed, expected_ray_count+total)
    progress_interval = max(1, expected_ray_count // 400)
    last_progress_count = -1
    stopped_early = False
    multi_bounce_wavefront_used = False
    wavefront_summary = {
        "cpu_transport_auto_requested": cpu_transport_auto_requested,
        "requested_pipeline": requested_wavefront_pipeline,
        "pipeline": "not_used",
        "chunk_count": 0,
        "primary_ray_count": 0,
        "depth_batch_count": 0,
        "max_active_ray_count": 0,
        "max_observed_depth": 0,
        "active_ray_count_by_depth": {},
        "batch_count_by_depth": {},
        "receiver_dispatch": "numpy_batch",
        "surface_geometry_dispatch": "numpy_batch_v1",
        "path_quota_dispatch": "ordered_dead_end_queue_v1",
        "reflection_rng": wavefront_rng,
        "reflection_seed_dispatch": "not_used",
        "counter_apply_dispatch": "not_used",
        "rng_scalar_parity": (
            "statistical_vs_per_primary_seeded_v1"
            if wavefront_rng == "counter_rng_v2"
            else "exact_no_draw_statistical_stochastic"
        ),
        "stochastic_primary_ray_count": 0,
        "state_build_sec": 0.0,
        "state_layout": "not_used",
        "state_init_sec": 0.0,
        "state_advance_sec": 0.0,
        "receiver_sec": 0.0,
        "geometry_sec": 0.0,
        "geometry_ray_count": 0,
        "geometry_hit_count": 0,
        "plan_sec": 0.0,
        "commit_sec": 0.0,
        "total_sec": 0.0,
        "compacted_ray_count": 0,
        "path_materialized_count": 0,
        "path_materialization_skipped_count": 0,
        "event_tape_contract": "not_used",
        "event_tape_append_sec": 0.0,
        "event_tape_seal_sec": 0.0,
        "event_tape_validation_mode": "not_used",
        "event_tape_validation_sec": 0.0,
        "event_tape_copy_bytes": 0,
        "event_tape_copy_contract": "not_used",
        "event_tape_path_payload": "not_used",
        "event_tape_path_payload_requested": "not_used",
        "event_tape_path_payload_full_chunk_count": 0,
        "event_tape_path_payload_omitted_chunk_count": 0,
        "event_tape_path_payload_full_primary_count": 0,
        "event_tape_path_payload_omitted_primary_count": 0,
        "event_tape_path_payload_full_event_count": 0,
        "event_tape_path_payload_omitted_event_count": 0,
        "event_tape_path_payload_suppressed_chunk_count": 0,
        "event_tape_peak_scope": "not_used",
        "event_count": 0,
        "event_tape_peak_bytes": 0,
        "reducer_contract": "not_used",
        "reducer_preflight_sec": 0.0,
        "reducer_replay_sec": 0.0,
        "reducer_hydrate_sec": 0.0,
        "reducer_logical_event_count": 0,
    }
    selected_wavefront_pipeline = (
        "object_reference"
        if wavefront_pipeline == "auto"
        else wavefront_pipeline
    )
    bounce_sampling_runtime_enabled = bool(
        trace_input.config.bounce_sampling_strategy == "receiver_mis"
        and receiver_importance_geometry is not None
        and selected_wavefront_pipeline == "soa_event_tape"
        and wavefront_rng == "counter_rng_v2"
    )
    if trace_input.config.bounce_sampling_strategy == "receiver_mis":
        if receiver_importance_geometry is None:
            bounce_sampling_stats.record_fallback("no_enabled_receivers")
        elif selected_wavefront_pipeline != "soa_event_tape":
            bounce_sampling_stats.record_fallback("requires_soa_event_tape")
        elif wavefront_rng != "counter_rng_v2":
            bounce_sampling_stats.record_fallback("requires_counter_rng_v2")
    gpu_resident_eligible = bool(
        gpu_compute_requested
        and not shared_measurements
        and intersection_provider == "gpu_cuda"
        and selected_wavefront_pipeline == "soa_event_tape"
        and wavefront_rng == "counter_rng_v2"
    )
    if wavefront_residency == "gpu_resident" and gpu_resident_eligible:
        resident_effective_mode = "gpu_resident"
        resident_selection_reason = "eligible_gpu_production_wavefront"
    elif wavefront_residency == "gpu_resident":
        resident_effective_mode = "host_roundtrip"
        resident_selection_reason = "gpu_resident_ineligible_runtime_contract"
    else:
        resident_effective_mode = "host_roundtrip"
        resident_selection_reason = "host_roundtrip_requested"
    gpu_resident_stats = _GpuResidentWavefrontStats(
        requested_mode=requested_wavefront_residency,
        effective_mode=resident_effective_mode,
        selection_reason=resident_selection_reason,
    )
    gpu_resident_context: Optional[GpuResidentWavefrontContext] = None
    if resident_effective_mode == "gpu_resident":
        try:
            gpu_resident_context = _build_gpu_resident_wavefront_context(
                trace_input.mesh,
                receiver_frames,
                resolved_optical_by_face,
            )
        except Exception:
            gpu_resident_stats.record_failure(
                0,
                "input_prepare",
                "gpu_resident_context_prepare_failed",
            )
    wavefront_reducer_stats.configure_selection(
        pipeline=selected_wavefront_pipeline,
        detailed_contributions=detailed_contributions,
        max_depth=trace_input.config.max_depth,
    )
    gpu_event_window_requested = bool(
        gpu_resident_context is not None and gpu_workspace != 'full'
        and gpu_accumulator != 'host' and not detailed_contributions
        and wavefront_reducer_stats.commit_policy == 'run_accumulator'
        and os.environ.get('LEAKAGE_GPU_EVENT_WINDOW', 'auto') != 'off'
    )
    if progress_callback is not None:
        progress_callback(0, expected_ray_count)

    pause_count = 0
    paused_sec = 0.
    contributions_finalized = False
    resumable_observer = bool(trace_input.observer_probe and trace_input.observer_probe.get("measurement") == "radiance")

    def pause_with_snapshot(observer_summary=None):
        """Suspend the live stream only after a complete primary/chunk commit.

        Keeping this stack also keeps generator/RNG/prefetch and native state;
        resuming never regenerates or re-traces previously completed primaries.
        """
        nonlocal pause_count, paused_sec, start_time
        _flush_retained_ordered_summary(trace_input.mesh, trace_input.config,
            receiver_frames, receiver_grids, optical_summary, reflection_summary,
            contribution_summary, resolved_optical_by_face, stored_paths, wavefront_reducer_stats)
        for measurement in shared_measurements.values():
            measurement.materialize()
        snapshot_by_id = receiver_grids | {key: value.grid for key, value in shared_measurements.items()}
        snapshot_grids = copy.deepcopy([snapshot_by_id[r.receiver_id] for r in trace_input.receivers if r.enabled])
        snapshot_contributions = copy.deepcopy(contribution_summary)
        snapshot_contributions.receivers.update({
            key: copy.deepcopy(value.contribution) for key, value in shared_measurements.items()
        })
        if not contributions_finalized:
            _finalize_surface_contributions(snapshot_contributions)
        snapshot_metrics = _build_direct_metrics(snapshot_grids, trace_input.config, total_rays,
            [r for r in trace_input.receivers if r.enabled])
        snapshot_metrics.update(_optical_summary=copy.deepcopy(optical_summary),
            _reflection_summary=copy.deepcopy(reflection_summary),
            _contribution_summary=snapshot_contributions.to_dict(),
            _termination_summary=termination_summary(trace_input.config, optical_summary, reflection_summary,
                termination_thresholds, source_power_lumen, True,
                primary_sampling_stats.applied_emitter_count > 0 or bounce_sampling_stats.eligible_surface_count > 0))
        if trace_input.analysis_roi:
            snapshot_metrics["_roi_scope_summary"] = copy.deepcopy(trace_input.analysis_roi)
        if intersection_stats.receiver_diagnostics is not None:
            snapshot_metrics["_receiver_diagnostics"] = intersection_stats.receiver_diagnostics.summary(
                receiver_grids, total_rays, True, snapshot_metrics["_termination_summary"])
        if escape_collector is not None:
            snapshot_metrics["_escape_direction_summary"] = escape_collector.summary()
        if resumable_observer:
            if observer_summary is None:
                from .observer_radiance import unstarted_summary
                observer_summary = unstarted_summary(trace_input.observer_probe, observer_plans, trace_input.config.compute_backend)
            from .observer_path_validation import validate_observer_paths
            validate_observer_paths(trace_input, observer_summary, resolved_optical_by_face)
            snapshot_metrics["_observer_probe_summary"] = observer_summary
        snapshot_metrics["_resume_state_summary"] = dict(stage="observer_radiance" if observer_summary and
            "forward_incomplete" not in observer_summary.get("limitations",[]) else "forward",
            primary_completed=total_rays,observer_completed=(observer_summary or {}).get("attempted_count",0))
        state, reason = intersection_stats.compute_execution_diagnosis(gpu_compute_requested)
        if state == "gpu_active" and gpu_resident_stats.fallback_count:
            state, reason = "gpu_mixed", gpu_resident_stats.fallback_reason
        if bsdf_models and state == "gpu_active" and gpu_resident_stats.success_count == 0:
            state, reason = "gpu_mixed", "bsdf_reflection_cpu_host_roundtrip"
        if trace_input.config.receiver_diagnostics and state == "gpu_active":
            state, reason = "gpu_mixed", "receiver_diagnostics_cpu_host_roundtrip"
        snapshot_metrics["_performance_summary"] = dict(intersection_stats.to_summary(),
            **gpu_resident_stats.to_summary(), compute_execution_state=state, compute_execution_reason=reason,
            compute_backend="gpu_cuda" if gpu_compute_requested else "cpu",
            receiver_flux_contract=RECEIVER_FLUX_CONTRACT,receiver_bin_assignment_contract=RECEIVER_BIN_CONTRACT,
            contribution_mode=trace_input.config.contribution_mode,
            stopped_early=True, requested_ray_count=expected_ray_count, monte_carlo_contract=monte_carlo_contract,
            resume_contract="live_primary_boundary_v1", pause_count=pause_count+1)
        snapshot_paths = _shared_receiver_paths(
            stored_paths, receiver_frames[0], shared_measurements, trace_input.config.max_stored_paths,
        ) if shared_measurements else stored_paths
        snapshot = RayTraceResult(run_id=fresh_run_id("rt-pause"),config=copy.deepcopy(trace_input.config),
            emitters=copy.deepcopy(trace_input.emitters),receivers=copy.deepcopy(trace_input.receivers),
            optical_profiles=[copy.copy(profile) for profile in trace_input.optical_profiles],receiver_grids=snapshot_grids,
            total_rays=total_rays,receiver_hit_count=receiver_hit_count,surface_hit_count=surface_hit_count,
            terminated_ray_count=terminated_ray_count,contribution_summary=snapshot_contributions,
            stored_paths=copy.deepcopy(snapshot_paths),runtime_sec=max(0., time.time()-start_time),metrics=snapshot_metrics)
        wait_started = time.perf_counter()
        keep_running = pause_callback(snapshot)
        waited = time.perf_counter()-wait_started
        paused_sec += waited
        start_time += waited
        pause_count += 1
        return keep_running

    def stop_at_boundary():
        if total_rays >= expected_ray_count or should_stop is None or not should_stop():
            return False
        if pause_callback is None or (trace_input.observer_probe is not None and not resumable_observer):
            return True
        return not pause_with_snapshot()

    if type(diagnostic_primary_index) is not int or diagnostic_primary_index < 0 or (diagnostic_primary_index and diagnostic_primary_ray is None):
        raise ValueError("Diagnostic primary index requires an isolated nonnegative ray index")
    if diagnostic_primary_ray is not None:
        enabled = [e for e in trace_input.emitters if e.enabled]
        if (len(enabled) != 1 or enabled[0].ray_count != 1 or trace_input.config.compute_backend != "cpu"
                or not trace_input.config.receiver_diagnostics):
            raise ValueError("Diagnostic primary override requires one isolated CPU ray")
        origin, direction, source_face, packet = diagnostic_primary_ray
        if (len(origin) != 3 or len(direction) != 3 or not all(math.isfinite(x) for x in (*origin,*direction,packet))
                or packet <= 0 or abs(math.sqrt(sum(x*x for x in direction))-1.) > 1e-10):
            raise ValueError("Invalid diagnostic primary ray")
    for emitter in trace_input.emitters:
        if not emitter.enabled:
            continue
        validate_emitter_aim(emitter, trace_input.mesh, trace_input.config.epsilon_mm)
        emitter_seed = (
            emitter.seed
            if emitter.seed is not None
            else rng.randint(0, 2**31 - 1)
        )
        emitter_rng = random.Random(emitter_seed ^ 0x5DEECE66D)
        if intersection_stats.receiver_diagnostics is not None:
            intersection_stats.receiver_diagnostics.emitter_id = emitter.emitter_id
        face_batch_geometry = (
            build_face_emitter_batch_geometry(trace_input.mesh, emitter)
            if intersection_dispatch == "batch" and emitter.emitter_type == "face"
            else None
        )
        use_face_batch_sampling = (
            intersection_dispatch == "batch"
            and face_batch_geometry is not None
        )
        if supports_fast_virtual_plane_sampling(emitter):
            fast_primary_ray_count += emitter.ray_count
        elif use_face_batch_sampling:
            fast_primary_ray_count += emitter.ray_count
            face_batch_primary_ray_count += emitter.ray_count
        else:
            scalar_primary_ray_count += emitter.ray_count
        face_weights = _build_emitter_face_weights(trace_input.mesh, emitter.face_indices) if emitter.emitter_type == "face" else []
        if emitter.emitter_type == "face":
            emitter_area_mm2 = sum(
                trace_input.mesh.area(face_index)
                for face_index in emitter.face_indices
                if 0 <= face_index < len(trace_input.mesh.faces)
            )
        else:
            emitter_area_mm2 = emitter.virtual_area_mm2()
        ray_power = emitter.effective_power_lumen(emitter_area_mm2) / float(emitter.ray_count)
        if diagnostic_primary_ray is not None:
            ray_power = diagnostic_primary_ray[3]
        emitter_config = emitter_termination_config(trace_input.config, ray_power)
        termination_thresholds.append(emitter_config.min_energy)
        source_power_lumen += ray_power * emitter.ray_count
        use_batch_dispatch = (
            intersection_dispatch == "batch"
            and (
                supports_fast_virtual_plane_sampling(emitter)
                or use_face_batch_sampling
            )
        )
        if diagnostic_primary_ray is not None:
            use_batch_dispatch = True
        receiver_mis_enabled = bool(
            primary_strategy != "source"
            and not (emitter.aim is not None and emitter.aim.enabled)
            and primary_importance_geometry is not None
            and use_batch_dispatch
            and emitter.direction_distribution in {"lambertian", "isotropic"}
            and emitter.emission_direction != "both"
        )
        if primary_strategy != "source":
            if receiver_mis_enabled:
                primary_sampling_stats.applied_emitter_count += 1
            elif emitter.aim is not None and emitter.aim.enabled:
                primary_sampling_stats.record_fallback(f"aim_{emitter.aim.mode}_overrides_receiver_mis")
            elif primary_importance_geometry is None:
                primary_sampling_stats.record_fallback("no_enabled_receivers")
            elif emitter.direction_distribution not in {"lambertian", "isotropic"}:
                primary_sampling_stats.record_fallback(
                    "unsupported_emitter_distribution"
                )
            elif emitter.emission_direction == "both":
                primary_sampling_stats.record_fallback(
                    "two_sided_emitter_uses_source_sampling"
                )
            else:
                primary_sampling_stats.record_fallback(
                    "emitter_requires_batch_sampling"
                )
        if use_batch_dispatch:
            if should_stop is not None and should_stop():
                stopped_early = True
                break
            if diagnostic_primary_ray is not None:
                origin, direction, source_face, _ = diagnostic_primary_ray
                ray_batches = iter([(np.asarray([origin], dtype=np.float64),
                    np.asarray([direction], dtype=np.float64), np.asarray([source_face], dtype=np.int64),
                    np.ones(1, dtype=np.float64), 0)])
            elif use_face_batch_sampling and receiver_mis_enabled:
                assert face_batch_geometry is not None
                assert primary_importance_geometry is not None
                ray_batches = iter_face_emitter_receiver_mis_batches(
                    emitter,
                    face_batch_geometry,
                    primary_importance_geometry,
                    trace_input.config.epsilon_mm,
                    emitter_seed,
                    primary_fraction,
                )
            elif use_face_batch_sampling:
                assert face_batch_geometry is not None
                ray_batches = (
                    (
                        origins,
                        directions,
                        source_faces,
                        np.ones(len(origins), dtype=np.float64),
                        0,
                    )
                    for origins, directions, source_faces in iter_face_emitter_ray_batches(
                        emitter,
                        face_batch_geometry,
                        trace_input.config.epsilon_mm,
                        emitter_seed,
                        aim_stats=aim_sampling_stats,
                    )
                )
            elif receiver_mis_enabled:
                assert primary_importance_geometry is not None
                ray_batches = (
                    (
                        origins,
                        directions,
                        np.full(len(origins), -1, dtype=np.int64),
                        weights,
                        directed_count,
                    )
                    for origins, directions, weights, directed_count in iter_virtual_plane_receiver_mis_batches(
                        emitter,
                        primary_importance_geometry,
                        trace_input.config.epsilon_mm,
                        emitter_seed,
                        primary_fraction,
                    )
                )
            else:
                ray_batches = (
                    (
                        origins,
                        directions,
                        np.full(len(origins), -1, dtype=np.int64),
                        np.ones(len(origins), dtype=np.float64),
                        0,
                    )
                    for origins, directions in iter_virtual_plane_ray_batches(
                        emitter,
                        trace_input.config.epsilon_mm,
                        emitter_seed,
                        aim_stats=aim_sampling_stats,
                    )
                )
            ray_batches = prefetch_primary_batches(
                ray_batches, primary_prefetch_stats,
                enabled=bool(
                    ((gpu_resident_context is not None and not gpu_resident_stats.provider_disabled)
                     or (gpu_compute_requested and intersection_provider == "gpu_cuda"
                         and uses_angular_aim_area(emitter)))
                    and (event_window_batch_size(gpu_resident_context, requested_intersection_batch_size, trace_input.config.max_depth)
                         if gpu_event_window_requested else intersection_batch_size) >= 8192
                    and emitter.ray_count > 65536
                    and os.environ.get('LEAKAGE_PRIMARY_PREFETCH', 'auto') != 'off'
                ),
            )
            emitter_ray_offset = 0
            while True:
                if stop_at_boundary():
                    stopped_early = True
                    break
                try:
                    (
                        origin_batch,
                        direction_batch,
                        source_face_batch,
                        power_weight_batch,
                        directed_count,
                    ) = next(ray_batches)
                except StopIteration:
                    break
                if receiver_mis_enabled:
                    primary_sampling_stats.record_batch(
                        power_weight_batch,
                        directed_count,
                    )
                ray_power_batch = ray_power * power_weight_batch
                start = 0
                while start < len(origin_batch):
                    if stop_at_boundary():
                        stopped_early = True
                        break
                    chunk_size = intersection_batch_size
                    if gpu_event_window_requested and not gpu_resident_stats.provider_disabled:
                        chunk_size = event_window_batch_size(
                            gpu_resident_context, requested_intersection_batch_size, trace_input.config.max_depth,
                        )
                        if trace_input.config.store_ray_paths and 2 * trace_input.config.max_stored_paths > bounded_wavefront_batch_size(requested_intersection_batch_size, trace_input.config.max_depth):
                            chunk_size = min(chunk_size, intersection_batch_size)
                    if cpu_transport_adaptive_requested and not wavefront_summary.get("cpu_transport_disabled", False):
                        chunk_size = max(chunk_size, wavefront_summary.get("cpu_transport_adaptive_batch_size", chunk_size))
                    end = min(len(origin_batch), start + chunk_size)
                    use_wavefront_dispatch = bool(
                        trace_input.config.max_depth > 1
                        or (
                            selected_wavefront_pipeline == "soa_event_tape"
                            and wavefront_rng == "counter_rng_v2"
                        )
                    )
                    if not use_wavefront_dispatch:
                        batch_counts = _trace_single_bounce_batch(
                            trace_input.mesh,
                            origin_batch[start:end],
                            direction_batch[start:end],
                            ray_power_batch[start:end],
                            source_face_batch[start:end],
                            receiver_frames,
                            receiver_grids,
                            emitter_config,
                            resolved_optical_by_face,
                            emitter_rng,
                            optical_summary,
                            reflection_summary,
                            contribution_summary,
                            face_contribution_cache,
                            detailed_contributions,
                            stored_paths,
                            intersection_stats,
                        )
                    else:
                        multi_bounce_wavefront_used = True
                        use_gpu_resident = False
                        if selected_wavefront_pipeline == "soa_event_tape":
                            use_gpu_resident = bool(
                                gpu_resident_context is not None
                                and not gpu_resident_stats.provider_disabled
                            )
                            wavefront_summary["pipeline"] = (
                                "soa_event_tape_gpu_resident"
                                if use_gpu_resident
                                else "soa_event_tape"
                            )
                            wavefront_summary["state_layout"] = (
                                GPU_RESIDENT_WAVEFRONT_STATE_LAYOUT
                                if use_gpu_resident
                                else WAVEFRONT_STATE_LAYOUT
                            )
                            wavefront_summary["event_tape_contract"] = (
                                WAVEFRONT_EVENT_TAPE_CONTRACT
                            )
                            trace_wavefront_batch = (
                                _trace_multi_bounce_gpu_resident_batch
                                if use_gpu_resident
                                else _trace_multi_bounce_wavefront_soa_batch
                            )
                        else:
                            wavefront_summary["pipeline"] = "object_reference"
                            wavefront_summary["state_layout"] = (
                                "python_object_graph_v1"
                            )
                            wavefront_summary["reducer_contract"] = (
                                "python_object_commit_v1"
                            )
                            trace_wavefront_batch = (
                                _trace_multi_bounce_wavefront_batch
                            )
                        wavefront_arguments = (
                            trace_input.mesh,
                            origin_batch[start:end],
                            direction_batch[start:end],
                            ray_power_batch[start:end],
                            source_face_batch[start:end],
                            emitter_seed,
                            emitter_ray_offset + start + diagnostic_primary_index,
                            receiver_frames,
                            receiver_grids,
                            emitter_config,
                            resolved_optical_by_face,
                            optical_summary,
                            reflection_summary,
                            contribution_summary,
                            face_contribution_cache,
                            detailed_contributions,
                            stored_paths,
                            intersection_stats,
                            wavefront_planner_stats,
                            wavefront_reducer_stats,
                            wavefront_summary,
                            receiver_importance_geometry,
                            bounce_sampling_stats,
                            bounce_sampling_runtime_enabled,
                        )
                        if use_gpu_resident:
                            assert gpu_resident_context is not None
                            try:
                                batch_counts = trace_wavefront_batch(
                                    *wavefront_arguments,
                                    gpu_resident_context,
                                    gpu_resident_stats,
                                    gpu_accumulator,
                                    gpu_workspace,
                                )
                            except GpuResidentEventWindowExceeded as exc:
                                gpu_resident_stats.record_window_retry(exc)
                                continue
                            except (
                                GpuResidentWavefrontUnavailable,
                                GpuResidentWavefrontProviderError,
                            ) as exc:
                                gpu_resident_stats.record_failure(
                                    end - start,
                                    exc.phase,
                                    exc.reason_code,
                                )
                                wavefront_summary["pipeline"] = (
                                    "soa_event_tape"
                                )
                                wavefront_summary["state_layout"] = (
                                    WAVEFRONT_STATE_LAYOUT
                                )
                                batch_counts = (
                                    _trace_multi_bounce_wavefront_soa_batch(
                                        *wavefront_arguments
                                    )
                                )
                            except Exception:
                                gpu_resident_stats.record_failure(
                                    end - start,
                                    "execute",
                                    "gpu_resident_unexpected_failure",
                                )
                                wavefront_summary["pipeline"] = (
                                    "soa_event_tape"
                                )
                                wavefront_summary["state_layout"] = (
                                    WAVEFRONT_STATE_LAYOUT
                                )
                                batch_counts = (
                                    _trace_multi_bounce_wavefront_soa_batch(
                                        *wavefront_arguments
                                    )
                                )
                        else:
                            batch_counts = trace_wavefront_batch(
                                *wavefront_arguments
                            )
                    chunk_ray_count = end - start
                    total_rays += chunk_ray_count
                    receiver_hit_count += batch_counts[0]
                    surface_hit_count += batch_counts[1]
                    terminated_ray_count += batch_counts[2]
                    if progress_callback is not None:
                        if total_rays - last_progress_count >= progress_interval:
                            progress_callback(total_rays, expected_ray_count)
                            last_progress_count = total_rays
                    start = end
                if stopped_early:
                    break
                emitter_ray_offset += len(origin_batch)
            if stopped_early:
                close_batches = getattr(ray_batches, "close", None)
                if close_batches is not None:
                    close_batches()
                break
            continue
        if wavefront_reducer_stats.retained_result is not None:
            flush_started = time.perf_counter()
            _flush_retained_ordered_summary(
                trace_input.mesh,
                trace_input.config,
                receiver_frames,
                receiver_grids,
                optical_summary,
                reflection_summary,
                contribution_summary,
                resolved_optical_by_face,
                stored_paths,
                wavefront_reducer_stats,
            )
            flush_elapsed = time.perf_counter() - flush_started
            wavefront_reducer_stats.native_apply_sec += flush_elapsed
            wavefront_summary["commit_sec"] += flush_elapsed
            wavefront_summary["total_sec"] += flush_elapsed
            wavefront_summary["reducer_replay_sec"] += flush_elapsed
        if trace_input.config.bounce_sampling_strategy == "receiver_mis":
            bounce_sampling_stats.record_fallback("scalar_emitter_pipeline")
        for ray in _iter_primary_emitter_rays(
            trace_input.mesh,
            emitter,
            face_weights,
            emitter_rng,
            emitter_seed,
            trace_input.config.epsilon_mm,
        ):
            if stop_at_boundary():
                stopped_early = True
                break
            total_rays += 1
            if progress_callback is not None:
                processed_ray_count = max(0, total_rays - 1)
                if processed_ray_count - last_progress_count >= progress_interval:
                    progress_callback(processed_ray_count, expected_ray_count)
                    last_progress_count = processed_ray_count
            if ray is None:
                terminated_ray_count += 1
                continue
            origin, direction, source_face = ray
            # Capture each candidate path while path storage is enabled. If
            # the quota is already full, a later Receiver-reaching path may
            # still replace an earlier blocked/escaped path so the report is
            # useful for structural leakage-path diagnosis.
            store_path = (
                trace_input.config.store_ray_paths
                and trace_input.config.max_stored_paths > 0
            )
            emitter_event = (
                _emitter_ray_hit(source_face, origin, direction, ray_power)
                if store_path
                else None
            )
            current_origin = origin
            current_direction = direction
            current_power = ray_power
            current_source_face = source_face
            current_depth = 0
            current_ray_kind = "direct"
            previous_surface_contribution: Optional[Dict] = None
            previous_lobe: Optional[str] = None
            path_events: List[RayHit] = [emitter_event] if emitter_event is not None else []

            if trace_input.config.max_depth <= 1 and escape_collector is None and not trace_input.config.receiver_diagnostics:
                fast_receiver_hits, fast_surface_hits, fast_terminated = _trace_single_bounce_fast(
                    trace_input.mesh,
                    origin,
                    direction,
                    ray_power,
                    source_face,
                    receiver_frames,
                    receiver_grids,
                    emitter_config,
                    resolved_optical_by_face,
                    emitter_rng,
                    optical_summary,
                    reflection_summary,
                    contribution_summary,
                    face_contribution_cache,
                    detailed_contributions,
                    store_path,
                    path_events,
                    stored_paths,
                    intersection_stats,
                )
                receiver_hit_count += fast_receiver_hits
                surface_hit_count += fast_surface_hits
                terminated_ray_count += fast_terminated
                continue

            while True:
                reflection_summary["max_observed_depth"] = max(
                    reflection_summary["max_observed_depth"],
                    current_depth,
                )
                receiver_candidate = _find_first_receiver_hit(
                    origin=current_origin,
                    direction=current_direction,
                    power_lumen=current_power,
                    source_face=current_source_face,
                    receivers=receiver_frames,
                    grids=receiver_grids,
                    config=trace_input.config,
                    depth=current_depth,
                    ray_kind=current_ray_kind,
                )
                receiver_distance = (
                    receiver_candidate.distance_mm
                    if receiver_candidate is not None
                    else None
                )
                surface_hit = intersection_stats.intersect_scalar(
                    trace_input.mesh,
                    current_origin,
                    current_direction,
                    ignore_face=current_source_face if current_source_face >= 0 else None,
                    min_t=trace_input.config.epsilon_mm,
                    max_t=receiver_distance,
                )

                if intersection_stats.receiver_diagnostics is not None:
                    selected = next((i for i, f in enumerate(receiver_frames)
                                     if receiver_candidate and f.receiver.receiver_id == receiver_candidate.receiver_id), -1)
                    intersection_stats.receiver_diagnostics.observe(
                        [current_origin], [current_direction], [current_power], receiver_frames, trace_input.config,
                        [surface_hit.t if surface_hit is not None else float("inf")],
                        [selected], [receiver_distance if receiver_distance is not None else float("inf")],
                        surface_faces=[surface_hit.face_index if surface_hit is not None else -1], mesh=trace_input.mesh)

                if surface_hit is None:
                    if receiver_candidate is not None:
                        _record_receiver_hit(receiver_candidate)
                        receiver_hit_count += 1
                        if current_depth == 0:
                            reflection_summary["direct_receiver_hit_count"] += 1
                            reflection_summary["direct_receiver_flux_lumen"] += receiver_candidate.received_power_lumen
                            _record_direct_receiver_contribution(
                                contribution_summary,
                                receiver_candidate,
                            )
                        else:
                            _record_reflection_outcome(
                                reflection_summary,
                                previous_lobe,
                                "receiver",
                                current_depth,
                                receiver_candidate.received_power_lumen,
                            )
                            _record_reflected_receiver_contribution(
                                contribution_summary,
                                receiver_candidate,
                                previous_lobe,
                                current_depth,
                            )
                            _record_surface_reflection_outcome(
                                contribution_summary,
                                previous_surface_contribution,
                                previous_lobe,
                                "receiver",
                                current_power,
                                current_depth,
                                received_flux_lumen=receiver_candidate.received_power_lumen,
                            )
                        if store_path:
                            path_events.append(receiver_candidate.to_ray_hit())
                            _store_completed_path(
                                stored_paths,
                                path_events,
                                trace_input.config.max_stored_paths,
                            )
                    else:
                        collected_escape = escape_collector is not None and escape_collector.record(
                            current_origin, current_direction, current_power, current_depth,
                        )
                        if collected_escape:
                            receiver_hit_count += 1
                        else:
                            terminated_ray_count += 1
                        if current_depth > 0:
                            _record_reflection_outcome(
                                reflection_summary,
                                previous_lobe,
                                "escaped",
                                current_depth,
                            )
                            _record_surface_reflection_outcome(
                                contribution_summary,
                                previous_surface_contribution,
                                previous_lobe,
                                "escaped",
                                current_power,
                                current_depth,
                            )
                        if store_path:
                            _store_completed_path(
                                stored_paths,
                                path_events,
                                trace_input.config.max_stored_paths,
                            )
                    break

                surface_hit_count += 1
                resolved_optical = resolved_optical_by_face[surface_hit.face_index]
                reflected_power = current_power * effective_surface_reflectance(
                    current_direction,
                    surface_hit.normal,
                    resolved_optical.profile,
                    trace_input.config.angle_dependent_reflectance,
                )
                surface_contribution = (
                    _surface_contribution_for_face(
                        contribution_summary,
                        trace_input.mesh,
                        surface_hit.face_index,
                        face_contribution_cache,
                    )
                    if detailed_contributions
                    else None
                )
                if current_depth == 0:
                    reflection_summary["primary_surface_hit_count"] += 1
                reflection_summary["surface_hit_count"] += 1
                reflection_summary["max_observed_depth"] = max(
                    reflection_summary["max_observed_depth"],
                    current_depth,
                )
                if detailed_contributions:
                    _record_surface_hit_contribution(
                        contribution_summary,
                        surface_contribution,
                        current_depth,
                        current_power,
                        reflected_power,
                    )
                _record_optical_summary(
                    optical_summary,
                    resolved_optical.profile,
                    resolved_optical.source,
                    current_power,
                    reflected_power,
                )
                reflection_emission = _prepare_reflection_emission(
                    emitter_rng,
                    current_direction,
                    surface_hit.normal,
                    reflected_power,
                    resolved_optical.profile,
                    emitter_config,
                    reflection_summary,
                    current_depth,
                )

                if reflection_emission is None:
                    if current_depth > 0:
                        _record_reflection_outcome(
                            reflection_summary,
                            previous_lobe,
                            "blocked",
                            current_depth,
                        )
                        _record_surface_reflection_outcome(
                            contribution_summary,
                            previous_surface_contribution,
                            previous_lobe,
                            "blocked",
                            current_power,
                            current_depth,
                        )
                        if detailed_contributions:
                            _record_secondary_blocker_contribution(
                                contribution_summary,
                                surface_contribution,
                                previous_lobe,
                                current_power,
                                current_depth,
                            )
                    terminated_ray_count += 1
                    if store_path:
                        path_events.append(
                            _surface_ray_hit(
                                trace_input.mesh,
                                surface_hit.face_index,
                                surface_hit.point,
                                surface_hit.normal,
                                surface_hit.t,
                                current_power,
                                reflected_power,
                                depth=current_depth,
                                optical_profile=resolved_optical.profile,
                                optical_source=resolved_optical.source,
                                ray_kind=current_ray_kind if current_depth > 0 else None,
                            )
                        )
                        _store_completed_path(
                            stored_paths,
                            path_events,
                            trace_input.config.max_stored_paths,
                        )
                    break

                reflection_sample, emitted_power = reflection_emission
                next_depth = current_depth + 1
                if current_depth > 0:
                    _record_reflection_outcome(
                        reflection_summary,
                        previous_lobe,
                        "continued",
                        current_depth,
                    )
                    _record_surface_reflection_outcome(
                        contribution_summary,
                        previous_surface_contribution,
                        previous_lobe,
                        "continued",
                        current_power,
                        current_depth,
                    )
                _record_reflection_emission(
                    reflection_summary,
                    reflection_sample,
                    emitted_power,
                    next_depth,
                )
                _record_surface_reflection_emission(
                    contribution_summary,
                    surface_contribution,
                    reflection_sample.lobe,
                    emitted_power,
                    next_depth,
                )
                if store_path:
                    path_events.append(
                        _surface_ray_hit(
                            trace_input.mesh,
                            surface_hit.face_index,
                            surface_hit.point,
                            surface_hit.normal,
                            surface_hit.t,
                            current_power,
                            emitted_power,
                            depth=current_depth,
                            optical_profile=resolved_optical.profile,
                            optical_source=resolved_optical.source,
                            ray_kind=reflection_sample.lobe,
                        )
                    )

                previous_surface_contribution = surface_contribution
                previous_lobe = reflection_sample.lobe
                current_origin = vec_add(
                    surface_hit.point,
                    vec_mul(reflection_sample.direction, trace_input.config.epsilon_mm),
                )
                current_direction = reflection_sample.direction
                current_power = emitted_power
                current_source_face = surface_hit.face_index
                current_depth = next_depth
                current_ray_kind = reflection_sample.lobe

        if stopped_early:
            break

    if wavefront_reducer_stats.retained_result is not None:
        flush_started = time.perf_counter()
        _flush_retained_ordered_summary(
            trace_input.mesh,
            trace_input.config,
            receiver_frames,
            receiver_grids,
            optical_summary,
            reflection_summary,
            contribution_summary,
            resolved_optical_by_face,
            stored_paths,
            wavefront_reducer_stats,
        )
        flush_elapsed = time.perf_counter() - flush_started
        wavefront_reducer_stats.native_apply_sec += flush_elapsed
        wavefront_summary["commit_sec"] += flush_elapsed
        wavefront_summary["total_sec"] += flush_elapsed
        wavefront_summary["reducer_replay_sec"] += flush_elapsed
    if progress_callback is not None:
        progress_callback(total_rays, expected_ray_count)
    _finalize_surface_contributions(contribution_summary)
    for key, measurement in shared_measurements.items():
        measurement.materialize()
        receiver_grids[key] = measurement.grid
    if shared_measurements:
        stored_paths = _shared_receiver_paths(
            stored_paths, receiver_frames[0], shared_measurements, trace_input.config.max_stored_paths,
        )
    contribution_summary.receivers.update({
        key: value.contribution for key, value in shared_measurements.items()
    })
    contributions_finalized = True
    grids = [receiver_grids[receiver.receiver_id] for receiver in trace_input.receivers if receiver.enabled]
    metrics = _build_direct_metrics(
        grids,
        trace_input.config,
        total_rays,
        [receiver for receiver in trace_input.receivers if receiver.enabled],
    )
    if escape_collector is not None:
        metrics["_escape_direction_summary"] = escape_collector.summary()
        metrics["_escape_direction_summary"]["sample_contract"] = (
            "escape_shared_counter_rng_batch_v1" if intersection_dispatch == "batch" else "escape_scalar_reference_v1"
        )
    if trace_input.observer_probe is not None:
        if escape_collector is None:
            raise ValueError("Observer probing requires escape collection bounds")
        from .observer_probe import trace_observer_paths
        observer_started_at = time.perf_counter()
        metrics["_observer_probe_summary"] = trace_observer_paths(
            trace_input, escape_collector, resolved_optical_by_face, should_stop,
            progress_callback=observer_progress_callback,
            pause_callback=pause_with_snapshot if pause_callback is not None and resumable_observer else None,
        )
        metrics["_observer_probe_summary"]["wall_elapsed_sec"] = time.perf_counter() - observer_started_at
        from .observer_path_validation import validate_observer_paths
        observer_validation_started_at = time.perf_counter()
        validate_observer_paths(trace_input, metrics["_observer_probe_summary"], resolved_optical_by_face)
        metrics["_observer_probe_summary"]["validation_sec"] = time.perf_counter() - observer_validation_started_at
        stopped_early = stopped_early or metrics["_observer_probe_summary"]["stopped"]
    if trace_input.analysis_roi:
        metrics["_roi_scope_summary"] = trace_input.analysis_roi
    metrics["_optical_summary"] = optical_summary
    metrics["_reflection_summary"] = reflection_summary
    metrics["_termination_summary"] = termination_summary(
        trace_input.config, optical_summary, reflection_summary,
        termination_thresholds, source_power_lumen, stopped_early,
        primary_sampling_stats.applied_emitter_count > 0 or bounce_sampling_stats.eligible_surface_count > 0,
    )
    if intersection_stats.receiver_diagnostics is not None:
        metrics["_receiver_diagnostics"] = intersection_stats.receiver_diagnostics.summary(
            receiver_grids, total_rays, stopped_early, metrics["_termination_summary"])
    metrics["_contribution_summary"] = contribution_summary.to_dict()
    runtime_sec = time.time() - start_time
    acceleration_info = trace_input.mesh.acceleration_info(
        backend=effective_acceleration_structure
    )
    intersection_summary = intersection_stats.to_summary()
    compute_execution_state, compute_execution_reason = (
        intersection_stats.compute_execution_diagnosis(
            gpu_compute_requested,
        )
    )
    if compute_execution_state == "gpu_active" and gpu_resident_stats.fallback_count:
        # Intersections may still use CUDA after resident transport fails.
        # Do not present CPU reflection planning as full resident GPU success.
        compute_execution_state = "gpu_mixed"
        compute_execution_reason = gpu_resident_stats.fallback_reason
    if (bsdf_models and compute_execution_state == "gpu_active"
            and gpu_resident_stats.success_count == 0):
        compute_execution_state = "gpu_mixed"
        compute_execution_reason = "bsdf_reflection_cpu_host_roundtrip"
    if trace_input.config.receiver_diagnostics and compute_execution_state == "gpu_active":
        compute_execution_state, compute_execution_reason = "gpu_mixed", "receiver_diagnostics_cpu_host_roundtrip"
    from .observer_path_validation import validate_receiver_evidence
    metrics["_performance_summary"] = {
        "observer_receiver_validation": validate_receiver_evidence(
            trace_input, all_receiver_frames if shared_measurements else receiver_frames,
            receiver_grids, resolved_optical_by_face, metrics.get("_termination_summary"),
        ),
        "resume_contract": ("live_preview_radiance_v1" if resumable_observer else "live_primary_boundary_v1")
            if pause_callback is not None and (trace_input.observer_probe is None or resumable_observer) else None,
        "pause_count": pause_count,
        "paused_sec": paused_sec,
        "receiver_bin_assignment_contract": RECEIVER_BIN_CONTRACT,
        "backend": "python_numpy_cpu",
        "execution_path": (
            (
                "single_bounce_wavefront"
                if trace_input.config.max_depth <= 1
                else "multi_bounce_wavefront"
            )
            if multi_bounce_wavefront_used
            else execution_path
        ),
        "contribution_mode": trace_input.config.contribution_mode,
        "intersection_backend": acceleration_info["selected_backend"],
        "configured_intersection_backend": trace_input.config.intersection_backend,
        "acceleration_structure": acceleration_info["selected_backend"],
        "configured_acceleration_structure": configured_acceleration_structure,
        "bvh_node_count": acceleration_info["bvh_node_count"],
        "bvh_leaf_count": acceleration_info["bvh_leaf_count"],
        "bvh_build_sec": (
            0.0
            if trace_input.geometry_cache_hit
            else acceleration_info["bvh_build_sec"]
        ),
        "bvh_cached_build_sec": acceleration_info["bvh_build_sec"],
        "bvh_cache_hit": trace_input.geometry_cache_hit,
        "fast_primary_ray_count": fast_primary_ray_count,
        "face_batch_primary_ray_count": face_batch_primary_ray_count,
        "scalar_primary_ray_count": scalar_primary_ray_count,
        "aim_sampling_contract": (
            AIM_ANGULAR_SAMPLING_CONTRACT if any(
                emitter.enabled and emitter.aim is not None and emitter.aim.enabled
                and emitter.aim.distribution in ("lambertian", "gaussian")
                for emitter in trace_input.emitters
            ) else "aim_regions_v2" if any(
                emitter.enabled and emitter.aim is not None and emitter.aim.enabled and emitter.aim.mode == "sphere"
                for emitter in trace_input.emitters
            ) else AIM_SAMPLING_CONTRACT
        ),
        "aim_area_sampling_contract": (
            AIM_ANGULAR_SAMPLING_CONTRACT if any(
                emitter.enabled and uses_angular_aim_area(emitter)
                for emitter in trace_input.emitters
            ) else AIM_SAMPLING_CONTRACT
        ),
        "aim_sphere_sampling_contract": (
            AIM_ANGULAR_SAMPLING_CONTRACT if any(
                emitter.enabled and emitter.aim is not None and emitter.aim.enabled
                and emitter.aim.mode == "sphere"
                and emitter.aim.distribution in ("lambertian", "gaussian")
                for emitter in trace_input.emitters
            ) else AIM_SPHERE_SAMPLING_CONTRACT
        ),
        "aim_emitter_distributions": [
            {"emitter_id": emitter.emitter_id, "mode": emitter.aim.mode,
             "distribution": emitter.aim.distribution,
             "gaussian_sigma_deg": emitter.aim.gaussian_sigma_deg if emitter.aim.distribution == "gaussian" else None}
            for emitter in trace_input.emitters
            if emitter.enabled and emitter.aim is not None and emitter.aim.enabled
        ],
        "aim_sphere_emitter_count": sum(
            1 for emitter in trace_input.emitters
            if emitter.enabled and emitter.aim is not None and emitter.aim.enabled and emitter.aim.mode == "sphere"
        ),
        "aim_emitter_count": sum(
            1 for emitter in trace_input.emitters
            if emitter.enabled and emitter.aim is not None and emitter.aim.enabled
        ),
        "resolved_optical_face_cache_count": len(resolved_optical_by_face),
        "stored_path_count": len(stored_paths),
        "stopped_early": stopped_early,
        "requested_ray_count": expected_ray_count,
        "rays_per_sec": total_rays / runtime_sec if runtime_sec > 0.0 else 0.0,
        "compute_backend": (
            "gpu_cuda" if gpu_compute_requested else "cpu"
        ),
        "receiver_flux_contract": RECEIVER_FLUX_CONTRACT,
        "monte_carlo_contract": monte_carlo_contract,
        "bsdf_transport": [dict(model.metadata(),
            execution=("cpu_reference" if bsdf_legacy_reference else "cpu_gpu_deterministic_batch"),
            packed_contract=(None if bsdf_legacy_reference else PACKED_CONTRACT),
            resident_gpu_batches=gpu_resident_stats.success_count,
            resident_fallback_batches=gpu_resident_stats.fallback_count,
            compute_execution_state=compute_execution_state,
        ) for model in bsdf_models.values()],
        "acceleration_policy": (
            "gpu_cuda_auto_v1" if gpu_compute_requested else "cpu_compatible_v1"
        ),
        "requested_intersection_dispatch": requested_intersection_dispatch,
        "effective_intersection_dispatch_request": intersection_dispatch,
        "intersection_batch_size": intersection_batch_size,
        "requested_intersection_batch_size": requested_intersection_batch_size,
        "wavefront_batch_event_slot_limit": MAX_BATCH_EVENT_SLOTS,
        "wavefront_batch_memory_limited": (
            intersection_batch_size < requested_intersection_batch_size
        ),
        "multi_bounce_wavefront_used": multi_bounce_wavefront_used,
        "requested_wavefront_pipeline": wavefront_summary[
            "requested_pipeline"
        ],
        "wavefront_pipeline": wavefront_summary["pipeline"],
        "wavefront_chunk_count": wavefront_summary["chunk_count"],
        "wavefront_primary_ray_count": wavefront_summary["primary_ray_count"],
        "wavefront_depth_batch_count": wavefront_summary["depth_batch_count"],
        "wavefront_max_active_ray_count": wavefront_summary[
            "max_active_ray_count"
        ],
        "wavefront_max_observed_depth": wavefront_summary[
            "max_observed_depth"
        ],
        "wavefront_active_ray_count_by_depth": wavefront_summary[
            "active_ray_count_by_depth"
        ],
        "wavefront_batch_count_by_depth": wavefront_summary[
            "batch_count_by_depth"
        ],
        "wavefront_receiver_dispatch": wavefront_summary[
            "receiver_dispatch"
        ],
        "wavefront_surface_geometry_dispatch": wavefront_summary[
            "surface_geometry_dispatch"
        ],
        "wavefront_path_quota_dispatch": wavefront_summary[
            "path_quota_dispatch"
        ],
        "wavefront_reflection_rng": wavefront_summary["reflection_rng"],
        "wavefront_reflection_seed_dispatch": wavefront_summary[
            "reflection_seed_dispatch"
        ],
        "wavefront_counter_apply_dispatch": wavefront_summary[
            "counter_apply_dispatch"
        ],
        "wavefront_rng_scalar_parity": wavefront_summary[
            "rng_scalar_parity"
        ],
        "wavefront_stochastic_primary_ray_count": wavefront_summary[
            "stochastic_primary_ray_count"
        ],
        "wavefront_state_build_sec": wavefront_summary["state_build_sec"],
        "wavefront_state_layout": wavefront_summary["state_layout"],
        "wavefront_state_init_sec": wavefront_summary["state_init_sec"],
        "wavefront_state_advance_sec": wavefront_summary[
            "state_advance_sec"
        ],
        "wavefront_receiver_sec": wavefront_summary["receiver_sec"],
        "wavefront_geometry_sec": wavefront_summary["geometry_sec"],
        "wavefront_geometry_ray_count": wavefront_summary[
            "geometry_ray_count"
        ],
        "wavefront_geometry_hit_count": wavefront_summary[
            "geometry_hit_count"
        ],
        "wavefront_plan_sec": wavefront_summary["plan_sec"],
        "wavefront_commit_sec": wavefront_summary["commit_sec"],
        "wavefront_total_sec": wavefront_summary["total_sec"],
        **native_cpu_sampling.delta_stats(primary_preparation_baseline),
        **primary_prefetch_stats.to_dict(),
        **aim_sampling_stats.to_dict(),
        "optical_resolution_sec": optical_resolution_sec,
        "optical_routing_cache_status": (
            resolved_optical_by_face.routing_cache_status
            if isinstance(resolved_optical_by_face, ResolvedOpticalFaces)
            else "per_triangle"
        ),
        "optical_resolution_contract": (
            "run_local_optical_palette_v1" if isinstance(resolved_optical_by_face, ResolvedOpticalFaces)
            else "per_triangle_optical_resolution_v1"
        ),
        "optical_palette_count": (
            len(resolved_optical_by_face.palette) if isinstance(resolved_optical_by_face, ResolvedOpticalFaces)
            else len(resolved_optical_by_face)
        ),
        **{
            f"wavefront_{key}": value
            for key, value in wavefront_summary.items()
            if key.startswith("cpu_transport_")
        },
        "wavefront_compacted_ray_count": wavefront_summary[
            "compacted_ray_count"
        ],
        "wavefront_path_materialized_count": wavefront_summary[
            "path_materialized_count"
        ],
        "wavefront_path_materialization_skipped_count": wavefront_summary[
            "path_materialization_skipped_count"
        ],
        "wavefront_event_tape_contract": wavefront_summary[
            "event_tape_contract"
        ],
        "wavefront_event_tape_append_sec": wavefront_summary[
            "event_tape_append_sec"
        ],
        "wavefront_event_tape_seal_sec": wavefront_summary[
            "event_tape_seal_sec"
        ],
        "wavefront_event_tape_validation_mode": wavefront_summary[
            "event_tape_validation_mode"
        ],
        "wavefront_event_tape_validation_sec": wavefront_summary[
            "event_tape_validation_sec"
        ],
        "wavefront_event_tape_copy_bytes": wavefront_summary[
            "event_tape_copy_bytes"
        ],
        "wavefront_event_tape_copy_contract": wavefront_summary[
            "event_tape_copy_contract"
        ],
        "wavefront_event_tape_path_payload": wavefront_summary[
            "event_tape_path_payload"
        ],
        "wavefront_event_tape_path_payload_requested": wavefront_summary[
            "event_tape_path_payload_requested"
        ],
        "wavefront_event_tape_path_payload_full_chunk_count": (
            wavefront_summary["event_tape_path_payload_full_chunk_count"]
        ),
        "wavefront_event_tape_path_payload_omitted_chunk_count": (
            wavefront_summary["event_tape_path_payload_omitted_chunk_count"]
        ),
        "wavefront_event_tape_path_payload_full_primary_count": (
            wavefront_summary["event_tape_path_payload_full_primary_count"]
        ),
        "wavefront_event_tape_path_payload_omitted_primary_count": (
            wavefront_summary["event_tape_path_payload_omitted_primary_count"]
        ),
        "wavefront_event_tape_path_payload_full_event_count": (
            wavefront_summary["event_tape_path_payload_full_event_count"]
        ),
        "wavefront_event_tape_path_payload_omitted_event_count": (
            wavefront_summary["event_tape_path_payload_omitted_event_count"]
        ),
        "wavefront_event_tape_path_payload_suppressed_chunk_count": (
            wavefront_summary[
                "event_tape_path_payload_suppressed_chunk_count"
            ]
        ),
        "wavefront_event_tape_peak_scope": wavefront_summary[
            "event_tape_peak_scope"
        ],
        "wavefront_event_count": wavefront_summary["event_count"],
        "wavefront_event_tape_peak_bytes": wavefront_summary[
            "event_tape_peak_bytes"
        ],
        "wavefront_reducer_contract": wavefront_summary[
            "reducer_contract"
        ],
        "wavefront_reducer_preflight_sec": wavefront_summary[
            "reducer_preflight_sec"
        ],
        "wavefront_reducer_replay_sec": wavefront_summary[
            "reducer_replay_sec"
        ],
        "wavefront_reducer_hydrate_sec": wavefront_summary[
            "reducer_hydrate_sec"
        ],
        "wavefront_reducer_logical_event_count": wavefront_summary[
            "reducer_logical_event_count"
        ],
        **wavefront_planner_stats.to_summary(),
        **wavefront_reducer_stats.to_summary(),
        **primary_sampling_stats.to_summary(),
        "path_guidance_status": guidance_status,
        "path_guidance_reverse_samples": guidance_samples,
        "path_guidance_reverse_sec": guidance_runtime_sec,
        **bounce_sampling_stats.to_summary(),
        "requested_gpu_workspace": gpu_workspace,
        **gpu_resident_stats.to_summary(),
        **intersection_summary,
        "requested_intersection_provider": requested_intersection_provider,
        "effective_intersection_provider_request": intersection_provider,
        "requested_wavefront_planner": requested_wavefront_planner,
        "effective_wavefront_planner_request": wavefront_planner,
        "requested_wavefront_reducer": requested_wavefront_reducer,
        "effective_wavefront_reducer_request": wavefront_reducer,
        "requested_wavefront_rng": requested_wavefront_rng,
        "requested_wavefront_reducer_commit": (
            requested_wavefront_reducer_commit
        ),
        "compute_execution_state": compute_execution_state,
        "compute_execution_reason": compute_execution_reason,
    }
    return RayTraceResult(
        run_id=fresh_run_id("rt3"),
        config=trace_input.config,
        emitters=trace_input.emitters,
        receivers=trace_input.receivers,
        receiver_grids=grids,
        optical_profiles=trace_input.optical_profiles,
        total_rays=total_rays,
        receiver_hit_count=receiver_hit_count,
        surface_hit_count=surface_hit_count,
        terminated_ray_count=terminated_ray_count,
        contribution_summary=contribution_summary,
        runtime_sec=runtime_sec,
        stored_paths=stored_paths,
        metrics=metrics,
    )


def _trace_single_bounce_fast(
    mesh: TriangleMesh,
    origin: Vec3,
    direction: Vec3,
    ray_power: float,
    source_face: int,
    receivers: List[ReceiverFrame],
    receiver_grids: Dict[str, ReceiverGrid],
    config: RayTraceConfig,
    resolved_optical_by_face: List,
    rng: random.Random,
    optical_summary: Dict,
    reflection_summary: Dict,
    contribution_summary: RayTraceContributionSummary,
    face_contribution_cache: List[Optional[Dict]],
    detailed_contributions: bool,
    store_path: bool,
    path_events: List[RayHit],
    stored_paths: List[List[RayHit]],
    intersection_stats: _IntersectionDispatchStats,
) -> Tuple[int, int, int]:
    receiver_candidate = _find_first_receiver_hit(
        origin=origin,
        direction=direction,
        power_lumen=ray_power,
        source_face=source_face,
        receivers=receivers,
        grids=receiver_grids,
        config=config,
        depth=0,
        ray_kind="direct",
    )
    receiver_distance = (
        receiver_candidate.distance_mm
        if receiver_candidate is not None
        else None
    )
    surface_hit = intersection_stats.intersect_scalar(
        mesh,
        origin,
        direction,
        ignore_face=source_face if source_face >= 0 else None,
        min_t=config.epsilon_mm,
        max_t=receiver_distance,
    )

    if surface_hit is None:
        if receiver_candidate is None:
            if store_path:
                _store_completed_path(
                    stored_paths, path_events, config.max_stored_paths
                )
            return 0, 0, 1
        _record_receiver_hit(receiver_candidate)
        reflection_summary["direct_receiver_hit_count"] += 1
        reflection_summary["direct_receiver_flux_lumen"] += receiver_candidate.received_power_lumen
        _record_direct_receiver_contribution(
            contribution_summary,
            receiver_candidate,
        )
        if store_path:
            path_events.append(receiver_candidate.to_ray_hit())
            _store_completed_path(
                stored_paths, path_events, config.max_stored_paths
            )
        return 1, 0, 0

    reflection_summary["surface_hit_count"] += 1
    reflection_summary["primary_surface_hit_count"] += 1
    resolved_optical = resolved_optical_by_face[surface_hit.face_index]
    reflected_power = ray_power * effective_surface_reflectance(
        direction,
        surface_hit.normal,
        resolved_optical.profile,
        config.angle_dependent_reflectance,
    )
    surface_contribution = (
        _surface_contribution_for_face(
            contribution_summary,
            mesh,
            surface_hit.face_index,
            face_contribution_cache,
        )
        if detailed_contributions
        else None
    )
    if detailed_contributions:
        _record_surface_hit_contribution(
            contribution_summary,
            surface_contribution,
            0,
            ray_power,
            reflected_power,
        )
    _record_optical_summary(
        optical_summary,
        resolved_optical.profile,
        resolved_optical.source,
        ray_power,
        reflected_power,
    )
    reflection_emission = _prepare_reflection_emission(
        rng,
        direction,
        surface_hit.normal,
        reflected_power,
        resolved_optical.profile,
        config,
        reflection_summary,
        0,
    )
    if reflection_emission is None:
        if store_path:
            path_events.append(
                _surface_ray_hit(
                    mesh,
                    surface_hit.face_index,
                    surface_hit.point,
                    surface_hit.normal,
                    surface_hit.t,
                    ray_power,
                    reflected_power,
                    depth=0,
                    optical_profile=resolved_optical.profile,
                    optical_source=resolved_optical.source,
                )
            )
            _store_completed_path(
                stored_paths, path_events, config.max_stored_paths
            )
        return 0, 1, 1

    reflection_sample, emitted_power = reflection_emission
    _record_reflection_emission(
        reflection_summary,
        reflection_sample,
        emitted_power,
        1,
    )
    _record_surface_reflection_emission(
        contribution_summary,
        surface_contribution,
        reflection_sample.lobe,
        emitted_power,
        1,
    )
    if store_path:
        path_events.append(
            _surface_ray_hit(
                mesh,
                surface_hit.face_index,
                surface_hit.point,
                surface_hit.normal,
                surface_hit.t,
                ray_power,
                emitted_power,
                depth=0,
                optical_profile=resolved_optical.profile,
                optical_source=resolved_optical.source,
                ray_kind=reflection_sample.lobe,
            )
        )

    reflected_origin = vec_add(
        surface_hit.point,
        vec_mul(reflection_sample.direction, config.epsilon_mm),
    )
    reflected_receiver = _find_first_receiver_hit(
        origin=reflected_origin,
        direction=reflection_sample.direction,
        power_lumen=emitted_power,
        source_face=surface_hit.face_index,
        receivers=receivers,
        grids=receiver_grids,
        config=config,
        depth=1,
        ray_kind=reflection_sample.lobe,
    )
    reflected_receiver_distance = (
        reflected_receiver.distance_mm
        if reflected_receiver is not None
        else None
    )
    secondary_surface_hit = intersection_stats.intersect_scalar(
        mesh,
        reflected_origin,
        reflection_sample.direction,
        ignore_face=surface_hit.face_index,
        min_t=config.epsilon_mm,
        max_t=reflected_receiver_distance,
    )
    reflection_summary["max_observed_depth"] = 1

    if secondary_surface_hit is not None:
        reflection_summary["surface_hit_count"] += 1
        secondary_optical = resolved_optical_by_face[secondary_surface_hit.face_index]
        secondary_reflected_power = emitted_power * effective_surface_reflectance(
            reflection_sample.direction,
            secondary_surface_hit.normal,
            secondary_optical.profile,
            config.angle_dependent_reflectance,
        )
        secondary_contribution = (
            _surface_contribution_for_face(
                contribution_summary,
                mesh,
                secondary_surface_hit.face_index,
                face_contribution_cache,
            )
            if detailed_contributions
            else None
        )
        if detailed_contributions:
            _record_surface_hit_contribution(
                contribution_summary,
                secondary_contribution,
                1,
                emitted_power,
                secondary_reflected_power,
            )
        _record_optical_summary(
            optical_summary,
            secondary_optical.profile,
            secondary_optical.source,
            emitted_power,
            secondary_reflected_power,
        )
        _prepare_reflection_emission(
            rng,
            reflection_sample.direction,
            secondary_surface_hit.normal,
            secondary_reflected_power,
            secondary_optical.profile,
            config,
            reflection_summary,
            1,
        )
        _record_reflection_outcome(
            reflection_summary,
            reflection_sample.lobe,
            "blocked",
            1,
        )
        _record_surface_reflection_outcome(
            contribution_summary,
            surface_contribution,
            reflection_sample.lobe,
            "blocked",
            emitted_power,
            1,
        )
        if detailed_contributions:
            _record_secondary_blocker_contribution(
                contribution_summary,
                secondary_contribution,
                reflection_sample.lobe,
                emitted_power,
                1,
            )
        if store_path:
            path_events.append(
                _surface_ray_hit(
                    mesh,
                    secondary_surface_hit.face_index,
                    secondary_surface_hit.point,
                    secondary_surface_hit.normal,
                    secondary_surface_hit.t,
                    emitted_power,
                    secondary_reflected_power,
                    depth=1,
                    optical_profile=secondary_optical.profile,
                    optical_source=secondary_optical.source,
                    ray_kind=reflection_sample.lobe,
                )
            )
            _store_completed_path(
                stored_paths, path_events, config.max_stored_paths
            )
        return 0, 2, 1

    if reflected_receiver is not None:
        _record_receiver_hit(reflected_receiver)
        _record_reflection_outcome(
            reflection_summary,
            reflection_sample.lobe,
            "receiver",
            1,
            reflected_receiver.received_power_lumen,
        )
        _record_reflected_receiver_contribution(
            contribution_summary,
            reflected_receiver,
            reflection_sample.lobe,
            1,
        )
        _record_surface_reflection_outcome(
            contribution_summary,
            surface_contribution,
            reflection_sample.lobe,
            "receiver",
            emitted_power,
            1,
            received_flux_lumen=reflected_receiver.received_power_lumen,
        )
        if store_path:
            path_events.append(reflected_receiver.to_ray_hit())
            _store_completed_path(
                stored_paths, path_events, config.max_stored_paths
            )
        return 1, 1, 0

    _record_reflection_outcome(
        reflection_summary,
        reflection_sample.lobe,
        "escaped",
        1,
    )
    _record_surface_reflection_outcome(
        contribution_summary,
        surface_contribution,
        reflection_sample.lobe,
        "escaped",
        emitted_power,
        1,
    )
    if store_path:
        _store_completed_path(
            stored_paths, path_events, config.max_stored_paths
        )
    return 0, 1, 1


def _wavefront_reflection_seed(emitter_seed: int, primary_index: int) -> int:
    """Return a stable per-primary reflection stream seed.

    Legacy multi-bounce tracing consumes one emitter RNG depth-first. A true
    breadth-first wavefront cannot preserve that draw order. Isolating the
    reflection stream per primary ray makes the explicit wavefront path
    deterministic across chunk sizes and CPU/native intersection providers.
    """
    mask = (1 << 64) - 1
    value = (
        (int(emitter_seed) & mask)
        ^ (((int(primary_index) + 1) * 0x9E3779B97F4A7C15) & mask)
    )
    value = (value + 0x9E3779B97F4A7C15) & mask
    value = ((value ^ (value >> 30)) * 0xBF58476D1CE4E5B9) & mask
    value = ((value ^ (value >> 27)) * 0x94D049BB133111EB) & mask
    return value ^ (value >> 31)


def _wavefront_reflection_seeds(
    emitter_seed: int,
    primary_start_index: int,
    count: int,
) -> np.ndarray:
    """Vectorized, bit-exact form of :func:`_wavefront_reflection_seed`.

    The scalar helper deliberately specifies modulo-2**64 SplitMix arithmetic.
    NumPy ``uint64`` arrays provide the same wraparound without entering Python
    once per primary ray.  Masking the two scalar inputs before conversion also
    retains the scalar contract for negative or wider-than-64-bit test values.
    """

    if isinstance(count, bool) or not isinstance(count, Integral):
        raise ValueError("count must be an integer")
    count = int(count)
    if count < 0:
        raise ValueError("count must be non-negative")
    if count == 0:
        return np.empty(0, dtype=np.uint64)

    mask = (1 << 64) - 1
    golden = np.uint64(0x9E3779B97F4A7C15)
    values = np.arange(count, dtype=np.uint64)
    values += np.uint64(int(primary_start_index) & mask)
    values += np.uint64(1)
    values *= golden
    values ^= np.uint64(int(emitter_seed) & mask)
    values += golden
    values = (values ^ (values >> np.uint64(30))) * np.uint64(
        0xBF58476D1CE4E5B9
    )
    values = (values ^ (values >> np.uint64(27))) * np.uint64(
        0x94D049BB133111EB
    )
    values ^= values >> np.uint64(31)
    return values


class _WavefrontNoDrawRng:
    def random(self) -> float:
        raise RuntimeError("deterministic wavefront path unexpectedly requested RNG")


_WAVEFRONT_NO_DRAW_RNG = _WavefrontNoDrawRng()


def _wavefront_reflection_rng(
    state: _MultiBounceWavefrontRay,
    profile: OpticalProfile,
    config: RayTraceConfig,
    reflected_power_lumen: float,
) -> random.Random:
    if state.current_depth >= config.max_depth:
        return _WAVEFRONT_NO_DRAW_RNG  # type: ignore[return-value]
    roulette_draw_required = (
        config.termination_mode == "russian_roulette"
        and config.min_energy > 0.0
        and reflected_power_lumen < config.min_energy
    )
    direction_draw_required = profile.scatter_model not in {"none", "specular"}
    if not roulette_draw_required and not direction_draw_required:
        return _WAVEFRONT_NO_DRAW_RNG  # type: ignore[return-value]
    if state.reflection_rng is None:
        state.reflection_rng = random.Random(state.reflection_seed)
    return state.reflection_rng


def _native_wavefront_reflection_decision(
    result: WavefrontPlanResult | CounterWavefrontPlanResult,
    row_index: int,
) -> _ReflectionDecision:
    flags = int(result.status_flags[row_index])
    decision = _ReflectionDecision(
        attempted=bool(flags & NATIVE_WAVEFRONT_STATUS_ATTEMPTED),
        depth_limited=bool(flags & NATIVE_WAVEFRONT_STATUS_DEPTH_LIMITED),
        below_energy=bool(flags & NATIVE_WAVEFRONT_STATUS_BELOW_ENERGY),
        roulette_terminated=bool(
            flags & NATIVE_WAVEFRONT_STATUS_ROULETTE_TERMINATED
        ),
        roulette_survived=bool(
            flags & NATIVE_WAVEFRONT_STATUS_ROULETTE_SURVIVED
        ),
        disabled=bool(flags & NATIVE_WAVEFRONT_STATUS_DISABLED),
    )
    if flags & NATIVE_WAVEFRONT_STATUS_EMITTED:
        lobe_code = int(result.lobe_codes[row_index])
        lobe_by_code = {
            NATIVE_WAVEFRONT_LOBE_SPECULAR: "specular",
            NATIVE_WAVEFRONT_LOBE_LAMBERTIAN: "lambertian",
            NATIVE_WAVEFRONT_LOBE_GAUSSIAN: "gaussian",
            NATIVE_WAVEFRONT_LOBE_BSDF: "bsdf",
        }
        try:
            lobe = lobe_by_code[lobe_code]
        except KeyError as exc:
            raise RuntimeError("native planner returned an invalid lobe") from exc
        direction = (
            float(result.emitted_directions[row_index, 0]),
            float(result.emitted_directions[row_index, 1]),
            float(result.emitted_directions[row_index, 2]),
        )
        decision.emission = (
            ReflectionSample(direction=direction, lobe=lobe),
            float(result.emitted_power_lumen[row_index]),
        )
    return decision


_TAPE_RAY_KIND_BY_NAME = {
    "direct": TAPE_RAY_KIND_DIRECT,
    "specular": TAPE_RAY_KIND_SPECULAR,
    "lambertian": TAPE_RAY_KIND_LAMBERTIAN,
    "gaussian": TAPE_RAY_KIND_GAUSSIAN,
    "bsdf": TAPE_RAY_KIND_BSDF,
}
_TAPE_RAY_KIND_NAMES = {
    value: key for key, value in _TAPE_RAY_KIND_BY_NAME.items()
}
_TAPE_LOBE_BY_NAME = {
    "specular": TAPE_LOBE_SPECULAR,
    "lambertian": TAPE_LOBE_LAMBERTIAN,
    "gaussian": TAPE_LOBE_GAUSSIAN,
    "bsdf": TAPE_LOBE_BSDF,
}
_TAPE_LOBE_NAMES = {value: key for key, value in _TAPE_LOBE_BY_NAME.items()}


def _tape_ray_kind_code(ray_kind: str) -> int:
    try:
        return _TAPE_RAY_KIND_BY_NAME[ray_kind]
    except KeyError as exc:
        raise ValueError(f"unsupported wavefront ray kind: {ray_kind}") from exc


def _tape_ray_kind_name(ray_kind_code: int) -> str:
    try:
        return _TAPE_RAY_KIND_NAMES[int(ray_kind_code)]
    except KeyError as exc:
        raise ValueError(
            f"unsupported wavefront ray-kind code: {ray_kind_code}"
        ) from exc


def _tape_lobe_code(lobe: str) -> int:
    try:
        return _TAPE_LOBE_BY_NAME[lobe]
    except KeyError as exc:
        raise ValueError(f"unsupported wavefront lobe: {lobe}") from exc


def _tape_lobe_name(lobe_code: int) -> str:
    try:
        return _TAPE_LOBE_NAMES[int(lobe_code)]
    except KeyError as exc:
        raise ValueError(f"unsupported wavefront lobe code: {lobe_code}") from exc


def _reflection_decision_status_flags(decision: _ReflectionDecision) -> int:
    flags = 0
    if decision.attempted:
        flags |= TAPE_STATUS_ATTEMPTED
    if decision.depth_limited:
        flags |= TAPE_STATUS_DEPTH_LIMITED
    if decision.below_energy:
        flags |= TAPE_STATUS_BELOW_ENERGY
    if decision.roulette_terminated:
        flags |= TAPE_STATUS_ROULETTE_TERMINATED
    if decision.roulette_survived:
        flags |= TAPE_STATUS_ROULETTE_SURVIVED
    if decision.disabled:
        flags |= TAPE_STATUS_DISABLED
    if decision.emission is not None:
        flags |= TAPE_STATUS_EMITTED
    return flags


def _record_reflection_status_flags(summary: Dict, flags: int) -> None:
    if flags & TAPE_STATUS_ATTEMPTED:
        summary["reflection_attempt_count"] += 1
    if flags & TAPE_STATUS_DEPTH_LIMITED:
        summary["depth_limit_count"] += 1
    if flags & TAPE_STATUS_BELOW_ENERGY:
        summary["reflection_below_energy_count"] += 1
    if flags & TAPE_STATUS_ROULETTE_TERMINATED:
        summary["roulette_terminated_count"] += 1
    if flags & TAPE_STATUS_ROULETTE_SURVIVED:
        summary["roulette_survived_count"] += 1
    if flags & TAPE_STATUS_DISABLED:
        summary["reflection_disabled_count"] += 1


def _record_reflection_emission_lobe(
    summary: Dict,
    lobe: str,
    reflected_power_lumen: float,
    depth: int,
) -> None:
    summary["reflection_emitted_count"] += 1
    lobe_summary = summary["lobes"][lobe]
    lobe_summary["emitted_count"] += 1
    lobe_summary["emitted_flux_lumen"] += reflected_power_lumen
    depth_entry = _reflection_depth_summary(summary, depth)
    depth_entry["emitted_count"] += 1
    depth_entry["emitted_flux_lumen"] += reflected_power_lumen


def _wavefront_reflection_rng_soa(
    primary_slot: int,
    depth: int,
    reflection_seeds: np.ndarray,
    reflection_rngs: List[Optional[random.Random]],
    profile: OpticalProfile,
    config: RayTraceConfig,
    reflected_power_lumen: float,
) -> random.Random:
    if depth >= config.max_depth:
        return _WAVEFRONT_NO_DRAW_RNG  # type: ignore[return-value]
    roulette_draw_required = (
        config.termination_mode == "russian_roulette"
        and config.min_energy > 0.0
        and reflected_power_lumen < config.min_energy
    )
    direction_draw_required = profile.scatter_model not in {"none", "specular"}
    if not roulette_draw_required and not direction_draw_required:
        return _WAVEFRONT_NO_DRAW_RNG  # type: ignore[return-value]
    rng = reflection_rngs[primary_slot]
    if rng is None:
        rng = random.Random(int(reflection_seeds[primary_slot]))
        reflection_rngs[primary_slot] = rng
    return rng


def _plan_counter_wavefront_rows(
    active_directions: np.ndarray,
    surface_points: np.ndarray,
    surface_normals: np.ndarray,
    active_powers: np.ndarray,
    hit_rows: np.ndarray,
    hit_faces: np.ndarray,
    rng_keys: np.ndarray,
    depth: int,
    config: RayTraceConfig,
    resolved_optical_by_face: List,
    planner_stats: _WavefrontPlannerStats,
    receiver_importance_geometry: Optional[ReceiverImportanceGeometry],
    bounce_sampling_enabled: bool,
    capture_sampling_pdfs: bool = False,
) -> Tuple[CounterWavefrontPlanResult, np.ndarray]:
    """Plan all hit rows under the row-addressable stochastic contract.

    Native failure opens the existing run-local circuit and the complete row
    batch is replayed once by the portable reference. No partial native result
    is published to the wavefront state.
    """

    face_tables = planner_stats.prepare_counter_face_tables(
        resolved_optical_by_face
    )
    if face_tables is None:
        # The native gather table is an optimization, not a semantic
        # dependency. Rebuild only the current logical rows from the canonical
        # resolved profiles, open the run-local native circuit, and replay the
        # whole depth batch with the portable counter planner.
        if planner_stats.fallback_phase != "input_prepare":
            planner_stats.record_input_prepare_failure(len(hit_rows))
        elif planner_stats.fallback_row_count == 0:
            planner_stats.fallback_row_count = len(hit_rows)
        row_profiles = [
            resolved_optical_by_face[int(face_index)].profile
            for face_index in hit_faces
        ]
        face_reflectance = np.asarray(
            [profile.reflectance for profile in row_profiles],
            dtype=np.float64,
        )
        face_roughness = np.asarray(
            [profile.roughness for profile in row_profiles],
            dtype=np.float64,
        )
        face_scatter = scatter_codes_from_names(
            ("bsdf" if profile.bsdf_asset_id else profile.scatter_model) for profile in row_profiles
        )
        face_specular_ratio = np.asarray(
            [profile.specular_ratio for profile in row_profiles],
            dtype=np.float64,
        )
        face_gaussian_sigma = np.asarray(
            [profile.gaussian_sigma_deg for profile in row_profiles],
            dtype=np.float64,
        )
        profile_rows_are_gathered = True
    else:
        (
            face_reflectance,
            face_roughness,
            face_scatter,
            face_specular_ratio,
            face_gaussian_sigma,
        ) = face_tables
        profile_rows_are_gathered = False
    if planner_stats.bsdf_packed is None:
        planner_stats.bsdf_packed, planner_stats.bsdf_face_ids = pack_bsdf_profiles(
            [resolved.profile for resolved in resolved_optical_by_face]
        )
    prepare_started = time.perf_counter()
    try:
        batch = CounterWavefrontPlanInput(
            active_directions[hit_rows],
            surface_normals[hit_rows],
            active_powers[hit_rows],
            (
                face_reflectance
                if profile_rows_are_gathered
                else face_reflectance[hit_faces]
            ),
            (
                face_roughness
                if profile_rows_are_gathered
                else face_roughness[hit_faces]
            ),
            face_scatter if profile_rows_are_gathered else face_scatter[hit_faces],
            (
                face_specular_ratio
                if profile_rows_are_gathered
                else face_specular_ratio[hit_faces]
            ),
            (
                face_gaussian_sigma
                if profile_rows_are_gathered
                else face_gaussian_sigma[hit_faces]
            ),
            rng_keys,
            bsdf=planner_stats.bsdf_packed,
            bsdf_indices=planner_stats.bsdf_face_ids[hit_faces],
            depth=depth,
            max_depth=config.max_depth,
            min_energy=config.min_energy,
            termination_mode=(
                NATIVE_WAVEFRONT_TERMINATION_THRESHOLD
                if config.termination_mode == "threshold"
                else NATIVE_WAVEFRONT_TERMINATION_RUSSIAN_ROULETTE
            ),
            surface_points=(
                surface_points[hit_rows]
                if bounce_sampling_enabled
                else None
            ),
            receiver_centers=(
                receiver_importance_geometry.centers
                if bounce_sampling_enabled
                and receiver_importance_geometry is not None
                else None
            ),
            receiver_normals=(
                receiver_importance_geometry.normals
                if bounce_sampling_enabled
                and receiver_importance_geometry is not None
                else None
            ),
            receiver_u_axes=(
                receiver_importance_geometry.u_axes
                if bounce_sampling_enabled
                and receiver_importance_geometry is not None
                else None
            ),
            receiver_v_axes=(
                receiver_importance_geometry.v_axes
                if bounce_sampling_enabled
                and receiver_importance_geometry is not None
                else None
            ),
            receiver_half_widths=(
                receiver_importance_geometry.half_widths
                if bounce_sampling_enabled
                and receiver_importance_geometry is not None
                else None
            ),
            receiver_half_heights=(
                receiver_importance_geometry.half_heights
                if bounce_sampling_enabled
                and receiver_importance_geometry is not None
                else None
            ),
            receiver_minimum_cosines=(
                receiver_importance_geometry.minimum_cosines
                if bounce_sampling_enabled
                and receiver_importance_geometry is not None
                else None
            ),
            receiver_importance_fraction=(
                config.bounce_receiver_importance_fraction
                if bounce_sampling_enabled
                else 0.0
            ),
            epsilon_mm=config.epsilon_mm,
            capture_sampling_pdfs=capture_sampling_pdfs,
            angle_dependent_reflectance=(
                config.angle_dependent_reflectance
            ),
        )
    except Exception:
        planner_stats.record_input_prepare_failure(len(hit_rows))
        raise
    finally:
        planner_stats.native_input_prepare_sec += (
            time.perf_counter() - prepare_started
        )

    result: Optional[CounterWavefrontPlanResult] = None
    if planner_stats.native_requested and not planner_stats.native_provider_disabled:
        result = planner_stats.plan_counter_native(batch)
    if result is None:
        result = plan_counter_reference(batch)
        planner_stats.record_python_rows(len(batch))
    positions = np.full(len(active_directions), -1, dtype=np.int64)
    positions[hit_rows] = np.arange(len(hit_rows), dtype=np.int64)
    return result, positions


def _plan_deterministic_wavefront_rows(
    active_directions: np.ndarray,
    surface_normals: np.ndarray,
    active_powers: np.ndarray,
    face_indices: np.ndarray,
    depth: int,
    config: RayTraceConfig,
    resolved_optical_by_face: List,
    planner_stats: _WavefrontPlannerStats,
) -> Tuple[Optional[WavefrontPlanResult], Optional[np.ndarray]]:
    """Preserve the PERF-3B deterministic-native/Python-sidecar policy."""

    surface_hit_count = int(np.count_nonzero(face_indices >= 0))
    face_tables = (
        planner_stats.prepare_face_tables(resolved_optical_by_face)
        if (
            planner_stats.native_requested
            and not planner_stats.native_provider_disabled
            and config.termination_mode == "threshold"
            and surface_hit_count > 0
        )
        else None
    )
    if face_tables is None:
        face_reflectance = None
        face_roughness = None
        face_scatter = None
    else:
        face_reflectance, face_roughness, face_scatter = face_tables
    native_plan: Optional[WavefrontPlanResult] = None
    native_plan_positions: Optional[np.ndarray] = None
    if (
        planner_stats.native_requested
        and not planner_stats.native_provider_disabled
        and config.termination_mode == "threshold"
        and face_reflectance is not None
        and face_roughness is not None
        and face_scatter is not None
        and surface_hit_count > 0
    ):
        planner_prepare_started = time.perf_counter()
        native_candidate_row_count = 0
        try:
            hit_rows = np.flatnonzero(face_indices >= 0)
            hit_faces = face_indices[hit_rows]
            hit_scatter = face_scatter[hit_faces]
            deterministic_mask = (
                (hit_scatter == NATIVE_WAVEFRONT_SCATTER_NONE)
                | (hit_scatter == NATIVE_WAVEFRONT_SCATTER_SPECULAR)
            )
            native_rows = hit_rows[deterministic_mask]
            native_candidate_row_count = len(native_rows)
            native_faces = face_indices[native_rows]
            native_batch = (
                WavefrontPlanInput(
                    active_directions[native_rows],
                    surface_normals[native_rows],
                    active_powers[native_rows],
                    face_reflectance[native_faces],
                    face_roughness[native_faces],
                    face_scatter[native_faces],
                    depth=depth,
                    max_depth=config.max_depth,
                    min_energy=config.min_energy,
                    termination_mode=NATIVE_WAVEFRONT_TERMINATION_THRESHOLD,
                    angle_dependent_reflectance=(
                        config.angle_dependent_reflectance
                    ),
                )
                if len(native_rows)
                else None
            )
        except Exception:
            planner_stats.record_input_prepare_failure(
                native_candidate_row_count
            )
            native_rows = np.empty(0, dtype=np.int64)
            native_batch = None
        finally:
            planner_stats.native_input_prepare_sec += (
                time.perf_counter() - planner_prepare_started
            )
        if native_batch is not None:
            native_plan = planner_stats.plan_native(native_batch)
            if native_plan is not None:
                native_plan_positions = np.full(
                    len(active_directions),
                    -1,
                    dtype=np.int64,
                )
                native_plan_positions[native_rows] = np.arange(
                    len(native_rows),
                    dtype=np.int64,
                )
    planner_stats.record_python_rows(
        surface_hit_count - (len(native_plan) if native_plan is not None else 0)
    )
    return native_plan, native_plan_positions


def _find_first_receiver_hits_numeric(
    origins: np.ndarray,
    directions: np.ndarray,
    powers_lumen: np.ndarray,
    receivers: List[ReceiverFrame],
    config: RayTraceConfig,
    *,
    include_points: bool = True,
) -> _ReceiverHitBatch:
    """Find nearest receiver hits without hydrating per-ray Python objects."""

    ray_count = len(origins)
    best_distance = np.full(ray_count, float("inf"), dtype=np.float64)
    best_receiver = np.full(ray_count, -1, dtype=np.int64)
    best_row = np.zeros(ray_count, dtype=np.int64)
    best_column = np.zeros(ray_count, dtype=np.int64)
    best_received_power = np.zeros(ray_count, dtype=np.float64)
    best_points = np.zeros(
        (ray_count if include_points else 0, 3),
        dtype=np.float64,
    )
    # Each shared arrival carries cosine, local U/V, and binning roundoff scale.
    shared_arrivals = (
        np.zeros((ray_count, 4), dtype=np.float64)
        if any(frame.shared_measurements for frame in receivers) else None
    )

    origin_x = origins[:, 0]
    origin_y = origins[:, 1]
    origin_z = origins[:, 2]
    direction_x = directions[:, 0]
    direction_y = directions[:, 1]
    direction_z = directions[:, 2]
    for receiver_index, frame in enumerate(receivers):
        normal_x, normal_y, normal_z = frame.normal
        denominator = (
            direction_x * normal_x
            + direction_y * normal_y
            + direction_z * normal_z
        )
        candidate_indices = np.flatnonzero(np.abs(denominator) >= 1e-12)
        if not len(candidate_indices):
            continue
        center_x, center_y, center_z = frame.receiver.center
        candidate_t = (
            (center_x - origin_x[candidate_indices]) * normal_x
            + (center_y - origin_y[candidate_indices]) * normal_y
            + (center_z - origin_z[candidate_indices]) * normal_z
        ) / denominator[candidate_indices]
        valid = (
            (candidate_t > config.epsilon_mm)
            & (candidate_t < best_distance[candidate_indices])
        )
        if not np.any(valid):
            continue
        candidate_indices = candidate_indices[valid]
        candidate_t = candidate_t[valid]
        point_x = origin_x[candidate_indices] + direction_x[candidate_indices] * candidate_t
        point_y = origin_y[candidate_indices] + direction_y[candidate_indices] * candidate_t
        point_z = origin_z[candidate_indices] + direction_z[candidate_indices] * candidate_t
        local_x = point_x - center_x
        local_y = point_y - center_y
        local_z = point_z - center_z
        u_axis_x, u_axis_y, u_axis_z = frame.u_axis
        v_axis_x, v_axis_y, v_axis_z = frame.v_axis
        u_values = (
            local_x * u_axis_x + local_y * u_axis_y + local_z * u_axis_z
        )
        v_values = (
            local_x * v_axis_x + local_y * v_axis_y + local_z * v_axis_z
        )
        acceptance_cosine = np.maximum(0.0, -denominator[candidate_indices])
        valid = (
            (u_values >= -frame.half_width)
            & (u_values <= frame.half_width)
            & (v_values >= -frame.half_height)
            & (v_values <= frame.half_height)
            & (acceptance_cosine >= frame.minimum_acceptance_cosine)
        )
        if frame.roi_boxes:
            from .roi_scope import receiver_roi_mask
            valid &= receiver_roi_mask(np.column_stack((point_x, point_y, point_z)), frame.normal, frame.roi_boxes)
        if not np.any(valid):
            continue
        candidate_indices = candidate_indices[valid]
        candidate_t = candidate_t[valid]
        point_x = point_x[valid]
        point_y = point_y[valid]
        point_z = point_z[valid]
        u_values = u_values[valid]
        v_values = v_values[valid]
        acceptance_cosine = acceptance_cosine[valid]
        coordinate_scale = (
            np.abs(candidate_t) + np.abs(origin_x[candidate_indices])
            + np.abs(origin_y[candidate_indices]) + np.abs(origin_z[candidate_indices])
            + abs(center_x) + abs(center_y) + abs(center_z)
        )
        columns = receiver_bin_indices(
            u_values, frame.half_width, frame.inverse_width, frame.columns, coordinate_scale,
        )
        rows = receiver_bin_indices(
            v_values, frame.half_height, frame.inverse_height, frame.rows, coordinate_scale,
        )
        best_distance[candidate_indices] = candidate_t
        best_receiver[candidate_indices] = receiver_index
        best_row[candidate_indices] = rows
        best_column[candidate_indices] = columns
        # A ray carries a luminous-flux packet. The projected-area cosine is
        # already represented by which rays geometrically intersect this
        # finite receiver plane, so applying it again here would bias
        # off-axis incident flux low. Keep acceptance_cosine only as the
        # configured angular gate above.
        best_received_power[candidate_indices] = powers_lumen[candidate_indices]
        if shared_arrivals is not None:
            shared_arrivals[candidate_indices, 0] = acceptance_cosine
            shared_arrivals[candidate_indices, 1] = u_values
            shared_arrivals[candidate_indices, 2] = v_values
            shared_arrivals[candidate_indices, 3] = coordinate_scale
        if include_points:
            best_points[candidate_indices, 0] = point_x
            best_points[candidate_indices, 1] = point_y
            best_points[candidate_indices, 2] = point_z

    return _ReceiverHitBatch(
        distances_mm=best_distance,
        receiver_indices=best_receiver,
        rows=best_row,
        columns=best_column,
        received_power_lumen=best_received_power,
        points=best_points,
        shared_arrivals=shared_arrivals,
    )


def _find_first_receiver_hits_batch(
    origins: np.ndarray,
    directions: np.ndarray,
    powers_lumen: np.ndarray,
    receivers: List[ReceiverFrame],
    grids: Dict[str, ReceiverGrid],
    config: RayTraceConfig,
    depth: int,
    ray_kinds: List[str],
) -> Tuple[List[Optional[ReceiverHitCandidate]], np.ndarray]:
    """Compatibility object view of the numeric receiver batch result."""

    result = _find_first_receiver_hits_numeric(
        origins,
        directions,
        powers_lumen,
        receivers,
        config,
    )
    candidates: List[Optional[ReceiverHitCandidate]] = [None] * len(result)
    for index in np.flatnonzero(result.receiver_indices >= 0):
        receiver_frame = receivers[int(result.receiver_indices[index])]
        receiver = receiver_frame.receiver
        candidates[int(index)] = ReceiverHitCandidate(
            grid=grids[receiver.receiver_id],
            row=int(result.rows[index]),
            column=int(result.columns[index]),
            received_power_lumen=float(result.received_power_lumen[index]),
            point=(
                float(result.points[index, 0]),
                float(result.points[index, 1]),
                float(result.points[index, 2]),
            ),
            normal=receiver_frame.normal,
            distance_mm=float(result.distances_mm[index]),
            incoming_power_lumen=float(powers_lumen[index]),
            receiver_id=receiver.receiver_id,
            depth=depth,
            ray_kind=ray_kinds[int(index)],
            shared_measurements=receiver_frame.shared_measurements,
            shared_arrival=tuple(result.shared_arrivals[index]) if result.shared_arrivals is not None else None,
        )
    return candidates, result.distances_mm


def _commit_multi_bounce_wavefront_ray(
    mesh: TriangleMesh,
    state: _MultiBounceWavefrontRay,
    config: RayTraceConfig,
    receiver_grids: Dict[str, ReceiverGrid],
    optical_summary: Dict,
    reflection_summary: Dict,
    contribution_summary: RayTraceContributionSummary,
    face_contribution_cache: List[Optional[Dict]],
    resolved_optical_by_face: List,
    detailed_contributions: bool,
    path_quota: _WavefrontStoredPathQuota,
    wavefront_summary: Dict,
) -> Tuple[int, int, int]:
    path_storage_enabled = (
        config.store_ray_paths and config.max_stored_paths > 0
    )
    store_path = path_storage_enabled and path_quota.can_store(
        state.terminal_kind
    )
    if path_storage_enabled:
        summary_key = (
            "path_materialized_count"
            if store_path
            else "path_materialization_skipped_count"
        )
        wavefront_summary[summary_key] += 1
    path_events: List[RayHit] = (
        [
            _emitter_ray_hit(
                state.initial_source_face,
                state.initial_origin,
                state.initial_direction,
                state.initial_power_lumen,
            )
        ]
        if store_path
        else []
    )
    previous_surface_contribution: Optional[Dict] = None
    previous_lobe: Optional[str] = None
    reflection_summary["max_observed_depth"] = max(
        reflection_summary["max_observed_depth"],
        state.terminal_depth,
    )

    for step in state.steps:
        resolved_optical = resolved_optical_by_face[step.face_index]
        surface_contribution = (
            _surface_contribution_for_face(
                contribution_summary,
                mesh,
                step.face_index,
                face_contribution_cache,
            )
            if detailed_contributions
            else None
        )
        if step.depth == 0:
            reflection_summary["primary_surface_hit_count"] += 1
        reflection_summary["surface_hit_count"] += 1
        if detailed_contributions:
            assert surface_contribution is not None
            _record_surface_hit_contribution(
                contribution_summary,
                surface_contribution,
                step.depth,
                step.incoming_power_lumen,
                step.reflected_power_lumen,
            )
        _record_optical_summary(
            optical_summary,
            resolved_optical.profile,
            resolved_optical.source,
            step.incoming_power_lumen,
            step.reflected_power_lumen,
        )
        _record_reflection_decision(
            reflection_summary,
            step.reflection_decision,
        )

        if step.reflection_decision.emission is None:
            if step.depth > 0:
                assert previous_lobe is not None
                _record_reflection_outcome(
                    reflection_summary,
                    previous_lobe,
                    "blocked",
                    step.depth,
                )
                _record_surface_reflection_outcome(
                    contribution_summary,
                    previous_surface_contribution,
                    previous_lobe,
                    "blocked",
                    step.incoming_power_lumen,
                    step.depth,
                )
                if detailed_contributions:
                    assert surface_contribution is not None
                    _record_secondary_blocker_contribution(
                        contribution_summary,
                        surface_contribution,
                        previous_lobe,
                        step.incoming_power_lumen,
                        step.depth,
                    )
            if store_path:
                path_events.append(
                    _surface_ray_hit(
                        mesh,
                        step.face_index,
                        step.point,
                        step.normal,
                        step.distance_mm,
                        step.incoming_power_lumen,
                        step.reflected_power_lumen,
                        depth=step.depth,
                        optical_profile=resolved_optical.profile,
                        optical_source=resolved_optical.source,
                        ray_kind=step.ray_kind if step.depth > 0 else None,
                    )
                )
            break

        reflection_sample, emitted_power = step.reflection_decision.emission
        next_depth = step.depth + 1
        if step.depth > 0:
            assert previous_lobe is not None
            _record_reflection_outcome(
                reflection_summary,
                previous_lobe,
                "continued",
                step.depth,
            )
            _record_surface_reflection_outcome(
                contribution_summary,
                previous_surface_contribution,
                previous_lobe,
                "continued",
                step.incoming_power_lumen,
                step.depth,
            )
        _record_reflection_emission(
            reflection_summary,
            reflection_sample,
            emitted_power,
            next_depth,
        )
        _record_surface_reflection_emission(
            contribution_summary,
            surface_contribution,
            reflection_sample.lobe,
            emitted_power,
            next_depth,
        )
        if store_path:
            path_events.append(
                _surface_ray_hit(
                    mesh,
                    step.face_index,
                    step.point,
                    step.normal,
                    step.distance_mm,
                    step.incoming_power_lumen,
                    emitted_power,
                    depth=step.depth,
                    optical_profile=resolved_optical.profile,
                    optical_source=resolved_optical.source,
                    ray_kind=reflection_sample.lobe,
                )
            )
        previous_surface_contribution = surface_contribution
        previous_lobe = reflection_sample.lobe

    receiver_hit_count = 0
    terminated_ray_count = 0
    if state.terminal_kind == "receiver":
        candidate = state.terminal_receiver
        assert candidate is not None
        _record_receiver_hit(candidate)
        receiver_hit_count = 1
        if state.terminal_depth == 0:
            reflection_summary["direct_receiver_hit_count"] += 1
            reflection_summary["direct_receiver_flux_lumen"] += (
                candidate.received_power_lumen
            )
            _record_direct_receiver_contribution(
                contribution_summary,
                candidate,
            )
        else:
            assert previous_lobe is not None
            _record_reflection_outcome(
                reflection_summary,
                previous_lobe,
                "receiver",
                state.terminal_depth,
                candidate.received_power_lumen,
            )
            _record_reflected_receiver_contribution(
                contribution_summary,
                candidate,
                previous_lobe,
                state.terminal_depth,
            )
            _record_surface_reflection_outcome(
                contribution_summary,
                previous_surface_contribution,
                previous_lobe,
                "receiver",
                state.current_power_lumen,
                state.terminal_depth,
                received_flux_lumen=candidate.received_power_lumen,
            )
        if store_path:
            path_events.append(candidate.to_ray_hit())
    elif state.terminal_kind == "escaped":
        terminated_ray_count = 1
        if state.terminal_depth > 0:
            assert previous_lobe is not None
            _record_reflection_outcome(
                reflection_summary,
                previous_lobe,
                "escaped",
                state.terminal_depth,
            )
            _record_surface_reflection_outcome(
                contribution_summary,
                previous_surface_contribution,
                previous_lobe,
                "escaped",
                state.current_power_lumen,
                state.terminal_depth,
            )
    else:
        assert state.terminal_kind == "blocked"
        terminated_ray_count = 1

    if store_path:
        path_quota.store(path_events, state.terminal_kind)
    return receiver_hit_count, len(state.steps), terminated_ray_count


def _materialize_stored_path_from_tape(
    tape: PrimaryMajorEventTape,
    primary_slot: int,
    mesh: TriangleMesh,
    resolved_optical_by_face: List,
    terminal_receiver: Optional[ReceiverHitCandidate],
) -> List[RayHit]:
    if tape.path_payload != TAPE_PATH_PAYLOAD_FULL:
        raise ValueError("stored path materialization requires full path payload")
    initial_origin = (
        float(tape.initial_origins[primary_slot, 0]),
        float(tape.initial_origins[primary_slot, 1]),
        float(tape.initial_origins[primary_slot, 2]),
    )
    initial_direction = (
        float(tape.initial_directions[primary_slot, 0]),
        float(tape.initial_directions[primary_slot, 1]),
        float(tape.initial_directions[primary_slot, 2]),
    )
    path_events = [
        _emitter_ray_hit(
            int(tape.initial_source_faces[primary_slot]),
            initial_origin,
            initial_direction,
            float(tape.initial_power_lumen[primary_slot]),
        )
    ]
    start, end = tape.primary_event_bounds(primary_slot)
    for event_index in range(start, end):
        depth = event_index - start
        face_index = int(tape.face_indices[event_index])
        resolved_optical = resolved_optical_by_face[face_index]
        emitted = bool(int(tape.status_flags[event_index]) & TAPE_STATUS_EMITTED)
        if emitted:
            outgoing_power = float(tape.emitted_power_lumen[event_index])
            ray_kind: Optional[str] = _tape_lobe_name(
                int(tape.lobe_codes[event_index])
            )
        else:
            outgoing_power = float(tape.reflected_power_lumen[event_index])
            ray_kind = (
                _tape_ray_kind_name(
                    int(tape.incoming_ray_kind_codes[event_index])
                )
                if depth > 0
                else None
            )
        path_events.append(
            _surface_ray_hit(
                mesh,
                face_index,
                (
                    float(tape.points[event_index, 0]),
                    float(tape.points[event_index, 1]),
                    float(tape.points[event_index, 2]),
                ),
                (
                    float(tape.normals[event_index, 0]),
                    float(tape.normals[event_index, 1]),
                    float(tape.normals[event_index, 2]),
                ),
                float(tape.distances_mm[event_index]),
                float(tape.incoming_power_lumen[event_index]),
                outgoing_power,
                depth=depth,
                optical_profile=resolved_optical.profile,
                optical_source=resolved_optical.source,
                ray_kind=ray_kind,
            )
        )
    if terminal_receiver is not None:
        path_events.append(terminal_receiver.to_ray_hit())
    return path_events


def _reduce_wavefront_event_tape_python_ordered(
    tape: PrimaryMajorEventTape,
    mesh: TriangleMesh,
    config: RayTraceConfig,
    receiver_frames: List[ReceiverFrame],
    receiver_grids: Dict[str, ReceiverGrid],
    optical_summary: Dict,
    reflection_summary: Dict,
    contribution_summary: RayTraceContributionSummary,
    face_contribution_cache: List[Optional[Dict]],
    resolved_optical_by_face: List,
    detailed_contributions: bool,
    stored_paths: List[List[RayHit]],
    wavefront_summary: Dict,
) -> Tuple[int, int, int]:
    preflight_started = time.perf_counter()
    if np.any(tape.face_indices >= len(mesh.faces)):
        raise ValueError("event tape face index is outside the mesh")
    receiver_terminals = tape.terminal_kind_codes == TAPE_TERMINAL_RECEIVER
    receiver_indices = tape.terminal_receiver_indices[receiver_terminals]
    if np.any(receiver_indices >= len(receiver_frames)):
        raise ValueError("event tape receiver index is outside the frame table")
    receiver_primary_slots = np.flatnonzero(receiver_terminals)
    for receiver_index, frame in enumerate(receiver_frames):
        receiver_slots = receiver_primary_slots[
            receiver_indices == receiver_index
        ]
        if len(receiver_slots) and (
            np.any(tape.terminal_rows[receiver_slots] >= frame.rows)
            or np.any(
                tape.terminal_columns[receiver_slots] >= frame.columns
            )
        ):
            raise ValueError("event tape receiver cell is outside the grid")
        if frame.receiver.receiver_id not in receiver_grids:
            raise ValueError("event tape receiver grid is unavailable")
    wavefront_summary["reducer_preflight_sec"] += (
        time.perf_counter() - preflight_started
    )
    path_quota = _WavefrontStoredPathQuota.from_paths(
        stored_paths,
        config.max_stored_paths,
    )
    path_storage_enabled = config.store_ray_paths and config.max_stored_paths > 0
    path_payload_required = path_storage_enabled and _stored_path_payload_required(
        stored_paths,
        config.max_stored_paths,
    )
    if path_payload_required and tape.path_payload != TAPE_PATH_PAYLOAD_FULL:
        raise ValueError("path-enabled reduction requires full path payload")
    receiver_hit_count = 0
    surface_hit_count = 0
    terminated_ray_count = 0
    hydrate_sec = 0.0
    replay_started = time.perf_counter()
    for primary_slot in range(len(tape)):
        terminal_code = int(tape.terminal_kind_codes[primary_slot])
        if terminal_code == TAPE_TERMINAL_RECEIVER:
            terminal_kind = "receiver"
        elif terminal_code == TAPE_TERMINAL_ESCAPED:
            terminal_kind = "escaped"
        elif terminal_code == TAPE_TERMINAL_BLOCKED:
            terminal_kind = "blocked"
        else:
            raise ValueError("event tape contains an unknown terminal code")
        store_path = path_storage_enabled and path_quota.can_store(terminal_kind)
        if path_storage_enabled:
            summary_key = (
                "path_materialized_count"
                if store_path
                else "path_materialization_skipped_count"
            )
            wavefront_summary[summary_key] += 1

        previous_surface_contribution: Optional[Dict] = None
        previous_lobe: Optional[str] = None
        terminal_depth = int(tape.terminal_depths[primary_slot])
        reflection_summary["max_observed_depth"] = max(
            reflection_summary["max_observed_depth"],
            terminal_depth,
        )
        start, end = tape.primary_event_bounds(primary_slot)
        surface_hit_count += end - start
        for event_index in range(start, end):
            depth = event_index - start
            face_index = int(tape.face_indices[event_index])
            incoming_power = float(tape.incoming_power_lumen[event_index])
            reflected_power = float(tape.reflected_power_lumen[event_index])
            resolved_optical = resolved_optical_by_face[face_index]
            surface_contribution = (
                _surface_contribution_for_face(
                    contribution_summary,
                    mesh,
                    face_index,
                    face_contribution_cache,
                )
                if detailed_contributions
                else None
            )
            if depth == 0:
                reflection_summary["primary_surface_hit_count"] += 1
            reflection_summary["surface_hit_count"] += 1
            if detailed_contributions:
                assert surface_contribution is not None
                _record_surface_hit_contribution(
                    contribution_summary,
                    surface_contribution,
                    depth,
                    incoming_power,
                    reflected_power,
                )
            _record_optical_summary(
                optical_summary,
                resolved_optical.profile,
                resolved_optical.source,
                incoming_power,
                reflected_power,
            )
            status_flags = int(tape.status_flags[event_index])
            _record_reflection_status_flags(reflection_summary, status_flags)
            if not (status_flags & TAPE_STATUS_EMITTED):
                if depth > 0:
                    assert previous_lobe is not None
                    _record_reflection_outcome(
                        reflection_summary,
                        previous_lobe,
                        "blocked",
                        depth,
                    )
                    _record_surface_reflection_outcome(
                        contribution_summary,
                        previous_surface_contribution,
                        previous_lobe,
                        "blocked",
                        incoming_power,
                        depth,
                    )
                    if detailed_contributions:
                        assert surface_contribution is not None
                        _record_secondary_blocker_contribution(
                            contribution_summary,
                            surface_contribution,
                            previous_lobe,
                            incoming_power,
                            depth,
                        )
                break

            emitted_power = float(tape.emitted_power_lumen[event_index])
            emitted_lobe = _tape_lobe_name(int(tape.lobe_codes[event_index]))
            next_depth = depth + 1
            if depth > 0:
                assert previous_lobe is not None
                _record_reflection_outcome(
                    reflection_summary,
                    previous_lobe,
                    "continued",
                    depth,
                )
                _record_surface_reflection_outcome(
                    contribution_summary,
                    previous_surface_contribution,
                    previous_lobe,
                    "continued",
                    incoming_power,
                    depth,
                )
            _record_reflection_emission_lobe(
                reflection_summary,
                emitted_lobe,
                emitted_power,
                next_depth,
            )
            _record_surface_reflection_emission(
                contribution_summary,
                surface_contribution,
                emitted_lobe,
                emitted_power,
                next_depth,
            )
            previous_surface_contribution = surface_contribution
            previous_lobe = emitted_lobe

        terminal_receiver: Optional[ReceiverHitCandidate] = None
        if terminal_code == TAPE_TERMINAL_RECEIVER:
            receiver_index = int(tape.terminal_receiver_indices[primary_slot])
            if receiver_index < 0 or receiver_index >= len(receiver_frames):
                raise ValueError("event tape receiver index is outside the frame table")
            receiver_frame = receiver_frames[receiver_index]
            receiver_id = receiver_frame.receiver.receiver_id
            if tape.path_payload == TAPE_PATH_PAYLOAD_FULL:
                terminal_point = (
                    float(tape.terminal_points[primary_slot, 0]),
                    float(tape.terminal_points[primary_slot, 1]),
                    float(tape.terminal_points[primary_slot, 2]),
                )
                terminal_normal = (
                    float(tape.terminal_normals[primary_slot, 0]),
                    float(tape.terminal_normals[primary_slot, 1]),
                    float(tape.terminal_normals[primary_slot, 2]),
                )
                terminal_distance = float(
                    tape.terminal_distances_mm[primary_slot]
                )
            else:
                terminal_point = (0.0, 0.0, 0.0)
                terminal_normal = receiver_frame.normal
                terminal_distance = 0.0
            terminal_receiver = ReceiverHitCandidate(
                grid=receiver_grids[receiver_id],
                row=int(tape.terminal_rows[primary_slot]),
                column=int(tape.terminal_columns[primary_slot]),
                received_power_lumen=float(
                    tape.terminal_received_power_lumen[primary_slot]
                ),
                point=terminal_point,
                normal=terminal_normal,
                distance_mm=terminal_distance,
                incoming_power_lumen=float(
                    tape.terminal_incoming_power_lumen[primary_slot]
                ),
                receiver_id=receiver_id,
                depth=terminal_depth,
                ray_kind=_tape_ray_kind_name(
                    int(tape.terminal_ray_kind_codes[primary_slot])
                ),
            )
            _record_receiver_hit(terminal_receiver)
            receiver_hit_count += 1
            if terminal_depth == 0:
                reflection_summary["direct_receiver_hit_count"] += 1
                reflection_summary["direct_receiver_flux_lumen"] += (
                    terminal_receiver.received_power_lumen
                )
                _record_direct_receiver_contribution(
                    contribution_summary,
                    terminal_receiver,
                )
            else:
                assert previous_lobe is not None
                _record_reflection_outcome(
                    reflection_summary,
                    previous_lobe,
                    "receiver",
                    terminal_depth,
                    terminal_receiver.received_power_lumen,
                )
                _record_reflected_receiver_contribution(
                    contribution_summary,
                    terminal_receiver,
                    previous_lobe,
                    terminal_depth,
                )
                _record_surface_reflection_outcome(
                    contribution_summary,
                    previous_surface_contribution,
                    previous_lobe,
                    "receiver",
                    float(tape.terminal_current_power_lumen[primary_slot]),
                    terminal_depth,
                    received_flux_lumen=terminal_receiver.received_power_lumen,
                )
        elif terminal_code == TAPE_TERMINAL_ESCAPED:
            terminated_ray_count += 1
            if terminal_depth > 0:
                assert previous_lobe is not None
                _record_reflection_outcome(
                    reflection_summary,
                    previous_lobe,
                    "escaped",
                    terminal_depth,
                )
                _record_surface_reflection_outcome(
                    contribution_summary,
                    previous_surface_contribution,
                    previous_lobe,
                    "escaped",
                    float(tape.terminal_current_power_lumen[primary_slot]),
                    terminal_depth,
                )
        else:
            terminated_ray_count += 1

        if store_path:
            hydrate_started = time.perf_counter()
            path_events = _materialize_stored_path_from_tape(
                tape,
                primary_slot,
                mesh,
                resolved_optical_by_face,
                terminal_receiver,
            )
            hydrate_sec += time.perf_counter() - hydrate_started
            path_quota.store(path_events, terminal_kind)
    replay_elapsed = time.perf_counter() - replay_started
    wavefront_summary["reducer_hydrate_sec"] += hydrate_sec
    wavefront_summary["reducer_replay_sec"] += max(0.0, replay_elapsed - hydrate_sec)
    wavefront_summary["reducer_logical_event_count"] += tape.event_count
    return receiver_hit_count, surface_hit_count, terminated_ray_count


_ORDERED_REDUCER_LOBES = ("specular", "lambertian", "gaussian", "bsdf")
_ORDERED_REFLECTION_COUNT_FIELDS = (
    "max_observed_depth",
    "surface_hit_count",
    "primary_surface_hit_count",
    "reflection_attempt_count",
    "reflection_emitted_count",
    "reflection_receiver_hit_count",
    "reflection_blocked_count",
    "reflection_continued_count",
    "reflection_escaped_count",
    "reflection_below_energy_count",
    "reflection_disabled_count",
    "depth_limit_count",
    "roulette_terminated_count",
    "roulette_survived_count",
    "direct_receiver_hit_count",
)
_ORDERED_REFLECTION_DEPTH_COUNT_FIELDS = (
    "emitted_count",
    "receiver_hit_count",
    "blocked_count",
    "continued_count",
    "escaped_count",
)
_ORDERED_CONTRIBUTION_DEPTH_COUNT_FIELDS = (
    "surface_hit_count",
    "reflection_emitted_count",
    "receiver_hit_count",
    "blocked_count",
    "continued_count",
    "escaped_count",
    "secondary_block_count",
)
_ORDERED_CONTRIBUTION_DEPTH_FLUX_FIELDS = (
    "surface_incident_flux_lumen",
    "reflection_emitted_flux_lumen",
    "receiver_flux_lumen",
    "blocked_flux_lumen",
    "continued_flux_lumen",
    "escaped_flux_lumen",
    "secondary_blocked_flux_lumen",
)


def _readonly_native_array(values: np.ndarray) -> np.ndarray:
    values.setflags(write=False)
    return values


def _prepare_ordered_reducer_bindings(
    resolved_optical_by_face: List,
    receiver_frames: List[ReceiverFrame],
    reducer_stats: _WavefrontReducerStats,
) -> _OrderedReducerBindings:
    if reducer_stats.bindings is not None:
        return reducer_stats.bindings

    resolved_entries = (
        resolved_optical_by_face.palette if isinstance(resolved_optical_by_face, ResolvedOpticalFaces)
        else resolved_optical_by_face
    )
    face_profile_slots = np.empty(
        len(resolved_entries),
        dtype=np.int32,
    )
    profile_resolved_by_slot: List = []
    profile_slot_by_id: Dict[str, int] = {}
    for face_index, resolved in enumerate(resolved_entries):
        profile_id = resolved.profile.profile_id
        profile_slot = profile_slot_by_id.get(profile_id)
        if profile_slot is None:
            profile_slot = len(profile_resolved_by_slot)
            profile_slot_by_id[profile_id] = profile_slot
            profile_resolved_by_slot.append(resolved)
        face_profile_slots[face_index] = profile_slot
    if isinstance(resolved_optical_by_face, ResolvedOpticalFaces):
        face_profile_slots = face_profile_slots[resolved_optical_by_face.palette_slots]
    profile_unassigned = np.asarray(
        [
            resolved.profile.profile_id == UNASSIGNED_PROFILE_ID
            for resolved in profile_resolved_by_slot
        ],
        dtype=np.bool_,
    )

    receiver_columns = np.asarray(
        [frame.columns for frame in receiver_frames],
        dtype=np.int32,
    )
    grid_offsets = np.empty(len(receiver_frames) + 1, dtype=np.int64)
    grid_offsets[0] = 0
    for receiver_index, frame in enumerate(receiver_frames):
        grid_offsets[receiver_index + 1] = (
            grid_offsets[receiver_index]
            + int(frame.rows) * int(frame.columns)
        )

    bindings = _OrderedReducerBindings(
        face_profile_slots=_readonly_native_array(face_profile_slots),
        profile_unassigned=_readonly_native_array(profile_unassigned),
        profile_resolved_by_slot=profile_resolved_by_slot,
        profile_slot_by_id=profile_slot_by_id,
        receiver_columns=_readonly_native_array(receiver_columns),
        grid_offsets=_readonly_native_array(grid_offsets),
    )
    reducer_stats.bindings = bindings
    return bindings


def _prepare_ordered_summary_batch(
    tape: PrimaryMajorEventTape,
    config: RayTraceConfig,
    bindings: _OrderedReducerBindings,
) -> native_ordered_reducer.OrderedSummaryBatch:
    received_power_squared = np.zeros(len(tape), dtype=np.float64)
    receiver_slots = np.flatnonzero(
        tape.terminal_kind_codes == TAPE_TERMINAL_RECEIVER
    )
    # CPython's scalar power operation is part of the exact legacy grid
    # contract. Numba x*x/x**2 can differ by one ULP on some operands.
    received_power_squared[receiver_slots] = native_ordered_reducer.exact_packet_squares(
        tape.terminal_received_power_lumen[receiver_slots],
    )
    received_power_squared.setflags(write=False)
    return native_ordered_reducer.OrderedSummaryBatch(
        offsets=tape.offsets,
        face_indices=tape.face_indices,
        incoming_power_lumen=tape.incoming_power_lumen,
        reflected_power_lumen=tape.reflected_power_lumen,
        emitted_power_lumen=tape.emitted_power_lumen,
        status_flags=tape.status_flags,
        lobe_codes=tape.lobe_codes,
        terminal_kind_codes=tape.terminal_kind_codes,
        terminal_depths=tape.terminal_depths,
        terminal_current_power_lumen=tape.terminal_current_power_lumen,
        terminal_receiver_indices=tape.terminal_receiver_indices,
        terminal_rows=tape.terminal_rows,
        terminal_columns=tape.terminal_columns,
        terminal_received_power_lumen=tape.terminal_received_power_lumen,
        terminal_received_power_squared_lumen2=received_power_squared,
        face_profile_slots=bindings.face_profile_slots,
        profile_unassigned=bindings.profile_unassigned,
        receiver_columns=bindings.receiver_columns,
        grid_offsets=bindings.grid_offsets,
        max_depth=config.max_depth,
    )


def _prepare_ordered_summary_accumulator(
    batch: native_ordered_reducer.OrderedSummaryBatch | _OrderedSummaryLayout,
    bindings: _OrderedReducerBindings,
    receiver_frames: List[ReceiverFrame],
    receiver_grids: Dict[str, ReceiverGrid],
    optical_summary: Dict,
    reflection_summary: Dict,
    contribution_summary: RayTraceContributionSummary,
) -> native_ordered_reducer.OrderedSummaryAccumulator:
    profile_count = batch.profile_count
    receiver_count = batch.receiver_count
    depth_count = batch.depth_count

    optical_counts = np.asarray(
        [
            optical_summary["surface_hit_count"],
            optical_summary["unassigned_surface_hit_count"],
        ],
        dtype=np.int64,
    )
    profile_hit_counts = np.zeros(profile_count, dtype=np.int64)
    profile_incoming_flux = np.zeros(profile_count, dtype=np.float64)
    profile_reflected_flux = np.zeros(profile_count, dtype=np.float64)
    profile_seen = np.zeros(profile_count, dtype=np.bool_)
    for profile_id, entry in optical_summary["profile_hits"].items():
        profile_slot = bindings.profile_slot_by_id.get(profile_id)
        if profile_slot is None:
            raise ValueError("optical summary contains an unknown profile")
        profile_seen[profile_slot] = True
        profile_hit_counts[profile_slot] = entry["hit_count"]
        profile_incoming_flux[profile_slot] = entry["incoming_flux_lumen"]
        profile_reflected_flux[profile_slot] = entry[
            "potential_reflected_flux_lumen"
        ]

    reflection_counts = np.asarray(
        [reflection_summary[field_name] for field_name in _ORDERED_REFLECTION_COUNT_FIELDS],
        dtype=np.int64,
    )
    reflection_flux = np.asarray(
        [
            reflection_summary["direct_receiver_flux_lumen"],
            reflection_summary["reflected_receiver_flux_lumen"],
        ],
        dtype=np.float64,
    )
    reflection_lobe_counts = np.zeros(
        (native_ordered_reducer.LOBE_COUNT, native_ordered_reducer.OUTCOME_SIZE),
        dtype=np.int64,
    )
    reflection_lobe_flux = np.zeros(
        (native_ordered_reducer.LOBE_COUNT, 2),
        dtype=np.float64,
    )
    for lobe_index, lobe in enumerate(_ORDERED_REDUCER_LOBES):
        entry = reflection_summary["lobes"][lobe]
        reflection_lobe_counts[lobe_index] = (
            entry["emitted_count"],
            entry["receiver_hit_count"],
            entry["blocked_count"],
            entry["continued_count"],
            entry["escaped_count"],
        )
        reflection_lobe_flux[lobe_index] = (
            entry["emitted_flux_lumen"],
            entry["receiver_flux_lumen"],
        )
    reflection_depth_counts = np.zeros(
        (depth_count, native_ordered_reducer.REF_DEPTH_SIZE),
        dtype=np.int64,
    )
    reflection_depth_flux = np.zeros((depth_count, 2), dtype=np.float64)
    reflection_depth_seen = np.zeros(depth_count, dtype=np.bool_)
    for depth_key, entry in reflection_summary["depths"].items():
        depth = int(depth_key)
        if depth < 0 or depth >= depth_count:
            raise ValueError("reflection summary depth is outside the reducer table")
        reflection_depth_seen[depth] = True
        reflection_depth_counts[depth] = tuple(
            entry[field_name]
            for field_name in _ORDERED_REFLECTION_DEPTH_COUNT_FIELDS
        )
        reflection_depth_flux[depth] = (
            entry["emitted_flux_lumen"],
            entry["receiver_flux_lumen"],
        )

    contribution_receiver_counts = np.asarray(
        [
            contribution_summary.direct_receiver_hit_count,
            contribution_summary.reflected_receiver_hit_count,
        ],
        dtype=np.int64,
    )
    contribution_receiver_flux = np.asarray(
        [
            contribution_summary.direct_receiver_flux_lumen,
            contribution_summary.reflected_receiver_flux_lumen,
        ],
        dtype=np.float64,
    )
    contribution_lobe_counts = np.zeros(
        (native_ordered_reducer.LOBE_COUNT, native_ordered_reducer.OUTCOME_SIZE),
        dtype=np.int64,
    )
    contribution_lobe_flux = np.zeros(
        (native_ordered_reducer.LOBE_COUNT, native_ordered_reducer.OUTCOME_SIZE),
        dtype=np.float64,
    )
    for lobe_index, lobe in enumerate(_ORDERED_REDUCER_LOBES):
        entry = contribution_summary.lobes[lobe]
        contribution_lobe_counts[lobe_index] = (
            entry["emitted_count"],
            entry["receiver_hit_count"],
            entry["blocked_count"],
            entry["continued_count"],
            entry["escaped_count"],
        )
        contribution_lobe_flux[lobe_index] = (
            entry["emitted_flux_lumen"],
            entry["receiver_flux_lumen"],
            entry["blocked_flux_lumen"],
            entry["continued_flux_lumen"],
            entry["escaped_flux_lumen"],
        )
    contribution_depth_counts = np.zeros(
        (depth_count, native_ordered_reducer.CONTRIBUTION_DEPTH_SIZE),
        dtype=np.int64,
    )
    contribution_depth_flux = np.zeros(
        (depth_count, native_ordered_reducer.CONTRIBUTION_DEPTH_SIZE),
        dtype=np.float64,
    )
    contribution_depth_seen = np.zeros(depth_count, dtype=np.bool_)
    for depth_key, entry in contribution_summary.depths.items():
        depth = int(depth_key)
        if depth < 0 or depth >= depth_count:
            raise ValueError("contribution depth is outside the reducer table")
        contribution_depth_seen[depth] = True
        contribution_depth_counts[depth] = tuple(
            entry[field_name]
            for field_name in _ORDERED_CONTRIBUTION_DEPTH_COUNT_FIELDS
        )
        contribution_depth_flux[depth] = tuple(
            entry[field_name]
            for field_name in _ORDERED_CONTRIBUTION_DEPTH_FLUX_FIELDS
        )

    receiver_counts = np.zeros(
        (receiver_count, native_ordered_reducer.RECEIVER_FIELD_SIZE),
        dtype=np.int64,
    )
    receiver_flux = np.zeros(
        (receiver_count, native_ordered_reducer.RECEIVER_FIELD_SIZE),
        dtype=np.float64,
    )
    receiver_depth_counts = np.zeros(
        (receiver_count, depth_count),
        dtype=np.int64,
    )
    receiver_depth_flux = np.zeros(
        (receiver_count, depth_count),
        dtype=np.float64,
    )
    receiver_depth_seen = np.zeros(
        (receiver_count, depth_count),
        dtype=np.bool_,
    )
    grid_flux = np.zeros(batch.grid_cell_count, dtype=np.float64)
    grid_flux_squared = np.zeros(batch.grid_cell_count, dtype=np.float64)
    grid_hit_counts = np.zeros(receiver_count, dtype=np.int64)
    grid_flux_squared_totals = np.zeros(receiver_count, dtype=np.float64)
    for receiver_index, frame in enumerate(receiver_frames):
        receiver_id = frame.receiver.receiver_id
        receiver_entry = contribution_summary.receivers.get(receiver_id)
        if receiver_entry is None:
            raise ValueError("contribution summary receiver is unavailable")
        receiver_counts[receiver_index] = (
            receiver_entry["direct"]["hit_count"],
            receiver_entry["reflected"]["hit_count"],
            receiver_entry["total"]["hit_count"],
            receiver_entry["lobes"]["specular"]["hit_count"],
            receiver_entry["lobes"]["lambertian"]["hit_count"],
            receiver_entry["lobes"]["gaussian"]["hit_count"],
            receiver_entry["lobes"]["bsdf"]["hit_count"],
        )
        receiver_flux[receiver_index] = (
            receiver_entry["direct"]["flux_lumen"],
            receiver_entry["reflected"]["flux_lumen"],
            receiver_entry["total"]["flux_lumen"],
            receiver_entry["lobes"]["specular"]["flux_lumen"],
            receiver_entry["lobes"]["lambertian"]["flux_lumen"],
            receiver_entry["lobes"]["gaussian"]["flux_lumen"],
            receiver_entry["lobes"]["bsdf"]["flux_lumen"],
        )
        for depth_key, depth_entry in receiver_entry["depths"].items():
            depth = int(depth_key)
            if depth < 0 or depth >= depth_count:
                raise ValueError("receiver depth is outside the reducer table")
            receiver_depth_seen[receiver_index, depth] = True
            receiver_depth_counts[receiver_index, depth] = depth_entry[
                "hit_count"
            ]
            receiver_depth_flux[receiver_index, depth] = depth_entry[
                "flux_lumen"
            ]

        grid = receiver_grids.get(receiver_id)
        if grid is None or grid.resolution != (frame.columns, frame.rows):
            raise ValueError("receiver grid does not match the reducer binding")
        grid_start = int(bindings.grid_offsets[receiver_index])
        grid_end = int(bindings.grid_offsets[receiver_index + 1])
        grid_flux[grid_start:grid_end] = np.asarray(
            grid.flux_lumen,
            dtype=np.float64,
        ).reshape(-1)
        grid_flux_squared[grid_start:grid_end] = np.asarray(
            grid.flux_squared_lumen2_grid,
            dtype=np.float64,
        ).reshape(-1)
        grid_hit_counts[receiver_index] = grid.hit_count
        grid_flux_squared_totals[receiver_index] = grid.flux_squared_lumen2

    return native_ordered_reducer.OrderedSummaryAccumulator(
        optical_counts=optical_counts,
        profile_hit_counts=profile_hit_counts,
        profile_incoming_flux_lumen=profile_incoming_flux,
        profile_reflected_flux_lumen=profile_reflected_flux,
        profile_seen=profile_seen,
        reflection_counts=reflection_counts,
        reflection_flux_lumen=reflection_flux,
        reflection_lobe_counts=reflection_lobe_counts,
        reflection_lobe_flux_lumen=reflection_lobe_flux,
        reflection_depth_counts=reflection_depth_counts,
        reflection_depth_flux_lumen=reflection_depth_flux,
        reflection_depth_seen=reflection_depth_seen,
        contribution_receiver_counts=contribution_receiver_counts,
        contribution_receiver_flux_lumen=contribution_receiver_flux,
        contribution_lobe_counts=contribution_lobe_counts,
        contribution_lobe_flux_lumen=contribution_lobe_flux,
        contribution_depth_counts=contribution_depth_counts,
        contribution_depth_flux_lumen=contribution_depth_flux,
        contribution_depth_seen=contribution_depth_seen,
        receiver_counts=receiver_counts,
        receiver_flux_lumen=receiver_flux,
        receiver_depth_counts=receiver_depth_counts,
        receiver_depth_flux_lumen=receiver_depth_flux,
        receiver_depth_seen=receiver_depth_seen,
        grid_flux_lumen=grid_flux,
        grid_flux_squared_lumen2=grid_flux_squared,
        grid_hit_counts=grid_hit_counts,
        grid_flux_squared_totals_lumen2=grid_flux_squared_totals,
    )


@dataclass(slots=True)
class _NativeOrderedReducerCommit:
    optical_summary: Dict
    reflection_summary: Dict
    contribution_summary: RayTraceContributionSummary
    receiver_grids: Dict[str, ReceiverGrid]
    stored_paths: List[List[RayHit]]
    receiver_hit_count: int
    surface_hit_count: int
    terminated_ray_count: int
    path_materialized_count: int
    path_materialization_skipped_count: int
    path_sec: float


def _stage_ordered_summary_result(
    result: native_ordered_reducer.OrderedSummaryResult,
    tape: Optional[PrimaryMajorEventTape],
    mesh: TriangleMesh,
    config: RayTraceConfig,
    receiver_frames: List[ReceiverFrame],
    receiver_grids: Dict[str, ReceiverGrid],
    optical_summary: Dict,
    reflection_summary: Dict,
    contribution_summary: RayTraceContributionSummary,
    resolved_optical_by_face: List,
    bindings: _OrderedReducerBindings,
    stored_paths: List[List[RayHit]],
    *,
    stage_paths: bool = True,
) -> _NativeOrderedReducerCommit:
    state = result.state
    if tape is None:
        if stage_paths:
            raise ValueError("path staging requires an ordered event tape")
    else:
        if result.surface_hit_count != tape.event_count:
            raise ValueError("native reducer surface count does not match the tape")
        if (
            result.receiver_hit_count < 0
            or result.terminated_ray_count < 0
            or result.receiver_hit_count + result.terminated_ray_count != len(tape)
        ):
            raise ValueError("native reducer terminal counts do not match the tape")

    staged_profile_hits = {
        profile_id: dict(entry)
        for profile_id, entry in optical_summary["profile_hits"].items()
    }
    for profile_slot_value, face_index_value in zip(
        result.profile_first_touch_slots,
        result.profile_first_touch_faces,
    ):
        profile_slot = int(profile_slot_value)
        face_index = int(face_index_value)
        resolved = resolved_optical_by_face[face_index]
        profile = resolved.profile
        if bindings.profile_slot_by_id.get(profile.profile_id) != profile_slot:
            raise ValueError("native reducer profile touch violates bindings")
        if profile.profile_id in staged_profile_hits:
            raise ValueError("native reducer repeated an existing profile touch")
        staged_profile_hits[profile.profile_id] = {
            "profile_id": profile.profile_id,
            "source": resolved.source,
            "hit_count": 0,
            "reflectance": profile.reflectance,
            "specular_ratio": profile.specular_ratio,
            "diffuse_ratio": profile.diffuse_ratio,
            "scatter_model": profile.scatter_model,
            "incoming_flux_lumen": 0.0,
            "potential_reflected_flux_lumen": 0.0,
        }
    for profile_slot, resolved in enumerate(bindings.profile_resolved_by_slot):
        if not bool(state.profile_seen[profile_slot]):
            continue
        profile_id = resolved.profile.profile_id
        entry = staged_profile_hits.get(profile_id)
        if entry is None:
            raise ValueError("native reducer omitted a touched optical profile")
        entry["hit_count"] = int(state.profile_hit_counts[profile_slot])
        entry["incoming_flux_lumen"] = float(
            state.profile_incoming_flux_lumen[profile_slot]
        )
        entry["potential_reflected_flux_lumen"] = float(
            state.profile_reflected_flux_lumen[profile_slot]
        )
        _update_bsdf_optical_metadata(entry, resolved.profile)
    staged_optical_summary = {
        "surface_hit_count": int(
            state.optical_counts[
                native_ordered_reducer.OPTICAL_SURFACE_HIT_COUNT
            ]
        ),
        "unassigned_surface_hit_count": int(
            state.optical_counts[
                native_ordered_reducer.OPTICAL_UNASSIGNED_SURFACE_HIT_COUNT
            ]
        ),
        "profile_hits": staged_profile_hits,
    }

    staged_reflection_summary = copy.deepcopy(reflection_summary)
    for depth_value in result.reflection_depth_first_touch:
        _reflection_depth_summary(staged_reflection_summary, int(depth_value))
    for index, field_name in enumerate(_ORDERED_REFLECTION_COUNT_FIELDS):
        staged_reflection_summary[field_name] = int(state.reflection_counts[index])
    staged_reflection_summary["direct_receiver_flux_lumen"] = float(
        state.reflection_flux_lumen[
            native_ordered_reducer.REF_DIRECT_RECEIVER_FLUX
        ]
    )
    staged_reflection_summary["reflected_receiver_flux_lumen"] = float(
        state.reflection_flux_lumen[
            native_ordered_reducer.REF_REFLECTED_RECEIVER_FLUX
        ]
    )
    for lobe_index, lobe in enumerate(_ORDERED_REDUCER_LOBES):
        entry = staged_reflection_summary["lobes"][lobe]
        entry["emitted_count"] = int(
            state.reflection_lobe_counts[
                lobe_index, native_ordered_reducer.OUTCOME_EMITTED
            ]
        )
        entry["receiver_hit_count"] = int(
            state.reflection_lobe_counts[
                lobe_index, native_ordered_reducer.OUTCOME_RECEIVER
            ]
        )
        entry["blocked_count"] = int(
            state.reflection_lobe_counts[
                lobe_index, native_ordered_reducer.OUTCOME_BLOCKED
            ]
        )
        entry["continued_count"] = int(
            state.reflection_lobe_counts[
                lobe_index, native_ordered_reducer.OUTCOME_CONTINUED
            ]
        )
        entry["escaped_count"] = int(
            state.reflection_lobe_counts[
                lobe_index, native_ordered_reducer.OUTCOME_ESCAPED
            ]
        )
        entry["emitted_flux_lumen"] = float(
            state.reflection_lobe_flux_lumen[lobe_index, 0]
        )
        entry["receiver_flux_lumen"] = float(
            state.reflection_lobe_flux_lumen[lobe_index, 1]
        )
    for depth, seen in enumerate(state.reflection_depth_seen):
        if not bool(seen):
            continue
        entry = staged_reflection_summary["depths"].get(str(depth))
        if entry is None:
            raise ValueError("native reducer omitted a reflection depth touch")
        for index, field_name in enumerate(
            _ORDERED_REFLECTION_DEPTH_COUNT_FIELDS
        ):
            entry[field_name] = int(state.reflection_depth_counts[depth, index])
        entry["emitted_flux_lumen"] = float(
            state.reflection_depth_flux_lumen[depth, 0]
        )
        entry["receiver_flux_lumen"] = float(
            state.reflection_depth_flux_lumen[depth, 1]
        )

    staged_contribution_summary = copy.deepcopy(contribution_summary)
    for depth_value in result.contribution_depth_first_touch:
        _depth_contribution(
            staged_contribution_summary.depths,
            int(depth_value),
        )
    for receiver_index_value, depth_value in zip(
        result.receiver_depth_first_touch_receivers,
        result.receiver_depth_first_touch_depths,
    ):
        receiver_index = int(receiver_index_value)
        depth = int(depth_value)
        receiver_id = receiver_frames[receiver_index].receiver.receiver_id
        _receiver_depth_contribution(
            staged_contribution_summary.receivers[receiver_id]["depths"],
            depth,
        )
    staged_contribution_summary.direct_receiver_hit_count = int(
        state.contribution_receiver_counts[
            native_ordered_reducer.CONTRIBUTION_DIRECT_RECEIVER
        ]
    )
    staged_contribution_summary.direct_receiver_flux_lumen = float(
        state.contribution_receiver_flux_lumen[
            native_ordered_reducer.CONTRIBUTION_DIRECT_RECEIVER
        ]
    )
    staged_contribution_summary.reflected_receiver_hit_count = int(
        state.contribution_receiver_counts[
            native_ordered_reducer.CONTRIBUTION_REFLECTED_RECEIVER
        ]
    )
    staged_contribution_summary.reflected_receiver_flux_lumen = float(
        state.contribution_receiver_flux_lumen[
            native_ordered_reducer.CONTRIBUTION_REFLECTED_RECEIVER
        ]
    )
    for lobe_index, lobe in enumerate(_ORDERED_REDUCER_LOBES):
        entry = staged_contribution_summary.lobes[lobe]
        entry["emitted_count"] = int(
            state.contribution_lobe_counts[
                lobe_index, native_ordered_reducer.OUTCOME_EMITTED
            ]
        )
        entry["receiver_hit_count"] = int(
            state.contribution_lobe_counts[
                lobe_index, native_ordered_reducer.OUTCOME_RECEIVER
            ]
        )
        entry["blocked_count"] = int(
            state.contribution_lobe_counts[
                lobe_index, native_ordered_reducer.OUTCOME_BLOCKED
            ]
        )
        entry["continued_count"] = int(
            state.contribution_lobe_counts[
                lobe_index, native_ordered_reducer.OUTCOME_CONTINUED
            ]
        )
        entry["escaped_count"] = int(
            state.contribution_lobe_counts[
                lobe_index, native_ordered_reducer.OUTCOME_ESCAPED
            ]
        )
        entry["emitted_flux_lumen"] = float(
            state.contribution_lobe_flux_lumen[
                lobe_index, native_ordered_reducer.OUTCOME_EMITTED
            ]
        )
        entry["receiver_flux_lumen"] = float(
            state.contribution_lobe_flux_lumen[
                lobe_index, native_ordered_reducer.OUTCOME_RECEIVER
            ]
        )
        entry["blocked_flux_lumen"] = float(
            state.contribution_lobe_flux_lumen[
                lobe_index, native_ordered_reducer.OUTCOME_BLOCKED
            ]
        )
        entry["continued_flux_lumen"] = float(
            state.contribution_lobe_flux_lumen[
                lobe_index, native_ordered_reducer.OUTCOME_CONTINUED
            ]
        )
        entry["escaped_flux_lumen"] = float(
            state.contribution_lobe_flux_lumen[
                lobe_index, native_ordered_reducer.OUTCOME_ESCAPED
            ]
        )
    for depth, seen in enumerate(state.contribution_depth_seen):
        if not bool(seen):
            continue
        entry = staged_contribution_summary.depths.get(str(depth))
        if entry is None:
            raise ValueError("native reducer omitted a contribution depth touch")
        for index, field_name in enumerate(
            _ORDERED_CONTRIBUTION_DEPTH_COUNT_FIELDS
        ):
            entry[field_name] = int(
                state.contribution_depth_counts[depth, index]
            )
        for index, field_name in enumerate(
            _ORDERED_CONTRIBUTION_DEPTH_FLUX_FIELDS
        ):
            entry[field_name] = float(
                state.contribution_depth_flux_lumen[depth, index]
            )

    staged_receiver_grids: Dict[str, ReceiverGrid] = {}
    for receiver_index, frame in enumerate(receiver_frames):
        receiver_id = frame.receiver.receiver_id
        receiver_entry = staged_contribution_summary.receivers[receiver_id]
        receiver_fields = (
            receiver_entry["direct"],
            receiver_entry["reflected"],
            receiver_entry["total"],
            receiver_entry["lobes"]["specular"],
            receiver_entry["lobes"]["lambertian"],
            receiver_entry["lobes"]["gaussian"],
            receiver_entry["lobes"]["bsdf"],
        )
        for field_index, entry in enumerate(receiver_fields):
            entry["hit_count"] = int(
                state.receiver_counts[receiver_index, field_index]
            )
            entry["flux_lumen"] = float(
                state.receiver_flux_lumen[receiver_index, field_index]
            )
        for depth, seen in enumerate(state.receiver_depth_seen[receiver_index]):
            if not bool(seen):
                continue
            depth_entry = receiver_entry["depths"].get(str(depth))
            if depth_entry is None:
                raise ValueError("native reducer omitted a receiver depth touch")
            depth_entry["hit_count"] = int(
                state.receiver_depth_counts[receiver_index, depth]
            )
            depth_entry["flux_lumen"] = float(
                state.receiver_depth_flux_lumen[receiver_index, depth]
            )

        old_grid = receiver_grids[receiver_id]
        grid_start = int(bindings.grid_offsets[receiver_index])
        grid_end = int(bindings.grid_offsets[receiver_index + 1])
        staged_receiver_grids[receiver_id] = ReceiverGrid(
            receiver_id=receiver_id,
            resolution=old_grid.resolution,
            bin_area_mm2=old_grid.bin_area_mm2,
            flux_lumen=state.grid_flux_lumen[grid_start:grid_end]
            .reshape(frame.rows, frame.columns)
            .tolist(),
            hit_count=int(state.grid_hit_counts[receiver_index]),
            flux_squared_lumen2=float(
                state.grid_flux_squared_totals_lumen2[receiver_index]
            ),
            flux_squared_lumen2_grid=state.grid_flux_squared_lumen2[
                grid_start:grid_end
            ]
            .reshape(frame.rows, frame.columns)
            .tolist(),
        )

    staged_paths = list(stored_paths)
    path_quota = _WavefrontStoredPathQuota.from_paths(
        staged_paths,
        config.max_stored_paths,
    )
    path_storage_enabled = (
        stage_paths
        and config.store_ray_paths
        and config.max_stored_paths > 0
    )
    path_payload_required = path_storage_enabled and _stored_path_payload_required(
        stored_paths,
        config.max_stored_paths,
    )
    if (
        path_payload_required
        and (tape is None or tape.path_payload != TAPE_PATH_PAYLOAD_FULL)
    ):
        raise ValueError("path-enabled native reduction requires full path payload")
    path_materialized_count = 0
    path_skipped_count = (
        len(tape)
        if (
            tape is not None
            and
            path_storage_enabled
            and not path_payload_required
            and tape.path_payload != TAPE_PATH_PAYLOAD_FULL
        )
        else 0
    )
    path_sec = 0.0
    primary_slots_to_visit = (
        range(len(tape))
        if tape is not None
        and stage_paths
        and not (
            path_storage_enabled
            and not path_payload_required
            and tape.path_payload != TAPE_PATH_PAYLOAD_FULL
        )
        else ()
    )
    for primary_slot in primary_slots_to_visit:
        terminal_code = int(tape.terminal_kind_codes[primary_slot])
        terminal_kind = (
            "receiver"
            if terminal_code == TAPE_TERMINAL_RECEIVER
            else "escaped"
            if terminal_code == TAPE_TERMINAL_ESCAPED
            else "blocked"
        )
        store_path = path_storage_enabled and path_quota.can_store(terminal_kind)
        if path_storage_enabled:
            if store_path:
                path_materialized_count += 1
            else:
                path_skipped_count += 1
        if not store_path:
            continue

        path_started = time.perf_counter()
        terminal_receiver: Optional[ReceiverHitCandidate] = None
        if terminal_code == TAPE_TERMINAL_RECEIVER:
            receiver_index = int(tape.terminal_receiver_indices[primary_slot])
            receiver_frame = receiver_frames[receiver_index]
            receiver_id = receiver_frame.receiver.receiver_id
            terminal_receiver = ReceiverHitCandidate(
                grid=staged_receiver_grids[receiver_id],
                row=int(tape.terminal_rows[primary_slot]),
                column=int(tape.terminal_columns[primary_slot]),
                received_power_lumen=float(
                    tape.terminal_received_power_lumen[primary_slot]
                ),
                point=(
                    float(tape.terminal_points[primary_slot, 0]),
                    float(tape.terminal_points[primary_slot, 1]),
                    float(tape.terminal_points[primary_slot, 2]),
                ),
                normal=(
                    float(tape.terminal_normals[primary_slot, 0]),
                    float(tape.terminal_normals[primary_slot, 1]),
                    float(tape.terminal_normals[primary_slot, 2]),
                ),
                distance_mm=float(tape.terminal_distances_mm[primary_slot]),
                incoming_power_lumen=float(
                    tape.terminal_incoming_power_lumen[primary_slot]
                ),
                receiver_id=receiver_id,
                depth=int(tape.terminal_depths[primary_slot]),
                ray_kind=_tape_ray_kind_name(
                    int(tape.terminal_ray_kind_codes[primary_slot])
                ),
            )
        path_events = _materialize_stored_path_from_tape(
            tape,
            primary_slot,
            mesh,
            resolved_optical_by_face,
            terminal_receiver,
        )
        path_quota.store(path_events, terminal_kind)
        path_sec += time.perf_counter() - path_started

    return _NativeOrderedReducerCommit(
        optical_summary=staged_optical_summary,
        reflection_summary=staged_reflection_summary,
        contribution_summary=staged_contribution_summary,
        receiver_grids=staged_receiver_grids,
        stored_paths=staged_paths,
        receiver_hit_count=result.receiver_hit_count,
        surface_hit_count=result.surface_hit_count,
        terminated_ray_count=result.terminated_ray_count,
        path_materialized_count=path_materialized_count,
        path_materialization_skipped_count=path_skipped_count,
        path_sec=path_sec,
    )


@dataclass(slots=True)
class _NativeOrderedPathCommit:
    stored_paths: List[List[RayHit]]
    materialized_count: int
    skipped_count: int
    path_sec: float


def _stage_ordered_paths_only(
    tape: PrimaryMajorEventTape,
    mesh: TriangleMesh,
    config: RayTraceConfig,
    receiver_frames: List[ReceiverFrame],
    receiver_grids: Dict[str, ReceiverGrid],
    resolved_optical_by_face: List,
    stored_paths: List[List[RayHit]],
) -> _NativeOrderedPathCommit:
    """Transactionally stage the bounded path payload for one retained tape."""

    staged_paths = list(stored_paths)
    path_quota = _WavefrontStoredPathQuota.from_paths(
        staged_paths,
        config.max_stored_paths,
    )
    path_storage_enabled = config.store_ray_paths and config.max_stored_paths > 0
    path_payload_required = path_storage_enabled and _stored_path_payload_required(
        stored_paths,
        config.max_stored_paths,
    )
    if path_payload_required and tape.path_payload != TAPE_PATH_PAYLOAD_FULL:
        raise ValueError("path-enabled native reduction requires full path payload")
    materialized_count = 0
    skip_path_scan = (
        not path_storage_enabled
        or (
            not path_payload_required
            and tape.path_payload != TAPE_PATH_PAYLOAD_FULL
        )
    )
    skipped_count = len(tape) if path_storage_enabled and skip_path_scan else 0
    path_sec = 0.0
    primary_slots_to_visit = () if skip_path_scan else range(len(tape))
    for primary_slot in primary_slots_to_visit:
        terminal_code = int(tape.terminal_kind_codes[primary_slot])
        terminal_kind = (
            "receiver"
            if terminal_code == TAPE_TERMINAL_RECEIVER
            else "escaped"
            if terminal_code == TAPE_TERMINAL_ESCAPED
            else "blocked"
        )
        store_path = path_storage_enabled and path_quota.can_store(terminal_kind)
        if path_storage_enabled:
            if store_path:
                materialized_count += 1
            else:
                skipped_count += 1
        if not store_path:
            continue
        path_started = time.perf_counter()
        terminal_receiver: Optional[ReceiverHitCandidate] = None
        if terminal_code == TAPE_TERMINAL_RECEIVER:
            receiver_index = int(tape.terminal_receiver_indices[primary_slot])
            receiver_frame = receiver_frames[receiver_index]
            receiver_id = receiver_frame.receiver.receiver_id
            terminal_receiver = ReceiverHitCandidate(
                grid=receiver_grids[receiver_id],
                row=int(tape.terminal_rows[primary_slot]),
                column=int(tape.terminal_columns[primary_slot]),
                received_power_lumen=float(
                    tape.terminal_received_power_lumen[primary_slot]
                ),
                point=(
                    float(tape.terminal_points[primary_slot, 0]),
                    float(tape.terminal_points[primary_slot, 1]),
                    float(tape.terminal_points[primary_slot, 2]),
                ),
                normal=(
                    float(tape.terminal_normals[primary_slot, 0]),
                    float(tape.terminal_normals[primary_slot, 1]),
                    float(tape.terminal_normals[primary_slot, 2]),
                ),
                distance_mm=float(tape.terminal_distances_mm[primary_slot]),
                incoming_power_lumen=float(
                    tape.terminal_incoming_power_lumen[primary_slot]
                ),
                receiver_id=receiver_id,
                depth=int(tape.terminal_depths[primary_slot]),
                ray_kind=_tape_ray_kind_name(
                    int(tape.terminal_ray_kind_codes[primary_slot])
                ),
            )
        path_events = _materialize_stored_path_from_tape(
            tape,
            primary_slot,
            mesh,
            resolved_optical_by_face,
            terminal_receiver,
        )
        path_quota.store(path_events, terminal_kind)
        path_sec += time.perf_counter() - path_started
    return _NativeOrderedPathCommit(
        stored_paths=staged_paths,
        materialized_count=materialized_count,
        skipped_count=skipped_count,
        path_sec=path_sec,
    )


def _publish_ordered_summary_commit(
    commit: _NativeOrderedReducerCommit,
    receiver_grids: Dict[str, ReceiverGrid],
    optical_summary: Dict,
    reflection_summary: Dict,
    contribution_summary: RayTraceContributionSummary,
    stored_paths: List[List[RayHit]],
) -> None:
    optical_summary.clear()
    optical_summary.update(commit.optical_summary)
    reflection_summary.clear()
    reflection_summary.update(commit.reflection_summary)
    for field_name in (
        "schema_version",
        "direct_receiver_hit_count",
        "direct_receiver_flux_lumen",
        "reflected_receiver_hit_count",
        "reflected_receiver_flux_lumen",
        "receivers",
        "components",
        "faces",
        "materials",
        "lobes",
        "depths",
    ):
        setattr(
            contribution_summary,
            field_name,
            getattr(commit.contribution_summary, field_name),
        )
    receiver_grids.clear()
    receiver_grids.update(commit.receiver_grids)
    stored_paths[:] = commit.stored_paths


def _retain_ordered_summary_result(
    reducer_stats: _WavefrontReducerStats,
    tape: Optional[PrimaryMajorEventTape],
    result: native_ordered_reducer.OrderedSummaryResult,
    *,
    primary_count: Optional[int] = None,
    event_count: Optional[int] = None,
) -> None:
    reducer_stats.retained_result = result
    reducer_stats.retained_profile_touch_slots.extend(
        int(value) for value in result.profile_first_touch_slots
    )
    reducer_stats.retained_profile_touch_faces.extend(
        int(value) for value in result.profile_first_touch_faces
    )
    reducer_stats.retained_reflection_depth_touch.extend(
        int(value) for value in result.reflection_depth_first_touch
    )
    reducer_stats.retained_contribution_depth_touch.extend(
        int(value) for value in result.contribution_depth_first_touch
    )
    reducer_stats.retained_receiver_depth_touch_receivers.extend(
        int(value) for value in result.receiver_depth_first_touch_receivers
    )
    reducer_stats.retained_receiver_depth_touch_depths.extend(
        int(value) for value in result.receiver_depth_first_touch_depths
    )
    reducer_stats.retained_tape_count += 1
    reducer_stats.retained_primary_count += (
        len(tape) if tape is not None else int(primary_count or 0)
    )
    reducer_stats.retained_event_count += (
        tape.event_count if tape is not None else int(event_count or 0)
    )


def _retained_ordered_summary_result(
    reducer_stats: _WavefrontReducerStats,
) -> native_ordered_reducer.OrderedSummaryResult:
    result = reducer_stats.retained_result
    if result is None:
        raise RuntimeError("ordered reducer has no retained result")

    def readonly(values: List[int], dtype: np.dtype) -> np.ndarray:
        array = np.asarray(values, dtype=dtype)
        array.setflags(write=False)
        return array

    return native_ordered_reducer.OrderedSummaryResult(
        state=result.state,
        profile_first_touch_slots=readonly(
            reducer_stats.retained_profile_touch_slots,
            np.dtype(np.int32),
        ),
        profile_first_touch_faces=readonly(
            reducer_stats.retained_profile_touch_faces,
            np.dtype(np.int64),
        ),
        reflection_depth_first_touch=readonly(
            reducer_stats.retained_reflection_depth_touch,
            np.dtype(np.int16),
        ),
        contribution_depth_first_touch=readonly(
            reducer_stats.retained_contribution_depth_touch,
            np.dtype(np.int16),
        ),
        receiver_depth_first_touch_receivers=readonly(
            reducer_stats.retained_receiver_depth_touch_receivers,
            np.dtype(np.int32),
        ),
        receiver_depth_first_touch_depths=readonly(
            reducer_stats.retained_receiver_depth_touch_depths,
            np.dtype(np.int16),
        ),
        # These counts are validated against the retained last tape by the
        # staging boundary; the run-level caller already accumulated all
        # earlier per-tape counts independently.
        receiver_hit_count=result.receiver_hit_count,
        surface_hit_count=result.surface_hit_count,
        terminated_ray_count=result.terminated_ray_count,
    )


def _clear_retained_ordered_summary(
    reducer_stats: _WavefrontReducerStats,
) -> None:
    reducer_stats.retained_result = None
    reducer_stats.retained_profile_touch_slots.clear()
    reducer_stats.retained_profile_touch_faces.clear()
    reducer_stats.retained_reflection_depth_touch.clear()
    reducer_stats.retained_contribution_depth_touch.clear()
    reducer_stats.retained_receiver_depth_touch_receivers.clear()
    reducer_stats.retained_receiver_depth_touch_depths.clear()


def _flush_retained_ordered_summary(
    mesh: TriangleMesh,
    config: RayTraceConfig,
    receiver_frames: List[ReceiverFrame],
    receiver_grids: Dict[str, ReceiverGrid],
    optical_summary: Dict,
    reflection_summary: Dict,
    contribution_summary: RayTraceContributionSummary,
    resolved_optical_by_face: List,
    stored_paths: List[List[RayHit]],
    reducer_stats: _WavefrontReducerStats,
    *,
    fallback_flush: bool = False,
) -> None:
    if reducer_stats.retained_result is None:
        return
    bindings = reducer_stats.bindings
    if bindings is None:
        raise RuntimeError("retained ordered reducer state is incomplete")
    started = time.perf_counter()
    commit = _stage_ordered_summary_result(
        _retained_ordered_summary_result(reducer_stats),
        None,
        mesh,
        config,
        receiver_frames,
        receiver_grids,
        optical_summary,
        reflection_summary,
        contribution_summary,
        resolved_optical_by_face,
        bindings,
        stored_paths,
        stage_paths=False,
    )
    _publish_ordered_summary_commit(
        commit,
        receiver_grids,
        optical_summary,
        reflection_summary,
        contribution_summary,
        stored_paths,
    )
    reducer_stats.final_flush_count += 1
    reducer_stats.final_flush_sec += time.perf_counter() - started
    if fallback_flush:
        reducer_stats.fallback_flush_count += 1
    _clear_retained_ordered_summary(reducer_stats)


def _set_wavefront_reducer_contract(
    wavefront_summary: Dict,
    contract: str,
) -> None:
    current = wavefront_summary["reducer_contract"]
    if current == "not_used":
        wavefront_summary["reducer_contract"] = contract
    elif current != contract and current != "mixed_ordered_reducer_v1":
        wavefront_summary["reducer_contract"] = "mixed_ordered_reducer_v1"


def _safe_native_execution_timing(execution: object, name: str) -> float:
    try:
        value = float(getattr(execution, name))
    except Exception:
        return 0.0
    return value if math.isfinite(value) and value >= 0.0 else 0.0


def _safe_native_execution_version(execution: object) -> Optional[str]:
    try:
        value = getattr(execution, "numba_version")
    except Exception:
        return None
    return value if isinstance(value, str) and value else None


def _reduce_wavefront_event_tape_ordered(
    tape: PrimaryMajorEventTape,
    mesh: TriangleMesh,
    config: RayTraceConfig,
    receiver_frames: List[ReceiverFrame],
    receiver_grids: Dict[str, ReceiverGrid],
    optical_summary: Dict,
    reflection_summary: Dict,
    contribution_summary: RayTraceContributionSummary,
    face_contribution_cache: List[Optional[Dict]],
    resolved_optical_by_face: List,
    detailed_contributions: bool,
    stored_paths: List[List[RayHit]],
    reducer_stats: _WavefrontReducerStats,
    wavefront_summary: Dict,
) -> Tuple[int, int, int]:
    primary_count = len(tape)
    event_count = tape.event_count
    reducer_stats.record_logical(primary_count, event_count)

    native_eligible = (
        reducer_stats.native_requested
        and not detailed_contributions
        and not reducer_stats.native_provider_disabled
    )
    if not native_eligible:
        if reducer_stats.retained_result is not None:
            _flush_retained_ordered_summary(
                mesh,
                config,
                receiver_frames,
                receiver_grids,
                optical_summary,
                reflection_summary,
                contribution_summary,
                resolved_optical_by_face,
                stored_paths,
                reducer_stats,
                fallback_flush=True,
            )
        if (
            reducer_stats.native_requested
            and reducer_stats.native_provider_disabled
            and reducer_stats.unavailable_reason is None
        ):
            reducer_stats.selection_reason = "native_circuit_open"
        reducer_stats.record_python(primary_count, event_count)
        _set_wavefront_reducer_contract(wavefront_summary, "python_ordered_v1")
        return _reduce_wavefront_event_tape_python_ordered(
            tape,
            mesh,
            config,
            receiver_frames,
            receiver_grids,
            optical_summary,
            reflection_summary,
            contribution_summary,
            face_contribution_cache,
            resolved_optical_by_face,
            detailed_contributions,
            stored_paths,
            wavefront_summary,
        )

    prepare_started = time.perf_counter()
    try:
        bindings = _prepare_ordered_reducer_bindings(
            resolved_optical_by_face,
            receiver_frames,
            reducer_stats,
        )
        batch = _prepare_ordered_summary_batch(tape, config, bindings)
        if (
            reducer_stats.commit_policy == "run_accumulator"
            and reducer_stats.retained_result is not None
        ):
            accumulator = (
                native_ordered_reducer.clone_ordered_summary_accumulator(
                    reducer_stats.retained_result.state
                )
            )
        else:
            accumulator = _prepare_ordered_summary_accumulator(
                batch,
                bindings,
                receiver_frames,
                receiver_grids,
                optical_summary,
                reflection_summary,
                contribution_summary,
            )
    except Exception:
        prepare_elapsed = time.perf_counter() - prepare_started
        reducer_stats.native_prepare_sec += prepare_elapsed
        wavefront_summary["reducer_preflight_sec"] += prepare_elapsed
        reducer_stats.record_fallback(
            primary_count,
            event_count,
            "input_prepare",
            "native_ordered_reducer_input_prepare_failed",
        )
    else:
        prepare_elapsed = time.perf_counter() - prepare_started
        reducer_stats.native_prepare_sec += prepare_elapsed
        wavefront_summary["reducer_preflight_sec"] += prepare_elapsed
        reducer_stats.record_attempt(primary_count, event_count)
        native_dispatch_started = time.perf_counter()
        try:
            execution = native_ordered_reducer.reduce_ordered_summary_native_cpu(
                batch,
                accumulator,
            )
            consumer_validation_started = time.perf_counter()
            try:
                native_ordered_reducer.validate_ordered_summary_execution(
                    batch,
                    execution,
                )
            except Exception as exc:
                raise native_ordered_reducer.NativeCpuOrderedReducerProviderError(
                    "result_validation",
                    "native_ordered_reducer_consumer_validation_failed",
                    jit_compile_sec=_safe_native_execution_timing(
                        execution,
                        "jit_compile_sec",
                    ),
                    execute_sec=_safe_native_execution_timing(
                        execution,
                        "execute_sec",
                    ),
                    result_validation_sec=_safe_native_execution_timing(
                        execution,
                        "result_validation_sec",
                    )
                    + time.perf_counter()
                    - consumer_validation_started,
                    numba_version=_safe_native_execution_version(execution),
                ) from exc
            consumer_validation_sec = (
                time.perf_counter() - consumer_validation_started
            )
        except native_ordered_reducer.NativeCpuOrderedReducerUnavailable as exc:
            native_dispatch_elapsed = time.perf_counter() - native_dispatch_started
            reducer_stats.native_dispatch_sec += native_dispatch_elapsed
            wavefront_summary["reducer_replay_sec"] += native_dispatch_elapsed
            reducer_stats.record_unavailable(exc.reason_code)
        except native_ordered_reducer.NativeCpuOrderedReducerProviderError as exc:
            native_dispatch_elapsed = time.perf_counter() - native_dispatch_started
            reducer_stats.native_dispatch_sec += native_dispatch_elapsed
            wavefront_summary["reducer_replay_sec"] += native_dispatch_elapsed
            reducer_stats.record_failed_execution(exc)
            reducer_stats.record_fallback(
                primary_count,
                event_count,
                exc.phase,
                exc.reason_code,
            )
        except Exception:
            native_dispatch_elapsed = time.perf_counter() - native_dispatch_started
            reducer_stats.native_dispatch_sec += native_dispatch_elapsed
            wavefront_summary["reducer_replay_sec"] += native_dispatch_elapsed
            reducer_stats.record_fallback(
                primary_count,
                event_count,
                "execute",
                "native_ordered_reducer_unexpected_failure",
            )
        else:
            native_dispatch_elapsed = time.perf_counter() - native_dispatch_started
            reducer_stats.native_dispatch_sec += native_dispatch_elapsed
            wavefront_summary["reducer_replay_sec"] += native_dispatch_elapsed
            reducer_stats.record_execution(execution)
            reducer_stats.native_result_validation_sec += (
                consumer_validation_sec
            )
            apply_started = time.perf_counter()
            retain_result = reducer_stats.commit_policy == "run_accumulator"
            try:
                if retain_result:
                    path_commit = _stage_ordered_paths_only(
                        tape,
                        mesh,
                        config,
                        receiver_frames,
                        receiver_grids,
                        resolved_optical_by_face,
                        stored_paths,
                    )
                    commit = None
                else:
                    commit = _stage_ordered_summary_result(
                        execution.result,
                        tape,
                        mesh,
                        config,
                        receiver_frames,
                        receiver_grids,
                        optical_summary,
                        reflection_summary,
                        contribution_summary,
                        resolved_optical_by_face,
                        bindings,
                        stored_paths,
                    )
                    path_commit = None
            except Exception:
                failed_apply_elapsed = time.perf_counter() - apply_started
                reducer_stats.native_apply_sec += failed_apply_elapsed
                wavefront_summary["reducer_replay_sec"] += failed_apply_elapsed
                reducer_stats.record_fallback(
                    primary_count,
                    event_count,
                    "apply_prepare",
                    "native_ordered_reducer_apply_prepare_failed",
                )
            else:
                if retain_result:
                    assert path_commit is not None
                    stored_paths[:] = path_commit.stored_paths
                    _retain_ordered_summary_result(
                        reducer_stats,
                        tape,
                        execution.result,
                    )
                    path_sec = path_commit.path_sec
                    path_materialized_count = path_commit.materialized_count
                    path_skipped_count = path_commit.skipped_count
                    result_counts = (
                        execution.result.receiver_hit_count,
                        execution.result.surface_hit_count,
                        execution.result.terminated_ray_count,
                    )
                else:
                    assert commit is not None
                    _publish_ordered_summary_commit(
                        commit,
                        receiver_grids,
                        optical_summary,
                        reflection_summary,
                        contribution_summary,
                        stored_paths,
                    )
                    path_sec = commit.path_sec
                    path_materialized_count = commit.path_materialized_count
                    path_skipped_count = (
                        commit.path_materialization_skipped_count
                    )
                    result_counts = (
                        commit.receiver_hit_count,
                        commit.surface_hit_count,
                        commit.terminated_ray_count,
                    )
                apply_elapsed = time.perf_counter() - apply_started
                reducer_stats.native_path_sec += path_sec
                apply_without_path = max(
                    0.0,
                    apply_elapsed - path_sec,
                )
                reducer_stats.native_apply_sec += apply_without_path
                wavefront_summary["reducer_replay_sec"] += apply_without_path
                reducer_stats.record_success(primary_count, event_count)
                wavefront_summary["path_materialized_count"] += (
                    path_materialized_count
                )
                wavefront_summary["path_materialization_skipped_count"] += (
                    path_skipped_count
                )
                wavefront_summary["reducer_hydrate_sec"] += path_sec
                wavefront_summary["reducer_logical_event_count"] += event_count
                _set_wavefront_reducer_contract(
                    wavefront_summary,
                    native_ordered_reducer.CONTRACT_VERSION,
                )
                return result_counts

    if reducer_stats.retained_result is not None:
        _flush_retained_ordered_summary(
            mesh,
            config,
            receiver_frames,
            receiver_grids,
            optical_summary,
            reflection_summary,
            contribution_summary,
            resolved_optical_by_face,
            stored_paths,
            reducer_stats,
            fallback_flush=True,
        )
    reducer_stats.record_python(primary_count, event_count)
    _set_wavefront_reducer_contract(wavefront_summary, "python_ordered_v1")
    return _reduce_wavefront_event_tape_python_ordered(
        tape,
        mesh,
        config,
        receiver_frames,
        receiver_grids,
        optical_summary,
        reflection_summary,
        contribution_summary,
        face_contribution_cache,
        resolved_optical_by_face,
        detailed_contributions,
        stored_paths,
        wavefront_summary,
    )


def _trace_multi_bounce_wavefront_batch(
    mesh: TriangleMesh,
    origins: np.ndarray,
    directions: np.ndarray,
    ray_power: float | np.ndarray,
    source_faces: np.ndarray,
    emitter_seed: int,
    primary_start_index: int,
    receivers: List[ReceiverFrame],
    receiver_grids: Dict[str, ReceiverGrid],
    config: RayTraceConfig,
    resolved_optical_by_face: List,
    optical_summary: Dict,
    reflection_summary: Dict,
    contribution_summary: RayTraceContributionSummary,
    face_contribution_cache: List[Optional[Dict]],
    detailed_contributions: bool,
    stored_paths: List[List[RayHit]],
    intersection_stats: _IntersectionDispatchStats,
    planner_stats: _WavefrontPlannerStats,
    _reducer_stats: _WavefrontReducerStats,
    wavefront_summary: Dict,
    receiver_importance_geometry: Optional[ReceiverImportanceGeometry],
    bounce_sampling_stats: _BounceSamplingStats,
    bounce_sampling_enabled: bool,
) -> Tuple[int, int, int]:
    if config.max_depth <= 1:
        raise ValueError("multi-bounce wavefront requires max_depth >= 2")
    ray_count = len(origins)
    if ray_count == 0:
        return 0, 0, 0
    source_face_values = np.ascontiguousarray(source_faces, dtype=np.int64)
    if source_face_values.shape != (ray_count,):
        raise ValueError("source_faces must have one value per primary ray")
    power_values = _ray_power_values(ray_power, ray_count)

    wavefront_started = time.perf_counter()
    state_build_started = time.perf_counter()
    reflection_seeds = _wavefront_reflection_seeds(
        emitter_seed,
        primary_start_index,
        ray_count,
    )
    wavefront_summary["reflection_seed_dispatch"] = (
        "numpy_splitmix64_batch_v1"
    )
    states: List[_MultiBounceWavefrontRay] = []
    for index in range(ray_count):
        origin = tuple(float(value) for value in origins[index])
        direction = tuple(float(value) for value in directions[index])
        states.append(
            _MultiBounceWavefrontRay(
                primary_index=primary_start_index + index,
                initial_origin=origin,  # type: ignore[arg-type]
                initial_direction=direction,  # type: ignore[arg-type]
                initial_power_lumen=float(power_values[index]),
                initial_source_face=int(source_face_values[index]),
                reflection_seed=int(reflection_seeds[index]),
                reflection_rng=None,
                current_origin=origin,  # type: ignore[arg-type]
                current_direction=direction,  # type: ignore[arg-type]
                current_power_lumen=float(power_values[index]),
                current_source_face=int(source_face_values[index]),
            )
        )
    wavefront_summary["state_build_sec"] += (
        time.perf_counter() - state_build_started
    )

    wavefront_summary["chunk_count"] += 1
    wavefront_summary["primary_ray_count"] += ray_count
    wavefront_summary["max_active_ray_count"] = max(
        wavefront_summary["max_active_ray_count"],
        ray_count,
    )
    active = states
    while active:
        depth = active[0].current_depth
        if any(state.current_depth != depth for state in active):
            raise RuntimeError("wavefront active rays must share one depth")
        active_count = len(active)
        depth_key = str(depth)
        wavefront_summary["depth_batch_count"] += 1
        wavefront_summary["max_observed_depth"] = max(
            wavefront_summary["max_observed_depth"],
            depth,
        )
        wavefront_summary["active_ray_count_by_depth"][depth_key] = (
            wavefront_summary["active_ray_count_by_depth"].get(depth_key, 0)
            + active_count
        )
        wavefront_summary["batch_count_by_depth"][depth_key] = (
            wavefront_summary["batch_count_by_depth"].get(depth_key, 0) + 1
        )

        active_origins = np.asarray(
            [state.current_origin for state in active],
            dtype=np.float64,
        )
        active_directions = np.asarray(
            [state.current_direction for state in active],
            dtype=np.float64,
        )
        active_powers = np.asarray(
            [state.current_power_lumen for state in active],
            dtype=np.float64,
        )
        receiver_started = time.perf_counter()
        receiver_candidates, maximum_t = _find_first_receiver_hits_batch(
            active_origins,
            active_directions,
            active_powers,
            receivers,
            receiver_grids,
            config,
            depth,
            [state.current_ray_kind for state in active],
        )
        wavefront_summary["receiver_sec"] += (
            time.perf_counter() - receiver_started
        )
        ray_batch = IntersectionRayBatch(
            active_origins,
            active_directions,
            min_t=config.epsilon_mm,
            max_t=maximum_t,
            ignore_faces=np.asarray(
                [state.current_source_face for state in active],
                dtype=np.int64,
            ),
        )
        hit_batch = intersection_stats.intersect_batch(
            mesh,
            ray_batch,
            allow_hybrid_cpu=not (
                depth == 0
                and any(state.current_source_face >= 0 for state in active)
            ),
        )
        geometry_started = time.perf_counter()
        surface_geometry = hit_batch.materialize_surface_geometry(mesh, ray_batch)
        wavefront_summary["geometry_sec"] += (
            time.perf_counter() - geometry_started
        )
        wavefront_summary["geometry_ray_count"] += active_count
        wavefront_summary["geometry_hit_count"] += surface_geometry.hit_count
        plan_started = time.perf_counter()
        planner_stats.logical_row_count += surface_geometry.hit_count
        if (
            planner_stats.rng_contract == "counter_rng_v2"
            and surface_geometry.hit_count > 0
        ):
            counter_rows = np.flatnonzero(hit_batch.face_indices >= 0)
            counter_faces = hit_batch.face_indices[counter_rows]
            counter_keys = np.fromiter(
                (active[int(row)].reflection_seed for row in counter_rows),
                dtype=np.uint64,
                count=len(counter_rows),
            )
            native_plan, native_plan_positions = _plan_counter_wavefront_rows(
                active_directions,
                surface_geometry.points,
                surface_geometry.normals,
                active_powers,
                counter_rows,
                counter_faces,
                counter_keys,
                depth,
                config,
                resolved_optical_by_face,
                planner_stats,
                receiver_importance_geometry,
                bounce_sampling_enabled,
            )
            if bounce_sampling_enabled:
                bounce_sampling_stats.record_plan(native_plan)
        else:
            native_plan, native_plan_positions = (
                _plan_deterministic_wavefront_rows(
                    active_directions,
                    surface_geometry.normals,
                    active_powers,
                    hit_batch.face_indices,
                    depth,
                    config,
                    resolved_optical_by_face,
                    planner_stats,
                )
            )
        next_active: List[_MultiBounceWavefrontRay] = []
        for index, state in enumerate(active):
            face_index = int(hit_batch.face_indices[index])
            if face_index < 0:
                candidate = receiver_candidates[index]
                state.terminal_receiver = candidate
                state.terminal_kind = "receiver" if candidate is not None else "escaped"
                state.terminal_depth = depth
                continue

            point = (
                float(surface_geometry.points[index, 0]),
                float(surface_geometry.points[index, 1]),
                float(surface_geometry.points[index, 2]),
            )
            normal = (
                float(surface_geometry.normals[index, 0]),
                float(surface_geometry.normals[index, 1]),
                float(surface_geometry.normals[index, 2]),
            )
            resolved_optical = resolved_optical_by_face[face_index]
            native_position = (
                int(native_plan_positions[index])
                if native_plan_positions is not None
                else -1
            )
            if native_plan is not None and native_position >= 0:
                reflected_power = float(
                    native_plan.reflected_power_lumen[native_position]
                )
                decision = _native_wavefront_reflection_decision(
                    native_plan,
                    native_position,
                )
                if (
                    isinstance(native_plan, CounterWavefrontPlanResult)
                    and int(native_plan.rng_draw_counts[native_position]) > 0
                    and not state.counter_rng_used
                ):
                    state.counter_rng_used = True
                    wavefront_summary["stochastic_primary_ray_count"] += 1
            else:
                reflected_power = (
                    state.current_power_lumen
                    * effective_surface_reflectance(
                        state.current_direction,
                        normal,
                        resolved_optical.profile,
                        config.angle_dependent_reflectance,
                    )
                )
                reflection_rng_was_unset = state.reflection_rng is None
                decision = _decide_reflection_emission(
                    _wavefront_reflection_rng(
                        state,
                        resolved_optical.profile,
                        config,
                        reflected_power,
                    ),
                    state.current_direction,
                    normal,
                    reflected_power,
                    resolved_optical.profile,
                    config,
                    depth,
                )
                if reflection_rng_was_unset and state.reflection_rng is not None:
                    wavefront_summary["stochastic_primary_ray_count"] += 1
            state.steps.append(
                _MultiBounceSurfaceStep(
                    face_index=face_index,
                    point=point,
                    normal=normal,
                    distance_mm=float(hit_batch.t[index]),
                    incoming_direction=state.current_direction,
                    incoming_power_lumen=state.current_power_lumen,
                    reflected_power_lumen=reflected_power,
                    depth=depth,
                    ray_kind=state.current_ray_kind,
                    reflection_decision=decision,
                )
            )
            if decision.emission is None:
                state.terminal_kind = "blocked"
                state.terminal_depth = depth
                continue

            reflection_sample, emitted_power = decision.emission
            state.current_origin = vec_add(
                point,
                vec_mul(reflection_sample.direction, config.epsilon_mm),
            )
            state.current_direction = reflection_sample.direction
            state.current_power_lumen = emitted_power
            state.current_source_face = face_index
            state.current_depth = depth + 1
            state.current_ray_kind = reflection_sample.lobe
            next_active.append(state)
        wavefront_summary["plan_sec"] += time.perf_counter() - plan_started
        wavefront_summary["compacted_ray_count"] += active_count - len(next_active)
        active = next_active

    commit_started = time.perf_counter()
    path_quota = _WavefrontStoredPathQuota.from_paths(
        stored_paths,
        config.max_stored_paths,
    )
    receiver_hit_count = 0
    surface_hit_count = 0
    terminated_ray_count = 0
    for state in states:
        counts = _commit_multi_bounce_wavefront_ray(
            mesh,
            state,
            config,
            receiver_grids,
            optical_summary,
            reflection_summary,
            contribution_summary,
            face_contribution_cache,
            resolved_optical_by_face,
            detailed_contributions,
            path_quota,
            wavefront_summary,
        )
        receiver_hit_count += counts[0]
        surface_hit_count += counts[1]
        terminated_ray_count += counts[2]
    wavefront_summary["commit_sec"] += time.perf_counter() - commit_started
    wavefront_summary["total_sec"] += time.perf_counter() - wavefront_started
    return receiver_hit_count, surface_hit_count, terminated_ray_count


def _trace_multi_bounce_gpu_resident_batch(
    mesh: TriangleMesh,
    origins: np.ndarray,
    directions: np.ndarray,
    ray_power: float | np.ndarray,
    source_faces: np.ndarray,
    emitter_seed: int,
    primary_start_index: int,
    receivers: List[ReceiverFrame],
    receiver_grids: Dict[str, ReceiverGrid],
    config: RayTraceConfig,
    resolved_optical_by_face: List,
    optical_summary: Dict,
    reflection_summary: Dict,
    contribution_summary: RayTraceContributionSummary,
    face_contribution_cache: List[Optional[Dict]],
    detailed_contributions: bool,
    stored_paths: List[List[RayHit]],
    intersection_stats: _IntersectionDispatchStats,
    planner_stats: _WavefrontPlannerStats,
    reducer_stats: _WavefrontReducerStats,
    wavefront_summary: Dict,
    receiver_importance_geometry: Optional[ReceiverImportanceGeometry],
    bounce_sampling_stats: _BounceSamplingStats,
    bounce_sampling_enabled: bool,
    resident_context: GpuResidentWavefrontContext,
    resident_stats: _GpuResidentWavefrontStats,
    gpu_accumulator: str,
    gpu_workspace: str,
) -> Tuple[int, int, int]:
    ray_count = len(origins)
    if ray_count == 0:
        return 0, 0, 0
    source_face_values = np.ascontiguousarray(source_faces, dtype=np.int64)
    if source_face_values.shape != (ray_count,):
        raise ValueError("source_faces must have one value per primary ray")
    power_values = _ray_power_values(ray_power, ray_count)

    wavefront_started = time.perf_counter()
    reflection_seeds = _wavefront_reflection_seeds(
        emitter_seed,
        primary_start_index,
        ray_count,
    )
    path_payload_requested = (
        config.store_ray_paths and config.max_stored_paths > 0
    )
    gpu_accumulator_enabled = bool(
        gpu_accumulator != "host"
        and
        not detailed_contributions
        and reducer_stats.commit_policy == "run_accumulator"
    )
    summary_request = None
    path_selection = None
    if gpu_accumulator_enabled:
        bindings = _prepare_ordered_reducer_bindings(
            resolved_optical_by_face,
            receivers,
            reducer_stats,
        )
        if reducer_stats.retained_result is not None:
            accumulator = native_ordered_reducer.clone_ordered_summary_accumulator(
                reducer_stats.retained_result.state
            )
        else:
            accumulator = _prepare_ordered_summary_accumulator(
                _OrderedSummaryLayout(
                    profile_count=len(bindings.profile_unassigned),
                    receiver_count=len(bindings.receiver_columns),
                    depth_count=config.max_depth + 1,
                    grid_cell_count=int(bindings.grid_offsets[-1]),
                ),
                bindings,
                receivers,
                receiver_grids,
                optical_summary,
                reflection_summary,
                contribution_summary,
            )
        summary_request = GpuSummaryAccumulatorRequest(
            state=accumulator,
            face_profile_slots=bindings.face_profile_slots,
            profile_unassigned=bindings.profile_unassigned,
            receiver_columns=bindings.receiver_columns,
            grid_offsets=bindings.grid_offsets,
            max_depth=config.max_depth,
        )
        if path_payload_requested:
            path_quota = _WavefrontStoredPathQuota.from_paths(
                stored_paths,
                config.max_stored_paths,
            )
            path_selection = GpuResidentPathSelection(
                existing_path_count=len(stored_paths),
                existing_dead_end_count=len(path_quota.dead_end_indices),
                max_paths=config.max_stored_paths,
            )
    path_payload_enabled = bool(
        not gpu_accumulator_enabled
        and path_payload_requested
        and _stored_path_payload_required(
            stored_paths,
            config.max_stored_paths,
        )
    )
    if path_payload_requested and not path_payload_enabled and not gpu_accumulator_enabled:
        wavefront_summary[
            "event_tape_path_payload_suppressed_chunk_count"
        ] += 1
    termination_mode = (
        NATIVE_WAVEFRONT_TERMINATION_RUSSIAN_ROULETTE
        if config.termination_mode == "russian_roulette"
        else NATIVE_WAVEFRONT_TERMINATION_THRESHOLD
    )
    resident_stats.record_attempt(ray_count)
    execution = trace_resident_wavefront_gpu_cuda(
        resident_context,
        GpuResidentWavefrontBatch(
            origins=origins,
            directions=directions,
            initial_power_lumen=power_values,
            source_faces=source_face_values,
            reflection_seeds=reflection_seeds,
            max_depth=config.max_depth,
            epsilon_mm=config.epsilon_mm,
            min_energy=config.min_energy,
            termination_mode=termination_mode,
            include_path_payload=path_payload_enabled,
            bounce_receiver_mis_enabled=bounce_sampling_enabled,
            bounce_receiver_importance_fraction=(
                config.bounce_receiver_importance_fraction
            ),
            angle_dependent_reflectance=(
                config.angle_dependent_reflectance
            ),
        ),
        summary_request=summary_request,
        path_selection=path_selection,
        compact_summary_workspace=(gpu_workspace != "full"),
    )
    resident_stats.record_success(ray_count, execution)
    intersection_stats.record_gpu_resident_execution(execution)
    if bounce_sampling_enabled:
        bounce_sampling_stats.record_gpu_execution(execution)
    tape = execution.tape
    summary_execution = execution.summary_execution
    event_count = (
        summary_execution.result.surface_hit_count
        if summary_execution is not None
        else (tape.event_count if tape is not None else 0)
    )
    planner_stats.logical_row_count += event_count

    active_by_depth = execution.active_ray_count_by_depth
    active_depth_count = 0
    for depth, active_count in enumerate(active_by_depth):
        if active_count <= 0:
            continue
        active_depth_count += 1
        depth_key = str(depth)
        wavefront_summary["active_ray_count_by_depth"][depth_key] = (
            wavefront_summary["active_ray_count_by_depth"].get(depth_key, 0)
            + active_count
        )
        wavefront_summary["batch_count_by_depth"][depth_key] = (
            wavefront_summary["batch_count_by_depth"].get(depth_key, 0) + 1
        )
        wavefront_summary["max_observed_depth"] = max(
            wavefront_summary["max_observed_depth"],
            depth,
        )
        wavefront_summary["max_active_ray_count"] = max(
            wavefront_summary["max_active_ray_count"],
            active_count,
        )

    wavefront_summary["chunk_count"] += 1
    wavefront_summary["primary_ray_count"] += ray_count
    wavefront_summary["depth_batch_count"] += active_depth_count
    wavefront_summary["receiver_dispatch"] = "cuda_resident_plane_batch_v1"
    wavefront_summary["surface_geometry_dispatch"] = (
        "cuda_resident_bvh_geometry_v1"
    )
    wavefront_summary["reflection_seed_dispatch"] = (
        "numpy_splitmix64_batch_v1"
    )
    wavefront_summary["counter_apply_dispatch"] = (
        "cuda_resident_counter_rng_v2"
    )
    wavefront_summary["stochastic_primary_ray_count"] += (
        execution.stochastic_primary_ray_count
    )
    wavefront_summary["state_build_sec"] += execution.input_upload_sec
    wavefront_summary["state_init_sec"] += execution.input_upload_sec
    wavefront_summary["geometry_ray_count"] += execution.logical_intersection_rows
    wavefront_summary["geometry_hit_count"] += event_count
    wavefront_summary["plan_sec"] += (
        execution.kernel_sec
        + execution.output_download_sec
        + execution.tape_build_sec
    )
    wavefront_summary["event_tape_seal_sec"] += execution.tape_build_sec
    wavefront_summary["event_tape_path_payload_requested"] = (
        TAPE_PATH_PAYLOAD_FULL
        if path_payload_requested
        else TAPE_PATH_PAYLOAD_OMITTED
    )
    wavefront_summary["event_count"] += event_count
    wavefront_summary["compacted_ray_count"] += int(
        np.sum(
            np.maximum(
                0,
                np.asarray(active_by_depth[:-1], dtype=np.int64)
                - np.asarray(active_by_depth[1:], dtype=np.int64),
            )
        )
    )

    if summary_execution is not None:
        selected_tape = execution.selected_path_tape
        selected_tape_bytes = selected_tape.nbytes if selected_tape is not None else 0
        wavefront_summary["event_tape_validation_mode"] = (
            "gpu_accumulator_strict_v1"
        )
        wavefront_summary["event_tape_copy_bytes"] += (
            summary_execution.output_bytes + selected_tape_bytes + execution.receiver_hit_hint_download_bytes + execution.emission_hint_download_bytes
        )
        wavefront_summary["event_tape_copy_contract"] = (
            GPU_SUMMARY_ACCUMULATOR_CONTRACT
        )
        wavefront_summary["event_tape_peak_scope"] = (
            "gpu_summary_plus_selected_path_tape_v1"
        )
        wavefront_summary["event_tape_peak_bytes"] = max(
            wavefront_summary["event_tape_peak_bytes"],
            selected_tape.peak_bytes if selected_tape is not None else 0,
        )
        selected_payload = (
            TAPE_PATH_PAYLOAD_FULL
            if selected_tape is not None
            else TAPE_PATH_PAYLOAD_OMITTED
        )
        prior_path_payload = wavefront_summary["event_tape_path_payload"]
        if prior_path_payload == "not_used":
            wavefront_summary["event_tape_path_payload"] = selected_payload
        elif prior_path_payload != selected_payload:
            wavefront_summary["event_tape_path_payload"] = "mixed_v1"
        if selected_tape is not None:
            wavefront_summary["event_tape_path_payload_full_chunk_count"] += 1
            wavefront_summary["event_tape_path_payload_full_primary_count"] += len(
                selected_tape
            )
            wavefront_summary["event_tape_path_payload_full_event_count"] += (
                selected_tape.event_count
            )
        else:
            wavefront_summary["event_tape_path_payload_omitted_chunk_count"] += 1
            wavefront_summary["event_tape_path_payload_omitted_primary_count"] += (
                ray_count
            )
            wavefront_summary["event_tape_path_payload_omitted_event_count"] += (
                event_count
            )

        commit_started = time.perf_counter()
        try:
            if selected_tape is not None:
                path_commit = _stage_ordered_paths_only(
                    selected_tape,
                    mesh,
                    config,
                    receivers,
                    receiver_grids,
                    resolved_optical_by_face,
                    stored_paths,
                )
            else:
                path_commit = _NativeOrderedPathCommit(
                    stored_paths=list(stored_paths),
                    materialized_count=0,
                    skipped_count=0,
                    path_sec=0.0,
                )
        except Exception as exc:
            raise GpuResidentWavefrontProviderError(
                "apply_prepare",
                "gpu_summary_selected_path_apply_failed",
            ) from exc
        stored_paths[:] = path_commit.stored_paths
        reducer_stats.record_logical(ray_count, event_count)
        reducer_stats.selection_reason = "gpu_summary_accumulator"
        _retain_ordered_summary_result(
            reducer_stats,
            None,
            summary_execution.result,
            primary_count=ray_count,
            event_count=event_count,
        )
        path_skipped_count = (
            execution.skipped_path_count + path_commit.skipped_count
            if path_payload_requested
            else 0
        )
        reducer_stats.native_path_sec += path_commit.path_sec
        wavefront_summary["path_materialized_count"] += (
            path_commit.materialized_count
        )
        wavefront_summary["path_materialization_skipped_count"] += (
            path_skipped_count
        )
        wavefront_summary["reducer_hydrate_sec"] += path_commit.path_sec
        wavefront_summary["reducer_logical_event_count"] += event_count
        _set_wavefront_reducer_contract(
            wavefront_summary,
            GPU_SUMMARY_ACCUMULATOR_CONTRACT,
        )
        wavefront_summary["commit_sec"] += time.perf_counter() - commit_started
        wavefront_summary["total_sec"] += time.perf_counter() - wavefront_started
        return (
            summary_execution.result.receiver_hit_count,
            summary_execution.result.surface_hit_count,
            summary_execution.result.terminated_ray_count,
        )

    if tape is None:
        raise GpuResidentWavefrontProviderError(
            "result_validation",
            "gpu_resident_result_payload_missing",
        )
    wavefront_summary["event_tape_validation_mode"] = "strict_v1"
    wavefront_summary["event_tape_copy_bytes"] += tape.nbytes
    wavefront_summary["event_tape_copy_contract"] = (
        "gpu_resident_single_download_v1"
    )
    prior_path_payload = wavefront_summary["event_tape_path_payload"]
    if prior_path_payload == "not_used":
        wavefront_summary["event_tape_path_payload"] = tape.path_payload
    elif prior_path_payload != tape.path_payload:
        wavefront_summary["event_tape_path_payload"] = "mixed_v1"
    if tape.path_payload == TAPE_PATH_PAYLOAD_FULL:
        wavefront_summary["event_tape_path_payload_full_chunk_count"] += 1
        wavefront_summary["event_tape_path_payload_full_primary_count"] += len(tape)
        wavefront_summary["event_tape_path_payload_full_event_count"] += tape.event_count
    else:
        wavefront_summary["event_tape_path_payload_omitted_chunk_count"] += 1
        wavefront_summary["event_tape_path_payload_omitted_primary_count"] += len(tape)
        wavefront_summary["event_tape_path_payload_omitted_event_count"] += tape.event_count
    wavefront_summary["event_tape_peak_scope"] = (
        "gpu_download_plus_tape_owned_ndarray_v1"
    )
    wavefront_summary["event_tape_peak_bytes"] = max(
        wavefront_summary["event_tape_peak_bytes"],
        tape.peak_bytes,
    )
    commit_started = time.perf_counter()
    counts = _reduce_wavefront_event_tape_ordered(
        tape,
        mesh,
        config,
        receivers,
        receiver_grids,
        optical_summary,
        reflection_summary,
        contribution_summary,
        face_contribution_cache,
        resolved_optical_by_face,
        detailed_contributions,
        stored_paths,
        reducer_stats,
        wavefront_summary,
    )
    wavefront_summary["commit_sec"] += time.perf_counter() - commit_started
    wavefront_summary["total_sec"] += time.perf_counter() - wavefront_started
    return counts


def _try_fused_cpu_transport(
    mesh, origins, directions, powers, source_faces, reflection_seeds,
    receivers, config, resolved_optical_by_face, include_paths,
    intersection_stats, planner_stats, wavefront_summary, bounce_sampling_stats,
    bounce_sampling_enabled,
):
    if config.receiver_diagnostics:
        return None
    if intersection_stats.escape_collector is not None or any(frame.roi_boxes for frame in receivers):
        return None
    requested_mode = os.environ.get("LEAKAGE_CPU_TRANSPORT", "auto")
    if (
        requested_mode not in {"auto", "fused"}
        or (requested_mode == "auto" and not wavefront_summary.get("cpu_transport_auto_requested"))
        or config.compute_backend != "cpu"
        or intersection_stats.requested_provider != "numba_cpu"
        or planner_stats.requested_provider != "numba_cpu"
        or planner_stats.rng_contract != "counter_rng_v2"
        or intersection_stats.native_provider_disabled
        or planner_stats.native_provider_disabled
        or wavefront_summary.get("cpu_transport_disabled", False)
    ):
        return None
    started = time.perf_counter()
    try:
        tables = planner_stats.prepare_counter_face_tables(resolved_optical_by_face)
        if tables is None:
            return None
        if np.any(tables[2] == NATIVE_WAVEFRONT_SCATTER_BSDF):
            wavefront_summary["cpu_transport_selection_reason"] = "bsdf_counter_wavefront"
            return None
        execution = native_cpu_transport.trace_native_cpu_transport(
            mesh, origins, directions, powers, source_faces, reflection_seeds,
            tables, receivers, config, include_paths=include_paths,
            capture_receiver_arrivals=any(frame.shared_measurements for frame in receivers),
            importance_fraction=(
                config.bounce_receiver_importance_fraction
                if bounce_sampling_enabled else 0.0
            ),
        )
    except native_cpu_transport.NativeCpuEventBudgetExceeded:
        raise
    except Exception as exc:
        wavefront_summary["cpu_transport_disabled"] = True
        wavefront_summary["cpu_transport_fallback_count"] = (
            wavefront_summary.get("cpu_transport_fallback_count", 0) + 1
        )
        wavefront_summary["cpu_transport_fallback_reason"] = type(exc).__name__
        return None
    tape = execution.tape
    active_counts = np.bincount(
        tape.terminal_depths, minlength=config.max_depth + 1,
    )[::-1].cumsum()[::-1]
    surface_counts = np.zeros(config.max_depth + 1, dtype=np.int64)
    event_counts = np.diff(tape.offsets)
    wavefront_summary["cpu_transport_record_layout"] = execution.record_layout
    wavefront_summary["cpu_transport_event_pool_capacity"] = max(
        wavefront_summary.get("cpu_transport_event_pool_capacity", 0), execution.event_pool_capacity,
    )
    wavefront_summary["cpu_transport_max_batch_size"] = max(
        wavefront_summary.get("cpu_transport_max_batch_size", 0), len(tape),
    )
    if execution.record_layout == "bounded_actual_event_pool_v1":
        maximum_events = max(
            wavefront_summary.get("cpu_transport_max_observed_events", 0),
            int(np.max(event_counts, initial=0)),
        )
        wavefront_summary["cpu_transport_max_observed_events"] = maximum_events
        wavefront_summary["cpu_transport_adaptive_batch_size"] = bounded_wavefront_batch_size(
            32768, max(0, maximum_events - 1),
        )
    event_depths = np.arange(tape.event_count, dtype=np.int64) - np.repeat(
        tape.offsets[:-1], event_counts,
    )
    if tape.event_count:
        surface_counts[:] = np.bincount(event_depths, minlength=len(surface_counts))
    for depth in np.flatnonzero(active_counts):
        depth_key = str(depth)
        active_count = int(active_counts[depth])
        wavefront_summary["active_ray_count_by_depth"][depth_key] = (
            wavefront_summary["active_ray_count_by_depth"].get(depth_key, 0)
            + active_count
        )
        wavefront_summary["batch_count_by_depth"][depth_key] = (
            wavefront_summary["batch_count_by_depth"].get(depth_key, 0) + 1
        )
        if bounce_sampling_enabled and surface_counts[depth]:
            selected = event_depths == depth
            flags = execution.importance_flags[selected]
            bounce_sampling_stats.record_plan(SimpleNamespace(
                importance_eligible_mask=(flags & 1) != 0,
                importance_directed_mask=(flags & 2) != 0,
                importance_zero_weight_mask=(flags & 4) != 0,
                importance_unsupported_mask=(flags & 8) != 0,
                importance_weights=execution.importance_weights[selected],
            ))
    query_count = int(np.sum(active_counts))
    intersection_stats.native_available = True
    intersection_stats.native_provider_version = execution.numba_version
    intersection_stats.native_scene_build_sec = max(
        intersection_stats.native_scene_build_sec, execution.scene_build_sec,
    )
    intersection_stats.native_attempt_count += 1
    intersection_stats.native_attempt_ray_count += query_count
    intersection_stats.native_success_count += 1
    intersection_stats.native_success_ray_count += query_count
    intersection_stats.native_batch_success_count += 1
    intersection_stats.native_cpu_parallel_batch_count += int(execution.parallel_workers > 1)
    intersection_stats.native_cpu_parallel_max_workers = max(
        intersection_stats.native_cpu_parallel_max_workers, execution.parallel_workers,
    )
    intersection_stats.native_jit_compile_sec += execution.jit_compile_sec
    intersection_stats.batch_count += 1
    intersection_stats.batch_max_size = max(intersection_stats.batch_max_size, len(tape))
    intersection_stats.batch_ray_count += query_count
    if tape.event_count:
        planner_stats.native_available = True
        planner_stats.native_provider_version = execution.numba_version
        planner_stats.logical_row_count += tape.event_count
        planner_stats.native_attempt_count += 1
        planner_stats.native_attempt_row_count += tape.event_count
        planner_stats.native_success_count += 1
        planner_stats.native_success_row_count += tape.event_count
    wavefront_summary["cpu_transport_contract"] = native_cpu_transport.CONTRACT
    wavefront_summary["cpu_transport_timing_scope"] = "intersection_receiver_reflection_combined"
    wavefront_summary["cpu_transport_chunk_count"] = wavefront_summary.get("cpu_transport_chunk_count", 0) + 1
    wavefront_summary["cpu_transport_execute_sec"] = wavefront_summary.get("cpu_transport_execute_sec", 0.0) + execution.execute_sec
    wavefront_summary["cpu_transport_parallel_max_workers"] = max(wavefront_summary.get("cpu_transport_parallel_max_workers", 1), execution.parallel_workers)
    wavefront_summary["cpu_transport_total_sec"] = wavefront_summary.get("cpu_transport_total_sec", 0.0) + time.perf_counter() - started
    wavefront_summary["chunk_count"] += 1
    wavefront_summary["primary_ray_count"] += len(tape)
    wavefront_summary["depth_batch_count"] += int(np.count_nonzero(active_counts))
    wavefront_summary["max_observed_depth"] = max(wavefront_summary["max_observed_depth"], int(np.max(tape.terminal_depths)))
    wavefront_summary["max_active_ray_count"] = max(wavefront_summary["max_active_ray_count"], len(tape))
    wavefront_summary["compacted_ray_count"] += len(tape)
    wavefront_summary["geometry_ray_count"] += query_count
    wavefront_summary["geometry_hit_count"] += tape.event_count
    wavefront_summary["stochastic_primary_ray_count"] += execution.stochastic_primary_count
    wavefront_summary["receiver_dispatch"] = "fused_numba_cpu_v1"
    wavefront_summary["counter_apply_dispatch"] = "fused_numba_cpu_v1"
    return execution


def _trace_multi_bounce_wavefront_soa_batch(
    mesh: TriangleMesh,
    origins: np.ndarray,
    directions: np.ndarray,
    ray_power: float | np.ndarray,
    source_faces: np.ndarray,
    emitter_seed: int,
    primary_start_index: int,
    receivers: List[ReceiverFrame],
    receiver_grids: Dict[str, ReceiverGrid],
    config: RayTraceConfig,
    resolved_optical_by_face: List,
    optical_summary: Dict,
    reflection_summary: Dict,
    contribution_summary: RayTraceContributionSummary,
    face_contribution_cache: List[Optional[Dict]],
    detailed_contributions: bool,
    stored_paths: List[List[RayHit]],
    intersection_stats: _IntersectionDispatchStats,
    planner_stats: _WavefrontPlannerStats,
    reducer_stats: _WavefrontReducerStats,
    wavefront_summary: Dict,
    receiver_importance_geometry: Optional[ReceiverImportanceGeometry],
    bounce_sampling_stats: _BounceSamplingStats,
    bounce_sampling_enabled: bool,
) -> Tuple[int, int, int]:
    escape_collector = intersection_stats.escape_collector
    escape_start = escape_collector.selected_count if escape_collector is not None else 0
    ray_count = len(origins)
    if ray_count == 0:
        return 0, 0, 0
    source_face_values = np.ascontiguousarray(source_faces, dtype=np.int64)
    if source_face_values.shape != (ray_count,):
        raise ValueError("source_faces must have one value per primary ray")
    power_values = _ray_power_values(ray_power, ray_count)

    wavefront_started = time.perf_counter()
    state_init_started = time.perf_counter()
    reflection_seeds = _wavefront_reflection_seeds(
        emitter_seed,
        primary_start_index,
        ray_count,
    )
    wavefront_summary["reflection_seed_dispatch"] = (
        "numpy_splitmix64_batch_v1"
    )
    path_payload_requested = (
        config.store_ray_paths and config.max_stored_paths > 0
    )
    path_payload_enabled = path_payload_requested and (
        config.receiver_diagnostics
        or _stored_path_payload_required(stored_paths, config.max_stored_paths)
    )
    wavefront_summary["event_tape_path_payload_requested"] = (
        TAPE_PATH_PAYLOAD_FULL
        if path_payload_requested
        else TAPE_PATH_PAYLOAD_OMITTED
    )
    if path_payload_requested and not path_payload_enabled:
        wavefront_summary[
            "event_tape_path_payload_suppressed_chunk_count"
        ] += 1
    receiver_normals = (
        np.asarray([frame.normal for frame in receivers], dtype=np.float64)
        if path_payload_enabled
        else None
    )
    sampling_records = {}
    capture_sampling_pdfs = bool(
        path_payload_enabled and config.receiver_diagnostics and bounce_sampling_enabled
    )

    def trace_subranges(batch_size):
        totals = [0, 0, 0]
        for batch_start in range(0, ray_count, batch_size):
            batch_end = min(ray_count, batch_start + batch_size)
            counts = _trace_multi_bounce_wavefront_soa_batch(
                mesh, origins[batch_start:batch_end], directions[batch_start:batch_end],
                power_values[batch_start:batch_end], source_face_values[batch_start:batch_end],
                emitter_seed, primary_start_index + batch_start, receivers, receiver_grids,
                config, resolved_optical_by_face, optical_summary, reflection_summary,
                contribution_summary, face_contribution_cache, detailed_contributions,
                stored_paths, intersection_stats, planner_stats, reducer_stats,
                wavefront_summary, receiver_importance_geometry, bounce_sampling_stats,
                bounce_sampling_enabled,
            )
            for index, count in enumerate(counts):
                totals[index] += count
        return tuple(totals)

    event_budget_exceeded = False
    try:
        native_execution = _try_fused_cpu_transport(
            mesh, origins, directions, power_values, source_face_values, reflection_seeds,
            receivers, config, resolved_optical_by_face, path_payload_enabled,
            intersection_stats, planner_stats, wavefront_summary, bounce_sampling_stats,
            bounce_sampling_enabled,
        )
    except native_cpu_transport.NativeCpuEventBudgetExceeded as exc:
        wavefront_summary["cpu_transport_event_budget_split_count"] = wavefront_summary.get("cpu_transport_event_budget_split_count", 0) + 1
        wavefront_summary["cpu_transport_abandoned_execute_sec"] = wavefront_summary.get("cpu_transport_abandoned_execute_sec", 0.0) + exc.execute_sec
        if ray_count <= 1:
            raise
        event_budget_exceeded = True
    if event_budget_exceeded:
        return trace_subranges((ray_count + 1) // 2)
    if native_execution is not None:
        if len(native_execution.receiver_arrivals):
            tape = native_execution.tape
            detected = tape.terminal_kind_codes == TAPE_TERMINAL_RECEIVER
            for depth in np.unique(tape.terminal_depths[detected]):
                selected = detected & (tape.terminal_depths == depth)
                arrivals = native_execution.receiver_arrivals[selected]
                powers = tape.terminal_received_power_lumen[selected]
                ray_kinds = tape.terminal_ray_kind_codes[selected]
                for measurement in receivers[0].shared_measurements:
                    measurement.record_batch(
                        arrivals, powers, int(depth), ray_kinds,
                    )
        return _commit_wavefront_event_tape(
            native_execution.tape, mesh, config, receivers, receiver_grids,
            optical_summary, reflection_summary, contribution_summary,
            face_contribution_cache, resolved_optical_by_face, detailed_contributions,
            stored_paths, reducer_stats, wavefront_summary, wavefront_started,
            native_execution.materialize_sec, "strict_v1",
            native_execution.validation_sec, native_execution.tape.nbytes,
            "native_owned_materialization_v1",
        )
    safe_batch_size = bounded_wavefront_batch_size(ray_count, config.max_depth)
    if ray_count > safe_batch_size:
        wavefront_summary["cpu_transport_legacy_split_count"] = wavefront_summary.get("cpu_transport_legacy_split_count", 0) + 1
        return trace_subranges(safe_batch_size)
    active = StableActiveRaySoA.initialize(
        origins,
        directions,
        power_values,
        primary_start_index,
        reflection_seeds,
        source_faces=source_face_values,
    )
    tape_builder = PrimaryMajorEventTapeBuilder(
        origins if path_payload_enabled else None,
        directions if path_payload_enabled else None,
        power_values,
        reflection_seeds,
        config.max_depth,
        include_path_payload=path_payload_enabled,
        initial_source_faces=source_face_values,
    )
    reflection_rngs: List[Optional[random.Random]] = [None] * ray_count
    counter_rng_primary_seen = np.zeros(ray_count, dtype=np.bool_)
    state_init_elapsed = time.perf_counter() - state_init_started
    wavefront_summary["state_build_sec"] += state_init_elapsed
    wavefront_summary["state_init_sec"] += state_init_elapsed

    wavefront_summary["chunk_count"] += 1
    wavefront_summary["primary_ray_count"] += ray_count
    wavefront_summary["max_active_ray_count"] = max(
        wavefront_summary["max_active_ray_count"],
        ray_count,
    )
    depth = 0
    while len(active):
        active_count = len(active)
        depth_key = str(depth)
        wavefront_summary["depth_batch_count"] += 1
        wavefront_summary["max_observed_depth"] = max(
            wavefront_summary["max_observed_depth"],
            depth,
        )
        wavefront_summary["active_ray_count_by_depth"][depth_key] = (
            wavefront_summary["active_ray_count_by_depth"].get(depth_key, 0)
            + active_count
        )
        wavefront_summary["batch_count_by_depth"][depth_key] = (
            wavefront_summary["batch_count_by_depth"].get(depth_key, 0) + 1
        )

        receiver_started = time.perf_counter()
        receiver_batch = _find_first_receiver_hits_numeric(
            active.origins,
            active.directions,
            active.powers_lumen,
            receivers,
            config,
            include_points=path_payload_enabled,
        )
        maximum_t = receiver_batch.distances_mm
        wavefront_summary["receiver_dispatch"] = "numpy_numeric_batch_v2"
        wavefront_summary["receiver_sec"] += (
            time.perf_counter() - receiver_started
        )
        ray_batch = IntersectionRayBatch(
            active.origins,
            active.directions,
            min_t=config.epsilon_mm,
            max_t=maximum_t,
            ignore_faces=active.source_faces,
        )
        hit_batch = intersection_stats.intersect_batch(
            mesh,
            ray_batch,
            allow_hybrid_cpu=not (
                depth == 0 and np.any(active.source_faces >= 0)
            ),
        )
        if intersection_stats.receiver_diagnostics is not None:
            intersection_stats.receiver_diagnostics.observe(
                active.origins, active.directions, active.powers_lumen, receivers, config,
                np.where(hit_batch.face_indices >= 0, hit_batch.t, np.inf),
                receiver_batch.receiver_indices, receiver_batch.distances_mm,
                surface_faces=hit_batch.face_indices, mesh=mesh)
        geometry_started = time.perf_counter()
        surface_geometry = hit_batch.materialize_surface_geometry(mesh, ray_batch)
        wavefront_summary["geometry_sec"] += (
            time.perf_counter() - geometry_started
        )
        wavefront_summary["geometry_ray_count"] += active_count
        wavefront_summary["geometry_hit_count"] += surface_geometry.hit_count

        plan_started = time.perf_counter()
        planner_stats.logical_row_count += surface_geometry.hit_count
        if (
            planner_stats.rng_contract == "counter_rng_v2"
            and surface_geometry.hit_count > 0
        ):
            counter_rows = np.flatnonzero(hit_batch.face_indices >= 0)
            counter_faces = hit_batch.face_indices[counter_rows]
            counter_keys = reflection_seeds[
                active.primary_slots[counter_rows]
            ]
            native_plan, native_plan_positions = _plan_counter_wavefront_rows(
                active.directions,
                surface_geometry.points,
                surface_geometry.normals,
                active.powers_lumen,
                counter_rows,
                counter_faces,
                counter_keys,
                depth,
                config,
                resolved_optical_by_face,
                planner_stats,
                receiver_importance_geometry,
                bounce_sampling_enabled,
                capture_sampling_pdfs=capture_sampling_pdfs,
            )
            if native_plan.sampling_pdfs is not None:
                eligible = native_plan.importance_eligible_mask
                slots = active.primary_slots[counter_rows[eligible]]
                if len(slots):
                    sampling_records[depth] = (
                        slots, native_plan.sampling_pdfs[eligible],
                        native_plan.importance_weights[eligible],
                    )
            if bounce_sampling_enabled:
                bounce_sampling_stats.record_plan(native_plan)
        else:
            native_plan, native_plan_positions = (
                _plan_deterministic_wavefront_rows(
                    active.directions,
                    surface_geometry.normals,
                    active.powers_lumen,
                    hit_batch.face_indices,
                    depth,
                    config,
                    resolved_optical_by_face,
                    planner_stats,
                )
            )

        surface_rows = np.flatnonzero(hit_batch.face_indices >= 0)
        surface_event_count = len(surface_rows)
        event_reflected_power = np.empty(surface_event_count, dtype=np.float64)
        event_emitted_power = np.zeros(surface_event_count, dtype=np.float64)
        event_status = np.empty(surface_event_count, dtype=np.uint16)
        event_lobes = np.full(
            surface_event_count,
            TAPE_LOBE_NONE,
            dtype=np.int8,
        )
        continuation_rows = np.empty(surface_event_count, dtype=np.int64)
        continuation_origins = np.empty(
            (surface_event_count, 3),
            dtype=np.float64,
        )
        continuation_directions = np.empty(
            (surface_event_count, 3),
            dtype=np.float64,
        )
        continuation_powers = np.empty(surface_event_count, dtype=np.float64)
        continuation_faces = np.empty(surface_event_count, dtype=np.int64)
        continuation_kinds = np.empty(surface_event_count, dtype=np.int8)
        continuation_count = 0
        blocked_active_rows: List[int] = []
        planning_rows = surface_rows
        counter_positions: Optional[np.ndarray] = None
        if (
            isinstance(native_plan, CounterWavefrontPlanResult)
            and native_plan_positions is not None
            and surface_event_count == len(native_plan)
        ):
            candidate_positions = native_plan_positions[surface_rows]
            if np.array_equal(
                candidate_positions,
                np.arange(surface_event_count, dtype=np.int64),
            ):
                counter_positions = candidate_positions
        if counter_positions is not None:
            # ``counter_rng_v2`` covers every surface row. Apply the immutable
            # row-aligned result without recreating Python decision/sample
            # objects. All masks retain the ascending active-row order, which
            # is also the event-tape and continuation compaction order.
            wavefront_summary["counter_apply_dispatch"] = "numpy_vectorized_v1"
            event_reflected_power[:] = native_plan.reflected_power_lumen[
                counter_positions
            ]
            event_emitted_power[:] = native_plan.emitted_power_lumen[
                counter_positions
            ]
            event_status[:] = native_plan.status_flags[counter_positions]
            native_lobes = native_plan.lobe_codes[counter_positions]
            emitted_event_mask = (event_status & TAPE_STATUS_EMITTED) != 0
            if np.any(emitted_event_mask):
                tape_lobe_lookup = np.asarray(
                    [
                        TAPE_LOBE_SPECULAR,
                        TAPE_LOBE_LAMBERTIAN,
                        TAPE_LOBE_GAUSSIAN,
                        TAPE_LOBE_BSDF,
                    ],
                    dtype=np.int8,
                )
                event_lobes[emitted_event_mask] = tape_lobe_lookup[
                    native_lobes[emitted_event_mask]
                ]

            draw_event_mask = native_plan.rng_draw_counts[counter_positions] > 0
            if np.any(draw_event_mask):
                draw_primary_slots = np.unique(
                    active.primary_slots[surface_rows[draw_event_mask]]
                )
                new_primary_slots = draw_primary_slots[
                    ~counter_rng_primary_seen[draw_primary_slots]
                ]
                counter_rng_primary_seen[new_primary_slots] = True
                wavefront_summary["stochastic_primary_ray_count"] += len(
                    new_primary_slots
                )

            continuation_event_positions = np.flatnonzero(emitted_event_mask)
            continuation_count = len(continuation_event_positions)
            if continuation_count:
                emitted_active_rows = surface_rows[continuation_event_positions]
                emitted_directions = native_plan.emitted_directions[
                    counter_positions[continuation_event_positions]
                ]
                continuation_rows[:continuation_count] = emitted_active_rows
                continuation_directions[:continuation_count] = emitted_directions
                continuation_origins[:continuation_count] = (
                    surface_geometry.points[emitted_active_rows]
                    + emitted_directions * config.epsilon_mm
                )
                continuation_powers[:continuation_count] = event_emitted_power[
                    continuation_event_positions
                ]
                continuation_faces[:continuation_count] = hit_batch.face_indices[
                    emitted_active_rows
                ]
                ray_kind_lookup = np.asarray(
                    [
                        TAPE_RAY_KIND_SPECULAR,
                        TAPE_RAY_KIND_LAMBERTIAN,
                        TAPE_RAY_KIND_GAUSSIAN,
                        TAPE_RAY_KIND_BSDF,
                    ],
                    dtype=np.int8,
                )
                continuation_kinds[:continuation_count] = ray_kind_lookup[
                    event_lobes[continuation_event_positions]
                ]
            blocked_active_rows = surface_rows[~emitted_event_mask].tolist()
            planning_rows = np.empty(0, dtype=np.int64)

        for event_position, active_index_value in enumerate(planning_rows):
            active_index = int(active_index_value)
            face_index = int(hit_batch.face_indices[active_index])
            point = (
                float(surface_geometry.points[active_index, 0]),
                float(surface_geometry.points[active_index, 1]),
                float(surface_geometry.points[active_index, 2]),
            )
            normal = (
                float(surface_geometry.normals[active_index, 0]),
                float(surface_geometry.normals[active_index, 1]),
                float(surface_geometry.normals[active_index, 2]),
            )
            resolved_optical = resolved_optical_by_face[face_index]
            native_position = (
                int(native_plan_positions[active_index])
                if native_plan_positions is not None
                else -1
            )
            if native_plan is not None and native_position >= 0:
                reflected_power = float(
                    native_plan.reflected_power_lumen[native_position]
                )
                decision = _native_wavefront_reflection_decision(
                    native_plan,
                    native_position,
                )
                if isinstance(native_plan, CounterWavefrontPlanResult):
                    primary_slot = int(active.primary_slots[active_index])
                    if (
                        int(native_plan.rng_draw_counts[native_position]) > 0
                        and not counter_rng_primary_seen[primary_slot]
                    ):
                        counter_rng_primary_seen[primary_slot] = True
                        wavefront_summary["stochastic_primary_ray_count"] += 1
            else:
                incoming_direction = (
                    float(active.directions[active_index, 0]),
                    float(active.directions[active_index, 1]),
                    float(active.directions[active_index, 2]),
                )
                reflected_power = (
                    float(active.powers_lumen[active_index])
                    * effective_surface_reflectance(
                        incoming_direction,
                        normal,
                        resolved_optical.profile,
                        config.angle_dependent_reflectance,
                    )
                )
                primary_slot = int(active.primary_slots[active_index])
                reflection_rng_was_unset = reflection_rngs[primary_slot] is None
                decision = _decide_reflection_emission(
                    _wavefront_reflection_rng_soa(
                        primary_slot,
                        depth,
                        reflection_seeds,
                        reflection_rngs,
                        resolved_optical.profile,
                        config,
                        reflected_power,
                    ),
                    incoming_direction,
                    normal,
                    reflected_power,
                    resolved_optical.profile,
                    config,
                    depth,
                )
                if reflection_rng_was_unset and reflection_rngs[primary_slot] is not None:
                    wavefront_summary["stochastic_primary_ray_count"] += 1
            event_reflected_power[event_position] = reflected_power
            event_status[event_position] = _reflection_decision_status_flags(
                decision
            )
            if decision.emission is None:
                blocked_active_rows.append(active_index)
                continue
            reflection_sample, emitted_power = decision.emission
            event_emitted_power[event_position] = emitted_power
            event_lobes[event_position] = _tape_lobe_code(
                reflection_sample.lobe
            )
            reflected_origin = vec_add(
                point,
                vec_mul(reflection_sample.direction, config.epsilon_mm),
            )
            continuation_rows[continuation_count] = active_index
            continuation_origins[continuation_count] = reflected_origin
            continuation_directions[continuation_count] = (
                reflection_sample.direction
            )
            continuation_powers[continuation_count] = emitted_power
            continuation_faces[continuation_count] = face_index
            continuation_kinds[continuation_count] = _tape_ray_kind_code(
                reflection_sample.lobe
            )
            continuation_count += 1

        tape_append_started = time.perf_counter()
        if surface_event_count:
            tape_builder.append_surface_events(
                depth=depth,
                primary_slots=active.primary_slots[surface_rows],
                face_indices=hit_batch.face_indices[surface_rows],
                points=(
                    surface_geometry.points[surface_rows]
                    if path_payload_enabled
                    else None
                ),
                normals=(
                    surface_geometry.normals[surface_rows]
                    if path_payload_enabled
                    else None
                ),
                distances_mm=(
                    hit_batch.t[surface_rows]
                    if path_payload_enabled
                    else None
                ),
                incoming_power_lumen=active.powers_lumen[surface_rows],
                reflected_power_lumen=event_reflected_power,
                emitted_power_lumen=event_emitted_power,
                status_flags=event_status,
                lobe_codes=event_lobes,
                incoming_ray_kind_codes=active.ray_kind_codes[surface_rows],
                _take_ownership=True,
            )

        missed_rows = np.flatnonzero(hit_batch.face_indices < 0)
        missed_receiver_indices = receiver_batch.receiver_indices[missed_rows]
        receiver_mask = missed_receiver_indices >= 0
        receiver_rows = missed_rows[receiver_mask]
        escaped_rows = missed_rows[~receiver_mask]
        if len(receiver_rows):
            receiver_slots = active.primary_slots[receiver_rows]
            receiver_indices = receiver_batch.receiver_indices[receiver_rows]
            if receiver_batch.shared_arrivals is not None:
                arrivals = receiver_batch.shared_arrivals[receiver_rows]
                powers = receiver_batch.received_power_lumen[receiver_rows]
                ray_kinds = active.ray_kind_codes[receiver_rows]
                for measurement in receivers[0].shared_measurements:
                    measurement.record_batch(arrivals, powers, depth, ray_kinds)
            tape_builder.set_receiver_terminals(
                primary_slots=receiver_slots,
                depth=depth,
                current_power_lumen=active.powers_lumen[receiver_rows],
                ray_kind_codes=active.ray_kind_codes[receiver_rows],
                receiver_indices=receiver_indices.astype(np.int32),
                rows=receiver_batch.rows[receiver_rows].astype(np.int32),
                columns=receiver_batch.columns[receiver_rows].astype(np.int32),
                received_power_lumen=receiver_batch.received_power_lumen[
                    receiver_rows
                ],
                points=(
                    receiver_batch.points[receiver_rows]
                    if path_payload_enabled
                    else None
                ),
                normals=(
                    receiver_normals[receiver_indices]
                    if path_payload_enabled
                    else None
                ),
                distances_mm=(
                    receiver_batch.distances_mm[receiver_rows]
                    if path_payload_enabled
                    else None
                ),
                incoming_power_lumen=active.powers_lumen[receiver_rows],
            )
        if len(escaped_rows):
            if escape_collector is not None:
                for row in escaped_rows:
                    escape_collector.record(active.origins[row], active.directions[row], float(active.powers_lumen[row]), depth)
            tape_builder.set_nonreceiver_terminals(
                primary_slots=active.primary_slots[escaped_rows],
                terminal_kind=TAPE_TERMINAL_ESCAPED,
                depth=depth,
                current_power_lumen=active.powers_lumen[escaped_rows],
                ray_kind_codes=active.ray_kind_codes[escaped_rows],
            )
        if blocked_active_rows:
            tape_builder.set_nonreceiver_terminals(
                primary_slots=active.primary_slots[blocked_active_rows],
                terminal_kind=TAPE_TERMINAL_BLOCKED,
                depth=depth,
                current_power_lumen=active.powers_lumen[blocked_active_rows],
                ray_kind_codes=active.ray_kind_codes[blocked_active_rows],
            )
        wavefront_summary["event_tape_append_sec"] += (
            time.perf_counter() - tape_append_started
        )

        state_advance_started = time.perf_counter()
        active = active.compact_continuations(
            continuation_rows[:continuation_count],
            continuation_origins[:continuation_count],
            continuation_directions[:continuation_count],
            continuation_powers[:continuation_count],
            continuation_faces[:continuation_count],
            continuation_kinds[:continuation_count],
        )
        wavefront_summary["state_advance_sec"] += (
            time.perf_counter() - state_advance_started
        )
        wavefront_summary["plan_sec"] += time.perf_counter() - plan_started
        wavefront_summary["compacted_ray_count"] += (
            active_count - continuation_count
        )
        wavefront_summary["max_active_ray_count"] = max(
            wavefront_summary["max_active_ray_count"],
            continuation_count,
        )
        depth += 1

    tape_seal_started = time.perf_counter()
    tape = tape_builder.seal()
    tape_seal_elapsed = time.perf_counter() - tape_seal_started
    if intersection_stats.receiver_diagnostics is not None:
        intersection_stats.receiver_diagnostics.capture_tape(
            tape, receivers, emitter_seed, primary_start_index, planner_stats.rng_contract,
            config, resolved_optical_by_face, receiver_importance_geometry,
            config.bounce_receiver_importance_fraction if bounce_sampling_enabled else 0.0,
            planner_stats.bsdf_packed, planner_stats.bsdf_face_ids, sampling_records)
    counts = _commit_wavefront_event_tape(
        tape, mesh, config, receivers, receiver_grids, optical_summary,
        reflection_summary, contribution_summary, face_contribution_cache,
        resolved_optical_by_face, detailed_contributions, stored_paths,
        reducer_stats, wavefront_summary, wavefront_started, tape_seal_elapsed,
        tape_builder.validation_mode, tape_builder.validation_sec,
        tape_builder.copy_bytes, "builder_owned_materialization_v1",
    )
    if escape_collector is not None:
        accepted = escape_collector.selected_count - escape_start
        counts = (counts[0] + accepted, counts[1], counts[2] - accepted)
    return counts


def _commit_wavefront_event_tape(
    tape, mesh, config, receivers, receiver_grids, optical_summary,
    reflection_summary, contribution_summary, face_contribution_cache,
    resolved_optical_by_face, detailed_contributions, stored_paths,
    reducer_stats, wavefront_summary, wavefront_started, tape_seal_elapsed,
    validation_mode, validation_sec, copy_bytes, copy_contract,
):
    wavefront_summary["event_tape_seal_sec"] += tape_seal_elapsed
    wavefront_summary["event_tape_validation_mode"] = validation_mode
    wavefront_summary["event_tape_validation_sec"] += validation_sec
    wavefront_summary["event_tape_copy_bytes"] += copy_bytes
    wavefront_summary["event_tape_copy_contract"] = copy_contract
    prior_path_payload = wavefront_summary["event_tape_path_payload"]
    if prior_path_payload == "not_used":
        wavefront_summary["event_tape_path_payload"] = tape.path_payload
    elif prior_path_payload != tape.path_payload:
        wavefront_summary["event_tape_path_payload"] = "mixed_v1"
    if tape.path_payload == TAPE_PATH_PAYLOAD_FULL:
        wavefront_summary[
            "event_tape_path_payload_full_chunk_count"
        ] += 1
        wavefront_summary[
            "event_tape_path_payload_full_primary_count"
        ] += len(tape)
        wavefront_summary[
            "event_tape_path_payload_full_event_count"
        ] += tape.event_count
    else:
        wavefront_summary[
            "event_tape_path_payload_omitted_chunk_count"
        ] += 1
        wavefront_summary[
            "event_tape_path_payload_omitted_primary_count"
        ] += len(tape)
        wavefront_summary[
            "event_tape_path_payload_omitted_event_count"
        ] += tape.event_count
    wavefront_summary["event_tape_peak_scope"] = (
        "native_tape_plus_scratch_estimate_v1"
        if copy_contract == "native_owned_materialization_v1"
        else "tape_owned_ndarray_estimate_v2"
    )
    wavefront_summary["plan_sec"] += tape_seal_elapsed
    wavefront_summary["event_count"] += tape.event_count
    wavefront_summary["event_tape_peak_bytes"] = max(
        wavefront_summary["event_tape_peak_bytes"],
        tape.peak_bytes,
    )

    commit_started = time.perf_counter()
    counts = _reduce_wavefront_event_tape_ordered(
        tape,
        mesh,
        config,
        receivers,
        receiver_grids,
        optical_summary,
        reflection_summary,
        contribution_summary,
        face_contribution_cache,
        resolved_optical_by_face,
        detailed_contributions,
        stored_paths,
        reducer_stats,
        wavefront_summary,
    )
    wavefront_summary["commit_sec"] += time.perf_counter() - commit_started
    wavefront_summary["total_sec"] += time.perf_counter() - wavefront_started
    return counts


def _trace_single_bounce_batch(
    mesh: TriangleMesh,
    origins: np.ndarray,
    directions: np.ndarray,
    ray_power: float | np.ndarray,
    source_faces: np.ndarray,
    receivers: List[ReceiverFrame],
    receiver_grids: Dict[str, ReceiverGrid],
    config: RayTraceConfig,
    resolved_optical_by_face: List,
    rng: random.Random,
    optical_summary: Dict,
    reflection_summary: Dict,
    contribution_summary: RayTraceContributionSummary,
    face_contribution_cache: List[Optional[Dict]],
    detailed_contributions: bool,
    stored_paths: List[List[RayHit]],
    intersection_stats: _IntersectionDispatchStats,
) -> Tuple[int, int, int]:
    if config.max_depth > 1:
        raise ValueError("single-bounce batch dispatch requires max_depth <= 1")
    ray_count = len(origins)
    if ray_count == 0:
        return 0, 0, 0
    source_face_values = np.ascontiguousarray(source_faces, dtype=np.int64)
    if source_face_values.shape != (ray_count,):
        raise ValueError("source_faces must have one value per primary ray")
    power_values = _ray_power_values(ray_power, ray_count)

    origin_values: List[Vec3] = [
        tuple(float(value) for value in origin)  # type: ignore[misc]
        for origin in origins
    ]
    direction_values: List[Vec3] = [
        tuple(float(value) for value in direction)  # type: ignore[misc]
        for direction in directions
    ]
    direct_receivers: List[Optional[ReceiverHitCandidate]] = []
    primary_max_t = np.full(ray_count, float("inf"), dtype=np.float64)
    for index, (origin, direction) in enumerate(zip(origin_values, direction_values)):
        candidate = _find_first_receiver_hit(
            origin=origin,
            direction=direction,
            power_lumen=float(power_values[index]),
            source_face=int(source_face_values[index]),
            receivers=receivers,
            grids=receiver_grids,
            config=config,
            depth=0,
            ray_kind="direct",
        )
        direct_receivers.append(candidate)
        if candidate is not None:
            primary_max_t[index] = candidate.distance_mm

    primary_rays = IntersectionRayBatch(
        origins,
        directions,
        min_t=config.epsilon_mm,
        max_t=primary_max_t,
        ignore_faces=source_face_values,
    )
    primary_hits = intersection_stats.intersect_batch(
        mesh,
        primary_rays,
        allow_hybrid_cpu=not np.any(source_face_values >= 0),
    )
    plans: List[_SingleBouncePlan] = []
    reflected_plan_indices: List[int] = []
    reflected_origins: List[Vec3] = []
    reflected_directions: List[Vec3] = []
    reflected_max_t: List[float] = []
    reflected_ignore_faces: List[int] = []

    for index, (origin, direction) in enumerate(zip(origin_values, direction_values)):
        primary_surface_hit = primary_hits.materialize(mesh, primary_rays, index)
        plan = _plan_single_bounce(
            mesh,
            origin,
            direction,
            float(power_values[index]),
            int(source_face_values[index]),
            direct_receivers[index],
            primary_surface_hit,
            receivers,
            receiver_grids,
            config,
            resolved_optical_by_face,
            rng,
        )
        plans.append(plan)
        if plan.reflection_decision is None or plan.reflection_decision.emission is None:
            continue
        assert plan.reflected_origin is not None
        assert primary_surface_hit is not None
        reflection_sample, _ = plan.reflection_decision.emission
        reflected_plan_indices.append(index)
        reflected_origins.append(plan.reflected_origin)
        reflected_directions.append(reflection_sample.direction)
        reflected_max_t.append(
            plan.reflected_receiver.distance_mm
            if plan.reflected_receiver is not None
            else float("inf")
        )
        reflected_ignore_faces.append(primary_surface_hit.face_index)

    if reflected_plan_indices:
        secondary_rays = IntersectionRayBatch(
            np.asarray(reflected_origins, dtype=np.float64),
            np.asarray(reflected_directions, dtype=np.float64),
            min_t=config.epsilon_mm,
            max_t=np.asarray(reflected_max_t, dtype=np.float64),
            ignore_faces=np.asarray(reflected_ignore_faces, dtype=np.int64),
        )
        secondary_hits = intersection_stats.intersect_batch(mesh, secondary_rays)
        for secondary_index, plan_index in enumerate(reflected_plan_indices):
            plans[plan_index].secondary_surface_hit = secondary_hits.materialize(
                mesh,
                secondary_rays,
                secondary_index,
            )

    receiver_hit_count = 0
    surface_hit_count = 0
    terminated_ray_count = 0
    store_path = config.store_ray_paths and config.max_stored_paths > 0
    for plan in plans:
        emitter_event = (
            _emitter_ray_hit(
                plan.source_face,
                plan.origin,
                plan.direction,
                plan.ray_power,
            )
            if store_path
            else None
        )
        path_events = [emitter_event] if emitter_event is not None else []
        counts = _commit_single_bounce_plan(
            mesh,
            plan,
            receiver_grids,
            config,
            resolved_optical_by_face,
            rng,
            optical_summary,
            reflection_summary,
            contribution_summary,
            face_contribution_cache,
            detailed_contributions,
            store_path,
            path_events,
            stored_paths,
        )
        receiver_hit_count += counts[0]
        surface_hit_count += counts[1]
        terminated_ray_count += counts[2]
    return receiver_hit_count, surface_hit_count, terminated_ray_count


def _plan_single_bounce(
    mesh: TriangleMesh,
    origin: Vec3,
    direction: Vec3,
    ray_power: float,
    source_face: int,
    direct_receiver: Optional[ReceiverHitCandidate],
    primary_surface_hit: Optional[HitRecord],
    receivers: List[ReceiverFrame],
    receiver_grids: Dict[str, ReceiverGrid],
    config: RayTraceConfig,
    resolved_optical_by_face: List,
    rng: random.Random,
) -> _SingleBouncePlan:
    plan = _SingleBouncePlan(
        origin=origin,
        direction=direction,
        ray_power=ray_power,
        source_face=source_face,
        direct_receiver=direct_receiver,
        primary_surface_hit=primary_surface_hit,
    )
    if primary_surface_hit is None:
        return plan

    resolved_optical = resolved_optical_by_face[primary_surface_hit.face_index]
    reflected_power = ray_power * effective_surface_reflectance(
        direction,
        primary_surface_hit.normal,
        resolved_optical.profile,
        config.angle_dependent_reflectance,
    )
    plan.reflection_decision = _decide_reflection_emission(
        rng,
        direction,
        primary_surface_hit.normal,
        reflected_power,
        resolved_optical.profile,
        config,
        0,
    )
    if plan.reflection_decision.emission is None:
        return plan

    reflection_sample, emitted_power = plan.reflection_decision.emission
    plan.reflected_origin = vec_add(
        primary_surface_hit.point,
        vec_mul(reflection_sample.direction, config.epsilon_mm),
    )
    plan.reflected_receiver = _find_first_receiver_hit(
        origin=plan.reflected_origin,
        direction=reflection_sample.direction,
        power_lumen=emitted_power,
        source_face=primary_surface_hit.face_index,
        receivers=receivers,
        grids=receiver_grids,
        config=config,
        depth=1,
        ray_kind=reflection_sample.lobe,
    )
    return plan


def _commit_single_bounce_plan(
    mesh: TriangleMesh,
    plan: _SingleBouncePlan,
    receiver_grids: Dict[str, ReceiverGrid],
    config: RayTraceConfig,
    resolved_optical_by_face: List,
    rng: random.Random,
    optical_summary: Dict,
    reflection_summary: Dict,
    contribution_summary: RayTraceContributionSummary,
    face_contribution_cache: List[Optional[Dict]],
    detailed_contributions: bool,
    store_path: bool,
    path_events: List[RayHit],
    stored_paths: List[List[RayHit]],
) -> Tuple[int, int, int]:
    origin = plan.origin
    direction = plan.direction
    ray_power = plan.ray_power
    receiver_candidate = plan.direct_receiver
    surface_hit = plan.primary_surface_hit

    if surface_hit is None:
        if receiver_candidate is None:
            if store_path:
                _store_completed_path(
                    stored_paths, path_events, config.max_stored_paths
                )
            return 0, 0, 1
        _record_receiver_hit(receiver_candidate)
        reflection_summary["direct_receiver_hit_count"] += 1
        reflection_summary["direct_receiver_flux_lumen"] += receiver_candidate.received_power_lumen
        _record_direct_receiver_contribution(
            contribution_summary,
            receiver_candidate,
        )
        if store_path:
            path_events.append(receiver_candidate.to_ray_hit())
            _store_completed_path(
                stored_paths, path_events, config.max_stored_paths
            )
        return 1, 0, 0

    reflection_summary["surface_hit_count"] += 1
    reflection_summary["primary_surface_hit_count"] += 1
    resolved_optical = resolved_optical_by_face[surface_hit.face_index]
    reflected_power = ray_power * effective_surface_reflectance(
        direction,
        surface_hit.normal,
        resolved_optical.profile,
        config.angle_dependent_reflectance,
    )
    surface_contribution = (
        _surface_contribution_for_face(
            contribution_summary,
            mesh,
            surface_hit.face_index,
            face_contribution_cache,
        )
        if detailed_contributions
        else None
    )
    if detailed_contributions:
        _record_surface_hit_contribution(
            contribution_summary,
            surface_contribution,
            0,
            ray_power,
            reflected_power,
        )
    _record_optical_summary(
        optical_summary,
        resolved_optical.profile,
        resolved_optical.source,
        ray_power,
        reflected_power,
    )
    if plan.reflection_decision is None:
        raise RuntimeError("primary surface plan is missing a reflection decision")
    _record_reflection_decision(reflection_summary, plan.reflection_decision)
    reflection_emission = plan.reflection_decision.emission
    if reflection_emission is None:
        if store_path:
            path_events.append(
                _surface_ray_hit(
                    mesh,
                    surface_hit.face_index,
                    surface_hit.point,
                    surface_hit.normal,
                    surface_hit.t,
                    ray_power,
                    reflected_power,
                    depth=0,
                    optical_profile=resolved_optical.profile,
                    optical_source=resolved_optical.source,
                )
            )
            _store_completed_path(
                stored_paths, path_events, config.max_stored_paths
            )
        return 0, 1, 1

    reflection_sample, emitted_power = reflection_emission
    _record_reflection_emission(
        reflection_summary,
        reflection_sample,
        emitted_power,
        1,
    )
    _record_surface_reflection_emission(
        contribution_summary,
        surface_contribution,
        reflection_sample.lobe,
        emitted_power,
        1,
    )
    if store_path:
        path_events.append(
            _surface_ray_hit(
                mesh,
                surface_hit.face_index,
                surface_hit.point,
                surface_hit.normal,
                surface_hit.t,
                ray_power,
                emitted_power,
                depth=0,
                optical_profile=resolved_optical.profile,
                optical_source=resolved_optical.source,
                ray_kind=reflection_sample.lobe,
            )
        )

    reflected_receiver = plan.reflected_receiver
    secondary_surface_hit = plan.secondary_surface_hit
    reflection_summary["max_observed_depth"] = 1

    if secondary_surface_hit is not None:
        reflection_summary["surface_hit_count"] += 1
        secondary_optical = resolved_optical_by_face[secondary_surface_hit.face_index]
        secondary_reflected_power = emitted_power * effective_surface_reflectance(
            reflection_sample.direction,
            secondary_surface_hit.normal,
            secondary_optical.profile,
            config.angle_dependent_reflectance,
        )
        secondary_contribution = (
            _surface_contribution_for_face(
                contribution_summary,
                mesh,
                secondary_surface_hit.face_index,
                face_contribution_cache,
            )
            if detailed_contributions
            else None
        )
        if detailed_contributions:
            _record_surface_hit_contribution(
                contribution_summary,
                secondary_contribution,
                1,
                emitted_power,
                secondary_reflected_power,
            )
        _record_optical_summary(
            optical_summary,
            secondary_optical.profile,
            secondary_optical.source,
            emitted_power,
            secondary_reflected_power,
        )
        _prepare_reflection_emission(
            rng,
            reflection_sample.direction,
            secondary_surface_hit.normal,
            secondary_reflected_power,
            secondary_optical.profile,
            config,
            reflection_summary,
            1,
        )
        _record_reflection_outcome(
            reflection_summary,
            reflection_sample.lobe,
            "blocked",
            1,
        )
        _record_surface_reflection_outcome(
            contribution_summary,
            surface_contribution,
            reflection_sample.lobe,
            "blocked",
            emitted_power,
            1,
        )
        if detailed_contributions:
            _record_secondary_blocker_contribution(
                contribution_summary,
                secondary_contribution,
                reflection_sample.lobe,
                emitted_power,
                1,
            )
        if store_path:
            path_events.append(
                _surface_ray_hit(
                    mesh,
                    secondary_surface_hit.face_index,
                    secondary_surface_hit.point,
                    secondary_surface_hit.normal,
                    secondary_surface_hit.t,
                    emitted_power,
                    secondary_reflected_power,
                    depth=1,
                    optical_profile=secondary_optical.profile,
                    optical_source=secondary_optical.source,
                    ray_kind=reflection_sample.lobe,
                )
            )
            _store_completed_path(
                stored_paths, path_events, config.max_stored_paths
            )
        return 0, 2, 1

    if reflected_receiver is not None:
        _record_receiver_hit(reflected_receiver)
        _record_reflection_outcome(
            reflection_summary,
            reflection_sample.lobe,
            "receiver",
            1,
            reflected_receiver.received_power_lumen,
        )
        _record_reflected_receiver_contribution(
            contribution_summary,
            reflected_receiver,
            reflection_sample.lobe,
            1,
        )
        _record_surface_reflection_outcome(
            contribution_summary,
            surface_contribution,
            reflection_sample.lobe,
            "receiver",
            emitted_power,
            1,
            received_flux_lumen=reflected_receiver.received_power_lumen,
        )
        if store_path:
            path_events.append(reflected_receiver.to_ray_hit())
            _store_completed_path(
                stored_paths, path_events, config.max_stored_paths
            )
        return 1, 1, 0

    _record_reflection_outcome(
        reflection_summary,
        reflection_sample.lobe,
        "escaped",
        1,
    )
    _record_surface_reflection_outcome(
        contribution_summary,
        surface_contribution,
        reflection_sample.lobe,
        "escaped",
        emitted_power,
        1,
    )
    if store_path:
        _store_completed_path(
            stored_paths, path_events, config.max_stored_paths
        )
    return 0, 1, 1


def _iter_primary_emitter_rays(
    mesh: TriangleMesh,
    emitter: EmitterSpec,
    face_weights: List[Tuple[int, float]],
    rng: random.Random,
    seed: int,
    epsilon_mm: float,
):
    if emitter.emitter_type == "face" and uses_angular_aim_area(emitter):
        geometry = build_face_emitter_batch_geometry(mesh, emitter)
        if geometry is None:
            return
        for origins, directions, faces in iter_face_emitter_ray_batches(emitter, geometry, epsilon_mm, seed):
            for origin, direction, face in zip(origins, directions, faces):
                yield tuple(map(float, origin)), tuple(map(float, direction)), int(face)
        return
    if supports_fast_virtual_plane_sampling(emitter):
        for origin_batch, direction_batch in iter_virtual_plane_ray_batches(
            emitter,
            epsilon_mm,
            seed,
        ):
            for index in range(len(origin_batch)):
                origin_values = origin_batch[index]
                direction_values = direction_batch[index]
                yield (
                    (
                        float(origin_values[0]),
                        float(origin_values[1]),
                        float(origin_values[2]),
                    ),
                    (
                        float(direction_values[0]),
                        float(direction_values[1]),
                        float(direction_values[2]),
                    ),
                    -1,
                )
        return
    for _ in range(emitter.ray_count):
        if emitter.emitter_type == "face":
            yield _sample_face_emitter_ray(
                mesh,
                emitter,
                face_weights,
                rng,
                epsilon_mm,
            )
        else:
            yield _sample_virtual_plane_emitter_ray(
                emitter,
                rng,
                epsilon_mm,
            )


def _empty_reflection_summary(config: RayTraceConfig) -> Dict:
    return {
        "enabled": config.max_depth >= 1,
        "implemented_max_depth": config.max_depth,
        "termination_mode": config.termination_mode,
        "min_energy_lumen": config.min_energy if config.min_energy_basis == "absolute_lumen" else None,
        "min_energy_basis": config.min_energy_basis,
        "max_observed_depth": 0,
        "surface_hit_count": 0,
        "primary_surface_hit_count": 0,
        "reflection_attempt_count": 0,
        "reflection_emitted_count": 0,
        "reflection_receiver_hit_count": 0,
        "reflection_blocked_count": 0,
        "reflection_continued_count": 0,
        "reflection_escaped_count": 0,
        "reflection_below_energy_count": 0,
        "reflection_disabled_count": 0,
        "depth_limit_count": 0,
        "roulette_terminated_count": 0,
        "roulette_survived_count": 0,
        "direct_receiver_hit_count": 0,
        "direct_receiver_flux_lumen": 0.0,
        "reflected_receiver_flux_lumen": 0.0,
        "depths": {},
        "lobes": {
            lobe: {
                "emitted_count": 0,
                "emitted_flux_lumen": 0.0,
                "receiver_hit_count": 0,
                "receiver_flux_lumen": 0.0,
                "blocked_count": 0,
                "continued_count": 0,
                "escaped_count": 0,
            }
            for lobe in ("specular", "lambertian", "gaussian", "bsdf")
        },
    }


def _empty_count_flux() -> Dict[str, float]:
    return {"hit_count": 0, "flux_lumen": 0.0}


def _empty_lobe_contribution() -> Dict[str, float]:
    return {
        "emitted_count": 0,
        "emitted_flux_lumen": 0.0,
        "receiver_hit_count": 0,
        "receiver_flux_lumen": 0.0,
        "blocked_count": 0,
        "blocked_flux_lumen": 0.0,
        "continued_count": 0,
        "continued_flux_lumen": 0.0,
        "escaped_count": 0,
        "escaped_flux_lumen": 0.0,
    }


def _empty_depth_contribution() -> Dict[str, float]:
    return {
        "surface_hit_count": 0,
        "surface_incident_flux_lumen": 0.0,
        "reflection_emitted_count": 0,
        "reflection_emitted_flux_lumen": 0.0,
        "receiver_hit_count": 0,
        "receiver_flux_lumen": 0.0,
        "blocked_count": 0,
        "blocked_flux_lumen": 0.0,
        "continued_count": 0,
        "continued_flux_lumen": 0.0,
        "escaped_count": 0,
        "escaped_flux_lumen": 0.0,
        "secondary_block_count": 0,
        "secondary_blocked_flux_lumen": 0.0,
    }


def _depth_contribution(entries: Dict[str, Dict], depth: int) -> Dict:
    depth_key = str(depth)
    entry = entries.get(depth_key)
    if entry is None:
        entry = _empty_depth_contribution()
        entries[depth_key] = entry
    return entry


def _receiver_depth_contribution(entries: Dict[str, Dict], depth: int) -> Dict:
    depth_key = str(depth)
    entry = entries.get(depth_key)
    if entry is None:
        entry = _empty_count_flux()
        entries[depth_key] = entry
    return entry


def _reflection_depth_summary(summary: Dict, depth: int) -> Dict:
    depth_key = str(depth)
    entry = summary["depths"].get(depth_key)
    if entry is None:
        entry = {
            "emitted_count": 0,
            "emitted_flux_lumen": 0.0,
            "receiver_hit_count": 0,
            "receiver_flux_lumen": 0.0,
            "blocked_count": 0,
            "continued_count": 0,
            "escaped_count": 0,
        }
        summary["depths"][depth_key] = entry
    return entry


def _empty_receiver_contribution(receiver_id: str) -> Dict:
    return {
        "receiver_id": receiver_id,
        "direct": _empty_count_flux(),
        "reflected": _empty_count_flux(),
        "total": _empty_count_flux(),
        "lobes": {
            lobe: _empty_count_flux()
            for lobe in ("specular", "lambertian", "gaussian", "bsdf")
        },
        "depths": {},
    }


def _empty_surface_contribution(
    target_id: str,
    component_id: Optional[str] = None,
    material_id: Optional[str] = None,
) -> Dict:
    contribution = {
        "target_id": target_id,
        "surface_hit_count": 0,
        "surface_incident_flux_lumen": 0.0,
        "surface_reflectable_flux_lumen": 0.0,
        "primary_hit_count": 0,
        "incident_flux_lumen": 0.0,
        "reflectable_flux_lumen": 0.0,
        "reflection_emitted_count": 0,
        "reflection_emitted_flux_lumen": 0.0,
        "receiver_hit_count": 0,
        "receiver_flux_lumen": 0.0,
        "reflection_blocked_count": 0,
        "reflection_blocked_flux_lumen": 0.0,
        "continued_count": 0,
        "continued_flux_lumen": 0.0,
        "secondary_block_count": 0,
        "secondary_blocked_flux_lumen": 0.0,
        "escaped_count": 0,
        "escaped_flux_lumen": 0.0,
        "lobes": {
            lobe: _empty_lobe_contribution()
            for lobe in ("specular", "lambertian", "gaussian", "bsdf")
        },
        "depths": {},
    }
    if component_id is not None:
        contribution["component_id"] = component_id
    if material_id is not None:
        contribution["material_id"] = material_id
    return contribution


def _empty_contribution_summary(
    receivers: List[ReceiverSpec],
) -> RayTraceContributionSummary:
    return RayTraceContributionSummary(
        receivers={
            receiver.receiver_id: _empty_receiver_contribution(receiver.receiver_id)
            for receiver in receivers
            if receiver.enabled
        },
        lobes={
            lobe: _empty_lobe_contribution()
            for lobe in ("specular", "lambertian", "gaussian", "bsdf")
        },
    )


def _surface_contribution_for_face(
    summary: RayTraceContributionSummary,
    mesh: TriangleMesh,
    face_index: int,
    cache: List[Optional[Dict]],
) -> Dict:
    cached = cache[face_index]
    if cached is not None:
        return cached
    metadata = mesh.metadata(face_index)
    component_id = metadata.get("component_id")
    if component_id is None:
        component_id = metadata.get("step_component_id")
    material_id = mesh.material_id(face_index) or "unassigned"
    component_key = str(component_id) if component_id is not None else "unassigned"
    face_key = str(face_index)
    contribution = _empty_surface_contribution(
        face_key,
        component_id=component_key,
        material_id=str(material_id),
    )
    summary.faces[face_key] = contribution
    cache[face_index] = contribution
    return contribution


def _record_surface_hit_contribution(
    summary: RayTraceContributionSummary,
    contribution: Dict,
    depth: int,
    incident_flux_lumen: float,
    reflectable_flux_lumen: float,
) -> None:
    contribution["surface_hit_count"] += 1
    contribution["surface_incident_flux_lumen"] += incident_flux_lumen
    contribution["surface_reflectable_flux_lumen"] += reflectable_flux_lumen
    if depth == 0:
        contribution["primary_hit_count"] += 1
        contribution["incident_flux_lumen"] += incident_flux_lumen
        contribution["reflectable_flux_lumen"] += reflectable_flux_lumen
    surface_depth = _depth_contribution(contribution["depths"], depth)
    surface_depth["surface_hit_count"] += 1
    surface_depth["surface_incident_flux_lumen"] += incident_flux_lumen


def _record_surface_reflection_emission(
    summary: RayTraceContributionSummary,
    contribution: Optional[Dict],
    lobe: str,
    emitted_flux_lumen: float,
    depth: int,
) -> None:
    global_lobe = summary.lobes[lobe]
    global_lobe["emitted_count"] += 1
    global_lobe["emitted_flux_lumen"] += emitted_flux_lumen
    if contribution is None:
        depth_entry = _depth_contribution(summary.depths, depth)
        depth_entry["reflection_emitted_count"] += 1
        depth_entry["reflection_emitted_flux_lumen"] += emitted_flux_lumen
        return
    contribution["reflection_emitted_count"] += 1
    contribution["reflection_emitted_flux_lumen"] += emitted_flux_lumen
    lobe_contribution = contribution["lobes"][lobe]
    lobe_contribution["emitted_count"] += 1
    lobe_contribution["emitted_flux_lumen"] += emitted_flux_lumen
    depth_entry = _depth_contribution(contribution["depths"], depth)
    depth_entry["reflection_emitted_count"] += 1
    depth_entry["reflection_emitted_flux_lumen"] += emitted_flux_lumen


def _record_surface_reflection_outcome(
    summary: RayTraceContributionSummary,
    contribution: Optional[Dict],
    lobe: str,
    outcome: str,
    flux_lumen: float,
    depth: int,
    received_flux_lumen: Optional[float] = None,
) -> None:
    global_lobe = summary.lobes[lobe]
    outcome_flux_lumen = (
        received_flux_lumen
        if outcome == "receiver" and received_flux_lumen is not None
        else flux_lumen
    )
    if outcome == "receiver":
        global_lobe["receiver_hit_count"] += 1
        global_lobe["receiver_flux_lumen"] += outcome_flux_lumen
    elif outcome == "blocked":
        global_lobe["blocked_count"] += 1
        global_lobe["blocked_flux_lumen"] += flux_lumen
    elif outcome == "continued":
        global_lobe["continued_count"] += 1
        global_lobe["continued_flux_lumen"] += flux_lumen
    else:
        global_lobe["escaped_count"] += 1
        global_lobe["escaped_flux_lumen"] += flux_lumen
    if contribution is None:
        depth_entry = _depth_contribution(summary.depths, depth)
        if outcome == "receiver":
            depth_entry["receiver_hit_count"] += 1
            depth_entry["receiver_flux_lumen"] += outcome_flux_lumen
        elif outcome == "blocked":
            depth_entry["blocked_count"] += 1
            depth_entry["blocked_flux_lumen"] += flux_lumen
        elif outcome == "continued":
            depth_entry["continued_count"] += 1
            depth_entry["continued_flux_lumen"] += flux_lumen
        else:
            depth_entry["escaped_count"] += 1
            depth_entry["escaped_flux_lumen"] += flux_lumen
        return
    lobe_contribution = contribution["lobes"][lobe]
    if outcome == "receiver":
        contribution["receiver_hit_count"] += 1
        contribution["receiver_flux_lumen"] += outcome_flux_lumen
        lobe_contribution["receiver_hit_count"] += 1
        lobe_contribution["receiver_flux_lumen"] += outcome_flux_lumen
    elif outcome == "blocked":
        contribution["reflection_blocked_count"] += 1
        contribution["reflection_blocked_flux_lumen"] += flux_lumen
        lobe_contribution["blocked_count"] += 1
        lobe_contribution["blocked_flux_lumen"] += flux_lumen
    elif outcome == "continued":
        contribution["continued_count"] += 1
        contribution["continued_flux_lumen"] += flux_lumen
        lobe_contribution["continued_count"] += 1
        lobe_contribution["continued_flux_lumen"] += flux_lumen
    else:
        contribution["escaped_count"] += 1
        contribution["escaped_flux_lumen"] += flux_lumen
        lobe_contribution["escaped_count"] += 1
        lobe_contribution["escaped_flux_lumen"] += flux_lumen
    depth_entry = _depth_contribution(contribution["depths"], depth)
    if outcome == "receiver":
        depth_entry["receiver_hit_count"] += 1
        depth_entry["receiver_flux_lumen"] += outcome_flux_lumen
    elif outcome == "blocked":
        depth_entry["blocked_count"] += 1
        depth_entry["blocked_flux_lumen"] += flux_lumen
    elif outcome == "continued":
        depth_entry["continued_count"] += 1
        depth_entry["continued_flux_lumen"] += flux_lumen
    else:
        depth_entry["escaped_count"] += 1
        depth_entry["escaped_flux_lumen"] += flux_lumen


def _record_secondary_blocker_contribution(
    summary: RayTraceContributionSummary,
    contribution: Dict,
    lobe: str,
    blocked_flux_lumen: float,
    depth: int,
) -> None:
    contribution["secondary_block_count"] += 1
    contribution["secondary_blocked_flux_lumen"] += blocked_flux_lumen
    lobe_contribution = contribution["lobes"][lobe]
    lobe_contribution["blocked_count"] += 1
    lobe_contribution["blocked_flux_lumen"] += blocked_flux_lumen
    depth_entry = _depth_contribution(contribution["depths"], depth)
    depth_entry["secondary_block_count"] += 1
    depth_entry["secondary_blocked_flux_lumen"] += blocked_flux_lumen


def _finalize_surface_contributions(
    summary: RayTraceContributionSummary,
) -> None:
    summary.components = {}
    summary.materials = {}
    for face_contribution in summary.faces.values():
        _merge_depth_contributions(summary.depths, face_contribution["depths"])
        component_id = face_contribution["component_id"]
        material_id = face_contribution["material_id"]
        component = summary.components.setdefault(
            component_id,
            _empty_surface_contribution(component_id),
        )
        material = summary.materials.setdefault(
            material_id,
            _empty_surface_contribution(material_id),
        )
        _merge_surface_contribution(component, face_contribution)
        _merge_surface_contribution(material, face_contribution)


def _merge_depth_contributions(target: Dict[str, Dict], source: Dict[str, Dict]) -> None:
    for depth, source_depth in source.items():
        target_depth = _depth_contribution(target, int(depth))
        for field_name, value in source_depth.items():
            target_depth[field_name] += value


def _merge_surface_contribution(target: Dict, source: Dict) -> None:
    for field_name in (
        "surface_hit_count",
        "surface_incident_flux_lumen",
        "surface_reflectable_flux_lumen",
        "primary_hit_count",
        "incident_flux_lumen",
        "reflectable_flux_lumen",
        "reflection_emitted_count",
        "reflection_emitted_flux_lumen",
        "receiver_hit_count",
        "receiver_flux_lumen",
        "reflection_blocked_count",
        "reflection_blocked_flux_lumen",
        "continued_count",
        "continued_flux_lumen",
        "secondary_block_count",
        "secondary_blocked_flux_lumen",
        "escaped_count",
        "escaped_flux_lumen",
    ):
        target[field_name] += source[field_name]
    for lobe, source_lobe in source["lobes"].items():
        target_lobe = target["lobes"][lobe]
        for field_name, value in source_lobe.items():
            target_lobe[field_name] += value
    for depth, source_depth in source["depths"].items():
        target_depth = target["depths"].setdefault(depth, _empty_depth_contribution())
        for field_name, value in source_depth.items():
            target_depth[field_name] += value


def _record_direct_receiver_contribution(
    summary: RayTraceContributionSummary,
    candidate: ReceiverHitCandidate,
) -> None:
    receiver = summary.receivers[candidate.receiver_id]
    flux_lumen = candidate.received_power_lumen
    summary.direct_receiver_hit_count += 1
    summary.direct_receiver_flux_lumen += flux_lumen
    receiver["direct"]["hit_count"] += 1
    receiver["direct"]["flux_lumen"] += flux_lumen
    receiver["total"]["hit_count"] += 1
    receiver["total"]["flux_lumen"] += flux_lumen
    receiver_depth = _receiver_depth_contribution(receiver["depths"], 0)
    receiver_depth["hit_count"] += 1
    receiver_depth["flux_lumen"] += flux_lumen
    depth_entry = _depth_contribution(summary.depths, 0)
    depth_entry["receiver_hit_count"] += 1
    depth_entry["receiver_flux_lumen"] += flux_lumen


def _record_reflected_receiver_contribution(
    summary: RayTraceContributionSummary,
    candidate: ReceiverHitCandidate,
    lobe: str,
    depth: int,
) -> None:
    receiver = summary.receivers[candidate.receiver_id]
    flux_lumen = candidate.received_power_lumen
    summary.reflected_receiver_hit_count += 1
    summary.reflected_receiver_flux_lumen += flux_lumen
    receiver["reflected"]["hit_count"] += 1
    receiver["reflected"]["flux_lumen"] += flux_lumen
    receiver["total"]["hit_count"] += 1
    receiver["total"]["flux_lumen"] += flux_lumen
    receiver["lobes"][lobe]["hit_count"] += 1
    receiver["lobes"][lobe]["flux_lumen"] += flux_lumen
    receiver_depth = _receiver_depth_contribution(receiver["depths"], depth)
    receiver_depth["hit_count"] += 1
    receiver_depth["flux_lumen"] += flux_lumen


def _prepare_reflection_emission(
    rng: random.Random,
    incoming: Vec3,
    normal: Vec3,
    reflected_power_lumen: float,
    profile: OpticalProfile,
    config: RayTraceConfig,
    summary: Dict,
    depth: int,
) -> Optional[Tuple[ReflectionSample, float]]:
    if depth >= config.max_depth:
        summary["depth_limit_count"] += 1
        summary["reflection_disabled_count"] += 1
        return None
    summary["reflection_attempt_count"] += 1
    emitted_power_lumen = reflected_power_lumen
    if config.min_energy > 0.0 and reflected_power_lumen < config.min_energy:
        if config.termination_mode == "threshold":
            summary["reflection_below_energy_count"] += 1
            return None
        survival_probability = max(
            0.0,
            min(1.0, reflected_power_lumen / config.min_energy),
        )
        if rng.random() >= survival_probability:
            summary["reflection_below_energy_count"] += 1
            summary["roulette_terminated_count"] += 1
            return None
        summary["roulette_survived_count"] += 1
        emitted_power_lumen = config.min_energy
    reflection_sample = sample_reflection_direction(rng, incoming, normal, profile)
    if reflection_sample is None:
        summary["reflection_disabled_count"] += 1
        return None
    return reflection_sample, emitted_power_lumen


def _decide_reflection_emission(
    rng: random.Random,
    incoming: Vec3,
    normal: Vec3,
    reflected_power_lumen: float,
    profile: OpticalProfile,
    config: RayTraceConfig,
    depth: int,
) -> _ReflectionDecision:
    if depth >= config.max_depth:
        return _ReflectionDecision(depth_limited=True, disabled=True)
    decision = _ReflectionDecision(attempted=True)
    emitted_power_lumen = reflected_power_lumen
    if config.min_energy > 0.0 and reflected_power_lumen < config.min_energy:
        if config.termination_mode == "threshold":
            decision.below_energy = True
            return decision
        survival_probability = max(
            0.0,
            min(1.0, reflected_power_lumen / config.min_energy),
        )
        if rng.random() >= survival_probability:
            decision.below_energy = True
            decision.roulette_terminated = True
            return decision
        decision.roulette_survived = True
        emitted_power_lumen = config.min_energy
    reflection_sample = sample_reflection_direction(rng, incoming, normal, profile)
    if reflection_sample is None:
        decision.disabled = True
        return decision
    decision.emission = (reflection_sample, emitted_power_lumen)
    return decision


def _record_reflection_decision(
    summary: Dict,
    decision: _ReflectionDecision,
) -> None:
    if decision.attempted:
        summary["reflection_attempt_count"] += 1
    if decision.depth_limited:
        summary["depth_limit_count"] += 1
    if decision.below_energy:
        summary["reflection_below_energy_count"] += 1
    if decision.roulette_terminated:
        summary["roulette_terminated_count"] += 1
    if decision.roulette_survived:
        summary["roulette_survived_count"] += 1
    if decision.disabled:
        summary["reflection_disabled_count"] += 1


def _record_reflection_emission(
    summary: Dict,
    reflection_sample: ReflectionSample,
    reflected_power_lumen: float,
    depth: int,
) -> None:
    summary["reflection_emitted_count"] += 1
    lobe_summary = summary["lobes"][reflection_sample.lobe]
    lobe_summary["emitted_count"] += 1
    lobe_summary["emitted_flux_lumen"] += reflected_power_lumen
    depth_entry = _reflection_depth_summary(summary, depth)
    depth_entry["emitted_count"] += 1
    depth_entry["emitted_flux_lumen"] += reflected_power_lumen


def _record_reflection_outcome(
    summary: Dict,
    lobe: str,
    outcome: str,
    depth: int,
    received_power_lumen: float = 0.0,
) -> None:
    lobe_summary = summary["lobes"][lobe]
    if outcome == "receiver":
        summary["reflection_receiver_hit_count"] += 1
        summary["reflected_receiver_flux_lumen"] += received_power_lumen
        lobe_summary["receiver_hit_count"] += 1
        lobe_summary["receiver_flux_lumen"] += received_power_lumen
    elif outcome == "blocked":
        summary["reflection_blocked_count"] += 1
        lobe_summary["blocked_count"] += 1
    elif outcome == "continued":
        summary["reflection_continued_count"] += 1
        lobe_summary["continued_count"] += 1
    else:
        summary["reflection_escaped_count"] += 1
        lobe_summary["escaped_count"] += 1
    depth_entry = _reflection_depth_summary(summary, depth)
    if outcome == "receiver":
        depth_entry["receiver_hit_count"] += 1
        depth_entry["receiver_flux_lumen"] += received_power_lumen
    elif outcome == "blocked":
        depth_entry["blocked_count"] += 1
    elif outcome == "continued":
        depth_entry["continued_count"] += 1
    else:
        depth_entry["escaped_count"] += 1


def _surface_ray_hit(
    mesh: TriangleMesh,
    face_index: int,
    point: Vec3,
    normal: Vec3,
    distance_mm: float,
    incoming_power_lumen: float,
    outgoing_power_lumen: float,
    depth: int,
    optical_profile: Optional[OpticalProfile] = None,
    optical_source: Optional[str] = None,
    ray_kind: Optional[str] = None,
) -> RayHit:
    metadata = mesh.metadata(face_index)
    component_id = metadata.get("component_id")
    return RayHit(
        face_index=face_index,
        component_id=int(component_id) if component_id is not None else None,
        material_id=mesh.material_id(face_index) or None,
        point=point,
        normal=normal,
        distance_mm=distance_mm,
        incoming_energy_lumen=incoming_power_lumen,
        outgoing_energy_lumen=outgoing_power_lumen,
        depth=depth,
        event_type="surface",
        optical_profile_id=optical_profile.profile_id if optical_profile is not None else None,
        reflectance=(None
                     if optical_profile is not None and optical_profile.bsdf_asset_id
                     else optical_profile.reflectance if optical_profile is not None else None),
        scatter_model=("bsdf" if optical_profile is not None and optical_profile.bsdf_asset_id
                       else optical_profile.scatter_model if optical_profile is not None else None),
        optical_assignment_source=optical_source,
        ray_kind=ray_kind,
    )


def _record_optical_summary(
    summary: Dict,
    profile: OpticalProfile,
    source: str,
    incoming_power_lumen: float,
    reflected_power_lumen: float,
) -> None:
    summary["surface_hit_count"] += 1
    if profile.profile_id == UNASSIGNED_PROFILE_ID:
        summary["unassigned_surface_hit_count"] += 1
    profile_hits = summary["profile_hits"]
    entry = profile_hits.setdefault(
        profile.profile_id,
        {
            "profile_id": profile.profile_id,
            "source": source,
            "hit_count": 0,
            "reflectance": profile.reflectance,
            "specular_ratio": profile.specular_ratio,
            "diffuse_ratio": profile.diffuse_ratio,
            "scatter_model": profile.scatter_model,
            "incoming_flux_lumen": 0.0,
            "potential_reflected_flux_lumen": 0.0,
        },
    )
    entry["hit_count"] += 1
    entry["incoming_flux_lumen"] += incoming_power_lumen
    entry["potential_reflected_flux_lumen"] += reflected_power_lumen
    _update_bsdf_optical_metadata(entry, profile)


def _update_bsdf_optical_metadata(entry: Dict, profile: OpticalProfile) -> None:
    if profile.bsdf_asset_id:
        entry["scatter_model"] = "bsdf"
        entry["bsdf_asset_id"] = profile.bsdf_asset_id
        entry["reflectance_basis"] = "incident_flux_weighted_RT"
        entry["reflectance"] = (entry["potential_reflected_flux_lumen"] / entry["incoming_flux_lumen"]
                                if entry["incoming_flux_lumen"] > 0 else 0.)
        entry["specular_ratio"] = None
        entry["diffuse_ratio"] = None


def _build_receiver_frame(receiver: ReceiverSpec) -> ReceiverFrame:
    columns, rows = receiver.resolution
    frame_fields = {
        "half_width": receiver.width_mm * 0.5,
        "half_height": receiver.height_mm * 0.5,
        "inverse_width": 1.0 / receiver.width_mm,
        "inverse_height": 1.0 / receiver.height_mm,
        "minimum_acceptance_cosine": math.cos(
            math.radians(receiver.acceptance_angle_deg)
        ),
        "columns": columns,
        "rows": rows,
    }
    # normal_flip mirrors EmitterSpec.normal_flip's handling in
    # _sample_*_emitter_ray - the receiving side is decided here (not on
    # the frontend), so the flip has to be applied to the same normal the
    # hit test actually uses, not just to whatever gets displayed in the
    # placement preview.
    def flipped(normal: Vec3) -> Vec3:
        return vec_mul(normal, -1.0) if receiver.normal_flip else normal

    if receiver.u_axis is not None and receiver.v_axis is not None:
        u_axis = vec_norm(receiver.u_axis)
        v_axis = vec_norm(receiver.v_axis)
        return ReceiverFrame(
            receiver=receiver,
            normal=flipped(vec_norm(receiver.normal)),
            u_axis=u_axis,
            v_axis=v_axis,
            **frame_fields,
        )
    normal = vec_norm(receiver.normal)
    reference = (0.0, 0.0, 1.0)
    if abs(vec_dot(normal, reference)) > 0.95:
        reference = (0.0, 1.0, 0.0)
    u_axis = vec_norm(vec_cross(reference, normal))
    v_axis = vec_norm(vec_cross(normal, u_axis))
    return ReceiverFrame(
        receiver=receiver,
        normal=flipped(normal),
        u_axis=u_axis,
        v_axis=v_axis,
        **frame_fields,
    )


def _build_receiver_importance_geometry(
    receiver_frames: List[ReceiverFrame],
    *,
    full_rectangle: bool = False,
) -> Optional[ReceiverImportanceGeometry]:
    if not receiver_frames:
        return None
    return ReceiverImportanceGeometry(
        centers=np.asarray(
            [frame.receiver.center for frame in receiver_frames],
            dtype=np.float64,
        ),
        normals=np.asarray(
            [frame.normal for frame in receiver_frames],
            dtype=np.float64,
        ),
        u_axes=np.asarray(
            [frame.u_axis for frame in receiver_frames],
            dtype=np.float64,
        ),
        v_axes=np.asarray(
            [frame.v_axis for frame in receiver_frames],
            dtype=np.float64,
        ),
        half_widths=np.asarray(
            [frame.half_width for frame in receiver_frames],
            dtype=np.float64,
        ),
        half_heights=np.asarray(
            [frame.half_height for frame in receiver_frames],
            dtype=np.float64,
        ),
        minimum_cosines=np.asarray(
            [frame.minimum_acceptance_cosine for frame in receiver_frames],
            dtype=np.float64,
        ),
        full_rectangle=full_rectangle,
    )


def _gpu_resident_receiver_vectors(
    receiver_frames: List[ReceiverFrame],
    attribute: str,
) -> np.ndarray:
    values = np.asarray(
        [getattr(frame, attribute) for frame in receiver_frames],
        dtype=np.float64,
    )
    return np.ascontiguousarray(values.reshape((-1, 3)), dtype=np.float64)


def _build_gpu_resident_wavefront_context(
    mesh: TriangleMesh,
    receiver_frames: List[ReceiverFrame],
    resolved_optical_by_face: List,
) -> GpuResidentWavefrontContext:
    palette_tables = (
        resolved_optical_by_face.numeric_tables(scatter_codes_from_names)
        if isinstance(resolved_optical_by_face, ResolvedOpticalFaces) else None
    )
    bsdf, bsdf_ids = pack_bsdf_profiles([resolved.profile for resolved in resolved_optical_by_face])
    scene, pair_prepare_sec, _ = pair_scene_backend.prepare_pair_scene(mesh)
    context = GpuResidentWavefrontContext(
        scene=scene,
        bsdf=bsdf, bsdf_indices=bsdf_ids,
        triangle_normals=mesh.prepared_triangle_normals(),
        face_reflectance=palette_tables[0] if palette_tables is not None else np.asarray(
            [resolved.profile.reflectance for resolved in resolved_optical_by_face],
            dtype=np.float64,
        ),
        face_roughness=palette_tables[1] if palette_tables is not None else np.asarray(
            [resolved.profile.roughness for resolved in resolved_optical_by_face],
            dtype=np.float64,
        ),
        face_scatter=palette_tables[2] if palette_tables is not None else scatter_codes_from_names(
            ("bsdf" if resolved.profile.bsdf_asset_id else resolved.profile.scatter_model)
            for resolved in resolved_optical_by_face
        ),
        face_specular_ratio=palette_tables[3] if palette_tables is not None else np.asarray(
            [
                resolved.profile.specular_ratio
                for resolved in resolved_optical_by_face
            ],
            dtype=np.float64,
        ),
        face_gaussian_sigma_deg=palette_tables[4] if palette_tables is not None else np.asarray(
            [
                resolved.profile.gaussian_sigma_deg
                for resolved in resolved_optical_by_face
            ],
            dtype=np.float64,
        ),
        receiver_centers=np.ascontiguousarray(
            np.asarray(
                [frame.receiver.center for frame in receiver_frames],
                dtype=np.float64,
            ).reshape((-1, 3)),
            dtype=np.float64,
        ),
        receiver_normals=_gpu_resident_receiver_vectors(
            receiver_frames,
            "normal",
        ),
        receiver_u_axes=_gpu_resident_receiver_vectors(
            receiver_frames,
            "u_axis",
        ),
        receiver_v_axes=_gpu_resident_receiver_vectors(
            receiver_frames,
            "v_axis",
        ),
        receiver_half_widths=np.asarray(
            [frame.half_width for frame in receiver_frames],
            dtype=np.float64,
        ),
        receiver_half_heights=np.asarray(
            [frame.half_height for frame in receiver_frames],
            dtype=np.float64,
        ),
        receiver_inverse_widths=np.asarray(
            [frame.inverse_width for frame in receiver_frames],
            dtype=np.float64,
        ),
        receiver_inverse_heights=np.asarray(
            [frame.inverse_height for frame in receiver_frames],
            dtype=np.float64,
        ),
        receiver_minimum_cosines=np.asarray(
            [frame.minimum_acceptance_cosine for frame in receiver_frames],
            dtype=np.float64,
        ),
        receiver_columns=np.asarray(
            [frame.columns for frame in receiver_frames],
            dtype=np.int32,
        ),
        receiver_rows=np.asarray(
            [frame.rows for frame in receiver_frames],
            dtype=np.int32,
        ),
    )
    context._pair_scene_prepare_sec = pair_prepare_sec
    return context


def _build_emitter_face_weights(mesh: TriangleMesh, face_indices: List[int]) -> List[Tuple[int, float]]:
    weighted: List[Tuple[int, float]] = []
    total_area = 0.0
    for face_index in face_indices:
        if face_index < 0 or face_index >= len(mesh.faces):
            continue
        area = max(0.0, mesh.area(face_index))
        if area <= 0.0:
            continue
        total_area += area
        weighted.append((face_index, total_area))
    if total_area <= 0.0:
        return []
    return [(face_index, cumulative / total_area) for face_index, cumulative in weighted]


def _choose_weighted_face(face_weights: List[Tuple[int, float]], rng: random.Random) -> Optional[int]:
    if not face_weights:
        return None
    value = rng.random()
    for face_index, cumulative in face_weights:
        if value <= cumulative:
            return face_index
    return face_weights[-1][0]


def _sample_face_emitter_ray(
    mesh: TriangleMesh,
    emitter: EmitterSpec,
    face_weights: List[Tuple[int, float]],
    rng: random.Random,
    epsilon_mm: float,
) -> Optional[Tuple[Vec3, Vec3, int]]:
    if uses_angular_aim_area(emitter):
        geometry = build_face_emitter_batch_geometry(mesh, emitter)
        if geometry is None:
            return None
        origins, directions, faces = next(iter_face_emitter_ray_batches(
            replace(emitter, ray_count=1), geometry, epsilon_mm, rng.getrandbits(32),
        ))
        return tuple(map(float, origins[0])), tuple(map(float, directions[0])), int(faces[0])
    face_index = _choose_weighted_face(face_weights, rng)
    if face_index is None:
        return None
    a, b, c = mesh.face_vertices(face_index)
    r1 = rng.random()
    r2 = rng.random()
    sqrt_r1 = math.sqrt(r1)
    point = (
        (1.0 - sqrt_r1) * a[0] + sqrt_r1 * (1.0 - r2) * b[0] + sqrt_r1 * r2 * c[0],
        (1.0 - sqrt_r1) * a[1] + sqrt_r1 * (1.0 - r2) * b[1] + sqrt_r1 * r2 * c[1],
        (1.0 - sqrt_r1) * a[2] + sqrt_r1 * (1.0 - r2) * b[2] + sqrt_r1 * r2 * c[2],
    )
    if emitter.aim is not None and emitter.aim.enabled:
        origin, direction = sample_aim_ray(rng, point, emitter.aim, epsilon_mm)
        return origin, direction, face_index
    normal = emitter.custom_normal if emitter.normal_mode == "custom" and emitter.custom_normal is not None else mesh.normal(face_index)
    normal = vec_norm(normal)
    if emitter.normal_flip:
        normal = vec_mul(normal, -1.0)
    if emitter.emission_direction == "both" and rng.random() < 0.5:
        normal = vec_mul(normal, -1.0)
    direction = _sample_emitter_direction(rng, emitter, normal)
    origin = vec_add(point, vec_mul(normal, epsilon_mm))
    return origin, direction, face_index


def _sample_virtual_plane_emitter_ray(
    emitter: EmitterSpec,
    rng: random.Random,
    epsilon_mm: float,
) -> Optional[Tuple[Vec3, Vec3, int]]:
    if uses_angular_aim_area(emitter):
        origins, directions = next(iter_virtual_plane_ray_batches(
            replace(emitter, ray_count=1), epsilon_mm, rng.getrandbits(32),
        ))
        return tuple(map(float, origins[0])), tuple(map(float, directions[0])), -1
    if (
        emitter.center is None
        or emitter.u_axis is None
        or emitter.v_axis is None
        or emitter.width_mm is None
        or emitter.height_mm is None
    ):
        return None
    u_axis = vec_norm(emitter.u_axis)
    raw_v = vec_add(emitter.v_axis, vec_mul(u_axis, -vec_dot(emitter.v_axis, u_axis)))
    if math.sqrt(vec_dot(raw_v, raw_v)) <= 1e-12:
        return None
    v_axis = vec_norm(raw_v)
    normal = vec_norm(vec_cross(u_axis, v_axis))
    if emitter.normal_flip:
        normal = vec_mul(normal, -1.0)
    if emitter.emission_direction == "both" and rng.random() < 0.5:
        normal = vec_mul(normal, -1.0)
    if emitter.surface_construction == "polygon_auto" and len(emitter.polygon_vertices) >= 3:
        point = _sample_polygon_point(emitter.polygon_vertices, rng)
        if point is None:
            return None
    else:
        u_offset = (rng.random() - 0.5) * emitter.width_mm
        v_offset = (rng.random() - 0.5) * emitter.height_mm
        point = vec_add(
            emitter.center,
            vec_add(vec_mul(u_axis, u_offset), vec_mul(v_axis, v_offset)),
        )
    if emitter.aim is not None and emitter.aim.enabled:
        origin, direction = sample_aim_ray(rng, point, emitter.aim, epsilon_mm)
        return origin, direction, -1
    direction = _sample_emitter_direction(rng, emitter, normal)
    origin = vec_add(point, vec_mul(normal, epsilon_mm))
    return origin, direction, -1


def _sample_polygon_point(vertices: List[Vec3], rng: random.Random) -> Optional[Vec3]:
    origin = vertices[0]
    weighted_triangles: List[Tuple[Vec3, Vec3, float]] = []
    total_area = 0.0
    for index in range(1, len(vertices) - 1):
        first = vertices[index]
        second = vertices[index + 1]
        cross = vec_cross(vec_add(first, vec_mul(origin, -1.0)), vec_add(second, vec_mul(origin, -1.0)))
        area = 0.5 * math.sqrt(vec_dot(cross, cross))
        if area <= 1e-12:
            continue
        total_area += area
        weighted_triangles.append((first, second, total_area))
    if total_area <= 1e-12:
        return None
    target = rng.random() * total_area
    first, second, _ = weighted_triangles[-1]
    for triangle_first, triangle_second, cumulative_area in weighted_triangles:
        if target <= cumulative_area:
            first, second = triangle_first, triangle_second
            break
    root = math.sqrt(rng.random())
    second_weight = root * rng.random()
    first_weight = root - second_weight
    origin_weight = 1.0 - root
    return (
        origin_weight * origin[0] + first_weight * first[0] + second_weight * second[0],
        origin_weight * origin[1] + first_weight * first[1] + second_weight * second[1],
        origin_weight * origin[2] + first_weight * first[2] + second_weight * second[2],
    )


def _sample_emitter_direction(rng: random.Random, emitter: EmitterSpec, normal: Vec3) -> Vec3:
    if emitter.direction_distribution == "isotropic":
        return random_unit_vector(rng)
    if emitter.direction_distribution == "gaussian":
        return _sample_gaussian_cone(rng, normal, emitter.gaussian_sigma_deg)
    return _sample_cosine_weighted_hemisphere(rng, normal)


def _orthonormal_basis(normal: Vec3) -> Tuple[Vec3, Vec3, Vec3]:
    w = vec_norm(normal)
    helper = (0.0, 0.0, 1.0)
    if abs(vec_dot(w, helper)) > 0.95:
        helper = (0.0, 1.0, 0.0)
    u = vec_norm(vec_cross(helper, w))
    v = vec_norm(vec_cross(w, u))
    return u, v, w


def _sample_cosine_weighted_hemisphere(rng: random.Random, normal: Vec3) -> Vec3:
    u_axis, v_axis, w_axis = _orthonormal_basis(normal)
    r1 = rng.random()
    r2 = rng.random()
    radius = math.sqrt(r1)
    phi = 2.0 * math.pi * r2
    x = radius * math.cos(phi)
    y = radius * math.sin(phi)
    z = math.sqrt(max(0.0, 1.0 - r1))
    return vec_norm(
        vec_add(
            vec_add(vec_mul(u_axis, x), vec_mul(v_axis, y)),
            vec_mul(w_axis, z),
        )
    )


def _sample_gaussian_cone(rng: random.Random, normal: Vec3, sigma_deg: float) -> Vec3:
    u_axis, v_axis, w_axis = _orthonormal_basis(normal)
    sigma_rad = math.radians(max(1e-6, sigma_deg))
    theta = abs(rng.gauss(0.0, sigma_rad))
    theta = min(theta, math.pi * 0.5)
    phi = rng.uniform(0.0, 2.0 * math.pi)
    sin_t = math.sin(theta)
    direction = vec_add(
        vec_add(vec_mul(u_axis, sin_t * math.cos(phi)), vec_mul(v_axis, sin_t * math.sin(phi))),
        vec_mul(w_axis, math.cos(theta)),
    )
    return vec_norm(direction)


def _emitter_ray_hit(source_face: int, origin: Vec3, direction: Vec3, power_lumen: float) -> RayHit:
    return RayHit(
        face_index=source_face,
        component_id=None,
        material_id=None,
        point=origin,
        normal=direction,
        distance_mm=0.0,
        incoming_energy_lumen=power_lumen,
        outgoing_energy_lumen=power_lumen,
        depth=0,
        event_type="emitter",
        ray_kind="direct",
    )


def _find_first_receiver_hit(
    origin: Vec3,
    direction: Vec3,
    power_lumen: float,
    source_face: int,
    receivers: List[ReceiverFrame],
    grids: Dict[str, ReceiverGrid],
    config: RayTraceConfig,
    depth: int = 0,
    ray_kind: str = "direct",
) -> Optional[ReceiverHitCandidate]:
    best_candidate: Optional[ReceiverHitCandidate] = None
    best_distance = float("inf")
    origin_x, origin_y, origin_z = origin
    direction_x, direction_y, direction_z = direction
    for frame in receivers:
        receiver = frame.receiver
        normal_x, normal_y, normal_z = frame.normal
        denom = (
            direction_x * normal_x
            + direction_y * normal_y
            + direction_z * normal_z
        )
        if abs(denom) < 1e-12:
            continue
        center_x, center_y, center_z = receiver.center
        t = (
            (center_x - origin_x) * normal_x
            + (center_y - origin_y) * normal_y
            + (center_z - origin_z) * normal_z
        ) / denom
        if t <= config.epsilon_mm:
            continue
        if t >= best_distance:
            continue
        point_x = origin_x + direction_x * t
        point_y = origin_y + direction_y * t
        point_z = origin_z + direction_z * t
        if frame.roi_boxes:
            from .roi_scope import receiver_roi_mask
            if not receiver_roi_mask([(point_x, point_y, point_z)], frame.normal, frame.roi_boxes)[0]:
                continue
        local_x = point_x - center_x
        local_y = point_y - center_y
        local_z = point_z - center_z
        u_axis_x, u_axis_y, u_axis_z = frame.u_axis
        v_axis_x, v_axis_y, v_axis_z = frame.v_axis
        u = local_x * u_axis_x + local_y * u_axis_y + local_z * u_axis_z
        v = local_x * v_axis_x + local_y * v_axis_y + local_z * v_axis_z
        if (
            u < -frame.half_width
            or u > frame.half_width
            or v < -frame.half_height
            or v > frame.half_height
        ):
            continue
        cos_accept = max(
            0.0,
            -(
                direction_x * normal_x
                + direction_y * normal_y
                + direction_z * normal_z
            ),
        )
        if cos_accept < frame.minimum_acceptance_cosine:
            continue
        coordinate_scale = (
            abs(t) + abs(origin_x) + abs(origin_y) + abs(origin_z)
            + abs(center_x) + abs(center_y) + abs(center_z)
        )
        col = receiver_bin_index(
            u, frame.half_width, frame.inverse_width, frame.columns, coordinate_scale,
        )
        row = receiver_bin_index(
            v, frame.half_height, frame.inverse_height, frame.rows, coordinate_scale,
        )
        # Geometric plane intersection already accounts for projected-area
        # incidence. Acceptance cosine is a gate, not a second power weight.
        received_power = power_lumen
        best_distance = t
        best_candidate = ReceiverHitCandidate(
            grid=grids[receiver.receiver_id],
            row=row,
            column=col,
            received_power_lumen=received_power,
            point=(point_x, point_y, point_z),
            normal=frame.normal,
            distance_mm=t,
            incoming_power_lumen=power_lumen,
            receiver_id=receiver.receiver_id,
            depth=depth,
            ray_kind=ray_kind,
            shared_measurements=frame.shared_measurements,
            shared_arrival=(cos_accept, u, v, coordinate_scale) if frame.shared_measurements else None,
        )

    return best_candidate


def _record_receiver_hit(candidate: ReceiverHitCandidate) -> None:
    _record_receiver_grid_hit(candidate.grid, candidate.row, candidate.column, candidate.received_power_lumen)
    if candidate.shared_arrival is not None:
        for measurement in candidate.shared_measurements:
            measurement.record(candidate.shared_arrival, candidate.received_power_lumen,
                               candidate.depth, candidate.ray_kind)


def _record_receiver_grid_hit(grid: ReceiverGrid, row: int, column: int, power: float) -> None:
    grid.flux_lumen[row][column] += power
    grid.hit_count += 1
    squared_power = power**2
    grid.flux_squared_lumen2 += squared_power
    grid.flux_squared_lumen2_grid[row][column] += squared_power


def _build_direct_metrics(
    grids: List[ReceiverGrid],
    config: RayTraceConfig,
    sample_count: int = 0,
    receivers: Optional[List[ReceiverSpec]] = None,
) -> Dict[str, Dict[str, object]]:
    metrics: Dict[str, Dict[str, object]] = {}
    receiver_by_id = {
        receiver.receiver_id: receiver for receiver in (receivers or [])
    }
    for grid in grids:
        values = [value for row in grid.flux_lumen for value in row]
        bin_area_m2 = grid.bin_area_mm2 * 1e-6
        nit_values = [
            config.k_abs * config.k_brdf * (flux / max(bin_area_m2, 1e-18)) / math.pi
            for flux in values
        ]
        sorted_nits = sorted(nit_values)
        peak = max(nit_values) if nit_values else 0.0
        mean = sum(nit_values) / float(len(nit_values)) if nit_values else 0.0
        if sorted_nits:
            p95_index = min(len(sorted_nits) - 1, int(math.ceil(0.95 * len(sorted_nits))) - 1)
            p95 = sorted_nits[p95_index]
        else:
            p95 = 0.0
        receiver = receiver_by_id.get(grid.receiver_id)
        acceptance_half_angle_deg = min(
            90.0,
            max(0.0, receiver.acceptance_angle_deg if receiver else 90.0),
        )
        # The receiver grid already contains only rays admitted by its
        # acceptance gate.  Dividing irradiance by the projected solid angle
        # converts that accepted cone flux to cone-averaged radiance.  The
        # projected solid angle is pi*sin(alpha)^2 and becomes pi at 90 deg,
        # so the legacy hemisphere-based luminance remains unchanged there.
        projected_solid_angle_sr = max(
            math.pi * math.sin(math.radians(acceptance_half_angle_deg)) ** 2,
            1e-18,
        )
        cone_multiplier = math.pi / projected_solid_angle_sr
        cone_peak = peak * cone_multiplier
        cone_mean = mean * cone_multiplier
        cone_p95 = p95 * cone_multiplier
        area_above_zero = sum(1 for value in values if value > 0.0) * grid.bin_area_mm2
        total_flux = sum(values)
        def relative_error_percent(flux_sum: float, squared_sum: float) -> float:
            if (sample_count <= 1 or not math.isfinite(flux_sum)
                    or not math.isfinite(squared_sum) or flux_sum <= 0.0 or squared_sum <= 0.0):
                return 100.0
            relative_variance = max(
                0.0,
                (sample_count * squared_sum / (flux_sum * flux_sum) - 1.0)
                / (sample_count - 1),
            )
            return math.sqrt(relative_variance) * 100.0

        error_estimate_percent = relative_error_percent(
            total_flux, grid.flux_squared_lumen2
        )
        peak_threshold = max(values, default=0.0) * 0.05
        peak_area_flux = 0.0
        peak_area_squared_flux = 0.0
        peak_area_moments_available = True
        for row_index, row in enumerate(grid.flux_lumen):
            for column_index, flux in enumerate(row):
                if flux >= peak_threshold and flux > 0.0:
                    peak_area_flux += flux
                    squared_flux = grid.flux_squared_lumen2_grid[row_index][column_index]
                    if math.isfinite(squared_flux) and squared_flux > 0.0:
                        peak_area_squared_flux += squared_flux
                    else:
                        peak_area_moments_available = False
        peak_area_error_estimate_percent = (
            relative_error_percent(peak_area_flux, peak_area_squared_flux)
            if peak_area_moments_available else None
        )
        peak_flux = max(values, default=0.0)
        peak_cells = [
            (row_index, column_index)
            for row_index, row in enumerate(grid.flux_lumen)
            for column_index, flux in enumerate(row)
            if flux == peak_flux and flux > 0.0
        ]
        peak_squared_values = [
            grid.flux_squared_lumen2_grid[row_index][column_index]
            for row_index, column_index in peak_cells
        ]
        peak_moments_available = (
            sample_count > 1
            and bool(peak_squared_values)
            and all(math.isfinite(value) and value > 0.0 for value in peak_squared_values)
        )
        peak_error_estimate_percent = (
            max(relative_error_percent(peak_flux, value) for value in peak_squared_values)
            if peak_moments_available else None
        )
        peak_effective_sample_count = (
            min(peak_flux * peak_flux / value for value in peak_squared_values)
            if peak_moments_available else 0.0
        )
        minimum_convergence_hits = 30
        receiver_hit_rate = (
            grid.hit_count / float(sample_count) if sample_count > 0 else 0.0
        )
        estimated_rays_for_minimum_hits = (
            int(math.ceil(sample_count * minimum_convergence_hits / grid.hit_count))
            if sample_count > 0 and grid.hit_count > 0
            else None
        )
        if grid.hit_count <= 0:
            statistical_quality = "no_hits"
        elif grid.hit_count < minimum_convergence_hits:
            statistical_quality = "insufficient_hits"
        else:
            statistical_quality = "estimated"
        heatmap_bin_count = len(values)
        heatmap_hits_per_bin = (
            grid.hit_count / float(heatmap_bin_count)
            if heatmap_bin_count > 0
            else 0.0
        )
        minimum_usable_heatmap_hits_per_bin = 5.0
        recommended_heatmap_hit_count = int(
            math.ceil(heatmap_bin_count * minimum_usable_heatmap_hits_per_bin)
        )
        estimated_rays_for_usable_heatmap = (
            int(
                math.ceil(
                    sample_count
                    * recommended_heatmap_hit_count
                    / grid.hit_count
                )
            )
            if sample_count > 0 and grid.hit_count > 0
            else None
        )
        if grid.hit_count <= 0:
            heatmap_quality = "no_hits"
        elif heatmap_hits_per_bin < 1.0:
            heatmap_quality = "sparse"
        elif heatmap_hits_per_bin < minimum_usable_heatmap_hits_per_bin:
            heatmap_quality = "noisy"
        elif heatmap_hits_per_bin < 20.0:
            heatmap_quality = "usable"
        else:
            heatmap_quality = "stable"
        metrics[grid.receiver_id] = {
            "peak_nit_est": peak,
            "mean_nit_est": mean,
            "p95_nit_est": p95,
            "cone_peak_nit_est": cone_peak,
            "cone_mean_nit_est": cone_mean,
            "cone_p95_nit_est": cone_p95,
            "cone_projected_solid_angle_sr": projected_solid_angle_sr,
            "cone_acceptance_half_angle_deg": acceptance_half_angle_deg,
            "total_flux_lumen": total_flux,
            "hit_count": float(grid.hit_count),
            "area_above_zero_mm2": area_above_zero,
            "error_estimate_percent": error_estimate_percent,
            "peak_area_error_estimate_percent": peak_area_error_estimate_percent,
            "peak_error_estimate_percent": peak_error_estimate_percent,
            "peak_effective_sample_count": peak_effective_sample_count,
            "peak_statistical_quality": (
                "no_hits" if not peak_cells else
                "unavailable" if not peak_moments_available else
                "insufficient_samples" if peak_effective_sample_count < 30.0 else
                "estimated"
            ),
            "error_estimate_sample_count": float(sample_count),
            "receiver_hit_rate": receiver_hit_rate,
            "minimum_convergence_hits": float(minimum_convergence_hits),
            "estimated_rays_for_minimum_hits": estimated_rays_for_minimum_hits,
            "statistical_quality": statistical_quality,
            "heatmap_bin_count": float(heatmap_bin_count),
            "heatmap_hits_per_bin": heatmap_hits_per_bin,
            "minimum_usable_heatmap_hits_per_bin": (
                minimum_usable_heatmap_hits_per_bin
            ),
            "recommended_heatmap_hit_count": float(
                recommended_heatmap_hit_count
            ),
            "estimated_rays_for_usable_heatmap": (
                estimated_rays_for_usable_heatmap
            ),
            "heatmap_quality": heatmap_quality,
        }
    return metrics
    summary = RunResultSummary(
        run_id=run_id,
        total_rays=total_rays,
        hit_count=hit_count,
        max_depth=engine_input.config.max_depth,
        runtime_sec=runtime,
        metadata={
            "source_file": engine_input.source_file,
            "project": engine_input.project_name,
            "k_abs": engine_input.config.k_abs,
            "k_brdf": engine_input.config.k_brdf,
            "seed": engine_input.config.seed,
            "gap_rules": len(engine_input.gap_rules),
            "synthetic_geometry": engine_input.source_is_synthetic,
            "import_note": engine_input.import_note,
        },
    )
    return SimulationOutput(
        run_id=run_id,
        project_name=engine_input.project_name,
        source_file=engine_input.source_file,
        summary=summary,
        receiver_metrics=metrics,
        mesh_info={
            "face_count": len(engine_input.mesh.faces),
            "vertex_count": len(engine_input.mesh.vertices),
            "receiver_count": len(engine_input.receivers),
            "emitter_count": len(engine_input.emitters),
            "gap_applied": len(gap_samples),
        },
        emitter_count=len(engine_input.emitters),
        gap_rule_count=len(engine_input.gap_rules),
    )


def _trace_path(
    mesh: TriangleMesh,
    origin: Vec3,
    direction: Vec3,
    energy: float,
    max_depth: int,
    materials: Dict[str, MaterialProfile],
    rng: random.Random,
    gap_samples: Dict[int, GapSample],
    face_to_receiver: Dict[int, str],
    receiver_area: Dict[str, float],
    receiver_irradiance: Dict[str, float],
    receiver_hits: Dict[str, int],
) -> int:
    cur_origin = origin
    cur_dir = vec_norm(direction)
    cur_energy = energy
    hit_count = 0
    for depth in range(max_depth + 1):
        hit = mesh.intersect_ray(cur_origin, cur_dir)
        if hit is None:
            break
        face_idx = hit.face_index
        normal = hit.normal
        material_id = mesh.material_id(face_idx)
        material = materials.get(material_id)
        if material is None:
            break

        if face_idx in face_to_receiver:
            receiver_id = face_to_receiver[face_idx]
            dist2 = max(1e-6, hit.t * hit.t)
            cos_theta = clamp01(max(0.0, -vec_dot(cur_dir, normal)))
            area = max(1e-6, receiver_area.get(receiver_id, 1.0))
            irradiance = cur_energy * cos_theta / dist2 / area
            receiver_irradiance[receiver_id] += irradiance
            receiver_hits[receiver_id] += 1
            hit_count += 1
            return hit_count

        if face_idx in gap_samples:
            gap = gap_samples[face_idx]
            if rng.random() < gap.transmissive:
                cur_origin = vec_add(hit.point, vec_mul(cur_dir, 1e-4))
                cur_energy *= (gap.transmissive * 0.95 + 0.02)
                continue

        if depth >= max_depth:
            break

        reflect_ratio = max(0.0, material.reflectance_total - material.absorption_ratio)
        if reflect_ratio <= 0.0:
            break

        reflected = vec_reflect(cur_dir, normal)
        if material.roughness > 0.001:
            jitter_axis = _random_unit_on_hemisphere(rng, normal)
            reflected = vec_norm(vec_add(reflected, vec_mul(jitter_axis, material.roughness)))
        cur_origin = vec_add(hit.point, vec_mul(normal, 1e-4))
        cur_dir = vec_norm(reflected)
        cur_energy *= reflect_ratio
    return hit_count


def _emit_from_face(mesh: TriangleMesh, emitter: EmitterConfig, rng: random.Random):
    if emitter.face_index is None or emitter.face_index >= len(mesh.faces):
        return None
    a, b, c = mesh.face_vertices(emitter.face_index)
    u = math.sqrt(rng.random())
    v = rng.random() * (1.0 - u)
    p = (
        a[0] + (b[0] - a[0]) * u + (c[0] - a[0]) * v,
        a[1] + (b[1] - a[1]) * u + (c[1] - a[1]) * v,
        a[2] + (b[2] - a[2]) * u + (c[2] - a[2]) * v,
    )
    n = mesh.normal(emitter.face_index)
    d = _sample_direction(rng, emitter.direction_distribution, n, emitter.direction_mode)
    return p, d


def _emit_from_box(emitter: EmitterConfig, rng: random.Random):
    if emitter.box_min is None or emitter.box_max is None:
        return None
    xmin, ymin, zmin = emitter.box_min
    xmax, ymax, zmax = emitter.box_max
    p = (
        rng.uniform(xmin, xmax),
        rng.uniform(ymin, ymax),
        rng.uniform(zmin, zmax),
    )
    n_hint = emitter.normal_hint if emitter.normal_hint is not None else (0.0, 0.0, 1.0)
    d = _sample_direction(rng, emitter.direction_distribution, n_hint, emitter.direction_mode)
    return p, d


def _emit_from_sphere(emitter: EmitterConfig, rng: random.Random):
    if emitter.sphere_center is None or emitter.sphere_radius is None:
        return None
    center = emitter.sphere_center
    r = emitter.sphere_radius
    x, y, z = random_unit_vector(rng)
    p = (center[0] + x * r, center[1] + y * r, center[2] + z * r)
    n_hint = emitter.normal_hint if emitter.normal_hint is not None else (0.0, 1.0, 0.0)
    d = _sample_direction(rng, emitter.direction_distribution, n_hint, emitter.direction_mode)
    return p, d


def _sample_direction(rng: random.Random, distribution: str, normal: Vec3, mode: str) -> Vec3:
    if distribution == "uniform_toward_normal":
        return _random_unit_on_hemisphere(rng, normal)
    if distribution == "random_cosine":
        return _random_unit_on_hemisphere(rng, normal)
    if mode == "toward_receiver":
        return _random_unit_on_hemisphere(rng, normal)
    return random_unit_vector(rng)


def _random_unit_on_hemisphere(rng: random.Random, normal: Vec3) -> Vec3:
    vec = random_unit_vector(rng)
    if vec_dot(vec, normal) < 0.0:
        vec = (-vec[0], -vec[1], -vec[2])
    return vec


def _build_receiver_area(mesh: TriangleMesh, receivers: List[ReceiverPatchConfig]) -> Dict[str, float]:
    area: Dict[str, float] = {r.receiver_id: 0.0 for r in receivers}
    for receiver in receivers:
        total = 0.0
        for face_idx in receiver.face_indices:
            total += mesh.area(face_idx)
        area[receiver.receiver_id] = max(1e-6, total)
    return area


def _build_face_to_receiver_map(receivers: List[ReceiverPatchConfig]) -> Dict[int, str]:
    mapping: Dict[int, str] = {}
    for receiver in receivers:
        for face_idx in receiver.face_indices:
            mapping[face_idx] = receiver.receiver_id
    return mapping


def _build_metrics(
    receiver_area: Dict[str, float],
    receiver_irradiance: Dict[str, float],
    receiver_hits: Dict[str, int],
    config: RunConfig,
) -> List[ReceiverMetrics]:
    metrics: List[ReceiverMetrics] = []
    p95_ratio = 0.95
    for receiver_id in sorted(receiver_area.keys()):
        area = receiver_area[receiver_id]
        irradiance = receiver_irradiance[receiver_id]
        hit_count = receiver_hits[receiver_id]
        luminance_rel = irradiance * config.k_brdf
        nits = luminance_rel * config.k_abs
        metrics.append(
            ReceiverMetrics(
                receiver_id=receiver_id,
                irradiance_sum=irradiance,
                peak_nit=nits,
                mean_nit=nits,
                p95_nit=nits * p95_ratio,
                area_mm2=area,
                area_above_threshold=max(0.0, min(area, area * clamp01(irradiance))),
                rays_hit=hit_count,
            )
        )
    return metrics
