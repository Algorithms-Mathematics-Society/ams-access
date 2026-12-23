#!/usr/bin/env python3
"""The Mac update archive: packed here, unpacked and checked as the release does.

With --app it also takes a real app through the same round trip.
"""
import argparse
import gzip
import importlib.util
import io
import os
import plistlib
import subprocess
import sys
import tarfile
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace


def load(name):
    spec = importlib.util.spec_from_file_location(name.replace('-', '_'), Path(__file__).with_name(f'{name}.py'))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


packer = load('pack-macos-update')
verify = load('verify-macos-release')


def accept(command, **_kwargs):
    text = 'Identifier=com.ams.access\nTeamIdentifier=TEAM\nAuthority=Developer ID Application: AMS\n'
    return SimpleNamespace(returncode=0, stdout='', stderr=text)


def tree(app):
    """Every path below the app with what matters about it."""
    found = {}
    for path in sorted(app.rglob('*')):
        content = path.read_bytes() if path.is_file() else None
        found[str(path.relative_to(app))] = (bool(path.stat().st_mode & 0o100), content)
    return found


class UpdateArchive(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.dir = Path(temp.name)
        self.app = self.dir / 'built' / 'AMS Access.app'
        (self.app / 'Contents/MacOS').mkdir(parents=True)
        (self.app / 'Contents/MacOS/access').write_bytes(b'program')
        (self.app / 'Contents/MacOS/access').chmod(0o755)
        (self.app / 'Contents/CodeResources').write_bytes(b'notarization ticket')
        (self.app / 'Contents/Resources').mkdir()
        (self.app / 'Contents/Resources/model.json').write_bytes(b'{}')
        (self.app / 'Contents/Info.plist').write_bytes(plistlib.dumps({
            'CFBundleIdentifier': 'com.ams.access', 'CFBundleShortVersionString': '6.1.0',
            'CFBundleExecutable': 'access', 'LSMinimumSystemVersion': '12.0'}))

    def pack(self, arch='arm64'):
        return packer.pack(self.app, '6.1.0', arch, self.dir)

    def check(self, archive, run=accept, version='6.1.0', arch='arm64', minimum='12.0'):
        return verify.check_update(archive, version, arch, 'TEAM', run, minimum)

    def crafted(self, *members):
        """An archive with the right name and the given (TarInfo, bytes) members."""
        path = self.dir / packer.archive_name('6.1.0', 'arm64')
        with tarfile.open(path, 'w:gz') as archive:
            for info, data in members:
                info.size = len(data)
                archive.addfile(info, io.BytesIO(data))
        return path

    def test_each_processor_has_its_own_name(self):
        self.assertEqual('AMS.Access_6.1.0_aarch64.app.tar.gz', self.pack('arm64').name)
        self.assertEqual('AMS.Access_6.1.0_x86_64.app.tar.gz', self.pack('x86_64').name)

    def test_the_app_comes_back_as_it_went_in(self):
        archive = self.pack()
        out = self.dir / 'out'
        out.mkdir()
        app = verify.unpack_update(archive, out)
        self.assertEqual('AMS Access.app', app.name)
        self.assertEqual(tree(self.app), tree(app))

    def test_the_unpacked_app_passes_every_release_check(self):
        commands = []
        def native(command, **kwargs):
            commands.append(command)
            return accept(command, **kwargs)
        result = self.check(self.pack(), native)
        self.assertEqual('accepted', result['signature_and_gatekeeper'])
        self.assertTrue(any('stapler' in command for command in commands))
        # Checked in its own folder, never the app the build left behind.
        self.assertFalse(any(str(self.app) in command for command in commands))

    def test_wrong_name_version_or_minimum_system_stops_the_release(self):
        archive = self.pack()
        with self.assertRaisesRegex(ValueError, 'archive name'):
            self.check(archive, arch='x86_64')
        with self.assertRaisesRegex(ValueError, 'archive name'):
            self.check(archive, version='6.2.0')
        with self.assertRaisesRegex(ValueError, 'macOS 12.0'):
            self.check(archive, minimum='13.0')
        renamed = archive.rename(self.dir / packer.archive_name('6.2.0', 'arm64'))
        with self.assertRaisesRegex(ValueError, 'version'):
            self.check(renamed, version='6.2.0')

    def test_a_damaged_archive_is_refused(self):
        archive = self.pack()
        archive.write_bytes(archive.read_bytes()[:-40])
        with self.assertRaisesRegex(ValueError, 'damaged'):
            self.check(archive)
        archive.write_bytes(gzip.compress(b'not a tar file' * 100))
        with self.assertRaisesRegex(ValueError, 'damaged'):
            self.check(archive)

    def test_only_plain_files_of_one_app_are_unpacked(self):
        link = tarfile.TarInfo('AMS Access.app/link')
        link.type = tarfile.SYMTYPE
        link.linkname = 'Contents'
        file = tarfile.TarInfo
        cases = [
            ('leaves the app', [(file('AMS Access.app/../other'), b'')]),
            ('leaves the app', [(file('/AMS Access.app/file'), b'')]),
            ('not a file or folder', [(link, b'')]),
            ('side file', [(file('AMS Access.app/._Contents'), b'')]),
            ('twice', [(file('AMS Access.app/file'), b'1'), (file('AMS Access.app/file'), b'2')]),
            ('exactly one', [(file('AMS Access.app/file'), b''), (file('Other.app/file'), b'')]),
            ('exactly one', [(file('AMS Access/file'), b'')]),
            ('exactly one', []),
        ]
        for message, members in cases:
            with self.subTest(message=message), self.assertRaisesRegex(ValueError, message):
                self.check(self.crafted(*members))

    def test_a_link_in_the_app_leaves_no_archive(self):
        os.symlink('access', self.app / 'Contents/MacOS/link')
        with self.assertRaisesRegex(ValueError, 'not a file or folder'):
            self.pack()
        self.assertEqual([], list(self.dir.glob('*.tar.gz')))

    def test_an_existing_archive_is_not_replaced(self):
        archive = self.pack()
        before = archive.read_bytes()
        with self.assertRaises(FileExistsError):
            self.pack()
        self.assertEqual(before, archive.read_bytes())

    def test_command_line(self):
        command = [sys.executable, str(Path(packer.__file__)), '--app', str(self.app),
                   '--version', '6.1.0', '--arch', 'x86_64', '--out', str(self.dir)]
        done = subprocess.run(command, capture_output=True, text=True, check=True)
        self.assertEqual(str(self.dir / 'AMS.Access_6.1.0_x86_64.app.tar.gz'), done.stdout.strip())
        self.assertEqual(1, subprocess.run(command, capture_output=True, check=False).returncode)


class RealApp(unittest.TestCase):
    app = None

    def test_round_trip(self):
        if self.app is None:
            self.skipTest('no --app given')
        with tempfile.TemporaryDirectory() as directory:
            packed, out = Path(directory) / 'packed', Path(directory) / 'out'
            packed.mkdir()
            out.mkdir()
            archive = packer.pack(self.app, '0.0.0', 'arm64', packed)
            before = tree(self.app)
            self.assertTrue(before)
            self.assertEqual(before, tree(verify.unpack_update(archive, out)))


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--app', type=Path)
    options, rest = parser.parse_known_args()
    RealApp.app = options.app
    unittest.main(argv=[sys.argv[0], *rest])
