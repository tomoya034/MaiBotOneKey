"""Producer unit tests; mocked trust gate is never a signing acceptance claim."""
import importlib.util
import json
import os
from pathlib import Path
import plistlib
import stat
import struct
import sys
import tempfile
import unittest
from unittest import mock
import zipfile
import zlib

spec = importlib.util.spec_from_file_location("mac_feed", Path(__file__).parents[1] / "release/macos/prepare-update-feed.py")
feed = importlib.util.module_from_spec(spec)
spec.loader.exec_module(feed)


class FeedTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="TEST-update-feed-")
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.app = self.root / "TEST Feed.app"
        (self.app / "Contents").mkdir(parents=True)
        (self.app / "Contents/Info.plist").write_bytes(plistlib.dumps({"CFBundleVersion": "0.1.96"}))
        (self.app / "Contents/payload").write_bytes(b"synthetic test payload")
        (self.app / "Contents/payload").chmod(0o644)
        self.archive = self.root / "App.zip"
        self.output = self.root / "RELEASES.json"

    def archive_app(self, extra=None):
        with zipfile.ZipFile(self.archive, "w", zipfile.ZIP_DEFLATED) as archive:
            for path in [self.app, *self.app.rglob("*")]:
                name = str(path.relative_to(self.root))
                if path.is_symlink():
                    info = zipfile.ZipInfo(name); info.external_attr = (stat.S_IFLNK | 0o777) << 16
                    archive.writestr(info, os.readlink(path))
                else:
                    archive.write(path, name)
            if extra:
                extra(archive)

    def link(self, archive, name, target):
        info = zipfile.ZipInfo(self.app.name + "/Contents/" + name)
        info.external_attr = (stat.S_IFLNK | 0o777) << 16
        archive.writestr(info, target)

    def prepare(self, **kwargs):
        return feed.prepare(self.app, self.archive, "A1B2C3D4E5", "https://publisher.example.invalid/App.zip", self.output, **kwargs)

    def test_real_zip_crc_and_confined_links(self):
        self.archive_app(lambda archive: self.link(archive, "link", "payload"))
        feed.checked_zip(self.archive, self.app.name)

    def test_escaping_intermediate_symlink_and_cycle_refused(self):
        for target in ["../../escape", "/private/escape", "link"]:
            self.archive_app(lambda archive: self.link(archive, "link", target))
            with self.assertRaises(ValueError):
                feed.checked_zip(self.archive, self.app.name)

    def test_symlink_dotdot_is_resolved_with_actual_intermediate_target(self):
        self.archive_app(lambda archive: (self.link(archive, "up", ".."), self.link(archive, "link", "up/../outside")))
        with self.assertRaisesRegex(ValueError, "escapes"):
            feed.checked_zip(self.archive, self.app.name)

    def test_traversal_extra_roots_and_duplicate_paths_refused(self):
        for name in ["../escape", "Other.app/file", self.app.name + "/../escape", self.app.name + "/Contents/payload"]:
            self.archive_app(lambda archive: archive.writestr(name, "unexpected"))
            with self.assertRaises(ValueError):
                feed.checked_zip(self.archive, self.app.name)

    def test_unknown_path_bearing_zip_extensions_refused(self):
        def extra(archive):
            info = zipfile.ZipInfo(self.app.name + "/Contents/extra"); info.external_attr = (stat.S_IFREG | 0o644) << 16
            # A valid extension reaches our policy on Python3.9 and3.13;
            # malformed Unicode extras are rejected earlier by newer zipfile.
            payload = b"\x01" + struct.pack("<I", zlib.crc32(info.filename.encode("utf8"))) + info.filename.encode("utf8")
            info.extra = struct.pack("<HH", 0x7075, len(payload)) + payload
            archive.writestr(info, "extra")
        self.archive_app(extra)
        with self.assertRaisesRegex(ValueError, "extension"):
            feed.checked_zip(self.archive, self.app.name)

    def test_failed_trust_gate_never_creates_feed(self):
        self.archive_app()
        with mock.patch.object(feed, "audit_app", side_effect=ValueError("BLOCKED unsigned fixture")):
            with self.assertRaisesRegex(ValueError, "BLOCKED"):
                self.prepare()
        self.assertFalse(self.output.exists())

    def test_no_overwrite_or_write_inside_app(self):
        self.output.write_text("existing")
        with self.assertRaisesRegex(ValueError, "overwrite"):
            self.prepare()
        self.assertEqual(self.output.read_text(), "existing")
        with self.assertRaisesRegex(ValueError, "outside"):
            feed.prepare(self.app, self.archive, "A1B2C3D4E5", "https://publisher.example.invalid/App.zip", self.app / "feed.json")

    def test_https_assets_do_not_embed_credentials_or_temporary_queries(self):
        for url in ["http://publisher.example.invalid/App.zip", "https://token:secret@publisher.example.invalid/App.zip",
                    "https://publisher.example.invalid/App.zip?token=temporary", "file:///tmp/App.zip"]:
            with self.assertRaises(ValueError):
                feed.https_asset(url)

    @unittest.skipUnless(sys.platform == "darwin", "Native ditto extraction requires macOS")
    def test_official_feed_from_matching_synthetic_zip_with_trust_gate_mocked(self):
        self.archive_app()
        with mock.patch.object(feed, "audit_app") as gate:
            result = self.prepare(notes="Synthetic release notes")
        self.assertEqual(gate.call_count, 2)
        body = json.loads(self.output.read_text()); update = body["releases"][0]["updateTo"]
        self.assertEqual(body["currentRelease"], "0.1.96")
        self.assertEqual(update["sha256"], feed.sha256(self.archive))
        self.assertEqual(update["size"], self.archive.stat().st_size)
        self.assertEqual(result["status"], "PASS")

    @unittest.skipUnless(sys.platform == "darwin", "Native ditto extraction requires macOS")
    def test_old_zip_and_different_modes_refused(self):
        self.archive_app(); (self.app / "Contents/payload").write_bytes(b"newer build")
        with mock.patch.object(feed, "audit_app"):
            with self.assertRaisesRegex(ValueError, "does not match"):
                self.prepare()
        self.assertFalse(self.output.exists())
        self.archive_app()
        (self.app / "Contents/payload").chmod(0o600)
        with mock.patch.object(feed, "audit_app"):
            with self.assertRaisesRegex(ValueError, "does not match"):
                self.prepare()
        self.assertFalse(self.output.exists())

    @unittest.skipUnless(sys.platform == "darwin", "Native ditto extraction requires macOS")
    def test_publish_race_never_replaces_competing_feed(self):
        self.archive_app()
        original_link = os.link
        def competitor(source, target):
            self.output.write_text("other publisher candidate")
            original_link(source, target)
        with mock.patch.object(feed, "audit_app"), mock.patch.object(feed.os, "link", side_effect=competitor):
            with self.assertRaises(FileExistsError):
                self.prepare()
        self.assertEqual(self.output.read_text(), "other publisher candidate")

    @unittest.skipUnless(sys.platform == "darwin", "Native ditto extraction requires macOS")
    def test_feed_body_stays_within_actual_consumer_limit(self):
        self.archive_app()
        with mock.patch.object(feed, "audit_app"):
            with self.assertRaisesRegex(ValueError, "metadata limit"):
                self.prepare(notes="x" * 1_048_576)
        self.assertFalse(self.output.exists())

    @unittest.skipUnless(sys.platform == "darwin", "Native ditto extraction requires macOS")
    def test_zip_mutation_during_snapshot_refused(self):
        self.archive_app()
        original = feed.sha256
        def changing(path):
            digest = original(path)
            if path.resolve() == self.archive.resolve():
                self.archive.write_bytes(b"concurrent packaging replacement")
            return digest
        with mock.patch.object(feed, "audit_app"), mock.patch.object(feed, "sha256", side_effect=changing):
            with self.assertRaisesRegex(ValueError, "ZIP changed"):
                self.prepare()
        self.assertFalse(self.output.exists())

    @unittest.skipUnless(sys.platform == "darwin", "Native ditto extraction requires macOS")
    def test_source_app_mutation_after_inventory_refused(self):
        self.archive_app()
        original = feed.inventory
        captured = False
        def changing(path):
            nonlocal captured
            rows = original(path)
            if path.resolve() == self.app.resolve() and not captured:
                captured = True
                (self.app / "Contents/payload").write_bytes(b"concurrent App build")
            return rows
        with mock.patch.object(feed, "audit_app"), mock.patch.object(feed, "inventory", side_effect=changing):
            with self.assertRaisesRegex(ValueError, "does not match"):
                self.prepare()
        self.assertFalse(self.output.exists())


if __name__ == "__main__":
    unittest.main()
