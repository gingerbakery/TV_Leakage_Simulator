"""Trace each receiver plane once and combine its measurements with other planes."""

from copy import deepcopy
from dataclasses import replace

from leakage_simulator.raytracer import _build_receiver_frame, validate_path_guidance
from leakage_simulator.types import RayTraceContributionSummary, ReceiverSpec


# These timers measure work within each pass. BVH build is shared across passes.
ADDITIVE_TRACE_TIMERS = (
    "intersection_query_wall_sec",
    "wavefront_cpu_transport_execute_sec",
    "wavefront_cpu_transport_total_sec",
    "gpu_resident_wavefront_kernel_sec",
    "gpu_resident_wavefront_total_sec",
)


def _receiver_groups(receivers, *, diagnostics=False):
    groups = {}
    for receiver in receivers:
        if not receiver.enabled:
            continue
        frame = _build_receiver_frame(receiver)
        key = (
            receiver.center, frame.normal, frame.u_axis, frame.v_axis,
            receiver.width_mm, receiver.height_mm,
        )
        if diagnostics:
            key = receiver.receiver_id
        groups.setdefault(key, []).append(receiver)
    return list(groups.values())


def receiver_pass_count(receivers, *, observer=False, diagnostics=False):
    return 1 if observer else max(1, len(_receiver_groups(receivers, diagnostics=diagnostics)))


def requested_receiver_pass_count(payload):
    if payload.get("observer_probe") is not None or payload.get("escape_collection") is not None:
        return 1
    receivers = [item for item in payload.get("receivers", []) if isinstance(item, dict)]
    try:
        specs = [ReceiverSpec.from_dict(item) for item in receivers]
    except (ValueError, TypeError, KeyError):
        # The input builder owns validation and reports any invalid fields.
        return max(1, sum(bool(item.get("enabled", True)) for item in receivers))
    return receiver_pass_count(specs, diagnostics=(payload.get("config") or {}).get("receiver_diagnostics", False))


def _sum_counters(target, source):
    for key, value in source.items():
        if key not in target:
            target[key] = deepcopy(value)
        elif isinstance(value, dict):
            _sum_counters(target[key], value)
        elif type(value) in (int, float) and type(target[key]) in (int, float):
            if key.startswith("max_"):
                target[key] = max(target[key], value)
            elif key.endswith(("_count", "_lumen")) and key != "min_energy_lumen":
                target[key] += value


def _combine(trace, passes, elapsed, *, incomplete, requested_passes, rays_per_pass):
    first = passes[0]
    contribution = {}
    optical = {}
    reflection = {}
    termination = {}
    diagnostics = []
    performance_rows = []
    metrics = {}
    for result in passes:
        for grid in result.receiver_grids:
            metrics[grid.receiver_id] = result.metrics[grid.receiver_id]
        _sum_counters(contribution, result.metrics["_contribution_summary"])
        _sum_counters(optical, result.metrics["_optical_summary"])
        _sum_counters(reflection, result.metrics["_reflection_summary"])
        _sum_counters(termination, result.metrics["_termination_summary"])
        diagnostic = result.metrics.get("_receiver_diagnostics")
        if diagnostic is not None:
            diagnostics.append(diagnostic)
        performance_rows.append(result.metrics["_performance_summary"])

    for profile in optical["profile_hits"].values():
        if profile.get("reflectance_basis") == "incident_flux_weighted_RT":
            incident = profile["incoming_flux_lumen"]
            profile["reflectance"] = profile["potential_reflected_flux_lumen"] / incident if incident else 0.0
    stopped = incomplete or any(row["stopped_early"] for row in performance_rows)
    termination["stopped_early"] = stopped
    for key in ("energy_cutoff_upper_bound_lumen", "unpropagated_surface_flux_lumen"):
        values = [result.metrics["_termination_summary"][key] for result in passes]
        termination[key] = None if None in values else sum(values)
    if termination["unpropagated_surface_flux_lumen"] is None:
        termination["loss_accounting_scope"] = "weighted_transport_unavailable"

    by_id = {grid.receiver_id: grid for result in passes for grid in result.receiver_grids}
    grids = [by_id[receiver.receiver_id] for receiver in trace.receivers if receiver.receiver_id in by_id]
    paths = [path for result in passes for path in result.stored_paths]
    total_rays = sum(result.total_rays for result in passes)
    performance = {}
    for row in performance_rows:
        _sum_counters(performance, row)
    for key in ADDITIVE_TRACE_TIMERS:
        values = [row[key] for row in performance_rows if key in row]
        if values:
            performance[key] = sum(values)
    states = [row["compute_execution_state"] for row in performance_rows]
    if len(set(states)) > 1:
        performance["compute_execution_state"] = "gpu_mixed"
        performance["compute_execution_reason"] = "receiver_pass_execution_mixed"
    performance.update(
        receiver_pass_count=requested_passes,
        requested_ray_count=rays_per_pass * requested_passes,
        stored_path_count=len(paths),
        stopped_early=stopped,
        rays_per_sec=total_rays / elapsed if elapsed else 0.0,
        observer_receiver_validation=[
            report for row in performance_rows for report in row.get("observer_receiver_validation", ())
        ],
    )
    metrics.update(
        _contribution_summary=contribution,
        _optical_summary=optical,
        _reflection_summary=reflection,
        _termination_summary=termination,
        _performance_summary=performance,
    )
    resume_state = passes[-1].metrics.get("_resume_state_summary")
    if resume_state is not None:
        metrics["_resume_state_summary"] = dict(resume_state, primary_completed=total_rays)
    if trace.analysis_roi:
        metrics["_roi_scope_summary"] = trace.analysis_roi
    if diagnostics:
        metrics["_receiver_diagnostics"] = dict(
            diagnostics[0], primary_ray_count=total_rays, complete=not stopped,
            receivers=[row for report in diagnostics for row in report["receivers"]],
            termination=termination,
            escaped_segments=sum(report["escaped_segments"] for report in diagnostics),
            escaped_segment_flux_lumen=sum(report["escaped_segment_flux_lumen"] for report in diagnostics),
        )
    return replace(
        first,
        config=trace.config,
        receivers=trace.receivers,
        receiver_grids=grids,
        total_rays=total_rays,
        receiver_hit_count=sum(result.receiver_hit_count for result in passes),
        surface_hit_count=sum(result.surface_hit_count for result in passes),
        terminated_ray_count=sum(result.terminated_ray_count for result in passes),
        runtime_sec=elapsed,
        contribution_summary=RayTraceContributionSummary(**contribution),
        stored_paths=paths,
        metrics=metrics,
    )


def trace_receiver_passes(runner, trace, *, progress_callback=None, should_stop=None, pause_callback=None):
    receivers = [receiver for receiver in getattr(trace, "receivers", ()) if receiver.enabled]
    options = {
        key: value for key, value in (
            ("progress_callback", progress_callback),
            ("should_stop", should_stop),
            ("pause_callback", pause_callback),
        ) if value is not None
    }
    if len(receivers) <= 1 or trace.escape_collection is not None or trace.observer_probe is not None:
        return runner(trace, **options)
    validate_path_guidance(receivers, trace.config)

    passes = []
    groups = _receiver_groups(receivers, diagnostics=trace.config.receiver_diagnostics)
    pass_count = len(groups)
    rays_per_pass = sum(emitter.ray_count for emitter in trace.emitters if emitter.enabled)
    path_quota, extra_paths = divmod(trace.config.max_stored_paths, pass_count)

    def combine(results):
        return _combine(
            trace, results, sum(result.runtime_sec for result in results),
            incomplete=len(results) < pass_count, requested_passes=pass_count,
            rays_per_pass=rays_per_pass,
        )

    for index, group in enumerate(groups):
        def report_progress(done, _total):
            progress_callback(index * rays_per_pass + done, pass_count * rays_per_pass)

        def report_pause(partial):
            return pause_callback(combine([*passes, partial]))

        config = replace(trace.config, max_stored_paths=path_quota + (index < extra_paths))
        pass_input = replace(trace, receivers=group, config=config, share_receiver_plane=len(group) > 1)
        pass_options = dict(options)
        if progress_callback is not None:
            pass_options["progress_callback"] = report_progress
        if pause_callback is not None:
            pass_options["pause_callback"] = report_pause
        result = runner(pass_input, **pass_options)
        passes.append(result)
        if should_stop is not None and should_stop():
            if pause_callback is None or result.metrics["_performance_summary"]["stopped_early"]:
                break

    return combine(passes)
