import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { performance } from 'node:perf_hooks'
import { loadavg } from 'node:os'
import { compare } from 'cyclebench'
import { createStore } from 'zustand/vanilla'
import { temporal } from 'zundo'
import undoable, { ActionCreators } from 'redux-undo'
import { createUndoLog } from '../dist/index.js'

const EDIT_BYTES = 32 * 1024
const STABLE_BYTES = 992 * 1024
const OPS = 10_000
const loadAtStart = loadavg()

const makeLargeState = () => ({
    buffer: new Uint8Array(EDIT_BYTES),
    stable: `_${'s'.repeat(STABLE_BYTES - 1)}`,
    revision: 0,
})

const updateLarge = (state, value) => {
    const buffer = state.buffer.slice()
    buffer[value % buffer.length] = value & 255
    return { buffer, stable: state.stable, revision: value }
}

const opConfig = (initial = { value: 0 }) => ({
    initial,
    apply: (state, op) => ({ ...state, value: op.value }),
    invert: (_op, before) => ({ value: before.value }),
})

const reduxReducer = (state = { value: 0 }, action) =>
    action.type === 'set' ? { value: action.value } : state

const makeRedux = (initialReducer = reduxReducer) => {
    const reducer = undoable(initialReducer)
    let state = reducer(undefined, { type: '@@init' })
    return {
        dispatch(action) { state = reducer(state, action) },
        undo() { state = reducer(state, ActionCreators.undo()) },
        redo() { state = reducer(state, ActionCreators.redo()) },
        get state() { return state },
    }
}

const makeZundo = (initial = { value: 0 }) => createStore(temporal((set) => ({
    ...initial,
    setValue: (value) => set({ value }),
})))

function collectMemory(candidate) {
    global.gc?.()
    const before = process.memoryUsage().heapUsed + process.memoryUsage().arrayBuffers
    let retained

    if (candidate === 'oplog-undo') {
        const initial = makeLargeState()
        retained = createUndoLog({
            initial,
            apply: (state, op) => updateLarge(state, op.value),
            invert: (_op, state) => ({ value: state.revision }),
        })
        for (let index = 1; index <= OPS; index++) retained.dispatch({ value: index })
    } else if (candidate === 'redux-undo') {
        const initial = makeLargeState()
        const reducer = undoable((state = initial, action) =>
            action.type === 'set' ? updateLarge(state, action.value) : state)
        let state = reducer(undefined, { type: '@@init' })
        for (let index = 1; index <= OPS; index++) state = reducer(state, { type: 'set', value: index })
        retained = state
    } else if (candidate === 'zundo') {
        retained = createStore(temporal((set) => ({
            ...makeLargeState(),
            setValue: (value) => set((state) => updateLarge(state, value)),
        })))
        for (let index = 1; index <= OPS; index++) retained.getState().setValue(index)
    } else throw new Error(`unknown memory candidate ${candidate}`)

    global.gc?.()
    const usage = process.memoryUsage()
    const after = usage.heapUsed + usage.arrayBuffers
    // Keep the history live through measurement.
    if (!retained) throw new Error('history was collected')
    process.stdout.write(JSON.stringify({ candidate, bytes: Math.max(0, after - before), usage }))
}

const memoryArg = process.argv.find((arg) => arg.startsWith('--memory='))
if (memoryArg) {
    collectMemory(memoryArg.slice('--memory='.length))
    process.exit(0)
}

const script = fileURLToPath(import.meta.url)
const memoryRepetitions = 5
const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]
const memorySamples = Object.fromEntries(['oplog-undo', 'redux-undo', 'zundo'].map((candidate) => {
    const samples = Array.from({ length: memoryRepetitions }, () => {
        const output = execFileSync(process.execPath, ['--expose-gc', script, `--memory=${candidate}`], {
            encoding: 'utf8',
            maxBuffer: 10 * 1024 * 1024,
        })
        return JSON.parse(output).bytes
    })
    return [candidate, samples]
}))
const memory = Object.fromEntries(
    Object.entries(memorySamples).map(([candidate, samples]) => [candidate, median(samples)]),
)

console.log('\nMEMORY · 10,000 ops · ~1 MiB logical state (32 KiB edited buffer)')
console.table(Object.fromEntries(Object.entries(memory).map(([name, bytes]) => [name, {
    MiB: (bytes / 1024 / 1024).toFixed(2),
}])))

const sessionCandidates = {
    'oplog-undo': (count) => {
        const history = createUndoLog(opConfig())
        for (let index = 1; index <= count; index++) history.dispatch({ value: index })
        for (let index = 0; index < count; index++) history.undo()
        return history.state.value
    },
    'redux-undo': (count) => {
        const history = makeRedux()
        for (let index = 1; index <= count; index++) history.dispatch({ type: 'set', value: index })
        for (let index = 0; index < count; index++) history.undo()
        return history.state.present.value
    },
    zundo: (count) => {
        const store = makeZundo()
        for (let index = 1; index <= count; index++) store.getState().setValue(index)
        store.temporal.getState().undo(count)
        return store.getState().value
    },
}

console.log('\nDISPATCH + UNDO THROUGHPUT')
const throughput = await compare({
    candidates: sessionCandidates,
    inputs: [[10], [100]],
    timeMs: 350,
    warmupMs: 80,
})
throughput.print({ perInput: true })

const makeOplogRoundTrip = () => {
    const history = createUndoLog({
        initial: makeLargeState(),
        apply: (state, op) => updateLarge(state, op.value),
        invert: (_op, before) => ({ value: before.revision }),
    })
    history.dispatch({ value: 1 })
    // Reset before cyclebench starts; fixture maintenance is not measured work.
    history.compact()
    history.dispatch({ value: 1 })
    return () => {
        history.undo(); history.redo()
        return 1
    }
}

const makeReduxRoundTrip = () => {
    const initial = makeLargeState()
    const history = makeRedux((state = initial, action) =>
        action.type === 'set' ? updateLarge(state, action.value) : state)
    history.dispatch({ type: 'set', value: 1 })
    return () => {
        history.undo(); history.redo()
        return history.state.present.revision
    }
}

const makeZundoRoundTrip = () => {
    const store = createStore(temporal((set) => ({
        ...makeLargeState(),
        setValue: (value) => set((state) => updateLarge(state, value)),
    })))
    store.getState().setValue(1)
    return () => {
        store.temporal.getState().undo()
        store.temporal.getState().redo()
        return store.getState().revision
    }
}

const makeApplyRoundTrip = () => {
    let state = makeLargeState()
    return () => {
        state = updateLarge(state, 1)
        state = updateLarge(state, 1)
        return state.revision
    }
}

console.log('\nUNDO + REDO ROUND TRIP · apply-heavy 32 KiB edit')
const undoCost = await compare({
    candidates: {
        'apply only': makeApplyRoundTrip(),
        'oplog-undo': makeOplogRoundTrip(),
        'redux-undo': makeReduxRoundTrip(),
        zundo: makeZundoRoundTrip(),
    },
    timeMs: 350,
    warmupMs: 80,
})
undoCost.print()

const persistenceOps = 100
const serialState = { values: Array.from({ length: 128 * 1024 }, (_, index) => index % 100_000), revision: 0 }
const logForSize = createUndoLog({
    initial: serialState,
    apply: (state, op) => ({ ...state, revision: op.value }),
    invert: (_op, before) => ({ value: before.revision }),
})
for (let index = 1; index <= persistenceOps; index++) logForSize.dispatch({ value: index })
const snapshotBytes = Array.from({ length: persistenceOps + 1 }, (_, revision) =>
    Buffer.byteLength(JSON.stringify({ ...serialState, revision }))).reduce((sum, bytes) => sum + bytes, 0)
const logBytes = Buffer.byteLength(JSON.stringify(logForSize.log))
const persistence = { operations: persistenceOps, logBytes, snapshotBytes }

console.log('\nPERSISTENCE SIZE · same 100-op session · ~0.75 MiB JSON state')
console.table({
    'oplog-undo log': { MiB: (logBytes / 1024 / 1024).toFixed(3) },
    'snapshot stack': { MiB: (snapshotBytes / 1024 / 1024).toFixed(3) },
})

const result = {
    generatedAt: new Date().toISOString(),
    node: process.version,
    platform: `${process.platform}/${process.arch}`,
    loadAverage: { start: loadAtStart, end: loadavg() },
    memory,
    memorySamples,
    throughput: JSON.parse(JSON.stringify(throughput)),
    undoCost: JSON.parse(JSON.stringify(undoCost)),
    persistence,
}
writeFileSync(new URL('./latest.json', import.meta.url), `${JSON.stringify(result, null, 2)}\n`)

console.log(`load average: ${loadAtStart.map((value) => value.toFixed(2)).join('/')} → ${loadavg().map((value) => value.toFixed(2)).join('/')}`)
console.log(`\ncompleted in ${((performance.now()) / 1000).toFixed(1)}s process uptime`)
