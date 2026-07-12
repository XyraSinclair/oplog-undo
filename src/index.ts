/** Why an operation appears in the append-only artifact. */
export type OperationEffect = 'dispatch' | 'gesture' | 'undo' | 'redo'

export interface OperationEntry<Op> {
    readonly kind: 'operation'
    readonly effect: OperationEffect
    readonly op: Readonly<Op>
}

export interface CheckpointEntry<S = unknown> {
    readonly kind: 'checkpoint'
    readonly state: Readonly<S>
}

/** A frozen operation or a compaction checkpoint in the durable log. */
export type LogEntry<Op, S = unknown> = OperationEntry<Op> | CheckpointEntry<S>

export interface UndoLogConfig<S, Op> {
    initial: S
    apply: (state: S, op: Op) => S
    invert: (op: Op, stateBefore: S) => Op
    clone?: (op: Op) => Op
}

export interface Gesture<S, Op> {
    /** A detached snapshot of state at begin(). */
    readonly before: Readonly<S>
    /** Apply and append one operation, or return false when it changes nothing. */
    commit(op: Op): boolean
    /** Close the gesture and restore its exact starting state. */
    abort(): void
}

export interface UndoLog<S, Op> {
    readonly state: S
    dispatch(op: Op): void
    undo(): boolean
    redo(): boolean
    readonly canUndo: boolean
    readonly canRedo: boolean
    begin(): Gesture<S, Op>
    readonly log: readonly LogEntry<Op, S>[]
    replay(log: readonly LogEntry<Op, S>[]): S
    replayCheck(): boolean
    compact(): void
}

interface HistoryRecord<Op> {
    op: Op
    compensation: Op
}

type InternalOperationEntry<Op> = {
    readonly kind: 'operation'
    readonly effect: OperationEffect
    readonly op: Op
}

type InternalLogEntry<S, Op> = InternalOperationEntry<Op> | {
    readonly kind: 'checkpoint'
    readonly state: S
}

const cloneState = <S>(state: S): S => structuredClone(state)

const isObject = (value: unknown): value is object =>
    (typeof value === 'object' && value !== null) || typeof value === 'function'

/** Recursively freezes the cloned property graph. Cycles are supported. */
function deepFreeze<T>(value: T, seen = new WeakSet<object>()): T {
    if ((typeof value !== 'object' && typeof value !== 'function') || value === null) return value
    const object = value as object
    if (seen.has(object)) return value
    seen.add(object)

    if (value instanceof Map) {
        for (const [key, item] of value) {
            deepFreeze(key, seen)
            deepFreeze(item, seen)
        }
    } else if (value instanceof Set) {
        for (const item of value) deepFreeze(item, seen)
    } else if (!ArrayBuffer.isView(value)) {
        for (const key of Reflect.ownKeys(object)) {
            const descriptor = Object.getOwnPropertyDescriptor(object, key)
            if (descriptor && 'value' in descriptor) deepFreeze(descriptor.value, seen)
        }
    }
    // JavaScript engines reject Object.freeze() on non-empty typed arrays.
    // They are still detached from the caller by structuredClone.
    return ArrayBuffer.isView(value) ? value : Object.freeze(value)
}

function sameValue(
    a: unknown,
    b: unknown,
    seenA = new WeakMap<object, object>(),
    seenB = new WeakMap<object, object>(),
): boolean {
    if (Object.is(a, b)) return true
    if (typeof a !== 'object' || a === null || typeof b !== 'object' || b === null) return false
    if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false
    if (seenA.has(a) || seenB.has(b)) return seenA.get(a) === b && seenB.get(b) === a
    seenA.set(a, b)
    seenB.set(b, a)

    if (a instanceof Date && b instanceof Date) return Object.is(a.getTime(), b.getTime())
    if (a instanceof RegExp && b instanceof RegExp) return a.source === b.source && a.flags === b.flags
    if (a instanceof ArrayBuffer && b instanceof ArrayBuffer) {
        if (a.byteLength !== b.byteLength) return false
        const aa = new Uint8Array(a)
        const bb = new Uint8Array(b)
        return aa.every((byte, index) => byte === bb[index])
    }
    if (ArrayBuffer.isView(a) && ArrayBuffer.isView(b)) {
        if (a.byteLength !== b.byteLength) return false
        const aa = new Uint8Array(a.buffer, a.byteOffset, a.byteLength)
        const bb = new Uint8Array(b.buffer, b.byteOffset, b.byteLength)
        return aa.every((byte, index) => byte === bb[index])
    }
    if (a instanceof Map && b instanceof Map) {
        if (a.size !== b.size) return false
        const left = [...a]
        const right = [...b]
        return left.every(([key, value], index) => {
            const pair = right[index]
            return pair !== undefined
                && sameValue(key, pair[0], seenA, seenB)
                && sameValue(value, pair[1], seenA, seenB)
        })
    }
    if (a instanceof Set && b instanceof Set) {
        if (a.size !== b.size) return false
        const right = [...b]
        return [...a].every((value, index) => sameValue(value, right[index], seenA, seenB))
    }

    const aKeys = Reflect.ownKeys(a).filter((key) => Object.prototype.propertyIsEnumerable.call(a, key))
    const bKeys = Reflect.ownKeys(b).filter((key) => Object.prototype.propertyIsEnumerable.call(b, key))
    if (aKeys.length !== bKeys.length) return false
    return aKeys.every((key) =>
        bKeys.includes(key) && sameValue(Reflect.get(a, key), Reflect.get(b, key), seenA, seenB))
}

class UndoLogImpl<S, Op> implements UndoLog<S, Op> {
    private readonly initial: S
    private current: S
    private entries: InternalLogEntry<S, Op>[] = []
    private undoStack: HistoryRecord<Op>[] = []
    private redoStack: HistoryRecord<Op>[] = []
    private activeGesture: { snapshot: S } | undefined
    private revision = 0
    private cachedLog: { revision: number; value: readonly LogEntry<Op, S>[] } | undefined

    constructor(private readonly config: UndoLogConfig<S, Op>) {
        this.initial = cloneState(config.initial)
        this.current = cloneState(config.initial)
    }

    get state(): S {
        return this.current
    }

    get log(): readonly LogEntry<Op, S>[] {
        if (this.cachedLog?.revision === this.revision) return this.cachedLog.value
        const detached = this.entries.map((entry): InternalLogEntry<S, Op> =>
            entry.kind === 'checkpoint'
                ? deepFreeze({ kind: 'checkpoint', state: deepFreeze(cloneState(entry.state)) })
                : deepFreeze({ kind: 'operation', effect: entry.effect, op: this.cloneFrozenOp(entry.op) }))
        const value: readonly LogEntry<Op, S>[] = Object.freeze(detached)
        this.cachedLog = { revision: this.revision, value }
        return value
    }

    get canUndo(): boolean {
        return this.activeGesture === undefined && this.undoStack.length > 0
    }

    get canRedo(): boolean {
        return this.activeGesture === undefined && this.redoStack.length > 0
    }

    dispatch(op: Op): void {
        this.assertNoGesture('dispatch')
        const record = this.append(op, 'dispatch')
        this.undoStack.push(record)
        this.redoStack = []
    }

    undo(): boolean {
        this.assertNoGesture('undo')
        const prior = this.undoStack.pop()
        if (prior === undefined) return false
        try {
            const undoRecord = this.append(prior.compensation, 'undo')
            this.redoStack.push(undoRecord)
            return true
        } catch (error) {
            this.undoStack.push(prior)
            throw error
        }
    }

    redo(): boolean {
        this.assertNoGesture('redo')
        const prior = this.redoStack.pop()
        if (prior === undefined) return false
        try {
            const redoRecord = this.append(prior.compensation, 'redo')
            this.undoStack.push(redoRecord)
            return true
        } catch (error) {
            this.redoStack.push(prior)
            throw error
        }
    }

    begin(): Gesture<S, Op> {
        if (this.activeGesture !== undefined) throw new Error('Nested gestures are not supported')
        const snapshot = cloneState(this.current)
        const token = { snapshot }
        this.activeGesture = token
        let closed = false

        const close = (): void => {
            if (closed || this.activeGesture !== token) throw new Error('Gesture is already closed')
            closed = true
            this.activeGesture = undefined
        }

        return {
            before: deepFreeze(cloneState(snapshot)),
            commit: (op: Op): boolean => {
                if (closed || this.activeGesture !== token) throw new Error('Gesture is already closed')
                this.current = cloneState(snapshot)
                const prepared = this.prepare(op)
                if (sameValue(prepared.after, snapshot)) {
                    close()
                    return false
                }
                this.commitPrepared(prepared, 'gesture')
                this.undoStack.push({ op: prepared.op, compensation: prepared.compensation })
                this.redoStack = []
                close()
                return true
            },
            abort: (): void => {
                if (closed || this.activeGesture !== token) throw new Error('Gesture is already closed')
                this.current = cloneState(snapshot)
                close()
            },
        }
    }

    replay(log: readonly LogEntry<Op, S>[]): S {
        let state = cloneState(this.initial)
        for (const entry of log) {
            if (entry.kind === 'checkpoint') state = cloneState(entry.state as S)
            else state = this.config.apply(state, entry.op as Op)
        }
        return state
    }

    replayCheck(): boolean {
        return sameValue(this.replay(this.entries), this.current)
    }

    compact(): void {
        this.assertNoGesture('compact')
        const checkpoint = deepFreeze({
            kind: 'checkpoint' as const,
            state: deepFreeze(cloneState(this.current)),
        })
        this.entries = [checkpoint]
        this.undoStack = []
        this.redoStack = []
        this.revision++
    }

    /** Restore already-validated entries and rebuild transient stacks. */
    restore(log: readonly LogEntry<Op, S>[]): void {
        if (this.entries.length !== 0) throw new Error('Can only restore into an empty undo log')
        for (const source of log) {
            if (source.kind === 'checkpoint') {
                const checkpoint = deepFreeze({
                    kind: 'checkpoint' as const,
                    state: deepFreeze(cloneState(source.state as S)),
                })
                this.entries.push(checkpoint)
                this.revision++
                this.current = cloneState(source.state as S)
                this.undoStack = []
                this.redoStack = []
                continue
            }

            const prepared = this.prepare(source.op as Op)
            this.commitPrepared(prepared, source.effect)
            const record = { op: prepared.op, compensation: prepared.compensation }
            if (source.effect === 'dispatch' || source.effect === 'gesture') {
                this.undoStack.push(record)
                this.redoStack = []
            } else if (source.effect === 'undo') {
                if (this.undoStack.pop() === undefined) throw new Error('Invalid log: undo has no target')
                this.redoStack.push(record)
            } else {
                if (this.redoStack.pop() === undefined) throw new Error('Invalid log: redo has no target')
                this.undoStack.push(record)
            }
        }
    }

    // Per-instance so ownership is non-transferable: an op this log froze,
    // dispatched into ANOTHER log, goes through that log's own clone path
    // (including any custom clone) instead of being trusted on sight.
    private readonly ownedFrozenOps = new WeakSet<object>()

    private prepare(op: Op): { op: Op; compensation: Op; after: S } {
        const stored = isObject(op) && this.ownedFrozenOps.has(op) ? op : this.freezeOp(op)
        const compensation = this.freezeOp(this.config.invert(stored, this.current))
        return {
            op: stored,
            compensation,
            after: this.config.apply(this.current, stored),
        }
    }

    private append(op: Op, effect: OperationEffect): HistoryRecord<Op> {
        const prepared = this.prepare(op)
        this.commitPrepared(prepared, effect)
        return { op: prepared.op, compensation: prepared.compensation }
    }

    private commitPrepared(prepared: { op: Op; after: S }, effect: OperationEffect): void {
        const entry = deepFreeze({ kind: 'operation' as const, effect, op: prepared.op })
        this.current = prepared.after
        this.entries.push(entry)
        this.revision++
    }

    private freezeOp(op: Op): Op {
        const frozen = this.cloneFrozenOp(op)
        if (isObject(frozen)) this.ownedFrozenOps.add(frozen)
        return frozen
    }

    private cloneFrozenOp(op: Op): Op {
        const cloned = this.config.clone ? this.config.clone(op) : structuredClone(op)
        return deepFreeze(cloned)
    }

    private assertNoGesture(action: string): void {
        if (this.activeGesture !== undefined) throw new Error(`Cannot ${action} during an active gesture`)
    }
}

export function createUndoLog<S, Op>(config: UndoLogConfig<S, Op>): UndoLog<S, Op> {
    return new UndoLogImpl(config)
}

/** Rehydrate a persisted log and reconstruct its transient undo/redo stacks. */
export function restoreUndoLog<S, Op>(
    config: UndoLogConfig<S, Op>,
    log: readonly LogEntry<Op, S>[],
): UndoLog<S, Op> {
    const restored = new UndoLogImpl(config)
    restored.restore(log)
    return restored
}
