import { describe, expect, it } from 'vitest'
import { createUndoLog } from './index.js'
import { deserialize, load, save, serialize, type StorageAdapter } from './persist.js'
import { nextRandom, testConfig } from './test-kit.js'

class MemoryStorage implements StorageAdapter {
    readonly values = new Map<string, string>()
    getItem(key: string): string | null { return this.values.get(key) ?? null }
    setItem(key: string, value: string): void { this.values.set(key, value) }
    removeItem(key: string): void { this.values.delete(key) }
}

describe('persistence', () => {
    it('writes a versioned JSON document and loads by replay', () => {
        const storage = new MemoryStorage()
        const history = createUndoLog(testConfig)
        history.dispatch({ kind: 'set', key: 'x', value: 5 })
        history.dispatch({ kind: 'add', key: 'x', by: 2 })
        history.undo()
        save(storage, 'document', history)

        const wire = deserialize(storage.getItem('document') ?? '')
        expect(wire).toMatchObject({ format: 'oplog-undo', version: 2, initial: testConfig.initial })
        const restored = load(storage, 'document', testConfig)
        expect(restored?.state).toEqual(history.state)
        expect(restored?.canRedo).toBe(true)
        expect(restored?.replayCheck()).toBe(true)
    })

    it('treats the save file as the whole document, including initial state', () => {
        type State = { count: number }
        type Op = { value: number }
        const config = (initial: number) => ({
            initial: { count: initial },
            apply: (_state: State, op: Op): State => ({ count: op.value }),
            invert: (_op: Op, before: State): Op => ({ value: before.count }),
        })
        const storage = new MemoryStorage()
        const history = createUndoLog(config(0))
        history.dispatch({ value: 5 })
        save(storage, 'document', history)

        const wire = deserialize<State, Op>(storage.getItem('document') ?? '')
        expect(wire.initial).toEqual({ count: 0 })
        expect(JSON.parse(serialize(history))).toEqual(wire)

        const restored = load(storage, 'document', config(100))
        expect(restored?.state).toEqual({ count: 5 })
        expect(restored?.replayCheck()).toBe(true)
    })

    it('compact-on-save writes one checkpoint without mutating live history', () => {
        const history = createUndoLog(testConfig)
        history.dispatch({ kind: 'set', key: 'x', value: 9 })
        history.dispatch({ kind: 'set', key: 'y', value: 4 })
        const beforeLength = history.log.length
        const json = serialize(history, { compactOnSave: true })
        expect(deserialize(json).entries).toHaveLength(1)
        expect(deserialize(json).entries[0]?.kind).toBe('checkpoint')
        expect(history.log).toHaveLength(beforeLength)
    })

    it('never persists half of an active gesture', () => {
        const history = createUndoLog(testConfig)
        history.dispatch({ kind: 'set', key: 'x', value: 2 })
        const gesture = history.begin()
        const json = serialize(history, { compactOnSave: true })
        const restored = load(new class extends MemoryStorage {
            constructor() { super(); this.setItem('x', json) }
        }(), 'x', testConfig)
        expect(restored?.state).toEqual({ x: 2, y: 0 })
        gesture.commit({ kind: 'set', key: 'x', value: 10 })
        expect(history.state.x).toBe(10)
    })

    it('preserves save/load/replay equivalence across random sessions', () => {
        for (let seed = 1; seed <= 500; seed++) {
            const random = nextRandom(seed)
            const storage = new MemoryStorage()
            const history = createUndoLog(testConfig)
            for (let step = 0; step < 30; step++) {
                const action = random() % 8
                if (action <= 2) {
                    const key = random() % 2 ? 'x' : 'y'
                    history.dispatch({ kind: 'set', key, value: (random() % 101) - 50 })
                } else if (action === 3) history.undo()
                else if (action === 4) history.redo()
                else if (action <= 6) {
                    const key = random() % 2 ? 'x' : 'y'
                    const op = { kind: 'set' as const, key, value: (random() % 101) - 50 }
                    const gesture = history.begin()
                    if (action === 6) gesture.abort()
                    else gesture.commit(op)
                } else history.compact()
            }
            const compactOnSave = seed % 2 === 0
            save(storage, 'session', history, { compactOnSave })
            const restored = load(storage, 'session', testConfig)
            expect(restored?.state, `seed ${seed}`).toEqual(history.state)
            expect(restored?.canUndo, `canUndo seed ${seed}`)
                .toBe(compactOnSave ? false : history.canUndo)
            expect(restored?.canRedo, `canRedo seed ${seed}`)
                .toBe(compactOnSave ? false : history.canRedo)
            expect(restored?.replayCheck(), `seed ${seed}`).toBe(true)
        }
    })

    it('optionally identifies the first operation that is not JSON-safe', () => {
        const history = createUndoLog({
            initial: { value: 0 },
            apply: (_state, op: { value: number }) => ({ value: op.value }),
            invert: (_op, before) => ({ value: before.value }),
        })
        history.dispatch({ value: Number.NaN })

        expect(() => serialize(history)).not.toThrow()
        expect(() => serialize(history, { verify: true }))
            .toThrow(/Operation 1 .*structured-clone semantics differ from JSON semantics/)
    })

    it('rejects unknown headers', () => {
        expect(() => deserialize('{"format":"oplog-undo","version":1,"entries":[]}'))
            .toThrow(/version: 1; expected 2.*does not migrate/)
        expect(() => deserialize('{"format":"oplog-undo","version":3,"initial":{},"entries":[]}'))
            .toThrow(/version/)
        expect(() => deserialize('{"format":"other","version":2,"initial":{},"entries":[]}'))
            .toThrow(/format/)
    })
})
