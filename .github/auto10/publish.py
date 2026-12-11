import base64
import hashlib
import json
import os
import subprocess
import tempfile
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

REPO = "rareba/9router"
REPO_ID = 1418489205
BASE = "c04a1e551bd2f01cd2d077ab95f5372ac03f5c2e"
PATH = "tests/unit/connection-status.test.js"
URL = "https://github.com/" + REPO + ".git"


def require(condition, description):
    if not condition:
        raise RuntimeError(description)


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def api(method, tail, data=None, allow=()):
    request = urllib.request.Request(
        "https://api.github.com/repos/" + REPO + "/" + tail,
        data=None if data is None else json.dumps(data).encode(), method=method,
        headers={"Authorization": "Bearer " + TOKEN, "Accept": "application/vnd.github+json",
                 "Content-Type": "application/json", "User-Agent": "9router-azure-factory-publisher"},
    )
    try:
        with urllib.request.build_opener(NoRedirect).open(request, timeout=20) as reply:
            return json.load(reply)
    except urllib.error.HTTPError as error:
        if error.code in allow:
            return None
        raise RuntimeError("GitHub publication API returned HTTP " + str(error.code)) from None


def linux_git(directory, *args, data=None, authenticated=False):
    environment = {"PATH": os.environ["PATH"], "HOME": str(directory / "home"),
                   "GIT_CONFIG_NOSYSTEM": "1", "GIT_TERMINAL_PROMPT": "0"}
    if authenticated:
        encoded = base64.b64encode(("x-access-token:" + TOKEN).encode()).decode()
        environment.update({
            "GIT_CONFIG_COUNT": "1",
            "GIT_CONFIG_KEY_0": "http.https://github.com/.extraHeader",
            "GIT_CONFIG_VALUE_0": "Authorization: Basic " + encoded,
        })
    result = subprocess.run(
        ["git", *args], cwd=directory, input=data, env=environment,
        capture_output=True, timeout=95,
    )
    require(result.returncode == 0, "git command failed: " + args[0])
    return result.stdout


def current_base():
    require(api("GET", "git/ref/heads/master")["object"]["sha"] == BASE, "master moved")


def published_pr(branch, head):
    query = urllib.parse.urlencode({"state": "all", "head": "rareba:" + branch, "per_page": 100})
    rows = api("GET", "pulls?" + query)
    require(len(rows) <= 1, "duplicate pull requests")
    if not rows:
        return None
    row = rows[0]
    require(row["draft"] and row["state"] == "open" and row["head"]["sha"] == head
            and row["base"]["sha"] == BASE and row["head"]["repo"]["id"] == REPO_ID
            and row["base"]["repo"]["id"] == REPO_ID, "existing draft differs from the approved intent")
    return row


def main():
    proof = json.loads(Path(".github/auto10/publication.json").read_text())
    candidate, review, tests = proof["candidate"], proof["review"], proof["tests"]
    head = candidate["head"]
    require(proof["repo"] == REPO and proof["repoId"] == REPO_ID and proof["issue"] == 10
            and proof["base"] == BASE and candidate["base"] == BASE and candidate["path"] == PATH,
            "wrong trusted publication scope")
    require(os.environ.get("GITHUB_ACTIONS") == "true" and os.environ.get("GITHUB_REPOSITORY") == REPO
            and os.environ.get("GITHUB_ACTOR") == "rareba"
            and os.environ.get("GITHUB_REF") == "refs/heads/codex/factory-publish-10-" + head[:12],
            "publisher is outside the trusted fork workflow")
    require(review["verdict"] == "approve-draft" and review["independentTargetedExit"] == 0
            and review["base"] == BASE and review["head"] == head
            and review["patchSha256"] == candidate["patchSha256"]
            and tests["targetedExit"] == 0 and tests["newFailures"] == 0 and tests["newCollectionFailures"] == 0,
            "verification or review did not approve this exact draft")
    patch = base64.b64decode(proof["patchBase64"], validate=True)
    commit = base64.b64decode(proof["commitBase64"], validate=True)
    require(len(patch) <= 12000 and len(commit) <= 1800
            and hashlib.sha256(patch).hexdigest() == candidate["patchSha256"], "patch digest or size is invalid")
    branch = "codex/factory-auto-issue-10-" + head[:12]
    current_base()
    issue = api("GET", "issues/10")
    require(issue["state"] == "open" and issue["user"]["login"] == "rareba"
            and any(label["name"] == "factory:run" for label in issue["labels"]), "issue admission changed")
    with tempfile.TemporaryDirectory() as tmp:
        folder = Path(tmp)
        git = lambda *args, **kwargs: linux_git(folder, *args, **kwargs)
        git("init", "-q")
        git("fetch", "--quiet", "--no-tags", "--depth", "1", URL, "refs/heads/master")
        require(git("rev-parse", "FETCH_HEAD").decode().strip() == BASE, "unexpected base checkout")
        git("read-tree", BASE)
        git("apply", "--cached", "--whitespace=error", "-", data=patch)
        require(git("diff", "--cached", "--name-status", "--no-renames", BASE).decode().strip() == "A\t" + PATH,
                "patch includes changes outside the test-only assignment")
        tree = git("write-tree").decode().strip()
        headers = commit.decode().split("\n\n", 1)[0].splitlines()
        require(headers[0] == "tree " + tree and headers[1] == "parent " + BASE
                and [line for line in headers if line.startswith("parent ")] == ["parent " + BASE],
                "reviewed commit does not match the validated tree")
        written = git("hash-object", "-t", "commit", "-w", "--stdin", data=commit).decode().strip()
        require(written == head, "reconstructed commit differs from the reviewed SHA")
        ref = "heads/" + branch
        existing = api("GET", "git/ref/" + ref, allow=(404,))
        if existing is None:
            current_base()
            git("push", "--quiet", "--force-with-lease=refs/" + ref + ":", URL, head + ":refs/" + ref,
                authenticated=True)
        require(api("GET", "git/ref/" + ref)["object"]["sha"] == head, "wrong candidate branch tip")
    pull = published_pr(branch, head)
    if pull is None:
        current_base()
        refs = proof["workflow"]
        body = (
            "Refs #10\n\n"
            "Generated, tested, and independently reviewed in the isolated Azure factory.\n\n"
            f"- Temporal intake run {refs['intakeRun']}\n"
            f"- Temporal factory run {refs['runId']}\n"
            f"- Exact issue verifier passed in both isolated jobs. Review covered {review['reviewedCases']} cases.\n"
            f"- Full suite before patch had {tests['base']['failed']} failing assertions. "
            f"The candidate had {tests['head']['failed']}. "
            "The paired run reported zero new failing assertions or collection failures.\n"
            f"- Reviewed base {BASE} and head {head}\n"
            f"- Patch SHA-256 {candidate['patchSha256']}\n\n"
            "Draft for review. No merge or release was requested."
        )
        api("POST", "pulls", {
            "title": "Add unit coverage for provider connection status",
            "head": branch, "base": "master", "body": body, "draft": True, "maintainer_can_modify": False,
        }, allow=(422,))
        pull = published_pr(branch, head)
    require(pull is not None, "unable to verify one open draft")
    print(json.dumps({"number": pull["number"], "url": pull["html_url"], "head": head, "draft": True}))


if __name__ == "__main__":
    TOKEN = os.environ.pop("PILOT_JOB_TOKEN")
    main()
