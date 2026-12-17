from __future__ import annotations

import hashlib
import inspect
import json
import math
import os
import re
import shutil
import sys
import tempfile
import threading
import time
import traceback
import uuid
from array import array
from contextvars import copy_context
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Optional, Protocol

from leakage_simulator.raytrace_bridge import (
    PreparedTraceGeometry,
    build_direct_trace_input,
    build_prepared_trace_geometry,
    validate_trace_request_before_geometry,
)
from leakage_simulator.bsdf_guard import validate_bsdf_request
from leakage_simulator.raytracer import run_direct_ray_trace
from leakage_simulator.api.receiver_passes import (
    receiver_pass_count,
    requested_receiver_pass_count,
    trace_receiver_passes,
)
from leakage_simulator.roi import build_scene_payload
from leakage_simulator.section_cap import build_section_cap_contours
from leakage_simulator.composite_scene import merge_scene_meshes, merge_scene_payloads
from leakage_simulator.bitsam_package import (
    CumulativeByteBudget,
    MAX_WORKSPACE_BYTES,
    MAX_WORKSPACE_CASES,
    PACKAGE_SCHEMA,
    WORKSPACE_FORMAT,
    WORKSPACE_SCHEMA,
    compare_face_bindings,
    extract_package,
    extract_workspace_package,
    mesh_identity,
    package_expanded_size,
    package_schema,
    read_json,
    read_scene_cache,
    scene_geometry_signature,
    write_package,
    write_workspace_package,
)
from leakage_simulator.server_diagnostics import log_event, request_id


def _trace_result_checks(result: dict[str, Any]) -> dict[str, Any]:
    if not result:
        return {}
    config = result.get("config") or {}
    grids = []
    for index, grid in enumerate(result.get("receiver_grids") or [], start=1):
        digest = hashlib.sha256()
        row_totals = []
        for row in grid["flux_lumen"]:
            values = array("d", row)
            row_totals.append(math.fsum(values))
            if sys.byteorder != "little":
                values.byteswap()
            digest.update(values)
        grids.append({
            "receiver_index": index,
            "resolution": grid["resolution"],
            "hits": grid["hit_count"],
            "flux_lumen": math.fsum(row_totals),
            "heatmap_fp64_le_sha256": digest.hexdigest(),
        })
    return {
        "result_total_rays": result.get("total_rays"),
        "receiver_hit_count": result.get("receiver_hit_count"),
        "surface_hit_count": result.get("surface_hit_count"),
        "terminated_ray_count": result.get("terminated_ray_count"),
        "seed": config.get("seed"),
        "max_depth": config.get("max_depth"),
        "emitter_types": sorted({item["emitter_type"] for item in result.get("emitters") or []
                                 if item.get("enabled", True) and item.get("emitter_type")}),
        "receivers": grids,
    }


def _trace_diagnostics(result: dict[str, Any]) -> dict[str, Any]:
    metrics = result.get("metrics") or {}
    observer = metrics.get("_observer_probe_summary") or {}

    def scalar_summary(summary):
        return {
            key: value if not isinstance(value, float) or abs(value) < float("inf") else None
            for key, value in summary.items()
            if value is None or isinstance(value, (str, bool, int, float))
        }

    return {
        "result_checks": _trace_result_checks(result),
        "compute_metrics_available": bool(metrics.get("_performance_summary")),
        "observer_compute_metrics_available": bool(observer.get("performance")),
        "compute": scalar_summary(metrics.get("_performance_summary") or {}),
        "observer_compute": scalar_summary(observer.get("performance") or {}),
        "observer_workload": {key: observer[key] for key in (
            "planned_count", "attempted_count", "in_flight_sample_count", "direct_count",
            "reflected_count", "depth_limited_count", "stopped", "runtime_sec",
            "wall_elapsed_sec", "validation_sec",
        ) if key in observer},
    }


def _trace_stage_timings(context, prep_stages, diagnostics):
    compute = diagnostics["compute"]
    intersection = compute.get("intersection_query_wall_sec")
    bvh = compute.get("acceleration_structure") == "bvh"
    return {
        "cad_scene_load": (context.get("cad_scene_load") or {}).get("elapsed_sec"),
        "analysis_preparation": diagnostics.get("prep_sec"),
        "bvh_preparation": prep_stages.get("bvh_prepare"),
        "bvh_build": prep_stages.get("bvh_build", compute.get("bvh_build_sec")),
        "intersection_queries": intersection,
        "bvh_queries": intersection if bvh else None,
        "cpu_fused_transport_execute": compute.get("wavefront_cpu_transport_execute_sec"),
        "cpu_fused_transport_total": compute.get("wavefront_cpu_transport_total_sec"),
        "cuda_resident_transport_kernel": compute.get("gpu_resident_wavefront_kernel_sec")
        if compute.get("gpu_resident_wavefront_success_count") else None,
        "cuda_resident_transport_total": compute.get("gpu_resident_wavefront_total_sec")
        if compute.get("gpu_resident_wavefront_success_count") else None,
        "ray_tracing": diagnostics.get("trace_sec"),
        "result_preparation": diagnostics.get("post_sec"),
        "analysis_total": diagnostics.get("total_sec"),
    }


class TraceResult(Protocol):
    def to_dict(self) -> dict[str, Any]: ...


SceneLoader = Callable[[str], dict[str, Any]]
TraceInputBuilder = Callable[
    [dict[str, Any], dict[str, Any]],
    Any,
]
TraceRunner = Callable[..., TraceResult]


class _SceneLoadState:
    def __init__(self) -> None:
        self.event = threading.Event()
        self.payload: Optional[dict[str, Any]] = None
        self.error: Optional[Exception] = None


class _TraceGeometryBuildState:
    def __init__(self) -> None:
        self.event = threading.Event()
        self.prepared: Optional[PreparedTraceGeometry] = None
        self.error: Optional[Exception] = None


class _RayTraceSession:
    """One live worker, retained at a committed primary boundary, never pickled."""
    def __init__(self, job_id: str, fingerprint: str, finished: threading.Event):
        self.job_id = job_id
        self.fingerprint = fingerprint
        self.finished = finished
        self.wake = threading.Event()
        self.paused = False
        self.cancelled = False
        self.resume_count = 0


class PortableFaceBindingError(ValueError):
    def __init__(self) -> None:
        super().__init__("CAD 재읽기 중 메시가 미세하게 달라졌습니다(도면 문제 아님) 다시 가져온 뒤 면 할당을 확인하세요")


class ApiRuntime:
    """Owns the short-lived state required by the local simulation API."""

    def __init__(
        self,
        root: Path,
        *,
        scene_loader: SceneLoader = build_scene_payload,
        trace_input_builder: TraceInputBuilder = build_direct_trace_input,
        trace_runner: TraceRunner = run_direct_ray_trace,
        max_cached_scenes: int = 3,
        max_jobs: int = 8,
        max_cached_prepared_faces: int = 25_000_000,
    ) -> None:
        self.root = root.resolve()
        self.upload_dir = self.root / "_uploads"
        self.output_dir = self.root / "outputs"
        self._scene_loader = scene_loader
        self._trace_input_builder = trace_input_builder
        self._trace_runner = trace_runner
        self._max_cached_scenes = max(1, max_cached_scenes)
        self._max_jobs = max(1, max_jobs)
        self._max_cached_prepared_faces = max(0, max_cached_prepared_faces)
        self._scene_mesh_cache: dict[str, dict[str, Any]] = {}
        self._scene_identities: dict[str, str] = {}
        self._scene_viewer_mesh_cache: dict[str, dict[str, Any]] = {}
        self._scene_payload_cache: dict[str, dict[str, Any]] = {}
        self._scene_records: dict[str, tuple[dict[str, Any], Path]] = {}
        self._scene_load_diagnostics: dict[str, dict[str, Any]] = {}
        self._known_scene_sources: set[Path] = set()
        self._source_display_names: dict[Path, str] = {}
        self._original_upload_names: dict[Path, str] = {}
        self._portable_sources: dict[str, Path] = {}
        self._portable_composite_sources: dict[tuple[str, ...], Path] = {}
        self._project_exports: dict[str, tuple[Path, str, float]] = {}
        self._trace_geometry_cache: dict[str, PreparedTraceGeometry] = {}
        self._last_trace_geometry_parts: dict[str, str] = {}
        self._trace_geometry_builds: dict[str, _TraceGeometryBuildState] = {}
        self._scene_loads: dict[str, _SceneLoadState] = {}
        self._raytrace_jobs: dict[str, dict[str, Any]] = {}
        self._raytrace_workers: dict[str, threading.Event] = {}
        self._sensor_comparison_jobs: dict[str, dict[str, Any]] = {}
        self._raytrace_sessions: dict[str, _RayTraceSession] = {}
        try:
            self._supports_pause = "pause_callback" in inspect.signature(trace_runner).parameters
        except (ValueError, TypeError):
            self._supports_pause = False
        self._output_file_index: dict[str, Path] = {}
        self._state_lock = threading.RLock()

    def load_scene(self, cad_path: str) -> dict[str, Any]:
        cad_path = cad_path.strip()
        if not cad_path:
            raise ValueError("CAD file is required")

        started = time.perf_counter()
        cache_key = self._scene_cache_key(cad_path)
        with self._state_lock:
            payload = self._scene_payload_cache.pop(cache_key, None)
            if payload is not None:
                self._scene_payload_cache[cache_key] = payload
            payload_was_cached = payload is not None
            load_state = self._scene_loads.get(cache_key)
            is_loader = payload is None and load_state is None
            if is_loader:
                load_state = _SceneLoadState()
                self._scene_loads[cache_key] = load_state

        if payload is not None:
            print(
                "[CAD] scene payload cache hit  | {}".format(
                    Path(cad_path).name,
                ),
                flush=True,
            )
        elif not is_loader:
            print(
                "[CAD] scene load coalesced     | waiting for active import",
                flush=True,
            )
            if load_state is None:
                raise RuntimeError("CAD scene load state is unavailable")
            load_state.event.wait()
            if load_state.error is not None:
                raise RuntimeError(str(load_state.error)) from load_state.error
            payload = load_state.payload
            if payload is None:
                raise RuntimeError("CAD scene import returned no payload")
        else:
            if load_state is None:
                raise RuntimeError("CAD scene load state is unavailable")
            try:
                package_root = self._portable_sources.get(str(Path(cad_path).resolve()))
                payload = (
                    self._load_portable_scene(package_root)
                    if package_root is not None
                    else self._scene_loader(cad_path)
                )
            except Exception as exc:
                load_state.error = exc
                with self._state_lock:
                    self._scene_loads.pop(cache_key, None)
                load_state.event.set()
                raise
            load_state.payload = payload
            with self._state_lock:
                self._scene_payload_cache[cache_key] = payload
                while (
                    len(self._scene_payload_cache)
                    > self._max_cached_scenes
                ):
                    oldest_key = next(iter(self._scene_payload_cache))
                    self._scene_payload_cache.pop(oldest_key, None)
                self._scene_loads.pop(cache_key, None)
            load_state.event.set()

        cache = "hit" if payload_was_cached else ("miss" if is_loader else "wait")
        return self._register_loaded_scene(payload, [cad_path], started, cache)

    def load_composite_scene(self, cad_paths: list[str]) -> dict[str, Any]:
        started = time.perf_counter()
        paths = [str(value).strip() for value in cad_paths if str(value).strip()]
        if not paths:
            raise ValueError("CAD file is required")
        source_key = tuple(str(Path(value).resolve()) for value in paths)
        with self._state_lock:
            package_root = self._portable_composite_sources.get(source_key)
        if len(paths) == 1 and package_root is None:
            return self.load_scene(paths[0])
        composite_key = "composite:" + json.dumps([str(package_root), *map(self._scene_cache_key, paths)])
        with self._state_lock:
            cached = self._scene_payload_cache.pop(composite_key, None)
            if cached is not None:
                self._scene_payload_cache[composite_key] = cached
        if cached is not None:
            return self._register_loaded_scene(cached, paths, started, "hit")
        if package_root is not None:
            payload = self._load_portable_scene(package_root)
            metadata = dict(payload.get("metadata") or {})
            metadata["source_file"] = paths[0]
            metadata["source_files"] = paths
            payload["metadata"] = metadata
            return self._register_loaded_scene(
                self._cache_composite_payload(composite_key, payload), paths, started, "miss",
            )
        payloads: list[dict[str, Any]] = []
        trace_meshes: list[dict[str, Any]] = []
        for path in paths:
            registered = self.load_scene(path)
            token = str((registered.get("metadata") or {}).get("scene_token") or "")
            with self._state_lock:
                record = self._scene_records.get(token)
                trace = self._scene_mesh_cache.get(token)
            if record is None or trace is None:
                raise ValueError("CAD scene cache expired while composing Accessory CAD")
            payloads.append(record[0])
            trace_meshes.append(trace)
        merged, component_maps, source_offsets = merge_scene_payloads(payloads, paths)

        def load_trace_mesh() -> dict[str, Any]:
            resolved: list[dict[str, Any]] = []
            for trace in trace_meshes:
                value = self._resolve_deferred_trace_mesh(trace)
                if not isinstance(value, dict):
                    raise ValueError("Accessory CAD trace mesh is unavailable")
                resolved.append(value)
            return merge_scene_meshes(resolved, component_maps, source_offsets)

        merged["_trace_mesh_loader"] = load_trace_mesh
        return self._register_loaded_scene(
            self._cache_composite_payload(composite_key, merged), paths, started, "miss",
        )

    def _register_loaded_scene(self, payload, paths, started, cache):
        registered = self._register_scene(payload, Path(paths[0]))
        metadata = registered["metadata"]
        load = {"cache": cache, "elapsed_sec": time.perf_counter() - started}
        with self._state_lock:
            sources = self._diagnostic_cad_sources(paths)
            if metadata["scene_token"] in self._scene_records:
                self._scene_load_diagnostics[metadata["scene_token"]] = load
        log_event(
            "cad.scene_ready", source=Path(paths[0]).name, cad_sources=sources,
            scene_token=metadata["scene_token"], scene_identity=metadata["trace_scene_identity"],
            **load,
            import_timings_sec=metadata.get("import_timings_sec") if cache == "miss" and len(paths) == 1 else None,
            **_process_memory_snapshot(),
        )
        return registered

    def _diagnostic_cad_sources(self, paths):
        sources = []
        for path in map(Path, paths):
            resolved = path.resolve()
            name = self._original_upload_names.get(resolved) or self._source_display_names.get(resolved, path.name)
            sources.append({"name": name, "stored_name": path.name})
        return sources

    def _cache_composite_payload(self, key: str, payload: dict[str, Any]) -> dict[str, Any]:
        with self._state_lock:
            payload = self._scene_payload_cache.setdefault(key, payload)
            while len(self._scene_payload_cache) > self._max_cached_scenes:
                self._scene_payload_cache.pop(next(iter(self._scene_payload_cache)))
            return payload

    def _register_scene(self, payload: dict[str, Any], source: Path) -> dict[str, Any]:
        viewer_mesh = payload.get("mesh")
        if not isinstance(viewer_mesh, dict):
            raise ValueError("Scene payload is missing mesh data")
        scene_token = "scene_" + uuid.uuid4().hex
        with self._state_lock:
            registered = payload.get("_registered_meshes")
            if registered is None:
                identity = payload.get("_verified_scene_identity") or uuid.uuid4().hex
                trace_loader = payload.get("_trace_mesh_loader")
                trace_mesh = payload.get("_trace_mesh") or viewer_mesh
                if callable(trace_loader):
                    trace_mesh = {
                        "_deferred_trace_loader": trace_loader,
                        "_deferred_trace_lock": threading.Lock(),
                        "_viewer_face_source_ids": viewer_mesh.get("face_source_ids") or [],
                    }
                elif not isinstance(trace_mesh, dict):
                    raise ValueError("Scene payload trace mesh must be an object")
                elif trace_mesh is not viewer_mesh:
                    trace_mesh = dict(trace_mesh, _viewer_face_source_ids=viewer_mesh.get("face_source_ids") or [])
                viewer_binding = mesh_identity(viewer_mesh)
                payload["_registered_meshes"] = (trace_mesh, identity, viewer_binding)
                payload.pop("_trace_mesh_loader", None)
            else:
                trace_mesh, identity, viewer_binding = registered
            self._scene_identities[scene_token] = identity
            self._scene_mesh_cache[scene_token] = trace_mesh
            self._scene_viewer_mesh_cache[scene_token] = viewer_mesh
            self._scene_records[scene_token] = (payload, source.resolve())
            self._known_scene_sources.add(source.resolve())
            while len(self._scene_mesh_cache) > self._max_cached_scenes:
                oldest_token = next(iter(self._scene_mesh_cache))
                self._scene_mesh_cache.pop(oldest_token, None)
                self._scene_identities.pop(oldest_token, None)
                self._scene_viewer_mesh_cache.pop(oldest_token, None)
                self._scene_records.pop(oldest_token, None)
                self._scene_load_diagnostics.pop(oldest_token, None)

        response_payload = dict(payload)
        # Trace tessellation can be hundreds of MB and must never be serialized
        # to the browser. It remains in the short-lived server scene cache.
        response_payload.pop("_trace_mesh", None)
        response_payload.pop("_trace_mesh_loader", None)
        response_payload.pop("_registered_meshes", None)
        response_payload.pop("_verified_scene_identity", None)
        raw_metadata = payload.get("metadata")
        if not isinstance(raw_metadata, dict):
            raise ValueError("Scene payload metadata must be an object")
        metadata = dict(raw_metadata)
        metadata["scene_token"] = scene_token
        metadata["viewer_binding"] = viewer_binding
        metadata["trace_scene_identity"] = identity
        response_payload["metadata"] = metadata
        return response_payload

    @staticmethod
    def _validate_project_fingerprint(
        project: dict[str, Any],
        payload: dict[str, Any],
    ) -> None:
        cad = project.get("cad")
        if not isinstance(cad, dict):
            raise ValueError("BITSAM CAD settings are required")
        fingerprint = cad.get("fingerprint") or {}
        if not isinstance(fingerprint, dict):
            raise ValueError("BITSAM CAD fingerprint is invalid")
        metadata = payload.get("metadata") or {}
        for key in ("face_count", "vertex_count", "component_count"):
            if fingerprint.get(key) != metadata.get(key):
                raise ValueError("BITSAM settings do not match the active CAD scene")

    def _write_case_package(
        self,
        token: str,
        project: dict[str, Any],
        destination: Path,
        *,
        include_trace_mesh: bool = True,
    ) -> dict[str, Any]:
        if not isinstance(project, dict):
            raise ValueError("BITSAM project settings are required")
        with self._state_lock:
            record = self._scene_records.get(token)
            trace = self._scene_mesh_cache.get(token)
        if record is None or trace is None:
            raise ValueError("CAD scene cache expired. Reload the CAD before saving BITSAM.")
        payload, source = record
        self._validate_project_fingerprint(project, payload)
        cached_trace = None
        trace_omission_reason = None
        if include_trace_mesh:
            try:
                cached_trace = self._resolve_deferred_trace_mesh(trace)
            except PortableFaceBindingError:
                trace_omission_reason = "face_binding_mismatch"
        else:
            trace_omission_reason = "disabled"
        manifest = write_package(destination, project, source, payload, cached_trace)
        log_event("cad.portable_saved", source=source.name,
                  trace_cached=manifest["trace_cached"], include_trace_requested=include_trace_mesh,
                  viewer_faces=len(payload["mesh"]["faces"]),
                  trace_faces=len(cached_trace["faces"]) if cached_trace is not None else None,
                  viewer_cache_sha256=manifest["entries"]["scene.bin"]["sha256"],
                  trace_cache_sha256=manifest["entries"].get("trace.bin", {}).get("sha256"),
                  trace_omission_reason=trace_omission_reason,
                  tessellation=payload["metadata"].get("step_tessellation"),
                  trace_tessellation=payload["metadata"].get("trace_step_tessellation"))
        return manifest

    @staticmethod
    def _download_name(value: object, fallback: str = "simulation") -> str:
        name = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", str(value or fallback)).strip(". ")
        if name.lower().endswith(".bitsam"):
            name = name[:-7].rstrip(". ")
        return (name or fallback) + ".bitsam"

    def _discard_stale_project_exports(self) -> None:
        with self._state_lock:
            stale = [
                key
                for key, (_, _, created) in self._project_exports.items()
                if time.time() - created > 3600
            ]
        for key in stale:
            self.discard_project_export(key)

    def export_project(self, request: dict[str, Any]) -> dict[str, Any]:
        token = str(request.get("scene_token") or "")
        include_trace_mesh = request.get("include_trace_mesh", True)
        if type(include_trace_mesh) is not bool:
            raise ValueError("include_trace_mesh must be a boolean")
        project = request.get("project")
        if not isinstance(project, dict):
            raise ValueError("BITSAM project settings are required")
        self._discard_stale_project_exports()
        self.upload_dir.mkdir(parents=True, exist_ok=True)
        export_id = uuid.uuid4().hex
        path = self.upload_dir / ("export_" + export_id + ".bitsam")
        temporary = path.with_suffix(".writing")
        started = time.perf_counter()
        try:
            manifest = self._write_case_package(token, project, temporary, include_trace_mesh=include_trace_mesh)
            temporary.replace(path)
        except Exception:
            temporary.unlink(missing_ok=True)
            path.unlink(missing_ok=True)
            raise
        name = self._download_name(project.get("project_name"))
        with self._state_lock:
            self._project_exports[export_id] = (path, name, time.time())
        return {
            "download_url": "/api/projects/download/" + export_id,
            "filename": name,
            "size_bytes": path.stat().st_size,
            "trace_cached": manifest["trace_cached"],
            "elapsed_sec": time.perf_counter() - started,
        }

    def _validate_workspace_source_path(self, value: object) -> Path:
        if not isinstance(value, str) or not value.strip():
            raise ValueError("Workspace CAD path is required")
        path = Path(value).resolve()
        if not path.is_file():
            raise ValueError("Workspace CAD source is unavailable")
        upload_root = self.upload_dir.resolve()
        with self._state_lock:
            known = path in self._known_scene_sources or str(path) in self._portable_sources
        try:
            path.relative_to(upload_root)
            in_uploads = True
        except ValueError:
            in_uploads = False
        if not in_uploads and not known:
            raise ValueError("Workspace CAD source was not registered by this runtime")
        return path

    def export_workspace(self, request: dict[str, Any]) -> dict[str, Any]:
        if not isinstance(request, dict):
            raise ValueError("BITSAM workspace request is required")
        workspace_name = request.get("workspace_name")
        active_case_id = request.get("active_case_id")
        raw_cases = request.get("cases")
        if not isinstance(workspace_name, str) or not workspace_name.strip():
            raise ValueError("Workspace name is required")
        if len(workspace_name) > 256:
            raise ValueError("Workspace name is too long")
        if not isinstance(raw_cases, list) or not 1 <= len(raw_cases) <= MAX_WORKSPACE_CASES:
            raise ValueError("BITSAM workspace requires 1 to 64 cases")

        normalized: list[dict[str, Any]] = []
        case_ids: set[str] = set()
        orders: set[int] = set()
        for index, item in enumerate(raw_cases):
            if not isinstance(item, dict):
                raise ValueError("Invalid BITSAM workspace case")
            case_id = item.get("case_id")
            order = item.get("order")
            name = item.get("name", "")
            note = item.get("note", "")
            visible = item.get("visible", True)
            project = item.get("project")
            accessory_paths = item.get("accessory_paths", [])
            if (
                not isinstance(case_id, str)
                or not case_id
                or len(case_id) > 128
                or case_id in case_ids
                or type(order) is not int
                or order < 0
                or order in orders
                or not isinstance(name, str)
                or not isinstance(note, str)
                or type(visible) is not bool
                or not isinstance(project, dict)
                or not isinstance(accessory_paths, list)
                or len(accessory_paths) > 64
            ):
                raise ValueError("Invalid or duplicate BITSAM workspace case")
            primary_path = self._validate_workspace_source_path(item.get("cad_path"))
            project_cad = project.get("cad")
            if not isinstance(project_cad, dict):
                raise ValueError("BITSAM CAD settings are required")
            primary_display_name = project_cad.get("display_name")
            if not isinstance(primary_display_name, str) or not primary_display_name.strip():
                primary_display_name = primary_path.name
            accessories: list[dict[str, Any]] = []
            accessory_ids: set[str] = set()
            for accessory_index, raw_accessory in enumerate(accessory_paths):
                if isinstance(raw_accessory, str):
                    raw_path: object = raw_accessory
                    accessory_id = "accessory-{}".format(accessory_index + 1)
                    resolved_raw_path = Path(raw_accessory).resolve()
                    with self._state_lock:
                        display_name = self._source_display_names.get(
                            resolved_raw_path,
                            resolved_raw_path.name,
                        )
                    accessory_visible = True
                elif isinstance(raw_accessory, dict):
                    raw_path = raw_accessory.get("path")
                    accessory_id = raw_accessory.get(
                        "accessory_id",
                        raw_accessory.get("accessoryId", "accessory-{}".format(accessory_index + 1)),
                    )
                    display_name = raw_accessory.get(
                        "display_name",
                        raw_accessory.get("displayName"),
                    )
                    accessory_visible = raw_accessory.get("visible", True)
                else:
                    raise ValueError("Invalid Workspace Accessory CAD")
                accessory_path = self._validate_workspace_source_path(raw_path)
                if display_name is None:
                    display_name = accessory_path.name
                if (
                    not isinstance(accessory_id, str)
                    or not accessory_id
                    or len(accessory_id) > 128
                    or accessory_id in accessory_ids
                    or not isinstance(display_name, str)
                    or not display_name.strip()
                    or len(display_name) > 512
                    or type(accessory_visible) is not bool
                    or accessory_path.suffix.lower() not in {".stp", ".step", ".obj", ".stl"}
                ):
                    raise ValueError("Invalid or duplicate Workspace Accessory CAD")
                accessory_ids.add(accessory_id)
                accessories.append({
                    "accessory_id": accessory_id,
                    "display_name": display_name.strip(),
                    "visible": accessory_visible,
                    "path": accessory_path,
                    "entry": "assets/{:04d}/accessory-{:04d}{}".format(
                        index + 1,
                        accessory_index + 1,
                        accessory_path.suffix.lower(),
                    ),
                })
            case_ids.add(case_id)
            orders.add(order)
            normalized.append({
                "case_id": case_id,
                "order": order,
                "name": name,
                "note": note,
                "visible": visible,
                "project": project,
                "primary_path": primary_path,
                "primary_display_name": primary_display_name.strip(),
                "accessories": accessories,
                "entry": "cases/{:04d}.bitsam".format(index + 1),
            })
        if not isinstance(active_case_id, str) or active_case_id not in case_ids:
            raise ValueError("Active workspace Case is invalid")

        # Original primary CADs are embedded in their Case packages and every
        # Accessory CAD is stored as an outer asset. Their aggregate size is a
        # cheap fail-closed lower bound before any geometry/package generation.
        minimum_content_bytes = sum(
            item["primary_path"].stat().st_size
            + sum(accessory["path"].stat().st_size for accessory in item["accessories"])
            for item in normalized
        )
        if minimum_content_bytes > MAX_WORKSPACE_BYTES:
            raise ValueError("BITSAM workspace exceeds the cumulative size limit")

        self._discard_stale_project_exports()
        self.upload_dir.mkdir(parents=True, exist_ok=True)
        export_id = uuid.uuid4().hex
        path = self.upload_dir / ("export_workspace_" + export_id + ".bitsam")
        temporary = path.with_suffix(".writing")
        started = time.perf_counter()
        trace_cached: dict[str, bool] = {}
        try:
            with tempfile.TemporaryDirectory(prefix="bitsam_workspace_export_", dir=self.upload_dir) as temporary_dir:
                case_files: dict[str, Path] = {}
                asset_files: dict[str, Path] = {}
                workspace_cases: list[dict[str, Any]] = []
                generation_budget = CumulativeByteBudget(MAX_WORKSPACE_BYTES)
                generation_budget.reserve(sum(
                    accessory["path"].stat().st_size
                    for item in normalized
                    for accessory in item["accessories"]
                ))
                for item in normalized:
                    scene_paths = [
                        item["primary_path"],
                        *(
                            accessory["path"]
                            for accessory in item["accessories"]
                            if accessory["visible"]
                        ),
                    ]
                    scene = self.load_composite_scene([str(value) for value in scene_paths])
                    token = str((scene.get("metadata") or {}).get("scene_token") or "")
                    case_path = Path(temporary_dir) / Path(item["entry"]).name
                    inner_manifest = self._write_case_package(token, item["project"], case_path)
                    generation_budget.reserve(case_path.stat().st_size)
                    trace_cached[item["case_id"]] = bool(inner_manifest["trace_cached"])
                    case_files[item["entry"]] = case_path
                    workspace_cases.append({
                        "case_id": item["case_id"],
                        "order": item["order"],
                        "name": item["name"],
                        "note": item["note"],
                        "visible": item["visible"],
                        "entry": item["entry"],
                        "source": {"display_name": item["primary_display_name"]},
                        "accessories": [
                            {
                                "accessory_id": accessory["accessory_id"],
                                "display_name": accessory["display_name"],
                                "visible": accessory["visible"],
                                "entry": accessory["entry"],
                            }
                            for accessory in item["accessories"]
                        ],
                    })
                    for accessory in item["accessories"]:
                        asset_files[accessory["entry"]] = accessory["path"]
                workspace = {
                    "format": WORKSPACE_FORMAT,
                    "schema_version": WORKSPACE_SCHEMA,
                    "workspace_name": workspace_name.strip(),
                    "saved_at": datetime.now(timezone.utc).isoformat(),
                    "active_case_id": active_case_id,
                    "cases": workspace_cases,
                }
                write_workspace_package(temporary, workspace, case_files, asset_files)
            temporary.replace(path)
        except Exception:
            temporary.unlink(missing_ok=True)
            path.unlink(missing_ok=True)
            raise

        filename = request.get("filename")
        if not isinstance(filename, str) or not 0 < len(filename) <= 256:
            filename = workspace_name
        name = self._download_name(filename, "workspace")
        with self._state_lock:
            self._project_exports[export_id] = (path, name, time.time())
        return {
            "scope": "workspace",
            "download_url": "/api/projects/download/" + export_id,
            "filename": name,
            "size_bytes": path.stat().st_size,
            "case_count": len(normalized),
            "trace_cached": all(trace_cached.values()),
            "case_trace_cached": trace_cached,
            "elapsed_sec": time.perf_counter() - started,
        }

    def project_export_file(self, export_id: str) -> tuple[Path, str]:
        with self._state_lock:
            record = self._project_exports.get(export_id)
        if record is None:
            raise ValueError("BITSAM download expired. Save again.")
        return record[0], record[1]

    def discard_project_export(self, export_id: str) -> None:
        with self._state_lock:
            record = self._project_exports.pop(export_id, None)
        if record is not None:
            record[0].unlink(missing_ok=True)

    def import_project(self, package: Path) -> dict[str, Any]:
        schema = package_schema(package)
        if schema == PACKAGE_SCHEMA:
            return self._import_case_project(package)
        if schema == WORKSPACE_SCHEMA:
            return self._import_workspace_project(package)
        raise ValueError("Unsupported BITSAM package version")

    @staticmethod
    def _validate_imported_project(
        project: dict[str, Any],
        payload: dict[str, Any],
        *,
        require_geometry_signature: bool = False,
    ) -> None:
        if (
            project.get("schema_version") not in {
                "bitsam-project.v1",
                "bitsam-project.v1-bsdf1",
                "bitsam-project.v1-preview1",
                "bitsam-project.v1-escape1",
                "bitsam-project.v1-detail1",
            }
            or not isinstance(project.get("workspace"), dict)
        ):
            raise ValueError("Invalid BITSAM settings")
        has_preview = isinstance(project.get("leak_preview"), dict)
        if (
            project.get("schema_version") in {"bitsam-project.v1-preview1", "bitsam-project.v1-escape1", "bitsam-project.v1-detail1"}
        ) != has_preview:
            raise ValueError("Invalid BITSAM Leak Preview settings")
        if (project.get("schema_version") in {"bitsam-project.v1-escape1", "bitsam-project.v1-detail1"}) != (
            has_preview and project["leak_preview"].get("detectionMode") == "escape_directions"
        ):
            raise ValueError("Directional escape settings require bitsam-project.v1-escape1")
        if (project.get("schema_version") == "bitsam-project.v1-detail1") != (
            has_preview and isinstance(project["leak_preview"].get("observer"), dict) and project["leak_preview"]["observer"].get("search_mode") == "full_detail"
        ):
            raise ValueError("Full detail search requires bitsam-project.v1-detail1")
        cad = project.get("cad")
        if not isinstance(cad, dict):
            raise ValueError("Invalid BITSAM CAD settings")
        fingerprint = cad.get("fingerprint") or {}
        if not isinstance(fingerprint, dict):
            raise ValueError("Invalid BITSAM CAD fingerprint")
        metadata = payload.get("metadata") or {}
        for key in ("face_count", "vertex_count", "component_count"):
            if fingerprint.get(key) != metadata.get(key):
                raise ValueError("BITSAM geometry and settings fingerprint mismatch")
        expected_schema = fingerprint.get("scene_schema_version")
        if expected_schema is not None and expected_schema != payload.get("schema_version"):
            raise ValueError("BITSAM geometry and settings fingerprint mismatch")
        expected_signature = fingerprint.get("geometry_signature")
        if require_geometry_signature and not isinstance(expected_signature, str):
            raise ValueError("BITSAM Workspace Case geometry signature is missing")
        if expected_signature is not None:
            if (
                not isinstance(expected_signature, str)
                or expected_signature != scene_geometry_signature(payload)
            ):
                raise ValueError("BITSAM geometry and settings fingerprint mismatch")

    def _commit_portable_cases(
        self,
        cases: list[tuple[Path, Path, dict[str, Any]]],
        *,
        composites: list[tuple[tuple[str, ...], Path]] | None = None,
        additional_sources: list[Path] | None = None,
        display_names: dict[Path, str] | None = None,
    ) -> None:
        """Publish already validated portable sources as one atomic state update."""
        with self._state_lock:
            for source, directory, payload in cases:
                self._portable_sources[str(source)] = directory
                self._known_scene_sources.add(source)
                self._scene_payload_cache[self._scene_cache_key(str(source))] = payload
            for source_key, directory in composites or []:
                self._portable_composite_sources[source_key] = directory
            self._known_scene_sources.update(additional_sources or [])
            self._source_display_names.update(display_names or {})
            while len(self._scene_payload_cache) > self._max_cached_scenes:
                self._scene_payload_cache.pop(next(iter(self._scene_payload_cache)), None)

    def _import_case_project(self, package: Path) -> dict[str, Any]:
        self.upload_dir.mkdir(parents=True, exist_ok=True)
        started = time.perf_counter()
        destination = self.upload_dir / ("project_" + uuid.uuid4().hex)
        try:
            with tempfile.TemporaryDirectory(prefix="bitsam_", dir=self.upload_dir) as temporary:
                staging = Path(temporary)
                manifest = extract_package(package, staging)
                project = read_json(staging / "project.json")
                self._validate_imported_project(project, self._load_portable_scene(staging))
                staging.rename(destination)
            # Re-open after the atomic move so a deferred trace loader captures
            # the permanent embedded CAD path rather than the staging path.
            payload = self._load_portable_scene(destination, check_bindings=True)
            source = (destination / manifest["source"]).resolve()
            self._commit_portable_cases(
                [(source, destination, payload)],
                display_names={source: project["cad"]["display_name"]},
            )
        except Exception:
            shutil.rmtree(destination, ignore_errors=True)
            raise
        elapsed = time.perf_counter() - started
        return {
            "project": project,
            "cad": {"path": str(source), "displayName": project["cad"]["display_name"]},
            "trace_cached": manifest["trace_cached"],
            "trace_binding_error": payload["metadata"].get("trace_binding_error"),
            "elapsed_sec": elapsed,
        }

    def _import_workspace_project(self, package: Path) -> dict[str, Any]:
        self.upload_dir.mkdir(parents=True, exist_ok=True)
        started = time.perf_counter()
        destination = self.upload_dir / ("project_workspace_" + uuid.uuid4().hex)
        validated: list[dict[str, Any]] = []
        try:
            with tempfile.TemporaryDirectory(prefix="bitsam_workspace_", dir=self.upload_dir) as temporary:
                staging = Path(temporary)
                outer = extract_workspace_package(package, staging)
                workspace = outer["workspace"]
                entry_metadata = outer["manifest"]["entries"]
                accessory_entries = {
                    accessory["entry"]
                    for case in workspace["cases"]
                    for accessory in case["accessories"]
                }
                accessory_bytes = sum(
                    entry_metadata[entry]["size"] for entry in accessory_entries
                )
                retained_outer_bytes = (
                    accessory_bytes
                    + entry_metadata["workspace.json"]["size"]
                    + (staging / "manifest.json").stat().st_size
                )

                # Validate every nested archive and the shared final-size
                # budget before extracting the first Case. Each V2 archive may
                # be valid below 8 GiB on its own while their sum is not.
                preflight_budget = CumulativeByteBudget(MAX_WORKSPACE_BYTES)
                preflight_budget.reserve(retained_outer_bytes)
                for case in workspace["cases"]:
                    preflight_budget.reserve(package_expanded_size(staging / case["entry"]))

                extraction_budget = CumulativeByteBudget(MAX_WORKSPACE_BYTES)
                extraction_budget.reserve(retained_outer_bytes)
                for index, case in enumerate(workspace["cases"]):
                    entry = staging / case["entry"]
                    relative_directory = Path("restored") / "{:04d}".format(index + 1)
                    case_directory = staging / relative_directory
                    manifest = extract_package(
                        entry,
                        case_directory,
                        byte_budget=extraction_budget,
                    )
                    project = read_json(case_directory / "project.json")
                    payload = self._load_portable_scene(case_directory)
                    self._validate_imported_project(
                        project,
                        payload,
                        require_geometry_signature=True,
                    )
                    visible_accessories = [
                        accessory
                        for accessory in case["accessories"]
                        if accessory["visible"]
                    ]
                    saved_sources = (payload.get("metadata") or {}).get("source_files")
                    saved_source_count = len(saved_sources) if isinstance(saved_sources, list) else 1
                    if saved_source_count != 1 + len(visible_accessories):
                        raise ValueError("Workspace Accessory CAD composition does not match the saved Case")
                    validated.append({
                        "metadata": case,
                        "relative_directory": relative_directory,
                        "manifest": manifest,
                        "project": project,
                    })
                # The extracted, validated V2 contents are the runtime copy.
                # Keeping the nested ZIPs would nearly double restored storage.
                for item in validated:
                    (staging / item["metadata"]["entry"]).unlink()
                staging.rename(destination)

            portable_cases: list[tuple[Path, Path, dict[str, Any]]] = []
            portable_composites: list[tuple[tuple[str, ...], Path]] = []
            trusted_sources: list[Path] = []
            trusted_display_names: dict[Path, str] = {}
            response_cases: list[dict[str, Any]] = []
            shared_accessories: dict[tuple[str, str, str, str], Path] = {}
            for item in validated:
                case_directory = destination / item["relative_directory"]
                payload = self._load_portable_scene(case_directory, check_bindings=True)
                source = (case_directory / item["manifest"]["source"]).resolve()
                metadata = item["metadata"]
                project = item["project"]
                accessory_cads: list[dict[str, Any]] = []
                visible_paths: list[Path] = []
                for accessory in metadata["accessories"]:
                    accessory_path = (destination / accessory["entry"]).resolve()
                    identity = (
                        accessory["accessory_id"],
                        entry_metadata[accessory["entry"]]["sha256"],
                        accessory_path.suffix.lower(),
                        accessory["display_name"],
                    )
                    accessory_path = shared_accessories.setdefault(identity, accessory_path)
                    accessory_cads.append({
                        "accessoryId": accessory["accessory_id"],
                        "cad": {
                            "path": str(accessory_path),
                            "displayName": accessory["display_name"],
                        },
                        "visible": accessory["visible"],
                    })
                    trusted_sources.append(accessory_path)
                    trusted_display_names[accessory_path] = accessory["display_name"]
                    if accessory["visible"]:
                        visible_paths.append(accessory_path)
                trusted_sources.append(source)
                trusted_display_names[source] = metadata["source"]["display_name"]
                if visible_paths:
                    portable_composites.append((
                        tuple(str(value) for value in [source, *visible_paths]),
                        case_directory,
                    ))
                else:
                    portable_cases.append((source, case_directory, payload))
                response_cases.append({
                    "case_id": metadata["case_id"],
                    "order": metadata["order"],
                    "name": metadata["name"],
                    "note": metadata["note"],
                    "visible": metadata["visible"],
                    "project": project,
                    "cad": {
                        "path": str(source),
                        "displayName": metadata["source"]["display_name"],
                    },
                    "accessory_cads": accessory_cads,
                    "trace_cached": item["manifest"]["trace_cached"],
                    "trace_binding_error": payload["metadata"].get("trace_binding_error"),
                })
            self._commit_portable_cases(
                portable_cases,
                composites=portable_composites,
                additional_sources=trusted_sources,
                display_names=trusted_display_names,
            )
        except Exception:
            shutil.rmtree(destination, ignore_errors=True)
            raise

        return {
            "scope": "workspace",
            "workspace_name": workspace["workspace_name"],
            "active_case_id": workspace["active_case_id"],
            "cases": response_cases,
            "elapsed_sec": time.perf_counter() - started,
        }

    def _validated_portable_trace_loader(
        self, source: Path, viewer: dict[str, Any], metadata: dict[str, Any],
    ) -> Callable[[], dict[str, Any]]:
        def face_binding_identity(mesh: dict[str, Any]) -> str:
            # Feature edges are viewer overlays and are not used to bind trace faces.
            return mesh_identity({key: value for key, value in mesh.items() if key != "feature_edge_segments"})

        started = time.perf_counter()
        rebuilt = self._scene_loader(str(source))
        mesh = rebuilt["mesh"]
        saved_faces, rebuilt_faces = len(viewer["faces"]), len(mesh["faces"])
        saved_hash, rebuilt_hash = face_binding_identity(viewer), face_binding_identity(mesh)
        comparison = compare_face_bindings(viewer, mesh, identical=saved_hash == rebuilt_hash)
        rebuilt_settings = rebuilt.get("metadata", {}).get("step_tessellation")
        log_event("cad.portable_binding_check", source=source.name, saved_faces=saved_faces,
                  rebuilt_faces=rebuilt_faces, saved_viewer_sha256=saved_hash,
                  rebuilt_viewer_sha256=rebuilt_hash, **comparison,
                  saved_tessellation=metadata.get("step_tessellation"),
                  rebuilt_tessellation=rebuilt_settings,
                  elapsed_sec=time.perf_counter() - started)
        if not comparison["equivalent"]:
            raise PortableFaceBindingError()
        if rebuilt_settings is not None:
            metadata["trace_step_tessellation"] = rebuilt_settings
        loader = rebuilt.get("_trace_mesh_loader")
        if callable(loader):
            return loader
        trace_mesh = rebuilt.get("_trace_mesh") or mesh
        return lambda: trace_mesh

    def _load_portable_scene(self, directory: Path, *, check_bindings: bool = False) -> dict[str, Any]:
        started = time.perf_counter()
        manifest = read_json(directory / "manifest.json")
        payload = read_scene_cache(directory / "scene.bin")
        source = directory / manifest["source"]
        payload["metadata"].pop("trace_binding_error", None)
        payload["metadata"]["source_file"] = str(source)
        payload["metadata"]["portable_project"] = True
        payload["metadata"]["trace_mesh_deferred"] = not manifest["trace_cached"]
        if manifest["trace_cached"]:
            payload["_trace_mesh"] = read_scene_cache(directory / "trace.bin")["mesh"]
            entries = manifest["entries"]
            payload["_verified_scene_identity"] = (
                "portable:" + entries["scene.bin"]["sha256"] + ":" + entries["trace.bin"]["sha256"]
            )
        else:
            def validate():
                if len(payload["metadata"].get("source_files") or ()) > 1:
                    # Only the workspace knows the full Accessory CAD composition.
                    raise PortableFaceBindingError()
                return self._validated_portable_trace_loader(
                    source, payload["mesh"], payload["metadata"],
                )

            if check_bindings:
                try:
                    payload["_trace_mesh_loader"] = validate()
                except Exception as exc:
                    detail = str(exc) or type(exc).__name__
                    payload["metadata"]["trace_binding_error"] = detail
                    log_event("cad.portable_binding_error", source=source.name, detail=detail)

                    binding_mismatch = isinstance(exc, PortableFaceBindingError)

                    def reject():
                        if binding_mismatch:
                            raise PortableFaceBindingError()
                        raise ValueError(detail)

                    payload["_trace_mesh_loader"] = reject
            else:
                payload["_trace_mesh_loader"] = lambda: validate()()
        elapsed = time.perf_counter() - started
        payload["metadata"]["import_timings_sec"] = {"package_restore": elapsed, "scene_payload_total": elapsed}
        return payload

    def save_upload(
        self,
        raw_name: str,
        content: bytes,
    ) -> dict[str, Any]:
        if not content:
            raise ValueError("Uploaded file is empty")
        safe_name = self._safe_upload_filename(raw_name)
        digest = hashlib.sha256(content).hexdigest()
        with self._state_lock:
            self.upload_dir.mkdir(parents=True, exist_ok=True)
            target_path = self.upload_dir / "{}{}".format(
                digest,
                Path(safe_name).suffix.lower(),
            )
            cache_hit = target_path.exists()
            if not cache_hit:
                temporary_path = target_path.with_suffix(
                    target_path.suffix + ".uploading"
                )
                temporary_path.write_bytes(content)
                temporary_path.replace(target_path)
            resolved_path = target_path.resolve()
            self._source_display_names[resolved_path] = safe_name
            self._original_upload_names[resolved_path] = Path(raw_name).name.strip()
        return {
            "ok": True,
            "display_name": safe_name,
            "path": str(target_path),
            "content_hash": digest,
            "cache_hit": cache_hit,
        }

    def start_raytrace_job(
        self,
        request_payload: dict[str, Any],
    ) -> dict[str, Any]:
        # Freeze the exact calculation inputs; callers must not mutate a live run.
        request_payload = json.loads(json.dumps(request_payload, allow_nan=False))
        restart = request_payload.pop("restart_from_beginning", False)
        if not isinstance(restart, bool):
            raise ValueError("restart_from_beginning must be boolean")
        validate_bsdf_request(request_payload)
        if self._trace_input_builder is build_direct_trace_input:
            validate_trace_request_before_geometry(request_payload)
        submitted_at = time.perf_counter()
        scene_mesh, scene_identity, trace_context = self._trace_scene_for_request(request_payload)
        result_inputs = dict(request_payload, scene_token=scene_identity)
        resume_scope = result_inputs.pop("resume_scope", None)
        # Batch loads its Case scene again on continuation, which can issue a
        # new token for the same registered tracing geometry.
        resume_inputs = request_payload
        if isinstance(resume_scope, str) and resume_scope.startswith("batch:"):
            resume_inputs = dict(request_payload, scene_token=scene_identity)
        fingerprint = hashlib.sha256(json.dumps(resume_inputs, sort_keys=True,
            separators=(",", ":"), allow_nan=False).encode("utf-8")).hexdigest()
        is_preview = isinstance(resume_scope, str) and resume_scope.startswith("preview:")
        mode = "preview" if is_preview else "forward"
        result_key = hashlib.sha256(json.dumps([mode, result_inputs], sort_keys=True,
            separators=(",", ":"), allow_nan=False).encode("utf-8")).hexdigest()
        requested_ray_count = sum(
            max(0, int(emitter.get("ray_count", 0)))
            for emitter in request_payload.get("emitters", [])
            if isinstance(emitter, dict) and emitter.get("enabled", True)
        )
        requested_ray_count *= requested_receiver_pass_count(request_payload)
        job_id = uuid.uuid4().hex
        job = {
            "job_id": job_id,
            "status": "queued",
            "phase": "queued",
            "phase_detail": "실행 대기 중",
            "processed_rays": 0,
            "total_rays": requested_ray_count,
            "progress": 0.0,
            "elapsed_sec": 0.0,
            "estimated_remaining_sec": None,
            "rays_per_sec": 0.0,
            "stop_requested": False,
            "stopped_early": False,
            "resume_available": False,
            "resume_count": 0,
            "created_at": time.time(),
            "_diagnostic_request_id": request_id.get(),
            "_diagnostic_started_at": submitted_at,
            "_diagnostic_trace_context": trace_context,
            "_result_key": result_key,
            "_diagnostic_start_memory": _process_memory_snapshot(),
        }
        config = request_payload.get("config")
        if not isinstance(config, dict):
            config = {}
        observer = request_payload.get("observer_probe")
        job_details = {
            "mode": mode,
            "case_id": resume_scope.removeprefix("preview:") if isinstance(resume_scope, str) else None,
            "input_fingerprint": fingerprint,
            "rays": requested_ray_count,
            "max_depth": config.get("max_depth"),
            "observer_measurement": observer.get("measurement") if isinstance(observer, dict) else None,
        }
        log_event("ray.submit", job_id=job_id, result_input_fingerprint=result_key, force_recompute=restart,
                  **trace_context, **job["_diagnostic_start_memory"], **job_details)
        with self._state_lock:
            if any(j["status"] in {"queued", "running"} for j in self._sensor_comparison_jobs.values()):
                raise ValueError("광량 비교를 마치거나 중지한 후 해석하세요.")
            resume = next((session for session in self._raytrace_sessions.values()
                if session.paused and not session.cancelled and session.fingerprint == fingerprint), None) if not restart else None
            job["_result_cache_decision"] = (
                "forced_recompute" if restart else "resume" if resume is not None else "miss"
            )
            if not restart and resume is None:
                previous = next((
                    candidate for candidate in reversed(self._raytrace_jobs.values())
                    if candidate.get("_result_key") == result_key
                    and candidate.get("status") == "completed"
                    and candidate.get("_result_reusable")
                ), None)
                if previous is not None:
                    source_job_id = previous.get("result_reused_from_job_id") or previous["job_id"]
                    self._raytrace_jobs[job_id] = job
                    self._update_raytrace_job(
                        job_id, status="completed", phase="completed",
                        phase_detail="동일 입력의 완료 결과 재사용",
                        result=previous["result"], result_reused_from_job_id=source_job_id,
                        processed_rays=previous["processed_rays"], total_rays=previous["total_rays"],
                        progress=1.0, completed_at=time.time(), estimated_remaining_sec=0.0,
                        preparation_elapsed_sec=0.0, trace_elapsed_sec=0.0, post_elapsed_sec=0.0,
                        _result_reusable=True, _result_cache_decision="hit",
                    )
                    self._prune_raytrace_jobs_locked()
                    return dict(job)
            for old_id, session in list(self._raytrace_sessions.items()):
                if session is resume:
                    continue
                session.cancelled = True
                session.wake.set()
                self._raytrace_sessions.pop(old_id, None)
                if old_id in self._raytrace_jobs:
                    self._raytrace_jobs[old_id].update(resume_available=False,
                        resume_unavailable_reason="다른 해석 시작 또는 입력 변경으로 이어 실행 상태 해제")
            if resume is not None:
                old_id = resume.job_id
                old = self._raytrace_jobs[old_id]
                for key in ("processed_rays", "total_rays", "progress", "elapsed_sec", "geometry_cache_hit",
                            "preparation_elapsed_sec", "_diagnostic_prep_stages"):
                    if key in old:
                        job[key] = old[key]
                job.update(status="running",phase="tracing",phase_detail="중단 지점에서 이어 계산 중",
                    resumed_from_job_id=old_id,resume_count=resume.resume_count+1,
                    _diagnostic_trace_baseline_sec=old.get("trace_elapsed_sec"))
                old.update(resume_available=False,resumed_by_job_id=job_id)
                self._raytrace_sessions.pop(old_id)
                resume.job_id = job_id
                resume.paused = False
                resume.resume_count += 1
                self._raytrace_sessions[job_id] = resume
                self._raytrace_jobs[job_id] = job
                resume.wake.set()
                self._prune_raytrace_jobs_locked()
                print(f"[RAY] job resume | {old_id[:8]} -> {job_id[:8]} | processed={job['processed_rays']}/{job['total_rays']}", flush=True)
                log_event("ray.resume", job_id=job_id, resumed_from_job_id=old_id,
                          processed_rays=job["processed_rays"], total_rays=job["total_rays"])
                return dict(job)
            superseded_job_count = 0
            for existing_job in self._raytrace_jobs.values():
                if existing_job.get("status") not in {"queued", "running"}:
                    continue
                existing_job["stop_requested"] = True
                existing_job["phase"] = "stopping"
                superseded_job_count += 1
            self._raytrace_jobs[job_id] = job
            predecessors = tuple(self._raytrace_workers.values())
            finished = threading.Event()
            self._raytrace_workers[job_id] = finished
            observer = request_payload.get("observer_probe")
            session = _RayTraceSession(job_id, fingerprint, finished) if self._supports_pause and (not observer or observer.get("measurement") == "radiance") else None
            if session is not None:
                self._raytrace_sessions[job_id] = session
            self._prune_raytrace_jobs_locked()

        print(
            "[RAY] job start | {} | rays={} depth={} backend={} | stopped_previous={}".format(
                job_id[:8],
                requested_ray_count,
                config.get("max_depth", "?"),
                config.get("intersection_backend", "auto"),
                superseded_job_count,
            ),
            flush=True,
        )

        worker = threading.Thread(
            target=copy_context().run,
            args=(self._run_raytrace_worker, job_id, scene_mesh, request_payload, scene_identity, session, predecessors, finished),
            daemon=True,
            name="raytrace-{}".format(job_id[:8]),
        )
        try:
            worker.start()
        except Exception:
            with self._state_lock:
                self._raytrace_workers.pop(job_id, None)
                self._raytrace_sessions.pop(job_id, None)
            finished.set()
            self._update_raytrace_job(job_id, status="failed", phase="failed", completed_at=time.time())
            raise
        with self._state_lock:
            return dict(self._raytrace_jobs[job_id])

    def server_diagnostic_snapshot(self) -> dict[str, Any]:
        fields = (
            "status", "phase", "phase_detail", "progress", "processed_rays",
            "total_rays", "batch", "stop_requested", "stopped_early", "resume_available",
        )
        summaries = []
        with self._state_lock:
            for kind, jobs in (
                ("raytrace", self._raytrace_jobs),
                ("sensor_comparison", self._sensor_comparison_jobs),
            ):
                latest_id = next(reversed(jobs), None)
                for job_id, job in jobs.items():
                    if job_id == latest_id or job.get("status") in {"queued", "running"}:
                        summaries.append({
                            "kind": kind,
                            "job_id": job_id,
                            **{key: job[key] for key in fields if key in job},
                        })
        return {"jobs": summaries, **_process_memory_snapshot()}

    def raytrace_job_snapshot(
        self,
        job_id: str,
    ) -> Optional[dict[str, Any]]:
        with self._state_lock:
            job = self._raytrace_jobs.get(job_id)
            if job is None:
                return None
            snapshot = dict(job)
            started = job.get("_diagnostic_started_at")
            if started is not None and job["status"] in {"queued", "running"}:
                snapshot["total_elapsed_sec"] = time.perf_counter() - started
            return snapshot

    def stop_raytrace_job(self, job_id: str) -> Optional[dict[str, Any]]:
        with self._state_lock:
            job = self._raytrace_jobs.get(job_id)
            if job is None:
                return None
            if job.get("status") in {"queued", "running"}:
                job["stop_requested"] = True
                job["phase"] = "stopping"
            return dict(job)

    def run_raytrace_direct(
        self,
        request_payload: dict[str, Any],
    ) -> dict[str, Any]:
        with self._state_lock:
            if any(j["status"] in {"queued", "running"} for j in self._sensor_comparison_jobs.values()):
                raise ValueError("광량 비교를 마치거나 중지한 후 해석하세요.")
        started = time.perf_counter()
        validate_bsdf_request(request_payload)
        scene_mesh, scene_identity, trace_context = self._trace_scene_for_request(request_payload)
        prep_stages = {}

        def report_timing(stage, seconds):
            name = stage.partition(" changed_fields=")[0]
            prep_stages[name] = prep_stages.get(name, 0.0) + seconds
            log_event("ray.geometry_stage", stage=stage, elapsed_sec=seconds,
                      **trace_context, **_process_memory_snapshot())

        log_event("ray.direct_start", **trace_context)
        trace_input = self._build_trace_input_for_request(
            scene_mesh,
            request_payload,
            scene_identity=scene_identity,
            report_timing=report_timing,
        )
        trace_started = time.perf_counter()
        result = trace_receiver_passes(self._trace_runner, trace_input)
        post_started = time.perf_counter()
        payload = result.to_dict()
        finished = time.perf_counter()
        diagnostics = dict(
            prep_sec=trace_started - started, trace_sec=post_started - trace_started,
            post_sec=finished - post_started, total_sec=finished - started, **_trace_diagnostics(payload),
        )
        log_event("ray.direct_end", prep_stages_sec=prep_stages, run_id=payload.get("run_id"),
                  stage_timings_sec=_trace_stage_timings(trace_context, prep_stages, diagnostics),
                  **trace_context, **diagnostics)
        return payload

    def start_sensor_comparison(self, payload):
        from leakage_simulator.sensor_comparison import ComparisonOptions, run_sensor_comparison
        options = ComparisonOptions(**payload.get("options", {}))
        request = json.loads(json.dumps(payload["request"], allow_nan=False))
        validate_bsdf_request(request)
        scene, scene_identity, trace_context = self._trace_scene_for_request(request)
        trace_context["analysis_mode"] = "sensor_comparison"
        trace_context["compute_backend"] = "gpu_cuda"
        job_id = uuid.uuid4().hex
        job = dict(job_id=job_id, status="queued", phase="preparing", stop_requested=False,
            input_request=json.loads(json.dumps(request,allow_nan=False)),
            input_request_sha256=hashlib.sha256(json.dumps(request,sort_keys=True,separators=(',',':'),allow_nan=False).encode('utf-8')).hexdigest(),
            scene_token=request.get("scene_token"), execution_backend="gpu_cuda", progress=0., batch=0, report=None, error=None)
        with self._state_lock:
            if any(j.get("status") in {"queued", "running"} for j in list(self._raytrace_jobs.values())+list(self._sensor_comparison_jobs.values())):
                raise ValueError("진행 중인 해석을 마치거나 중지한 후 비교하세요.")
            self._sensor_comparison_jobs[job_id] = job
            while len(self._sensor_comparison_jobs) > 8:
                self._sensor_comparison_jobs.pop(next(iter(self._sensor_comparison_jobs)))
        def stopped():
            with self._state_lock:
                return job["stop_requested"]
        def progress(batch, phase, done, total):
            with self._state_lock:
                phase_index = {"forward": 0, "forward_source": 1, "reverse": 2}.get(phase)
                fraction = job["progress"] if phase_index is None else (
                    batch*3+phase_index+done/max(1, total))/(options.batches*3)
                job.update(batch=batch+1, phase=phase, progress=max(job["progress"], min(.99, fraction)))
        def worker():
            started = time.perf_counter()
            prep_sec = None
            report = None
            log_event("sensor.start", job_id=job_id, input_fingerprint=job["input_request_sha256"],
                      **trace_context)
            try:
                with self._state_lock:
                    job["status"] = "running"
                trace = self._build_trace_input_for_request(
                    scene, request, should_stop=stopped, scene_identity=scene_identity,
                    report_timing=lambda stage, seconds: log_event(
                        "ray.geometry_stage", job_id=job_id, stage=stage, elapsed_sec=seconds,
                        **trace_context, **_process_memory_snapshot(),
                    ),
                )
                prep_sec = time.perf_counter() - started
                report = run_sensor_comparison(trace, options, stopped, progress)
                report.update(input_request=job['input_request'],input_request_sha256=job['input_request_sha256'])
                with self._state_lock:
                    job.update(report=report, status="stopped" if report.get("reason") == "stopped" else "completed",
                        phase="finished", progress=1. if report.get("complete") else job["progress"],
                        geometry_cache_hit=trace.geometry_cache_hit)
            except InterruptedError:
                with self._state_lock:
                    job.update(status="stopped", phase="finished")
            except Exception as exc:
                traceback.print_exc()
                with self._state_lock:
                    job.update(status="failed", phase="finished", error=str(exc))
            finally:
                summary = report or {}
                log_event("sensor.end", job_id=job_id, status=job["status"], error=job["error"],
                          reason=summary.get("reason"), prep_sec=prep_sec, trace_sec=summary.get("runtime_sec"),
                          total_sec=time.perf_counter() - started,
                          compute_execution_state=summary.get("compute_execution_state"),
                          failed_execution=summary.get("failed_execution"), **trace_context)
        threading.Thread(target=copy_context().run, args=(worker,),
                         daemon=True, name="sensor-comparison").start()
        return self.sensor_comparison_status(job_id)

    def sensor_comparison_status(self, job_id=None, stop=False):
        with self._state_lock:
            if not job_id:
                job_id = next(reversed(self._sensor_comparison_jobs), None)
            job = self._sensor_comparison_jobs.get(job_id)
            if job is None:
                if stop or job_id:
                    raise ValueError("광량 비교 작업을 찾을 수 없습니다.")
                return None
            if stop and job["status"] in {"queued", "running"}:
                job["stop_requested"] = True
            return json.loads(json.dumps(job, allow_nan=False))

    def validate_observer_receiver(self, request_payload):
        """Path audit plus an isolated CPU replay; never commits a product run."""
        with self._state_lock:
            if any(job.get("status") in {"queued", "running"} for job in list(self._raytrace_jobs.values())+list(self._sensor_comparison_jobs.values())):
                raise ValueError("진행 중인 해석을 마친 후 경로를 검증하세요.")
        validate_bsdf_request(request_payload)
        started = time.perf_counter()
        scene = self._scene_mesh_for_request(request_payload)
        trace = self._build_trace_input_for_request(scene, request_payload)
        from leakage_simulator.bsdf_guard import bind_bsdf_profiles
        from leakage_simulator.optics import OpticalPropertyResolver
        from leakage_simulator.raytracer import _build_receiver_frame
        from leakage_simulator.types import ReceiverGrid
        from leakage_simulator.observer_path_validation import validate_receiver_evidence
        profiles, _ = bind_bsdf_profiles(trace.optical_profiles, trace.bsdf_assets, trace.config)
        resolved = OpticalPropertyResolver(trace.mesh, profiles, trace.optical_assignments).resolve_all()
        frames = [_build_receiver_frame(r) for r in trace.receivers if r.enabled]
        for frame in frames:
            if trace.analysis_roi:
                frame.roi_boxes = tuple(trace.analysis_roi.get("detection_boxes", []))
        if not any(frame.receiver.observer_reference_path for frame in frames):
            raise ValueError("검증할 대표 경로가 없습니다.")
        grids = {f.receiver.receiver_id: ReceiverGrid.empty(f.receiver) for f in frames}
        checks = validate_receiver_evidence(trace, frames, grids, resolved)
        from leakage_simulator.forward_path_replay import replay_forward_path
        for check in checks:
            if check["path_valid"]:
                check["diagnosis"] = "reference_path_valid"
            check["forward_hit_count"] = None
            check["forward_energy_cutoff_count"] = None
            receiver = next(f.receiver for f in frames if f.receiver.receiver_id == check['receiver_id'])
            check['forward_replay'] = replay_forward_path(trace,receiver,resolved)
        return dict(receiver_checks=checks, simulation_run_started=False,
            validation_scope='representative_geometry_and_isolated_forward_replay',
            diagnostic_forward_replay_started=any(check['forward_replay']['state'] != 'unavailable' for check in checks),
            geometry_cache_hit=trace.geometry_cache_hit, runtime_sec=time.perf_counter()-started)

    def build_section_cap(
        self,
        request_payload: dict[str, Any],
    ) -> dict[str, Any]:
        scene_token = str(request_payload.get("scene_token") or "")
        with self._state_lock:
            viewer_mesh = self._scene_viewer_mesh_cache.get(scene_token)
        if viewer_mesh is None:
            raise ValueError(
                "CAD scene cache expired. Reload the CAD model and try again"
            )
        return build_section_cap_contours(
            viewer_mesh,
            axis=str(request_payload.get("axis") or ""),
            position=float(request_payload.get("position", 0.0)),
            hidden_component_ids=[
                int(value)
                for value in request_payload.get("hidden_component_ids", [])
            ],
            transform_rules=[
                value
                for value in request_payload.get("transform_rules", [])
                if isinstance(value, dict)
            ],
        )

    def register_output_file(self, path_text: Optional[str]) -> None:
        if not path_text:
            return
        path = Path(path_text).resolve()
        if path.exists():
            with self._state_lock:
                self._output_file_index[path.name] = path

    def resolve_output_file(self, output_name: str) -> Optional[Path]:
        if not re.fullmatch(r"[A-Za-z0-9_.-]+", output_name):
            raise ValueError("Invalid file name")
        with self._state_lock:
            registered = self._output_file_index.get(output_name)
        path = registered or (self.output_dir / output_name)
        return path if path.is_file() else None

    def _scene_mesh_for_request(
        self,
        request_payload: dict[str, Any],
    ) -> dict[str, Any]:
        return self._trace_scene_for_request(request_payload)[0]

    def _trace_scene_for_request(self, request_payload: dict[str, Any]) -> tuple[dict[str, Any], str, dict[str, Any]]:
        scene_token = str(request_payload.get("scene_token") or "")
        geometry_mode = "preview" if request_payload.get("geometry_mode") == "preview" else "precision"
        scope = request_payload.get("resume_scope")
        scope = scope if isinstance(scope, str) else ""
        observer = request_payload.get("observer_probe")
        config = request_payload.get("config")
        if not isinstance(config, dict):
            config = {}
        analysis_mode = "precision"
        if scope.startswith("preview:") or geometry_mode == "preview":
            analysis_mode = "preview"
        elif scope.startswith("batch:"):
            analysis_mode = "batch_precision"
        with self._state_lock:
            if geometry_mode == "preview":
                scene_mesh = self._scene_viewer_mesh_cache.get(scene_token)
            else:
                scene_mesh = self._scene_mesh_cache.get(scene_token)
            identity = self._scene_identities.get(scene_token, scene_token)
            record = self._scene_records.get(scene_token)
            load = self._scene_load_diagnostics.get(scene_token)
            sources = []
            if record is not None:
                payload, source = record
                paths = (payload.get("metadata") or {}).get("source_files")
                sources = self._diagnostic_cad_sources(paths or [source])
        if scene_mesh is None:
            raise ValueError(
                "CAD scene cache expired. Reload the CAD model and run again"
            )
        return scene_mesh, identity, {
            "scene_token": scene_token,
            "scene_identity": identity,
            "cad_sources": sources,
            "cad_scene_load": load,
            "analysis_mode": analysis_mode,
            "geometry_mode": geometry_mode,
            "compute_backend": config.get("compute_backend", "cpu"),
            "intersection_backend": config.get("intersection_backend", "auto"),
            "observer_search_mode": observer.get("search_mode") if isinstance(observer, dict) else None,
        }

    def _trace_geometry_cache_key(
        self,
        scene_mesh: dict[str, Any],
        request_payload: dict[str, Any],
        parts: Optional[dict[str, str]] = None,
        *,
        scene_identity: str | None = None,
    ) -> str:
        excluded = sorted(
            int(value)
            for value in request_payload.get("excluded_component_ids", [])
        )
        excluded_set = set(excluded)
        component_ids = scene_mesh.get("face_component_ids") or []
        preserved_emitter_faces = sorted({
            int(face_index)
            for emitter in request_payload.get("emitters", [])
            if str(emitter.get("emitter_type") or "face") == "face"
            for face_index in emitter.get("face_indices", [])
            if 0 <= int(face_index) < len(component_ids)
            and component_ids[int(face_index)] is not None
            and int(component_ids[int(face_index)]) in excluded_set
        })
        preserved_emitter_components = sorted({
            int(component_id)
            for emitter in request_payload.get("emitters", [])
            if str(emitter.get("emitter_type") or "face") == "face"
            for component_id in emitter.get("source_component_ids", [])
            if int(component_id) in excluded_set
        })
        geometry_state = {
            "scene_identity": scene_identity or str(request_payload.get("scene_token") or ""),
            "geometry_mode": str(
                request_payload.get("geometry_mode") or "precision"
            ),
            "transform_rules": request_payload.get("transform_rules", []),
            "excluded_component_ids": excluded,
            "roi_faces": sorted(int(value) for value in request_payload.get("roi_faces", [])),
            "roi_clip_boxes": request_payload.get("roi_clip_boxes", []),
            "analysis_roi": request_payload.get("analysis_roi"),
            "roi_emitter_geometry": [{key: item.get(key) for key in (
                "emitter_id", "emitter_type", "face_indices", "source_component_ids", "center", "u_axis", "v_axis",
                "width_mm", "height_mm", "surface_construction", "polygon_vertices")}
                for item in request_payload.get("emitters", [])] if request_payload.get("analysis_roi") or request_payload.get("roi_faces") or request_payload.get("roi_clip_boxes") else [],
            "roi_depth_receivers": [{
                **{key: receiver.get(key) for key in ("normal", "u_axis", "v_axis", "width_mm", "height_mm")},
                "center_z": receiver.get("center", (0.0, 0.0, 0.0))[2],
            }
                for receiver in request_payload.get("receivers", [])] if any(
                box.get("z_unbounded") is True for box in [
                    *request_payload.get("roi_clip_boxes", []),
                    *(request_payload.get("analysis_roi") or {}).get("clip_boxes", [])]) else [],
            "preserved_emitter_faces": preserved_emitter_faces,
            "preserved_emitter_components": preserved_emitter_components,
            "preview_blockers": request_payload.get("preview_blockers", []),
        }
        encoded = json.dumps(
            geometry_state,
            sort_keys=True,
            separators=(",", ":"),
        ).encode("utf-8")
        if parts is not None:
            parts.update({
                key: hashlib.sha256(json.dumps(value, sort_keys=True).encode("utf-8")).hexdigest()
                for key, value in geometry_state.items()
            })
        return hashlib.sha256(encoded).hexdigest()

    def _build_trace_input_for_request(
        self,
        scene_mesh: dict[str, Any],
        request_payload: dict[str, Any],
        should_stop: Optional[Callable[[], bool]] = None,
        report_phase: Optional[Callable[[str], None]] = None,
        report_timing: Optional[Callable[[str, float], None]] = None,
        *,
        scene_identity: str | None = None,
        diagnostic_job_id: str | None = None,
    ) -> Any:
        def phase(detail: str) -> None:
            if report_phase is not None:
                report_phase(detail)

        if should_stop is not None and should_stop():
            raise InterruptedError("Ray trace preparation stopped")
        phase("정밀 CAD Mesh 확인 중")
        deferred = callable(scene_mesh.get("_deferred_trace_loader"))
        started = time.perf_counter()
        scene_mesh = self._resolve_deferred_trace_mesh(scene_mesh)
        if report_timing is not None:
            report_timing("trace_mesh_deferred_or_wait" if deferred else "trace_mesh_available", time.perf_counter() - started)
        if should_stop is not None and should_stop():
            raise InterruptedError("Ray trace preparation stopped")
        phase("Emitter 및 ROI Surface 매핑 중")
        started = time.perf_counter()
        viewer_request = request_payload
        request_payload = self._map_viewer_faces_to_trace(
            scene_mesh,
            request_payload,
            should_stop,
        )
        if report_timing is not None:
            report_timing("viewer_to_trace_face_map", time.perf_counter() - started)
        if self._trace_input_builder is not build_direct_trace_input:
            phase("Ray Tracing 입력 구성 중")
            trace_input = self._trace_input_builder(scene_mesh, request_payload)
            if should_stop is not None and should_stop():
                raise InterruptedError("Ray trace preparation stopped")
            return trace_input
        phase("Geometry cache 확인 중")
        parts: dict[str, str] = {}
        started = time.perf_counter()
        if scene_identity is None:
            with self._state_lock:
                scene_identity = self._scene_identities.get(str(request_payload.get("scene_token") or ""))
        cache_key = self._trace_geometry_cache_key(scene_mesh, request_payload, parts, scene_identity=scene_identity)
        with self._state_lock:
            previous_parts = self._last_trace_geometry_parts
            self._last_trace_geometry_parts = parts
            # Refresh cache insertion order on a hit so the repeatedly used
            # Preview geometry survives experiments with several alternatives.
            prepared = self._trace_geometry_cache.pop(cache_key, None)
            if prepared is not None:
                self._trace_geometry_cache[cache_key] = prepared
            build_state = self._trace_geometry_builds.get(cache_key)
            is_builder = prepared is None and build_state is None
            if is_builder:
                build_state = _TraceGeometryBuildState()
                self._trace_geometry_builds[cache_key] = build_state
        if report_timing is not None:
            if prepared is not None:
                cache_stage = "prepared_cache_hit"
            elif not is_builder:
                cache_stage = "prepared_cache_wait"
            else:
                changed = ",".join(key for key in parts if previous_parts.get(key) != parts[key])
                reason = ("first_lookup" if not previous_parts else changed or "same_as_previous_lookup")
                cache_stage = f"prepared_cache_miss changed_fields={reason}"
            report_timing(cache_stage, time.perf_counter() - started)
        cache_hit = prepared is not None
        if prepared is None:
            assert build_state is not None
            if not is_builder:
                # A superseded/restarted Preview may request the same geometry
                # while the first worker is still preparing it. Reuse that
                # build instead of creating a second multi-million-face BVH.
                while not build_state.event.wait(timeout=0.05):
                    if should_stop is not None and should_stop():
                        raise InterruptedError("Ray trace preparation stopped")
                if build_state.error is not None:
                    if (
                        isinstance(build_state.error, InterruptedError)
                        and not (should_stop is not None and should_stop())
                    ):
                        return self._build_trace_input_for_request(
                            scene_mesh,
                            viewer_request,
                            should_stop,
                            report_phase,
                            report_timing,
                            scene_identity=scene_identity,
                            diagnostic_job_id=diagnostic_job_id,
                        )
                    raise build_state.error
                prepared = build_state.prepared
                if prepared is None:
                    raise RuntimeError("Prepared geometry build completed without a result")
                cache_hit = True
            else:
                try:
                    phase("Trace Mesh 및 BVH 생성 중")
                    prepared = build_prepared_trace_geometry(
                        scene_mesh,
                        request_payload,
                        should_stop=should_stop,
                        **({"report_timing": report_timing} if report_timing is not None else {}),
                    )
                except Exception as exc:
                    with self._state_lock:
                        build_state.error = exc
                        self._trace_geometry_builds.pop(cache_key, None)
                        build_state.event.set()
                    raise
                with self._state_lock:
                    memory_before = _process_memory_snapshot()
                    prepared_faces = len(prepared.mesh.faces)
                    admitted = prepared_faces <= self._max_cached_prepared_faces
                    if admitted:
                        self._trace_geometry_cache[cache_key] = prepared
                    cached_faces = sum(len(value.mesh.faces) for value in self._trace_geometry_cache.values())
                    evicted_entries = []
                    while (
                        len(self._trace_geometry_cache) > self._max_jobs
                        or cached_faces > self._max_cached_prepared_faces
                    ):
                        oldest_key = next(iter(self._trace_geometry_cache))
                        oldest = self._trace_geometry_cache.pop(oldest_key)
                        cached_faces -= len(oldest.mesh.faces)
                        evicted_entries.append({
                            "cache_key": oldest_key,
                            "faces": len(oldest.mesh.faces),
                            "shallow_bytes": _prepared_geometry_shallow_bytes(oldest),
                        })
                        del oldest
                    memory_after = _process_memory_snapshot()
                    build_state.prepared = prepared
                    self._trace_geometry_builds.pop(cache_key, None)
                    build_state.event.set()
                log_event("ray.prepared_cache_store", job_id=diagnostic_job_id,
                          cache_key=cache_key, admitted=admitted,
                          prepared_faces=prepared_faces, cached_faces=cached_faces,
                          prepared_shallow_bytes=_prepared_geometry_shallow_bytes(prepared),
                          evicted_entries=len(evicted_entries), evictions=evicted_entries,
                          face_limit=self._max_cached_prepared_faces, entry_limit=self._max_jobs,
                          memory_before_eviction=memory_before, memory_after_eviction=memory_after)
        if cache_hit:
            phase("기존 Trace Mesh 및 BVH 불러오는 중")
        phase("Emitter 및 Receiver 계산 입력 구성 중")
        started = time.perf_counter()
        trace_input = build_direct_trace_input(
            scene_mesh,
            request_payload,
            prepared_geometry=prepared,
            geometry_cache_hit=cache_hit,
        )
        if report_timing is not None:
            report_timing("emitter_receiver_input", time.perf_counter() - started)
        return trace_input

    @staticmethod
    def _resolve_deferred_trace_mesh(
        scene_mesh: dict[str, Any],
    ) -> dict[str, Any]:
        loader = scene_mesh.get("_deferred_trace_loader")
        if not callable(loader):
            return scene_mesh
        lock = scene_mesh.get("_deferred_trace_lock")
        if lock is None:
            raise RuntimeError("Deferred trace mesh lock is unavailable")
        with lock:
            loader = scene_mesh.get("_deferred_trace_loader")
            if not callable(loader):
                return scene_mesh
            viewer_sources = scene_mesh.get("_viewer_face_source_ids") or []
            print("[CAD] deferred trace mesh      START", flush=True)
            started_at = time.perf_counter()
            resolved = loader()
            if not isinstance(resolved, dict):
                raise RuntimeError("Deferred trace mesh loader returned invalid data")
            scene_mesh.update(resolved)
            scene_mesh["_viewer_face_source_ids"] = viewer_sources
            scene_mesh.pop("_deferred_trace_loader", None)
            print(
                "[CAD] deferred trace mesh   {:>8.3f}s | {} faces".format(
                    time.perf_counter() - started_at,
                    len(scene_mesh.get("faces") or []),
                ),
                flush=True,
            )
            return scene_mesh

    @staticmethod
    def _map_viewer_faces_to_trace(
        scene_mesh: dict[str, Any],
        request_payload: dict[str, Any],
        should_stop: Optional[Callable[[], bool]] = None,
    ) -> dict[str, Any]:
        """Expand display-face references to precision trace triangles.

        Both tessellations carry the same authored B-rep source-face ID. This
        keeps ROI, face emitters and face-level material assignments exact even
        when one display triangle represents many simulation triangles.
        """
        viewer_sources = scene_mesh.get("_viewer_face_source_ids")
        trace_sources = scene_mesh.get("face_source_ids")
        if not viewer_sources or not trace_sources:
            return request_payload

        normalized = dict(request_payload)
        emitters = [
            dict(item) if isinstance(item, dict) else item
            for item in request_payload.get("emitters", [])
        ]
        assignments = [
            dict(item) if isinstance(item, dict) else item
            for item in request_payload.get("optical_assignments", [])
        ]

        referenced_viewer_faces: set[int] = set()
        for emitter in emitters:
            if (
                isinstance(emitter, dict)
                and str(emitter.get("emitter_type") or "face") == "face"
            ):
                referenced_viewer_faces.update(
                    int(value) for value in emitter.get("face_indices", [])
                )
        referenced_viewer_faces.update(
            int(value) for value in request_payload.get("roi_faces", [])
        )
        analysis_roi = request_payload.get("analysis_roi")
        if isinstance(analysis_roi, dict):
            referenced_viewer_faces.update(
                int(value) for value in analysis_roi.get("face_indices", [])
            )
        for assignment in assignments:
            if (
                isinstance(assignment, dict)
                and assignment.get("target_type") == "faces"
            ):
                referenced_viewer_faces.update(
                    int(value) for value in assignment.get("face_indices", [])
                )
        if not referenced_viewer_faces:
            return request_payload

        # CAD source arrays are immutable within a loaded scene. Keep the
        # source->precision index with that scene rather than scanning every
        # precision triangle again for each angle/material/Ray-count change.
        lock = scene_mesh.setdefault("_trace_face_mapping_lock", threading.RLock())
        with lock:
            cached = scene_mesh.get("_trace_face_mapping")
            if cached is not None and cached[0] is trace_sources and cached[1] == len(trace_sources):
                source_to_trace = cached[2]
            else:
                source_to_trace: dict[int, array] = {}
                for trace_face_index, source_id in enumerate(trace_sources):
                    if trace_face_index % 4096 == 0 and should_stop is not None and should_stop():
                        raise InterruptedError("Ray trace preparation stopped")
                    source = int(source_id)
                    target = source_to_trace.get(source)
                    if target is None:
                        target = source_to_trace[source] = array("Q")
                    target.append(trace_face_index)
                scene_mesh["_trace_face_mapping"] = (trace_sources, len(trace_sources), source_to_trace)

        def expand(face_indices: Any) -> list[int]:
            source_ids = {
                int(viewer_sources[int(face_index)])
                for face_index in (face_indices or [])
                if 0 <= int(face_index) < len(viewer_sources)
            }
            return [
                trace_face_index
                for source_id in source_ids
                for trace_face_index in source_to_trace.get(source_id, [])
            ]

        for emitter in emitters:
            if (
                isinstance(emitter, dict)
                and str(emitter.get("emitter_type") or "face") == "face"
            ):
                face_indices = emitter.get("face_indices") or []
                # Keeping only the surviving faces changes the emitting area
                # and can concentrate total power onto a different surface.
                if any(
                    not 0 <= int(index) < len(viewer_sources)
                    or int(viewer_sources[int(index)]) not in source_to_trace
                    for index in face_indices
                ):
                    raise ValueError("CAD Surface 광원 면이 해석 메시에서 누락되었습니다. 도면을 다시 열고 광원 면을 확인하세요.")
                emitter["face_indices"] = expand(face_indices)
        for assignment in assignments:
            if (
                isinstance(assignment, dict)
                and assignment.get("target_type") == "faces"
            ):
                assignment["face_indices"] = expand(
                    assignment.get("face_indices")
                )

        normalized["emitters"] = emitters
        normalized["optical_assignments"] = assignments
        if request_payload.get("roi_faces"):
            normalized["roi_faces"] = expand(request_payload.get("roi_faces"))
        if isinstance(analysis_roi, dict) and analysis_roi.get("face_indices"):
            normalized["analysis_roi"] = dict(
                analysis_roi, face_indices=expand(analysis_roi["face_indices"]),
            )
        return normalized

    @staticmethod
    def _scene_cache_key(cad_path: str) -> str:
        path = Path(cad_path)
        try:
            resolved = path.resolve()
            stat = resolved.stat()
        except OSError:
            return cad_path
        return "{}|{}|{}".format(
            resolved,
            stat.st_size,
            stat.st_mtime_ns,
        )

    def _update_raytrace_job(
        self,
        job_id: str,
        **updates: Any,
    ) -> None:
        terminal = None
        with self._state_lock:
            job = self._raytrace_jobs.get(job_id)
            if job is not None:
                previous_status = job.get("status")
                job.update(updates)
                if job.get("status") in {"completed", "cancelled", "failed"} and previous_status != job.get("status"):
                    started = job.get("_diagnostic_started_at")
                    if started is not None:
                        job["total_elapsed_sec"] = time.perf_counter() - started
                    terminal = dict(job)
        if terminal is not None:
            trace_sec = terminal.get("trace_elapsed_sec")
            baseline = terminal.get("_diagnostic_trace_baseline_sec")
            reused_from = terminal.get("result_reused_from_job_id")
            memory = _process_memory_snapshot()
            initial_memory = terminal.get("_diagnostic_start_memory", {})
            initial_rss = initial_memory.get("rss_bytes")
            rss = memory.get("rss_bytes")
            initial_commit = initial_memory.get("private_commit_bytes")
            commit = memory.get("private_commit_bytes")
            result = terminal.get("result") or {}
            diagnostics = {
                "result_reused_from_job_id": reused_from,
                "result_cache_decision": terminal.get("_result_cache_decision"),
                "result_cache_eligible": terminal.get("_result_reusable", False),
                "result_cache_ineligible_reasons": terminal.get("_result_cache_ineligible_reasons", []),
                "trace_mesh_cache": "skipped" if reused_from else terminal.get("_trace_mesh_cache"),
                "prepared_geometry_cache": "skipped" if reused_from else terminal.get("_prepared_geometry_cache"),
                "prepared_cache_changed_fields": terminal.get("_prepared_cache_changed_fields"),
                "previous_worker_wait_sec": terminal.get("_previous_worker_wait_sec"),
                "rss_start_bytes": initial_rss,
                "rss_delta_bytes": rss - initial_rss if rss is not None and initial_rss is not None else None,
                "private_commit_start_bytes": initial_commit,
                "private_commit_delta_bytes": commit - initial_commit
                if commit is not None and initial_commit is not None else None,
                "prep_sec": terminal.get("preparation_elapsed_sec"),
                "trace_sec": trace_sec,
                "trace_segment_sec": max(0., trace_sec - (baseline or 0.)) if trace_sec is not None else None,
                "post_sec": terminal.get("post_elapsed_sec"),
                "total_sec": terminal.get("total_elapsed_sec"),
                "prep_stages_sec": terminal.get("_diagnostic_prep_stages", {}),
                "run_id": result.get("run_id"),
                "resumed_from_job_id": terminal.get("resumed_from_job_id"),
                **memory,
                "geometry_cache_hit": terminal.get("geometry_cache_hit"),
                **_trace_diagnostics({} if reused_from else result),
            }
            trace_context = terminal.get("_diagnostic_trace_context", {})
            log_event("ray.end", job_id=job_id, request_id=terminal.get("_diagnostic_request_id"),
                      status=terminal.get("status"), phase=terminal.get("phase"),
                      processed_rays=terminal.get("processed_rays"), total_rays=terminal.get("total_rays"),
                      stopped_early=terminal.get("stopped_early"), error=terminal.get("error"),
                      trace_timing_scope="cumulative_active" if terminal.get("resumed_from_job_id") else "job",
                      stage_timings_sec=_trace_stage_timings(trace_context, diagnostics["prep_stages_sec"], diagnostics),
                      **trace_context, **diagnostics)
            print("[RAY] job end | {} | status={} phase={} | processed={}/{} progress={:.1%} | stop_requested={} | {} | diagnostics={}".format(
                job_id, terminal.get("status"), terminal.get("phase"),
                terminal.get("processed_rays", 0), terminal.get("total_rays", 0), terminal.get("progress", 0),
                terminal.get("stop_requested", False), terminal.get("error") or terminal.get("phase_detail", ""),
                json.dumps({
                    **{key: diagnostics[key] for key in ("prep_sec", "trace_sec", "post_sec", "total_sec")},
                    **{section: {key: diagnostics[section][key] for key in (
                        "compute_execution_state", "gpu_cuda_gpu_success_count",
                    ) if key in diagnostics[section]} for section in ("compute", "observer_compute")},
                }, separators=(",", ":"))), flush=True)

    def _run_raytrace_worker(self, job_id, scene_mesh, request_payload, scene_identity, session, predecessors, finished):
        try:
            self._run_raytrace_job(job_id, scene_mesh, request_payload, session, predecessors, scene_identity=scene_identity)
        finally:
            del scene_mesh, request_payload
            try:
                with self._state_lock:
                    cached_geometry_entries = len(self._trace_geometry_cache)
                    cached_geometry_faces = sum(len(entry.mesh.faces) for entry in self._trace_geometry_cache.values())
                    cached_shallow_bytes = sum(_prepared_geometry_shallow_bytes(entry)
                                               for entry in self._trace_geometry_cache.values())
                    retained_results = len({id(job["result"]) for job in self._raytrace_jobs.values() if job.get("result") is not None})
                    queued_workers = len(self._raytrace_workers) - 1
                log_event("ray.worker_released", job_id=session.job_id if session else job_id,
                          prepared_cache_entries=cached_geometry_entries,
                          prepared_cache_shallow_bytes=cached_shallow_bytes,
                          prepared_cache_faces=cached_geometry_faces, retained_results=retained_results,
                          queued_workers=queued_workers, **_process_memory_snapshot())
            finally:
                with self._state_lock:
                    self._raytrace_workers.pop(job_id, None)
                    finished.set()

    def _run_raytrace_job(
        self,
        job_id: str,
        scene_mesh: dict[str, Any],
        request_payload: dict[str, Any],
        session: Optional[_RayTraceSession] = None,
        predecessors: tuple = (),
        *,
        scene_identity: str | None = None,
    ) -> None:
        def update_job(**updates):
            if session is None or not session.cancelled:
                self._update_raytrace_job(session.job_id if session else job_id, **updates)
        preparation_started_at = trace_started_at = post_started = None
        prep_stages = {}

        def interrupted_timings():
            now = time.perf_counter()
            return {
                "preparation_elapsed_sec": preparation_elapsed_sec if trace_started_at is not None else
                (now - preparation_started_at if preparation_started_at is not None else None),
                "trace_elapsed_sec": ((post_started or now) - trace_started_at) if trace_started_at is not None else None,
                "post_elapsed_sec": now - post_started if post_started is not None else None,
            }

        def report_geometry_timing(stage: str, seconds: float) -> None:
            snapshot = _process_memory_snapshot()
            name, _, changed = stage.partition(" changed_fields=")
            cache_fields = {}
            if name.startswith("prepared_cache_"):
                cache_fields["_prepared_geometry_cache"] = name.removeprefix("prepared_cache_")
                if changed:
                    cache_fields["_prepared_cache_changed_fields"] = changed.split(",")
            elif name in {"trace_mesh_deferred_or_wait", "trace_mesh_available"}:
                cache_fields["_trace_mesh_cache"] = "available" if name == "trace_mesh_available" else "resolved_or_waited"
            elif name == "previous_worker_release_wait":
                cache_fields["_previous_worker_wait_sec"] = seconds
            prep_stages[name] = prep_stages.get(name, 0.0) + seconds
            update_job(_diagnostic_prep_stages=dict(prep_stages), **cache_fields)
            log_event("ray.geometry_stage", job_id=job_id, stage=stage, elapsed_sec=seconds,
                      **{key.removeprefix("_"): value for key, value in cache_fields.items()}, **snapshot)
            memory = json.dumps(snapshot, separators=(",", ":"))
            print(f"[RAY] geometry stage | {job_id} | stage={stage} | {seconds:.3f}s | memory={memory}", flush=True)

        def report_phase(phase: str) -> None:
            log_event("ray.phase", job_id=session.job_id if session else job_id,
                      phase=phase, **_process_memory_snapshot())

        try:
            def should_stop() -> bool:
                with self._state_lock:
                    job = self._raytrace_jobs.get(session.job_id if session else job_id)
                    return bool((session and session.cancelled) or (job and job.get("stop_requested")))

            wait_started = time.perf_counter()
            for previous in predecessors:
                update_job(status="running",phase="preparing",phase_detail="이전 계산 상태 정리 중")
                while not previous.wait(.05):
                    if should_stop():
                        raise InterruptedError("Superseded while waiting for previous worker")

            if predecessors:
                report_geometry_timing("previous_worker_release_wait", time.perf_counter() - wait_started)
            preparation_started_at = time.perf_counter()
            report_phase("preparing")
            def report_preparation_phase(detail: str) -> None:
                update_job(
                    status="running",
                    phase="preparing",
                    phase_detail=detail,
                    elapsed_sec=time.perf_counter() - preparation_started_at,
                )

            update_job(
                status="running",
                phase="preparing",
                phase_detail="Ray Tracing 준비 시작",
            )
            trace_input = self._build_trace_input_for_request(
                scene_mesh,
                request_payload,
                should_stop,
                report_preparation_phase,
                report_geometry_timing,
                scene_identity=scene_identity,
                diagnostic_job_id=job_id,
            )
            preparation_elapsed_sec = time.perf_counter() - preparation_started_at
            geometry_cache_hit = bool(
                getattr(trace_input, "geometry_cache_hit", False)
            )
            print(
                "[RAY] geometry ready | {} | cache={} | {:.3f}s".format(
                    job_id[:8],
                    "hit" if geometry_cache_hit else "rebuilt",
                    preparation_elapsed_sec,
                ),
                flush=True,
            )
            total_ray_count = sum(
                emitter.ray_count
                for emitter in trace_input.emitters
                if emitter.enabled
            )
            total_ray_count *= receiver_pass_count(
                getattr(trace_input, "receivers", ()),
                observer=getattr(trace_input, "observer_probe", None) is not None
                or getattr(trace_input, "escape_collection", None) is not None,
                diagnostics=getattr(getattr(trace_input, "config", None), "receiver_diagnostics", False),
            )
            trace_started_at = time.perf_counter()
            report_phase("tracing")

            def annotate_preparation(payload):
                metrics = payload.setdefault("metrics", {})
                summaries = [metrics.setdefault("_performance_summary", {})]
                observer = metrics.get("_observer_probe_summary")
                if isinstance(observer, dict):
                    summaries.append(observer.setdefault("performance", {}))
                for summary in summaries:
                    summary["api_preparation_sec"] = preparation_elapsed_sec
                    summary["api_geometry_cache_hit"] = geometry_cache_hit
            update_job(
                phase="tracing",
                phase_detail="Ray 계산 진행 중",
                processed_rays=0,
                total_rays=total_ray_count,
                progress=0.0,
                elapsed_sec=0.0,
                estimated_remaining_sec=None,
                geometry_cache_hit=geometry_cache_hit,
                preparation_elapsed_sec=preparation_elapsed_sec,
            )

            def report_progress(
                processed_rays: int,
                total_rays: int,
            ) -> None:
                elapsed_sec = max(
                    0.0,
                    time.perf_counter() - trace_started_at,
                )
                safe_total = max(0, int(total_rays))
                safe_processed = max(
                    0,
                    min(int(processed_rays), safe_total),
                )
                progress = (
                    safe_processed / safe_total
                    if safe_total > 0
                    else 0.0
                )
                ray_rate = (
                    safe_processed / elapsed_sec
                    if safe_processed > 0 and elapsed_sec > 0.0
                    else 0.0
                )
                estimated_remaining_sec = (
                    max(0.0, safe_total - safe_processed) / ray_rate
                    if ray_rate > 0.0
                    else None
                )
                ray_dispatch_complete = (
                    safe_total > 0 and safe_processed >= safe_total
                )
                update_job(
                    phase=(
                        "stopping"
                        if should_stop()
                        else "aggregating"
                        if ray_dispatch_complete
                        else "tracing"
                    ),
                    phase_detail=(
                        "중단 요청 처리 및 부분 결과 정리 중"
                        if should_stop()
                        else ("전체 정밀 검색 · 관찰 경로 검사 중"
                              if (request_payload.get("observer_probe") or {}).get("search_mode") == "full_detail"
                              else "시야각 역추적 검사 중")
                        if request_payload.get("observer_probe") and safe_processed >= total_ray_count and not ray_dispatch_complete
                        else "Ray 계산 완료 · Receiver·기여도 집계 중"
                        if ray_dispatch_complete
                        else "Ray 계산 진행 중"
                    ),
                    processed_rays=safe_processed,
                    total_rays=safe_total,
                    # 100% is reserved for a completed, downloadable result.
                    # The tracer may still be reducing Receiver grids and path
                    # contributions after dispatching the final Ray batch.
                    progress=min(progress, 0.999),
                    elapsed_sec=elapsed_sec,
                    estimated_remaining_sec=(
                        None if ray_dispatch_complete else estimated_remaining_sec
                    ),
                    rays_per_sec=ray_rate,
                )

            def pause_worker(partial_result):
                nonlocal trace_started_at
                wait_started = time.perf_counter()
                trace_elapsed_sec = wait_started - trace_started_at
                payload = partial_result.to_dict()
                annotate_preparation(payload)
                processed = int(payload["total_rays"])
                observer = (payload.get("metrics") or {}).get("_observer_probe_summary") or {}
                total = total_ray_count+int(observer.get("planned_count",0))
                processed += int(observer.get("attempted_count",0))
                with self._state_lock:
                    if session.cancelled:
                        return False
                    session.wake.clear()
                    session.paused = True
                    update_job(status="completed",phase="stopped",phase_detail="중단 지점 보관 · 동일 조건으로 이어 실행 가능",
                        result=payload,processed_rays=processed,total_rays=total,
                        progress=processed/total if total else 0.,
                        elapsed_sec=float(payload.get("runtime_sec", trace_elapsed_sec)),estimated_remaining_sec=None,
                        stopped_early=True,resume_available=True,completed_at=time.time(),
                        trace_elapsed_sec=trace_elapsed_sec, post_elapsed_sec=time.perf_counter()-wait_started)
                session.wake.wait()
                trace_started_at += time.perf_counter()-wait_started
                return not session.cancelled

            runner_options = dict(progress_callback=report_progress,should_stop=should_stop)
            if session is not None:
                runner_options["pause_callback"] = pause_worker
            result = trace_receiver_passes(self._trace_runner, trace_input, **runner_options)
            post_started = time.perf_counter()
            report_phase("serializing")
            trace_elapsed_sec = post_started - trace_started_at
            if session is not None and session.cancelled:
                return
            if not should_stop():
                update_job(
                    status="running",
                    phase="serializing",
                    phase_detail="분석 결과·Stored Path 정리 중",
                    progress=0.999,
                    estimated_remaining_sec=None,
                )
            result_payload = result.to_dict()
            annotate_preparation(result_payload)
            processed_ray_count = max(
                0,
                min(int(result_payload.get("total_rays", 0)), total_ray_count),
            )
            job_processed_ray_count, job_total_ray_count = processed_ray_count, total_ray_count
            observer_summary = (result_payload.get("metrics") or {}).get("_observer_probe_summary") or {}
            has_observer = bool(request_payload.get("observer_probe"))
            if has_observer:
                observer_total = max(0, int(observer_summary.get("planned_count", 0)))
                observer_done = max(0, min(observer_total, int(observer_summary.get("attempted_count", 0))))
                job_total_ray_count += observer_total
                job_processed_ray_count += observer_done
            stopped_early = (should_stop() and processed_ray_count < total_ray_count) or (has_observer and bool(observer_summary.get("stopped")))
            performance = (result_payload.get("metrics") or {}).get("_performance_summary") or {}
            backend = (request_payload.get("config") or {}).get("compute_backend", "cpu")
            gpu_result_verified = (
                performance.get("compute_execution_state") in {"gpu_active", "gpu_mixed"}
                and (performance.get("gpu_cuda_gpu_success_count") or 0) > 0
            )
            ineligible_reasons = [reason for reason, applies in (
                ("stopped", should_stop() or stopped_early or performance.get("stopped_early")),
                ("ray_count_incomplete", processed_ray_count != total_ray_count),
                ("observer_incomplete", has_observer and observer_summary.get("complete") is not True),
                ("gpu_execution_unverified", backend == "gpu_cuda" and not gpu_result_verified),
            ) if applies]
            update_job(
                _result_reusable=not ineligible_reasons,
                _result_cache_ineligible_reasons=ineligible_reasons,
                status="completed",
                phase="stopped" if stopped_early else "completed",
                phase_detail=(
                    "부분 결과 정리 완료"
                    if stopped_early
                    else "Ray Tracing 완료"
                ),
                processed_rays=job_processed_ray_count,
                total_rays=job_total_ray_count,
                progress=(
                    job_processed_ray_count / job_total_ray_count
                    if job_total_ray_count > 0
                    else 0.0
                ),
                elapsed_sec=max(
                    0.0,
                    time.perf_counter() - trace_started_at,
                ),
                estimated_remaining_sec=0.0,
                result=result_payload,
                trace_elapsed_sec=trace_elapsed_sec,
                post_elapsed_sec=time.perf_counter() - post_started,
                stopped_early=stopped_early,
                completed_at=time.time(),
            )
        except InterruptedError:
            update_job(
                status="cancelled",
                phase="stopped",
                phase_detail="준비 작업 중단 완료",
                stopped_early=True,
                estimated_remaining_sec=0.0,
                completed_at=time.time(),
                **interrupted_timings(),
            )
        except Exception as exc:
            current_id = session.job_id if session else job_id
            print(f"[RAY] job exception | {current_id} | {type(exc).__name__}: {exc}", flush=True)
            traceback.print_exc()
            frames = traceback.extract_tb(exc.__traceback__)
            failure = frames[-1] if frames else None
            location = f"{Path(failure.filename).name}:{failure.lineno} ({failure.name})" if failure else None
            message = str(exc) or type(exc).__name__
            update_job(
                status="failed",
                phase="failed",
                phase_detail="Ray Tracing 오류 발생",
                error=f"{message} · {location}" if location else message,
                estimated_remaining_sec=None,
                completed_at=time.time(),
                **interrupted_timings(),
            )
        finally:
            if session is not None:
                with self._state_lock:
                    if self._raytrace_sessions.get(session.job_id) is session:
                        self._raytrace_sessions.pop(session.job_id, None)
                    current = self._raytrace_jobs.get(session.job_id)
                    if current is not None:
                        current["resume_available"] = False
                        if session.cancelled and current.get("status") in {"queued", "running"}:
                            self._update_raytrace_job(
                                session.job_id, status="cancelled", phase="stopped", stopped_early=True,
                                phase_detail="새 해석 시작으로 이전 작업 종료", completed_at=time.time(),
                                **interrupted_timings(),
                            )

    def _prune_raytrace_jobs_locked(self) -> None:
        if len(self._raytrace_jobs) <= self._max_jobs:
            return
        removable = sorted(
            (
                (job_id, float(job.get("created_at", 0.0)))
                for job_id, job in self._raytrace_jobs.items()
                if job.get("status") in {"completed", "cancelled", "failed"}
            ),
            key=lambda item: item[1],
        )
        for job_id, _ in removable:
            if len(self._raytrace_jobs) <= self._max_jobs:
                break
            self._raytrace_jobs.pop(job_id, None)
            session = self._raytrace_sessions.pop(job_id, None)
            if session is not None:
                session.cancelled = True
                session.wake.set()

    def _prepare_upload_path(
        self,
        raw_name: str,
    ) -> tuple[Path, str]:
        safe_name = self._safe_upload_filename(raw_name)
        self.upload_dir.mkdir(parents=True, exist_ok=True)
        candidate = self.upload_dir / safe_name
        stem = candidate.stem
        suffix = candidate.suffix
        index = 1
        while candidate.exists():
            candidate = self.upload_dir / "{}_{}{}".format(
                stem,
                index,
                suffix,
            )
            index += 1
        return candidate, safe_name

    @staticmethod
    def _safe_upload_filename(raw_name: str) -> str:
        base_name = Path(raw_name or "").name.strip()
        if not base_name:
            raise ValueError("CAD filename is required")
        normalized = re.sub(r"[^A-Za-z0-9._-]+", "_", base_name)
        allowed_suffixes = (
            ".obj",
            ".stl",
            ".stp",
            ".step",
        )
        if not normalized.lower().endswith(allowed_suffixes):
            raise ValueError(
                "Supported CAD formats: .obj, .stl, .stp, .step. "
                "For component names/colors, export STEP AP214 or AP242. "
                "Parasolid .x_t is not supported by the current runtime."
            )
        return normalized


if os.name == "nt":
    import ctypes
    from ctypes import wintypes

    class _ProcessMemoryCounters(ctypes.Structure):
        _fields_ = [
            ("cb", wintypes.DWORD),
            ("page_fault_count", wintypes.DWORD),
            ("peak_working_set", ctypes.c_size_t),
            ("working_set", ctypes.c_size_t),
            ("quota_peak_paged_pool", ctypes.c_size_t),
            ("quota_paged_pool", ctypes.c_size_t),
            ("quota_peak_nonpaged_pool", ctypes.c_size_t),
            ("quota_nonpaged_pool", ctypes.c_size_t),
            ("pagefile_usage", ctypes.c_size_t),
            ("peak_pagefile_usage", ctypes.c_size_t),
        ]

    _get_process_memory_info = ctypes.WinDLL("psapi").GetProcessMemoryInfo
    _get_process_memory_info.argtypes = [
        wintypes.HANDLE, ctypes.POINTER(_ProcessMemoryCounters), wintypes.DWORD,
    ]
    _get_process_memory_info.restype = wintypes.BOOL


def _prepared_geometry_shallow_bytes(prepared: PreparedTraceGeometry) -> int:
    """Count top-level containers without walking millions of objects."""
    mesh = prepared.mesh
    return sum(sys.getsizeof(container) for container in (
        mesh.vertices, mesh.faces, mesh.face_material, mesh.face_metadata,
        mesh._prepared_triangles, mesh._bvh_nodes, mesh._bvh_face_indices,
        prepared.source_to_trace_face,
    ) if container is not None)


def _process_memory_snapshot() -> dict[str, int]:
    if os.name != "nt":
        return {}
    counters = _ProcessMemoryCounters()
    counters.cb = ctypes.sizeof(counters)
    if not _get_process_memory_info(wintypes.HANDLE(-1), ctypes.byref(counters), counters.cb):
        return {}
    return {
        "rss_bytes": counters.working_set,
        "process_peak_rss_bytes": counters.peak_working_set,
        "private_commit_bytes": counters.pagefile_usage,
        "process_peak_private_commit_bytes": counters.peak_pagefile_usage,
    }
