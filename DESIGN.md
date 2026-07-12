# oplog-undo — design

## Identity

An undo system has four concerns that are often implemented separately:
change application, runtime history, persistence, and replay. Separate
mechanisms eventually disagree. `oplog-undo` chooses one artifact—an
append-only sequence of domain operations—and derives all four concerns from
its fold.

An undo does not remove its target. It asks the domain for a compensating
operation and appends that through the same fold. The record therefore says
what actually happened: action, compensation, and possible compensation of
that compensation.

## The central invariant

For initial state `S₀`, pure fold `A`, and durable entries `L`:

```text
liveState ≡ fold(A, S₀, L)
```

A checkpoint changes the fold's base when encountered but not the invariant.
`replay(log)` implements the right-hand side and `replayCheck()` compares it
to live state. This is not merely a debugging aid: if the invariant fails,
the saved document and the visible document are different products.

## 1. Frozen values at the boundary

Principle: a historical fact must own its payload.

The recurring failure mode is a caller passing a live array or reactive
proxy, then mutating or reconciling it in place. If the log retained that
reference, the recorded “before” value silently changes and undo becomes a
no-op. `dispatch` therefore clones first (`structuredClone` by default), then
recursively freezes the clone. Public log reads use a cached detached snapshot
as a second boundary, covering structured-clone containers whose internal
mutator methods cannot be disabled by `Object.freeze`. Snapshot identity is
stable until append or compaction invalidates it.

The operation passed to `apply` and `invert` is the owned value. Those
functions are required to be pure and must not mutate it.

## 2. One write path

Principle: alternate write paths become alternate semantics.

Every caller-owned operation entry is prepared and committed identically:

1. clone and freeze the operation;
2. call `invert(op, stateBefore)` and own that compensation;
3. call the pure `apply(stateBefore, op)`;
4. append the frozen entry;
5. publish the resulting state.

The compensation is prepared while the exact preceding state is current.
That avoids retaining a full state per undo record: transient stacks retain
two small operations, not document snapshots. Undo and redo call this same
path with an already-owned frozen compensation, so only their fresh inverse
crosses the clone/freeze boundary.

If `invert` or `apply` throws, no entry and no next state are published. A
domain may therefore reject an invalid operation without splitting live state
from its log.

## 3. Exact linear stack discipline

There are two transient stacks. A record is `(appliedOp, compensation)`.
They are reconstructible caches, never persisted separately.

- **dispatch / gesture commit:** append with effect `dispatch` or `gesture`,
  push its record onto undo, clear redo;
- **undo:** pop undo, append its compensation with effect `undo`, and push the
  newly applied undo record onto redo;
- **redo:** pop redo, append its compensation with effect `redo`, and push the
  newly applied redo record onto undo;
- **new dispatch after undo:** clear the redo branch;
- **checkpoint:** clear both stacks.

This is why “an undo is redoable” has a precise meaning: redo does not replay
the old user object. It inverts the actual appended undo operation against
the state that preceded that undo. State-dependent inversions therefore keep
their semantics.

On load, the versioned entry effects replay the same state machine and rebuild
both stacks. An `undo` with no undo target or a `redo` with no redo target is a
malformed log and is rejected.

## 4. Gesture boundaries

Principle: input frequency is not history granularity.

Drag, drawing, and typing previews may update at pointer or keystroke rate,
but history needs the semantic result. `begin()` takes a detached state
snapshot. `commit(op)` restores that base, folds one operation, and compares
the exact before/after states. Equality appends nothing. A change appends one
gesture entry. `abort()` restores the snapshot.

The core does not own transient rendering. An adapter may show previews in a
separate reactive store while the durable core remains settled. Consequently,
persistence during an open gesture serializes the last complete state rather
than a half-drawn state.

Core consumers may also mutate `history.state` for a mid-gesture preview:
commit and abort both restore the `begin()` snapshot before settling. Outside
a gesture, state must be treated as immutable; direct mutation bypasses the
log and violates the central invariant until `replayCheck()` detects it.

Nested gestures and all other history writes during a gesture throw in v0.1.
Implicitly nesting snapshots makes ownership and abort order ambiguous; the
API refuses that ambiguity.

## 5. Checkpoint compaction

Principle: compaction must make its information loss visible.

`compact()` clones and freezes current state into a checkpoint, replaces the
entry array with that single record, and clears both transient stacks. Replay
is preserved. Undo before the checkpoint is impossible and `canUndo` says so.
Operations appended afterward remain undoable until the boundary.

Persistence's `compactOnSave` creates the same one-checkpoint representation
without mutating live history. It computes the checkpoint with replay, not
with possibly transient adapter state.

## Log format

```ts
type LogEntry<Op, S> =
    | { readonly kind: 'operation'; readonly effect: 'dispatch' | 'gesture' | 'undo' | 'redo'; readonly op: Readonly<Op> }
    | { readonly kind: 'checkpoint'; readonly state: Readonly<S> }
```

The persistence envelope is:

```json
{ "format": "oplog-undo", "version": 2, "initial": {}, "entries": [] }
```

The envelope is the whole document. Load replays from its `initial` value and
does not use the live config's initial state. JSON compatibility is the wire
contract. The core's clone boundary is broader (`structuredClone`), but custom
clone values that JSON cannot represent are intentionally not persistable.
Optional save verification identifies the first operation whose owned value
would change under a JSON round trip. v0.1 rejects older formats rather than
silently migrating them.

## Solid boundary

The Solid adapter is a subpath so the zero-dependency core never imports
`solid-js`. It translates a produce-style mutation recipe into the core's pure
fold by applying it to a structured clone. `reconcile(core.state)` then
updates the owned Solid store with fine-grained reactivity. A revision signal
makes `canUndo`, `canRedo`, and `log` reactive getters.

Solid is an optional peer dependency: applications that use only the core or
persistence install no framework.

## Correctness strategy

Unit examples are necessary but not sufficient because the difficult surface
is the interaction among two stacks, log effects, gestures, and checkpoints.
The primary oracle is deliberately simpler than the implementation:

- it stores full state snapshots in `past`, `present`, and `future`;
- dispatch pushes `present`; undo and redo move snapshots;
- gestures compare exact snapshots;
- compaction clears reachability.

For 2,000 seeded sequences (80,000 actions), each action checks:

1. live state equals the snapshot oracle;
2. `canUndo` and `canRedo` equal the oracle's reachability;
3. `replayCheck()` is true;
4. JSON round-tripped entries replay to live state.

Separate batteries cover alias mutation, accessor materialization, gesture
no-ops and aborts, nested rejection, compaction boundaries, stack rebuilding,
mid-gesture persistence, mixed gesture/compaction persistence fuzzing, Solid
reactivity, and TypeScript inference/read-only surfaces.

## Complexity and tradeoffs

Let `n` be retained entries, `|op|` operation payload size, and `A` the cost of
the domain fold.

- dispatch/undo/redo: `O(|op| + A)`;
- retained history: `O(n × |op|)` plus current state;
- replay/load: `O(n × A)`;
- compact: `O(|state|)` and an intentional loss of prior undo reachability;
- snapshot undo, by contrast, can restore in `O(1)` but retains snapshot
  history (possibly sharing unchanged structure).

The default clone and recursive freeze are a real fixed cost. Benchmarks show
the operation log losing throughput to snapshot incumbents, dramatically so
when `apply` copies a large edited buffer. This library chooses auditability,
memory scaling, and one durable mechanism; it does not pretend those are free.

## Non-goals for v0.1

- branching histories or collaborative conflict resolution;
- nested or concurrent gestures;
- undo across a compaction boundary;
- asynchronous storage or migrations beyond rejecting unknown versions;
- inferring inverse operations from arbitrary state changes;
- making impure `apply` or `invert` implementations safe.
