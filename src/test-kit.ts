import type { UndoLogConfig } from './index.js'

export interface TestState {
    x: number
    y: number
}

export type TestOp =
    | { kind: 'set'; key: keyof TestState; value: number; meta?: { label: string } }
    | { kind: 'add'; key: keyof TestState; by: number }

export const testConfig: UndoLogConfig<TestState, TestOp> = {
    initial: { x: 0, y: 0 },
    apply: (state, op) => {
        if (op.kind === 'set') return { ...state, [op.key]: op.value }
        return { ...state, [op.key]: state[op.key] + op.by }
    },
    invert: (op, before) => ({ kind: 'set', key: op.key, value: before[op.key] }),
}

export const nextRandom = (seed: number): (() => number) => {
    let value = seed | 0
    return () => {
        value ^= value << 13
        value ^= value >>> 17
        value ^= value << 5
        return value >>> 0
    }
}
