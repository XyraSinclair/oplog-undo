# oplog-undo

```ts
import { createUndoLog } from 'oplog-undo'
type Op = { by: number }
const history = createUndoLog({
    initial: { count: 0 },
    apply: (state, op: Op) => ({ count: state.count + op.by }),
    invert: (op) => ({ by: -op.by }),
})
history.dispatch({ by: 3 })
history.undo()
JSON.stringify(history.log)
```

Your undo history is your save file. Undo and redo are compensating operations
appended to the same log as user edits, so replay, persistence, audit, and
history are one mechanism rather than four mechanisms that can drift apart.

## Why this exists

Most undo libraries treat history as runtime machinery hidden behind a store.
`oplog-undo` treats history as the durable product:

| library / approach | retained history | durable artifact |
|---|---|---|
| `redux-undo` | full state snapshots | snapshot-stack internals |
| `zundo` | snapshots by default; optional user-supplied diffs | temporal store internals |
| Immer patches | forward/inverse implementation patches | patches coupled to Immer's data model |
| **oplog-undo** | domain operations + their compensations | **the append-only operation log itself** |

That distinction matters in editors and other long-lived documents. A domain
operation such as “move node 7 from A to B” is small, auditable, replayable,
and migratable. Ten thousand copies of the document are none of those things.

## The five rules

1. **The log contains frozen values.** `dispatch` clones an operation at the
   boundary, recursively freezes its property graph, and never retains the
   caller's object. Even exotic structured-clone values are detached again
   for the public log, so outside mutation cannot alter internal history.
   The detached log snapshot keeps the same identity until the log mutates.
2. **There is one write path.** User edits, undo compensations, and redo
   compensations all pass through the same pure `apply` fold. The log grows;
   it does not move a cursor backward.
3. **`state ≡ replay(log)`.** `replayCheck()` makes this executable, and the
   test suite checks it after every action in 2,000 seeded random sequences.
4. **Gestures have boundaries.** `begin()` snapshots once; `commit(op)` folds
   exactly one operation against that snapshot; an unchanged result appends
   nothing; `abort()` restores the snapshot exactly.
5. **Undo is linear.** Undo targets the last active operation. Its appended
   compensation becomes redoable; redo compensates that compensation. A new
   user dispatch clears the redo branch.

`apply` and `invert` must be pure and deterministic. JSON-shaped operations
are the portable sweet spot. The default clone is `structuredClone`; provide
`clone` when an operation uses a domain-specific representation.

Treat `history.state` as immutable outside an active gesture. Direct mutation
bypasses the log and silently breaks `state ≡ replay(log)`; `replayCheck()`
catches the divergence.

## API

```ts
const history = createUndoLog<S, Op>({
    initial,
    apply: (state, op) => nextState,
    invert: (op, stateBefore) => compensatingOp,
    clone: (op) => clonedOp, // optional; default structuredClone
})

history.state
history.dispatch(op)
history.undo()              // false when no active operation exists
history.redo()              // false when no compensation is redoable
history.canUndo
history.canRedo
history.log                 // readonly detached LogEntry[]; stable identity until mutation
history.replay(history.log)
history.replayCheck()
history.compact()
```

`invert` receives the exact state from before its operation. Compensations are
prepared while that state is current, so history retains operations rather
than old states.

### Gestures

```ts
const drag = history.begin()
// Render any number of transient pointer updates outside the core.
drag.commit({ kind: 'move', id, before, after }) // one durable operation
// or: drag.abort()
```

Only one gesture may be open in v0.1. Nested `begin()` calls and
dispatch/undo/redo/compact during a gesture throw. Persistence reads the
settled log, so saving mid-gesture never captures a transient half-state.
Transient preview mutation during the gesture is safe: both `commit()` and
`abort()` first rebase the core from the snapshot taken by `begin()`.

### Compaction

`compact()` replaces history with one frozen checkpoint containing current
state. Replay is unchanged. The checkpoint is deliberately not undoable:
`canUndo` becomes false, and only operations appended after compaction may be
undone. This is a hard history boundary, not a hidden lossy optimization.

## Solid adapter

`oplog-undo/solid` owns a Solid store and accepts a `produce`-style mutation
recipe. Its boolean getters are reactive.

```ts
import { createUndoableStore } from 'oplog-undo/solid'

const [state, history] = createUndoableStore({
    initial: { count: 0 },
    apply: (draft, op: { by: number }) => { draft.count += op.by },
    invert: (op) => ({ by: -op.by }),
})

history.dispatch({ by: 1 })
state.count       // 1
history.canUndo   // reactive
```

`solid-js` is an optional peer dependency. Importing the core never imports
Solid.

## Persistence adapter

`oplog-undo/persist` writes a versioned, self-contained JSON document and
restores live state by replay, including undo/redo reachability.

```ts
import { LocalStorageAdapter, save, load } from 'oplog-undo/persist'

const storage = new LocalStorageAdapter()
save(storage, 'document', history, { compactOnSave: false, verify: true })
const restored = load(storage, 'document', config)
```

`StorageAdapter` is the three-method `getItem`/`setItem`/`removeItem`
interface. `{ compactOnSave: true }` writes a single checkpoint without
mutating live history. The save file is the whole document: format v2 records
both the original `initial` state and the entries, and `load()` deliberately
ignores `config.initial` in favor of the envelope's initial state. v0.1
rejects older versions rather than silently migrating them.

The wire contract is a JSON round trip, so persisted operations and state must
be JSON-compatible (and therefore structured-cloneable). This validation is
off by default. `{ verify: true }` round-trips the initial state and every
entry before writing, then identifies the first operation whose semantics
would change under JSON (for example `NaN`, `-0`, `Date`, or `Map`).

## Receipts

Node 24.13.1, Apple M5 Max, macOS; reproduce with `npm run bench`. The
publication-gate run used a shared machine at load average
11.05/11.69/13.85 before and 11.04/11.68/13.83 after, so these are loaded-host
receipts, not a quiet-machine ceiling. The script uses `cyclebench` to
interleave candidates and verify equal outputs, runs each memory candidate in
five isolated `--expose-gc` processes, reports their median, and writes raw
samples to ignored `bench/latest.json`.

### Retained memory after 10,000 dispatches

The logical state is ~1 MiB: a 32 KiB edited `Uint8Array` plus a shared 992 KiB
stable payload. This gives the snapshot libraries structural sharing rather
than manufacturing the worst case where every edit duplicates all 1 MiB.

| history | retained heap + array buffers |
|---|---:|
| **oplog-undo** | **4.81 MiB** |
| `redux-undo` | 314.22 MiB |
| `zundo` | 314.25 MiB |

Snapshot history is `O(n × changed state)` (and `O(n × state)` when each edit
rebuilds the whole state); this operation log is `O(n × operation)`.

### Dispatch + undo throughput

Each measured call creates a session, dispatches, then undoes every operation;
the headline equally weights 10-op and 100-op sessions.

| history | median session | versus fastest |
|---|---:|---:|
| `zundo` | 16.5 µs | fastest (statistical tie) |
| `redux-undo` | 16.8 µs | 1.02× |
| **oplog-undo** | 142 µs | 8.60× |

The cost is chiefly the safety boundary: each caller-owned operation and each
fresh inverse is cloned and frozen. Library-owned frozen compensations are
reused by undo/redo. Small domain operations keep the absolute cost modest,
but this library is not the throughput winner.

### Undo throughput tradeoff

With a 32 KiB edit, an undo+redo round trip takes 5.65 µs here versus 134 ns
for `redux-undo` and 419 ns for `zundo`: a 42.2× steady-state ratio to the
fastest snapshot incumbent in this loaded run. An apply-only control takes
3.28 µs, so more than half the oplog time is the two required domain folds;
the remainder includes the clone/freeze ownership boundary for two fresh
inverse operations. Snapshot undo restores a reference in `O(1)` and pays
neither cost on this path.

### Persistence size

For the same 100-operation session over a ~0.75 MiB JSON state:

| representation | bytes |
|---|---:|
| **operation log** | **5,893** |
| snapshot stack | 77,188,029 |

## Verification

The 24-test suite includes frozen-payload and getter materialization batteries,
owned-operation clone counts, stable log identity, gesture no-op/abort/nesting
cases, compaction-boundary behavior, self-contained persistence and optional
JSON-safety checks, Solid reactive-root tests, and a snapshot-stack oracle.
The oracle executes 2,000 deterministic seeds / 80,000 actions across dispatch,
undo, redo, gesture commit/abort, and compact. After every action it checks
live state, `canUndo`, `canRedo`, `replayCheck()`, and JSON-log replay. A
separate 500-seed persistence fuzz mixes gestures and compaction into save/load
round trips.

## Limitations

- Undo time includes `apply`; expensive folds make snapshot restoration much
  faster.
- The safety clone/freeze boundary is measurable (see receipts).
- Compaction permanently discards undo reachability before its checkpoint.
- v0.1 supports one active gesture and one linear history, not nested gestures
  or collaborative/branching merge semantics.
- Persistence is deliberately JSON, with no schema migration registry or
  asynchronous storage protocol in v0.1.

## Install

```sh
npm install oplog-undo
```

## License

MIT © Xyra Sinclair
