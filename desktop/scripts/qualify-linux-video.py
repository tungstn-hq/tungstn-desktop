#!/usr/bin/env python3
"""Drive the real isolated decoder and presentation lease loop with a complete keyframe.

Run against the socket/nonce printed by linux-video-harness.cjs. No room, credentials,
screen-capture portal, or diagnostic encoded observer participates in this fixture proof.
"""
import argparse
import array
import fcntl
import json
import os
from pathlib import Path
import secrets
import socket
import subprocess
import tempfile
import time

ROOT = Path(__file__).resolve().parents[2]


def send(channel, value, fds=()):
    rights = [(socket.SOL_SOCKET, socket.SCM_RIGHTS, array.array("i", fds))] if fds else []
    channel.sendmsg([json.dumps(value).encode()], rights)


def receive(channel):
    data, ancillary, flags, _ = channel.recvmsg(16384, socket.CMSG_SPACE(16), socket.MSG_CMSG_CLOEXEC)
    fds = []
    for level, kind, value in ancillary:
        if level == socket.SOL_SOCKET and kind == socket.SCM_RIGHTS:
            rights = array.array("i")
            rights.frombytes(value[:len(value) - len(value) % rights.itemsize])
            fds.extend(rights)
    if flags & (socket.MSG_TRUNC | socket.MSG_CTRUNC) or not data:
        for fd in fds:
            os.close(fd)
        raise RuntimeError("truncated/closed fixture channel")
    try:
        return json.loads(data), fds
    except Exception:
        for fd in fds:
            os.close(fd)
        raise


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--socket", required=True)
    parser.add_argument("--fixture", required=True)
    parser.add_argument("--codec", default="h264")
    parser.add_argument("--backend", default="vaapi", choices=["vaapi", "cuda", "software"])
    parser.add_argument("--device", default="/dev/dri/renderD128")
    parser.add_argument("--frames", type=int, default=10000)
    parser.add_argument("--cpu", action="store_true")
    parser.add_argument("--expect-import-failure", action="store_true", help="require one rejected GPU import and switch the worker to CPU output")
    parser.add_argument("--allow-drops", action="store_true", help="allow bounded presentation drops while still decoding every input")
    parser.add_argument("--sequence", action="store_true", help="demux an elementary fixture with ffprobe (fixture driver only)")
    parser.add_argument("--fps", type=float, default=0, help="pace fixture admission; zero runs the lease stress loop")
    args = parser.parse_args()
    from getpass import getpass
    nonce = list(bytes.fromhex(getpass("Presentation nonce: ")))
    if len(nonce) != 16:
        raise ValueError("invalid presentation nonce")
    decode_nonce = list(secrets.token_bytes(16))
    generation = secrets.randbits(63) or 1
    data = Path(args.fixture).read_bytes()
    packets = [(data, True)]
    if args.sequence:
        if data[:4] == b"DKIF":
            packets, offset = [], 32
            while offset < len(data):
                size = int.from_bytes(data[offset:offset + 4], "little")
                packets.append((data[offset + 12:offset + 12 + size], True))
                offset += 12 + size
        else:
            index = json.loads(subprocess.check_output(["ffprobe", "-v", "error", "-show_packets", "-show_entries", "packet=pos,size,flags", "-of", "json", args.fixture]))
            packets = [(data[int(packet["pos"]):int(packet["pos"]) + int(packet["size"])], "K" in packet["flags"]) for packet in index["packets"]]
        if not packets: raise RuntimeError("fixture contains no packets")
    with tempfile.TemporaryDirectory(prefix="tungstn-qualify-") as directory:
        endpoint = str(Path(directory) / "worker.sock")
        listener = socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET)
        listener.bind(endpoint)
        listener.listen(1)
        listener.settimeout(5)
        worker = subprocess.Popen([str(ROOT / "target/debug/tungstn-video-decode-worker"), "--socket", endpoint], env={}, stdin=subprocess.PIPE)
        try:
            worker.stdin.write(bytes(decode_nonce))
            worker.stdin.close()
            channel, _ = listener.accept()
            channel.settimeout(5)
            presentation = socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET)
            presentation.settimeout(5)
            presentation.connect(args.socket)
            request_id = 0

            def request(operation, fds=()):
                nonlocal request_id
                request_id += 1
                send(channel, {"version": 2, "nonce": decode_nonce, "generation": generation,
                               "request_id": request_id, "operation": operation}, fds)
                return request_id

            def receive_worker():
                while True:
                    response, fds = receive(channel)
                    if response["event"]["kind"] != "diagnostics":
                        return response, fds
                    if fds:
                        raise RuntimeError("unexpected diagnostics handles")

            request({"kind": "configure", "codec": args.codec, "backend": args.backend,
                     "device": args.device, "cpu_output": args.cpu})
            configured, fds = receive_worker()
            if fds or configured["event"]["kind"] != "configured":
                raise RuntimeError(configured)
            started = time.monotonic()
            output_count = hardware_count = gpu_count = released = rejected = dropped = 0
            input_timestamps = {}
            worker_fd_start = len(os.listdir(f"/proc/{worker.pid}/fd"))
            worker_fd_peak = worker_fd_start
            def collect(until):
                nonlocal output_count, hardware_count, gpu_count, released, rejected, dropped, worker_fd_peak
                outputs = []
                while True:
                    response, fds = receive_worker()
                    event = response["event"]
                    if event["kind"] == "output":
                        if input_timestamps.pop(event["input_id"], None) != event["rtp_timestamp"]:
                            raise RuntimeError("incorrect decoded frame timestamp association")
                        outputs.append((event, fds))
                    elif event["kind"] == "dropped":
                        if fds or event["input_id"] not in input_timestamps:
                            raise RuntimeError("invalid presentation drop")
                        del input_timestamps[event["input_id"]]
                        dropped += 1
                    elif event["kind"] == "error":
                        raise RuntimeError(event)
                    elif event["kind"] == until:
                        break
                    else:
                        raise RuntimeError(response)
                for event, fds in outputs:
                    output = event["frame"]
                    worker_fd_peak = max(worker_fd_peak, len(os.listdir(f"/proc/{worker.pid}/fd")))
                    if output_count == 0:
                        print(json.dumps({"first_surface": output["surface"], "coded_size": [output["width"], output["height"]]}), flush=True)
                    output_count += 1
                    hardware_count += event["hardware_decoded"]
                    gpu_count += output["surface"]["kind"] == "dma-buf"
                    now = time.monotonic_ns() // 1000
                    output.update(nonce=nonce, track_id="qualification", webrtc_deadline_us=now + 30000,
                                  webrtc_clock_us=now, decode_monotonic_us=now, decode_epoch_us=time.time_ns() // 1000)
                    try:
                        send(presentation, output, fds)
                    finally:
                        for fd in fds:
                            os.close(fd)
                    release, fds = receive(presentation)
                    if fds or release["generation"] != generation or release["nonce"] != nonce or release["token"] != output["token"]:
                        raise RuntimeError("invalid fixture release")
                    request({"kind": "release", "token": release["token"]})
                    response, fds = receive_worker()
                    if fds or response["event"]["kind"] != "accepted":
                        raise RuntimeError(response)
                    released += 1
                    if release["import_failed"]:
                        rejected += 1
                        if not args.expect_import_failure or rejected != 1:
                            raise RuntimeError("unexpected rejected native import")
                        request({"kind": "set-cpu-output"})
                        response, fds = receive_worker()
                        if fds or response["event"]["kind"] != "accepted":
                            raise RuntimeError(response)
                    worker_fd_peak = max(worker_fd_peak, len(os.listdir(f"/proc/{worker.pid}/fd")))

            for index in range(args.frames):
                if args.fps:
                    time.sleep(max(0, started + index / args.fps - time.monotonic()))
                encoded, keyframe = packets[index % len(packets)]
                packet = os.memfd_create("receive-fixture", os.MFD_CLOEXEC | os.MFD_ALLOW_SEALING)
                try:
                    os.write(packet, encoded)
                    fcntl.fcntl(packet, fcntl.F_ADD_SEALS, fcntl.F_SEAL_WRITE | fcntl.F_SEAL_GROW | fcntl.F_SEAL_SHRINK | fcntl.F_SEAL_SEAL)
                    rtp_timestamp = (index * 1500) % 2**32
                    input_id = request({"kind": "input", "size": len(encoded), "rtp_timestamp": rtp_timestamp, "keyframe": keyframe}, [packet])
                    input_timestamps[input_id] = rtp_timestamp
                finally:
                    os.close(packet)
                collect("accepted")
            request({"kind": "flush"})
            collect("flushed")
            result = {"backend": args.backend, "device": args.device, "frames": output_count, "hardware_decoded": hardware_count,
                      "gpu_surfaces": gpu_count, "released": released, "import_rejections": rejected, "presentation_drops": dropped,
                      "elapsed_seconds": time.monotonic() - started,
                      "fd_sampling": "during retained output and after release",
                      "worker_fds_start": worker_fd_start, "worker_fds_peak": worker_fd_peak,
                      "worker_fds_end": len(os.listdir(f"/proc/{worker.pid}/fd"))}
            print(json.dumps(result), flush=True)
            if input_timestamps or released + dropped != args.frames or (dropped and not args.allow_drops):
                raise RuntimeError("not every fixture frame completed presentation")
            if args.expect_import_failure and (rejected != 1 or gpu_count >= output_count):
                raise RuntimeError("GPU import failure did not recover through CPU presentation")
        finally:
            worker.terminate()
            try:
                worker.wait(timeout=2)
            except subprocess.TimeoutExpired:
                worker.kill()
                worker.wait()


if __name__ == "__main__":
    main()
