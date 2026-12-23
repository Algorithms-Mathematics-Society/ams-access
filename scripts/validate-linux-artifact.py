#!/usr/bin/env python3
"""Read-only validation for AMS Access Linux packages.

Archives are extracted into a temporary directory. The validator never installs
or launches the package, its application, or its maintainer scripts.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
from pathlib import Path
import struct
import subprocess
import sys
import tempfile
from typing import Any

REPO = Path(__file__).resolve().parents[1]
TAURI = REPO / "apps/desktop/src-tauri"
EXPECTED = {
    "ams-access-networkhelper": TAURI / "helpers/ams-access-networkhelper",
    "ams-linux-voice-worker": TAURI / "helpers/ams-linux-voice-worker",
    "ams-proctor-helper.service": TAURI / "helpers/ams-proctor-helper.service",
    "com.ams.access.networkhelper.policy": TAURI / "helpers/com.ams.access.networkhelper.policy",
    "group1-shard1of1.bin": REPO / "apps/web/public/models/blazeface/group1-shard1of1.bin",
    "manifest.json": REPO / "apps/web/public/models/blazeface/manifest.json",
    "model.json": REPO / "apps/web/public/models/blazeface/model.json",
}
REQUIRED_DEPENDENCIES = {
    "deb": (
        "libwebkit2gtk-4.1-0", "libgtk-3-0", "libglib2.0-bin", "pkexec",
        "gstreamer1.0-plugins-base", "gstreamer1.0-plugins-good",
        "gstreamer1.0-plugins-bad", "gstreamer1.0-nice", "gstreamer1.0-pulseaudio",
        "libgstreamer1.0-0", "libgstreamer-plugins-base1.0-0",
        "libgstreamer-plugins-bad1.0-0", "libnice10",
    ),
    "rpm": ("webkit2gtk4.1", "gtk3", "gstreamer1-plugins-base", "gstreamer1-plugins-good",
            "gstreamer1-plugins-bad-free", "libnice-gstreamer1"),
}
APPIMAGE_MEDIA_PLUGINS = {
    "v4l2": "libgstvideo4linux2.so",
    "webrtc": "libgstwebrtc.so",
    "pulse": "libgstpulseaudio.so",
    "nice": "libgstnice.so",
    "dtls": "libgstdtls.so",
    "srtp": "libgstsrtp.so",
    "opus": "libgstopus.so",
    "rtp": "libgstrtp.so",
    "rtpmanager": "libgstrtpmanager.so",
}
APPIMAGE_VOICE_LIBRARIES = (
    "libgstreamer-1.0.so.0",
    "libgstwebrtc-1.0.so.0",
    "libgstsdp-1.0.so.0",
    "libgstrtp-1.0.so.0",
    "libgstpbutils-1.0.so.0",
    "libgstbase-1.0.so.0",
    "libgstvideo-1.0.so.0",
    "libgstaudio-1.0.so.0",
    "libgsttag-1.0.so.0",
    "libgstallocators-1.0.so.0",
    "libnss3.so",
    # NSS loads these SRTP crypto modules dynamically; ldd cannot discover them.
    "libsoftokn3.so",
    "libfreeblpriv3.so",
)
# NSS opens these from the directory libnss3 was loaded from, so a copy
# anywhere else in the image does not make the bundled libnss3 use it.
APPIMAGE_NSS_DYNAMIC_MODULES = ("libsoftokn3.so", "libfreeblpriv3.so")
# What the last release asked for, in full. See the note inside the file.
REQUIREMENTS = json.loads((REPO / "scripts/package-requirements.json").read_text())
# The bundler writes this mark into the program and only prints a warning when
# it fails. A program without it could not tell which update is meant for it.
PACKAGE_MARK = re.compile(rb"__TAURI_BUNDLE_TYPE_VAR_([A-Z]{3})")
EXPECTED_MARK = {"deb": "DEB", "rpm": "RPM", "appimage": "APP"}
FORBIDDEN_DEPENDENCIES = {
    "rpm": ("xorg-x11-server-utils",),
}

def sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()

def run(args: list[str], **kwargs: Any) -> subprocess.CompletedProcess:
    try:
        return subprocess.run(args, check=True, capture_output=True, text=False, **kwargs)
    except FileNotFoundError as exc:
        raise RuntimeError(f"required extraction tool is unavailable: {args[0]}") from exc
    except subprocess.CalledProcessError as exc:
        detail = (exc.stderr or b"").decode(errors="replace").strip()
        raise RuntimeError(f"command failed ({args[0]}): {detail}") from exc

def kind_for(path: Path) -> str:
    lower = path.name.lower()
    if lower.endswith(".deb"): return "deb"
    if lower.endswith(".rpm"): return "rpm"
    if lower.endswith(".appimage"): return "appimage"
    raise ValueError("artifact must end in .deb, .rpm, or .AppImage")

def appimage_offset(path: Path) -> int:
    # SquashFS magic can occur in the ELF stub by coincidence. Accept only a
    # complete, internally consistent v4 superblock whose filesystem fits in
    # the artifact, then continue searching after false matches.
    marker = b"hsqs"
    size = path.stat().st_size
    with path.open("rb") as stream:
        offset = 0
        overlap = b""
        while chunk := stream.read(1024 * 1024):
            block = overlap + chunk
            start = 0
            while (found := block.find(marker, start)) >= 0:
                candidate = offset - len(overlap) + found
                current = stream.tell()
                stream.seek(candidate)
                superblock = stream.read(96)
                stream.seek(current)
                if len(superblock) == 96:
                    block_size = struct.unpack_from("<I", superblock, 12)[0]
                    block_log = struct.unpack_from("<H", superblock, 22)[0]
                    major = struct.unpack_from("<H", superblock, 28)[0]
                    bytes_used = struct.unpack_from("<Q", superblock, 40)[0]
                    valid_block = (
                        4096 <= block_size <= 1024 * 1024
                        and block_size & (block_size - 1) == 0
                        and block_log == block_size.bit_length() - 1
                    )
                    if major == 4 and valid_block and bytes_used >= 96 and candidate + bytes_used <= size:
                        return candidate
                start = found + 1
            overlap = block[-95:]
            offset += len(chunk)
    raise RuntimeError("valid AppImage SquashFS v4 superblock not found")

def extract(artifact: Path, kind: str, root: Path, control: Path) -> dict[str, str]:
    metadata: dict[str, str] = {}
    if kind == "deb":
        run(["dpkg-deb", "-x", str(artifact), str(root)])
        run(["dpkg-deb", "-e", str(artifact), str(control)])
        metadata["dependencies"] = run(["dpkg-deb", "-f", str(artifact), "Depends"]).stdout.decode(errors="replace").strip()
    elif kind == "rpm":
        run(["rpm", "-K", "--nosignature", str(artifact)])
        run(["bsdtar", "-xf", str(artifact), "-C", str(root), "--no-same-owner"])
        metadata["dependencies"] = run(["rpm", "-qp", "--requires", str(artifact)]).stdout.decode(errors="replace")
        metadata["scripts"] = run(["rpm", "-qp", "--scripts", str(artifact)]).stdout.decode(errors="replace")
    else:
        offset = appimage_offset(artifact)
        run(["unsquashfs", "-no-progress", "-o", str(offset), "-d", str(root), str(artifact)])
        metadata["squashfs_offset"] = str(offset)
    return metadata

def elf_x86_64(path: Path) -> bool:
    try:
        with path.open("rb") as stream:
            head = stream.read(20)
    except OSError:
        return False
    if len(head) < 20 or head[:5] != b"\x7fELF\x02": return False
    endian = "<" if head[5] == 1 else ">" if head[5] == 2 else ""
    return bool(endian) and struct.unpack(endian + "H", head[18:20])[0] == 62

def matches(root: Path, name: str) -> list[Path]:
    return sorted((p for p in root.rglob(name) if p.is_file()), key=lambda p: str(p))

def rewritten_helper_hash(source: Path, rewriter: Path) -> str:
    rewriter = rewriter.resolve(strict=True)
    if not rewriter.is_file() or not os.access(rewriter, os.X_OK):
        raise RuntimeError(f"AppImage patchelf is not executable: {rewriter}")
    with tempfile.TemporaryDirectory(prefix="ams-helper-identity-") as tmp:
        candidate = Path(tmp) / source.name
        shutil.copy2(source, candidate)
        run([str(rewriter), "--set-rpath", "$ORIGIN", str(candidate)])
        return sha256(candidate)

def normalize_script_body(text: str) -> str:
    lines = [line.rstrip() for line in text.replace("\r\n", "\n").split("\n")]
    while lines and not lines[0]:
        lines.pop(0)
    while lines and not lines[-1]:
        lines.pop()
    if lines and lines[0].startswith("#!"):
        lines.pop(0)
        while lines and not lines[0]:
            lines.pop(0)
    return "\n".join(lines)

def rpm_scriptlets(output: str) -> dict[str, str]:
    sections: dict[str, list[str]] = {}
    current: str | None = None
    header = re.compile(r"^([a-z]+) scriptlet(?: \(using [^)]+\))?:\s*$", re.IGNORECASE)
    for line in output.replace("\r\n", "\n").split("\n"):
        match = header.match(line)
        if match:
            current = match.group(1).lower()
            sections.setdefault(current, [])
        elif current is not None:
            sections[current].append(line)
    return {name: normalize_script_body("\n".join(lines)) for name, lines in sections.items()}

def dependency_present(metadata: str, name: str) -> bool:
    package_char = r"A-Za-z0-9_.+-"
    return re.search(
        rf"(?<![{package_char}]){re.escape(name)}(?![{package_char}])", metadata
    ) is not None

def package_marks(program: Path) -> dict[str, int]:
    counts: dict[str, int] = {}
    for found in PACKAGE_MARK.findall(program.read_bytes()):
        counts[found.decode()] = counts.get(found.decode(), 0) + 1
    return counts

def marked_as(counts: dict[str, int], expected: str) -> bool:
    # Counted, not only searched: some compiler settings keep the names of all
    # kinds in the program for comparison, once each. The real mark comes on top.
    own = counts.get(expected, 0)
    return own > 0 and "UNK" not in counts and all(
        count < own for mark, count in counts.items() if mark != expected
    )

def dependency_set(kind: str, metadata: str) -> set[str]:
    entries = metadata.split(",") if kind == "deb" else metadata.splitlines()
    names = {re.sub(r"\s+", " ", entry).strip() for entry in entries}
    # rpmlib(...) describes the package file format, not the computer.
    return {name for name in names if name and not name.startswith("rpmlib(")}

def newest_glibc(root: Path) -> tuple[tuple[int, ...], str]:
    """The newest glibc that any program or library in the tree asks for."""
    newest: tuple[tuple[int, ...], str] = ((0,), "")
    for path in sorted(root.rglob("*")):
        if path.is_symlink() or not path.is_file():
            continue
        data = path.read_bytes()
        if data[:4] != b"\x7fELF":
            continue
        for found in re.findall(rb"GLIBC_(\d+(?:\.\d+)+)", data):
            version = tuple(int(part) for part in found.split(b"."))
            if version > newest[0]:
                newest = (version, str(path.relative_to(root)))
    return newest

def inspect_tree(
    root: Path,
    kind: str,
    metadata: dict[str, str],
    control: Path,
    expected: dict[str, Path] | None = None,
    appimage_patchelf: Path | None = None,
) -> dict[str, Any]:
    checks: list[dict[str, Any]] = []
    def check(name: str, ok: bool, detail: Any) -> None:
        checks.append({"name": name, "ok": bool(ok), "detail": detail})

    expected = EXPECTED if expected is None else expected
    for name, source in expected.items():
        found = matches(root, name)
        expected_hashes = {sha256(source)} if source.exists() else set()
        identity_mode = "exact-source"
        rewriter_hash = None
        if kind == "appimage" and name in {"ams-access-networkhelper", "ams-linux-voice-worker"} and appimage_patchelf is not None:
            expected_hashes = {rewritten_helper_hash(source, appimage_patchelf)}
            identity_mode = "exact-linuxdeploy-patchelf-output"
            rewriter_hash = sha256(appimage_patchelf)
        exact = [item for item in found if sha256(item) in expected_hashes]
        check(
            "resource:" + name,
            len(exact) == 1,
            {
                "paths": [str(item.relative_to(root)) for item in found],
                "identity": identity_mode,
                "rewriter_sha256": rewriter_hash,
            },
        )

    helper = matches(root, "ams-access-networkhelper")
    helper = [p for p in helper if "helpers" in p.parts]
    check("helper:x86_64-executable", len(helper) == 1 and elf_x86_64(helper[0]) and os.access(helper[0], os.X_OK), [str(p.relative_to(root)) for p in helper])
    voice = matches(root, "ams-linux-voice-worker")
    voice_path = root / "usr/lib/AMS Access/helpers/ams-linux-voice-worker"
    check(
        "voice-worker:x86_64-executable",
        len(voice) == 1 and voice[0] == voice_path and elf_x86_64(voice_path) and os.access(voice_path, os.X_OK),
        [str(p.relative_to(root)) for p in voice],
    )

    # Do not let AppRun, a library, or another bundled executable stand in for
    # the product binary. Tauri places it at this path in all three formats.
    main_path = root / "usr/bin/ams-access"
    main_ok = main_path.is_file() and os.access(main_path, os.X_OK) and elf_x86_64(main_path)
    check("main:x86_64-executable", main_ok, str(main_path.relative_to(root)))
    marks = package_marks(main_path) if main_path.is_file() else {}
    check(
        "main:package-mark",
        marked_as(marks, EXPECTED_MARK[kind]),
        {"expected": EXPECTED_MARK[kind], "found": marks},
    )

    if kind == "deb":
        for hook in ("postinst", "prerm"):
            path = control / hook
            expected_hook = TAURI / "debian" / hook
            check("hook:" + hook, path.is_file() and sha256(path) == sha256(expected_hook), str(path) if path.exists() else None)
    elif kind == "rpm":
        scriptlets = rpm_scriptlets(metadata.get("scripts", ""))
        for check_name, section_name, source_name in (
            ("hook:postinstall", "postinstall", "postinst"),
            ("hook:preremove", "preuninstall", "prerm"),
        ):
            expected_body = normalize_script_body((TAURI / "debian" / source_name).read_text())
            actual_body = scriptlets.get(section_name, "")
            check(
                check_name,
                bool(expected_body) and expected_body in actual_body,
                {"source": source_name, "scriptlet": section_name, "present": bool(actual_body)},
            )

    if kind in REQUIRED_DEPENDENCIES:
        deps = metadata.get("dependencies", "")
        missing = [dep for dep in REQUIRED_DEPENDENCIES[kind] if not dependency_present(deps, dep)]
        forbidden = [dep for dep in FORBIDDEN_DEPENDENCIES.get(kind, ()) if dependency_present(deps, dep)]
        check(
            "dependencies:runtime",
            not missing and not forbidden,
            {
                "required": list(REQUIRED_DEPENDENCIES[kind]),
                "missing": missing,
                "forbidden": forbidden,
            },
        )
        # A new dependency can leave an update half installed, so a change must
        # be a decision: edit scripts/package-requirements.json with it.
        now, before = dependency_set(kind, deps), set(REQUIREMENTS["dependencies"][kind])
        check(
            "dependencies:same-as-last-release",
            now == before,
            {"added": sorted(now - before), "removed": sorted(before - now)},
        )
    else:
        # latest.json announces this number, and an older system is told to stay
        # on the version it has.
        limit = tuple(int(part) for part in REQUIREMENTS["appimage_glibc"].split("."))
        newest, needed_by = newest_glibc(root)
        check(
            "appimage:glibc",
            newest <= limit,
            {"limit": REQUIREMENTS["appimage_glibc"], "newest": ".".join(map(str, newest)), "needed_by": needed_by},
        )
        # Presence is necessary but not proof of loadability or a real relay call.
        for name, library in APPIMAGE_MEDIA_PLUGINS.items():
            plugins = [p for p in root.rglob(library) if p.is_file()]
            check(f"appimage:gstreamer-{name}", bool(plugins), [str(p.relative_to(root)) for p in plugins])
        for library in APPIMAGE_VOICE_LIBRARIES:
            found = [p for p in root.rglob(library) if p.is_file()]
            check(f"appimage:voice-library-{library}", bool(found), [str(p.relative_to(root)) for p in found])
        nss_dirs = sorted({p.parent for p in root.rglob("libnss3.so") if p.is_file()})
        for module in APPIMAGE_NSS_DYNAMIC_MODULES:
            check(
                f"appimage:nss-module-beside-libnss3-{module}",
                bool(nss_dirs) and all((d / module).is_file() for d in nss_dirs),
                {
                    "libnss3_dirs": [str(d.relative_to(root)) for d in nss_dirs],
                    "found": [str(p.relative_to(root)) for p in root.rglob(module) if p.is_file()],
                },
            )

    return {"checks": checks, "valid": all(item["ok"] for item in checks)}

def validate(artifact: Path, appimage_patchelf: Path | None = None) -> dict[str, Any]:
    artifact = artifact.resolve(strict=True)
    kind = kind_for(artifact)
    result: dict[str, Any] = {"artifact": str(artifact), "format": kind, "sha256": sha256(artifact), "size": artifact.stat().st_size}
    with tempfile.TemporaryDirectory(prefix="ams-linux-artifact-") as tmp:
        base = Path(tmp)
        root, control = base / "root", base / "control"
        # Ubuntu 22.04 unsquashfs requires a destination that does not exist.
        # Let it create its own fresh directory; other extractors need ours.
        if kind != "appimage":
            root.mkdir()
        control.mkdir()
        metadata = extract(artifact, kind, root, control)
        result.update(inspect_tree(root, kind, metadata, control, appimage_patchelf=appimage_patchelf))
        result["metadata"] = metadata
    return result

def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("artifact", type=Path)
    parser.add_argument(
        "--appimage-patchelf",
        type=Path,
        help="linuxdeploy patchelf used by the build; runs only on a temporary source-helper copy",
    )
    args = parser.parse_args()
    try:
        result = validate(args.artifact, args.appimage_patchelf)
    except (OSError, RuntimeError, ValueError) as exc:
        result = {"artifact": str(args.artifact), "valid": False, "error": str(exc)}
    print(json.dumps(result, indent=2, sort_keys=True))
    return 0 if result.get("valid") else 1

if __name__ == "__main__":
    raise SystemExit(main())
