import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DATABASE_FILE_NAME, Storage, StorageError } from '../../src/storage/index.js'

const open: Storage[] = []
afterEach(() => {
  for (const s of open.splice(0)) s.close()
})

function memory(): Storage {
  const s = Storage.openInMemory()
  open.push(s)
  return s
}

describe('Storage', () => {
  it('applies each namespace\'s migrations once, in order', () => {
    const s = memory()
    const migrations = [
      { version: 1, up: 'CREATE TABLE a (x INTEGER)' },
      { version: 2, up: 'ALTER TABLE a ADD COLUMN y TEXT' }
    ]
    s.migrate('demo', migrations)
    s.migrate('demo', migrations)
    s.migrate('other', [{ version: 1, up: 'CREATE TABLE b (z INTEGER)' }])
    s.db.prepare('INSERT INTO a (x, y) VALUES (1, ?)').run('ok')
    expect(s.db.prepare('SELECT y FROM a').get()).toEqual({ y: 'ok' })
    const rows = s.db.prepare('SELECT namespace, version FROM schema_migrations ORDER BY namespace, version').all()
    expect(rows).toEqual([
      { namespace: 'demo', version: 1 },
      { namespace: 'demo', version: 2 },
      { namespace: 'other', version: 1 }
    ])
  })

  it('adds later migrations to an existing namespace', () => {
    const s = memory()
    s.migrate('demo', [{ version: 1, up: 'CREATE TABLE a (x INTEGER)' }])
    s.migrate('demo', [
      { version: 1, up: 'CREATE TABLE a (x INTEGER)' },
      { version: 2, up: db => db.exec('CREATE TABLE c (x INTEGER)') }
    ])
    expect(s.db.prepare('SELECT name FROM sqlite_master WHERE name = \'c\'').get()).toEqual({ name: 'c' })
  })

  it('rejects gaps in migration numbers', () => {
    expect(() => memory().migrate('demo', [{ version: 2, up: 'SELECT 1' }])).toThrow(StorageError)
  })

  it('rolls back a failed migration and a failed transaction', () => {
    const s = memory()
    expect(() => s.migrate('demo', [{ version: 1, up: 'CREATE TABLE a (x INTEGER); NOT SQL' }])).toThrow()
    expect(s.db.prepare('SELECT name FROM sqlite_master WHERE name = \'a\'').get()).toBeUndefined()
    s.migrate('ok', [{ version: 1, up: 'CREATE TABLE t (x INTEGER)' }])
    expect(() => s.transaction(() => {
      s.db.exec('INSERT INTO t VALUES (1)')
      throw new Error('boom')
    })).toThrow('boom')
    expect(s.db.prepare('SELECT COUNT(*) AS n FROM t').get()).toEqual({ n: 0 })
  })

  it('creates the data directory and keeps data across reopen', () => {
    const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'homes-storage-')), 'nested', 'data')
    try {
      const first = Storage.openInDataDir(dir)
      first.migrate('demo', [{ version: 1, up: 'CREATE TABLE a (x INTEGER)' }])
      first.db.exec('INSERT INTO a VALUES (7)')
      first.close()
      expect(fs.existsSync(path.join(dir, DATABASE_FILE_NAME))).toBe(true)
      const second = Storage.openInDataDir(dir)
      open.push(second)
      expect(second.db.prepare('SELECT x FROM a').get()).toEqual({ x: 7 })
    } finally {
      for (const s of open.splice(0)) s.close()
      fs.rmSync(path.dirname(path.dirname(dir)), { recursive: true, force: true })
    }
  })
})
