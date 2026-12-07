#!/usr/bin/env python3
"""Bounded native-tool diagnostics; never emit credential arguments or key material."""
import json
import os
from pathlib import Path
import re
import sys

_SECRET_VALUES = set()


def credential_indices(argv):
    tool = Path(str(argv[0])).name if argv else ''
    operation = str(argv[1]) if len(argv) > 1 else ''
    flags = {'--password', '--passphrase', '--token', '--key', '--key-id', '--issuer',
             '--apiKey', '--apiIssuer', '-apiKey', '-apiIssuer', '-passin', '-passout'}
    if tool == 'security':
        if operation in ('create-keychain', 'unlock-keychain', 'set-keychain-password'):
            flags.update(('-p', '-o'))
        if operation == 'import': flags.add('-P')
        if operation == 'set-key-partition-list': flags.add('-k')
    return {i + 1 for i, arg in enumerate(argv[:-1]) if str(arg) in flags}


def remember_secrets(argv=(), env=None, values=()):
    env = os.environ if env is None else env
    candidates = list(values) + [env[k] for k in env if re.search(r'key|pass|token|secret|credential|issuer', k, re.I)]
    candidates += [argv[i] for i in credential_indices(argv)]
    candidates += [str(arg).split('=', 1)[1] for arg in argv if re.match(r'^--?(?:.*(?:password|passphrase|token|secret)|apiKey|apiIssuer|key|key-id|issuer)=', str(arg), re.I)]
    for value in candidates:
        if value:
            text = str(value)
            _SECRET_VALUES.update([text, *text.splitlines()])
    _SECRET_VALUES.discard('')


def diagnostic(argv, stderr, env=None, values=()):
    env = os.environ if env is None else env
    argv = list(map(str, argv))
    remember_secrets(argv, env, values)
    secrets = sorted(_SECRET_VALUES, key=len, reverse=True)

    def sanitize(value, lines=False):
        text = value.decode(errors='replace') if isinstance(value, bytes) else str(value or '')
        text = re.sub(r'-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----', '[REDACTED]', text)
        text = re.sub(r'\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b', '[REDACTED]', text)
        for secret in secrets: text = text.replace(secret, '[REDACTED]')
        for home in (env.get('HOME'), str(Path.home())):
            if home and home != '/': text = text.replace(home, '[HOME]')
        text = re.sub(r'/+(?:Users|home)/[^/\s"\'<>]+', '[HOME]', text)
        if lines:
            # Keep operational terms such as SecKeychainItemImport and "keychain
            # is locked" useful, while omitting lines that label credential values.
            text = '\n'.join('[REDACTED]' if re.search(r'\b(?:private[ _-]?key|password|passphrase|token|secret|authorization|key(?:[ _-]?id)?)\b', line, re.I) else line for line in text.splitlines())
        return text

    indices = credential_indices(argv)
    # Keep the subcommand/flag names exact; redact the credential values they carry.
    arguments = ['[REDACTED]' if i in indices else sanitize(arg) for i, arg in enumerate(argv)]
    for i, arg in enumerate(argv):
        if re.match(r'^--?(?:.*(?:password|passphrase|token|secret)|apiKey|apiIssuer|key|key-id|issuer)=', arg, re.I):
            arguments[i] = arg.split('=', 1)[0] + '=[REDACTED]'
    tail = '\n'.join(sanitize(stderr, lines=True).splitlines()[-20:])[-4096:]
    return {'command': arguments, 'stderrTail': tail}


def failure(argv, result):
    return f'{Path(str(argv[0])).name} failed (exit {result.returncode}): ' + json.dumps(diagnostic(argv, result.stderr))


if __name__ == '__main__':
    try:
        request = json.load(sys.stdin)
        print(json.dumps(diagnostic(request['argv'], request.get('stderr'), request.get('env'), request.get('secrets', []))))
    except Exception:
        # A diagnostic failure must never fall back to raw input or a traceback.
        print(json.dumps({'detail': 'Sanitized native-tool diagnostic unavailable.'}))
