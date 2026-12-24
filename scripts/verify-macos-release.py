#!/usr/bin/env python3
"""Read-only macOS release gate. Never removes quarantine or changes trust settings."""
import argparse
import json
import plistlib
import subprocess
import sys
import tarfile
import tempfile
from pathlib import Path, PurePosixPath


def bundle_identity(app, expected_version):
    with (app / 'Contents/Info.plist').open('rb') as source:
        info = plistlib.load(source)
    if info.get('CFBundleIdentifier') != 'com.ams.access':
        raise ValueError('Unexpected bundle identifier')
    if info.get('CFBundleShortVersionString') != expected_version:
        raise ValueError('Bundle version does not match the release version')
    name = info.get('CFBundleExecutable')
    if not isinstance(name, str) or not name or Path(name).name != name or name in ('.', '..'):
        raise ValueError('Invalid executable name in Info.plist')
    executable = app / 'Contents/MacOS' / name
    if not executable.is_file() or not executable.resolve().is_relative_to(app.resolve()):
        raise ValueError('Bundle executable missing or points outside the app')
    return executable, info


def check(app, version, arch, team, run=subprocess.run, minimum_macos=None):
    executable, info = bundle_identity(app, version)
    # latest.json repeats this number, and an old Mac trusts it before it swaps
    # the app. The app itself must say the same.
    minimum = info.get('LSMinimumSystemVersion')
    if minimum_macos is not None and minimum != minimum_macos:
        raise ValueError(f'App needs macOS {minimum}, the release says {minimum_macos}')
    commands = [
        ['/usr/bin/lipo', str(executable), '-verify_arch', arch],
        ['/usr/bin/codesign', '--verify', '--deep', '--strict', '--verbose=2', str(app)],
        ['/usr/bin/codesign', '--display', '--verbose=4', str(app)],
        ['/usr/sbin/spctl', '--assess', '--type', 'execute', '--verbose=4', str(app)],
        # spctl may ask Apple online. A Mac without a connection needs the
        # ticket inside the app.
        ['/usr/bin/xcrun', 'stapler', 'validate', str(app)],
    ]
    for command in commands:
        result = run(command, capture_output=True, text=True, timeout=60, check=False)
        if result.returncode:
            tool = 'stapler' if 'stapler' in command else Path(command[0]).name
            raise ValueError(f'{tool} rejected the artifact: {result.stderr.strip() or result.stdout.strip()}')
        if '--display' in command:
            fields = result.stdout.splitlines() + result.stderr.splitlines()
            if f'TeamIdentifier={team}' not in fields:
                raise ValueError('Signing team does not match the release team')
            if 'Identifier=com.ams.access' not in fields:
                raise ValueError('Signing identifier does not match the application')
            if not any(line.startswith('Authority=Developer ID Application:') for line in fields):
                raise ValueError('Release must use Developer ID Application signing')
    return {'bundle_id': info['CFBundleIdentifier'], 'version': version, 'architecture': arch,
            'team': team, 'signature_and_gatekeeper': 'accepted',
            'native_launch_and_upgrade': 'requires manual GUI verification'}


def check_dmg(dmg, version, arch, team, run=subprocess.run, minimum_macos=None):
    """Inspect the shipped payload, not Tauri's deleted intermediate app."""
    with tempfile.TemporaryDirectory(prefix='ams-dmg-verify-') as directory:
        mount = Path(directory) / 'volume'
        mount.mkdir()
        mounted = False
        try:
            result = run(['/usr/bin/hdiutil', 'attach', '-readonly', '-nobrowse',
                          '-mountpoint', str(mount), str(dmg)],
                         capture_output=True, text=True, timeout=120, check=False)
            if result.returncode:
                raise ValueError(f'DMG mount failed: {result.stderr.strip()}')
            mounted = True
            apps = list(mount.glob('*.app'))
            if len(apps) != 1 or apps[0].is_symlink() or not apps[0].is_dir():
                raise ValueError('Expected exactly one real app bundle inside the DMG')
            return check(apps[0], version, arch, team, run, minimum_macos)
        finally:
            if mounted:
                result = run(['/usr/bin/hdiutil', 'detach', str(mount)],
                             capture_output=True, text=True, timeout=60, check=False)
                if result.returncode:
                    raise ValueError(f'DMG detach failed: {result.stderr.strip()}')


def unpack_update(archive, directory):
    """Unpack an update archive and return its app. Only plain files and folders of one app."""
    with tarfile.open(archive, 'r:gz') as source:
        members = source.getmembers()
        seen = set()
        for member in members:
            path = PurePosixPath(member.name)
            if path.is_absolute() or '..' in path.parts or not path.parts:
                raise ValueError(f'Archive path leaves the app: {member.name}')
            if not (member.isreg() or member.isdir()):
                raise ValueError(f'Archive holds something that is not a file or folder: {member.name}')
            if any(part.startswith('._') for part in path.parts):
                raise ValueError(f'Archive holds a macOS side file: {member.name}')
            if path in seen:
                raise ValueError(f'Archive holds a path twice: {member.name}')
            seen.add(path)
        roots = {path.parts[0] for path in seen}
        if len(roots) != 1 or not next(iter(roots)).endswith('.app'):
            raise ValueError('Expected exactly one app bundle in the update archive')
        safe = {'filter': 'data'} if hasattr(tarfile, 'data_filter') else {}
        source.extractall(directory, members=members, **safe)
    return Path(directory) / next(iter(roots))


def check_update(archive, version, arch, team, run=subprocess.run, minimum_macos=None):
    """Inspect the app that an installed copy would unpack and start."""
    processor = 'aarch64' if arch == 'arm64' else arch
    if archive.name != f'AMS.Access_{version}_{processor}.app.tar.gz':
        raise ValueError(f'Unexpected update archive name: {archive.name}')
    with tempfile.TemporaryDirectory(prefix='ams-update-verify-') as directory:
        try:
            app = unpack_update(archive, directory)
        except (tarfile.TarError, EOFError) as error:
            raise ValueError(f'Update archive is damaged: {error}') from error
        return check(app, version, arch, team, run, minimum_macos)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    artifact = parser.add_mutually_exclusive_group(required=True)
    artifact.add_argument('--app', type=Path)
    artifact.add_argument('--dmg', type=Path)
    artifact.add_argument('--update', type=Path, help='the .app.tar.gz made by pack-macos-update.py')
    parser.add_argument('--version', required=True)
    parser.add_argument('--arch', required=True, choices=['arm64', 'x86_64'])
    parser.add_argument('--team', required=True)
    parser.add_argument('--minimum-macos', help='the minimum macOS that the release announces')
    args = parser.parse_args()
    if sys.platform != 'darwin':
        parser.exit(2, 'Artifact verification requires macOS; no checks were performed.\n')
    if not args.team.strip():
        parser.exit(2, 'Expected Apple signing team is required.\n')
    try:
        if args.dmg:
            result = check_dmg(args.dmg.resolve(), args.version, args.arch, args.team,
                               minimum_macos=args.minimum_macos)
        elif args.update:
            result = check_update(args.update.resolve(), args.version, args.arch, args.team,
                                  minimum_macos=args.minimum_macos)
        else:
            result = check(args.app.resolve(), args.version, args.arch, args.team,
                           minimum_macos=args.minimum_macos)
    except (ValueError, OSError, subprocess.TimeoutExpired) as error:
        parser.exit(1, f'Mac release verification failed: {error}\n')
    print(json.dumps(result, indent=2))


if __name__ == '__main__':
    main()
