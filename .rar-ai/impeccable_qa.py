"""Optional Impeccable static design detector; never installs or authorizes release."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import platform
import stat
import subprocess
import tempfile

UPSTREAM = "b497f1da6853fc570c54cc44b8ad6809c07b83fb"
VERSION = "0.1.35"
PINS = {
    ("Linux", "x64"): ("impeccable-linux-x64", "a11f6e63263cb2f8e7500aea6c1f9a46194a7ed305c2c22054f166c019fb8334"),
    ("Linux", "arm64"): ("impeccable-linux-arm64", "51a8991b6326c714051179a87319061be06a78cfb1952b6fb09fb6793ae35a09"),
    ("Darwin", "x64"): ("impeccable-darwin-x64", "3bce91eaf57f9a1a6395e745236fe5a3238ba6c122098e5a66bcf2cfd511f7e2"),
    ("Darwin", "arm64"): ("impeccable-darwin-arm64", "04bf9aec5d6718aac12c67576d693fee6c7e1b72c6fa98248ab27a69c18d1f34"),
    ("Windows", "x64"): ("impeccable-windows-x64.exe", "e1c43dcb3affab0c6a06e37ecdba4a81f10f05b904ae918164636542901e1bd8"),
}
LIMIT = 2 * 1024 * 1024
MAX_ENGINE = 64 * 1024 * 1024


def digest(data):
    return hashlib.sha256(data).hexdigest()


def pin():
    arch = {"amd64": "x64", "x86_64": "x64", "aarch64": "arm64",
            "arm64": "arm64"}.get(platform.machine().lower())
    return PINS.get((platform.system(), arch))


def info():
    selected = pin()
    return {"status": "NOT_RUN", "engine_version": VERSION, "upstream": UPSTREAM,
            "asset": selected[0] if selected else None,
            "sha256": selected[1] if selected else None,
            "download_url": ("https://github.com/pbakaus/impeccable/releases/download/engine-v"
                             + VERSION + "/" + selected[0]) if selected else None,
            "release_authorized": False}


def read_regular(path, limit):
    path = Path(path).expanduser()
    st = path.lstat()
    if not stat.S_ISREG(st.st_mode) or getattr(st, "st_file_attributes", 0) & 0x400:
        raise ValueError("Expected a regular, non-linked file")
    with path.open("rb") as stream:
        data = stream.read(limit + 1)
    if len(data) > limit or not data:
        raise ValueError("File empty or exceeds size limit")
    return data


def interpret(code, raw):
    if code not in (0, 2):
        return "FAIL", None
    try:
        findings = json.loads(raw)
    except (ValueError, UnicodeError):
        return "FAIL", None
    if not isinstance(findings, list) or any(
        not isinstance(item, dict) or not isinstance(item.get("antipattern"), str)
        or not item["antipattern"] for item in findings
    ):
        return "FAIL", None
    if code == 2 and not findings:
        return "FAIL", None
    return ("REVIEW" if findings else "DETECTOR_CLEAN"), findings


def scan(engine, source, suffix, timeout=60):
    result = info()
    result.update({"mode": "static-single-synthetic-file", "fixture_sha256": digest(source)})
    if not pin():
        return dict(result, reason="Unsupported platform")
    if not 1 <= timeout <= 120 or suffix not in (".html", ".css", ".jsx", ".tsx"):
        return dict(result, status="FAIL", reason="Unsupported scan options")
    try:
        binary = read_regular(engine, MAX_ENGINE)
        if digest(binary) != result["sha256"]:
            return dict(result, status="FAIL", reason="Engine checksum mismatch")
        # Execute a verified private copy; never invoke a launcher, PATH lookup,
        # project scripts, browser, installer, hooks or user-supplied arguments.
        with tempfile.TemporaryDirectory(prefix="rar-impeccable-") as tmp:
            work = Path(tmp)
            exe = work / result["asset"]
            exe.write_bytes(binary)
            exe.chmod(0o700)
            fixture = work / ("fixture" + suffix)
            fixture.write_bytes(source)
            home = work / "home"
            home.mkdir()
            env = {"HOME": str(home), "USERPROFILE": str(home), "TMPDIR": tmp,
                   "TEMP": tmp, "TMP": tmp}
            if os.name == "nt" and os.environ.get("SystemRoot"):
                env["SystemRoot"] = os.environ["SystemRoot"]
            proc = subprocess.run(
                [str(exe), "detect", "--json", "--no-config", str(fixture)],
                cwd=work, env=env, stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                timeout=timeout, check=False,
            )
            status, findings = interpret(proc.returncode, proc.stdout)
            result.update(status=status, exit_code=proc.returncode,
                          findings_count=len(findings) if findings is not None else None,
                          # Never emit raw snippets, paths, or stderr.
                          rules=sorted({item["antipattern"] for item in findings})
                          if findings is not None else [])
            return result
    except FileNotFoundError:
        return dict(result, reason="Engine not available")
    except (OSError, ValueError, subprocess.SubprocessError):
        return dict(result, status="FAIL", reason="Detector execution or preflight failed")


def self_test_status(clean, positive):
    """An observed failure takes precedence over missing execution evidence."""
    if clean["status"] == "DETECTOR_CLEAN" and positive["status"] == "REVIEW" and positive.get("exit_code") == 2:
        return "PASS"
    if clean["status"] not in ("DETECTOR_CLEAN", "NOT_RUN"):
        return "FAIL"
    if positive["status"] != "NOT_RUN" and not (
        positive["status"] == "REVIEW" and positive.get("exit_code") == 2
    ):
        return "FAIL"
    return "NOT_RUN" if any(x["status"] == "NOT_RUN" for x in (clean, positive)) else "FAIL"


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--engine", help="Explicit local pinned native binary")
    parser.add_argument("--file", help="Trusted self-contained synthetic UI file only")
    parser.add_argument("--self-test", action="store_true", help="Built-in clean/finding fixtures")
    parser.add_argument("--run", action="store_true", help="Explicit opt-in to execute reviewed binary")
    parser.add_argument("--timeout", type=int, default=60)
    args = parser.parse_args(argv)
    if not args.run:
        print(json.dumps(info(), indent=2))
        return 2
    if not args.engine or bool(args.file) == args.self_test:
        parser.error("--run requires --engine and exactly one of --file or --self-test")
    if args.self_test:
        clean = scan(args.engine, b".a { color: inherit; }\n", ".css", args.timeout)
        positive = scan(args.engine, b".card { border-left: 4px solid #ff0000; border-radius: 12px; }\n",
                        ".css", args.timeout)
        status = self_test_status(clean, positive)
        print(json.dumps({"status": status, "clean_fixture": clean, "finding_fixture": positive,
                          "release_authorized": False}, indent=2))
        return 0 if status == "PASS" else 2 if status == "NOT_RUN" else 1
    try:
        source = read_regular(args.file, LIMIT)
        source.decode("utf-8")
        report = scan(args.engine, source, Path(args.file).suffix.lower(), args.timeout)
    except (OSError, ValueError):
        report = dict(info(), status="FAIL", reason="Invalid fixture")
    print(json.dumps(report, indent=2))
    return {"DETECTOR_CLEAN": 0, "REVIEW": 2, "NOT_RUN": 2, "FAIL": 1}[report["status"]]


if __name__ == "__main__":
    raise SystemExit(main())
