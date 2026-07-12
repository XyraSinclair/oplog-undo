import {
    restoreUndoLog,
    type LogEntry,
    type UndoLog,
    type UndoLogConfig,
} from './index.js'

export const PERSIST_FORMAT = 'oplog-undo' as const
export const PERSIST_VERSION = 2 as const

export interface PersistedUndoLog<S, Op> {
    readonly format: typeof PERSIST_FORMAT
    readonly version: typeof PERSIST_VERSION
    readonly initial: S
    readonly entries: readonly LogEntry<Op, S>[]
}

export interface StorageAdapter {
    getItem(key: string): string | null
    setItem(key: string, value: string): void
    removeItem(key: string): void
}

/** A small explicit wrapper, useful for dependency injection and SSR. */
export class LocalStorageAdapter implements StorageAdapter {
    constructor(private readonly storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> = localStorage) {}

    getItem(key: string): string | null {
        return this.storage.getItem(key)
    }

    setItem(key: string, value: string): void {
        this.storage.setItem(key, value)
    }

    removeItem(key: string): void {
        this.storage.removeItem(key)
    }
}

export interface SaveOptions {
    /** Write one checkpoint instead of history. Does not mutate the live log. */
    compactOnSave?: boolean
    /** Reject values whose structured-clone semantics do not survive JSON. */
    verify?: boolean
}

export function serialize<S, Op>(log: UndoLog<S, Op>, options: SaveOptions = {}): string {
    const entries: readonly LogEntry<Op, S>[] = options.compactOnSave
        ? [{ kind: 'checkpoint', state: log.replay(log.log) }]
        : log.log
    const document = {
        format: PERSIST_FORMAT,
        version: PERSIST_VERSION,
        initial: log.replay([]),
        entries,
    } satisfies PersistedUndoLog<S, Op>
    if (options.verify) verifyJsonSafety(document)
    return JSON.stringify(document)
}

export function deserialize<S, Op>(json: string): PersistedUndoLog<S, Op> {
    const value: unknown = JSON.parse(json)
    if (typeof value !== 'object' || value === null) throw new Error('Invalid oplog-undo document')
    const record = value as Record<string, unknown>
    if (record.format !== PERSIST_FORMAT) throw new Error(`Unknown undo-log format: ${String(record.format)}`)
    if (record.version !== PERSIST_VERSION) {
        throw new Error(
            `Unsupported undo-log version: ${String(record.version)}; expected ${PERSIST_VERSION}. `
            + 'v0.1 does not migrate save files.',
        )
    }
    if (!Object.prototype.hasOwnProperty.call(record, 'initial')) {
        throw new Error('Invalid oplog-undo document: missing initial state')
    }
    if (!Array.isArray(record.entries)) throw new Error('Invalid oplog-undo entries')

    for (const entry of record.entries) {
        if (typeof entry !== 'object' || entry === null) throw new Error('Invalid oplog-undo entry')
        const candidate = entry as Record<string, unknown>
        if (candidate.kind === 'checkpoint') {
            if (!Object.prototype.hasOwnProperty.call(candidate, 'state')) throw new Error('Checkpoint has no state')
        } else if (candidate.kind === 'operation') {
            if (!['dispatch', 'gesture', 'undo', 'redo'].includes(String(candidate.effect))) {
                throw new Error(`Invalid operation effect: ${String(candidate.effect)}`)
            }
            if (!Object.prototype.hasOwnProperty.call(candidate, 'op')) throw new Error('Operation entry has no op')
        } else {
            throw new Error(`Unknown undo-log entry kind: ${String(candidate.kind)}`)
        }
    }
    return value as unknown as PersistedUndoLog<S, Op>
}

export function save<S, Op>(
    storage: StorageAdapter,
    key: string,
    log: UndoLog<S, Op>,
    options: SaveOptions = {},
): void {
    storage.setItem(key, serialize(log, options))
}

/**
 * The envelope is self-contained: replay starts from the DOCUMENT's initial
 * state, never from `config.initial`. Callers bypassing load() to use
 * deserialize() + restoreUndoLog() directly must preserve that —
 * `restoreUndoLog({ ...config, initial: document.initial }, ...)` — or a
 * document saved against one base silently replays against another.
 */
export function load<S, Op>(
    storage: StorageAdapter,
    key: string,
    config: UndoLogConfig<S, Op>,
): UndoLog<S, Op> | undefined {
    const json = storage.getItem(key)
    if (json === null) return undefined
    const document = deserialize<S, Op>(json)
    return restoreUndoLog({ ...config, initial: document.initial }, document.entries)
}

function verifyJsonSafety<S, Op>(document: PersistedUndoLog<S, Op>): void {
    verifyJsonValue(document.initial, 'Initial state')
    let operation = 0
    document.entries.forEach((entry, index) => {
        if (entry.kind === 'checkpoint') {
            verifyJsonValue(entry.state, `Checkpoint at log entry ${index}`)
            return
        }
        operation++
        verifyJsonValue(entry.op, `Operation ${operation} at log entry ${index} (${entry.effect})`)
    })
}

function verifyJsonValue(value: unknown, label: string): void {
    let json: string
    try {
        json = JSON.stringify({ value })
    } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        throw new Error(`${label} is not JSON-safe: ${detail}`)
    }
    const roundTripped = JSON.parse(json) as Record<string, unknown>
    if (!Object.prototype.hasOwnProperty.call(roundTripped, 'value')
        || !sameJsonValue(value, roundTripped.value)) {
        throw new Error(
            `${label} is not JSON-safe: structured-clone semantics differ from JSON semantics`,
        )
    }
}

function sameJsonValue(
    left: unknown,
    right: unknown,
    seen = new WeakMap<object, object>(),
): boolean {
    if (Object.is(left, right)) return true
    if (typeof left !== 'object' || left === null || typeof right !== 'object' || right === null) {
        return false
    }
    if (Object.getPrototypeOf(left) !== Object.getPrototypeOf(right)) return false
    if (seen.has(left)) return seen.get(left) === right
    seen.set(left, right)

    const leftKeys = Reflect.ownKeys(left)
        .filter((key) => Object.prototype.propertyIsEnumerable.call(left, key))
    const rightKeys = Reflect.ownKeys(right)
        .filter((key) => Object.prototype.propertyIsEnumerable.call(right, key))
    return leftKeys.length === rightKeys.length && leftKeys.every((key) =>
        rightKeys.includes(key)
        && sameJsonValue(Reflect.get(left, key), Reflect.get(right, key), seen))
}
