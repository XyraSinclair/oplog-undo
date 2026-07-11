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
        expect(wire).toMatchObject({ format: 'oplog-undo', version: 1 })
        const restored = load(storage, 'document', testConfig)
        expect(restored?.state).toEqual(history.state)
        expect(restored?.canRedo).toBe(true)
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
                const action = random() % 5
                if (action <= 2) {
                    const key = random() % 2 ? 'x' : 'y'
                    history.dispatch({ kind: 'set', key, value: (random() % 101) - 50 })
                } else if (action === 3) history.undo()
                else history.redo()
            }
            save(storage, 'session', history, { compactOnSave: seed % 2 === 0 })
            const restored = load(storage, 'session', testConfig)
            expect(restored?.state, `seed ${seed}`).toEqual(history.state)
            expect(restored?.replayCheck(), `seed ${seed}`).toBe(true)
        }
    })

    it('rejects unknown headers', () => {
        expect(() => deserialize('{"format":"oplog-undo","version":2,"entries":[]}')).toThrow(/version/)
        expect(() => deserialize('{"format":"other","version":1,"entries":[]}')).toThrow(/format/)
    })
})
