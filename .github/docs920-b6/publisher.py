import argparse
import base64
import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import quote, urlencode
from urllib.request import HTTPRedirectHandler, Request, build_opener

REPO = "rareba/9router"
REPO_ID = 1418489205
BASE_REF = "master"
HEX_SHA = re.compile(r"[0-9a-f]{40}")
HEX_DIGEST = re.compile(r"[0-9a-f]{64}")
SAFE_PATH = re.compile(r"[A-Za-z0-9_.@-]+(?:/[A-Za-z0-9_.@-]+)*")
MAX_PATCH = 256 * 1024


class Hold(Exception):
    pass


def require(condition, reason):
    if not condition:
        raise Hold(reason)


def b64url(data):
    return base64.urlsafe_b64encode(data).rstrip(b"=")


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, request, fp, code, msg, headers, newurl):
        return None


class GitHub:
    def __init__(self, token=None):
        self.token = token
        self.opener = build_opener(NoRedirect)

    def request(self, method, path, body=None, allow=()):
        require(path.startswith(("/repos/" + REPO + "/", "/installation/")),
                "API path outside publisher scope")
        headers = {
            "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": "2026-03-10",
            "User-Agent": "rareba-9router-azure-publisher",
        }
        if self.token:
            headers["Authorization"] = "Bearer " + self.token
        data = None
        if body is not None:
            headers["Content-Type"] = "application/json"
            data = json.dumps(body).encode()
        request = Request("https://api.github.com" + path, data=data,
                          headers=headers, method=method)
        try:
            with self.opener.open(request, timeout=25) as response:
                return json.load(response)
        except HTTPError as error:
            if error.code in allow:
                return None
            raise Hold(f"GitHub rejected {method} with HTTP {error.code}") from None

    def repo(self, method, path, body=None, allow=()):
        return self.request(method, "/repos/" + REPO + "/" + path, body, allow)


@dataclass(frozen=True)
class Intent:
    issue: int
    base: str
    digest: str

    @classmethod
    def read(cls, path):
        require(path.stat().st_size <= 4096, "oversized manifest")
        def unique_keys(items):
            result = dict(items)
            require(len(result) == len(items), "duplicate manifest keys")
            return result
        document = json.loads(path.read_bytes(), object_pairs_hook=unique_keys)
        require(isinstance(document, dict) and set(document) == {
            "schema", "repo", "repo_id", "issue", "base_ref", "base_sha", "patch_sha256",
        }, "invalid manifest fields")
        require(type(document["schema"]) is int and document["schema"] == 1
                and document["repo"] == REPO and document["repo_id"] == REPO_ID
                and document["base_ref"] == BASE_REF, "manifest targets another repository or ref")
        issue = document["issue"]
        base, digest = document["base_sha"], document["patch_sha256"]
        require(type(issue) is int and 0 < issue <= 2**31 - 1
                and isinstance(base, str) and HEX_SHA.fullmatch(base)
                and isinstance(digest, str) and HEX_DIGEST.fullmatch(digest), "invalid manifest values")
        return cls(issue, base, digest)

    @property
    def branch(self):
        return f"codex/factory-b6-{self.issue}-{self.base[:12]}-{self.digest[:16]}"

    @property
    def body(self):
        return (f"Azure factory pilot. Source issue #{self.issue}.\n\n"
                f"Base commit: {self.base}\n"
                f"Patch SHA-256: {self.digest}\n")


@dataclass(frozen=True)
class Change:
    path: str
    content: bytes


@dataclass(frozen=True)
class Candidate:
    base_tree: str
    tree: str
    date: str
    changes: tuple


def prepare(intent, patch_path, allowed_paths):
    require(patch_path.stat().st_size <= MAX_PATCH, "oversized patch")
    patch = patch_path.read_bytes()
    require(0 < len(patch) <= MAX_PATCH and hashlib.sha256(patch).hexdigest() == intent.digest,
            "patch digest mismatch")
    require(b"\x00" not in patch and b"GIT binary patch" not in patch, "binary patch excluded")
    require(0 < len(allowed_paths) <= 12 and all(
        SAFE_PATH.fullmatch(path)
        and all(part not in {".", ".."} and not part.lower().startswith(".git")
                for part in path.split("/")) for path in allowed_paths
    ), "invalid trusted allowlist")
    with tempfile.TemporaryDirectory(prefix="r9-publish-") as folder:
        environment = {
            "PATH": "/usr/bin:/bin", "HOME": folder, "LC_ALL": "C", "GIT_TERMINAL_PROMPT": "0",
            "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_CONFIG_NOSYSTEM": "1",
        }
        def git(*args, data=None):
            result = subprocess.run(
                ["git", "-c", "core.hooksPath=/dev/null", "-c", "http.followRedirects=false", *args],
                cwd=folder, env=environment, input=data, stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL, timeout=120,
            )
            require(result.returncode == 0, f"git {args[0]} failed")
            return result.stdout

        git("init", "--quiet")
        git("fetch", "--quiet", "--depth=1", "--no-tags", f"https://github.com/{REPO}.git",
            f"refs/heads/{BASE_REF}")
        head = git("rev-parse", "FETCH_HEAD").strip().decode()
        require(head == intent.base, "manifest base is stale")
        base_tree = git("rev-parse", "FETCH_HEAD^{tree}").strip().decode()
        git_date = git("show", "-s", "--format=%cI", "FETCH_HEAD").strip().decode()
        date = datetime.fromisoformat(git_date).astimezone(timezone.utc).isoformat().replace("+00:00", "Z")
        git("read-tree", intent.base)
        git("apply", "--cached", "--whitespace=error", "-", data=patch)
        changes = git("diff", "--cached", "--name-status", "--no-renames",
                      "-z", intent.base).decode().split("\0")[:-1]
        pairs = list(zip(changes[::2], changes[1::2]))
        require(len(changes) == 2 * len(pairs) and 0 < len(pairs) <= len(allowed_paths)
                and all(status in {"A", "M"} and path in allowed_paths for status, path in pairs),
                "patch includes unapproved paths or operations")
        files = []
        for _, path in pairs:
            stage = git("ls-files", "--stage", "--", path).split()
            require(len(stage) == 4 and stage[0] == b"100644" and stage[2] == b"0",
                    "only regular non-executable files may be published")
            content = git("show", ":" + path)
            require(len(content) <= MAX_PATCH and b"\x00" not in content,
                    "candidate file is oversized or binary")
            files.append(Change(path, content))
        tree = git("write-tree").strip().decode()
        return Candidate(base_tree, tree, date, tuple(files))


def assert_current_base(github, intent):
    live_base = github.repo("GET", "git/ref/heads/" + BASE_REF)
    require(live_base["object"]["sha"] == intent.base, "base moved before publishing")


def existing_draft(github, intent, head):
    query = urlencode({"state": "all", "head": "rareba:" + intent.branch, "per_page": 100})
    matches = github.repo("GET", "pulls?" + query)
    require(len(matches) <= 1, "multiple pull requests exist for the publication branch")
    if not matches:
        return None
    pull = matches[0]
    require(pull["draft"] is True and pull["state"] == "open"
            and pull["head"]["repo"]["id"] == REPO_ID and pull["head"]["ref"] == intent.branch
            and pull["head"]["sha"] == head
            and pull["base"]["repo"]["id"] == REPO_ID and pull["base"]["ref"] == BASE_REF
            and pull["base"]["sha"] == intent.base
            and pull["body"] == intent.body,
            "existing pull request does not match the approved draft")
    return pull


def publish(github, intent, candidate, *, crash_after_create=False):
    assert_current_base(github, intent)
    files = []
    for change in candidate.changes:
        encoded = base64.b64encode(change.content).decode()
        blob = github.repo("POST", "git/blobs", {"content": encoded, "encoding": "base64"})
        files.append({"path": change.path, "mode": "100644", "type": "blob", "sha": blob["sha"]})
    tree = github.repo("POST", "git/trees", {"base_tree": candidate.base_tree, "tree": files})
    require(tree["sha"] == candidate.tree, "remote tree does not match the validated patch")
    author = {"name": "9router Azure Factory Pilot",
              "email": "9router-azure-factory@users.noreply.github.com", "date": candidate.date}
    commit = github.repo("POST", "git/commits", {
        "message": f"Publish Azure factory pilot candidate for issue #{intent.issue}\n\n"
                   f"Patch SHA-256: {intent.digest}",
        "tree": candidate.tree, "parents": [intent.base], "author": author, "committer": author,
    })["sha"]
    branch_ref = "heads/" + quote(intent.branch, safe="/")
    assert_current_base(github, intent)
    ref = github.repo("GET", "git/ref/" + branch_ref, allow=(404,))
    if ref is None:
        github.repo("POST", "git/refs", {"ref": "refs/" + branch_ref, "sha": commit}, allow=(422,))
        ref = github.repo("GET", "git/ref/" + branch_ref)
    require(ref["object"]["sha"] == commit, "publication branch has a different commit")

    pull = existing_draft(github, intent, commit)
    recovered = pull is not None
    if not recovered:
        assert_current_base(github, intent)
        created = github.repo("POST", "pulls", {
            "title": f"Azure factory pilot candidate for issue #{intent.issue}",
            "head": intent.branch, "base": BASE_REF, "body": intent.body,
            "draft": True, "maintainer_can_modify": False,
        }, allow=(422,))
        if created is not None and crash_after_create:
            os._exit(86)
        pull = existing_draft(github, intent, commit)
        require(pull is not None and (created is None or pull["number"] == created["number"]),
                "draft creation could not be confirmed")
        recovered = created is None
    return {"number": pull["number"], "url": pull["html_url"], "draft": pull["draft"],
            "head": commit, "base": intent.base, "recovered": recovered, "branch": intent.branch}


def main():
    arguments = argparse.ArgumentParser()
    arguments.add_argument("manifest", type=Path)
    arguments.add_argument("patch", type=Path)
    arguments.add_argument("--allow-path", action="append", required=True)
    arguments.add_argument("--crash-after-create", action="store_true")
    args = arguments.parse_args()
    require(os.environ.get("GITHUB_ACTIONS") == "true"
            and os.environ.get("GITHUB_REPOSITORY") == REPO
            and os.environ.get("GITHUB_REPOSITORY_ID") == str(REPO_ID)
            and os.environ.get("GITHUB_REF") == "refs/heads/codex/docs920-b6-publisher",
            "publisher must run from the trusted fork workflow")
    require(bool(os.environ.get("B6_JOB_TOKEN")), "missing job token")
    github = GitHub(os.environ.pop("B6_JOB_TOKEN"))
    scope = github.request("GET", "/installation/repositories?per_page=100")
    require(scope["total_count"] == 1 and [
        (repo["id"], repo["full_name"]) for repo in scope["repositories"]
    ] == [(REPO_ID, REPO)], "job token scope does not match the fork")
    intent = Intent.read(args.manifest)
    candidate = prepare(intent, args.patch, args.allow_path)
    print(json.dumps(publish(github, intent, candidate, crash_after_create=args.crash_after_create)))


if __name__ == "__main__":
    try:
        main()
    except (Hold, OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError) as error:
        print("HOLD: " + (str(error) if isinstance(error, Hold) else type(error).__name__),
              file=sys.stderr)
        sys.exit(2)
