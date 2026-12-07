#!/usr/bin/env python3
"""Persistent CI keychain lifecycle. Never select or read a login/default keychain."""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import secrets
import signal
import shlex
import stat
import subprocess
import sys
import tempfile

import apple_signing

ROOT = Path(__file__).resolve().parents[1]
CACHE = Path.home() / '.swarm-ci-signing'
PROFILE_DIRS = ('Library/MobileDevice/Provisioning Profiles', 'Library/Developer/Xcode/UserData/Provisioning Profiles')


def command(*args):
    if args[0] != 'security':
        raise RuntimeError('Only CI security commands are permitted')
    return apple_signing.security(*args[1:])


def private_directory(path):
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    info = path.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise RuntimeError('Signing directory must be owned by the runner and mode 0700')


def private_read(path):
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise RuntimeError('Signing state must be owned by the runner and mode 0600')
    return path.read_text()


def write_json(path, value):
    descriptor, temporary = tempfile.mkstemp(prefix='.state-', dir=path.parent)
    try:
        with os.fdopen(descriptor, 'w') as output:
            json.dump(value, output)
            output.flush(); os.fsync(output.fileno())
        os.replace(temporary, path)
    finally:
        Path(temporary).unlink(missing_ok=True)


def state_path(cache):
    return cache / 'active-job.json'


def replace_cache(cache, saved, run=command):
    # Only this one persistent CI keychain can be reset. Never revoke Apple certs.
    if cache != Path.home() / '.swarm-ci-signing':
        raise RuntimeError('Refusing keychain recovery outside the dedicated CI cache')
    private_directory(cache)
    keychain = cache / 'swarm-ci.keychain-db'
    if keychain.is_symlink():
        raise RuntimeError('CI keychain must not be a symlink')
    run('security', 'list-keychains', '-d', 'user', '-s', *saved['search_list'])
    if keychain.exists():
        run('security', 'delete-keychain', keychain)
    password = secrets.token_urlsafe(32)
    descriptor, temporary = tempfile.mkstemp(prefix='.password-', dir=cache)
    try:
        with os.fdopen(descriptor, 'w') as output:
            output.write(password); output.flush(); os.fsync(output.fileno())
        os.replace(temporary, cache / 'keychain-password.txt')
    finally:
        Path(temporary).unlink(missing_ok=True)
    run('security', 'create-keychain', '-p', password, keychain)
    write_json(cache / 'state.json', {'certificates': {}})
    print('::warning::Recreated only the CI signing keychain after a missing or rejected stored password. Apple certificates/profiles were not revoked or deleted.', file=sys.stderr)
    return password


def unlock_cache(cache, run=command, bootstrap=False):
    private_directory(cache)
    saved = json.loads(private_read(state_path(cache)))
    keychain = cache / 'swarm-ci.keychain-db'
    if saved.get('keychain') != str(keychain) or keychain.is_symlink():
        raise RuntimeError('Unexpected CI signing keychain')
    password_file = cache / 'keychain-password.txt'
    reset = not keychain.exists() or not password_file.exists() or password_file.stat().st_size == 0
    if not reset:
        password = apple_signing.private_password(password_file)
        try:
            apple_signing.unlock(keychain, password, run=lambda *args: run('security', *args))
        except apple_signing.KeychainUnlockError:
            reset = True
    if reset:
        password = replace_cache(cache, saved, run)
        apple_signing.unlock(keychain, password, run=lambda *args: run('security', *args))
        if not bootstrap:
            # An existing signing plan points to the old identity. Stop before any
            # archive/export and let the next bootstrap select/create fresh certs.
            raise RuntimeError('CI keychain recovered. Rerun the job to bootstrap distribution identities before signing.')
    run('security', 'list-keychains', '-d', 'user', '-s', keychain, *saved['search_list'])
    return keychain


def begin(cache, job, run=command):
    private_directory(cache)
    if state_path(cache).exists():
        raise RuntimeError('A previous CI signing job needs restore-stale before setup')
    keychain = cache / 'swarm-ci.keychain-db'
    previous = shlex.split(run('security', 'list-keychains', '-d', 'user').decode())
    # A stale CI entry must not be restored after the job, even if its journal was lost.
    previous = [p for p in previous if p != str(keychain)]
    saved = {'search_list': previous, 'keychain': str(keychain), 'job': str(job), 'profiles': []}
    write_json(state_path(cache), saved)
    write_json(job / 'ci-signing-state.json', saved)
    return unlock_cache(cache, run, bootstrap=True)


def install_profile(cache, source, platform, uuid, profile_dirs=None):
    # Link a staged file atomically, recording its inode before publication. This
    # lets cleanup identify only our installation even after a killed process.
    import re
    if platform not in ('ios', 'mac') or not re.fullmatch(r'[A-Za-z0-9-]{8,64}', uuid):
        raise RuntimeError('Invalid profile destination')
    state = json.loads(private_read(state_path(cache)))
    data = source.read_bytes()
    directories = profile_dirs or [Path.home() / p for p in PROFILE_DIRS]
    for index, parent in enumerate(directories):
        parent.mkdir(parents=True, exist_ok=True)
        suffix = '.provisionprofile' if platform == 'mac' and index == 1 else '.mobileprovision'
        destination = parent / (uuid + suffix)
        if destination.exists() or destination.is_symlink():
            if destination.is_symlink() or destination.read_bytes() != data:
                raise RuntimeError('An existing provisioning profile conflicts with the CI profile; it was not overwritten')
            continue
        descriptor, staged = tempfile.mkstemp(prefix='.swarm-ci-', dir=parent)
        staged = Path(staged)
        with os.fdopen(descriptor, 'wb') as output:
            output.write(data); output.flush(); os.fsync(output.fileno())
        info = staged.stat()
        entry = {'path': str(destination), 'staged': str(staged), 'device': info.st_dev,
                 'inode': info.st_ino, 'sha256': hashlib.sha256(data).hexdigest()}
        state['profiles'].append(entry)
        write_json(state_path(cache), state)
        job = Path(state['job'])
        if job.is_dir():
            write_json(job / 'profiles-installed.json', state['profiles'])
        try:
            os.link(staged, destination)
        finally:
            staged.unlink(missing_ok=True)


def restore(cache, run=command):
    if not cache.exists():
        return
    private_directory(cache)
    path = state_path(cache)
    if not path.exists():
        # Recover a pre-journal run without touching any personal keychain.
        keychain = cache / 'swarm-ci.keychain-db'
        if keychain.is_symlink():
            raise RuntimeError('CI keychain must not be a symlink')
        previous = shlex.split(run('security', 'list-keychains', '-d', 'user').decode())
        if str(keychain) in previous:
            run('security', 'list-keychains', '-d', 'user', '-s', *[p for p in previous if p != str(keychain)])
        if keychain.exists():
            run('security', 'lock-keychain', keychain)
        return
    state = json.loads(private_read(path))
    keychain = cache / 'swarm-ci.keychain-db'
    if state.get('keychain') != str(keychain) or keychain.is_symlink():
        raise RuntimeError('Unexpected persistent signing keychain')
    previous = state.get('search_list')
    if not isinstance(previous, list) or not all(isinstance(p, str) and p.startswith('/') for p in previous):
        raise RuntimeError('Invalid saved keychain search list')
    previous = [p for p in previous if p != str(keychain)]
    errors = []
    for args in [('security', 'list-keychains', '-d', 'user', '-s', *previous),
                 ('security', 'lock-keychain', keychain)]:
        try:
            if args[1] != 'lock-keychain' or keychain.exists():
                run(*args)
        except Exception as error:
            errors.append(error)
    spec = importlib.util.spec_from_file_location('apple_runner', ROOT / 'scripts/apple-runner.py')
    runner = importlib.util.module_from_spec(spec); spec.loader.exec_module(runner)
    try:
        runner.cleanup_installed_profiles(state.get('profiles', []))
    except Exception as error:
        errors.append(error)
    if errors:
        raise errors[0]  # Keep the journal for the next restore-stale attempt.
    path.unlink()


def main():
    action = sys.argv[1]
    if action in ('restore', 'restore-stale'):
        restore(CACHE)
    elif action == 'unlock':
        unlock_cache(CACHE)
    elif action == 'begin':
        job = Path(os.environ['APPLE_RUN_TEMP']).resolve()
        if not (job / '.swarm-apple-job').is_file():
            raise RuntimeError('Signing needs the private Apple job directory')
        print(json.dumps({'keychain': str(begin(CACHE, job)), 'cache': str(CACHE)}))
    elif action == 'install-profile':
        install_profile(CACHE, Path(sys.argv[2]), sys.argv[3], sys.argv[4])
    else:
        raise RuntimeError('Unknown CI signing action')


if __name__ == '__main__':
    for sig in (signal.SIGINT, signal.SIGTERM):
        signal.signal(sig, lambda *_: sys.exit(130))
    try:
        main()
    except Exception as error:
        # Only our controlled errors are logged, never subprocess output or secrets.
        message = str(error) if isinstance(error, RuntimeError) else 'CI signing filesystem operation failed'
        print('::error::' + message, file=sys.stderr)
        sys.exit(1)
