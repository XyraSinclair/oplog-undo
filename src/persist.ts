import {
    restoreUndoLog,
    type LogEntry,
    type UndoLog,
    type UndoLogConfig,
} from './index.js'

export const PERSIST_FORMAT = 'oplog-undo' as const
export const PERSIST_VERSION = 1 as const

export interface PersistedUndoLog<S, Op> {
    readonly format: typeof PERSIST_FORMAT
    readonly version: typeof PERSIST_VERSION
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
}

export function serialize<S, Op>(log: UndoLog<S, Op>, options: SaveOptions = {}): string {
    const entries: readonly LogEntry<Op, S>[] = options.compactOnSave
        ? [{ kind: 'checkpoint', state: log.replay(log.log) }]
        : log.log
    return JSON.stringify({
        format: PERSIST_FORMAT,
        version: PERSIST_VERSION,
        entries,
    } satisfies PersistedUndoLog<S, Op>)
}

export function deserialize<S, Op>(json: string): PersistedUndoLog<S, Op> {
    const value: unknown = JSON.parse(json)
    if (typeof value !== 'object' || value === null) throw new Error('Invalid oplog-undo document')
    const record = value as Record<string, unknown>
    if (record.format !== PERSIST_FORMAT) throw new Error(`Unknown undo-log format: ${String(record.format)}`)
    if (record.version !== PERSIST_VERSION) throw new Error(`Unsupported undo-log version: ${String(record.version)}`)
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

export function load<S, Op>(
    storage: StorageAdapter,
    key: string,
    config: UndoLogConfig<S, Op>,
): UndoLog<S, Op> | undefined {
    const json = storage.getItem(key)
    if (json === null) return undefined
    return restoreUndoLog(config, deserialize<S, Op>(json).entries)
}
