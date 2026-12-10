"""OneKey's bounded preflight and adapter to official Host Transfer.

No alternate archive format and no SQL writes. Never import source plugins during
preflight. The TypeScript coordinator owns isolation, leases, journal and rollback.
"""
import hashlib
import copy
import io
from contextlib import closing
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import sqlite3
import stat
import struct
import subprocess
import sys
import tempfile
import tomllib
import unicodedata
import zipfile

MAX_WHEEL = 128 * 1024**2
MAX_ARCHIVE = 256 * 1024**2
MAX_EXPANDED = 1024**3
MAX_FILES = 20000
PARTS = {"config", "data", "plugins", "logs"}
POLICY = json.loads(Path(__file__).with_name("compatibility.json").read_text())
DASHBOARD_WHEELS = json.loads((Path(__file__).parent / "dashboard/sanitized-wheels.json").read_text())
ARCHIVE_SCHEMAS = {core: target.get("dataSchema", 48) for core, target in POLICY["targets"].items()
                   if re.fullmatch(r"1\.4\.\d+", core) and target.get("runtimeLayout") == "host-bots-v1"
                   and target.get("approval") in {"general", "isolated-test"}}


def emit(value):
    print("ONEKEY_IMPORT " + json.dumps(value, ensure_ascii=False), flush=True)


def database(path, expected_schema=None):
    with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as db:
        assert db.execute("PRAGMA integrity_check").fetchall() == [("ok",)], "SQLite integrity check failed"
        schema = db.execute("PRAGMA user_version").fetchone()[0]
        assert schema in ARCHIVE_SCHEMAS.values() and (expected_schema is None or schema == expected_schema), "Unsupported SQLite schema for declared Core"
        assert db.execute("PRAGMA foreign_key_check").fetchone() is None, "SQLite foreign key check failed"
        tables = {}
        for (name,) in db.execute("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name"):
            quoted = '"' + name.replace('"', '""') + '"'
            rows, encoded_bytes = [], 0
            for row in db.execute("SELECT * FROM " + quoted):
                encoded = json.dumps(list(row), ensure_ascii=False, default=lambda b: {"hex": b.hex()}, sort_keys=True)
                encoded_bytes += len(encoded)
                assert len(rows) < 250000 and encoded_bytes <= 64 * 1024**2, "Database preflight resource limit exceeded"
                rows.append(encoded)
            tables[name] = {"rows": len(rows), "sha256": hashlib.sha256("\n".join(sorted(rows)).encode()).hexdigest()}
        return {"schema": schema, "integrity": "ok", "messages": tables.get("mai_messages", {}).get("rows", 0),
                "sessions": tables.get("chat_sessions", {}).get("rows", 0), "tables": tables}


def validate_sidecars(archive, files):
    # WAL is persistent database state; SHM is an index SQLite may rebuild.
    # Check the container and checksums before SQLite interprets committed data:
    # SQLite can silently ignore corrupt WAL while integrity_check still passes.
    # Old-salt tails after WAL reuse are valid and must not be checksummed as live.
    # https://www.sqlite.org/fileformat2.html#walformat
    for name, member in files.items():
        if not name.endswith(("-wal", "-shm")): continue
        primary = name[:-4]
        assert primary in files and primary.startswith("data/") and Path(primary).suffix.lower() in {".db", ".sqlite", ".sqlite3"}, "Orphan or unsupported SQLite sidecar"
        with archive.open(primary) as source: header = source.read(100)
        assert header[:16] == b"SQLite format 3\0", "Sidecar primary is not SQLite"
        if name.endswith("-shm"):
            assert primary + "-wal" in files, "SQLite SHM requires its WAL"
        elif member.file_size:
            with archive.open(member) as source: wal = source.read(32)
            assert len(wal) == 32 and int.from_bytes(wal[:4], "big") in {0x377F0682, 0x377F0683} and int.from_bytes(wal[4:8], "big") == 3007000, "Unsupported SQLite WAL header"
            page_size = int.from_bytes(wal[8:12], "big")
            primary_page = int.from_bytes(header[16:18], "big")
            if primary_page == 1: primary_page = 65536
            assert 512 <= page_size <= 65536 and not page_size & (page_size - 1) and page_size == primary_page, "SQLite WAL page size differs"
            assert (member.file_size - 32) % (page_size + 24) == 0, "Truncated SQLite WAL frame"
            order = "<II" if wal[3] == 0x82 else ">II"
            def checksum(data, state):
                a, b = state
                for x, y in struct.iter_unpack(order, data):
                    a = (a + x + b) & 0xffffffff
                    b = (b + y + a) & 0xffffffff
                return a, b
            state = checksum(wal[:24], (0, 0))
            assert state == struct.unpack(">II", wal[24:32]), "SQLite WAL header checksum failed"
            with archive.open(member) as source:
                source.read(32)
                while frame := source.read(page_size + 24):
                    if frame[8:16] != wal[16:24]: break  # checkpointed tail from an older WAL generation
                    assert int.from_bytes(frame[:4], "big") != 0, "Invalid SQLite WAL page"
                    state = checksum(frame[24:], checksum(frame[:8], state))
                    assert state == struct.unpack(">II", frame[16:24]), "SQLite WAL frame checksum failed"


def python_cache_source(name):
    path = PurePosixPath(name)
    if "__pycache__" in [part.casefold() for part in path.parts]:
        match = re.fullmatch(r"(.+)\.cpython-\d+(?:\.opt-[12])?\.pyc", path.name)
        assert path.parent.name.casefold() == "__pycache__" and match, "Unsupported Python cache entry"
        return str(path.parent.parent / (match[1] + ".py"))
    return str(path.with_suffix(".py"))


def inspect(archive_path):
    with os.fdopen(os.open(archive_path, os.O_RDONLY | os.O_NOFOLLOW), "rb") as source:
        return inspect_stream(source)


def inspect_stream(source):
    info = os.fstat(source.fileno())
    assert stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_uid == os.getuid(), "Archive must be an owned regular file"
    assert 0 < info.st_size <= MAX_ARCHIVE, "Archive size limit exceeded"
    digest, read_bytes = hashlib.sha256(), 0
    while chunk := source.read(1024**2):
        read_bytes += len(chunk)
        assert read_bytes <= MAX_ARCHIVE, "Archive changed or exceeded size limit"
        digest.update(chunk)
    assert read_bytes == info.st_size, "Archive changed during preflight"
    digest = digest.hexdigest()
    source.seek(0)
    with zipfile.ZipFile(source) as archive:
        members = archive.infolist()
        assert 0 < len(members) <= MAX_FILES, "Archive entry limit exceeded"
        total, seen, files, stats = 0, set(), {}, {p: {"file_count": 0, "total_bytes": 0} for p in PARTS}
        for member in members:
            name = member.filename
            assert name and len(name.encode()) <= 1024 and not any(ord(c) < 32 for c in name), "Invalid ZIP name"
            assert "\\" not in name and ":" not in name and not name.startswith("/"), "ZIP path escape"
            pieces = name.rstrip("/").split("/")
            assert all(p not in {"", ".", ".."} for p in pieces), "ZIP path traversal"
            key = unicodedata.normalize("NFC", name.rstrip("/")).casefold()
            assert key not in seen, "ZIP duplicate or case/Unicode collision"
            seen.add(key)
            mode = member.external_attr >> 16
            assert member.create_system != 0 or not member.external_attr & 0x400, "ZIP Windows reparse point is unsupported"
            assert stat.S_IFMT(mode) in {0, stat.S_IFREG, stat.S_IFDIR}, "ZIP links or special files are unsupported"
            assert not member.flag_bits & 1 and member.compress_type in {zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED}, "Unsupported ZIP encoding"
            assert member.file_size <= MAX_EXPANDED and member.file_size <= max(1024**2, member.compress_size * 1000), "ZIP expansion ratio exceeded"
            total += member.file_size
            assert total <= MAX_EXPANDED, "ZIP expanded size limit exceeded"
            top = pieces[0]
            assert name == "manifest.json" or top in PARTS and len(pieces) > 1, "Unsupported ZIP top-level entry"
            assert not any(p.lower() in {".venv", "venv", "node_modules", ".git", "chromium", "user data"} for p in pieces), "Platform runtime/profile is not portable"
            cache = "__pycache__" in [piece.casefold() for piece in pieces] or Path(name).suffix.lower() in {".pyc", ".pyo"}
            assert not cache or top == "plugins", "Python caches outside plugin source are unsupported"
            assert Path(name).suffix.lower() not in {".exe", ".dll", ".pyd", ".so", ".dylib", ".bat", ".cmd"}, "Native/platform payload is unsupported"
            if "__pycache__" in [piece.casefold() for piece in pieces] and member.is_dir():
                assert pieces[-1].casefold() == "__pycache__", "Unsupported cache directory"
            assert not name.endswith(("-journal", ".lock")), "Hot rollback journal or runtime lock is unsupported"
            if not member.is_dir():
                files[name] = member
                if top in PARTS:
                    stats[top]["file_count"] += 1
                    stats[top]["total_bytes"] += member.file_size
        assert "manifest.json" in files and files["manifest.json"].file_size <= 65536, "Missing or oversized manifest"
        manifest = json.loads(archive.read("manifest.json"))
        assert manifest.get("format") == "maibot-data-archive" and manifest.get("format_version") == 1, "Unsupported official archive format/version"
        source_core = manifest.get("maibot_version")
        assert source_core in ARCHIVE_SCHEMAS, "Unsupported source Core; requires a reviewed Host combination"
        included = manifest.get("included")
        assert isinstance(included, list) and len(set(included)) == len(included) and {"config", "data"} <= set(included) <= PARTS, "Invalid included parts"
        assert set(manifest.get("parts", {})) == set(included), "Manifest parts mismatch"
        assert all(manifest["parts"][p] == stats[p] for p in included), "Archive files/bytes differ from manifest"
        assert all(stats[p]["file_count"] == 0 for p in PARTS - set(included)), "Undeclared archive files"
        for name in files:
            for parent in PurePosixPath(name).parents:
                assert str(parent) not in files, "ZIP file/directory conflict"
        required = {"config/bot_config.toml", "config/model_config.toml", "data/MaiBot.db"}
        assert required <= set(files), "Required Bot/config/database file missing"
        # Read every file in bounded chunks: CRC and actual expansion are checked
        # before any Core module, plugin, or target data can be touched.
        for name, member in files.items():
            size = 0
            with archive.open(member) as stream:
                while chunk := stream.read(1024**2):
                    size += len(chunk)
                    assert size <= member.file_size and size <= MAX_EXPANDED, "ZIP actual expansion exceeded"
            assert size == member.file_size, "Truncated ZIP member"
        validate_sidecars(archive, files)
        caches = [name for name in files if "__pycache__" in [part.casefold() for part in PurePosixPath(name).parts] or Path(name).suffix.lower() in {".pyc", ".pyo"}]
        assert all(python_cache_source(name) in files for name in caches), "Sourceless Python bytecode is not portable"
        bot = tomllib.loads(archive.read("config/bot_config.toml").decode("utf-8-sig"))
        model = tomllib.loads(archive.read("config/model_config.toml").decode("utf-8-sig"))
        plugins = []
        for name in files:
            if name.startswith("plugins/") and name.endswith("/_manifest.json"):
                plugin = json.loads(archive.read(name))
                assert isinstance(plugin.get("id"), str), "Invalid plugin identity"
                plugins.append(plugin["id"])
        assert len(set(plugins)) == len(plugins), "Duplicate plugin identity"
        def paths(node, key=""):
            if isinstance(node, dict):
                for k, v in node.items(): paths(v, k)
            elif isinstance(node, list):
                for v in node: paths(v, key)
            elif isinstance(node, str) and re.search(r"(?i)(?:^|_)(?:path|directory|dir|file|executable)$", key):
                assert not re.search(r"^[A-Za-z]:[\\/]|^\\\\|^/", node), "External/Windows operational path requires manual review"
        for name in files:
            if name.endswith(".toml"):
                paths(tomllib.loads(archive.read(name).decode("utf-8-sig")))
        with tempfile.TemporaryDirectory(prefix="onekey-archive-check-") as temp:
            db = Path(temp) / "MaiBot.db"
            for suffix in ["", "-wal", "-shm"]:
                name = "data/MaiBot.db" + suffix
                if name in files:
                    with archive.open(name) as source, Path(str(db) + suffix).open("xb") as out: shutil.copyfileobj(source, out, 1024**2)
            data = database(db, ARCHIVE_SCHEMAS[source_core])
        return {"sha256": digest, "bytes": info.st_size, "expandedBytes": total, "files": len(files),
                "sourceCore": source_core, "format": manifest["format"], "formatVersion": 1,
                "botName": str(bot.get("bot", {}).get("nickname", "")), "plugins": plugins,
                "providers": [p.get("name", "") for p in model.get("api_providers", [])], "database": data,
                "excludedPythonCaches": sorted(caches),
                "warnings": ["仅支持隔离 TEST；插件代码会在确认后执行，须信任来源。", "封存不含来源 Host Bot ID；新目标建立新的 Bot ID 并记录对应。", "不搬移 Windows runtime、Host 凭据或 Chromium profile。", "数据库存在不代表 Dashboard 提供历史检视。"]
                            + ([f"略过 {len(caches)} 个可由插件源码重新产生的 Python 缓存；保留源码、设置与资料。"] if caches else []),
                "manifest": manifest}


def portable_archive(source, checked, directory):
    """Derive the SAME official v1 format; never change the selected source ZIP.
    Only rebuildable bytecode is omitted. Data, WAL, plugin source and settings
    remain byte-identical; manifest counts describe the actual derived members.
    """
    ignored = set(checked["excludedPythonCaches"])
    if not ignored: return Path(source)
    destination = directory / "portable.zip"
    manifest = copy.deepcopy(checked["manifest"])
    with zipfile.ZipFile(source) as original, zipfile.ZipFile(destination, "x", allowZip64=True) as output:
        for name in ignored:
            part = name.split("/", 1)[0]
            manifest["parts"][part]["file_count"] -= 1
            manifest["parts"][part]["total_bytes"] -= original.getinfo(name).file_size
        output.writestr("manifest.json", json.dumps(manifest, ensure_ascii=False, indent=2))
        for member in original.infolist():
            if member.filename == "manifest.json" or member.filename in ignored or "__pycache__" in [part.casefold() for part in PurePosixPath(member.filename).parts]: continue
            if member.is_dir(): output.writestr(copy.copy(member), b""); continue
            with original.open(member) as incoming, output.open(copy.copy(member), "w", force_zip64=True) as outgoing:
                shutil.copyfileobj(incoming, outgoing, 1024**2)
    return destination


def installed_profile():
    from importlib.metadata import version
    core = version("maibot")
    assert core in ARCHIVE_SCHEMAS, "Installed Core is not a reviewed import combination"
    profile = POLICY["targets"][core]
    dashboard = version("maibot-dashboard")
    cleaned = DASHBOARD_WHEELS.get(profile["dashboard"], {})
    approved_dashboards = {profile["dashboard"]}
    if cleaned.get("inputSha256") == profile["dashboardSha256"]:
        approved_dashboards.add(cleaned["version"])
    assert dashboard in approved_dashboards and version("maibot-plugin-sdk") == profile["sdkVersion"], "Installed package combination differs"
    return core, {**profile, "dashboard": dashboard}


def _transfer_storage_with_modes():
    import importlib.util
    from src.host import transfer_storage
    spec = importlib.util.spec_from_file_location("onekey_host_entry", Path(__file__).with_name("host-entry.py"))
    adapter = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(adapter)
    adapter.preserve_transfer_modes(transfer_storage)
    return transfer_storage


def _assert_archive_unchanged(path, expected):
    digest, size = hashlib.sha256(), 0
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW), "rb") as source:
        info = os.fstat(source.fileno())
        assert stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_uid == os.getuid(), "Archive identity changed"
        while chunk := source.read(1024**2):
            size += len(chunk)
            assert size <= MAX_ARCHIVE, "Archive changed or exceeded size limit"
            digest.update(chunk)
    assert digest.hexdigest() == expected, "Archive changed after preflight"


def _verify_official_database_shape(archive_path, scratch):
    """Read Core's own SQLModel metadata in an isolated, data-free process.

    Importing database modules can create directories/logs at import time. Keep
    that away from the running Host and never open the target Bot's DB here.
    """
    with zipfile.ZipFile(archive_path) as archive:
        for suffix in ["", "-wal", "-shm"]:
            name = "data/MaiBot.db" + suffix
            if name in archive.namelist():
                with archive.open(name) as source, (scratch / ("MaiBot.db" + suffix)).open("xb") as target:
                    shutil.copyfileobj(source, target, 1024**2)
    script = """
import json, sqlite3, sys
from pathlib import Path
from contextlib import closing
from sqlmodel import SQLModel
import src.common.database.database_model
with closing(sqlite3.connect(Path(sys.argv[1]).as_uri()+'?mode=ro',uri=True)) as db:
    tables={row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    missing=[]
    for name, model in SQLModel.metadata.tables.items():
        if name not in tables:
            missing.append(name)
            continue
        quoted='"'+name.replace('"','""')+'"'
        info=list(db.execute('PRAGMA table_info('+quoted+')'))
        if not set(model.columns.keys()) <= {row[1] for row in info}:
            missing.append(name)
        elif {column.name for column in model.primary_key} != {row[1] for row in info if row[5]}:
            missing.append(name)
    assert not missing, 'Missing official table/columns/primary key: '+','.join(sorted(set(missing)))
print('ONEKEY_SCHEMA '+json.dumps({'tables':len(SQLModel.metadata.tables)}))
"""
    try:
        result = subprocess.run([sys.executable, "-B", "-I", "-c", script, str(scratch / "MaiBot.db")],
            cwd=scratch, env={"PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "LANG": "en_US.UTF-8",
                              "MAIBOT_INSTANCE_DIR": str(scratch)},
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=30)
    except subprocess.TimeoutExpired:
        raise ValueError("官方 Core 数据库结构检查逾时；现有资料未覆盖，可稍后重试。") from None
    if result.returncode != 0:
        raise ValueError("数据库结构不符合当前官方 Core 的资料表、字段或主键要求；现有资料未覆盖。")
    assert any(line.startswith(b"ONEKEY_SCHEMA ") for line in result.stdout.splitlines()), "Official schema check did not complete"


def _import_reference(bot, host, archive_path, parts):
    """Called by the official manifest callback while its catalog lease is held."""
    import tomlkit
    from src.host.config_migration import strip_host_settings
    from src.host.model_migration import plan_model_catalog
    from src.config.shared_settings import strip_retention
    from src.config.shared_models import CATALOG_FILENAME
    from src.host.transfer_storage import _target
    catalog = tomlkit.parse((host / CATALOG_FILENAME).read_text())
    modes = {}
    with zipfile.ZipFile(archive_path) as archive:
        names = [item.filename for item in archive.infolist() if not item.is_dir()
                 and item.filename.split("/", 1)[0] in parts and not item.filename.startswith("config/old/")
                 and "__pycache__" not in PurePosixPath(item.filename).parts
                 and Path(item.filename).suffix.lower() not in {".pyc", ".pyo"}]
    for name in [*names, "@catalog"]:
        target = _target(bot, host, name)
        try: info = target.lstat()
        except FileNotFoundError: continue
        assert stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_uid == os.getuid(), "Import target is linked or not owned"
        modes[name] = stat.S_IMODE(info.st_mode) & 0o777
    expected = {"catalog": catalog.unwrap(), "modes": modes}
    if "config" in parts:
        with zipfile.ZipFile(archive_path) as archive:
            config = tomlkit.parse(archive.read("config/bot_config.toml").decode("utf-8-sig"))
            strip_retention(config)
            strip_host_settings(config)
            local = tomlkit.parse(archive.read("config/model_config.toml").decode("utf-8-sig"))
        # Use Core's exact namespace/conflict rules, including other Bots'
        # providers. Do not require imported names to overwrite shared names.
        plan_model_catalog(catalog, [bot], {bot.directory / "config/model_config.toml": local})
        expected.update(bot=config.unwrap(), model=local.unwrap(), catalog=catalog.unwrap())
    return expected


def _verify_import(bot, host, archive_path, checked, parts, expected):
    from src.config.shared_models import CATALOG_FILENAME
    from src.host.transfer_storage import _target
    _assert_archive_unchanged(archive_path, checked["sha256"])
    # Replacing an existing Unix file must also keep its local execute/privacy
    # bits. This runs inside the same official rollback window as file writes.
    for name, mode in expected["modes"].items():
        path = _target(bot, host, name)
        if stat.S_IMODE(path.stat().st_mode) != mode: path.chmod(mode)
        assert stat.S_IMODE(path.stat().st_mode) == mode, "Imported file mode differs"
    compared = 0
    with zipfile.ZipFile(archive_path) as archive:
        for member in archive.infolist():
            name = member.filename
            if (member.is_dir() or name.split("/", 1)[0] not in parts
                    or name in checked["excludedPythonCaches"] or name.startswith("config/old/")
                    or name in {"config/bot_config.toml", "config/model_config.toml"}):
                continue
            # Stream both sides; a valid large archive must not require a second
            # expanded copy of a complete database in process memory.
            with archive.open(member) as source, (bot.directory / name).open("rb") as target:
                while chunk := source.read(1024**2):
                    assert chunk == target.read(len(chunk)), "Imported file content differs"
                assert not target.read(1), "Imported file length differs"
            compared += 1
    if "config" in parts:
        assert tomllib.loads((bot.directory / "config/bot_config.toml").read_text()) == expected["bot"], "Bot business configuration differs"
        assert tomllib.loads((bot.directory / "config/model_config.toml").read_text()) == expected["model"], "Model task configuration differs"
    assert tomllib.loads((host / CATALOG_FILENAME).read_text()) == expected["catalog"], "Shared model catalog differs"
    if "data" in parts:
        # SQLite may rebuild SHM even for a read-only connection. Query only a
        # private complete set, while the target remains under the Bot lease.
        with tempfile.TemporaryDirectory(prefix="onekey-import-check-", dir=bot.directory / "temp") as scratch:
            path = Path(scratch) / "MaiBot.db"
            for suffix in ["", "-wal", "-shm"]:
                source = bot.directory / ("data/MaiBot.db" + suffix)
                if source.exists(): shutil.copyfile(source, Path(str(path) + suffix))
            assert database(path, ARCHIVE_SCHEMAS[checked["sourceCore"]]) == checked["database"], "Imported database rows differ"
    return compared


class _VerifiedImportJob:
    """Verify at the last official progress callback, before journal retirement.

    Raising here uses import_archive's own rollback. No second transaction or
    journal format is introduced; status/progress still belong to TransferService.
    """
    def __init__(self, job, prepare, verify):
        object.__setattr__(self, "job", job)
        object.__setattr__(self, "prepare", prepare)
        object.__setattr__(self, "verify", verify)
        object.__setattr__(self, "expected", None)
        object.__setattr__(self, "verified", False)
        object.__setattr__(self, "compared", 0)

    def __getattr__(self, name):
        return getattr(self.job, name)

    def __setattr__(self, name, value):
        if name == "manifest":
            object.__setattr__(self, "expected", self.prepare())
        # Publish 100% only after validation. All earlier official progress is
        # forwarded unchanged, and an assertion still runs inside Core's try.
        if name == "progress" and value == 100:
            assert self.expected is not None, "Official import callback contract changed"
            object.__setattr__(self, "compared", self.verify(self.expected))
            object.__setattr__(self, "verified", True)
        setattr(self.job, name, value)


def verified_host_import(bot, host, service, archive_path, parts, job, *, expected_hash=None):
    """Same-version official import, called under HostMaintenance's Bot lease."""
    from src.config.shared_models import CATALOG_FILENAME
    core, _ = installed_profile()
    transfer_storage = _transfer_storage_with_modes()
    host, archive_path = Path(host), Path(archive_path)
    root = host.parent
    assert host.is_absolute() and host.resolve() == host and host.name == "host", "Host directory is redirected"
    assert bot.owned and bot.directory == root / "bots" / bot.bot_id and bot.directory.resolve() == bot.directory, "Only an owned OneKey Bot may be overwritten"
    catalog = (host / CATALOG_FILENAME).lstat()
    assert stat.S_ISREG(catalog.st_mode) and catalog.st_nlink == 1 and catalog.st_uid == os.getuid(), "Shared catalog is redirected or not owned"
    checked = inspect(archive_path)
    if expected_hash is not None:
        assert checked["sha256"] == expected_hash, "Archive changed after GUI preview"
    if checked["sourceCore"] != core:
        raise ValueError(f"仅支持与当前 Core {core} 相同版本的官方 ZIP；现有资料未覆盖。")
    parts = set(parts)
    assert parts and parts <= PARTS, "Invalid selected import scope"
    assert any(checked["manifest"]["parts"].get(part, {}).get("file_count", 0) for part in parts), "Archive contains no files in the selected scope"
    scratch = bot.directory / "temp"
    assert scratch.is_dir() and not scratch.is_symlink(), "Import scratch directory is redirected"
    with tempfile.TemporaryDirectory(prefix="onekey-host-import-", dir=scratch) as temporary:
        if "data" in parts:
            schema_scratch = Path(temporary) / "schema"
            schema_scratch.mkdir()
            _verify_official_database_shape(archive_path, schema_scratch)
        portable = portable_archive(archive_path, checked, Path(temporary))
        def prepare():
            _assert_archive_unchanged(archive_path, checked["sha256"])
            return _import_reference(bot, host, archive_path, parts)
        proxy = _VerifiedImportJob(job,
            prepare,
            lambda expected: _verify_import(bot, host, archive_path, checked, parts, expected))
        transfer_storage.import_archive(bot, host, service, portable, parts, proxy)
        assert proxy.verified, "Official import did not verify before completing"
    return {"officialImport": True, "botId": bot.bot_id,
            "database": checked["database"] if "data" in parts else None,
            "consistency": {"byteComparedFiles": proxy.compared, "botBusinessConfig": "config" in parts,
                            "modelsProvidersTasks": "config" in parts, "pluginFiles": "plugins" in parts,
                            "excludedRebuildablePythonCaches": checked["excludedPythonCaches"],
                            "selectedArchiveUnchanged": True}}


def initialize(root):
    core, profile = installed_profile()
    from src.host.layout import open_workspace
    workspace = open_workspace(root)
    bots = workspace.registry.list_bots()
    assert len(bots) == 1 and bots[0].owned and bots[0].directory == root / "bots" / bots[0].bot_id
    import socket
    import tomlkit
    p = root / "host/config.toml"
    config = tomlkit.parse(p.read_text())
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    config["webui"]["hosts"] = ["127.0.0.1"]
    config["webui"]["port"] = port
    config["webui"]["public_base_url"] = ""
    if "maim_message" in config: config["maim_message"]["enabled"] = False
    if "telemetry" in config: config["telemetry"]["enable"] = False
    p.write_text(tomlkit.dumps(config))
    # A new imported TEST owns a fresh local credential. Reuse Core's atomic
    # private writer and setup API instead of duplicating its JSON contract.
    from src.host.authentication import HostCredentials
    credentials = HostCredentials(root / "host/webui.json")
    credentials.regenerate()
    credentials.complete_setup()
    emit({"botId": bots[0].bot_id, "directory": "bots/" + bots[0].bot_id, "port": port,
          "coreVersion": core, "dashboardVersion": profile["dashboard"], "sdkVersion": profile["sdkVersion"], "dataSchema": ARCHIVE_SCHEMAS[core]})


def verify_program(environment, pairs):
    library = environment / "lib/python3.13/site-packages"
    count = 0
    for path, digest in pairs:
        with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as source:
            info = os.fstat(source.fileno())
            assert stat.S_ISREG(info.st_mode) and info.st_size <= MAX_WHEEL, "Unsupported official wheel file"
            data = source.read(info.st_size + 1)
        assert len(data) == info.st_size and hashlib.sha256(data).hexdigest() == digest, "Official wheel hash differs from signed policy"
        with zipfile.ZipFile(io.BytesIO(data)) as wheel:
            for member in wheel.infolist():
                if member.is_dir() or member.filename.endswith(".dist-info/RECORD"): continue
                parts = PurePosixPath(member.filename).parts
                assert parts and ".." not in parts and not member.filename.startswith("/")
                target = library / member.filename
                assert target.is_file() and not target.is_symlink() and target.resolve().is_relative_to(environment.resolve()), "Installed program escapes native environment"
                assert hashlib.sha256(target.read_bytes()).digest() == hashlib.sha256(wheel.read(member)).digest(), "Installed program differs from official wheel"
                count += 1
    emit({"officialProgramFiles": count, "coreWheel": pairs[0][1], "dashboardWheel": pairs[1][1]})


def apply(root, archive_path, expected):
    checked = inspect(archive_path)
    assert checked["sha256"] == expected, "Archive changed after GUI preview"
    core, _ = installed_profile()
    assert checked["sourceCore"] == core, "Cross-Core import requires a separately verified migration path"
    from src.host.registry import Registry
    from src.common.process_lease import ProcessLease
    # Initialization is complete. Do not invoke the workspace-opening
    # migrator/recovery path against an unleased Bot during import.
    with ProcessLease(root / "host/run.lock"):
        bots = Registry(root).list_bots()
        assert len(bots) == 1 and bots[0].owned and bots[0].directory == root / "bots" / bots[0].bot_id
        with ProcessLease(bots[0].directory / "temp/instance.lock"):
            apply_leased(root, bots[0], archive_path, checked)


def apply_leased(root, bot, archive_path, checked):
    core, _ = installed_profile()
    from src.host.transfer_service import TransferService
    class Job:
        total_files = 0
        processed_files = 0
        manifest = None
        def __setattr__(self, name, value):
            object.__setattr__(self, name, value)
            if name == "progress": emit({"progress": value, "processedFiles": self.processed_files, "totalFiles": self.total_files})
    service = TransferService(bot.directory, root / "host/transfers" / bot.bot_id, core)
    # Both official Dashboard overwrites and new-instance imports use the same
    # bounded preflight, Core transaction and verification-before-commit path.
    emit(verified_host_import(bot, root / "host", service, archive_path,
                             set(checked["manifest"]["included"]), Job(), expected_hash=checked["sha256"]))


if __name__ == "__main__":
    os.umask(0o077)
    action = sys.argv[1]
    if action == "inspect": emit(inspect(sys.argv[2]))
    elif action == "init": initialize(Path(sys.argv[2]))
    elif action == "apply": apply(Path(sys.argv[2]), sys.argv[3], sys.argv[4])
    elif action == "database": emit(database(Path(sys.argv[2])))
    elif action == "verify-program": verify_program(Path(sys.argv[2]), [(sys.argv[3], sys.argv[4]), (sys.argv[5], sys.argv[6])])
    else: raise ValueError("Unsupported OneKey import action")
