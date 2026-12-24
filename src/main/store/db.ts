// SQLite 初始化与迁移（见《技术框架与规范》§9.2）
import Database from 'better-sqlite3'
import { app } from 'electron'
import { join } from 'path'
import { mkdirSync } from 'fs'
import { COMMERCIAL_OFFLINE_EDITION, COMMERCIAL_OFFLINE_USER_DATA_DIR, LITE_IDENTITY } from '../../shared/edition'
import { migrateDatabase } from './db-migrations'

let db: Database.Database | null = null

// 目录只需确保存在一次；media:// 等热路径每次请求都调用 getDataDir()，
// 不能每次都触发同步 mkdir 系统调用（繁忙磁盘上会阻塞主进程事件循环）。
const ensuredDirs = new Set<string>()
function ensureDir(dir: string): void {
  if (ensuredDirs.has(dir)) return
  mkdirSync(dir, { recursive: true })
  ensuredDirs.add(dir)
}

export function getDataDir(): string {
  // 项目与许可证均按付费渠道隔离。绝不因旧开发环境变量选择另一发行版的库。
  if (COMMERCIAL_OFFLINE_EDITION) {
    const appData = app && typeof app.getPath === 'function'
      ? app.getPath('appData')
      : process.env.APPDATA
    if (!appData) throw new Error('LICENSE_COMMERCIAL_STORAGE_UNAVAILABLE')
    const commercialDir = join(appData, COMMERCIAL_OFFLINE_USER_DATA_DIR, 'data')
    ensureDir(commercialDir)
    return commercialDir
  }
  if (LITE_IDENTITY) {
    const appData = app?.getPath('appData')
    if (!appData) throw new Error('LITE_DATA_ROOT_UNAVAILABLE')
    const dir = join(appData, LITE_IDENTITY.dataDirectory, 'data')
    ensureDir(dir)
    return dir
  }
  // CLI/MCP 进程没有 Electron app；显式环境变量优先，保证它们与桌面端可以访问
  // 同一数据根目录，同时避免在 Node 下调用 app.getPath() 崩溃。
  const configured = process.env.CANVAS_DATA_DIR
  const userData = configured
    ? configured
    : app && typeof app.getPath === 'function'
      ? app.getPath('userData')
      : join(process.env.APPDATA || process.cwd(), 'canvas-studio')
  const dir = configured ? userData : join(userData, 'data')
  ensureDir(dir)
  return dir
}

export function getProjectsDir(): string {
  const dir = join(getDataDir(), 'projects')
  ensureDir(dir)
  return dir
}

export function getDb(): Database.Database {
  if (db) return db
  // 多进程恢复竞争（process_locks / 素材物化）会在同一时刻抢写锁；
  // better-sqlite3 默认 5s busy 超时在满载时会被打穿（"database is locked"），
  // 这里给到 15s，让竞争者排队而不是直接失败（死锁仍由上层占用守卫兜底）。
  const opened = new Database(join(getDataDir(), 'app.db'), { timeout: 15_000 })
  try {
    opened.pragma('journal_mode = WAL')
    migrateDatabase(opened)
    db = opened
  } catch (error) {
    opened.close()
    throw error
  }
  return db
}

/** 应用退出时关闭数据库连接，释放 WAL 文件锁 */
export function closeDb(): void {
  if (db) {
    db.close()
    db = null
  }
}

export function getSetting(key: string): string | null {
  const row = getDb().prepare('SELECT value FROM settings WHERE key = ?').get(key) as
    { value: string } | undefined
  return row?.value ?? null
}

export function setSetting(key: string, value: string): void {
  getDb()
    .prepare(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
    )
    .run(key, value)
}
