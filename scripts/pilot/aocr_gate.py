#!/usr/bin/env python3
import json
import subprocess
import sys
from pathlib import Path


def main():
    if len(sys.argv) != 4:
        raise SystemExit("Usage: aocr_gate.py RESULT.json BASE_SHA HEAD_SHA")
    result_file, base, head = sys.argv[1:]
    report = json.loads(Path(result_file).read_text())
    manifest = report.get("manifest") or {}
    identity = manifest.get("input") or {}
    coverage = manifest.get("coverage") or {}
    failures = []
    if report.get("status") != "complete" or manifest.get("terminal_state") != "complete":
        failures.append("review did not complete")
    if identity.get("resolved_base") != base or identity.get("resolved_head") != head:
        failures.append("review does not match the requested base and head")
    if report.get("warnings") or report.get("comments"):
        failures.append("review has warnings or unresolved findings")
    if coverage.get("failed") or coverage.get("waived"):
        failures.append("review has failed or waived files")
    expected = set(subprocess.check_output(
        ["git", "diff", "--name-only", "--diff-filter=ACDMRT", base, head, "--", "*.js", "*.mjs", "*.cjs", "*.ts", "*.tsx", "*.jsx"], text=True
    ).splitlines())
    reviewed = {item.get("path") for key in ("completed", "reused") for item in coverage.get(key, [])}
    missing = sorted(expected - reviewed)
    if not expected or missing:
        failures.append("source or test files missing from review: " + ", ".join(missing))
    if failures:
        raise SystemExit("AOCR gate failed: " + "; ".join(failures))
    print("AOCR gate passed for", base, head)


if __name__ == "__main__":
    main()
