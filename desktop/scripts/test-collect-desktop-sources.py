"""Regression checks for WebRTC staging and opt-in cache reuse."""
import hashlib
import importlib.util
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import MagicMock, patch
import zipfile


spec = importlib.util.spec_from_file_location(
    "collect_desktop_sources", Path(__file__).with_name("collect-desktop-sources.py")
)
collect_sources = importlib.util.module_from_spec(spec)
sys.dont_write_bytecode = True
spec.loader.exec_module(collect_sources)


class StageWebrtcTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.cache = self.root / "cache"
        self.destination = self.root / "staged"
        self.env_file = self.root / "github.env"
        self.directory = "test-platform-release"
        self.archive_name = f"webrtc-{self.directory}.zip"
        self.archive_source = self.root / "source.zip"
        with zipfile.ZipFile(self.archive_source, "w") as archive:
            archive.writestr(f"{self.directory}/webrtc.ninja", "build = ok\n")
            archive.writestr(f"{self.directory}/lib/libwebrtc.a", "fresh-binary")
        self.sha256 = hashlib.sha256(self.archive_source.read_bytes()).hexdigest()
        self.pins_file = self.root / "inputs.json"
        self.pins_file.write_text(
            json.dumps(
                [
                    {
                        "name": self.archive_name,
                        "url": "https://example.test/webrtc.zip",
                        "sha256": self.sha256,
                        "webrtcPlatform": sys.platform,
                    }
                ]
            ),
            encoding="utf-8",
        )
        self.expected_dir = (self.destination / self.sha256 / self.directory).resolve()

    def make_tools(self):
        tools = MagicMock()

        def verified_archive(url, cached_path, digest):
            self.assertEqual(url, "https://example.test/webrtc.zip")
            self.assertEqual(digest, self.sha256)
            cached_path.parent.mkdir(parents=True, exist_ok=True)
            cached_path.write_bytes(self.archive_source.read_bytes())
            return cached_path

        tools.verified_archive.side_effect = verified_archive
        return tools

    def test_reuse_staged_skips_download_on_matching_stamp(self):
        tools = self.make_tools()
        with patch.object(collect_sources, "PINS", self.pins_file), patch.object(
            collect_sources, "CACHE", self.cache
        ):
            collect_sources.stage_webrtc(self.destination, self.env_file, tools, reuse_staged=True)
            self.assertEqual(tools.verified_archive.call_count, 1)
            self.assertFalse((self.cache / self.archive_name).exists())
            self.assertEqual(
                (self.destination / self.sha256 / ".staged-sha256").read_text(encoding="utf-8"),
                self.sha256 + "\n",
            )

            # Second run with reuse_staged=True hits the staged directory without calling verified_archive.
            marker = self.expected_dir / "marker.txt"
            marker.write_text("preserved", encoding="utf-8")
            self.env_file.unlink()
            collect_sources.stage_webrtc(self.destination, self.env_file, tools, reuse_staged=True)
            self.assertEqual(tools.verified_archive.call_count, 1)
            self.assertEqual(marker.read_text(encoding="utf-8"), "preserved")
            self.assertEqual(
                self.env_file.read_text(encoding="utf-8"),
                f"LK_CUSTOM_WEBRTC={self.expected_dir}\n",
            )

    def test_reuse_staged_reextracts_on_mismatched_stamp_or_missing_ninja(self):
        tools = self.make_tools()
        with patch.object(collect_sources, "PINS", self.pins_file), patch.object(
            collect_sources, "CACHE", self.cache
        ):
            collect_sources.stage_webrtc(self.destination, self.env_file, tools, reuse_staged=True)
            self.assertEqual(tools.verified_archive.call_count, 1)

            # Corrupt stamp -> must replace target_root and re-extract.
            stale = self.expected_dir / "stale.txt"
            stale.write_text("old", encoding="utf-8")
            (self.destination / self.sha256 / ".staged-sha256").write_text("0" * 64 + "\n", encoding="utf-8")
            collect_sources.stage_webrtc(self.destination, self.env_file, tools, reuse_staged=True)
            self.assertEqual(tools.verified_archive.call_count, 2)
            self.assertFalse(stale.exists())
            self.assertEqual(
                (self.destination / self.sha256 / ".staged-sha256").read_text(encoding="utf-8"),
                self.sha256 + "\n",
            )

            # Remove webrtc.ninja -> must re-extract even if stamp matches.
            (self.expected_dir / "webrtc.ninja").unlink()
            collect_sources.stage_webrtc(self.destination, self.env_file, tools, reuse_staged=True)
            self.assertEqual(tools.verified_archive.call_count, 3)
            self.assertTrue((self.expected_dir / "webrtc.ninja").is_file())

    def test_default_release_mode_ignores_existing_stamp_and_preserves_cache_zip(self):
        tools = self.make_tools()
        with patch.object(collect_sources, "PINS", self.pins_file), patch.object(
            collect_sources, "CACHE", self.cache
        ):
            collect_sources.stage_webrtc(self.destination, self.env_file, tools)
            self.assertEqual(tools.verified_archive.call_count, 1)
            self.assertTrue((self.cache / self.archive_name).is_file())

            # Mutate extracted content while keeping valid stamp + webrtc.ninja:
            # default reuse_staged=False must still download/verify and re-extract fresh.
            (self.expected_dir / "lib/libwebrtc.a").write_text("tampered", encoding="utf-8")
            self.env_file.unlink()
            collect_sources.stage_webrtc(self.destination, self.env_file, tools)
            self.assertEqual(tools.verified_archive.call_count, 2)
            self.assertEqual((self.expected_dir / "lib/libwebrtc.a").read_text(encoding="utf-8"), "fresh-binary")
            self.assertTrue((self.cache / self.archive_name).is_file())
            self.assertEqual(
                self.env_file.read_text(encoding="utf-8"),
                f"LK_CUSTOM_WEBRTC={self.expected_dir}\n",
            )

    def test_cli_parses_reuse_staged_flag(self):
        with patch.object(collect_sources, "stage_webrtc") as stage_mock:
            collect_sources.main(["stage-webrtc", str(self.destination), str(self.env_file)])
            stage_mock.assert_called_once()
            _, kwargs = stage_mock.call_args
            self.assertFalse(kwargs["reuse_staged"])

            stage_mock.reset_mock()
            collect_sources.main(
                ["stage-webrtc", "--reuse-staged", str(self.destination), str(self.env_file)]
            )
            stage_mock.assert_called_once()
            _, kwargs = stage_mock.call_args
            self.assertTrue(kwargs["reuse_staged"])


if __name__ == "__main__":
    unittest.main()
