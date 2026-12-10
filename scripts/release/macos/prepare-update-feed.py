"""Prepare a local official Squirrel static feed; never uploads or publishes it."""
import argparse
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import plistlib
import re
import stat
import struct
import subprocess
import sys
import tempfile
from urllib.parse import urlsplit
import zipfile


def https_asset(value):
    url = urlsplit(value)
    if url.scheme != "https" or not url.hostname or url.username or url.password or url.query or url.fragment:
        raise ValueError("Use a permanent, credential-free HTTPS ZIP URL")
    return value


def sha256(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest() if hasattr(hashlib, "file_digest") else digest_stream(stream)


def digest_stream(stream):
    digest = hashlib.sha256()
    for block in iter(lambda: stream.read(1024 * 1024), b""):
        digest.update(block)
    return digest.hexdigest()


def checked_zip(archive, app_name):
    """Confine native extraction, including intermediate symlinks and '..'."""
    names, links = {}, {}
    with zipfile.ZipFile(archive) as source:
        for entry in source.infolist():
            name = entry.filename.rstrip("/")
            path = PurePosixPath(name)
            if (not name or path.is_absolute() or "\\" in name or ":" in name or ".." in path.parts
                    or str(path) != name or name in names):
                raise ValueError("Unsafe or duplicate ZIP entry")
            metadata = path.parts[0] == "__MACOSX"
            if path.parts[0] != app_name and not metadata:
                raise ValueError("ZIP must contain only the selected App and AppleDouble metadata")
            if metadata and len(path.parts) > 1 and path.parts[1] != app_name:
                raise ValueError("AppleDouble metadata belongs to a different App")
            kind = stat.S_IFMT(entry.external_attr >> 16)
            if kind not in (stat.S_IFREG, stat.S_IFDIR, stat.S_IFLNK) or entry.external_attr >> 16 & 0o6000:
                raise ValueError("Unsupported ZIP node type or privileged mode")
            if metadata and (kind == stat.S_IFLNK or (kind == stat.S_IFREG and not path.name.startswith("._"))):
                raise ValueError("Unsupported AppleDouble entry")
            extra = entry.extra
            while extra:
                if len(extra) < 4:
                    raise ValueError("Truncated ZIP extension")
                tag, size = struct.unpack("<HH", extra[:4])
                # Size, timestamps and UID/GID only; no alternate paths/links.
                if tag not in (0x0001, 0x5455, 0x5855, 0x7875) or len(extra) < size + 4:
                    raise ValueError("Unsupported ZIP extension requires review")
                extra = extra[size + 4:]
            if kind == stat.S_IFLNK:
                if entry.file_size > 4096:
                    raise ValueError("Oversized ZIP link")
                target = source.read(entry).decode("utf8")
                if not target or target.startswith("/") or "\\" in target or ":" in target or "\0" in target:
                    raise ValueError("Unsafe ZIP link")
                links[name] = target
            names[name] = kind
        if names.get(app_name) != stat.S_IFDIR:
            raise ValueError("ZIP App root is missing")
        for name in names:
            if any(str(parent) in links for parent in PurePosixPath(name).parents):
                raise ValueError("ZIP entry is nested beneath a symlink")
        for name, target in links.items():
            pending = list(PurePosixPath(name).parent.parts) + target.split("/")
            resolved, hops = [], 0
            while pending:
                part = pending.pop(0)
                if part in ("", "."):
                    continue
                if part == "..":
                    if len(resolved) <= 1:
                        raise ValueError("ZIP link escapes App")
                    resolved.pop()
                    continue
                resolved.append(part)
                if resolved[0] != app_name:
                    raise ValueError("ZIP link escapes App")
                link = links.get("/".join(resolved))
                if link is not None:
                    hops += 1
                    if hops > 40:
                        raise ValueError("ZIP link cycle")
                    resolved.pop()
                    pending = link.split("/") + pending
            if "/".join(resolved) not in names:
                raise ValueError("ZIP link target is missing")
        if source.testzip() is not None:
            raise ValueError("ZIP CRC check failed")


def inventory(app):
    rows = {".": ("directory", stat.S_IMODE(app.lstat().st_mode))}
    for directory, dirs, files in os.walk(app, followlinks=False):
        for name in dirs + files:
            path = Path(directory) / name
            mode = path.lstat().st_mode
            key = path.relative_to(app).as_posix()
            if path.is_symlink():
                rows[key] = ("link", stat.S_IMODE(mode), os.readlink(path))
            elif path.is_file():
                rows[key] = ("file", stat.S_IMODE(mode), sha256(path))
            elif path.is_dir():
                rows[key] = ("directory", stat.S_IMODE(mode))
            else:
                raise ValueError("App contains an unsupported node")
    return rows


def audit_app(app, team):
    with tempfile.TemporaryDirectory(prefix="OneKey-feed-gate-") as temporary:
        report = Path(temporary) / "gate.json"
        result = subprocess.run([sys.executable, "-B", str(Path(__file__).with_name("audit-distribution.py")),
                                 "--app", str(app), "--team-id", team, "--output", str(report)], capture_output=True, text=True)
        if not report.exists():
            raise ValueError("Distribution gate failed without a readable report")
        gate = json.loads(report.read_text())
        if result.returncode or gate.get("status") != "passed":
            failed = [row["check"] for row in gate.get("checks", []) if not row["passed"]]
            raise ValueError("Distribution gate BLOCKED: " + ", ".join(failed))


def prepare(app, archive, team, asset_url, output, notes=""):
    app, archive, output = app.resolve(), archive.resolve(), output.absolute()
    if output.exists() or output.is_symlink():
        raise ValueError("Refusing to overwrite an existing feed")
    if app == output.resolve() or app in output.resolve().parents:
        raise ValueError("Feed output must remain outside the signed App")
    https_asset(asset_url)
    if not re.fullmatch(r"[A-Z0-9]{10}", team):
        raise ValueError("Expected publisher Team ID is required")
    audit_app(app, team)
    original = inventory(app)
    digest = sha256(archive)
    with tempfile.TemporaryDirectory(prefix="OneKey-feed-check-", dir="/private/var/tmp") as temporary:
        root = Path(temporary)
        # Native extraction only sees a private checked snapshot, never a ZIP
        # being replaced concurrently by another packaging process.
        pinned = root / "package.zip"
        with archive.open("rb") as source, pinned.open("xb") as target:
            for block in iter(lambda: source.read(1024 * 1024), b""):
                target.write(block)
        if sha256(pinned) != digest:
            raise ValueError("ZIP changed during validation")
        checked_zip(pinned, app.name)
        extracted = root / "unpacked"
        subprocess.run(["/usr/bin/ditto", "-x", "-k", str(pinned), str(extracted)], check=True, capture_output=True)
        copied = extracted / app.name
        if inventory(copied) != original or inventory(app) != original:
            raise ValueError("ZIP does not match the selected App bytes, links and modes, or App changed")
        audit_app(copied, team)
        # The feed describes the private, validated ZIP copy even if a
        # contributor starts another App build after the source-tree check.
        version = plistlib.loads((copied / "Contents/Info.plist").read_bytes())["CFBundleVersion"]
        size = pinned.stat().st_size
    feed = {"currentRelease": version, "releases": [{"version": version, "updateTo": {
        "version": version, "name": version, "url": asset_url, "sha256": digest, "size": size, "notes": notes,
    }}]}
    body = (json.dumps(feed, ensure_ascii=False, indent=2) + "\n").encode("utf8")
    if len(body) > 1_048_576:
        raise ValueError("Feed exceeds the native adapter metadata limit")
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(prefix=".onekey-feed-", dir=output.parent, delete=False) as staged:
        staging = Path(staged.name)
    try:
        staging.write_bytes(body)
        os.link(staging, output)  # Atomic publication of local bytes, no overwrite.
    finally:
        staging.unlink(missing_ok=True)
    return {"status": "PASS", "version": version, "zipBytes": size, "zipSha256": digest,
            "scope": "local official Squirrel JSON only; not hosted, published or an end-to-end update test"}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--app", required=True, type=Path)
    parser.add_argument("--zip", required=True, type=Path)
    parser.add_argument("--team-id", required=True)
    parser.add_argument("--url", required=True)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--notes-file", type=Path)
    args = parser.parse_args()
    try:
        print(json.dumps(prepare(args.app, args.zip, args.team_id, args.url, args.output,
                                 args.notes_file.read_text() if args.notes_file else "")))
    except (ValueError, OSError, subprocess.SubprocessError, zipfile.BadZipFile) as error:
        print(json.dumps({"status": "BLOCKED", "reason": str(error)}))
        raise SystemExit(2)
