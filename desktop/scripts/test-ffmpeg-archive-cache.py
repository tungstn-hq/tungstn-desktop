"""Regression checks for FFmpeg source archive caching across version upgrades."""
import hashlib
import http.client
import importlib.util
import io
from pathlib import Path
import tempfile
import unittest
import urllib.error
from unittest.mock import patch


def load_module(name, filename):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(filename))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


macos_ffmpeg = load_module("build_macos_ffmpeg", "build-macos-ffmpeg.py")
linux_ffmpeg = load_module("build_linux_ffmpeg", "build-linux-ffmpeg.py")


class FfmpegArchiveCacheTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.contents = b"verified ffmpeg 8.1.4 source archive"
        self.digest = hashlib.sha256(self.contents).hexdigest()
        self.url = "https://example.test/ffmpeg-8.1.4.tar.xz"

    def test_valid_cached_archive_skips_network_for_both_scripts(self):
        for label, module in [("macos", macos_ffmpeg), ("linux", linux_ffmpeg)]:
            with self.subTest(script=label):
                archive = self.root / f"{label}-valid.tar.xz"
                archive.write_bytes(self.contents)
                with patch.object(module.urllib.request, "urlopen") as request:
                    module.fetch_verified_archive(self.url, archive, self.digest)
                request.assert_not_called()
                self.assertEqual(archive.read_bytes(), self.contents)

    def test_stale_cached_archive_is_replaced_with_verified_download(self):
        for label, module in [("macos", macos_ffmpeg), ("linux", linux_ffmpeg)]:
            with self.subTest(script=label):
                archive = self.root / f"{label}-stale.tar.xz"
                archive.write_bytes(b"stale ffmpeg 8.1.2 archive")
                with patch.object(module.urllib.request, "urlopen", return_value=io.BytesIO(self.contents)) as request:
                    module.fetch_verified_archive(self.url, archive, self.digest)
                request.assert_called_once()
                self.assertEqual(archive.read_bytes(), self.contents)
                self.assertFalse(archive.with_suffix(archive.suffix + ".download").exists())

    def test_macos_stale_archive_can_be_refreshed_from_supplied_path(self):
        archive = self.root / "macos-supplied.tar.xz"
        supplied = self.root / "supplied-8.1.4.tar.xz"
        archive.write_bytes(b"stale ffmpeg 8.1.2 archive")
        supplied.write_bytes(self.contents)
        with patch.object(macos_ffmpeg.urllib.request, "urlopen") as request:
            macos_ffmpeg.fetch_verified_archive(self.url, archive, self.digest, str(supplied))
        request.assert_not_called()
        self.assertEqual(archive.read_bytes(), self.contents)

    def test_wrong_downloaded_checksum_raises_and_cleans_temporary_file(self):
        for label, module in [("macos", macos_ffmpeg), ("linux", linux_ffmpeg)]:
            with self.subTest(script=label):
                archive = self.root / f"{label}-bad.tar.xz"
                archive.write_bytes(b"stale archive")
                with patch.object(module.urllib.request, "urlopen", return_value=io.BytesIO(b"corrupted download")) as request, \
                        patch.object(module.time, "sleep") as sleep:
                    with self.assertRaisesRegex(RuntimeError, "checksum mismatch"):
                        module.fetch_verified_archive(self.url, archive, self.digest)
                request.assert_called_once()
                sleep.assert_not_called()
                self.assertFalse(archive.with_suffix(archive.suffix + ".download").exists())
                self.assertEqual(archive.read_bytes(), b"stale archive")

    def test_transient_errors_retry_and_recover_for_both_scripts(self):
        class InterruptedResponse(io.BytesIO):
            def read(self, size=-1):
                if self.tell():
                    raise OSError("connection reset")
                return super().read(4)

        for label, module in [("macos", macos_ffmpeg), ("linux", linux_ffmpeg)]:
            with self.subTest(script=label):
                archive = self.root / f"{label}-retry.tar.xz"
                refused = urllib.error.URLError(ConnectionRefusedError(10061, "actively refused"))
                unavailable = urllib.error.HTTPError(
                    self.url, 503, "Service Unavailable", {"Retry-After": "3"}, None
                )
                incomplete = http.client.IncompleteRead(b"partial")
                with patch.object(
                    module.urllib.request,
                    "urlopen",
                    side_effect=[refused, unavailable, InterruptedResponse(self.contents), incomplete, io.BytesIO(self.contents)],
                ) as request, patch.object(module.time, "sleep") as sleep:
                    module.fetch_verified_archive(self.url, archive, self.digest)
                self.assertEqual(request.call_count, 5)
                self.assertEqual(
                    [call.args[0] for call in sleep.call_args_list],
                    [
                        module.DOWNLOAD_BACKOFF_SECONDS,
                        3.0,
                        module.DOWNLOAD_BACKOFF_SECONDS * 4,
                        module.DOWNLOAD_BACKOFF_SECONDS * 8,
                    ],
                )
                self.assertEqual(archive.read_bytes(), self.contents)
                self.assertFalse(archive.with_suffix(archive.suffix + ".download").exists())

    def test_non_retryable_http_error_fails_fast_and_cleans_temporary_file(self):
        for label, module in [("macos", macos_ffmpeg), ("linux", linux_ffmpeg)]:
            with self.subTest(script=label):
                archive = self.root / f"{label}-404.tar.xz"
                not_found = urllib.error.HTTPError(self.url, 404, "Not Found", {}, None)
                with patch.object(module.urllib.request, "urlopen", side_effect=not_found) as request, \
                        patch.object(module.time, "sleep") as sleep:
                    with self.assertRaises(urllib.error.HTTPError) as raised:
                        module.fetch_verified_archive(self.url, archive, self.digest)
                self.assertEqual(raised.exception.code, 404)
                request.assert_called_once()
                sleep.assert_not_called()
                self.assertFalse(archive.exists())
                self.assertFalse(archive.with_suffix(archive.suffix + ".download").exists())

    def test_exhausted_transient_retries_raise_and_clean_temporary_file(self):
        for label, module in [("macos", macos_ffmpeg), ("linux", linux_ffmpeg)]:
            with self.subTest(script=label):
                archive = self.root / f"{label}-exhausted.tar.xz"
                archive.write_bytes(b"stale archive")
                refused = urllib.error.URLError(ConnectionRefusedError(10061, "actively refused"))
                with patch.object(module.urllib.request, "urlopen", side_effect=refused) as request, \
                        patch.object(module.time, "sleep") as sleep:
                    with self.assertRaises(urllib.error.URLError):
                        module.fetch_verified_archive(self.url, archive, self.digest)
                self.assertEqual(request.call_count, module.DOWNLOAD_ATTEMPTS)
                self.assertEqual(sleep.call_count, module.DOWNLOAD_ATTEMPTS - 1)
                self.assertFalse(archive.with_suffix(archive.suffix + ".download").exists())
                self.assertEqual(archive.read_bytes(), b"stale archive")


if __name__ == "__main__":
    unittest.main()
