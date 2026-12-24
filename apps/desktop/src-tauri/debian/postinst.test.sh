#!/bin/sh
# Safe packaging regression checks: a generated copy writes only below a
# temporary root and uses an isolated PATH. Never run the real postinst.
set -eu
SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
python3 - "$SCRIPT_DIR/postinst" <<'PY'
from pathlib import Path
import os
import stat
import subprocess
import sys
import tempfile

source = Path(sys.argv[1]).read_text()
with tempfile.TemporaryDirectory(prefix="ams-postinst-review-") as work:
    root = Path(work)
    mock = root / "bin"
    mock.mkdir()

    # Only the generated fixture sees this path. The source script is never
    # invoked, and every absolute package path is redirected below root.
    fixture = source
    for old, new in (
        ("/etc/", str(root / "etc") + "/"),
        ("/run/", str(root / "run") + "/"),
        ("/usr/lib/AMS Access/", str(root / "AMS Access") + "/"),
        ("/usr/local/lib/", str(root / "local") + "/"),
    ):
        fixture = fixture.replace(old, new)
    script = root / "postinst"
    script.write_text(fixture)
    script.chmod(0o755)

    for name in ("cat", "chmod", "cmp", "cp", "dirname", "mkdir", "mv", "rm", "timeout"):
        candidate = Path("/usr/bin") / name
        if not candidate.exists():
            candidate = Path("/bin") / name
        (mock / name).symlink_to(candidate)

    udev_driver = f'''#!{sys.executable}
import os, sys
from pathlib import Path
root = Path(os.environ["FIXTURE_ROOT"])
with (root / "calls").open("a") as log:
    log.write("udevadm " + " ".join(sys.argv[1:]) + "\\n")
sys.exit(int(os.environ.get("UDEV_EXIT", "0")))
'''
    udevadm = mock / "udevadm"
    udevadm.write_text(udev_driver)
    udevadm.chmod(0o755)

    systemctl = mock / "systemctl"
    systemctl.write_text(
        udev_driver.replace("udevadm ", "systemctl ").replace("UDEV_EXIT", "SYSTEMCTL_EXIT")
    )
    systemctl.chmod(0o755)

    rule = root / "etc/udev/rules.d/70-ams-access-camera.rules"
    expected = (
        "# AMS Access, grant session user access to webcam for proctoring camera check.\n"
        'SUBSYSTEM=="video4linux", TAG+="uaccess"\n'
    )

    def reset():
        if rule.exists():
            rule.unlink()
        (root / "calls").write_text("")

    def run(action, *, with_udev=True, udev_exit=0, systemctl_exit=0):
        path = str(mock)
        hidden = None
        if not with_udev:
            hidden = udevadm.with_name("udevadm.hidden")
            udevadm.rename(hidden)
        try:
            env = dict(
                os.environ,
                PATH=path,
                FIXTURE_ROOT=str(root),
                UDEV_EXIT=str(udev_exit),
                SYSTEMCTL_EXIT=str(systemctl_exit),
            )
            return subprocess.run(
                ["/bin/sh", str(script), action],
                env=env,
                capture_output=True,
                text=True,
                timeout=5,
            )
        finally:
            if hidden is not None:
                hidden.rename(udevadm)

    # Debian configure and RPM install/upgrade numeric hooks share the install
    # behavior. A restrictive umask must not change the final public rule mode.
    for action in ("configure", "1", "2"):
        reset()
        old_umask = os.umask(0o077)
        try:
            result = run(action)
        finally:
            os.umask(old_umask)
        assert result.returncode == 0, (action, result.stdout, result.stderr)
        assert rule.read_text() == expected, action
        assert stat.S_IMODE(rule.stat().st_mode) == 0o644, action
        assert (root / "calls").read_text().splitlines() == [
            "udevadm control --reload-rules",
            "udevadm trigger --subsystem-match=video4linux",
        ], action

    # Minimal/container images without udev still configure successfully.
    reset()
    result = run("configure", with_udev=False)
    assert result.returncode == 0, result.stderr
    assert rule.read_text() == expected
    assert (root / "calls").read_text() == ""

    # A present but unusable udev daemon is best-effort; package configuration
    # succeeds and retains the correctly installed rule.
    reset()
    result = run("configure", udev_exit=1)
    assert result.returncode == 0, result.stderr
    assert rule.read_text() == expected
    assert len((root / "calls").read_text().splitlines()) == 2

    for action in ("abort-upgrade", "abort-remove", "abort-deconfigure"):
        reset()
        result = run(action)
        assert result.returncode == 0, (action, result.stderr)
        assert not rule.exists(), action
        assert (root / "calls").read_text() == "", action

    reset()
    result = run("unknown")
    assert result.returncode != 0
    assert "unknown argument" in result.stderr
    assert not rule.exists()
    assert (root / "calls").read_text() == ""

    # The network helper of an earlier version is brought up to date.
    packaged = root / "AMS Access/helpers"
    packaged.mkdir(parents=True)
    (packaged / "ams-access-networkhelper").write_text("new helper")
    (packaged / "ams-proctor-helper.service").write_text("new unit")
    helper = root / "local/ams-access/ams-access-networkhelper"
    unit = root / "etc/systemd/system/ams-proctor-helper.service"

    def helper_calls():
        calls = (root / "calls").read_text().splitlines()
        return [call for call in calls if call.startswith("systemctl ")]

    # Nobody agreed to one on this computer.
    reset()
    result = run("configure")
    assert result.returncode == 0, result.stderr
    assert not helper.exists() and not unit.exists()
    assert helper_calls() == []

    helper.parent.mkdir(parents=True)
    unit.parent.mkdir(parents=True)
    restart = [
        "systemctl daemon-reload",
        "systemctl try-restart ams-proctor-helper.service",
    ]
    for action in ("configure", "2"):
        reset()
        helper.write_text("old helper")
        unit.write_text("old unit")
        old_umask = os.umask(0o077)
        try:
            result = run(action)
        finally:
            os.umask(old_umask)
        assert result.returncode == 0, (action, result.stderr)
        assert helper.read_text() == "new helper", action
        assert unit.read_text() == "new unit", action
        assert stat.S_IMODE(helper.stat().st_mode) == 0o755, action
        assert stat.S_IMODE(unit.stat().st_mode) == 0o644, action
        assert helper_calls() == restart, action
        assert [p.name for p in helper.parent.iterdir()] == [helper.name], action

    # The same one again: a running helper is left alone.
    reset()
    result = run("configure")
    assert result.returncode == 0, result.stderr
    assert helper_calls() == []

    # A package built without the real files brings empty ones. They never
    # replace what works.
    for name in ("ams-access-networkhelper", "ams-proctor-helper.service"):
        reset()
        helper.write_text("old helper")
        unit.write_text("old unit")
        content = (packaged / name).read_text()
        (packaged / name).write_text("")
        result = run("configure")
        (packaged / name).write_text(content)
        assert result.returncode == 0, (name, result.stderr)
        assert helper.read_text() == "old helper", name
        assert unit.read_text() == "old unit", name
        assert helper_calls() == [], name

    # A system service that does not answer does not fail the installation.
    reset()
    helper.write_text("old helper")
    result = run("configure", systemctl_exit=1)
    assert result.returncode == 0, result.stderr
    assert "could not be updated" in result.stderr
    assert rule.read_text() == expected

    print("postinst: 16 mocked scenarios passed; no host udev or filesystem paths used")
PY
