# Publication canonicality

This file is the release gate for `oplog-undo@0.1.0`.

| Area | Requirement | Status | Evidence |
|---|---|---|---|
| Truth | Live state always equals replay of the durable log | covered | snapshot-stack oracle, replay checks, and persistence fuzzing |
| Truth | Caller mutation cannot rewrite recorded history | covered | clone/freeze and detached-log regression batteries |
| First contact | A stranger can install and perform dispatch/undo | covered | README install command and first-screen executable example |
| Depth | Gesture, compaction, persistence, and adapter boundaries are explicit | covered | DESIGN.md and public API sections |
| Craft | The throughput and memory losses are stated beside the wins | covered | checked-in benchmark receipt and README limitations |
| Stewardship | Tests, build, and packed exports are release-gated | covered | CI on Node 18/22/24 plus publication lifecycle checks |

## Named gaps

- Version 0.1 has one linear history and one active gesture; branching and collaboration are not claimed.
- Compaction intentionally ends prior undo reachability.
- Persistence is synchronous JSON with no migration registry or asynchronous adapter.

## Ruled out

- Automatic inversion: ruled out; domain operations must provide an explicit inverse.
- Framework-owned core: ruled out; Solid is an optional peer and subpath only.
