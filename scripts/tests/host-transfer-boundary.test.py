import importlib.metadata
import importlib.util
import io
import json
import os
import pathlib
import shutil
import sys
import tempfile
import types
import unittest
import zipfile
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("onekey_host_entry", pathlib.Path(__file__).resolve().parents[2] / "resources/macos/host-entry.py")
entry = importlib.util.module_from_spec(spec)
spec.loader.exec_module(entry)


class BoundaryTests(unittest.IsolatedAsyncioTestCase):
    def test_upload_version_is_rejected_before_a_bot_operation_can_be_created(self):
        class OfficialParser:
            def _load_archive_manifest(self, archive):
                return json.loads(archive.read("manifest.json"))
        def archive(manifest, duplicate=False):
            stream = io.BytesIO()
            with zipfile.ZipFile(stream, "w") as output:
                output.writestr("manifest.json", json.dumps(manifest))
                if duplicate:
                    import warnings
                    with warnings.catch_warnings():
                        warnings.simplefilter("ignore", UserWarning)
                        output.writestr("manifest.json", json.dumps(manifest))
            stream.seek(7)
            return stream
        for source in ["1.4.3", "1.4.9"]:
            stream = archive({"maibot_version": source})
            if source == "1.4.9":
                entry.validate_upload_version(OfficialParser(), stream, "1.4.9")
            else:
                with self.assertRaisesRegex(ValueError, "当前 Core 1.4.9"):
                    entry.validate_upload_version(OfficialParser(), stream, "1.4.9")
            self.assertEqual(stream.tell(), 7)
            self.assertFalse(stream.closed)
        for stream in [archive({}), archive({"maibot_version": "1.4.9"}, duplicate=True),
                       archive({"maibot_version": "1.4.9", "padding": "x" * 65536})]:
            with self.assertRaises(ValueError):
                entry.validate_upload_version(OfficialParser(), stream, "1.4.9")
            self.assertEqual(stream.tell(), 7)

    async def request(self, path, method="POST", supported=True, boundary=None):
        reached = []
        sent = []
        async def app(scope, receive, send):
            reached.append(scope)
            await send({"type": "http.response.start", "status": 201, "headers": []})
            await send({"type": "http.response.body", "body": b"official transfer"})
        async def receive():
            raise AssertionError("A rejected upload must not read or store its body")
        async def send(message):
            sent.append(message)
        handler = boundary(app) if boundary else entry.TransferBoundary(app, export_supported=supported)
        await handler({"type": "http", "method": method, "path": path}, receive, send)
        return reached, sent

    async def test_host_factory_binds_verified_package_pair_and_rejects_mixed_versions(self):
        # Exercise the entry factory, not just a caller-supplied supported flag.
        for versions, allowed in [(("1.4.3", "1.10.3", "2.22.1"), True),
                                  (("1.4.9", "1.10.9", "2.23.0"), True),
                                  (("1.4.3", "1.10.3+onekey.clean1", "2.22.1"), True),
                                  (("1.4.9", "1.10.9+onekey.clean1", "2.23.0"), True),
                                  (("1.4.9", "1.10.3", "2.23.0"), False),
                                  (("1.4.9", "1.10.3+onekey.clean1", "2.23.0"), False),
                                  (("1.4.9", "1.10.9+onekey.clean2", "2.23.0"), False),
                                  (("1.4.9", "1.10.9", "2.22.1"), False),
                                  (("1.4.10", "1.10.9", "2.23.0"), False)]:
            with self.subTest(versions=versions):
                modules = {name: types.ModuleType(name) for name in ["src", "src.host", "src.host.webui", "src.host.bootstrap", "src.host.maintenance", "src.host.supervisor", "src.host.transfer_storage", "src.host.data_transfer", "src.host.transfer_service"]}
                modules["src.host.transfer_service"].TransferService = object()
                modules["src.host.transfer_storage"].shutil = shutil
                original_import, verified_import = object(), object()
                modules["src.host.data_transfer"].import_archive = original_import
                modules["src.host"].webui = webui = modules["src.host.webui"]
                middleware = []
                webui.create_host_app = lambda: types.SimpleNamespace(add_middleware=lambda cls, **kwargs: middleware.append((cls, kwargs)))
                modules["src.host.bootstrap"].main = lambda root: webui.create_host_app()
                modules["src.host.maintenance"].HostMaintenance = types.SimpleNamespace(finish=lambda: None, transfer_data=lambda: None)
                modules["src.host.supervisor"].BotSupervisor = types.SimpleNamespace(run_file_operation=lambda: None)
                with patch.dict(sys.modules, modules), patch("importlib.metadata.version", side_effect=versions), patch.object(entry, "load_verified_import", return_value=verified_import) as loader, patch.object(entry, "guard_import_uploads") as upload_guard:
                    entry.run_host(pathlib.Path("/isolated-TEST"))
                self.assertEqual(loader.call_count, 1 if allowed else 0)
                self.assertEqual(upload_guard.call_count, 1 if allowed else 0)
                if allowed:
                    upload_guard.assert_called_once_with(modules["src.host.transfer_service"].TransferService, versions[0])
                self.assertIs(modules["src.host.data_transfer"].import_archive, verified_import if allowed else original_import)
                self.assertEqual(isinstance(modules["src.host.transfer_storage"].shutil, entry.TransferFiles), allowed)
                self.assertEqual(len(middleware), 1)
                cls, kwargs = middleware[0]
                boundary = lambda app: cls(app, **kwargs)
                reached, sent = await self.request("/api/host/bots/bot/proxy/api/webui/data-transfer/export", boundary=boundary)
                self.assertEqual(bool(reached), allowed)
                self.assertEqual(sent[0]["status"], 201 if allowed else 423)
                reached, sent = await self.request("/api/host/bots/bot/proxy/api/webui/data-transfer/import", boundary=boundary)
                self.assertEqual(bool(reached), allowed)
                self.assertEqual(sent[0]["status"], 201 if allowed else 423)

    async def test_actual_import_adapter_loads_without_changing_host_umask(self):
        before = os.umask(0o077)
        os.umask(before)
        self.assertTrue(callable(entry.load_verified_import()))
        after = os.umask(before)
        os.umask(after)
        self.assertEqual(after, before)

    async def test_transfer_backups_preserve_executable_modes_without_patching_global_shutil(self):
        with tempfile.TemporaryDirectory(prefix="onekey-transfer-mode-") as directory:
            source, backup = pathlib.Path(directory) / "plugin.py", pathlib.Path(directory) / "backup"
            source.write_bytes(b"# synthetic executable helper\n")
            source.chmod(0o750)
            official_copyfile = shutil.copyfile
            storage = types.SimpleNamespace(shutil=shutil)
            entry.preserve_transfer_modes(storage)
            wrapped = storage.shutil
            entry.preserve_transfer_modes(storage)
            self.assertIs(storage.shutil, wrapped)
            # import-data loads the adjacent adapter by path. Reloading it must
            # not add another proxy around an already adapted Host module.
            other_spec = importlib.util.spec_from_file_location("another_onekey_entry", spec.origin)
            other = importlib.util.module_from_spec(other_spec)
            other_spec.loader.exec_module(other)
            other.preserve_transfer_modes(storage)
            self.assertIs(storage.shutil, wrapped)
            storage.shutil.copyfile(source, backup)
            self.assertEqual(backup.read_bytes(), source.read_bytes())
            self.assertEqual(backup.stat().st_mode & 0o777, 0o750)
            self.assertEqual(source.stat().st_mode & 0o777, 0o750)
            self.assertIs(shutil.copyfile, official_copyfile)
            self.assertIs(storage.shutil.copyfileobj, shutil.copyfileobj)

    async def test_failed_transfer_copy_does_not_change_a_preexisting_destination_mode_or_bytes(self):
        with tempfile.TemporaryDirectory(prefix="onekey-transfer-mode-") as directory:
            destination = pathlib.Path(directory) / "existing"
            destination.write_bytes(b"original synthetic data")
            destination.chmod(0o640)
            storage = types.SimpleNamespace(shutil=shutil)
            entry.preserve_transfer_modes(storage)
            with self.assertRaises(FileNotFoundError):
                storage.shutil.copyfile(pathlib.Path(directory) / "missing", destination)
            self.assertEqual(destination.read_bytes(), b"original synthetic data")
            self.assertEqual(destination.stat().st_mode & 0o777, 0o640)

    async def test_direct_proxy_and_encoded_imports_are_server_rejected_without_reading_upload(self):
        for prefix in ["/api/webui", "/api", "/api/host/bots/abc/proxy/api/webui"]:
            for suffix in ["import", "%69mport", "import/"]:
                with self.subTest(path=prefix + suffix):
                    reached, sent = await self.request(prefix + "/data-transfer/" + suffix)
                    self.assertEqual(reached, [])
                    self.assertEqual(sent[0]["status"], 423)
                    self.assertIn("新的 TEST", sent[1]["body"].decode())

    async def test_verified_exports_reach_the_unchanged_official_handler(self):
        for prefix in ["/api/webui", "/api/host/bots/abc/proxy/api/webui"]:
            reached, sent = await self.request(prefix + "/data-transfer/export")
            self.assertEqual(len(reached), 1)
            self.assertEqual(sent[0]["status"], 201)

    async def test_unverified_export_combination_is_rejected(self):
        reached, sent = await self.request("/api/host/bots/abc/proxy/api/webui/data-transfer/export", supported=False)
        self.assertFalse(reached)
        self.assertEqual(sent[0]["status"], 423)

    async def test_core_self_update_requires_paired_onekey_update(self):
        reached, sent = await self.request("/api/host/maintenance/update")
        self.assertFalse(reached)
        self.assertEqual(sent[0]["status"], 423)

    async def test_unverified_transfer_write_shapes_and_methods_fail_closed_before_reading_body(self):
        for suffix, method in [("import/confirm", "POST"), ("export/x/cancel", "POST"), ("inspect", "PUT"), ("jobs/x", "DELETE")]:
            for prefix in ["/api/webui", "/api/host/bots/abc/proxy/api/webui"]:
                reached, sent = await self.request(prefix + "/data-transfer/" + suffix, method, supported=False)
                self.assertFalse(reached)
                self.assertEqual(sent[0]["status"], 423)
        reached, sent = await self.request("/api/host/maintenance/update/apply", "POST")
        self.assertFalse(reached)
        self.assertEqual(sent[0]["status"], 423)

    async def test_unverified_jobs_remain_readable_and_verified_cancel_uses_official_handler(self):
        reached, sent = await self.request("/api/webui/data-transfer/jobs/x", "GET", supported=False)
        self.assertTrue(reached)
        reached, sent = await self.request("/api/webui/data-transfer/export/x/cancel", "POST")
        self.assertTrue(reached)

    async def test_download_poll_config_chat_and_update_check_keep_official_handlers(self):
        for path, method in [("/api/webui/data-transfer/jobs/x", "GET"),
                             ("/api/webui/data-transfer/export/x/download", "GET"),
                             ("/api/host/maintenance/update/check", "POST"),
                             ("/api/config/model", "POST"), ("/api/chat/send", "POST")]:
            reached, sent = await self.request(path, method)
            self.assertEqual(len(reached), 1)


if __name__ == "__main__":
    unittest.main()
