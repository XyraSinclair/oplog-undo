import { describe, expect, expectTypeOf, it } from 'vitest'
import {
    createUndoLog,
    restoreUndoLog,
    type LogEntry,
    type UndoLog,
} from './index.js'
import { nextRandom, testConfig, type TestOp, type TestState } from './test-kit.js'

class SnapshotOracle {
    state: TestState = structuredClone(testConfig.initial)
    private past: TestState[] = []
    private future: TestState[] = []

    get canUndo(): boolean { return this.past.length > 0 }
    get canRedo(): boolean { return this.future.length > 0 }

    dispatch(op: TestOp): void {
        this.past.push(structuredClone(this.state))
        this.state = testConfig.apply(this.state, op)
        this.future = []
    }

    undo(): boolean {
        const state = this.past.pop()
        if (state === undefined) return false
        this.future.push(structuredClone(this.state))
        this.state = state
        return true
    }

    redo(): boolean {
        const state = this.future.pop()
        if (state === undefined) return false
        this.past.push(structuredClone(this.state))
        this.state = state
        return true
    }

    gesture(op: TestOp, abort: boolean): void {
        const before = structuredClone(this.state)
        if (abort) {
            this.state = before
            return
        }
        const after = testConfig.apply(before, op)
        if (JSON.stringify(after) === JSON.stringify(before)) return
        this.past.push(before)
        this.future = []
        this.state = after
    }

    compact(): void {
        this.past = []
        this.future = []
    }
}

const randomOp = (random: () => number): TestOp => {
    const key = random() % 2 === 0 ? 'x' : 'y'
    return random() % 2 === 0
        ? { kind: 'add', key, by: (random() % 11) - 5 }
        : { kind: 'set', key, value: (random() % 31) - 15 }
}

describe('createUndoLog', () => {
    it('uses compensating operations without rewinding the log', () => {
        const history = createUndoLog(testConfig)
        history.dispatch({ kind: 'add', key: 'x', by: 4 })
        history.dispatch({ kind: 'add', key: 'y', by: 7 })
        expect(history.state).toEqual({ x: 4, y: 7 })

        expect(history.undo()).toBe(true)
        expect(history.state).toEqual({ x: 4, y: 0 })
        expect(history.log.map((entry) => entry.kind === 'operation' ? entry.effect : entry.kind))
            .toEqual(['dispatch', 'dispatch', 'undo'])

        expect(history.redo()).toBe(true)
        expect(history.state).toEqual({ x: 4, y: 7 })
        expect(history.log).toHaveLength(4)
        expect(history.replayCheck()).toBe(true)
    })

    it('follows linear stack semantics across interleaved undo and redo', () => {
        const history = createUndoLog(testConfig)
        history.dispatch({ kind: 'set', key: 'x', value: 1 })
        history.dispatch({ kind: 'set', key: 'x', value: 2 })
        history.undo()
        history.undo()
        history.redo()
        history.undo()
        history.redo()
        history.redo()
        expect(history.state.x).toBe(2)

        history.undo()
        history.dispatch({ kind: 'set', key: 'y', value: 9 })
        expect(history.canRedo).toBe(false)
        expect(history.state).toEqual({ x: 1, y: 9 })
        expect(history.replayCheck()).toBe(true)
    })

    it('matches a snapshot-stack oracle through 2,000 seeded random sequences', () => {
        for (let seed = 1; seed <= 2_000; seed++) {
            const random = nextRandom(seed)
            const history = createUndoLog(testConfig)
            const oracle = new SnapshotOracle()

            for (let step = 0; step < 40; step++) {
                const action = random() % 7
                if (action <= 1) {
                    const op = randomOp(random)
                    history.dispatch(op)
                    oracle.dispatch(op)
                } else if (action === 2) {
                    expect(history.undo()).toBe(oracle.undo())
                } else if (action === 3) {
                    expect(history.redo()).toBe(oracle.redo())
                } else if (action <= 5) {
                    const op = randomOp(random)
                    const abort = action === 5
                    const gesture = history.begin()
                    oracle.gesture(op, abort)
                    if (abort) gesture.abort()
                    else gesture.commit(op)
                } else {
                    history.compact()
                    oracle.compact()
                }

                expect(history.state, `seed ${seed}, step ${step}`).toEqual(oracle.state)
                expect(history.canUndo, `canUndo seed ${seed}, step ${step}`).toBe(oracle.canUndo)
                expect(history.canRedo, `canRedo seed ${seed}, step ${step}`).toBe(oracle.canRedo)
                expect(history.replayCheck(), `replay seed ${seed}, step ${step}`).toBe(true)
                const jsonLog = JSON.parse(JSON.stringify(history.log)) as LogEntry<TestOp, TestState>[]
                expect(history.replay(jsonLog), `JSON seed ${seed}, step ${step}`).toEqual(history.state)
            }
        }
    }, 30_000)
})

describe('frozen operation values', () => {
    it('detaches and deeply freezes an operation at dispatch', () => {
        const history = createUndoLog(testConfig)
        const op: TestOp = { kind: 'set', key: 'x', value: 2, meta: { label: 'before' } }
        history.dispatch(op)
        op.value = 99
        if (op.kind === 'set' && op.meta) op.meta.label = 'after'

        const entry = history.log[0]
        expect(entry?.kind).toBe('operation')
        if (entry?.kind !== 'operation') throw new Error('expected operation')
        expect(entry.op).toEqual({ kind: 'set', key: 'x', value: 2, meta: { label: 'before' } })
        expect(Object.isFrozen(entry.op)).toBe(true)
        expect(Object.isFrozen(entry.op.meta)).toBe(true)
        expect(() => { (entry.op as TestOp).value = 5 }).toThrow()
    })

    it('materializes a getter while cloning instead of retaining a live source', () => {
        let current = 3
        let reads = 0
        const op = {
            kind: 'set' as const,
            key: 'x' as const,
            get value() {
                reads++
                return current
            },
        }
        const history = createUndoLog(testConfig)
        history.dispatch(op)
        current = 100

        const entry = history.log[0]
        if (entry?.kind !== 'operation') throw new Error('expected operation')
        expect(entry.op.value).toBe(3)
        expect(reads).toBe(1)
        expect(Object.getOwnPropertyDescriptor(entry.op, 'value')?.get).toBeUndefined()
    })

    it('detaches exotic containers again when exposing the public log', () => {
        type MapOp = { values: Map<string, number> }
        const history = createUndoLog<{ size: number }, MapOp>({
            initial: { size: 0 },
            apply: (_state, op) => ({ size: op.values.size }),
            invert: () => ({ values: new Map() }),
        })
        history.dispatch({ values: new Map([['kept', 1]]) })
        const exposed = history.log[0]
        if (exposed?.kind !== 'operation') throw new Error('expected operation')
        ;(exposed.op.values as Map<string, number>).set('outside mutation', 2)

        expect(history.replayCheck()).toBe(true)
        history.dispatch(exposed.op as MapOp)
        ;(exposed.op.values as Map<string, number>).set('later mutation', 3)
        const fresh = history.log[0]
        if (fresh?.kind !== 'operation') throw new Error('expected operation')
        expect(fresh.op.values.size).toBe(1)
        expect(history.replayCheck()).toBe(true)
    })

    it('clones only the fresh inverse when undoing a library-owned compensation', () => {
        let clones = 0
        const history = createUndoLog({
            ...testConfig,
            clone: (op: TestOp) => {
                clones++
                return structuredClone(op)
            },
        })
        history.dispatch({ kind: 'set', key: 'x', value: 4 })
        clones = 0

        expect(history.undo()).toBe(true)
        expect(clones).toBe(1)
        expect(history.state.x).toBe(0)
    })
})

describe('public log snapshots', () => {
    it('keeps identity stable until the log mutates', () => {
        const history = createUndoLog(testConfig)
        const empty = history.log
        expect(history.log).toBe(empty)

        history.dispatch({ kind: 'set', key: 'x', value: 3 })
        const dispatched = history.log
        expect(dispatched).not.toBe(empty)
        expect(history.log).toBe(dispatched)

        history.compact()
        expect(history.log).not.toBe(dispatched)
    })
})

describe('gesture boundaries', () => {
    it('emits one entry for a change and none for a no-op', () => {
        const history = createUndoLog(testConfig)
        expect(history.begin().commit({ kind: 'set', key: 'x', value: 0 })).toBe(false)
        expect(history.log).toHaveLength(0)
        expect(history.begin().commit({ kind: 'set', key: 'x', value: 8 })).toBe(true)
        expect(history.log).toHaveLength(1)
        expect(history.state.x).toBe(8)
    })

    it('treats a change in object sharing as a real gesture change', () => {
        type SharingState = { left: { value: number }; right: { value: number } }
        type SharingOp = { merge: boolean }
        const history = createUndoLog<SharingState, SharingOp>({
            initial: { left: { value: 1 }, right: { value: 1 } },
            apply: (state, op) => {
                if (!op.merge) return state
                const shared = { value: 1 }
                return { left: shared, right: shared }
            },
            invert: () => ({ merge: false }),
        })
        expect(history.begin().commit({ merge: true })).toBe(true)
        expect(history.state.left).toBe(history.state.right)
        expect(history.replayCheck()).toBe(true)
    })

    it('aborts exactly and rejects nesting and other writes', () => {
        const history = createUndoLog(testConfig)
        history.dispatch({ kind: 'set', key: 'x', value: 4 })
        const gesture = history.begin()
        expect(gesture.before).toEqual({ x: 4, y: 0 })
        expect(() => history.begin()).toThrow(/Nested/)
        expect(() => history.undo()).toThrow(/active gesture/)
        history.state.x = 99
        gesture.abort()
        expect(history.state).toEqual({ x: 4, y: 0 })
        expect(() => gesture.abort()).toThrow(/closed/)
    })
})

describe('compaction and restoration', () => {
    it('preserves replay and blocks undo across the checkpoint', () => {
        const history = createUndoLog(testConfig)
        history.dispatch({ kind: 'set', key: 'x', value: 3 })
        history.dispatch({ kind: 'set', key: 'y', value: 5 })
        history.compact()
        expect(history.log).toHaveLength(1)
        expect(history.log[0]?.kind).toBe('checkpoint')
        expect(history.canUndo).toBe(false)
        expect(history.undo()).toBe(false)
        expect(history.replayCheck()).toBe(true)

        history.dispatch({ kind: 'add', key: 'x', by: 2 })
        expect(history.undo()).toBe(true)
        expect(history.state).toEqual({ x: 3, y: 5 })
        expect(history.undo()).toBe(false)
    })

    it('rebuilds undo and redo reachability from log metadata', () => {
        const source = createUndoLog(testConfig)
        source.dispatch({ kind: 'set', key: 'x', value: 1 })
        source.dispatch({ kind: 'set', key: 'x', value: 2 })
        source.undo()
        const restored = restoreUndoLog(testConfig, JSON.parse(JSON.stringify(source.log)))
        expect(restored.state).toEqual(source.state)
        expect(restored.canRedo).toBe(true)
        expect(restored.redo()).toBe(true)
        expect(restored.state.x).toBe(2)
        expect(restored.replayCheck()).toBe(true)
    })
})

describe('types', () => {
    it('infers state and operation types and exposes a readonly log', () => {
        const history = createUndoLog({
            initial: { count: 0 },
            apply: (state, op: { by: number }) => ({ count: state.count + op.by }),
            invert: (op) => ({ by: -op.by }),
        })
        expectTypeOf(history).toEqualTypeOf<UndoLog<{ count: number }, { by: number }>>()
        expectTypeOf(history.log).toEqualTypeOf<readonly LogEntry<{ by: number }, { count: number }>[]>()
        if (false) {
            // @ts-expect-error readonly log cannot be appended by consumers
            history.log.push({ kind: 'operation', effect: 'dispatch', op: { by: 1 } })
        }
        expect(Object.isFrozen(history.log)).toBe(true)
        expect(() => (history.log as LogEntry<{ by: number }, { count: number }>[]) 
            .push({ kind: 'operation', effect: 'dispatch', op: { by: 1 } })).toThrow()
        history.dispatch({ by: 2 })
        expect(history.state.count).toBe(2)
    })
})
