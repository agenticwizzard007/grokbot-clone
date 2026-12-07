#!/usr/bin/env python3
"""Mac release policy and signing. No third-party Python dependencies.

Build/staging is deliberately outside the credentialed step. All subprocesses
use argument arrays; credential-bearing command lines are never logged.
"""
import argparse
import base64
import datetime as dt
import hashlib
import json
import os
from pathlib import Path
import plistlib
import re
import shutil
import signal
import subprocess
import sys
import tempfile
from urllib.parse import urlsplit
from urllib.request import urlopen

TEAM = "A77YW376ZH"
BUNDLE = "so.swarms.app.macos"
LEGACY_SECRET_NAMES = ("APPLE_DEVELOPER_ID_P12", "APPLE_DEVELOPER_ID_P12_PASSWORD",
                "APPLE_DEVELOPER_ID_PROFILE", "APPLE_ASC_KEY_ID", "APPLE_ASC_ISSUER_ID",
                "APPLE_ASC_PRIVATE_KEY")
SIGNING_SECRET_NAMES = ("APPLE_TEAM_ID", "APP_STORE_CONNECT_KEY_ID", "APP_STORE_CONNECT_ISSUER_ID",
                        "APP_STORE_CONNECT_KEY_P8", "APPLE_DEVELOPER_ID_P12",
                        "APPLE_DEVELOPER_ID_P12_PASSWORD", "APPLE_DEVELOPER_ID_PROFILE", "SPARKLE_ED_PRIVATE_KEY")
SECRET_NAMES = tuple(set(LEGACY_SECRET_NAMES + SIGNING_SECRET_NAMES))
SPARKLE = "Contents/Frameworks/Sparkle.framework/Versions/B/"
SPARKLE_CODE = ("Sparkle", "Autoupdate", "Updater.app/Contents/MacOS/Updater")
SPARKLE_XPC = ("Downloader", "Installer")
DOWNLOADER_ENTITLEMENTS = {"com.apple.security.app-sandbox": True, "com.apple.security.network.client": True}
ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts"))
import apple_signing
import apple_tool_diagnostics
APP = ROOT / "apple/build-distribution/Build/Products/Release/Swarm.app"
OUTPUT = ROOT / "apple/build-release"
MACHO = {bytes.fromhex(x) for x in ("feedface", "cefaedfe", "feedfacf", "cffaedfe", "cafebabe", "bebafeca", "cafebabf", "bfbafeca")}


def require(condition, message):
    if not condition:
        raise ValueError(message)


def child_environment():
    return {key: value for key, value in os.environ.items() if key not in SECRET_NAMES}


_SIGNING_CONTEXT = None


def native_process(args, **kwargs):
    apple_tool_diagnostics.remember_secrets(args)
    apple_tool_diagnostics.remember_secrets(env=kwargs.get("env"))
    tool = Path(str(args[0])).name
    protected = tool in ('codesign', 'productbuild', 'xcodebuild', 'altool') or (tool == 'xcrun' and len(args) > 1 and args[1] == 'altool')
    if tool == 'security':
        protected = args[1] not in ('create-keychain', 'unlock-keychain', 'set-keychain-settings', 'list-keychains', 'lock-keychain', 'delete-keychain')
    if protected and _SIGNING_CONTEXT:
        try:
            apple_signing.unlock_file(*_SIGNING_CONTEXT)
        except RuntimeError as error:
            raise ValueError(str(error)) from None
    if 'input' not in kwargs:
        kwargs['stdin'] = subprocess.DEVNULL
    if tool in ('security', 'codesign', 'productbuild'):
        kwargs['timeout'] = 120
    try:
        result = subprocess.run(args, **kwargs)
    except subprocess.TimeoutExpired as error:
        print(json.dumps(apple_tool_diagnostics.diagnostic(args, error.stderr)), file=sys.stderr)
        raise ValueError(f'CI {tool} timed out; interactive signing is forbidden. Restore CI signing state and rerun.') from None
    except OSError as error:
        raise ValueError(f'CI {tool} could not start: ' + json.dumps(apple_tool_diagnostics.diagnostic(args, str(error)))) from None
    if result.returncode:
        print(apple_tool_diagnostics.failure(args, result), file=sys.stderr)
    if result.returncode and any(marker in (result.stderr or b'').lower() for marker in
            (b'user interaction is not allowed', b'errsecinteractionnotallowed', b'errsecinternalcomponent')):
        raise ValueError(f'CI {tool} refused noninteractive signing. Restore CI signing state and rerun; never enter a login-keychain password.')
    if tool == 'security' and args[1] == 'import' and result.returncode == 0 and _SIGNING_CONTEXT:
        keychain, password_file = _SIGNING_CONTEXT
        try:
            apple_signing.unlock_file(keychain, password_file)
            apple_signing.security('set-key-partition-list', '-S', 'apple-tool:,apple:,codesign:', '-s',
                                   '-k', apple_signing.private_password(password_file), keychain)
        except RuntimeError as error:
            raise ValueError(str(error)) from None
    return result


def run(*args, **kwargs):
    result = native_process([str(a) for a in args], stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                            env=child_environment(), **kwargs)
    # native_process reports sanitized command arguments and a bounded stderr tail.
    require(result.returncode == 0, f"{Path(args[0]).name} failed (exit {result.returncode}); no release produced")
    return result.stdout


def inputs(env):
    version = env.get("RELEASE_VERSION", "")
    build = env.get("RELEASE_BUILD", "")
    origin = env.get("RELEASE_ORIGIN", "")
    arch = env.get("RELEASE_ARCH", "")
    ref = env.get("RELEASE_REF", "")
    require(re.fullmatch(r"(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)", version), "Version must be major.minor.patch")
    require(re.fullmatch(r"[1-9][0-9]{0,8}", build), "Build must be a positive integer (up to 9 digits)")
    require(arch in ("arm64", "x64", "universal"), "Architecture must be arm64, x64 or universal")
    require(ref and not ref.startswith("-") and re.fullmatch(r"[A-Za-z0-9_./-]+", ref), "Invalid source reference")
    require(origin.isascii() and not re.search(r"[\s\\]", origin), "Invalid server origin")
    parsed = urlsplit(origin)
    require(parsed.scheme == "https" and parsed.hostname and parsed.username is None and parsed.password is None
            and parsed.path in ("", "/") and not parsed.query and not parsed.fragment
            and "?" not in origin and "#" not in origin, "Server origin must be HTTPS, without credentials, path, query or fragment")
    require(parsed.port is None or 1 <= parsed.port <= 65535, "Invalid server port")
    return {"version": version, "build": build, "origin": origin.rstrip("/") + "/", "architectures": arch,
            "requested_ref": ref, "tag": "mac-v" + version + "-" + build}


def team_id(env=None):
    value = (os.environ if env is None else env).get("APPLE_TEAM_ID") or TEAM
    require(re.fullmatch(r"[A-Z0-9]{10}", value), "Invalid APPLE_TEAM_ID")
    return value


def missing_secrets(env):
    aliases = {"APP_STORE_CONNECT_KEY_ID": "APPLE_ASC_KEY_ID", "APP_STORE_CONNECT_ISSUER_ID": "APPLE_ASC_ISSUER_ID",
               "APP_STORE_CONNECT_KEY_P8": "APPLE_ASC_PRIVATE_KEY"}
    # Older manual setups can keep the default team and raw PEM key.
    return [key for key in SIGNING_SECRET_NAMES if not env.get(key)
            and not env.get(aliases.get(key, "")) and not (key == "APPLE_TEAM_ID" and env.get("APPLE_ASC_PRIVATE_KEY"))]


def signing_mode(env):
    if env.get("GITHUB_EVENT_NAME") not in ("push", "workflow_dispatch") or env.get("RELEASE_DRY_RUN", "true") != "false":
        return "dry-run"
    missing = missing_secrets(env)
    if missing:
        partial = any(env.get(key) for key in SECRET_NAMES)
        print("::notice::Skipping Developer ID signing. Missing repository secrets: " + ", ".join(missing))
        if partial:
            print("::warning::Partial release credentials; publishing the unsigned fallback without an appcast.")
        return "unsigned"
    return "developer-id"


def verify_ref(config, env):
    sha = run("git", "rev-parse", "HEAD").decode().strip()
    require(re.fullmatch(r"[0-9a-f]{40}", sha), "Invalid checked-out SHA")
    if env.get("RELEASE_DRY_RUN") == "false":
        require(env.get("GITHUB_EVENT_NAME") in ("push", "workflow_dispatch"), "Unsupported publication event")
        legacy_tag = "mac-v" + config["version"]
        require(env.get("GITHUB_REF") in ("refs/heads/main", "refs/tags/" + legacy_tag, "refs/tags/" + config["tag"]),
                "Publication must run from main or its reviewed Mac release tag")
        require(env.get("GITHUB_SHA") == sha, "Workflow and built source must have the same SHA")
        require(config["requested_ref"] in (sha, "main", legacy_tag, config["tag"]), "Release ref must identify the workflow source")
        require(run("git", "rev-parse", config["requested_ref"] + "^{commit}").decode().strip() == sha, "Release ref does not identify built source")
        run("git", "merge-base", "--is-ancestor", sha, "origin/main")
    return sha


def validate_profile(profile, cert_der, now=None, team=None):
    team = team or team_id()
    now = now or dt.datetime.now(dt.timezone.utc)
    expiry = profile.get("ExpirationDate")
    require(isinstance(expiry, dt.datetime), "Profile has no expiry")
    if expiry.tzinfo is None:
        expiry = expiry.replace(tzinfo=dt.timezone.utc)
    require(expiry > now, "Distribution profile has expired")
    require(profile.get("TeamIdentifier") == [team], "Wrong profile team")
    prefixes = profile.get("ApplicationIdentifierPrefix")
    require(isinstance(prefixes, list) and len(prefixes) == 1 and re.fullmatch(r"[A-Z0-9]{10}", prefixes[0]), "Invalid profile application prefix")
    prefix = prefixes[0]
    require(profile.get("Platform") == ["OSX"], "Profile must be for macOS")
    require(profile.get("ProvisionsAllDevices") is True and not profile.get("ProvisionedDevices"), "A Developer ID distribution profile is required")
    require(cert_der in profile.get("DeveloperCertificates", []), "Signing certificate is not authorized by profile")
    allowed = profile.get("Entitlements", {})
    appid = prefix + "." + BUNDLE
    require(allowed.get("com.apple.application-identifier") == appid, "Profile must authorize the explicit Mac app ID")
    require(allowed.get("com.apple.developer.team-identifier") == team, "Wrong entitlement team")
    require(allowed.get("get-task-allow", False) is False and allowed.get("com.apple.security.get-task-allow", False) is False, "Debug profiles are forbidden")
    # Do not copy the profile's wildcard keychain group. Request only this app's group.
    groups = allowed.get("keychain-access-groups", [])
    require(isinstance(groups, list) and (appid in groups or prefix + ".*" in groups), "Profile does not authorize this app's keychain group")
    entitlements = plistlib.loads((ROOT / "apple/Configuration/Swarm.entitlements").read_bytes())
    if allowed.get("com.apple.developer.applesignin") != ["Default"]:
        entitlements.pop("com.apple.developer.applesignin", None)
    entitlements.update({"com.apple.application-identifier": appid,
                         "com.apple.developer.team-identifier": team, "keychain-access-groups": [appid]})
    return entitlements


def decode_secret(value, destination):
    try:
        decoded = base64.b64decode("".join(value.split()), validate=True)
    except Exception:
        raise ValueError("Invalid base64 release secret") from None
    require(bool(decoded), "Empty release secret")
    destination.write_bytes(decoded)
    destination.chmod(0o600)


def inventory(app, arch):
    arches = ["arm64", "x64"] if arch == "universal" else [arch]
    expected = {"Contents/MacOS/Swarm": ["arm64", "x86_64"] if arch == "universal" else ["x86_64" if arch == "x64" else arch]}
    for item in arches:
        for name in ("node", "control-host"):
            expected[f"Contents/Resources/MacControl/{item}/{name}"] = ["x86_64" if item == "x64" else item]
    framework = app / SPARKLE
    require(framework.is_dir(), "Sparkle framework is missing from the app")
    for rel in SPARKLE_CODE:
        expected[SPARKLE + rel] = ["arm64", "x86_64"]
    for name in SPARKLE_XPC:
        rel = SPARKLE + f"XPCServices/{name}.xpc/Contents/MacOS/{name}"
        if (app / rel).exists():
            expected[rel] = ["arm64", "x86_64"]
    found = set()
    for path in app.rglob("*"):
        if path.is_symlink():
            require(path.resolve().is_relative_to(app.resolve()) and path.exists(), "Bundle contains an escaping or broken symlink")
            continue
        if path.is_file():
            with path.open("rb") as handle:
                if handle.read(4) in MACHO:
                    found.add(path.relative_to(app).as_posix())
    require(found == set(expected), "Unexpected or missing Mach-O files; review nested signing inventory")
    for rel, cpu in expected.items():
        require(not (app / rel).is_symlink(), "Native executables must not be symlinks")
        actual = run("lipo", "-archs", app / rel).decode().strip().split()
        if rel.startswith(SPARKLE):
            # Xcode may thin the universal binary package for a single-architecture build.
            require(set(expected["Contents/MacOS/Swarm"]).issubset(actual) and set(actual).issubset(cpu), f"Wrong architecture: {rel}")
            expected[rel] = actual
        else:
            require(set(actual) == set(cpu), f"Wrong architecture: {rel}")
    return expected


def signing_plan(native):
    """Seal known bundles after their nested code; never use --deep for signing."""
    targets = {}
    for rel, cpu in native.items():
        if rel == "Contents/MacOS/Swarm":
            continue
        target = rel
        if rel.startswith(SPARKLE):
            if rel.endswith("/Sparkle"):
                target = "Contents/Frameworks/Sparkle.framework"
            elif "/Contents/MacOS/" in rel:
                target = rel.split("/Contents/MacOS/")[0]
        targets[target] = (rel, cpu)
    return [(target, *targets[target]) for target in sorted(targets, key=lambda p: (-p.count("/"), p))]


def signature_check(path, entitlements, release, cpu):
    # Inspect all slices, not just whichever slice codesign chooses by default.
    for arch in cpu:
        result = native_process(["codesign", "--display", "--verbose=4", "--arch", arch, str(path)], capture_output=True, env=child_environment())
        details = result.stderr.decode()
        require(result.returncode == 0 and "runtime" in details, "Missing hardened runtime signature")
        if release:
            require("TeamIdentifier=" + team_id() in details and "Authority=Developer ID Application:" in details and "Timestamp=" in details, "Missing Developer ID team or secure timestamp")
        else:
            require("Signature=adhoc" in details, "Expected ad-hoc dry-run signature")
        effective = run("codesign", "--display", "--arch", arch, "--entitlements", ":-", path)
        actual = plistlib.loads(effective) if effective.strip() else {}
        require(actual == entitlements, "Effective entitlements do not match reviewed entitlements")


def cleanup(directory):
    try:
        apple_signing.restore(directory, run=lambda *args: run("security", *args))
    finally:
        # A Keychain API failure must not retain the P12, .p8, or profile.
        if directory.exists():
            shutil.rmtree(directory)


def stage_dmg(staging, app, signed):
    staging.mkdir(exist_ok=True)
    staging.chmod(0o755)
    run("ditto", app, staging / "Swarm.app")
    (staging / "Applications").symlink_to("/Applications")
    if not signed:
        instructions = staging / "How to open Swarm.txt"
        instructions.write_text(
            "Swarm for Mac, unsigned build. Requires macOS 14 or later.\n\n"
            "1. Drag Swarm into Applications.\n"
            "2. In Applications, Control-click Swarm and choose Open, then confirm.\n"
            "3. On macOS 15 or later, try opening Swarm, then go to System Settings > "
            "Privacy & Security > Open Anyway and confirm.\n\n"
            "This build has no automatic updates. Download newer builds from:\n"
            "https://github.com/agenticwizzard007/grokbot-clone/releases/tag/mac-latest\n"
        )
        instructions.chmod(0o644)


def sign_bundle(app, native, private, app_entitlements, identity="-", keychain_args=()):
    """Re-seal embedded Sparkle after Xcode strips headers, then seal the app.

    Shared by legacy ad-hoc builds and Developer ID releases. All bundle mutations
    must precede this pass; nested helpers are signed before their enclosing seal.
    """
    release = identity != "-"
    entitlement_file = private / "app-entitlements.plist"
    entitlement_file.write_bytes(plistlib.dumps(app_entitlements))
    node_entitlements_path = ROOT / "apple/Configuration/Node.entitlements"
    node_entitlements = plistlib.loads(node_entitlements_path.read_bytes())
    require(node_entitlements == {"com.apple.security.cs.allow-jit": True, "com.apple.security.cs.allow-unsigned-executable-memory": True}, "Node entitlements need distribution review")
    args = ["codesign", "--force", "--options", "runtime", "--timestamp" if release else "--timestamp=none", "--sign", identity, *keychain_args]
    for target, rel, cpu in signing_plan(native):
        entitlements = node_entitlements if rel.endswith("/node") else DOWNLOADER_ENTITLEMENTS if target.endswith("/Downloader.xpc") else {}
        nested_entitlements = private / "nested-entitlements.plist"
        nested_entitlements.write_bytes(plistlib.dumps(entitlements))
        run(*args, "--entitlements", nested_entitlements, app / target)
        signature_check(app / target, entitlements, release, cpu)
    run(*args, "--entitlements", entitlement_file, app)
    run("codesign", "--verify", "--deep", "--strict", "--verbose=2", app)
    signature_check(app, app_entitlements, release, native["Contents/MacOS/Swarm"])
    return node_entitlements


def import_p12(p12, keychain, password):
    # Count only public certificates. Never forward OpenSSL/security import output.
    probe = native_process(["openssl", "pkcs12", "-in", str(p12), "-nokeys", "-passin", "env:SWARM_P12_PROBE_PASSWORD"],
                           capture_output=True, env={**child_environment(), "SWARM_P12_PROBE_PASSWORD": password})
    count = str(probe.stdout.count(b"BEGIN CERTIFICATE")) if probe.returncode == 0 else "unavailable"
    result = native_process(["security", "import", str(p12), "-k", str(keychain), "-P", password,
                             "-T", "/usr/bin/codesign", "-T", "/usr/bin/security", "-T", "/usr/bin/productbuild", "-T", "/usr/bin/xcodebuild"], capture_output=True, env=child_environment())
    print(f"P12 import: exit={result.returncode}; public certificates={count}; certificate probe exit={probe.returncode}")
    require(result.returncode == 0, "P12 import failed; check the password and PKCS12 encryption compatibility (raw output omitted)")


def developer_id_identity(keychain, team, private):
    # find-identity -v can omit a usable imported identity on a persistent runner.
    # Select the private-key identity here, then validate its certificate separately.
    output = run("security", "find-identity", "-p", "codesigning", keychain).decode()
    candidates = re.findall(r'([A-Fa-f0-9]{40}) "(Developer ID Application:[^"\n]+)"', output)
    # Non -v output can repeat an identity in matching and valid sections.
    matches = sorted(set((fingerprint.upper(), name) for fingerprint, name in candidates
                         if name.endswith("(" + team + ")")))

    def diagnostics():
        print("Temporary keychain identities (all):\n" + output)
        result = native_process(["security", "find-identity", "-v", "-p", "codesigning", str(keychain)],
                                capture_output=True, env=child_environment())
        print("Temporary keychain identities (valid, diagnostic only):\n" + result.stdout.decode(errors="replace"))

    if len(matches) != 1:
        diagnostics()
    require(len(matches) == 1, "Require exactly one Developer ID Application identity for the intended team; inspect public identity diagnostics above")
    identity, name = matches[0]
    pem = run("security", "find-certificate", "-c", name, "-p", keychain)
    require(pem.count(b"BEGIN CERTIFICATE") == 1, "Ambiguous signing certificate")
    leaf = private / "developer-id-leaf.pem"
    leaf.write_bytes(pem)
    leaf.chmod(0o600)

    def verify():
        result = native_process(["security", "verify-cert", "-c", str(leaf), "-p", "codeSign", "-k", str(keychain)],
                                capture_output=True, env=child_environment())
        print(f"Developer ID certificate verification: exit={result.returncode}")
        return result.returncode == 0

    if not verify():
        diagnostics()
        url = "https://www.apple.com/certificateauthority/DeveloperIDG2CA.cer"
        with urlopen(url, timeout=30) as response:
            certificate = response.read()
        require(hashlib.sha256(certificate).hexdigest() == "f16cd3c54c7f83cea4bf1a3e6a0819c8aaa8e4a1528fd144715f350643d2df3a",
                "Apple Developer ID G2 intermediate checksum mismatch")
        intermediate = private / "DeveloperIDG2CA.cer"
        intermediate.write_bytes(certificate)
        run("security", "import", intermediate, "-k", keychain)
        require(verify(), "Developer ID certificate chain verification failed after importing the pinned G2 intermediate")
    return identity, name


def sign(config, env, private):
    global _SIGNING_CONTEXT
    try:
        return _sign(config, env, private)
    finally:
        _SIGNING_CONTEXT = None


def _sign(config, env, private):
    global _SIGNING_CONTEXT
    release = config["mode"] == "developer-id"
    identity = "-"
    team = team_id(env) if release else TEAM
    keychain_args = []
    app_entitlements = plistlib.loads((ROOT / "apple/Configuration/Swarm.entitlements").read_bytes())
    # Fixed reviewed capability surface, even if source templates later grow.
    require(app_entitlements == {"com.apple.security.device.audio-input": True,
            "com.apple.developer.applesignin": ["Default"], "com.apple.security.automation.apple-events": True}, "App entitlements need distribution review")
    if release:
        p12, profile = (private / name for name in ("identity.p12", "distribution.provisionprofile"))
        decode_secret(env["APPLE_DEVELOPER_ID_P12"], p12)
        decode_secret(env["APPLE_DEVELOPER_ID_PROFILE"], profile)
        keychain, password = apple_signing.create(private, run=lambda *args: run("security", *args))
        _SIGNING_CONTEXT = (keychain, private / "keychain-password.txt")
        import_p12(p12, keychain, env["APPLE_DEVELOPER_ID_P12_PASSWORD"])
        run("security", "set-key-partition-list", "-S", "apple-tool:,apple:,codesign:", "-s", "-k", password, keychain)
        identity, common_name = developer_id_identity(keychain, team, private)
        pem = run("security", "find-certificate", "-c", common_name, "-p", keychain)
        require(pem.count(b"BEGIN CERTIFICATE") == 1, "Ambiguous signing certificate")
        der = run("openssl", "x509", "-outform", "DER", input=pem)
        require(hashlib.sha1(der).hexdigest().upper() == identity.upper(), "Certificate/identity mismatch")
        run("openssl", "x509", "-checkend", "0", "-noout", input=pem)
        subject = run("openssl", "x509", "-subject", "-nameopt", "RFC2253", "-noout", input=pem).decode()
        require(re.search(r"(?:^|,)OU=" + team + r"(?:,|$)", subject.strip().removeprefix("subject=")), "Wrong certificate organizational unit/team")
        certificate = run("openssl", "x509", "-text", "-noout", input=pem).decode()
        require("1.2.840.113635.100.6.1.13" in certificate, "Certificate lacks Developer ID Application extension")
        decoded = plistlib.loads(run("security", "cms", "-D", "-i", profile))
        app_entitlements = validate_profile(decoded, der, team=team)
        if "com.apple.developer.applesignin" not in app_entitlements:
            print("::warning::Native Sign in with Apple is disabled in this Mac build because the Developer ID profile does not authorize it")
        embedded_profile = APP / "Contents/embedded.provisionprofile"
        shutil.copyfile(profile, embedded_profile)
        embedded_profile.chmod(0o644)  # Public signed resource, readable after an administrator installs the app.
        keychain_args = ["--keychain", str(keychain)]
        config["profile"] = {"uuid": decoded.get("UUID"), "expiry": decoded["ExpirationDate"].isoformat(), "certificate_sha256": hashlib.sha256(der).hexdigest()}
    else:
        # Ad-hoc code cannot claim restricted Apple developer capabilities.
        app_entitlements.pop("com.apple.developer.applesignin")
        require(not (APP / "Contents/embedded.provisionprofile").exists(), "Dry-run must not include a provisioning profile")
    native = inventory(APP, config["architectures"])
    config["unsigned_sha256"] = {rel: hashlib.sha256((APP / rel).read_bytes()).hexdigest() for rel in native}
    node_entitlements = sign_bundle(APP, native, private, app_entitlements, identity, keychain_args)
    config["signed_sha256"] = {rel: hashlib.sha256((APP / rel).read_bytes()).hexdigest() for rel in native}
    config["nativeSignInWithApple"] = app_entitlements.get("com.apple.developer.applesignin") == ["Default"]
    config["entitlements"] = {"app": app_entitlements, "node": node_entitlements, "launcher": {}}
    if release:
        key_id = env.get("APP_STORE_CONNECT_KEY_ID") or env.get("APPLE_ASC_KEY_ID", "")
        issuer = env.get("APP_STORE_CONNECT_ISSUER_ID") or env.get("APPLE_ASC_ISSUER_ID", "")
        require(re.fullmatch(r"[A-Z0-9]{10}", key_id), "Invalid ASC key ID")
        require(re.fullmatch(r"[0-9a-fA-F-]{36}", issuer), "Invalid ASC issuer ID")
        key = private / "AuthKey.p8"
        if env.get("APP_STORE_CONNECT_KEY_P8"):
            decode_secret(env["APP_STORE_CONNECT_KEY_P8"], key)
        else:
            key.write_text(env["APPLE_ASC_PRIVATE_KEY"])
        key.chmod(0o600)
        run("openssl", "pkey", "-in", key, "-noout")
        upload = private / "notary-upload.zip"
        run("ditto", "-c", "-k", "--keepParent", APP, upload)
        config["notary_upload_sha256"] = hashlib.sha256(upload.read_bytes()).hexdigest()
        credentials = ["--key", key, "--key-id", key_id, "--issuer", issuer]
        submission = json.loads(run("xcrun", "notarytool", "submit", upload, *credentials, "--wait", "--timeout", "45m", "--output-format", "json"))
        require(submission.get("status") == "Accepted" and re.fullmatch(r"[0-9a-fA-F-]{36}", submission.get("id", "")), "Notarization was not Accepted")
        config["notarization"] = {"id": submission["id"], "status": submission["status"]}
        run("xcrun", "stapler", "staple", APP)
        run("xcrun", "stapler", "validate", APP)
        run("codesign", "--verify", "--deep", "--strict", "--verbose=2", APP)
        run("spctl", "--assess", "--type", "execute", "--verbose=2", APP)
        config["verification"] = {"stapler": "passed", "gatekeeper": "passed", "codesign": "passed"}
    else:
        config["verification"] = {"codesign": "passed", "stapler": "not-run", "gatekeeper": "not-run"}
    config["runtime_smoke"] = "pending credential-free step"
    config["archive"] = "Swarm-macOS.zip"
    config["dmg"] = "Swarm-macOS.dmg"
    run("ditto", "-c", "-k", "--keepParent", APP, OUTPUT / config["archive"])
    staging = private / "dmg-root"
    stage_dmg(staging, APP, signed=release)
    dmg = OUTPUT / config["dmg"]
    run("hdiutil", "create", "-volname", "Swarm", "-srcfolder", staging, "-ov", "-format", "UDZO", dmg)
    if release:
        run("codesign", "--force", "--timestamp", "--sign", identity, *keychain_args, dmg)
        run("codesign", "--verify", "--strict", dmg)
        submission = json.loads(run("xcrun", "notarytool", "submit", dmg, *credentials, "--wait", "--timeout", "45m", "--output-format", "json"))
        require(submission.get("status") == "Accepted", "DMG notarization was not Accepted")
        run("xcrun", "stapler", "staple", dmg)
        run("xcrun", "stapler", "validate", dmg)
        run("spctl", "--assess", "--type", "open", "--context", "context:primary-signature", "--verbose=2", dmg)
        config["dmg_notarization"] = {"id": submission["id"], "status": "Accepted"}
    write_manifest(config)


def write_manifest(config):
    (OUTPUT / "release-manifest.json").write_text(json.dumps(config, indent=2) + "\n")
    files = sorted(p for p in OUTPUT.iterdir() if p.name != "SHA256SUMS")
    (OUTPUT / "SHA256SUMS").write_text("".join(f"{hashlib.sha256(p.read_bytes()).hexdigest()}  {p.name}\n" for p in files))


def smoke():
    require(not any(os.environ.get(key) for key in SECRET_NAMES), "Runtime smoke requires a credential-free step")
    config = json.loads((OUTPUT / "release-manifest.json").read_text())
    # Run only the native slice; universal cross-architecture execution is a separate release qualification.
    native_arch = "arm64" if os.uname().machine == "arm64" else "x64"
    if config["architectures"] in (native_arch, "universal"):
        payload = APP / "Contents/Resources/MacControl"
        host, node = payload / native_arch / "control-host", payload / native_arch / "node"
        for command in (["--version"], [str(payload / "companion/swarm-companion.mjs"), "--help"], [str(payload / "playwright/node_modules/@playwright/mcp/cli.js"), "--help"]):
            run(host, node, *command)
        config["runtime_smoke"] = native_arch
    else:
        config["runtime_smoke"] = "not-run: runner architecture differs"
    write_manifest(config)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=("validate", "sign", "adhoc-sign", "cleanup", "smoke"))
    parser.add_argument("--app", type=Path, default=APP)
    options = parser.parse_args()
    if options.action == "adhoc-sign":
        require(sys.platform == "darwin", "Signing requires a macOS runner")
        app = options.app.resolve()
        require(not (app / "Contents/embedded.provisionprofile").exists(), "Ad-hoc builds must not include a provisioning profile")
        entitlements = plistlib.loads((ROOT / "apple/Configuration/Swarm-adhoc.entitlements").read_bytes())
        require(entitlements == {"com.apple.security.device.audio-input": True,
                "com.apple.security.automation.apple-events": True,
                "com.apple.security.cs.disable-library-validation": True}, "Ad-hoc entitlements need distribution review")
        with tempfile.TemporaryDirectory(prefix="swarm-adhoc-") as temporary:
            sign_bundle(app, inventory(app, "universal"), Path(temporary), entitlements)
        print("Ad-hoc app and nested Sparkle signatures verified")
        return
    env = os.environ
    private = Path(env.get("APPLE_RUN_TEMP") or env.get("RUNNER_TEMP", "/tmp")) / ("swarm-signing-" + env.get("GITHUB_RUN_ID", "local") + "-" + env.get("GITHUB_RUN_ATTEMPT", "1"))
    if options.action == "cleanup":
        cleanup(private)
        return
    if options.action == "smoke":
        require(not private.exists(), "Runtime smoke requires completed signing cleanup")
        smoke()
        return
    config = inputs(env)
    config["mode"] = signing_mode(env) if options.action == "sign" else "pending"
    config["sha"] = verify_ref(config, env)
    config["run_number"] = int(env.get("GITHUB_RUN_NUMBER", "1"))
    if options.action == "validate":
        print(json.dumps(config, indent=2))
        return
    require(sys.platform == "darwin", "Signing requires a macOS runner")
    # Fresh output every time. Failed/retried signing cannot expose an older final artifact.
    if OUTPUT.exists():
        shutil.rmtree(OUTPUT)
    OUTPUT.mkdir(parents=True)
    private.mkdir(mode=0o700, exist_ok=False)
    os.umask(0o077)
    for sig in (signal.SIGINT, signal.SIGTERM):
        signal.signal(sig, lambda *_: sys.exit(130))
    try:
        # No tracked source modifications are allowed, except XcodeGen's regenerated project.
        changed = run("git", "diff", "HEAD", "--name-only").decode().splitlines()
        require(all(p == "apple/Swarm.xcodeproj/project.pbxproj" for p in changed), "Tracked release source changed during build")
        run("bash", "scripts/mac-release/unsigned-build.sh", "parity-absent")
        run("node", "scripts/stage-apple-mac.mjs", "--check", "--arch", config["architectures"], "--output", APP / "Contents/Resources/MacControl")
        info_path = APP / "Contents/Info.plist"
        info = plistlib.loads(info_path.read_bytes())
        require(info.get("CFBundleIdentifier") == BUNDLE, "Wrong app bundle identifier")
        info.update(CFBundleShortVersionString=config["version"], CFBundleVersion=config["build"], SwarmDefaultServerOrigin=config["origin"], SwarmSignedRelease=config["mode"] == "developer-id")
        info_path.write_bytes(plistlib.dumps(info))
        config["toolchain"] = {"xcode": run("xcodebuild", "-version").decode().strip(), "macos": run("sw_vers", "-productVersion").decode().strip(), "xcodegen": run("xcodegen", "--version").decode().strip(), "node": run("node", "--version").decode().strip()}
        sign(config, env, private)
    except BaseException:
        shutil.rmtree(OUTPUT, ignore_errors=True)
        raise
    finally:
        try:
            cleanup(private)
        except BaseException:
            shutil.rmtree(OUTPUT, ignore_errors=True)
            raise
    if env.get("GITHUB_OUTPUT"):
        with open(env["GITHUB_OUTPUT"], "a") as output:
            output.write(f"publish={'false' if config['mode'] == 'dry-run' else 'true'}\nsigned={'true' if config['mode'] == 'developer-id' else 'false'}\ntag={config['tag']}\nsha={config['sha']}\n")
    print("Completed " + config["mode"] + " packaging: " + config["archive"])


if __name__ == "__main__":
    try:
        main()
    except (ValueError, OSError, plistlib.InvalidFileException) as error:
        # Error messages we create never contain credential values or secret argv.
        print(f"Mac release failed: {error}", file=sys.stderr)
        sys.exit(1)
