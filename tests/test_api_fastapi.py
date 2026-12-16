from __future__ import annotations

import io
import json
import tempfile
import sys
import threading
import time
import unittest
from unittest.mock import Mock, patch
from concurrent.futures import ThreadPoolExecutor
from contextlib import redirect_stdout
from pathlib import Path
from types import SimpleNamespace

from fastapi.testclient import TestClient

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))

from leakage_simulator.api import API_VERSION, ApiRuntime, create_app


class _FakeTraceResult:
    def to_dict(self):
        return {
            "run_id": "run_test",
            "total_rays": 2,
        }


def _scene_loader(cad_path: str):
    return {
        "schema_version": "mesh-scene.v1",
        "units": {"length": "mm"},
        "coordinate_system": {
            "handedness": "right",
            "axes": {"x": "model_x", "y": "model_y", "z": "model_z"},
        },
        "mesh": {
            "vertices": [],
            "faces": [],
            "face_ids": [],
            "face_component_ids": [],
            "face_material_ids": [],
            "face_source_ids": [],
            "face_normals": [],
            "face_centroids": [],
            "face_areas_mm2": [],
            "feature_edge_segments": [],
        },
        "objects": [],
        "components": [],
        "metadata": {
            "source_file": cad_path,
        },
    }


def _trace_input_builder(scene_mesh, request_payload):
    return SimpleNamespace(
        scene_mesh=scene_mesh,
        request_payload=request_payload,
        emitters=[
            SimpleNamespace(
                ray_count=2,
                enabled=True,
            )
        ],
    )


def _trace_runner(trace_input, progress_callback=None, should_stop=None):
    if progress_callback is not None:
        progress_callback(1, 2)
        progress_callback(2, 2)
    return _FakeTraceResult()


class FastApiLayerTests(unittest.TestCase):
    def test_completed_result_reuse_skips_trace_unless_forced(self):
        runner = Mock(wraps=_trace_runner)
        self.runtime._trace_runner = runner
        scene = self.runtime.load_scene("result-reuse.step")
        request = {"scene_token": scene["metadata"]["scene_token"]}

        def completed(job):
            job_id = job["job_id"]
            for _ in range(200):
                snapshot = self.runtime.raytrace_job_snapshot(job_id)
                if snapshot["status"] in {"completed", "error"}:
                    self.assertEqual(snapshot["status"], "completed")
                    return snapshot
                time.sleep(.01)
            self.fail(f"Ray trace job {job_id} did not complete")

        first = completed(self.runtime.start_raytrace_job(request))
        reused = completed(self.runtime.start_raytrace_job(request))
        self.assertNotEqual(reused["job_id"], first["job_id"])
        self.assertEqual(reused["result_reused_from_job_id"], first["job_id"])
        self.assertEqual(reused["result"], first["result"])
        self.assertEqual(runner.call_count, 1)

        forced = completed(self.runtime.start_raytrace_job({**request, "restart_from_beginning": True}))
        self.assertIsNone(forced.get("result_reused_from_job_id"))
        self.assertEqual(runner.call_count, 2)

    def test_completed_job_log_contains_forward_and_observer_compute_evidence(self):
        forward = {"compute_execution_state": "gpu_active", "gpu_cuda_gpu_success_count": 3}
        timing = {"acceleration_structure": "bvh", "bvh_build_sec": .1, "intersection_query_wall_sec": .2,
                  "gpu_resident_wavefront_success_count": 1, "gpu_resident_wavefront_total_sec": .3}
        observer = {"compute_execution_state": "gpu_mixed", "gpu_cuda_gpu_success_count": 2,
                    "intersection_fallback_count": 1}
        result = {"total_rays": 2, "metrics": {
            "_performance_summary": {**forward, **timing},
            "_observer_probe_summary": {"performance": observer, "planned_count": 4, "attempted_count": 4},
        }}
        self.runtime._trace_runner = Mock(return_value=SimpleNamespace(to_dict=lambda: result))
        scene = self.runtime.load_scene("diagnostics.step")
        output = io.StringIO()
        with redirect_stdout(output):
            job = self.runtime.start_raytrace_job({"scene_token": scene["metadata"]["scene_token"],
                                                   "config": {"compute_backend": "gpu_cuda"}})
            for _ in range(100):
                lines = [line for line in output.getvalue().splitlines() if line.startswith("[DIAG] ")]
                records = [json.loads(line.removeprefix("[DIAG] ")) for line in lines]
                end = next((row for row in records if row["event"] == "ray.end"), None)
                if end is not None:
                    break
                time.sleep(.005)
        self.assertIsNotNone(end)
        self.assertEqual(end["job_id"], job["job_id"])
        self.assertEqual(end["status"], "completed")
        self.assertEqual(end["analysis_mode"], "precision")
        self.assertEqual(end["geometry_mode"], "precision")
        self.assertEqual(end["compute_backend"], "gpu_cuda")
        self.assertEqual(end["scene_token"], scene["metadata"]["scene_token"])
        self.assertEqual(end["cad_sources"][0]["name"], "diagnostics.step")
        self.assertTrue(all(end[key] >= 0 for key in ("prep_sec", "trace_sec", "post_sec", "total_sec")))
        stages = end["stage_timings_sec"]
        self.assertGreaterEqual(stages["cad_scene_load"], 0)
        self.assertEqual(stages["bvh_build"], .1)
        self.assertEqual(stages["bvh_queries"], .2)
        self.assertEqual(stages["cuda_resident_transport_total"], .3)
        self.assertIsNone(stages["cpu_fused_transport_execute"])
        self.assertEqual(stages["ray_tracing"], end["trace_sec"])
        self.assertEqual(self.runtime.raytrace_job_snapshot(job["job_id"])["total_elapsed_sec"], end["total_sec"])
        for key, value in forward.items():
            self.assertEqual(end["compute"][key], value)
        for key, value in observer.items():
            self.assertEqual(end["observer_compute"][key], value)
        self.assertEqual(end["observer_workload"]["attempted_count"], 4)

    def test_preview_logs_both_cad_sources_even_with_precision_geometry(self):
        output = io.StringIO()
        with redirect_stdout(output):
            uploaded = self.runtime.save_upload("원본.step", b"sample CAD")
            scene = self.runtime.load_composite_scene([uploaded["path"], "accessory.step"])
            result = self.runtime.run_raytrace_direct({
                "scene_token": scene["metadata"]["scene_token"],
                "resume_scope": "preview:case",
                "geometry_mode": "precision",
            })
        records = [json.loads(line.removeprefix("[DIAG] ")) for line in output.getvalue().splitlines()
                   if line.startswith("[DIAG] ")]
        end = next(row for row in records if row["event"] == "ray.direct_end")
        loaded = next(row for row in records if row["event"] == "cad.scene_ready"
                      and row["scene_token"] == end["scene_token"])
        self.assertEqual(end["analysis_mode"], "preview")
        self.assertEqual(end["geometry_mode"], "precision")
        self.assertEqual(end["compute_backend"], "cpu")
        self.assertEqual(end["stage_timings_sec"]["cad_scene_load"], loaded["elapsed_sec"])
        self.assertEqual(end["run_id"], result["run_id"])
        self.assertEqual(end["cad_sources"], loaded["cad_sources"])
        self.assertEqual([source["name"] for source in end["cad_sources"]], ["원본.step", "accessory.step"])

    def test_preparation_iterator_failure_exposes_source_before_any_rays_run(self):
        def broken_builder(scene_mesh, request_payload):
            values = iter([1, 2])
            return values[0]

        with tempfile.TemporaryDirectory() as directory:
            runner = unittest.mock.Mock(side_effect=AssertionError("Must not start tracing"))
            runtime = ApiRuntime(Path(directory), scene_loader=_scene_loader,
                trace_input_builder=broken_builder, trace_runner=runner)
            scene = runtime.load_scene("failed-preparation.step")
            with patch("builtins.print"), patch("leakage_simulator.api.runtime.traceback.print_exc"):
                job = runtime.start_raytrace_job({"scene_token": scene["metadata"]["scene_token"],
                    "emitters": [{"enabled": True, "ray_count": 2}]})
                for _ in range(100):
                    snapshot = runtime.raytrace_job_snapshot(job["job_id"])
                    if snapshot["status"] == "failed":
                        break
                    time.sleep(.005)
                self.assertEqual(snapshot["status"], "failed")
                self.assertEqual(snapshot["processed_rays"], 0)
                self.assertIn("'list_iterator' object is not subscriptable", snapshot["error"])
                self.assertRegex(snapshot["error"], r"test_api_fastapi\.py:\d+ \(broken_builder\)")
                runner.assert_not_called()

    def test_halfway_worker_exception_is_logged_and_exposed_in_status(self):
        def runner(trace_input, progress_callback=None, should_stop=None):
            progress_callback(1, 2)
            raise RuntimeError("synthetic halfway observer failure")

        with tempfile.TemporaryDirectory() as directory:
            runtime = ApiRuntime(Path(directory), scene_loader=_scene_loader,
                trace_input_builder=_trace_input_builder, trace_runner=runner)
            scene = runtime.load_scene("failed.step")
            with patch("builtins.print") as output, patch("leakage_simulator.api.runtime.traceback.print_exc") as stack:
                job = runtime.start_raytrace_job({"scene_token": scene["metadata"]["scene_token"],
                    "emitters": [{"enabled": True, "ray_count": 2}]})
                for _ in range(100):
                    snapshot = runtime.raytrace_job_snapshot(job["job_id"])
                    if snapshot["status"] == "failed":
                        break
                    time.sleep(.005)
                self.assertEqual(snapshot["status"], "failed")
                self.assertEqual(snapshot["progress"], .5)
                self.assertTrue(snapshot["error"].startswith("synthetic halfway observer failure · "))
                self.assertRegex(snapshot["error"], r"test_api_fastapi\.py:\d+ \(runner\)")
                stack.assert_called_once()
                messages = "\n".join(str(call.args[0]) for call in output.call_args_list if call.args)
                self.assertIn("job exception", messages)
                self.assertIn("status=failed", messages)
                self.assertIn(job["job_id"], messages)
                self.assertIn("50.0%", messages)


    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        self.runtime = ApiRuntime(
            Path(self.temp_dir.name),
            scene_loader=_scene_loader,
            trace_input_builder=_trace_input_builder,
            trace_runner=_trace_runner,
        )
        self.client = TestClient(create_app(self.runtime))

    def test_preview_geometry_uses_viewer_mesh_without_precision_materialization(self):
        viewer_mesh = _scene_loader("preview.step")["mesh"]
        precision_mesh = dict(viewer_mesh)
        precision_mesh["precision_marker"] = True

        def dual_mesh_loader(cad_path: str):
            payload = _scene_loader(cad_path)
            payload["mesh"] = viewer_mesh
            payload["_trace_mesh"] = precision_mesh
            return payload

        runtime = ApiRuntime(
            Path(self.temp_dir.name) / "preview-geometry",
            scene_loader=dual_mesh_loader,
            trace_input_builder=_trace_input_builder,
            trace_runner=_trace_runner,
        )
        scene = runtime.load_scene("preview.step")
        scene_token = scene["metadata"]["scene_token"]

        preview_mesh = runtime._scene_mesh_for_request({
            "scene_token": scene_token,
            "geometry_mode": "preview",
        })
        precision = runtime._scene_mesh_for_request({
            "scene_token": scene_token,
        })

        self.assertIs(preview_mesh, viewer_mesh)
        self.assertTrue(precision["precision_marker"])

    def test_default_runtime_reuses_prepared_bvh_for_non_geometry_changes(self):
        runtime = ApiRuntime(Path(self.temp_dir.name))
        scene_mesh = {
            "vertices": [[0.0, 0.0, 0.0], [1.0, 0.0, 0.0], [0.0, 1.0, 0.0]],
            "faces": [[0, 1, 2]],
            "face_component_ids": [1],
            "face_material_ids": ["default"],
        }
        payload = {
            "scene_token": "scene-cache-test",
            "emitters": [{
                "emitter_id": "emitter_001",
                "emitter_type": "datum_plane",
                "center": [0, 0, 1],
                "u_axis": [1, 0, 0],
                "v_axis": [0, 1, 0],
                "width_mm": 1,
                "height_mm": 1,
            }],
            "receivers": [{
                "receiver_id": "receiver_001",
                "center": [0, 0, 2],
                "normal": [0, 0, -1],
                "width_mm": 1,
                "height_mm": 1,
            }],
        }

        preparation_phases = []
        stages = []

        def record_stage(name, elapsed_sec):
            self.assertGreaterEqual(elapsed_sec, 0)
            stages.append(name)

        first = runtime._build_trace_input_for_request(
            scene_mesh,
            payload,
            report_phase=preparation_phases.append,
            report_timing=record_stage,
        )
        changed_receiver = dict(payload)
        changed_receiver["receivers"] = [
            {**payload["receivers"][0], "width_mm": 2}
        ]
        second = runtime._build_trace_input_for_request(scene_mesh, changed_receiver, report_timing=record_stage)

        self.assertFalse(first.geometry_cache_hit)
        self.assertIn("정밀 CAD Mesh 확인 중", preparation_phases)
        self.assertIn("Geometry cache 확인 중", preparation_phases)
        self.assertIn("Trace Mesh 및 BVH 생성 중", preparation_phases)
        self.assertEqual(
            preparation_phases[-1],
            "Emitter 및 Receiver 계산 입력 구성 중",
        )
        self.assertTrue(second.geometry_cache_hit)
        self.assertIs(first.mesh, second.mesh)

        changed_geometry = dict(payload)
        changed_geometry["excluded_component_ids"] = [1]
        third = runtime._build_trace_input_for_request(scene_mesh, changed_geometry, report_timing=record_stage)
        self.assertFalse(third.geometry_cache_hit)
        self.assertIsNot(first.mesh, third.mesh)
        for expected in ("trace_mesh_available", "viewer_to_trace_face_map", "transformed_mesh",
                         "bvh_prepare", "prepared_cache_hit", "prepared_cache_miss changed_fields=first_lookup",
                         "prepared_cache_miss changed_fields=excluded_component_ids"):
            self.assertIn(expected, stages)

    def test_concurrent_identical_geometry_requests_share_one_bvh_build(self):
        import leakage_simulator.api.runtime as runtime_module

        runtime = ApiRuntime(Path(self.temp_dir.name))
        scene_mesh = {
            "vertices": [[0.0, 0.0, 0.0], [1.0, 0.0, 0.0], [0.0, 1.0, 0.0]],
            "faces": [[0, 1, 2]],
            "face_component_ids": [1],
            "face_material_ids": ["default"],
        }
        payload = {
            "scene_token": "concurrent-cache-test",
            "emitters": [{
                "emitter_id": "emitter_001",
                "emitter_type": "datum_plane",
                "center": [0, 0, 1],
                "u_axis": [1, 0, 0],
                "v_axis": [0, 1, 0],
                "width_mm": 1,
                "height_mm": 1,
            }],
            "receivers": [{
                "receiver_id": "receiver_001",
                "center": [0, 0, 2],
                "normal": [0, 0, -1],
                "width_mm": 1,
                "height_mm": 1,
            }],
        }
        original_builder = runtime_module.build_prepared_trace_geometry
        build_started = threading.Event()
        release_build = threading.Event()
        build_count = 0

        def slow_builder(mesh, request, should_stop=None):
            nonlocal build_count
            build_count += 1
            build_started.set()
            self.assertTrue(release_build.wait(timeout=3))
            return original_builder(mesh, request, should_stop=should_stop)

        with patch.object(runtime_module, "build_prepared_trace_geometry", side_effect=slow_builder):
            with ThreadPoolExecutor(max_workers=2) as executor:
                first_future = executor.submit(
                    runtime._build_trace_input_for_request, scene_mesh, payload,
                )
                self.assertTrue(build_started.wait(timeout=3))
                second_future = executor.submit(
                    runtime._build_trace_input_for_request, scene_mesh, payload,
                )
                release_build.set()
                first = first_future.result(timeout=3)
                second = second_future.result(timeout=3)

        self.assertEqual(build_count, 1)
        self.assertFalse(first.geometry_cache_hit)
        self.assertTrue(second.geometry_cache_hit)
        self.assertIs(first.mesh, second.mesh)

    def test_precision_face_index_is_reused_and_replaced_with_new_scene_array(self):
        class CountedSources(list):
            scans = 0
            def __iter__(self):
                self.scans += 1
                return super().__iter__()
        sources = CountedSources([10, 10, 20, 30])
        mesh = {"_viewer_face_source_ids": [10, 20, 30], "face_source_ids": sources}
        request = {"emitters": [{"emitter_type": "face", "face_indices": [0]}]}
        first = ApiRuntime._map_viewer_faces_to_trace(mesh, request)
        second = ApiRuntime._map_viewer_faces_to_trace(mesh, {"roi_faces": [2]})
        self.assertEqual(first["emitters"][0]["face_indices"], [0, 1])
        self.assertEqual(second["roi_faces"], [3])
        self.assertEqual(sources.scans, 1)
        self.assertEqual(request["emitters"][0]["face_indices"], [0])
        mesh["face_source_ids"] = [30, 10]
        third = ApiRuntime._map_viewer_faces_to_trace(mesh, request)
        self.assertEqual(third["emitters"][0]["face_indices"], [1])

    def test_dual_mesh_rejects_partially_missing_cad_emitter_faces(self):
        scene_mesh = {
            "_viewer_face_source_ids": [10, 20],
            "face_source_ids": [10, 10],
        }
        request = {"emitters": [{"emitter_type": "face", "face_indices": [0, 1]}]}

        with self.assertRaisesRegex(ValueError, "CAD Surface"):
            ApiRuntime._map_viewer_faces_to_trace(scene_mesh, request)

    def test_dual_mesh_expands_viewer_face_references_to_trace_faces(self):
        scene_mesh = {
            "face_source_ids": [10, 10, 20, 30],
            "_viewer_face_source_ids": [10, 20, 30],
        }
        request = {
            "emitters": [{
                "emitter_type": "face",
                "face_indices": [0],
            }],
            "roi_faces": [1],
            "optical_assignments": [{
                "target_type": "faces",
                "face_indices": [0, 2],
            }],
        }

        mapped = ApiRuntime._map_viewer_faces_to_trace(scene_mesh, request)

        self.assertEqual(mapped["emitters"][0]["face_indices"], [0, 1])
        self.assertEqual(mapped["roi_faces"], [2])
        self.assertEqual(
            mapped["optical_assignments"][0]["face_indices"],
            [0, 1, 3],
        )
        self.assertEqual(request["emitters"][0]["face_indices"], [0])

    def test_dual_mesh_expands_emission_roi_without_clipping_transport(self):
        scene_mesh = {
            "_viewer_face_source_ids": [10, 20],
            "face_source_ids": [10, 10, 20, 20],
        }
        request = {"analysis_roi": {"face_indices": [1], "clip_boxes": []}}

        mapped = ApiRuntime._map_viewer_faces_to_trace(scene_mesh, request)

        self.assertEqual(mapped["analysis_roi"], {"face_indices": [2, 3], "clip_boxes": []})
        self.assertNotIn("roi_faces", mapped)
        self.assertEqual(request["analysis_roi"]["face_indices"], [1])

    def test_scene_response_never_exposes_private_trace_mesh(self):
        def dual_mesh_loader(cad_path: str):
            payload = _scene_loader(cad_path)
            payload["mesh"]["face_source_ids"] = [7]
            payload["_trace_mesh"] = {
                "vertices": [],
                "faces": [],
                "face_component_ids": [],
                "face_material_ids": [],
                "face_source_ids": [7, 7],
            }
            return payload

        runtime = ApiRuntime(
            Path(self.temp_dir.name),
            scene_loader=dual_mesh_loader,
            trace_input_builder=_trace_input_builder,
            trace_runner=_trace_runner,
        )
        response = runtime.load_scene("dual.step")
        token = response["metadata"]["scene_token"]

        self.assertNotIn("_trace_mesh", response)
        self.assertEqual(
            runtime._scene_mesh_cache[token]["face_source_ids"],
            [7, 7],
        )
        self.assertEqual(
            runtime._scene_mesh_cache[token]["_viewer_face_source_ids"],
            [7],
        )

    def test_deferred_trace_mesh_builds_once_on_first_trace_use(self):
        calls = []

        def deferred_loader(cad_path: str):
            payload = _scene_loader(cad_path)
            payload["mesh"]["face_source_ids"] = [5]

            def load_trace_mesh():
                calls.append("loaded")
                return {
                    "vertices": [],
                    "faces": [],
                    "face_component_ids": [],
                    "face_material_ids": [],
                    "face_source_ids": [5, 5],
                }

            payload["_trace_mesh_loader"] = load_trace_mesh
            return payload

        runtime = ApiRuntime(
            Path(self.temp_dir.name),
            scene_loader=deferred_loader,
            trace_input_builder=_trace_input_builder,
            trace_runner=_trace_runner,
        )
        response = runtime.load_scene("deferred.step")
        token = response["metadata"]["scene_token"]
        cached = runtime._scene_mesh_cache[token]

        self.assertEqual(calls, [])
        first = runtime._resolve_deferred_trace_mesh(cached)
        second = runtime._resolve_deferred_trace_mesh(cached)

        self.assertIs(first, second)
        self.assertEqual(calls, ["loaded"])
        self.assertEqual(first["face_source_ids"], [5, 5])
        self.assertEqual(first["_viewer_face_source_ids"], [5])

    def tearDown(self):
        self.client.close()
        self.temp_dir.cleanup()

    def test_system_endpoints_expose_api_identity(self):
        root_response = self.client.get("/")
        health_response = self.client.get("/health")
        dev_response = self.client.get("/dev-status")
        ping_response = self.client.get("/_ping")

        self.assertEqual(root_response.status_code, 200)
        self.assertEqual(
            root_response.json()["api_version"],
            API_VERSION,
        )
        self.assertEqual(
            health_response.text,
            "ok api_version={}".format(API_VERSION),
        )
        self.assertTrue(dev_response.json()["ok"])
        self.assertIn("boot_token", dev_response.json())
        self.assertEqual(ping_response.text, "pong")

    def test_section_cap_endpoint_uses_cached_viewer_mesh(self):
        def cube_loader(cad_path: str):
            payload = _scene_loader(cad_path)
            payload["mesh"].update({
                "vertices": [
                    [-1, -1, -1], [1, -1, -1], [1, 1, -1], [-1, 1, -1],
                    [-1, -1, 1], [1, -1, 1], [1, 1, 1], [-1, 1, 1],
                ],
                "faces": [
                    [0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7],
                    [0, 1, 5], [0, 5, 4], [1, 2, 6], [1, 6, 5],
                    [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7],
                ],
                "face_component_ids": [4] * 12,
            })
            return payload

        runtime = ApiRuntime(Path(self.temp_dir.name), scene_loader=cube_loader)
        client = TestClient(create_app(runtime))
        try:
            scene = runtime.load_scene("cube.step")
            response = client.post("/api/scene/section-cap", json={
                "scene_token": scene["metadata"]["scene_token"],
                "axis": "x",
                "position": 0,
                "hidden_component_ids": [],
                "transform_rules": [],
            })
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.json()["open_chain_count"], 0)
            self.assertEqual(len(response.json()["contours"]), 1)
        finally:
            client.close()

    def test_dev_status_exposes_explicit_environment_boot_token(self):
        expected_token = "gpu-source-launch-0123456789abcdef"
        with patch.dict(
            "os.environ",
            {"LEAKAGE_BOOT_TOKEN": expected_token},
        ):
            client = TestClient(create_app(self.runtime))
        try:
            response = client.get("/dev-status")
        finally:
            client.close()

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["boot_token"], expected_token)

    def test_dev_status_keeps_generated_time_token_without_environment_value(self):
        with patch.dict("os.environ", {}, clear=True):
            client = TestClient(create_app(self.runtime))
        try:
            response = client.get("/dev-status")
        finally:
            client.close()

        self.assertEqual(response.status_code, 200)
        self.assertTrue(response.json()["boot_token"].isdigit())

    def test_production_frontend_is_served_from_same_origin(self):
        frontend_dist = (
            Path(self.temp_dir.name) / "frontend" / "dist"
        )
        assets_dir = frontend_dist / "assets"
        assets_dir.mkdir(parents=True)
        (frontend_dist / "index.html").write_text(
            "<html><body>React production shell</body></html>",
            encoding="utf-8",
        )
        (assets_dir / "app.js").write_text(
            "window.__APP_READY__ = true",
            encoding="utf-8",
        )
        client = TestClient(create_app(self.runtime))
        try:
            root_response = client.get("/")
            asset_response = client.get("/assets/app.js")
            route_response = client.get("/workspace/result")
            unknown_api_response = client.get("/api/unknown")
        finally:
            client.close()

        self.assertEqual(root_response.status_code, 200)
        self.assertIn("React production shell", root_response.text)
        self.assertEqual(asset_response.status_code, 200)
        self.assertIn("__APP_READY__", asset_response.text)
        self.assertEqual(route_response.status_code, 200)
        self.assertIn("React production shell", route_response.text)
        self.assertEqual(unknown_api_response.status_code, 404)

    def test_scene_endpoint_caches_mesh_and_returns_token(self):
        response = self.client.get(
            "/api/scene",
            params={"cad": "fixture.step"},
        )

        self.assertEqual(response.status_code, 200)
        payload = response.json()
        self.assertEqual(
            payload["metadata"]["source_file"],
            "fixture.step",
        )
        self.assertTrue(
            payload["metadata"]["scene_token"].startswith("scene_")
        )

    def test_scene_refresh_returns_a_new_server_token_without_scene_payload(self):
        original_metadata = self.client.get(
            "/api/scene",
            params={"cad": "fixture.step"},
        ).json()["metadata"]

        response = self.client.post(
            "/api/scene/refresh",
            json={"cad": "fixture.step", "viewer_binding": original_metadata["viewer_binding"]},
        )

        self.assertEqual(response.status_code, 200)
        self.assertEqual(set(response.json()), {"scene_token"})
        refreshed = response.json()["scene_token"]
        self.assertNotEqual(refreshed, original_metadata["scene_token"])
        self.assertIn(refreshed, self.runtime._scene_mesh_cache)
        mismatch = self.client.post(
            "/api/scene/refresh",
            json={"cad": "fixture.step", "viewer_binding": "stale-mesh"},
        )
        self.assertEqual(mismatch.status_code, 400)

    def test_scene_endpoint_streams_binary_manifest_and_arrays(self):
        output = io.StringIO()
        with redirect_stdout(output):
            response = self.client.get(
                "/api/scene",
                params={"cad": "fixture.step", "format": "binary"},
            )

        self.assertEqual(response.status_code, 200)
        self.assertEqual(
            response.headers["content-type"],
            "application/vnd.bitsam.scene-binary",
        )
        self.assertEqual(response.content[:8], b"BITSAMSC")
        self.assertEqual(
            int(response.headers["content-length"]),
            len(response.content),
        )
        events = {
            event["event"]: event
            for line in output.getvalue().splitlines() if line.startswith("[DIAG] ")
            for event in [json.loads(line.removeprefix("[DIAG] "))]
        }
        started = events["request.start"]
        for name in ("cad.scene_ready", "cad.serialize", "request.end"):
            self.assertEqual(events[name]["request_id"], started["request_id"])
        self.assertTrue(events["request.end"]["response_complete"])
        self.assertEqual(events["request.end"]["response_bytes"], len(response.content))

    def test_duplicate_scene_loads_share_one_active_import(self):
        loader_started = threading.Event()
        release_loader = threading.Event()
        load_count = 0

        def slow_loader(cad_path: str):
            nonlocal load_count
            load_count += 1
            loader_started.set()
            release_loader.wait(timeout=2.0)
            return _scene_loader(cad_path)

        runtime = ApiRuntime(
            Path(self.temp_dir.name),
            scene_loader=slow_loader,
            trace_input_builder=_trace_input_builder,
            trace_runner=_trace_runner,
        )
        with ThreadPoolExecutor(max_workers=2) as executor:
            first = executor.submit(runtime.load_scene, "same.step")
            self.assertTrue(loader_started.wait(timeout=1.0))
            second = executor.submit(runtime.load_scene, "same.step")
            time.sleep(0.05)
            release_loader.set()
            first_payload = first.result(timeout=2.0)
            second_payload = second.result(timeout=2.0)

        self.assertEqual(load_count, 1)
        self.assertNotEqual(
            first_payload["metadata"]["scene_token"],
            second_payload["metadata"]["scene_token"],
        )
        runtime.load_scene("same.step")
        self.assertEqual(load_count, 1)

    def test_upload_preserves_binary_contract_and_validates_suffix(self):
        response = self.client.post(
            "/api/upload",
            params={"filename": "TV frame.step"},
            content=b"STEP-DATA",
            headers={"Content-Type": "application/octet-stream"},
        )
        duplicate_response = self.client.post(
            "/api/upload",
            params={"filename": "TV frame.step"},
            content=b"STEP-DATA",
            headers={"Content-Type": "application/octet-stream"},
        )
        invalid_response = self.client.post(
            "/api/upload",
            params={"filename": "notes.txt"},
            content=b"not-cad",
        )

        self.assertEqual(response.status_code, 200)
        payload = response.json()
        self.assertTrue(payload["ok"])
        self.assertEqual(payload["display_name"], "TV_frame.step")
        self.assertEqual(
            Path(payload["path"]).read_bytes(),
            b"STEP-DATA",
        )
        self.assertEqual(
            duplicate_response.json()["path"],
            payload["path"],
        )
        self.assertTrue(duplicate_response.json()["cache_hit"])
        self.assertEqual(invalid_response.status_code, 400)
        self.assertIn(
            "Supported CAD formats",
            invalid_response.text,
        )

    def test_xt_upload_is_rejected_instead_of_showing_synthetic_body(self):
        response = self.client.post(
            "/api/upload",
            params={"filename": "assembly.x_t"},
            content=b"PARASOLID-DATA",
            headers={"Content-Type": "application/octet-stream"},
        )

        self.assertEqual(response.status_code, 400)
        self.assertIn(".x_t is not supported", response.text)
        self.assertIn("STEP AP214 or AP242", response.text)

    def test_direct_and_async_raytrace_share_scene_cache(self):
        scene_response = self.client.get(
            "/api/scene",
            params={"cad": "fixture.step"},
        )
        scene_token = scene_response.json()["metadata"]["scene_token"]
        request_payload = {
            "scene_token": scene_token,
            "emitters": [
                {
                    "enabled": True,
                    "ray_count": 2,
                }
            ],
        }

        direct_response = self.client.post(
            "/api/raytrace/direct",
            json=request_payload,
        )
        start_response = self.client.post(
            "/api/raytrace/start",
            json=request_payload,
        )

        self.assertEqual(direct_response.status_code, 200)
        self.assertEqual(
            direct_response.json()["run_id"],
            "run_test",
        )
        self.assertEqual(start_response.status_code, 202)
        job_id = start_response.json()["job_id"]

        job = None
        for _ in range(50):
            status_response = self.client.get(
                "/api/raytrace/status",
                params={"job_id": job_id},
            )
            job = status_response.json()
            if job["status"] == "completed":
                break
            time.sleep(0.01)

        self.assertIsNotNone(job)
        self.assertEqual(job["status"], "completed")
        self.assertEqual(job["processed_rays"], 2)
        self.assertEqual(job["result"]["run_id"], "run_test")

    def test_async_raytrace_reports_aggregation_and_serialization_before_completion(self):
        aggregation_started = threading.Event()
        release_aggregation = threading.Event()
        serialization_started = threading.Event()
        release_serialization = threading.Event()

        class BlockingResult:
            def to_dict(self):
                serialization_started.set()
                release_serialization.wait(timeout=2.0)
                return {"run_id": "run_phases", "total_rays": 2}

        def phased_runner(trace_input, progress_callback=None, should_stop=None):
            if progress_callback is not None:
                progress_callback(2, 2)
            aggregation_started.set()
            release_aggregation.wait(timeout=2.0)
            return BlockingResult()

        runtime = ApiRuntime(
            Path(self.temp_dir.name) / "phases",
            scene_loader=_scene_loader,
            trace_input_builder=_trace_input_builder,
            trace_runner=phased_runner,
        )
        client = TestClient(create_app(runtime))
        try:
            scene = runtime.load_scene("phases.step")
            job = client.post(
                "/api/raytrace/start",
                json={
                    "scene_token": scene["metadata"]["scene_token"],
                    "emitters": [{"enabled": True, "ray_count": 2}],
                },
            ).json()
            self.assertTrue(aggregation_started.wait(timeout=1.0))
            snapshot = client.get(
                "/api/raytrace/status",
                params={"job_id": job["job_id"]},
            ).json()
            self.assertEqual(snapshot["phase"], "aggregating")
            self.assertEqual(snapshot["processed_rays"], 2)
            self.assertEqual(snapshot["progress"], 0.999)
            self.assertIsNone(snapshot["estimated_remaining_sec"])

            release_aggregation.set()
            self.assertTrue(serialization_started.wait(timeout=1.0))
            snapshot = client.get(
                "/api/raytrace/status",
                params={"job_id": job["job_id"]},
            ).json()
            self.assertEqual(snapshot["phase"], "serializing")
            self.assertEqual(snapshot["progress"], 0.999)

            release_serialization.set()
            for _ in range(50):
                snapshot = client.get(
                    "/api/raytrace/status",
                    params={"job_id": job["job_id"]},
                ).json()
                if snapshot["status"] == "completed":
                    break
                time.sleep(0.01)
            self.assertEqual(snapshot["phase"], "completed")
            self.assertEqual(snapshot["progress"], 1.0)
        finally:
            release_aggregation.set()
            release_serialization.set()
            client.close()

    def test_expired_scene_and_unknown_job_keep_error_contract(self):
        direct_response = self.client.post(
            "/api/raytrace/direct",
            json={
                "scene_token": "expired",
                "emitters": [],
            },
        )
        status_response = self.client.get(
            "/api/raytrace/status",
            params={"job_id": "missing"},
        )

        self.assertEqual(direct_response.status_code, 400)
        self.assertIn("error", direct_response.json())
        self.assertEqual(status_response.status_code, 404)
        self.assertEqual(
            status_response.json()["error"],
            "Ray tracing job was not found",
        )

    def test_full_detail_stop_after_forward_dispatch_keeps_observer_partial_progress(self):
        self._assert_observer_partial_progress("full_detail", "전체 정밀 검색")

    def test_radiance_preview_stop_keeps_observer_partial_progress(self):
        self._assert_observer_partial_progress("preview", "시야각 역추적")

    def _assert_observer_partial_progress(self, search_mode, phase_label):
        started = threading.Event()

        class PartialObserverResult:
            def to_dict(self):
                return {"run_id": "partial-observer", "total_rays": 2, "metrics": {
                    "_observer_probe_summary": {"planned_count": 20, "attempted_count": 3, "stopped": True}}}

        def runner(trace_input, progress_callback=None, should_stop=None):
            progress_callback(2, 22)
            started.set()
            deadline = time.time()+1
            while not should_stop() and time.time() < deadline:
                time.sleep(.001)
            return PartialObserverResult()

        runtime = ApiRuntime(Path(self.temp_dir.name)/"full-detail", scene_loader=_scene_loader,
            trace_input_builder=_trace_input_builder, trace_runner=runner)
        client = TestClient(create_app(runtime))
        try:
            scene = runtime.load_scene("full-detail.step")
            job = client.post("/api/raytrace/start", json={"scene_token": scene["metadata"]["scene_token"],
                "emitters": [{"enabled": True, "ray_count": 2}], "observer_probe": {"search_mode": search_mode, "measurement": "radiance"}}).json()
            self.assertTrue(started.wait(1))
            current = client.get("/api/raytrace/status", params={"job_id": job["job_id"]}).json()
            self.assertIn(phase_label, current["phase_detail"])
            client.post("/api/raytrace/stop", params={"job_id": job["job_id"]})
            for _ in range(100):
                current = client.get("/api/raytrace/status", params={"job_id": job["job_id"]}).json()
                if current["status"] == "completed":
                    break
                time.sleep(.005)
            self.assertEqual(current["phase"], "stopped")
            self.assertTrue(current["stopped_early"])
            self.assertEqual(current["processed_rays"], 5)
            self.assertEqual(current["total_rays"], 22)
            self.assertLess(current["progress"], 1)
            self.assertEqual(current["result"]["total_rays"], 2)
        finally:
            client.close()

    def test_stop_finishes_job_with_partial_result(self):
        class PartialResult:
            def __init__(self, total_rays):
                self.total_rays = total_rays

            def to_dict(self):
                return {"run_id": "run_partial", "total_rays": self.total_rays}

        def input_builder(scene_mesh, request_payload):
            return SimpleNamespace(
                emitters=[SimpleNamespace(ray_count=200, enabled=True)],
            )

        def slow_runner(trace_input, progress_callback=None, should_stop=None):
            processed = 0
            for processed in range(1, 201):
                if should_stop is not None and should_stop():
                    processed -= 1
                    break
                if progress_callback is not None:
                    progress_callback(processed, 200)
                time.sleep(0.002)
            return PartialResult(processed)

        runtime = ApiRuntime(
            Path(self.temp_dir.name) / "partial",
            scene_loader=_scene_loader,
            trace_input_builder=input_builder,
            trace_runner=slow_runner,
        )
        client = TestClient(create_app(runtime))
        try:
            scene = runtime.load_scene("partial.step")
            job = client.post(
                "/api/raytrace/start",
                json={
                    "scene_token": scene["metadata"]["scene_token"],
                    "emitters": [{"enabled": True, "ray_count": 200}],
                },
            ).json()
            time.sleep(0.02)
            stop_response = client.post(
                "/api/raytrace/stop",
                params={"job_id": job["job_id"]},
            )
            self.assertEqual(stop_response.status_code, 200)

            snapshot = None
            for _ in range(100):
                snapshot = client.get(
                    "/api/raytrace/status",
                    params={"job_id": job["job_id"]},
                ).json()
                if snapshot["status"] == "completed":
                    break
                time.sleep(0.005)

            self.assertEqual(snapshot["phase"], "stopped")
            self.assertTrue(snapshot["stopped_early"])
            self.assertGreater(snapshot["processed_rays"], 0)
            self.assertLess(snapshot["processed_rays"], 200)
            self.assertEqual(
                snapshot["result"]["total_rays"],
                snapshot["processed_rays"],
            )
        finally:
            client.close()

    def test_stop_cancels_geometry_preparation_before_tracing(self):
        import leakage_simulator.api.runtime as runtime_module

        runtime = ApiRuntime(Path(self.temp_dir.name) / "prepare-stop")
        scene_token = "prepare-stop-scene"
        runtime._scene_mesh_cache[scene_token] = {
            "vertices": [],
            "faces": [],
            "face_component_ids": [],
            "face_material_ids": [],
        }
        preparation_started = threading.Event()

        def cancellable_builder(mesh, request, should_stop=None, report_timing=None):
            preparation_started.set()
            while should_stop is None or not should_stop():
                time.sleep(0.002)
            raise InterruptedError("Ray trace preparation stopped")

        with patch.object(
            runtime_module,
            "build_prepared_trace_geometry",
            side_effect=cancellable_builder,
        ):
            job = runtime.start_raytrace_job({
                "scene_token": scene_token,
                "emitters": [{"enabled": True, "ray_count": 100_000, "face_indices": [0]}],
            })
            self.assertTrue(preparation_started.wait(timeout=3))
            stopped = runtime.stop_raytrace_job(job["job_id"])
            self.assertIsNotNone(stopped)

            snapshot = None
            for _ in range(100):
                snapshot = runtime.raytrace_job_snapshot(job["job_id"])
                if snapshot and snapshot["status"] == "cancelled":
                    break
                time.sleep(0.005)

        self.assertIsNotNone(snapshot)
        self.assertEqual(snapshot["status"], "cancelled")
        self.assertEqual(snapshot["phase"], "stopped")
        self.assertTrue(snapshot["stopped_early"])

    def test_starting_a_new_job_stops_the_previous_active_job(self):
        class PartialResult:
            def __init__(self, total_rays):
                self.total_rays = total_rays

            def to_dict(self):
                return {"run_id": "run_replaced", "total_rays": self.total_rays}

        first_started = threading.Event()

        def input_builder(scene_mesh, request_payload):
            return SimpleNamespace(
                emitters=[SimpleNamespace(ray_count=200, enabled=True)],
            )

        def slow_runner(trace_input, progress_callback=None, should_stop=None):
            processed = 0
            first_started.set()
            for processed in range(1, 201):
                if should_stop is not None and should_stop():
                    processed -= 1
                    break
                if progress_callback is not None:
                    progress_callback(processed, 200)
                time.sleep(0.002)
            return PartialResult(processed)

        runtime = ApiRuntime(
            Path(self.temp_dir.name) / "replace-active",
            scene_loader=_scene_loader,
            trace_input_builder=input_builder,
            trace_runner=slow_runner,
        )
        scene = runtime.load_scene("replace-active.step")
        payload = {
            "scene_token": scene["metadata"]["scene_token"],
            "emitters": [{"enabled": True, "ray_count": 200}],
        }

        first = runtime.start_raytrace_job(payload)
        self.assertTrue(first_started.wait(timeout=1.0))
        second = runtime.start_raytrace_job(payload)

        first_snapshot = runtime.raytrace_job_snapshot(first["job_id"])
        self.assertIsNotNone(first_snapshot)
        self.assertTrue(first_snapshot["stop_requested"])
        self.assertEqual(first_snapshot["phase"], "stopping")
        self.assertFalse(second["stop_requested"])

        for _ in range(100):
            first_snapshot = runtime.raytrace_job_snapshot(first["job_id"])
            if first_snapshot and first_snapshot["status"] == "completed":
                break
            time.sleep(0.005)

        self.assertIsNotNone(first_snapshot)
        self.assertEqual(first_snapshot["phase"], "stopped")
        self.assertTrue(first_snapshot["stopped_early"])
        runtime.stop_raytrace_job(second["job_id"])


if __name__ == "__main__":
    unittest.main()
