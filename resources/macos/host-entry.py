"""OneKey entry adapter; official Core modules and data formats stay unchanged.

Keep Core's stable launcher/PID, bootstrap, maintenance, leases and transfer
implementation. The HTTP boundary also applies to an external browser; an
Electron URL filter is not a server-side data safety boundary.
"""
import argparse
import json
import os
from pathlib import Path
import sys
from urllib.parse import unquote


def preserve_transfer_modes(storage):
    """Keep original Unix modes in official per-file rollback backups.

    Only replace this module's shutil reference, never the shared stdlib module
    or Core files. Core still owns archive rules, leases, journals and recovery.
    """
    if getattr(storage.shutil, "onekey_preserves_modes", False):
        return
    storage.shutil = TransferFiles(storage.shutil)


class TransferFiles:
    onekey_preserves_modes = True

    def __init__(self, files):
        self.files = files

    def __getattr__(self, name):
        return getattr(self.files, name)

    def copyfile(self, source, destination, **options):
        result = self.files.copyfile(source, destination, **options)
        # copyfile discards execute bits. recover_import later renames that
        # backup over the original, even if its commit had not been reached.
        self.files.copymode(source, destination,
                            follow_symlinks=options.get("follow_symlinks", True))
        return result


def load_verified_import():
    import importlib.util
    spec = importlib.util.spec_from_file_location("onekey_import", Path(__file__).with_name("import-data.py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.verified_host_import


def validate_upload_version(service, source, core):
    """Read only the bounded official manifest; leave the upload cursor intact.

    Reject incompatible input before the official job pauses the Bot. Dashboard
    otherwise unmounts its transfer page and loses the eventual failure message.
    This is not the full archive/data preflight, which still runs under the lease.
    """
    import zipfile
    position = source.tell()
    try:
        source.seek(0)
        with zipfile.ZipFile(source) as archive:
            manifests = [item for item in archive.infolist() if item.filename == "manifest.json"]
            if len(manifests) != 1 or manifests[0].file_size > 65536:
                raise ValueError("官方 ZIP 必须包含唯一且不超过 64 KiB 的 manifest.json；现有资料未覆盖。")
            manifest = service._load_archive_manifest(archive)
            if manifest.get("maibot_version") != core:
                raise ValueError(f"仅支持与当前 Core {core} 相同版本的官方 ZIP；现有资料未覆盖。")
    finally:
        source.seek(position)


def guard_import_uploads(service_type, core):
    import functools
    import inspect
    original = service_type.create_data_import
    bound_core = getattr(original, "onekey_upload_core", None)
    if bound_core is not None:
        assert bound_core == core, "Upload guard belongs to a different Core"
        return
    # Resolve official forward annotations in their original module. FastAPI
    # must retain the exact multipart/dependency signature after wrapping it.
    signature = inspect.signature(original, eval_str=True)

    @functools.wraps(original)
    async def create_import(self, *args, **kwargs):
        import zipfile
        from fastapi import HTTPException
        from starlette.concurrency import run_in_threadpool
        upload = signature.bind(self, *args, **kwargs).arguments["file"]
        try:
            await run_in_threadpool(validate_upload_version, self, upload.file, core)
        except HTTPException:
            raise
        except ValueError as error:
            raise HTTPException(status_code=400, detail=str(error)) from error
        except (zipfile.BadZipFile, OSError, EOFError, RuntimeError, AttributeError, TypeError) as error:
            raise HTTPException(status_code=400, detail="无法读取官方 ZIP 的版本说明；现有资料未覆盖。") from error
        return await original(self, *args, **kwargs)

    create_import.__signature__ = signature
    create_import.onekey_upload_core = core
    service_type.create_data_import = create_import


def transfer_operation(path):
    path = unquote(path).rstrip("/")
    import re
    match = re.fullmatch(r"/api/(?:host/bots/[^/]+/proxy/api/)?(?:webui/)?data-transfer/(import|export)", path)
    return match.group(1) if match else None


def transfer_path(path):
    import re
    return re.fullmatch(r"/api/(?:host/bots/[^/]+/proxy/api/)?(?:webui/)?data-transfer(?:/.*)?", unquote(path)) is not None


class TransferBoundary:
    def __init__(self, app, *, export_supported, import_supported=False):
        self.app, self.export_supported, self.import_supported = app, export_supported, import_supported

    async def __call__(self, scope, receive, send):
        if scope["type"] == "http" and scope["method"] not in {"GET", "HEAD", "OPTIONS"}:
            operation = transfer_operation(scope["path"])
            message = None
            if not self.export_supported and transfer_path(scope["path"]):
                message = "此 Core／Dashboard 组合尚未验证资料传输接口，已阻挡所有传输写入；请保留现有资料并使用已验证版本。"
            elif operation == "import" and not self.import_supported:
                message = "现有实例 ZIP 覆盖匯入尚未接妥完整快照／恢复。请在 OneKey 设置选择官方 ZIP 匯入新的 TEST；原实例不会被覆盖。"
            elif unquote(scope["path"]).rstrip("/").startswith("/api/host/maintenance/update") and unquote(scope["path"]).rstrip("/") != "/api/host/maintenance/update/check":
                message = "此环境由 OneKey 管理，请使用 OneKey 更新 MaiBot，以保留程序与完整资料的配对回退。"
            if message:
                data = json.dumps({"detail": message}, ensure_ascii=False).encode()
                await send({"type": "http.response.start", "status": 423,
                            "headers": [(b"content-type", b"application/json; charset=utf-8"),
                                        (b"content-length", str(len(data)).encode())]})
                await send({"type": "http.response.body", "body": data})
                return
        await self.app(scope, receive, send)


def run_host(root, *, host_only=False):
    from importlib.metadata import version
    from src.host import webui
    from src.host.bootstrap import main
    from src.host.maintenance import HostMaintenance
    from src.host.supervisor import BotSupervisor
    from src.host import transfer_storage
    assert callable(HostMaintenance.finish) and callable(HostMaintenance.transfer_data)
    assert callable(BotSupervisor.run_file_operation), "Required official transfer leases unavailable"
    factory = webui.create_host_app
    # Both releases retain the official TransferService and file-operation lease;
    # 1.4.9 additionally checks the supervisor's resume policy after the transfer.
    # Keep mixed or unreviewed package combinations closed at the HTTP boundary.
    core = version("maibot")
    dashboard = version("maibot-dashboard")
    reviewed_wheels = json.loads((Path(__file__).parent / "dashboard/sanitized-wheels.json").read_text())
    # Only map the exact local versions built from official wheels. Legacy
    # Dashboard patches and unknown local versions remain outside the allowlist.
    official_dashboard = next((public for public, wheel in reviewed_wheels.items()
                               if wheel["inputVersion"] == public and wheel["version"] == dashboard), dashboard)
    supported = (core, official_dashboard, version("maibot-plugin-sdk")) in {
        ("1.4.3", "1.10.3", "2.22.1"),
        ("1.4.9", "1.10.9", "2.23.0"),
    }
    if supported:
        preserve_transfer_modes(transfer_storage)
        from src.host import data_transfer, transfer_service
        data_transfer.import_archive = load_verified_import()
        guard_import_uploads(transfer_service.TransferService, core)

    def create_app(*args, **kwargs):
        app = factory(*args, **kwargs)
        app.add_middleware(TransferBoundary, export_supported=supported, import_supported=supported)
        return app

    webui.create_host_app = create_app
    # Core143 has no host_only keyword. Keep its original call unchanged;
    # the caller must first detect149's supported --host-only capability.
    return main(root, host_only=True) if host_only else main(root)


def launch(root, *, host_only=False):
    # Reuse the official stable launcher's signal forwarding and wait loop.
    # Only its bootstrap command gets this owned HTTP entry adapter.
    from src.host import launcher
    original = launcher._command
    def command(stage, directory):
        if stage == "bootstrap":
            return [sys.executable, "-B", "-I", "-X", "utf8", str(Path(__file__).resolve()), "--host", str(directory)]
        return original(stage, directory)
    launcher._command = command
    return launcher.main(root, host_only=True) if host_only else launcher.main(root)


if __name__ == "__main__":
    # Official149 appends --host-only after the bootstrap directory. Parse
    # flags rather than treating the final argument as a writable data root.
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--host", action="store_true")
    parser.add_argument("--host-only", action="store_true")
    parser.add_argument("directory", type=Path)
    args = parser.parse_args()
    root = args.directory.resolve()
    os.environ["MAIBOT_INSTANCE_DIR"] = str(root)
    raise SystemExit(run_host(root, host_only=args.host_only) if args.host
                     else launch(root, host_only=args.host_only))
