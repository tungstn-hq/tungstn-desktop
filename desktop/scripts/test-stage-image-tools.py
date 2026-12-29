"""Regression checks for Exiv2 archive caching and Windows runtime selection."""
import hashlib
import http.client
import importlib.util
import io
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
import urllib.error
from unittest.mock import patch


spec = importlib.util.spec_from_file_location("stage_image_tools", Path(__file__).with_name("stage-image-tools.py"))
stage = importlib.util.module_from_spec(spec)
spec.loader.exec_module(stage)


class ArchiveCacheTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.cache = Path(self.temporary.name) / "archive.tar.gz"
        self.contents = b"complete verified archive"
        self.digest = hashlib.sha256(self.contents).hexdigest()
        self.url = "https://example.test/exiv2.tar.gz"

    def download(self, archive=None):
        return stage.verified_archive(self.url, self.cache, self.digest, archive)

    def test_valid_cache_does_not_require_network(self):
        self.cache.write_bytes(self.contents)
        with patch.object(stage.urllib.request, "urlopen") as request:
            self.assertEqual(self.download(), self.cache)
        request.assert_not_called()

    def test_truncated_cache_is_replaced_with_verified_download(self):
        self.cache.write_bytes(self.contents[:4])
        with patch.object(stage.urllib.request, "urlopen", return_value=io.BytesIO(self.contents)):
            self.assertEqual(self.download(), self.cache)
        self.assertEqual(self.cache.read_bytes(), self.contents)
        self.assertEqual(list(self.cache.parent.iterdir()), [self.cache])

    def test_interrupted_download_does_not_poison_next_attempt(self):
        class InterruptedResponse(io.BytesIO):
            def read(self, size=-1):
                if self.tell():
                    raise OSError("connection interrupted")
                return super().read(4)

        with patch.object(
            stage.urllib.request,
            "urlopen",
            side_effect=lambda *_args, **_kwargs: InterruptedResponse(self.contents),
        ) as request, patch.object(stage.time, "sleep") as sleep:
            with self.assertRaisesRegex(OSError, "connection interrupted"):
                self.download()
        self.assertEqual(request.call_count, stage.DOWNLOAD_ATTEMPTS)
        self.assertEqual(sleep.call_count, stage.DOWNLOAD_ATTEMPTS - 1)
        self.assertEqual(list(self.cache.parent.iterdir()), [])
        with patch.object(stage.urllib.request, "urlopen", return_value=io.BytesIO(self.contents)):
            self.assertEqual(self.download(), self.cache)
        self.assertEqual(self.cache.read_bytes(), self.contents)

    def test_transient_connection_refused_retries_and_succeeds(self):
        refused = urllib.error.URLError(
            ConnectionRefusedError(10061, "No connection could be made because the target machine actively refused it")
        )
        with patch.object(
            stage.urllib.request,
            "urlopen",
            side_effect=[refused, refused, io.BytesIO(self.contents)],
        ) as request, patch.object(stage.time, "sleep") as sleep:
            self.assertEqual(self.download(), self.cache)
        self.assertEqual(request.call_count, 3)
        self.assertEqual(
            [call.args[0] for call in sleep.call_args_list],
            [stage.DOWNLOAD_BACKOFF_SECONDS, stage.DOWNLOAD_BACKOFF_SECONDS * 2],
        )
        self.assertEqual(self.cache.read_bytes(), self.contents)
        self.assertEqual(list(self.cache.parent.iterdir()), [self.cache])

    def test_retryable_http_errors_retry_with_retry_after_and_succeed(self):
        unavailable = urllib.error.HTTPError(
            self.url, 503, "Service Unavailable", {"Retry-After": "7"}, None
        )
        rate_limited = urllib.error.HTTPError(
            self.url, 429, "Too Many Requests", {"retry-after": "9999"}, None
        )
        date_retry_after = urllib.error.HTTPError(
            self.url, 503, "Service Unavailable", {"Retry-After": "Wed, 21 Oct 2015 07:28:00 GMT"}, None
        )
        incomplete = http.client.IncompleteRead(b"partial")
        with patch.object(
            stage.urllib.request,
            "urlopen",
            side_effect=[unavailable, rate_limited, date_retry_after, incomplete, io.BytesIO(self.contents)],
        ) as request, patch.object(stage.time, "sleep") as sleep:
            self.assertEqual(self.download(), self.cache)
        self.assertEqual(request.call_count, 5)
        self.assertEqual(
            [call.args[0] for call in sleep.call_args_list],
            [
                7.0,
                stage.MAX_RETRY_DELAY_SECONDS,
                stage.DOWNLOAD_BACKOFF_SECONDS * 4,
                stage.DOWNLOAD_BACKOFF_SECONDS * 8,
            ],
        )
        self.assertEqual(self.cache.read_bytes(), self.contents)
        self.assertEqual(list(self.cache.parent.iterdir()), [self.cache])

    def test_mid_stream_interruption_recovers_without_partial_data(self):
        class InterruptedResponse(io.BytesIO):
            def read(self, size=-1):
                if self.tell():
                    raise OSError("connection reset by peer")
                return super().read(4)

        with patch.object(
            stage.urllib.request,
            "urlopen",
            side_effect=[InterruptedResponse(b"bad!" + self.contents), io.BytesIO(self.contents)],
        ) as request, patch.object(stage.time, "sleep") as sleep:
            self.assertEqual(self.download(), self.cache)
        self.assertEqual(request.call_count, 2)
        sleep.assert_called_once_with(stage.DOWNLOAD_BACKOFF_SECONDS)
        self.assertEqual(self.cache.read_bytes(), self.contents)
        self.assertEqual(list(self.cache.parent.iterdir()), [self.cache])

    def test_non_retryable_http_error_fails_immediately(self):
        not_found = urllib.error.HTTPError(self.url, 404, "Not Found", {}, None)
        with patch.object(stage.urllib.request, "urlopen", side_effect=not_found) as request, \
                patch.object(stage.time, "sleep") as sleep:
            with self.assertRaises(urllib.error.HTTPError) as raised:
                self.download()
        self.assertEqual(raised.exception.code, 404)
        request.assert_called_once()
        sleep.assert_not_called()
        self.assertEqual(list(self.cache.parent.iterdir()), [])

    def test_exhausted_transient_retries_raise_and_clean_cache_directory(self):
        refused = urllib.error.URLError(ConnectionRefusedError(10061, "actively refused"))
        with patch.object(stage.urllib.request, "urlopen", side_effect=refused) as request, \
                patch.object(stage.time, "sleep") as sleep:
            with self.assertRaises(urllib.error.URLError):
                self.download()
        self.assertEqual(request.call_count, stage.DOWNLOAD_ATTEMPTS)
        self.assertEqual(sleep.call_count, stage.DOWNLOAD_ATTEMPTS - 1)
        self.assertEqual(list(self.cache.parent.iterdir()), [])

    def test_short_read_against_content_length_retries_and_succeeds(self):
        class ResponseWithHeaders(io.BytesIO):
            def __init__(self, body, headers):
                super().__init__(body)
                self.headers = headers

        truncated = ResponseWithHeaders(
            self.contents[:4],
            {"Content-Length": str(len(self.contents))},
        )
        complete = ResponseWithHeaders(
            self.contents,
            {"Content-Length": str(len(self.contents))},
        )
        with patch.object(
            stage.urllib.request,
            "urlopen",
            side_effect=[truncated, complete],
        ) as request, patch.object(stage.time, "sleep") as sleep:
            self.assertEqual(self.download(), self.cache)
        self.assertEqual(request.call_count, 2)
        sleep.assert_called_once_with(stage.DOWNLOAD_BACKOFF_SECONDS)
        self.assertEqual(self.cache.read_bytes(), self.contents)
        self.assertEqual(list(self.cache.parent.iterdir()), [self.cache])

    def test_download_with_wrong_checksum_is_not_cached(self):
        with patch.object(stage.urllib.request, "urlopen", return_value=io.BytesIO(b"wrong archive")) as request, \
                patch.object(stage.time, "sleep") as sleep:
            with self.assertRaisesRegex(SystemExit, r"checksum mismatch.*13 bytes"):
                self.download()
        request.assert_called_once()
        sleep.assert_not_called()
        self.assertEqual(list(self.cache.parent.iterdir()), [])

    def test_explicit_archive_is_verified_without_network_or_replacement(self):
        supplied = self.cache.parent / "supplied.tar.gz"
        with patch.object(stage.urllib.request, "urlopen") as request:
            for contents in [None, b"partial", self.contents]:
                if contents is not None:
                    supplied.write_bytes(contents)
                if contents == self.contents:
                    self.assertEqual(self.download(supplied), supplied)
                else:
                    with self.assertRaisesRegex(SystemExit, "missing or has a checksum mismatch"):
                        self.download(supplied)
                if contents is not None:
                    self.assertEqual(supplied.read_bytes(), contents)
        request.assert_not_called()
        self.assertFalse(self.cache.exists())


class WindowsRuntimeTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.destination = self.root / "staged" / "bin"
        self.destination.mkdir(parents=True)
        (self.destination / "exiv2.exe").write_bytes(b"executable")
        (self.destination / "exiv2.dll").write_bytes(b"engine")

    def runtime(self, version, content, extra=False):
        crt = self.root / version / "x64" / "Microsoft.VC143.CRT"
        crt.mkdir(parents=True)
        for name in ("msvcp140.dll", "vcruntime140.dll", "vcruntime140_1.dll"):
            (crt / name).write_bytes(content)
        if extra:
            (crt / "msvcp140_atomic_wait.dll").write_bytes(content)
        return crt

    def smoke(self, executable):
        self.assertEqual(executable, self.destination / "exiv2.exe")
        crt = executable.parent / "msvcp140.dll"
        if crt.exists() and crt.read_bytes() == b"incompatible":
            raise subprocess.CalledProcessError(0xC0000005, [str(executable), "-V"])
        self.assertFalse((executable.parent / "msvcp140_atomic_wait.dll").exists())
        self.assertEqual((executable.parent / "exiv2.dll").read_bytes(), b"engine")

    def manifest(self):
        return json.loads((self.destination.parent / "msvc-runtime.json").read_text())

    def test_rejects_crashing_runtime_and_tries_next_bundle(self):
        old = self.runtime("14.29", b"incompatible", extra=True)
        new = self.runtime("14.44", b"compatible")
        with patch.object(stage, "windows_crt_directories", return_value=[old, new]), \
                patch.object(stage, "smoke", side_effect=self.smoke) as smoke:
            stage.stage_windows_crt(self.destination)
        self.assertEqual(smoke.call_count, 2)
        manifest = self.manifest()
        self.assertEqual(manifest["source"], "visual-studio")
        self.assertEqual(manifest["toolset"], "14.44")
        self.assertEqual(manifest["files"]["msvcp140.dll"], hashlib.sha256(b"compatible").hexdigest())

    def test_development_uses_system_runtime_after_removing_bad_dlls(self):
        old = self.runtime("14.29", b"incompatible", extra=True)
        with patch.object(stage, "windows_crt_directories", return_value=[old]), \
                patch.object(stage, "smoke", side_effect=self.smoke) as smoke:
            stage.stage_windows_crt(self.destination, allow_system=True)
        self.assertEqual(smoke.call_count, 2)
        self.assertEqual(self.manifest(), {"source": "system", "files": {}})
        self.assertEqual([dll.name for dll in self.destination.glob("*.dll")], ["exiv2.dll"])

    def test_release_requires_working_bundled_runtime(self):
        old = self.runtime("14.29", b"incompatible", extra=True)
        with patch.object(stage, "windows_crt_directories", return_value=[old]), \
                patch.object(stage, "smoke", side_effect=self.smoke) as smoke:
            with self.assertRaisesRegex(SystemExit, "VCToolsRedistDir"):
                stage.stage_windows_crt(self.destination)
        self.assertEqual(smoke.call_count, 1)
        self.assertFalse((self.destination.parent / "msvc-runtime.json").exists())

    def test_development_still_rejects_broken_system_runtime(self):
        with patch.object(stage, "windows_crt_directories", return_value=[]), \
                patch.object(stage, "smoke", side_effect=OSError("missing runtime")):
            with self.assertRaisesRegex(SystemExit, "Installed Visual C\\+\\+ runtime: missing runtime"):
                stage.stage_windows_crt(self.destination, allow_system=True)
        self.assertFalse((self.destination.parent / "msvc-runtime.json").exists())


if __name__ == "__main__":
    unittest.main()
