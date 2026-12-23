#!/usr/bin/env python3
"""Pack the finished Mac app into the archive an installed app updates from.

Tauri would name the archives of both processors alike, so one would replace
the other on the release. The app goes in as it is, after signing, notarization
and stapling: this script changes nothing inside it.
"""
import argparse
import tarfile
from pathlib import Path

# As GitHub stores the name: a blank would become a dot there.
PROCESSORS = {'arm64': 'aarch64', 'x86_64': 'x86_64'}


def archive_name(version, arch):
    return f'AMS.Access_{version}_{PROCESSORS[arch]}.app.tar.gz'


def member(info):
    # The updater unpacks files and folders. A link could point outside the
    # app, and our app has none, so one that appears stops the release.
    if not (info.isreg() or info.isdir()):
        raise ValueError(f'The app holds something that is not a file or folder: {info.name}')
    info.uid = info.gid = 0
    info.uname = info.gname = ''
    return info


def pack(app, version, arch, out):
    if app.is_symlink() or not app.is_dir() or app.suffix != '.app':
        raise ValueError(f'Not an app bundle: {app}')
    target = out / archive_name(version, arch)
    # Python's tar writes contents and modes only, never the "._" side files
    # that the system tar adds for extended attributes.
    archive = tarfile.open(target, 'x:gz')
    try:
        with archive:
            archive.add(app, arcname=app.name, filter=member)
    except BaseException:
        target.unlink(missing_ok=True)
        raise
    return target


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--app', type=Path, required=True)
    parser.add_argument('--version', required=True)
    parser.add_argument('--arch', required=True, choices=sorted(PROCESSORS))
    parser.add_argument('--out', type=Path, required=True, help='folder for the archive')
    args = parser.parse_args()
    try:
        print(pack(args.app, args.version, args.arch, args.out))
    except (ValueError, OSError) as error:
        parser.exit(1, f'Mac update archive failed: {error}\n')


if __name__ == '__main__':
    main()
