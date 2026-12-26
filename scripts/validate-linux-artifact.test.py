#!/usr/bin/env python3
import importlib.util
from pathlib import Path
import shutil
import struct
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

MODULE_PATH = Path(__file__).with_name("validate-linux-artifact.py")
spec = importlib.util.spec_from_file_location("artifact_validator", MODULE_PATH)
validator = importlib.util.module_from_spec(spec)
assert spec.loader
spec.loader.exec_module(validator)

def write_elf(path: Path, machine: int = 62):
    data = bytearray(64)
    data[:6] = b"\x7fELF\x02\x01"
    data[18:20] = struct.pack("<H", machine)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    path.chmod(0o755)

def mark(program: Path, *marks: str):
    """Write the bundler's package marks into a fixture program."""
    data = program.read_bytes()
    program.write_bytes(data + b"".join(b"__TAURI_BUNDLE_TYPE_VAR_" + name.encode() for name in marks))

def full_dependencies(kind: str) -> list[str]:
    return list(validator.REQUIREMENTS["dependencies"][kind])

def squashfs_superblock(bytes_used: int = 96) -> bytes:
    data = bytearray(96)
    data[:4] = b"hsqs"
    struct.pack_into("<I", data, 12, 131072)
    struct.pack_into("<H", data, 22, 17)
    struct.pack_into("<H", data, 28, 4)
    struct.pack_into("<Q", data, 40, bytes_used)
    return bytes(data)

class ArtifactValidatorTests(unittest.TestCase):
    @unittest.skipUnless(shutil.which("mksquashfs") and shutil.which("unsquashfs"), "SquashFS tools unavailable")
    def test_real_appimage_validation_extracts_into_fresh_directory(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            source = base / "source"
            source.mkdir()
            (source / "fixture.txt").write_text("payload preserved")
            squashfs = base / "payload.squashfs"
            subprocess.run(
                ["mksquashfs", str(source), str(squashfs), "-noappend", "-processors", "1", "-quiet"],
                check=True, capture_output=True,
            )
            artifact = base / "fixture.AppImage"
            artifact.write_bytes(b"fixture-stub" + squashfs.read_bytes())
            def inspect(root, *args, **kwargs):
                self.assertEqual("payload preserved", (root / "fixture.txt").read_text())
                return {"valid": True, "checks": []}
            real_run = validator.run
            def run_with_ubuntu22_destination_contract(command, **kwargs):
                if command[0] == "unsquashfs":
                    # Newer tools accept an existing directory; Ubuntu 22.04
                    # CI demonstrated that its version does not.
                    self.assertFalse(Path(command[command.index("-d") + 1]).exists())
                return real_run(command, **kwargs)
            with patch.object(validator, "inspect_tree", side_effect=inspect), patch.object(
                validator, "run", side_effect=run_with_ubuntu22_destination_contract
            ):
                result = validator.validate(artifact)
            self.assertTrue(result["valid"])
            self.assertEqual(str(len(b"fixture-stub")), result["metadata"]["squashfs_offset"])

    def test_rpm_extract_verifies_digests_before_bsdtar(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            artifact = base / "fixture.rpm"
            root = base / "root"
            control = base / "control"
            root.mkdir()
            control.mkdir()
            calls = []

            def successful_run(command, **_kwargs):
                calls.append(command)
                output = b"dependency" if "--requires" in command else b""
                return subprocess.CompletedProcess(command, 0, stdout=output, stderr=b"")

            with patch.object(validator, "run", side_effect=successful_run):
                validator.extract(artifact, "rpm", root, control)
            self.assertEqual(["rpm", "-K", "--nosignature", str(artifact)], calls[0])
            self.assertEqual(
                ["bsdtar", "-xf", str(artifact), "-C", str(root), "--no-same-owner"],
                calls[1],
            )

    def test_rpm_digest_failure_prevents_extraction(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            artifact = base / "fixture.rpm"
            root = base / "root"
            control = base / "control"
            root.mkdir()
            control.mkdir()
            with patch.object(
                validator, "run", side_effect=RuntimeError("digest verification failed")
            ) as mocked_run:
                with self.assertRaisesRegex(RuntimeError, "digest verification failed"):
                    validator.extract(artifact, "rpm", root, control)
            mocked_run.assert_called_once_with(
                ["rpm", "-K", "--nosignature", str(artifact)]
            )

    def make_tree(self, base: Path, marks: tuple[str, ...] | None = None):
        root, control, expected_root = base / "root", base / "control", base / "expected"
        root.mkdir(); control.mkdir(); expected_root.mkdir()
        expected = {}
        for name in validator.EXPECTED:
            source = expected_root / name
            if name in {"ams-access-networkhelper", "ams-linux-voice-worker"}:
                write_elf(source)
            else:
                source.write_bytes(("expected:" + name).encode())
            expected[name] = source
            folder = "helpers" if name in {
                "ams-access-networkhelper", "ams-linux-voice-worker", "ams-proctor-helper.service",
                "com.ams.access.networkhelper.policy",
            } else "models/blazeface"
            target = root / "usr/lib/AMS Access" / folder / name
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(source, target)
        write_elf(root / "usr/bin/ams-access")
        if marks is not None:
            mark(root / "usr/bin/ams-access", *marks)
        for library in validator.APPIMAGE_VOICE_LIBRARIES:
            bundled = root / "usr/lib" / library
            bundled.write_bytes(b"fixture")
        for hook in ("postinst", "prerm"):
            shutil.copy2(validator.TAURI / "debian" / hook, control / hook)
        return root, control, expected

    def inspect(self, root, control, expected, kind="deb", metadata=None):
        if metadata is None and kind == "deb":
            metadata = {"dependencies": ", ".join(full_dependencies("deb"))}
        # Tests about something else get the mark that the bundler would write.
        main = root / "usr/bin/ams-access"
        if main.exists() and b"__TAURI_BUNDLE_TYPE_VAR_" not in main.read_bytes():
            mark(main, validator.EXPECTED_MARK[kind])
        return validator.inspect_tree(root, kind, metadata or {}, control, expected)

    def test_deb_tree_accepts_exact_resources_elf_hooks_and_dependencies(self):
        with tempfile.TemporaryDirectory() as tmp:
            root, control, expected = self.make_tree(Path(tmp))
            result = self.inspect(root, control, expected)
            self.assertTrue(result["valid"], result)

    def test_missing_named_main_rejects_unrelated_x86_64_executable(self):
        with tempfile.TemporaryDirectory() as tmp:
            root, control, expected = self.make_tree(Path(tmp))
            (root / "usr/bin/ams-access").unlink()
            write_elf(root / "AppRun")
            result = self.inspect(root, control, expected)
            failed = {item["name"] for item in result["checks"] if not item["ok"]}
            self.assertIn("main:x86_64-executable", failed)

    def test_wrong_architecture_main_is_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            root, control, expected = self.make_tree(Path(tmp))
            write_elf(root / "usr/bin/ams-access", machine=183)
            result = self.inspect(root, control, expected)
            failed = {item["name"] for item in result["checks"] if not item["ok"]}
            self.assertIn("main:x86_64-executable", failed)

    def test_voice_worker_must_be_executable_at_fixed_resource_path(self):
        with tempfile.TemporaryDirectory() as tmp:
            root, control, expected = self.make_tree(Path(tmp))
            worker = next(root.rglob("ams-linux-voice-worker"))
            worker.chmod(0o644)
            result = self.inspect(root, control, expected)
            failed = {item["name"] for item in result["checks"] if not item["ok"]}
            self.assertIn("voice-worker:x86_64-executable", failed)

    def test_changed_model_and_missing_media_plugin_fail(self):
        with tempfile.TemporaryDirectory() as tmp:
            root, control, expected = self.make_tree(Path(tmp))
            next(root.rglob("model.json")).write_text("changed")
            result = self.inspect(root, control, expected, "appimage")
            failed = {item["name"] for item in result["checks"] if not item["ok"]}
            self.assertIn("resource:model.json", failed)
            self.assertIn("appimage:gstreamer-v4l2", failed)

    def make_rewriter(self, path: Path, suffix: bytes):
        path.write_text(
            f"#!{sys.executable}\n"
            "from pathlib import Path\n"
            "import sys\n"
            f"suffix = {suffix!r}\n"
            "assert sys.argv[1:3] == ['--set-rpath', '$ORIGIN']\n"
            "target = Path(sys.argv[3])\n"
            "target.write_bytes(target.read_bytes() + suffix)\n"
        )
        path.chmod(0o755)

    def test_appimage_accepts_only_exact_trusted_rewriter_output(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            root, control, expected = self.make_tree(base, marks=("APP",))
            packaged_helper = next(root.rglob("ams-access-networkhelper"))
            packaged_helper.write_bytes(packaged_helper.read_bytes() + b"RUNPATH:$ORIGIN")
            packaged_voice = next(root.rglob("ams-linux-voice-worker"))
            packaged_voice.write_bytes(packaged_voice.read_bytes() + b"RUNPATH:$ORIGIN")
            for library in validator.APPIMAGE_MEDIA_PLUGINS.values():
                plugin = root / "usr/lib/gstreamer-1.0" / library
                plugin.parent.mkdir(parents=True, exist_ok=True)
                plugin.write_bytes(b"fixture")
            rewriter = base / "trusted-patchelf"
            self.make_rewriter(rewriter, b"RUNPATH:$ORIGIN")
            result = validator.inspect_tree(
                root, "appimage", {}, control, expected, appimage_patchelf=rewriter
            )
            self.assertTrue(result["valid"], result)
            helper_check = next(
                item for item in result["checks"]
                if item["name"] == "resource:ams-access-networkhelper"
            )
            self.assertEqual(
                validator.sha256(rewriter), helper_check["detail"]["rewriter_sha256"]
            )
            voice_check = next(item for item in result["checks"] if item["name"] == "resource:ams-linux-voice-worker")
            self.assertTrue(voice_check["ok"])

    def test_appimage_rewriter_does_not_accept_other_binary_changes(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            root, control, expected = self.make_tree(base, marks=("APP",))
            packaged_helper = next(root.rglob("ams-access-networkhelper"))
            packaged_helper.write_bytes(packaged_helper.read_bytes() + b"RUNPATH:$ORIGIN-tampered")
            packaged_voice = next(root.rglob("ams-linux-voice-worker"))
            packaged_voice.write_bytes(packaged_voice.read_bytes() + b"RUNPATH:$ORIGIN")
            for library in validator.APPIMAGE_MEDIA_PLUGINS.values():
                plugin = root / "usr/lib/gstreamer-1.0" / library
                plugin.parent.mkdir(parents=True, exist_ok=True)
                plugin.write_bytes(b"fixture")
            rewriter = base / "trusted-patchelf"
            self.make_rewriter(rewriter, b"RUNPATH:$ORIGIN")
            result = validator.inspect_tree(
                root, "appimage", {}, control, expected, appimage_patchelf=rewriter
            )
            helper_check = next(
                item for item in result["checks"]
                if item["name"] == "resource:ams-access-networkhelper"
            )
            self.assertFalse(helper_check["ok"])

    def test_appimage_tree_accepts_v4l2_plugin(self):
        with tempfile.TemporaryDirectory() as tmp:
            root, control, expected = self.make_tree(Path(tmp))
            for library in validator.APPIMAGE_MEDIA_PLUGINS.values():
                plugin = root / "usr/lib/gstreamer-1.0" / library
                plugin.parent.mkdir(parents=True, exist_ok=True)
                plugin.write_bytes(b"fixture")
            result = self.inspect(root, control, expected, "appimage")
            self.assertTrue(result["valid"], result)

    def test_appimage_missing_ice_plugin_fails(self):
        with tempfile.TemporaryDirectory() as tmp:
            root, control, expected = self.make_tree(Path(tmp))
            for library in validator.APPIMAGE_MEDIA_PLUGINS.values():
                plugin = root / "usr/lib/gstreamer-1.0" / library
                plugin.parent.mkdir(parents=True, exist_ok=True)
                plugin.write_bytes(b"fixture")
            (root / "usr/lib/gstreamer-1.0/libgstnice.so").unlink()
            result = self.inspect(root, control, expected, "appimage")
            failed = {item["name"] for item in result["checks"] if not item["ok"]}
            self.assertEqual({"appimage:gstreamer-nice"}, failed)

    def test_appimage_missing_worker_linked_library_fails(self):
        with tempfile.TemporaryDirectory() as tmp:
            root, control, expected = self.make_tree(Path(tmp))
            for library in validator.APPIMAGE_MEDIA_PLUGINS.values():
                plugin = root / "usr/lib/gstreamer-1.0" / library
                plugin.parent.mkdir(parents=True, exist_ok=True)
                plugin.write_bytes(b"fixture")
            (root / "usr/lib/libgstwebrtc-1.0.so.0").unlink()
            result = self.inspect(root, control, expected, "appimage")
            failed = {item["name"] for item in result["checks"] if not item["ok"]}
            self.assertEqual({"appimage:voice-library-libgstwebrtc-1.0.so.0"}, failed)

    def test_appimage_missing_dynamic_srtp_crypto_module_fails(self):
        for module in ("libsoftokn3.so", "libfreeblpriv3.so"):
            with self.subTest(module=module), tempfile.TemporaryDirectory() as tmp:
                root, control, expected = self.make_tree(Path(tmp))
                for library in validator.APPIMAGE_MEDIA_PLUGINS.values():
                    plugin = root / "usr/lib/gstreamer-1.0" / library
                    plugin.parent.mkdir(parents=True, exist_ok=True)
                    plugin.write_bytes(b"fixture")
                (root / "usr/lib" / module).unlink()
                result = self.inspect(root, control, expected, "appimage")
                failed = {item["name"] for item in result["checks"] if not item["ok"]}
                self.assertEqual(
                    {
                        f"appimage:voice-library-{module}",
                        f"appimage:nss-module-beside-libnss3-{module}",
                    },
                    failed,
                )

    def make_appimage_tree(self, base: Path):
        root, control, expected = self.make_tree(base)
        for library in validator.APPIMAGE_MEDIA_PLUGINS.values():
            plugin = root / "usr/lib/gstreamer-1.0" / library
            plugin.parent.mkdir(parents=True, exist_ok=True)
            plugin.write_bytes(b"fixture")
        (root / "usr/lib/libnss3.so").write_bytes(b"fixture")
        return root, control, expected

    def test_appimage_srtp_modules_without_bundled_libnss3_fail(self):
        with tempfile.TemporaryDirectory() as tmp:
            root, control, expected = self.make_appimage_tree(Path(tmp))
            (root / "usr/lib/libnss3.so").unlink()
            result = self.inspect(root, control, expected, "appimage")
            failed = {item["name"] for item in result["checks"] if not item["ok"]}
            self.assertEqual(
                {
                    "appimage:voice-library-libnss3.so",
                    "appimage:nss-module-beside-libnss3-libsoftokn3.so",
                    "appimage:nss-module-beside-libnss3-libfreeblpriv3.so",
                },
                failed,
            )

    def test_appimage_srtp_modules_outside_libnss3_directory_fail(self):
        with tempfile.TemporaryDirectory() as tmp:
            root, control, expected = self.make_appimage_tree(Path(tmp))
            elsewhere = root / "usr/lib/nss"
            elsewhere.mkdir()
            for module in ("libsoftokn3.so", "libfreeblpriv3.so"):
                (root / "usr/lib" / module).rename(elsewhere / module)
            result = self.inspect(root, control, expected, "appimage")
            failed = {item["name"] for item in result["checks"] if not item["ok"]}
            self.assertEqual(
                {
                    "appimage:nss-module-beside-libnss3-libsoftokn3.so",
                    "appimage:nss-module-beside-libnss3-libfreeblpriv3.so",
                },
                failed,
            )

    def test_appimage_srtp_modules_beside_libnss3_pass(self):
        with tempfile.TemporaryDirectory() as tmp:
            root, control, expected = self.make_appimage_tree(Path(tmp))
            result = self.inspect(root, control, expected, "appimage")
            self.assertTrue(result["valid"], result)
            for module in ("libsoftokn3.so", "libfreeblpriv3.so"):
                check = next(
                    item for item in result["checks"]
                    if item["name"] == f"appimage:nss-module-beside-libnss3-{module}"
                )
                self.assertEqual(["usr/lib"], check["detail"]["libnss3_dirs"])

    def test_appimage_offset_skips_false_early_magic(self):
        with tempfile.TemporaryDirectory() as tmp:
            image = Path(tmp) / "candidate.AppImage"
            false_header = b"hsqs" + b"\0" * 92
            image.write_bytes(false_header + b"X" * 32 + squashfs_superblock())
            self.assertEqual(128, validator.appimage_offset(image))

    def test_invalid_squashfs_header_is_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            image = Path(tmp) / "candidate.AppImage"
            image.write_bytes(b"ELF" + b"hsqs" + b"\0" * 100)
            with self.assertRaises(RuntimeError):
                validator.appimage_offset(image)

    def rpm_metadata(self, postinst=None, prerm=None):
        postinst = postinst or (validator.TAURI / "debian/postinst").read_text()
        prerm = prerm or (validator.TAURI / "debian/prerm").read_text()
        scripts = (
            "postinstall scriptlet (using /bin/sh):\n" + postinst
            + "\npreuninstall scriptlet (using /bin/sh):\n" + prerm
        )
        return {
            "dependencies": "\n".join(full_dependencies("rpm")),
            "scripts": scripts,
        }

    def test_rpm_requires_current_hooks_in_corresponding_scriptlets(self):
        with tempfile.TemporaryDirectory() as tmp:
            root, control, expected = self.make_tree(Path(tmp))
            result = self.inspect(root, control, expected, "rpm", self.rpm_metadata())
            self.assertTrue(result["valid"], result)

    def test_deb_rejects_polkitd_without_pkexec_and_missing_glib_tools(self):
        with tempfile.TemporaryDirectory() as tmp:
            root, control, expected = self.make_tree(Path(tmp))
            dependencies = [
                dep for dep in validator.REQUIRED_DEPENDENCIES["deb"]
                if dep not in {"pkexec", "libglib2.0-bin"}
            ]
            dependencies.append("polkitd")
            result = self.inspect(
                root, control, expected, "deb", {"dependencies": ", ".join(dependencies)}
            )
            dependency_check = next(
                item for item in result["checks"] if item["name"] == "dependencies:runtime"
            )
            self.assertFalse(dependency_check["ok"])
            self.assertEqual(
                {"pkexec", "libglib2.0-bin"}, set(dependency_check["detail"]["missing"])
            )

    def test_rpm_rejects_retired_xorg_server_utils_dependency(self):
        with tempfile.TemporaryDirectory() as tmp:
            root, control, expected = self.make_tree(Path(tmp))
            metadata = self.rpm_metadata()
            metadata["dependencies"] += "\nxorg-x11-server-utils\n"
            result = self.inspect(root, control, expected, "rpm", metadata)
            dependency_check = next(
                item for item in result["checks"] if item["name"] == "dependencies:runtime"
            )
            self.assertFalse(dependency_check["ok"])
            self.assertEqual(
                ["xorg-x11-server-utils"], dependency_check["detail"]["forbidden"]
            )

    def test_rpm_rejects_old_hooks_with_tokens_but_no_numeric_normalization(self):
        with tempfile.TemporaryDirectory() as tmp:
            root, control, expected = self.make_tree(Path(tmp))
            current_post = (validator.TAURI / "debian/postinst").read_text()
            current_pre = (validator.TAURI / "debian/prerm").read_text()
            old_post = "#!/bin/sh\nset -e\n\n" + current_post[current_post.index("# Grant the currently") :]
            old_pre = "#!/bin/sh\nset -e\n\n" + current_pre[current_pre.index("UDEV_RULE_PATH=") :]
            self.assertIn("70-ams-access-camera.rules", old_post)
            self.assertIn("AMS_PROCTOR", old_pre)
            self.assertNotIn("invalid RPM install count", old_post)
            result = self.inspect(
                root, control, expected, "rpm", self.rpm_metadata(old_post, old_pre)
            )
            failed = {item["name"] for item in result["checks"] if not item["ok"]}
            self.assertIn("hook:postinstall", failed)
            self.assertIn("hook:preremove", failed)

    def failed(self, result):
        return {item["name"] for item in result["checks"] if not item["ok"]}

    def test_program_must_carry_the_mark_of_its_own_package(self):
        cases = [
            ("deb", ("DEB",), True),
            ("rpm", ("RPM",), True),
            ("appimage", ("APP",), True),
            # The compiler may keep every name once, for comparison.
            ("deb", ("DEB", "DEB", "RPM", "APP", "MSI", "NSS"), True),
            ("deb", ("RPM", "DEB", "RPM", "APP", "MSI", "NSS"), False),
            ("deb", ("UNK", "DEB", "RPM", "APP", "MSI", "NSS"), False),
            ("deb", ("UNK",), False),
            ("deb", ("UNK", "DEB", "DEB"), False),
            ("deb", ("RPM",), False),
            ("rpm", ("DEB",), False),
            ("appimage", ("DEB",), False),
            ("appimage", (), False),
        ]
        for kind, marks, accepted in cases:
            with self.subTest(kind=kind, marks=marks), tempfile.TemporaryDirectory() as tmp:
                root, control, expected = self.make_tree(Path(tmp), marks=marks)
                metadata = {"dependencies": ""}
                result = validator.inspect_tree(root, kind, metadata, control, expected)
                self.assertEqual(not accepted, "main:package-mark" in self.failed(result))

    def test_changed_dependencies_need_a_decision(self):
        with tempfile.TemporaryDirectory() as tmp:
            root, control, expected = self.make_tree(Path(tmp))
            for kind, separator in (("deb", ", "), ("rpm", "\n")):
                known = full_dependencies(kind)
                metadata = self.rpm_metadata() if kind == "rpm" else {}
                for changed, added, removed in (
                    (known, [], []),
                    (known + ["libnew1"], ["libnew1"], []),
                    ([name for name in known if name != "xdotool"], [], ["xdotool"]),
                ):
                    with self.subTest(kind=kind, added=added, removed=removed):
                        metadata["dependencies"] = separator.join(changed)
                        result = self.inspect(root, control, expected, kind, metadata)
                        check = next(
                            item for item in result["checks"]
                            if item["name"] == "dependencies:same-as-last-release"
                        )
                        self.assertEqual(not added and not removed, check["ok"])
                        self.assertEqual({"added": added, "removed": removed}, check["detail"])

    def test_dependency_lists_are_read_as_the_tools_print_them(self):
        self.assertEqual(
            {"libgtk-3-0", "pkexec | policykit-1"},
            validator.dependency_set("deb", "libgtk-3-0, pkexec  | policykit-1, libgtk-3-0"),
        )
        self.assertEqual(
            {"gtk3", "libgtk-3.so.0()(64bit)"},
            validator.dependency_set(
                "rpm", "gtk3\nlibgtk-3.so.0()(64bit)\nrpmlib(FileDigests) = 4.6.0-1\n"
            ),
        )

    def test_declared_dependencies_are_the_ones_of_the_last_release(self):
        # The same question as above, asked of tauri.conf.json, so a pull
        # request hears about it before any package is built.
        config = validator.json.loads((validator.TAURI / "tauri.conf.json").read_text())
        for kind in ("deb", "rpm"):
            declared = set(config["bundle"]["linux"][kind]["depends"])
            # The Tauri tools add these by themselves. To the rpm the two system
            # libraries and, since 2.13, the shell that runs its scripts; to the
            # deb WebKitGTK once more, without a version.
            added = {
                name
                for name in full_dependencies(kind)
                if name.endswith("()(64bit)") or name in ("/bin/sh", "libwebkit2gtk-4.1-0")
            }
            self.assertEqual(set(full_dependencies(kind)), declared | added)

    def test_deb_asks_for_a_webkit_the_program_can_start_with(self):
        # Ubuntu 22.04 came with 2.36.0. Without a version apt is content with it, and
        # then the program ends at its start: "undefined symbol:
        # webkit_uri_scheme_request_get_http_body", which came with 2.40.
        config = validator.json.loads((validator.TAURI / "tauri.conf.json").read_text())
        asked = "libwebkit2gtk-4.1-0 (>= 2.40)"
        self.assertIn(asked, config["bundle"]["linux"]["deb"]["depends"])
        self.assertIn(asked, full_dependencies("deb"))
        self.assertTrue(validator.dependency_present(asked, "libwebkit2gtk-4.1-0"))

    def test_appimage_must_run_on_the_announced_glibc(self):
        for needed, accepted in ((b"GLIBC_2.35", True), (b"GLIBC_2.4", True), (b"GLIBC_2.38", False)):
            with self.subTest(needed=needed), tempfile.TemporaryDirectory() as tmp:
                root, control, expected = self.make_appimage_tree(Path(tmp))
                library = root / "usr/lib/libexample.so"
                write_elf(library)
                library.write_bytes(library.read_bytes() + needed + b"\0")
                # Text that only mentions a version asks for nothing.
                (root / "usr/lib/readme.txt").write_text("built with GLIBC_2.99")
                failed = self.failed(self.inspect(root, control, expected, "appimage"))
                self.assertEqual(set() if accepted else {"appimage:glibc"}, failed)

    def test_format_rejects_unrecognized_artifact(self):
        with self.assertRaises(ValueError):
            validator.kind_for(Path("candidate.tar.gz"))

if __name__ == "__main__":
    unittest.main()
