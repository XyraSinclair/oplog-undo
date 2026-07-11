import { createSignal, type Accessor } from 'solid-js'
import { createStore, reconcile, type Store } from 'solid-js/store'
import {
    createUndoLog,
    type Gesture,
    type LogEntry,
    type UndoLog,
} from './index.js'

export interface CreateUndoableStoreConfig<S extends object, Op> {
    initial: S
    /** A Solid produce-style mutation recipe. It must be deterministic. */
    apply: (draft: S, op: Op) => void
    invert: (op: Op, stateBefore: S) => Op
    clone?: (op: Op) => Op
}

export interface UndoableStoreControls<S extends object, Op> {
    dispatch(op: Op): void
    undo(): boolean
    redo(): boolean
    readonly canUndo: boolean
    readonly canRedo: boolean
    begin(): Gesture<S, Op>
    compact(): void
    readonly log: readonly LogEntry<Op, S>[]
    readonly core: UndoLog<S, Op>
}

export type UndoableStore<S extends object, Op> = readonly [
    state: Store<S>,
    controls: UndoableStoreControls<S, Op>,
]

/**
 * Solid's createStore shape with operation dispatch in place of raw setters.
 * The recipe is folded on a plain clone; reconcile mirrors the authoritative
 * core state into Solid while preserving fine-grained reactivity.
 */
export function createUndoableStore<S extends object, Op>(
    config: CreateUndoableStoreConfig<S, Op>,
): UndoableStore<S, Op> {
    const core = createUndoLog<S, Op>({
        initial: config.initial,
        apply: (state, op) => {
            const next = structuredClone(state)
            config.apply(next, op)
            return next
        },
        invert: config.invert,
        clone: config.clone,
    })
    const [state, setState] = createStore(structuredClone(config.initial))
    const [revision, setRevision] = createSignal(0, { equals: false })

    const sync = (): void => {
        setState(reconcile(core.state))
        setRevision((value) => value + 1)
    }

    const reactive = (read: () => boolean): Accessor<boolean> => () => {
        revision()
        return read()
    }
    const canUndo = reactive(() => core.canUndo)
    const canRedo = reactive(() => core.canRedo)

    const controls: UndoableStoreControls<S, Op> = {
        dispatch(op) {
            core.dispatch(op)
            sync()
        },
        undo() {
            const changed = core.undo()
            if (changed) sync()
            return changed
        },
        redo() {
            const changed = core.redo()
            if (changed) sync()
            return changed
        },
        get canUndo() {
            return canUndo()
        },
        get canRedo() {
            return canRedo()
        },
        begin() {
            const gesture = core.begin()
            setRevision((value) => value + 1)
            return {
                before: gesture.before,
                commit(op) {
                    const changed = gesture.commit(op)
                    sync()
                    return changed
                },
                abort() {
                    gesture.abort()
                    sync()
                },
            }
        },
        compact() {
            core.compact()
            setRevision((value) => value + 1)
        },
        get log() {
            revision()
            return core.log
        },
        core,
    }
    return [state, controls]
}
