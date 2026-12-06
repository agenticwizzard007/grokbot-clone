#!/usr/bin/env python3
"""Remove release secret values from native-tool output before logging it."""
import base64
import os
from pathlib import Path
import sys

names = ("APPLE_TEAM_ID", "APP_STORE_CONNECT_KEY_ID", "APP_STORE_CONNECT_ISSUER_ID", "APP_STORE_CONNECT_KEY_P8")
values = [os.environ[name] for name in names if os.environ.get(name)]
encoded_key = os.environ.get("APP_STORE_CONNECT_KEY_P8")
if encoded_key:
    try:
        values.append(base64.b64decode(encoded_key, validate=True).decode())
    except (ValueError, UnicodeError):
        pass
key_path = os.environ.get("ASC_KEY_PATH")
if key_path:
    # Xcode has the key file, while this filter need not inherit the encoded secret.
    values.append(Path(key_path).read_text())
parts = sorted({part for value in values for part in [value, *value.splitlines()] if part}, key=len, reverse=True)
for line in sys.stdin:
    for part in parts:
        line = line.replace(part, "[REDACTED]")
    sys.stdout.write(line)
    sys.stdout.flush()
