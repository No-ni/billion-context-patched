#!/usr/bin/env python3
"""Prepare external session.v4 data and finite host modules for the replay CLI.

Reads the supplied ZIP and Electron ASAR; never starts the host application,
executes a logged tool program, or writes to the source files. The output must
be a new temporary directory and should be deleted after the replay.
"""
import argparse
import base64
import hashlib
import json
from pathlib import Path
import re
import shutil
import struct
import zipfile


HOST_FILES = [
    "@deepseek-ai/dsh/package.json",
    "@deepseek-ai/dsh-llm/package.json",
    "@deepseek-ai/dsh-llm/lib/index.js",
    "@deepseek-ai/dsh-llm-pi-ai/package.json",
    "@deepseek-ai/dsh-llm-pi-ai/lib/index.js",
    "@deepseek-ai/dsh-compaction-image-offload/package.json",
    "@deepseek-ai/dsh-compaction-image-offload/lib/index.js",
    "@earendil-works/pi-ai/package.json",
    "@earendil-works/pi-ai/dist/api/openai-completions.js",
    "@earendil-works/pi-ai/dist/api/openai-completions-reasoning.js",
    "@earendil-works/pi-ai/dist/api/transform-messages.js",
    "@earendil-works/pi-ai/dist/utils/text.js",
    "@earendil-works/pi-ai/dist/utils/transcript.js",
    "@earendil-works/pi-ai/dist/utils/sanitize-unicode.js",
    "@earendil-works/pi-ai/dist/utils/hash.js",
]


def digest(data):
    return hashlib.sha256(data).hexdigest()


def prepare(archive, asar, output):
    if output.exists():
        raise ValueError("--out must be a new directory; existing files are never replaced")
    output.mkdir(parents=True, mode=0o700)
    try:
        with zipfile.ZipFile(archive) as bundle:
            names = bundle.namelist()
            if len(names) != len(set(names)):
                raise ValueError("duplicate archive entries")
            raw = bundle.read("session.v4.jsonl")
            events = [json.loads(line) for line in raw.decode("utf-8").splitlines() if line.strip()]
            if not events or events[0].get("version") != 4:
                raise ValueError("a session.v4 corpus is required")
            media = {}
            for name in names:
                if not name.startswith("media/") or name.endswith("/"):
                    continue
                match = re.fullmatch(r"media/(sha256:[0-9a-f]{64})\.[a-zA-Z0-9]+", name)
                if not match:
                    raise ValueError("unsupported attachment entry: " + name)
                identity = match[1]
                data = bundle.read(name)
                if identity != "sha256:" + digest(data) or identity in media:
                    raise ValueError("attachment digest mismatch or duplicate: " + identity)
                media[identity] = {"base64": base64.b64encode(data).decode("ascii"), "bytes": len(data), "filename": name}
        source = {"archiveSha256": digest(archive.read_bytes()), "jsonlSha256": digest(raw), "hostFiles": {}}
        # ASAR pickle header: the data section begins after the header pickle.
        # Only the finite, named adapter modules below are copied.
        with asar.open("rb") as handle:
            header = handle.read(16)
            if len(header) != 16:
                raise ValueError("short ASAR header")
            size_word, header_size, _, json_size = struct.unpack("<4I", header)
            if size_word != 4 or json_size > 32 * 1024 * 1024 or json_size > header_size:
                raise ValueError("unsupported ASAR header")
            tree = json.loads(handle.read(json_size))
            data_start = 8 + header_size
            for name in HOST_FILES:
                item = tree
                for part in ("node_modules/" + name).split("/"):
                    item = item["files"][part]
                if item.get("unpacked") or "link" in item or int(item["size"]) > 16 * 1024 * 1024:
                    raise ValueError("host module is not a finite packed file: " + name)
                handle.seek(data_start + int(item["offset"]))
                data = handle.read(int(item["size"]))
                if len(data) != int(item["size"]):
                    raise ValueError("short host module: " + name)
                target = output / "host/node_modules" / name
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(data)
                source["hostFiles"][name] = digest(data)
        with (output / "input.json").open("w", encoding="utf-8") as handle:
            json.dump({"events": events, "media": media, "source": source}, handle, ensure_ascii=False, separators=(",", ":"))
        print(json.dumps({"events": len(events), "attachments": len(media), "hostFiles": len(HOST_FILES),
                          "archiveSha256": source["archiveSha256"], "input": str(output / "input.json"),
                          "hostModules": str(output / "host/node_modules")}, ensure_ascii=False))
    except BaseException:
        shutil.rmtree(output)
        raise


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--zip", required=True, type=Path)
    parser.add_argument("--app-asar", required=True, type=Path)
    parser.add_argument("--out", required=True, type=Path)
    args = parser.parse_args()
    prepare(args.zip.resolve(), args.app_asar.resolve(), args.out.resolve())
