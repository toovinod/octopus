import sys, json, statistics, shlex
from pathlib import Path

out = Path(sys.argv[1])
labels = json.loads((out / "labels.json").read_text())
judge = {j["id"]: j for j in json.loads((out / "judgment").read_text())}
assert set(judge) == set(range(9))
seen = set()
for line in (out / "judge.trace").read_text().splitlines():
    event = json.loads(line)
    if event["type"] != "item.completed":
        continue
    item = event["item"]
    if item["type"] == "agent_message":
        continue
    assert item["type"] == "command_execution" and item["exit_code"] == 0
    args = shlex.split(shlex.split(item["command"])[-1])
    assert args[0] in ["cat", "wc"]
    for path in args[1:]:
        if path == "-c":
            continue
        assert path in {
            f"{i}/{name}" for i in range(9) for name in ["change.diff", "artifact.js"]
        }
        if args[0] == "cat":
            seen.add(path)
assert len(seen) == 18
runs = []
for i, answer in enumerate(sorted(out.glob("*/answer"))):
    d = answer.parent
    arm = labels[d.name]
    events = [json.loads(line) for line in (d / "trace").read_text().splitlines()]
    assert events[-1]["type"] == "turn.completed"
    opened = []
    failed = []
    for e in events:
        if e["type"] != "item.completed":
            continue
        item = e["item"]
        if item["type"] == "agent_message":
            continue
        assert item["type"] == "command_execution", item["type"]
        args = shlex.split(shlex.split(item["command"])[-1])
        assert args[0] in ["cat", "head"]
        for path in args[1:]:
            if path.startswith("-"):
                continue
            assert (
                path.startswith(("apps/web/", "node_modules/"))
                and ".." not in path
                and not set(path) & set(";&|$")
            )
            (opened if item["exit_code"] == 0 else failed).append(path)
    result = json.loads((d / "result").read_text())
    j = judge[i]
    runs.append(
        dict(
            id=i,
            arm=arm,
            opened=opened,
            failed=failed,
            probe=result["score"],
            ms=round(result["ms"], 2),
            judge=j,
            total=sum(result["score"]) + j["types"] + j["clarity"],
        )
    )
medians = {
    a: statistics.median(r["total"] for r in runs if r["arm"] == a) for a in "ABC"
}
winner = "C"
for a in "BA":
    if medians[a] >= medians[winner] + 2:
        winner = a
print(
    json.dumps(
        dict(
            medians=medians,
            winner=winner,
            worker="gpt-6.3-astra low",
            judge="gpt-6.2-astra",
            runs=runs,
        ),
        indent=2,
    )
)
