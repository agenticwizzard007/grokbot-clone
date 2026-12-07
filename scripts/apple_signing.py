"""Disposable signing keychains and crash recovery for Apple release jobs.

Security output/arguments and random passwords are never logged. Recovery journals
contain paths/settings only, never passwords, certificates or private keys.
"""
import json
import os
from pathlib import Path
import secrets
import shlex
import stat
import subprocess
import time

STATE = "keychain-state.json"
PASSWORD = "keychain-password.txt"


def security(*args):
    result = subprocess.run(["security", *map(str, args)], capture_output=True)
    if result.returncode:
        # A new keychain has no key ACLs yet. Repeat after Xcode creates keys.
        empty = (args[0] == "set-key-partition-list" and b"SecItemCopyMatching" in result.stderr
                 and b"The specified item could not be found in the keychain" in result.stderr)
        if not empty:
            raise RuntimeError(f"Temporary signing keychain operation failed (exit {result.returncode})")
    return result.stdout


def private_write(path, value):
    with open(path, "x", opener=lambda name, flags: os.open(name, flags, 0o600)) as output:
        output.write(value)
        output.flush()
        os.fsync(output.fileno())


def recovery_root(env):
    # Runner startup can empty RUNNER_TEMP before restore-stale is invoked.
    return Path(env["RUNNER_TEMP"]).resolve().parent / ".swarm-apple-keychain-recovery" if env.get("RUNNER_TEMP") else None


def journal_path(saved):
    root = saved.get("recovery_root")
    return Path(root) / (Path(saved["keychain"]).name + ".json") if root else None


def create(directory, run=None, recovery=None, initialize_partitions=True):
    run = run or security
    state = directory / STATE
    if state.exists():
        raise RuntimeError("Signing state already exists; restore it before continuing")
    previous = shlex.split(run("list-keychains", "-d", "user").decode())
    default = shlex.split(run("default-keychain", "-d", "user").decode())
    if len(default) != 1:
        raise RuntimeError("Could not record the previous default keychain")
    keychain = directory / ("signing-" + secrets.token_hex(16) + ".keychain-db")
    saved = {"keychain": str(keychain), "search_list": previous,
             "default_keychain": default[0], "created_ns": time.time_ns()}
    if recovery:
        recovery.mkdir(mode=0o700, exist_ok=True)
        info = recovery.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise RuntimeError("Unsafe keychain recovery directory")
        saved["recovery_root"] = str(recovery)
    encoded = json.dumps(saved)
    # Both copies exist before create-keychain can mutate account-wide preferences.
    private_write(state, encoded)
    journal = journal_path(saved)
    if journal:
        private_write(journal, encoded)
    password = secrets.token_urlsafe(32)
    private_write(directory / PASSWORD, password)
    run("create-keychain", "-p", password, keychain)
    run("set-keychain-settings", keychain)  # Disable sleep and timeout locking.
    run("unlock-keychain", "-p", password, keychain)
    run("default-keychain", "-d", "user", "-s", keychain)
    run("list-keychains", "-d", "user", "-s", keychain, *previous)
    if initialize_partitions:
        run("set-key-partition-list", "-S", "apple-tool:,apple:,codesign:", "-s", "-k", password, keychain)
    return keychain, password


def read_state(path):
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077 or info.st_size > 65536:
        raise RuntimeError("Unsafe keychain recovery state")
    saved = json.loads(path.read_text())
    if (not isinstance(saved.get("search_list"), list)
            or not all(isinstance(p, str) and p.startswith("/") for p in saved["search_list"])
            or ("default_keychain" in saved and not str(saved["default_keychain"]).startswith("/"))):
        raise RuntimeError("Invalid keychain recovery settings")
    return saved


def validate_keychain(saved, directory):
    keychain = Path(saved["keychain"])
    if keychain.parent != directory or not keychain.name.startswith("signing-") or not keychain.name.endswith(".keychain-db") or keychain.is_symlink():
        raise RuntimeError("Refusing to access a keychain outside the signing directory")
    return keychain


def partition(directory, run=None):
    run = run or security
    saved = read_state(directory / STATE)
    keychain = validate_keychain(saved, directory)
    if not keychain.is_file():
        raise RuntimeError("Temporary signing keychain is missing")
    password = (directory / PASSWORD).read_text()
    run("set-key-partition-list", "-S", "apple-tool:,apple:,codesign:", "-s", "-k", password, keychain)


def restore_saved(saved, directory, run):
    keychain = validate_keychain(saved, directory)
    errors = []
    commands = [("list-keychains", "-d", "user", "-s", *saved["search_list"])]
    if "default_keychain" in saved:  # Also recover pre-default-switch legacy state.
        commands.insert(0, ("default-keychain", "-d", "user", "-s", saved["default_keychain"]))
    for args in commands:
        try:
            run(*args)
        except Exception as error:
            errors.append(error)
    # Do not delete a keychain that may still be the account's default. Keep the
    # journal so always() cleanup or the next job can retry failed restoration.
    if errors:
        raise errors[0]
    if keychain.exists():
        run("delete-keychain", keychain)
        keychain.unlink(missing_ok=True)
    (directory / PASSWORD).unlink(missing_ok=True)
    (directory / STATE).unlink(missing_ok=True)


def restore(directory, run=None):
    state = directory / STATE
    if not state.exists():
        return
    saved = read_state(state)
    journal = journal_path(saved)
    if journal and journal.parent != recovery_root(os.environ):
        raise RuntimeError("Unexpected recovery journal location")
    restore_saved(saved, directory, run or security)
    if journal:
        journal.unlink(missing_ok=True)


def restore_stale(runner_temp, run=None):
    run = run or security
    runner_temp = runner_temp.resolve()
    recovery = recovery_root({"RUNNER_TEMP": str(runner_temp)})
    states = list(runner_temp.glob("swarm-apple-*/**/" + STATE))
    if recovery.exists():
        info = recovery.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise RuntimeError("Unsafe keychain recovery directory")
        states.extend(recovery.glob("signing-*.keychain-db.json"))
    saved_by_keychain = {}
    job_directories = set()
    for path in states:
        saved = read_state(path)
        keychain = Path(saved["keychain"])
        relative = keychain.resolve().relative_to(runner_temp)
        if not relative.parts[0].startswith("swarm-apple-"):
            raise RuntimeError("Recovery keychain is outside an Apple job")
        if path.parent != recovery and path != keychain.parent / STATE:
            raise RuntimeError("Recovery state does not belong to its keychain")
        journal = journal_path(saved)
        if journal and (journal.parent != recovery or (path.parent == recovery and path != journal)):
            raise RuntimeError("Unexpected recovery journal location")
        saved_by_keychain[str(keychain)] = saved
        job_directories.add(runner_temp / relative.parts[0])
    # Unwind nested interrupted jobs newest first, back to the original settings.
    for saved in sorted(saved_by_keychain.values(), key=lambda s: s.get("created_ns", 0), reverse=True):
        resolved = dict(saved)
        # Runner startup may have deleted a predecessor's temporary keychain too.
        # Restore its saved preferences instead of selecting a missing default.
        def existing_predecessors(paths, field, seen=()):
            result = []
            for path in paths:
                if path in saved_by_keychain and not Path(path).exists():
                    if path in seen:
                        raise RuntimeError("Cyclic keychain recovery state")
                    predecessor = saved_by_keychain[path]
                    previous = predecessor.get(field)
                    if previous is None:
                        raise RuntimeError("Missing predecessor keychain preferences")
                    result.extend(existing_predecessors(previous if isinstance(previous, list) else [previous], field, (*seen, path)))
                else:
                    result.append(path)
            return list(dict.fromkeys(result))
        if "default_keychain" in saved:
            resolved["default_keychain"] = existing_predecessors([saved["default_keychain"]], "default_keychain")[0]
        resolved["search_list"] = existing_predecessors(saved["search_list"], "search_list")
        restore_saved(resolved, Path(saved["keychain"]).parent, run)
        journal = journal_path(saved)
        if journal:
            journal.unlink(missing_ok=True)
    return job_directories


def remove_private_files(directory):
    """Wipe build/credential files, retaining only state needed for failed recovery."""
    import shutil
    keep = set()
    for state in directory.rglob(STATE):
        keep.add(state)
        try:
            saved = read_state(state)
            keep.add(validate_keychain(saved, state.parent))
        except (OSError, ValueError, RuntimeError, KeyError):
            # Preserve recovery evidence, but still wipe P12/API-key/password files.
            keep.update(state.parent.glob("signing-*.keychain-db"))
    for path in sorted(directory.rglob("*"), key=lambda p: len(p.parts), reverse=True):
        if path in keep or (path.is_dir() and any(path in item.parents for item in keep)):
            continue
        if path.is_dir() and not path.is_symlink():
            shutil.rmtree(path)
        else:
            path.unlink(missing_ok=True)
    if not keep:
        directory.rmdir()
