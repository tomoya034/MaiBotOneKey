"""Bounded ZIP safety tests; synthetic fixtures are NOT migration acceptance."""
import hashlib
from contextlib import closing
import importlib.util
import json
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch
import zipfile

spec = importlib.util.spec_from_file_location("preflight", Path(__file__).resolve().parents[2] / "resources/macos/import-data.py")
preflight = importlib.util.module_from_spec(spec)
spec.loader.exec_module(preflight)


class Preflight(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="onekey-zip-test-")
        self.root = Path(self.temp.name)
        db = self.root / "db"
        with closing(sqlite3.connect(db)) as connection, connection:
            connection.executescript("PRAGMA user_version=48; CREATE TABLE mai_messages(id TEXT); CREATE TABLE chat_sessions(id TEXT);")
        self.files = {"config/bot_config.toml": b'[bot]\nnickname="Synthetic security fixture"\n', "config/model_config.toml": b"api_providers=[]\n", "data/MaiBot.db": db.read_bytes()}

    def tearDown(self): self.temp.cleanup()

    def archive(self, changed=None, manifest=None, extra=None):
        files = dict(self.files)
        if changed: files.update(changed)
        included = [p for p in ["config", "data", "plugins", "logs"] if p in {"config", "data"} or any(n.startswith(p + "/") for n in files)]
        parts = {p: {"file_count": sum(n.startswith(p + "/") for n in files), "total_bytes": sum(len(v) for n, v in files.items() if n.startswith(p + "/"))} for p in included}
        record = {"format": "maibot-data-archive", "format_version": 1, "maibot_version": "1.4.3", "included": included, "parts": parts}
        if manifest: record.update(manifest)
        path = self.root / "test.zip"
        with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as z:
            z.writestr("manifest.json", json.dumps(record))
            for name, value in files.items(): z.writestr(name, value)
            if extra:
                for name, value in extra: z.writestr(name, value)
        return path

    def rejects(self, **kwargs):
        with self.assertRaises((AssertionError, ValueError, sqlite3.DatabaseError, zipfile.BadZipFile)):
            preflight.inspect(self.archive(**kwargs))

    def test_valid_official_format(self):
        self.assertEqual(preflight.inspect(self.archive())["database"]["schema"], 48)

    def test_runtime_schema_timeout_retains_archive_and_shows_a_bounded_user_error(self):
        source = self.archive()
        original = source.read_bytes()
        scratch = self.root / "schema-copy"
        scratch.mkdir()
        with patch.object(preflight.subprocess, "run", side_effect=preflight.subprocess.TimeoutExpired("private runtime command", 30)):
            with self.assertRaisesRegex(ValueError, "逾时.*未覆盖") as failed:
                preflight._verify_official_database_shape(source, scratch)
        self.assertNotIn("private runtime command", str(failed.exception))
        self.assertEqual(source.read_bytes(), original)

    def wal_fixture(self):
        path = self.root / "wal-source.db"
        db = sqlite3.connect(path)
        self.addCleanup(db.close)
        db.executescript("""PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;
          PRAGMA user_version=63;
          CREATE TABLE mai_messages(id TEXT); CREATE TABLE chat_sessions(id TEXT);
          INSERT INTO mai_messages VALUES ('committed-only-in-wal');
          INSERT INTO chat_sessions VALUES ('wal-session');""")
        db.commit()
        # Synthetic complete copy; no writes occur while creating the archive.
        # Keeping the source connection open prevents automatic WAL removal.
        for suffix in ["", "-wal", "-shm"]:
            self.files["data/MaiBot.db" + suffix] = Path(str(path) + suffix).read_bytes()

    def test_reviewed149_uses_complete_wal_state_without_changing_archive(self):
        self.wal_fixture()
        path = self.archive(manifest={"maibot_version": "1.4.9"})
        original = path.read_bytes()
        result = preflight.inspect(path)
        self.assertEqual(result["sourceCore"], "1.4.9")
        self.assertEqual(result["database"]["schema"], 63)
        self.assertEqual(result["database"]["messages"], 1)
        self.assertEqual(result["database"]["sessions"], 1)
        self.assertEqual(path.read_bytes(), original)

    def test_wal_without_shm_uses_sqlites_rebuilt_private_index(self):
        self.wal_fixture()
        del self.files["data/MaiBot.db-shm"]
        self.assertEqual(preflight.inspect(self.archive(manifest={"maibot_version": "1.4.9"}))["database"]["messages"], 1)

    def test_declared_core_must_match_database_schema(self):
        self.wal_fixture()
        self.rejects()  # schema63 cannot masquerade as Core143

    def test149_declaration_does_not_accept_old48_database(self):
        self.rejects(manifest={"maibot_version": "1.4.9"})

    def test_orphan_shared_memory_is_rejected(self):
        self.rejects(extra=[("data/MaiBot.db-shm", b"\0" * 32768)])

    def test_truncated_wal_frame_is_rejected(self):
        self.wal_fixture()
        self.files["data/MaiBot.db-wal"] = self.files["data/MaiBot.db-wal"][:-1]
        self.rejects(manifest={"maibot_version": "1.4.9"})

    def test_wal_page_size_mismatch_is_rejected(self):
        self.wal_fixture()
        value = bytearray(self.files["data/MaiBot.db-wal"])
        value[8:12] = (8192).to_bytes(4, "big")
        self.files["data/MaiBot.db-wal"] = bytes(value)
        self.rejects(manifest={"maibot_version": "1.4.9"})

    def checkpointed_wal_fixture(self):
        path = self.root / "checkpointed.db"
        db = sqlite3.connect(path)
        self.addCleanup(db.close)
        db.executescript("""PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;
          PRAGMA user_version=63; CREATE TABLE mai_messages(id TEXT);
          CREATE TABLE chat_sessions(id TEXT);
          INSERT INTO mai_messages VALUES ('checkpointed');
          PRAGMA wal_checkpoint(TRUNCATE);
          INSERT INTO mai_messages VALUES ('newly-committed');""")
        db.commit()
        for suffix in ["", "-wal", "-shm"]:
            self.files["data/MaiBot.db" + suffix] = Path(str(path) + suffix).read_bytes()

    def test_corrupt_wal_cannot_silently_drop_committed_messages(self):
        self.checkpointed_wal_fixture()
        raw = bytearray(self.files["data/MaiBot.db-wal"])
        raw[100] ^= 1
        self.files["data/MaiBot.db-wal"] = bytes(raw)
        # SQLite alone accepts the checkpointed DB as integrity=ok with only
        # ONE message. Reject rather than previewing/importing that older state.
        self.rejects(manifest={"maibot_version": "1.4.9"})

    def test_wal_header_checksum_is_checked(self):
        self.checkpointed_wal_fixture()
        raw = bytearray(self.files["data/MaiBot.db-wal"])
        raw[24] ^= 1
        self.files["data/MaiBot.db-wal"] = bytes(raw)
        self.rejects(manifest={"maibot_version": "1.4.9"})

    def test_reused_wal_with_checkpointed_old_salt_tail_is_accepted(self):
        path = self.root / "reused.db"
        db = sqlite3.connect(path)
        self.addCleanup(db.close)
        db.executescript("""PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;
          PRAGMA user_version=63; CREATE TABLE mai_messages(id TEXT);
          CREATE TABLE chat_sessions(id TEXT);
          INSERT INTO mai_messages VALUES ('checkpointed');
          PRAGMA wal_checkpoint(RESTART);
          INSERT INTO mai_messages VALUES ('newly-committed');""")
        db.commit()
        for suffix in ["", "-wal", "-shm"]:
            self.files["data/MaiBot.db" + suffix] = Path(str(path) + suffix).read_bytes()
        wal = self.files["data/MaiBot.db-wal"]
        frame_size = int.from_bytes(wal[8:12], "big") + 24
        self.assertTrue(any(wal[i+8:i+16] != wal[16:24] for i in range(32, len(wal), frame_size)))
        self.assertEqual(preflight.inspect(self.archive(manifest={"maibot_version": "1.4.9"}))["database"]["messages"], 2)

    def test_unreviewed_host_version_is_rejected(self):
        self.rejects(manifest={"maibot_version": "1.4.10"})

    def test_rebuildable_plugin_cache_is_omitted_in_same_official_format(self):
        source = "plugins/synthetic/plugin.py"
        cached = "plugins/synthetic/__pycache__/plugin.cpython-313.pyc"
        self.files.update({source: b"# synthetic plugin source\n", cached: b"NEVER EXECUTE THIS CACHE"})
        path = self.archive()
        original = path.read_bytes()
        checked = preflight.inspect(path)
        self.assertEqual(checked["excludedPythonCaches"], [cached])
        output = self.root / "portable"
        output.mkdir()
        derived = preflight.portable_archive(path, checked, output)
        with zipfile.ZipFile(derived) as z:
            self.assertNotIn(cached, z.namelist())
            self.assertEqual(z.read(source), self.files[source])
        self.assertEqual(preflight.inspect(derived)["excludedPythonCaches"], [])
        self.assertEqual(path.read_bytes(), original)

    def test_sourceless_bytecode_is_not_silently_discarded(self):
        self.files["plugins/synthetic/__pycache__/plugin.cpython-313.pyc"] = b"no source"
        self.rejects()

    def test_cache_cannot_hide_arbitrary_plugin_files(self):
        self.files["plugins/synthetic/__pycache__/payload.toml"] = b"not bytecode"
        self.rejects()

    def test_cache_outside_plugin_source_is_rejected(self):
        self.files["data/__pycache__/plugin.cpython-313.pyc"] = b"not plugin source"
        self.rejects()

    def test_cache_directory_case_cannot_bypass_portable_filter(self):
        self.files["plugins/synthetic/__PYCACHE__/payload.toml"] = b"not bytecode"
        self.rejects()

    def test_traversal(self): self.rejects(extra=[("data/../../escape", b"no")])
    def test_absolute(self): self.rejects(extra=[("/data/escape", b"no")])
    def test_windows_drive(self): self.rejects(extra=[("data/C:/escape", b"no")])
    def test_windows_backslash(self): self.rejects(extra=[("data/..\\escape", b"no")])
    def test_duplicate(self): self.rejects(extra=[("data/MaiBot.db", self.files["data/MaiBot.db"])])
    def test_case_collision(self): self.rejects(extra=[("data/MAIBOT.db", b"no")])
    def test_unicode_collision(self): self.rejects(extra=[("data/e\u0301", b"a"), ("data/é", b"b")])
    def test_file_directory_collision(self): self.rejects(extra=[("data/file", b"a"), ("data/file/child", b"b")])
    def test_symlink(self):
        entry = zipfile.ZipInfo("data/link"); entry.create_system = 3; entry.external_attr = 0o120777 << 16
        self.rejects(extra=[(entry, b"/tmp")])
    def test_resource_bomb(self): self.rejects(extra=[("data/bomb", b"0" * 2 * 1024**2)])
    def test_missing_file(self):
        del self.files["config/model_config.toml"]
        self.rejects()
    def test_bad_sqlite(self): self.rejects(changed={"data/MaiBot.db": b"bad database"})
    def test_schema(self):
        db = self.root / "wrong"
        with closing(sqlite3.connect(db)) as c, c: c.execute("PRAGMA user_version=47")
        self.rejects(changed={"data/MaiBot.db": db.read_bytes()})
    def test_source_version(self): self.rejects(manifest={"maibot_version": "1.3.19"})
    def test_format(self): self.rejects(manifest={"format_version": 2})
    def test_manifest_counts(self): self.rejects(manifest={"parts": {}})
    def test_external_operational_path(self): self.rejects(changed={"config/bot_config.toml": b'[bot]\nconfig_path="C:\\\\private\\\\config"\n'})
    def test_native_payload(self): self.rejects(extra=[("data/runtime.dll", b"MZ")])
    def test_database_sidecar(self): self.rejects(extra=[("data/MaiBot.db-wal", b"wal")])
    def test_unsupported_top(self): self.rejects(extra=[("host/registry.db", b"no")])
    def test_reference_wheel_and_installed_file_must_match(self):
        wheel = self.root / "reference.whl"
        name = "fixture/module.py"
        with zipfile.ZipFile(wheel, "w") as bundle:
            bundle.writestr(name, "fixture")
        digest = hashlib.sha256(wheel.read_bytes()).hexdigest()
        installed = self.root / "lib/python3.13/site-packages" / name
        installed.parent.mkdir(parents=True)
        installed.write_text("fixture")
        pairs = [(wheel, digest), (wheel, digest)]
        preflight.verify_program(self.root, pairs)
        with self.assertRaisesRegex(AssertionError, "wheel hash"):
            preflight.verify_program(self.root, [(wheel, "0" * 64)])
        installed.write_text("different")
        with self.assertRaisesRegex(AssertionError, "Installed program differs"):
            preflight.verify_program(self.root, pairs)

    def test_bad_zip(self):
        p = self.root / "bad.zip"; p.write_bytes(b"not zip")
        with self.assertRaises(zipfile.BadZipFile): preflight.inspect(p)


if __name__ == "__main__": unittest.main()
