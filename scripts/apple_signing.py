"""Temporary keychains shared by the Apple release lanes.

Never log security output or arguments: they can contain signing credentials.
The saved search list contains paths only, not keychain contents.
"""
import json
from pathlib import Path
import secrets
import shlex
import subprocess


def security(*args):
    result = subprocess.run(["security", *map(str, args)], capture_output=True)
    if result.returncode:
        raise RuntimeError(f"Temporary signing keychain operation failed (exit {result.returncode})")
    return result.stdout


def create(directory, run=None):
    run = run or security
    state = directory / "keychain-state.json"
    if state.exists():
        raise RuntimeError("Signing state already exists; restore it before continuing")
    previous = shlex.split(run("list-keychains", "-d", "user").decode())
    keychain = directory / ("signing-" + secrets.token_hex(16) + ".keychain-db")
    # Persist recovery information before create-keychain, which also changes the list.
    state.write_text(json.dumps({"keychain": str(keychain), "search_list": previous}))
    state.chmod(0o600)
    password = secrets.token_urlsafe(32)
    run("create-keychain", "-p", password, keychain)
    run("set-keychain-settings", "-lut", "21600", keychain)
    run("unlock-keychain", "-p", password, keychain)
    # Only CI identities are visible while signing. Do not open the owner's keychains.
    run("list-keychains", "-d", "user", "-s", keychain)
    return keychain, password


def restore(directory, run=None):
    run = run or security
    state = directory / "keychain-state.json"
    if not state.exists():
        return
    saved = json.loads(state.read_text())
    keychain = Path(saved["keychain"])
    if keychain.parent != directory or not keychain.name.startswith("signing-"):
        raise RuntimeError("Refusing to delete a keychain outside the signing directory")
    try:
        if keychain.exists():
            run("delete-keychain", keychain)
    finally:
        # Also restore if creation, import, signing, or deletion failed.
        run("list-keychains", "-d", "user", "-s", *saved["search_list"])
    state.unlink()
