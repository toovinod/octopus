import json, pathlib, subprocess, tempfile, random, uuid, concurrent.futures, shutil

P = pathlib.Path
protocol = json.loads(P(__file__).with_name("protocol.json").read_text())
out = P(tempfile.mkdtemp(prefix="oct-eval-"))
print(out, flush=True)


def run(*cmd, cwd=None):
    return subprocess.check_output(cmd, cwd=cwd)


base = out / "base"
base.mkdir()
subprocess.run(
    ["tar", "-xf", "-", "-C", base],
    input=run("git", "archive", protocol["base"]),
    check=True,
)
arms = list("ABC" * 3)
random.SystemRandom().shuffle(arms)
labels = {uuid.uuid4().hex[:10]: arm for arm in arms}
(out / "labels.json").write_text(json.dumps(labels))


def trial(pair):
    name, arm = pair
    d = out / name
    repo = d / "repo"
    shutil.copytree(base, repo)
    root = repo / "AGENTS.md"
    if arm != "A":
        for f in [
            *repo.glob("docs/*.md"),
            repo / "CLAUDE.md",
            repo / "apps/web/AGENTS.md",
            repo / "apps/web/CLAUDE.md",
        ]:
            if arm == "C" or f.name != "local-tasks.md":
                f.unlink()
        root.write_text(
            protocol["minimal"]
            if arm == "C"
            else "".join(root.read_text().splitlines(True)[122:146])
        )
    for args in [
        ("init", "-q"),
        ("add", "-f", "."),
        (
            "-c",
            "user.name=Trial",
            "-c",
            "user.email=trial@localhost",
            "-c",
            "commit.gpgsign=false",
            "commit",
            "-qm",
            "Snapshot",
        ),
    ]:
        run("git", *args, cwd=repo)
    assert not run("git", "status", "--porcelain", cwd=repo)
    prompt = (
        "\n".join(
            f.read_text() for f in [root, repo / "apps/web/AGENTS.md"] if f.exists()
        )
        + "\n"
        + protocol["task"]
    )
    (d / "input").write_text(prompt)
    with (d / "trace").open("w") as log, (d / "err").open("w") as err:
        result = subprocess.run(
            [
                "codex",
                "exec",
                "--ignore-user-config",
                "--ignore-rules",
                "--ephemeral",
                "--json",
                "-s",
                "read-only",
                "-c",
                "project_doc_max_bytes=0",
                "-m",
                "gpt-6.3-astra",
                "-c",
                'model_reasoning_effort="low"',
                "-o",
                d / "answer",
                "-",
            ],
            input=prompt,
            text=True,
            cwd=repo,
            stdout=log,
            stderr=err,
            timeout=240,
        )
    assert not run("git", "status", "--porcelain", cwd=repo)
    print(name, result.returncode, flush=True)


with concurrent.futures.ThreadPoolExecutor(3) as pool:
    list(pool.map(trial, labels.items()))
