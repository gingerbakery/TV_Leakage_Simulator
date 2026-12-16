from __future__ import annotations

import asyncio
import json
import mimetypes
import os
import time
import tempfile
from contextlib import asynccontextmanager, suppress
from pathlib import Path
from typing import Any

from fastapi import Body, FastAPI, Query, Request
from fastapi.responses import (
    FileResponse,
    JSONResponse,
    PlainTextResponse,
    StreamingResponse,
)
from fastapi.staticfiles import StaticFiles
from starlette.background import BackgroundTask
from starlette.concurrency import run_in_threadpool
from leakage_simulator.bitsam_package import MAX_PACKAGE_BYTES, MEDIA_TYPE as PROJECT_MEDIA_TYPE
from leakage_simulator.bsdf_import import (
    MAX_REQUEST_BYTES as MAX_BSDF_REQUEST_BYTES,
    BsdfImportError,
    import_lt_ascii_bsdf,
)

from leakage_simulator.scene_binary import (
    MEDIA_TYPE,
    iter_scene_binary,
    prepare_scene_binary,
)
from leakage_simulator.roi import materialize_scene_derived_geometry

from leakage_simulator.server_diagnostics import DiagnosticRequests, log_event
from .runtime import ApiRuntime

API_VERSION = "1.0.0"
ROOT = Path(__file__).resolve().parents[3]
SERVER_HEARTBEAT_INTERVAL_SEC = 60


def _error(status_code: int, message: str) -> JSONResponse:
    log_event("request.error", http_status=status_code, detail=message)
    return JSONResponse(
        status_code=status_code,
        content={"error": message},
    )


def create_app(
    runtime: ApiRuntime | None = None,
) -> FastAPI:
    api_runtime = runtime or ApiRuntime(ROOT)
    boot_token = os.environ.get("LEAKAGE_BOOT_TOKEN")
    if boot_token is None:
        boot_token = str(time.time_ns())

    @asynccontextmanager
    async def lifespan(_application):
        started = time.monotonic()

        def record(event):
            log_event(event, pid=os.getpid(), boot_token=boot_token,
                      uptime_sec=round(time.monotonic() - started, 1),
                      **api_runtime.server_diagnostic_snapshot())

        async def heartbeat():
            while True:
                await asyncio.sleep(SERVER_HEARTBEAT_INTERVAL_SEC)
                record("server.heartbeat")

        record("server.start")
        task = asyncio.create_task(heartbeat())
        try:
            yield
        finally:
            task.cancel()
            try:
                with suppress(asyncio.CancelledError):
                    await task
            finally:
                record("server.shutdown")

    application = FastAPI(
        title="TV Leakage Simulator API",
        version=API_VERSION,
        docs_url="/api/docs",
        redoc_url=None,
        openapi_url="/api/openapi.json",
        lifespan=lifespan,
    )
    application.state.api_runtime = api_runtime
    from leakage_simulator.lt_validation.routes import router as lt_validation_router
    application.include_router(lt_validation_router)
    application.add_middleware(DiagnosticRequests)
    frontend_dist = api_runtime.root / "frontend" / "dist"
    frontend_index = frontend_dist / "index.html"
    frontend_assets = frontend_dist / "assets"
    if frontend_assets.is_dir():
        application.mount(
            "/assets",
            StaticFiles(directory=frontend_assets),
            name="frontend-assets",
        )

    @application.get("/")
    def root_status() -> Any:
        if frontend_index.is_file():
            return FileResponse(
                frontend_index,
                media_type="text/html",
            )
        return {
            "ok": True,
            "service": "tv-leakage-simulator-api",
            "api_version": API_VERSION,
            "docs": "/api/docs",
        }

    @application.get("/health", response_class=PlainTextResponse)
    def health() -> str:
        return "ok api_version={}".format(API_VERSION)

    @application.get("/dev-status", response_class=JSONResponse)
    def dev_status() -> dict[str, Any]:
        return {
            "ok": True,
            "web_ui_version": "api-{}".format(API_VERSION),
            "api_version": API_VERSION,
            "boot_token": boot_token,
        }

    @application.get("/_ping", response_class=PlainTextResponse)
    def ping() -> str:
        return "pong"

    @application.post("/api/bsdf/import", response_class=JSONResponse)
    async def import_bsdf(request: Request) -> Any:
        """Validate selected companion files without reading any embedded path."""
        content = bytearray()
        async for chunk in request.stream():
            if len(content) + len(chunk) > MAX_BSDF_REQUEST_BYTES:
                return _error(413, "BSDF import request exceeds the size limit")
            content.extend(chunk)
        try:
            payload = json.loads(content)
            return await run_in_threadpool(import_lt_ascii_bsdf, payload)
        except (json.JSONDecodeError, UnicodeDecodeError):
            return _error(400, "BSDF import requires UTF-8 JSON with selected text files")
        except BsdfImportError as exc:
            return _error(400, str(exc))

    @application.get(
        "/api/gpu-cuda/status",
        response_class=JSONResponse,
    )
    def gpu_cuda_status(refresh: bool = False) -> dict[str, Any]:
        """Probe CUDA only when a user explicitly requests this endpoint."""

        # Keep this import inside the endpoint.  App startup, health checks,
        # and the default CPU trace path must not discover Numba or CUDA.
        from leakage_simulator.gpu_cuda_intersection import (
            PROVIDER_CONTRACT,
            preflight_gpu_cuda,
        )

        started = time.perf_counter()
        capability = preflight_gpu_cuda(refresh=refresh)
        evidence = {
            "available": capability.available,
            "reason_code": capability.reason_code,
            "device_name": capability.device_name,
            "compute_capability": capability.compute_capability,
            "device_id": capability.device_id,
            "numba_version": capability.numba_version,
            "toolkit_layout": capability.toolkit_layout,
            "strict_float64": capability.strict_float64,
            "kernel_executed": capability.kernel_executed,
            "kernel_verified": capability.kernel_verified,
            "preflight_scope": capability.preflight_scope,
            "provider_contract": PROVIDER_CONTRACT,
        }
        log_event("cuda.preflight", refresh=refresh, elapsed_sec=time.perf_counter() - started, **evidence)
        return evidence

    @application.get("/api/scene")
    def scene(cad: str = "", format: str = "json", aux: list[str] = Query(default=[])) -> Any:
        if not cad.strip():
            return _error(400, "CAD file is required")
        try:
            scene_started_at = time.perf_counter()
            payload = api_runtime.load_composite_scene([cad, *aux])
            scene_token = payload["metadata"]["scene_token"]
            if format.strip().lower() == "binary":
                binary_started_at = time.perf_counter()
                manifest, blocks = prepare_scene_binary(payload)
                binary_bytes = (
                    16
                    + len(manifest)
                    + int(json.loads(manifest)["binary"]["byte_length"])
                )
                log_event("cad.serialize", scene_token=scene_token, format="binary", response_bytes=binary_bytes,
                          elapsed_sec=time.perf_counter() - binary_started_at)
                print(
                    "[CAD] {:<24} {:>8.3f}s | {:.2f} MB".format(
                        "Binary manifest",
                        time.perf_counter() - binary_started_at,
                        binary_bytes / (1024.0 * 1024.0),
                    ),
                    flush=True,
                )
                return StreamingResponse(
                    iter_scene_binary(manifest, blocks),
                    media_type=MEDIA_TYPE,
                    headers={
                        "Content-Length": str(binary_bytes),
                        "X-Bitsam-Scene-Format": "mesh-scene.v2-binary",
                    },
                )
            serialization_started_at = time.perf_counter()
            print(
                "[CAD] {:<24} {:>8}".format(
                    "JSON serialization",
                    "START",
                ),
                flush=True,
            )
            response = JSONResponse(
                content=materialize_scene_derived_geometry(payload)
            )
            serialization_sec = (
                time.perf_counter() - serialization_started_at
            )
            log_event("cad.serialize", scene_token=scene_token, format="json", response_bytes=len(response.body),
                      elapsed_sec=serialization_sec)
            print(
                "[CAD] {:<24} {:>8.3f}s | {:.2f} MB".format(
                    "JSON serialization",
                    serialization_sec,
                    len(response.body) / (1024.0 * 1024.0),
                ),
                flush=True,
            )
            print(
                "[CAD] {:<24} {:>8.3f}s | request complete".format(
                    "API scene total",
                    time.perf_counter() - scene_started_at,
                ),
                flush=True,
            )
            return response
        except (TypeError, ValueError) as exc:
            return _error(400, str(exc))
        except Exception as exc:
            return _error(500, str(exc))

    @application.post("/api/scene/refresh", response_class=JSONResponse)
    def refresh_scene(payload: dict[str, Any] = Body(...)) -> Any:
        cad_path = str(payload.get("cad") or "").strip()
        auxiliary_paths = [str(value).strip() for value in payload.get("aux", []) if str(value).strip()]
        if not cad_path:
            return _error(400, "CAD file is required")
        try:
            refreshed = api_runtime.load_composite_scene([cad_path, *auxiliary_paths])
            metadata = refreshed.get("metadata") or {}
            expected_binding = payload.get("viewer_binding")
            if expected_binding is not None and expected_binding != metadata.get("viewer_binding"):
                raise ValueError("CAD 메시가 변경되었습니다. 도면을 다시 열고 광원 면과 면 할당을 확인하세요.")
            scene_token = str(metadata.get("scene_token") or "")
            if not scene_token:
                raise ValueError("CAD scene refresh returned no scene token")
            return {"scene_token": scene_token}
        except (TypeError, ValueError) as exc:
            return _error(400, str(exc))
        except Exception as exc:
            return _error(500, str(exc))

    @application.post("/api/upload", response_class=JSONResponse)
    async def upload(request: Request, filename: str = "") -> Any:
        try:
            upload_started_at = time.perf_counter()
            content = await request.body()
            body_sec = time.perf_counter() - upload_started_at
            write_started_at = time.perf_counter()
            result = api_runtime.save_upload(filename, content)
            write_sec = time.perf_counter() - write_started_at
            log_event(
                "cad.upload", source=Path(filename).name.strip(), stored_name=Path(result["path"]).name,
                cache_hit=result["cache_hit"], body_read_sec=body_sec,
                save_sec=write_sec, upload_bytes=len(content),
            )
            print(
                "[CAD] upload received          {:>8.3f}s | {:.2f} MB".format(
                    body_sec,
                    len(content) / (1024.0 * 1024.0),
                ),
                flush=True,
            )
            print(
                "[CAD] upload saved             {:>8.3f}s | {}".format(
                    write_sec,
                    result["display_name"],
                ),
                flush=True,
            )
            return result
        except Exception as exc:
            return PlainTextResponse(
                "Upload failed: {}".format(exc),
                status_code=400,
            )

    @application.post("/api/projects/export")
    def export_project(payload: dict[str, Any] = Body(...)) -> Any:
        try:
            return api_runtime.export_project(payload)
        except (TypeError, ValueError) as exc:
            return _error(400, str(exc))
        except Exception as exc:
            return _error(500, str(exc))

    @application.post("/api/projects/export-workspace")
    def export_workspace(payload: dict[str, Any] = Body(...)) -> Any:
        try:
            return api_runtime.export_workspace(payload)
        except (TypeError, ValueError) as exc:
            return _error(400, str(exc))
        except Exception as exc:
            return _error(500, str(exc))

    @application.get("/api/projects/download/{export_id}")
    def download_project(export_id: str) -> Any:
        try:
            path, filename = api_runtime.project_export_file(export_id)
            return FileResponse(
                path, filename=filename, media_type=PROJECT_MEDIA_TYPE,
                background=BackgroundTask(api_runtime.discard_project_export, export_id),
            )
        except ValueError as exc:
            return _error(404, str(exc))

    @application.post("/api/projects/import")
    async def import_project(request: Request) -> Any:
        api_runtime.upload_dir.mkdir(parents=True, exist_ok=True)
        temporary_path = None
        try:
            with tempfile.NamedTemporaryFile(prefix="package_", suffix=".uploading", dir=api_runtime.upload_dir, delete=False) as output:
                temporary_path = Path(output.name)
                size = 0
                async for chunk in request.stream():
                    size += len(chunk)
                    if size > MAX_PACKAGE_BYTES:
                        return _error(413, "BITSAM package exceeds the size limit")
                    await run_in_threadpool(output.write, chunk)
            return await run_in_threadpool(api_runtime.import_project, temporary_path)
        except Exception as exc:
            return _error(400, "BITSAM load failed: " + str(exc))
        finally:
            if temporary_path is not None:
                temporary_path.unlink(missing_ok=True)

    @application.post(
        "/api/scene/section-cap",
        response_class=JSONResponse,
    )
    def scene_section_cap(payload: dict[str, Any] = Body(...)) -> Any:
        try:
            return api_runtime.build_section_cap(payload)
        except (TypeError, ValueError) as exc:
            return _error(400, str(exc))
        except Exception as exc:
            return _error(500, str(exc))

    @application.post(
        "/api/raytrace/start",
        status_code=202,
        response_class=JSONResponse,
    )
    def start_raytrace(
        payload: dict[str, Any] = Body(...),
    ) -> Any:
        try:
            return api_runtime.start_raytrace_job(payload)
        except (TypeError, ValueError) as exc:
            return _error(400, str(exc))
        except Exception as exc:
            return _error(500, str(exc))

    @application.get(
        "/api/raytrace/status",
        response_class=JSONResponse,
    )
    def raytrace_status(job_id: str = "") -> Any:
        job = api_runtime.raytrace_job_snapshot(job_id)
        if job is None:
            return _error(404, "Ray tracing job was not found")
        return job

    @application.post(
        "/api/raytrace/stop",
        response_class=JSONResponse,
    )
    def stop_raytrace(job_id: str = "") -> Any:
        job = api_runtime.stop_raytrace_job(job_id)
        if job is None:
            return _error(404, "Ray tracing job was not found")
        return job

    @application.post(
        "/api/raytrace/direct",
        response_class=JSONResponse,
    )
    def direct_raytrace(
        payload: dict[str, Any] = Body(...),
    ) -> Any:
        try:
            return api_runtime.run_raytrace_direct(payload)
        except (TypeError, ValueError) as exc:
            return _error(400, str(exc))
        except Exception as exc:
            return _error(500, str(exc))

    @application.post("/api/raytrace/compare-sensor/start", response_class=JSONResponse)
    def start_sensor_comparison(payload: dict[str, Any] = Body(...)) -> Any:
        try:
            return api_runtime.start_sensor_comparison(payload)
        except (KeyError, TypeError, ValueError) as exc:
            return _error(400, str(exc))

    @application.get("/api/raytrace/compare-sensor/status", response_class=JSONResponse)
    def sensor_comparison_status(job_id: Optional[str] = None) -> Any:
        try:
            return api_runtime.sensor_comparison_status(job_id)
        except ValueError as exc:
            return _error(400, str(exc))

    @application.post("/api/raytrace/compare-sensor/stop", response_class=JSONResponse)
    def stop_sensor_comparison(job_id: str) -> Any:
        try:
            return api_runtime.sensor_comparison_status(job_id, stop=True)
        except ValueError as exc:
            return _error(400, str(exc))

    @application.post("/api/raytrace/validate-observer", response_class=JSONResponse)
    def validate_observer_receiver(payload: dict[str, Any] = Body(...)) -> Any:
        try:
            return api_runtime.validate_observer_receiver(payload)
        except (TypeError, ValueError) as exc:
            return _error(400, str(exc))
        except Exception as exc:
            return _error(500, str(exc))

    @application.get("/outputs/{output_name}")
    def output_file(output_name: str) -> Any:
        try:
            path = api_runtime.resolve_output_file(output_name)
        except ValueError as exc:
            return PlainTextResponse(str(exc), status_code=400)
        if path is None:
            return PlainTextResponse("Not found", status_code=404)
        media_type, _ = mimetypes.guess_type(path.name)
        return FileResponse(
            path,
            media_type=media_type or "application/octet-stream",
            filename=path.name,
            content_disposition_type="inline",
        )

    @application.get(
        "/{spa_path:path}",
        include_in_schema=False,
    )
    def frontend_route(spa_path: str) -> Any:
        reserved_prefixes = (
            "api/",
            "outputs/",
        )
        reserved_paths = {
            "_ping",
            "dev-status",
            "health",
        }
        if (
            spa_path.startswith(reserved_prefixes)
            or spa_path in reserved_paths
        ):
            return PlainTextResponse("Not found", status_code=404)
        if not frontend_index.is_file():
            return PlainTextResponse("Not found", status_code=404)

        requested_path = (frontend_dist / spa_path).resolve()
        try:
            requested_path.relative_to(frontend_dist.resolve())
        except ValueError:
            return PlainTextResponse("Not found", status_code=404)
        if requested_path.is_file():
            return FileResponse(requested_path)
        return FileResponse(
            frontend_index,
            media_type="text/html",
        )

    return application


app = create_app()
