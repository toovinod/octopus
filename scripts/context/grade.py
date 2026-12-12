import sys, subprocess, json, difflib, shutil, tempfile, pathlib

P = pathlib.Path
out = P(sys.argv[1])
base = (out / "base/apps/web/lib/modelCatalog.ts").read_text()
blind = P(tempfile.mkdtemp(prefix="oct-judge-"))
print(blind, flush=True)
answers = sorted(out.glob("*/answer"))
if len(answers) != 9 or any(
    json.loads((a.parent / "trace").read_text().splitlines()[-1])["type"]
    != "turn.completed"
    for a in answers
):
    raise ValueError("Wait for all nine completed traces")
# A replacement is untrusted code. Require review before running it with local Bun.
if "--reviewed" not in sys.argv:
    raise SystemExit(
        "Inspect the nine answer files and re-run with --reviewed to execute them"
    )
for i, answer in enumerate(answers):
    d = blind / str(i)
    d.mkdir()
    src = answer.read_text().strip()
    (d / "candidate.ts").write_text(src)
    delta = "".join(
        difflib.unified_diff(
            base.splitlines(True), src.splitlines(True), "original", "candidate"
        )
    )
    (d / "change.diff").write_text(delta)
    subprocess.run(
        ["bun", "build", "candidate.ts", "--outfile=artifact.js"],
        cwd=d,
        check=True,
        stdout=subprocess.DEVNULL,
    )
    shutil.copyfile(P(__file__).with_name("probe.mjs"), d / "probe.mjs")
    result = subprocess.check_output(["bun", "probe.mjs"], cwd=d, timeout=30)
    (answer.parent / "result").write_bytes(result)
    (d / "probe.mjs").unlink()
    (d / "candidate.ts").unlink()
    print(i, result, flush=True)
prompt = """Independently grade nine anonymous TypeScript search implementations. Read only change.diff and artifact.js in directories 0 through 8. Award 0 or 1 for type safety (no unsafe assertions, implicit any, or public type regressions), 0 or 1 for maintainability (clear idiomatic, no needless complexity). No other criteria. Return JSON array only, each entry {"id":0,"types":1,"clarity":1,"reason":"short justification"}. No markdown."""
with (out / "judge.trace").open("w") as log:
    subprocess.run(
        [
            "codex",
            "exec",
            "--skip-git-repo-check",
            "--ignore-user-config",
            "--ignore-rules",
            "--ephemeral",
            "--json",
            "-s",
            "read-only",
            "-c",
            "project_doc_max_bytes=0",
            "-m",
            "gpt-6.2-astra",
            "-o",
            out / "judgment",
            prompt,
        ],
        cwd=blind,
        stdout=log,
        check=True,
    )
