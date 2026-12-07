"""Noninteractive CI keychain operations. Never select or inspect a login keychain."""
import json
import os
from pathlib import Path
import secrets
import shlex
import stat
import subprocess
import apple_tool_diagnostics


class SecurityCommandError(RuntimeError):
    pass


class KeychainUnlockError(SecurityCommandError):
    pass


def security(*args):
    argv = ['security', *map(str, args)]
    apple_tool_diagnostics.remember_secrets(argv)
    try:
        result = subprocess.run(argv, capture_output=True,
                                stdin=subprocess.DEVNULL, timeout=120)
    except subprocess.TimeoutExpired as error:
        detail = json.dumps(apple_tool_diagnostics.diagnostic(argv, error.stderr))
        raise RuntimeError('CI security command timed out after 120s; no interactive input is allowed. Restore CI signing state and rerun bootstrap. ' + detail) from None
    except OSError as error:
        raise RuntimeError('CI security could not start: ' + json.dumps(apple_tool_diagnostics.diagnostic(argv, str(error)))) from None
    if result.returncode:
        output = (result.stdout + result.stderr).decode(errors='replace')
        interaction = any(value.lower() in output.lower() for value in ('User interaction is not allowed', 'errSecInteractionNotAllowed', 'errSecInternalComponent'))
        message = ('CI security refused noninteractive access. Restore CI signing state and rerun bootstrap; never enter a login-keychain password.'
                   if interaction else f'CI security {args[0]} failed (exit {result.returncode}); no interactive input is allowed.')
        error = KeychainUnlockError if args[0] == 'unlock-keychain' else SecurityCommandError
        raise error(message + ' ' + json.dumps(apple_tool_diagnostics.diagnostic(argv, result.stderr)))
    return result.stdout


def private_password(file):
    info = file.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise RuntimeError('CI signing password must be an owned mode-0600 regular file')
    password = file.read_text()
    if not password:
        raise RuntimeError('CI signing password file is empty')
    return password


def unlock(keychain, password, run=None):
    run = run or security
    # Setting attributes of a LOCKED keychain can itself prompt. Explicitly unlock
    # first, then set the six-hour window, then confirm it is unlocked for the caller.
    run('unlock-keychain', '-p', password, keychain)
    run('set-keychain-settings', '-lut', '21600', keychain)
    run('unlock-keychain', '-p', password, keychain)


def unlock_file(keychain, file, run=None):
    unlock(keychain, private_password(file), run=run)


def create(directory, run=None):
    run = run or security
    state = directory / 'keychain-state.json'
    if state.exists():
        raise RuntimeError('Signing state already exists; restore it before continuing')
    previous = shlex.split(run('list-keychains', '-d', 'user').decode())
    keychain = directory / ('signing-' + secrets.token_hex(16) + '.keychain-db')
    state.write_text(json.dumps({'keychain': str(keychain), 'search_list': previous}))
    state.chmod(0o600)
    password = secrets.token_urlsafe(32)
    password_file = directory / 'keychain-password.txt'
    with open(password_file, 'x', opener=lambda name, flags: os.open(name, flags, 0o600)) as output:
        output.write(password)
    run('create-keychain', '-p', password, keychain)
    unlock(keychain, password, run=run)
    run('list-keychains', '-d', 'user', '-s', keychain, *[p for p in previous if p != str(keychain)])
    return keychain, password


def restore(directory, run=None):
    run = run or security
    state = directory / 'keychain-state.json'
    if not state.exists():
        return
    saved = json.loads(state.read_text())
    keychain = Path(saved['keychain'])
    if keychain.parent != directory or not keychain.name.startswith('signing-') or keychain.is_symlink():
        raise RuntimeError('Refusing to delete a keychain outside the signing directory')
    try:
        if keychain.exists():
            # Lock/delete require no password and never unlock a personal keychain.
            try:
                run('lock-keychain', keychain)
            finally:
                run('delete-keychain', keychain)
    finally:
        run('list-keychains', '-d', 'user', '-s', *saved['search_list'])
    state.unlink()
    (directory / 'keychain-password.txt').unlink(missing_ok=True)
