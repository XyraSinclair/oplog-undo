import { createComputed, createRoot } from 'solid-js'
import { describe, expect, it } from 'vitest'
import { createUndoableStore } from './solid.js'

type Op = { kind: 'set'; value: number }

describe('createUndoableStore', () => {
    it('owns a Solid store and mirrors dispatch, undo, and redo', () => {
        createRoot((dispose) => {
            const [state, history] = createUndoableStore({
                initial: { count: 0 },
                apply: (draft, op: Op) => { draft.count = op.value },
                invert: (_op, before) => ({ kind: 'set', value: before.count }),
            })
            history.dispatch({ kind: 'set', value: 4 })
            expect(state.count).toBe(4)
            expect(history.canUndo).toBe(true)
            expect(history.undo()).toBe(true)
            expect(state.count).toBe(0)
            expect(history.canRedo).toBe(true)
            expect(history.redo()).toBe(true)
            expect(state.count).toBe(4)
            expect(history.core.replayCheck()).toBe(true)
            dispose()
        })
    })

    it('exposes canUndo and canRedo as reactive getters', () => {
        createRoot((dispose) => {
            const [, history] = createUndoableStore({
                initial: { count: 0 },
                apply: (draft, op: Op) => { draft.count = op.value },
                invert: (_op, before) => ({ kind: 'set', value: before.count }),
            })
            const seen: string[] = []
            createComputed(() => seen.push(`${history.canUndo}/${history.canRedo}`))
            history.dispatch({ kind: 'set', value: 1 })
            history.undo()
            expect(seen).toEqual(['false/false', 'true/false', 'false/true'])
            dispose()
        })
    })

    it('syncs gesture commits, no-ops, and aborts', () => {
        createRoot((dispose) => {
            const [state, history] = createUndoableStore({
                initial: { count: 0 },
                apply: (draft, op: Op) => { draft.count = op.value },
                invert: (_op, before) => ({ kind: 'set', value: before.count }),
            })
            expect(history.begin().commit({ kind: 'set', value: 0 })).toBe(false)
            expect(history.log).toHaveLength(0)
            expect(history.begin().commit({ kind: 'set', value: 7 })).toBe(true)
            expect(state.count).toBe(7)
            history.begin().abort()
            expect(state.count).toBe(7)
            dispose()
        })
    })
})
