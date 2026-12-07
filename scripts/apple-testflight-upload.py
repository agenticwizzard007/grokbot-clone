#!/usr/bin/env python3
"""Upload a locally exported distribution package. Output must pass the redactor."""
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys


def unlock(env, run):
    result = run(['python3', str(Path(__file__).with_name('apple-signing-keychain.py')), 'unlock'],
                 env=env, stdin=subprocess.DEVNULL, capture_output=True, timeout=120)
    if result.returncode:
        raise RuntimeError('CI keychain unlock failed; rerun bootstrap before uploading. No upload was attempted.')


def uploader(run=subprocess.run):
    # Choose before attempting any upload. Never fall back after an uncertain upload.
    if run(['xcrun', 'altool', '--help'], capture_output=True, stdin=subprocess.DEVNULL, timeout=120).returncode == 0:
        return ['xcrun', 'altool']
    if run(['xcrun', 'iTMSTransporter', '-help'], capture_output=True, stdin=subprocess.DEVNULL, timeout=120).returncode == 0:
        return ['xcrun', 'iTMSTransporter']
    raise RuntimeError('Neither altool nor iTMSTransporter is available in the selected Xcode')


def upload(platform, env=os.environ, run=subprocess.run):
    if platform not in ('ios', 'macos'):
        raise RuntimeError('Upload platform must be ios or macos')
    job = Path(env['APPLE_RUN_TEMP']).resolve()
    if not (job / '.swarm-apple-job').is_file():
        raise RuntimeError('Upload needs the private Apple job directory')
    packages = list((job / 'export').glob('*.ipa' if platform == 'ios' else '*.pkg'))
    if len(packages) != 1 or packages[0].is_symlink() or not packages[0].is_file():
        raise RuntimeError('Expected exactly one exported distribution package')
    key_id, issuer = env['APP_STORE_CONNECT_KEY_ID'], env['APP_STORE_CONNECT_ISSUER_ID']
    if not re.fullmatch(r'[A-Za-z0-9]+', key_id):
        raise RuntimeError('Invalid App Store Connect key ID format')
    unlock(env, run)
    tool = uploader(run)
    directory = job / 'private_keys'
    directory.mkdir(mode=0o700, exist_ok=True)
    key = directory / ('AuthKey_' + key_id + '.p8')
    created = False
    try:
        # Always use our job's key, before either tool can search a personal directory.
        with open(key, 'xb', opener=lambda name, flags: os.open(name, flags, 0o600)) as output:
            created = True
            with open(env['ASC_KEY_PATH'], 'rb') as source:
                shutil.copyfileobj(source, output)
        args = (['--upload-app', '--type', platform, '--file', str(packages[0]), '--apiKey', key_id, '--apiIssuer', issuer]
                if tool[-1] == 'altool' else
                ['-m', 'upload', '-assetFile', str(packages[0]), '-apiKey', key_id, '-apiIssuer', issuer])
        unlock(env, run)
        result = run(tool + args, cwd=job, env={**env, 'API_PRIVATE_KEYS_DIR': str(directory)},
                     stdout=subprocess.PIPE, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL, timeout=1800)
        # The workflow redacts Apple's response before it reaches logs.
        sys.stdout.buffer.write(result.stdout or b''); sys.stdout.flush()
        if result.returncode:
            raise RuntimeError('Apple upload failed or has an uncertain outcome; no second uploader was attempted')
    finally:
        if created:
            key.unlink(missing_ok=True)


if __name__ == '__main__':
    try:
        upload(sys.argv[1])
    except Exception as error:
        message = str(error) if isinstance(error, RuntimeError) else 'TestFlight uploader setup failed; raw exception omitted'
        print('::error::' + message, file=sys.stderr)
        sys.exit(1)
