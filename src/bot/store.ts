import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import type { BotSessionRecord, HarnessProvider, PermissionMode, RuntimeLogEntry, SessionTurnRecord } from '../shared/types.ts'

export const LOG_RETENTION_DAYS = 7
const PRUNE_INTERVAL_MS = 60 * 60_000

export class BotStore {
  private readonly db: DatabaseSync
  private lastPrunedAt = 0

  constructor(dbPath: string) {
    this.db = new DatabaseSync(dbPath)
    this.db.exec('PRAGMA journal_mode = WAL;')
    this.db.exec('PRAGMA foreign_keys = ON;')
    this.migrate()
    this.pruneOldLogs()
  }

  close(): void {
    this.db.close()
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        bot_id TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'feishu',
        connector_id TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        chat_name TEXT NOT NULL DEFAULT '',
        chat_type TEXT NOT NULL,
        thread_key TEXT NOT NULL,
        root_message_id TEXT NOT NULL,
        title TEXT NOT NULL,
        origin_user_id TEXT NOT NULL,
        origin_user_name TEXT NOT NULL DEFAULT '',
        harness TEXT NOT NULL,
        model TEXT,
        reasoning_effort TEXT,
        permission_mode TEXT NOT NULL,
        directory TEXT NOT NULL,
        native_session_id TEXT,
        bound INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'idle',
        last_error TEXT,
        turn_count INTEGER NOT NULL DEFAULT 0,
        last_message_preview TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_sessions_bot_updated ON sessions(bot_id, updated_at DESC);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_bot_thread ON sessions(bot_id, thread_key);

      CREATE TABLE IF NOT EXISTS turns (
        id TEXT PRIMARY KEY,
        session_record_id TEXT NOT NULL,
        bot_id TEXT NOT NULL,
        feishu_message_id TEXT NOT NULL,
        reply_message_id TEXT,
        sender_open_id TEXT NOT NULL,
        sender_name TEXT NOT NULL DEFAULT '',
        user_text TEXT NOT NULL,
        assistant_text TEXT,
        status TEXT NOT NULL,
        error TEXT,
        started_at TEXT NOT NULL,
        completed_at TEXT,
        FOREIGN KEY (session_record_id) REFERENCES sessions(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_turns_session ON turns(session_record_id, started_at ASC);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_turns_bot_msg ON turns(bot_id, feishu_message_id);

      CREATE TABLE IF NOT EXISTS seen_messages (
        bot_id TEXT NOT NULL,
        feishu_message_id TEXT NOT NULL,
        seen_at TEXT NOT NULL,
        PRIMARY KEY (bot_id, feishu_message_id)
      );

      CREATE TABLE IF NOT EXISTS bot_threads (
        bot_id TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        ref_id TEXT NOT NULL,
        session_record_id TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (bot_id, chat_id, ref_id),
        FOREIGN KEY (session_record_id) REFERENCES sessions(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_bot_threads_session ON bot_threads(session_record_id);

      CREATE TABLE IF NOT EXISTS logs (
        id TEXT PRIMARY KEY,
        at TEXT NOT NULL,
        level TEXT NOT NULL,
        bot_id TEXT,
        connector_id TEXT,
        session_id TEXT,
        message TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_logs_at ON logs(at DESC);
    `)
  }

  private mapSession(row: Record<string, unknown>): BotSessionRecord {
    return {
      id: String(row.id),
      botId: String(row.bot_id),
      source: 'feishu',
      connectorId: String(row.connector_id),
      chatId: String(row.chat_id),
      chatName: String(row.chat_name ?? ''),
      chatType: row.chat_type === 'p2p' ? 'p2p' : 'group',
      threadKey: String(row.thread_key),
      rootMessageId: String(row.root_message_id),
      title: String(row.title),
      originUserId: String(row.origin_user_id),
      originUserName: String(row.origin_user_name ?? ''),
      harness: row.harness as HarnessProvider,
      ...(typeof row.model === 'string' && row.model ? { model: row.model } : {}),
      ...(typeof row.reasoning_effort === 'string' && row.reasoning_effort ? { reasoningEffort: row.reasoning_effort } : {}),
      permissionMode: row.permission_mode as PermissionMode,
      directory: String(row.directory),
      ...(typeof row.native_session_id === 'string' && row.native_session_id ? { nativeSessionId: row.native_session_id } : {}),
      bound: Boolean(row.bound),
      status: row.status as BotSessionRecord['status'],
      ...(typeof row.last_error === 'string' && row.last_error ? { lastError: row.last_error } : {}),
      turnCount: Number(row.turn_count ?? 0),
      lastMessagePreview: String(row.last_message_preview ?? ''),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    }
  }

  private mapTurn(row: Record<string, unknown>): SessionTurnRecord {
    return {
      id: String(row.id),
      sessionRecordId: String(row.session_record_id),
      botId: String(row.bot_id),
      feishuMessageId: String(row.feishu_message_id),
      ...(typeof row.reply_message_id === 'string' && row.reply_message_id ? { replyMessageId: row.reply_message_id } : {}),
      senderOpenId: String(row.sender_open_id),
      senderName: String(row.sender_name ?? ''),
      userText: String(row.user_text),
      ...(typeof row.assistant_text === 'string' ? { assistantText: row.assistant_text } : {}),
      status: row.status as SessionTurnRecord['status'],
      ...(typeof row.error === 'string' && row.error ? { error: row.error } : {}),
      startedAt: String(row.started_at),
      ...(typeof row.completed_at === 'string' && row.completed_at ? { completedAt: row.completed_at } : {}),
    }
  }

  claimMessage(botId: string, feishuMessageId: string): boolean {
    const result = this.db
      .prepare('INSERT OR IGNORE INTO seen_messages (bot_id, feishu_message_id, seen_at) VALUES (?, ?, ?)')
      .run(botId, feishuMessageId, new Date().toISOString())
    return Number(result.changes) > 0
  }

  getSessionByThread(botId: string, threadKey: string): BotSessionRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM sessions WHERE bot_id = ? AND thread_key = ?')
      .get(botId, threadKey) as Record<string, unknown> | undefined
    return row ? this.mapSession(row) : undefined
  }

  getSessionById(id: string): BotSessionRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM sessions WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined
    return row ? this.mapSession(row) : undefined
  }

  listSessions(botId: string, query?: { search?: string; status?: string }): BotSessionRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM sessions WHERE bot_id = ? ORDER BY updated_at DESC')
      .all(botId) as Record<string, unknown>[]
    let sessions = rows.map(row => this.mapSession(row))
    if (query?.status && query.status !== 'all') {
      sessions = sessions.filter(item => item.status === query.status)
    }
    if (query?.search?.trim()) {
      const needle = query.search.trim().toLowerCase()
      sessions = sessions.filter(
        item =>
          item.title.toLowerCase().includes(needle) ||
          item.chatName.toLowerCase().includes(needle) ||
          item.lastMessagePreview.toLowerCase().includes(needle) ||
          (item.nativeSessionId?.toLowerCase().includes(needle) ?? false) ||
          item.originUserName.toLowerCase().includes(needle),
      )
    }
    return sessions
  }

  listSessionsPage(
    botId: string,
    query?: { search?: string; status?: string; page?: number; pageSize?: number },
  ): { sessions: BotSessionRecord[]; total: number; page: number; pageSize: number; totalPages: number } {
    const all = this.listSessions(botId, { search: query?.search, status: query?.status })
    const pageSize = Math.min(Math.max(Math.trunc(query?.pageSize ?? 20), 1), 100)
    const total = all.length
    const totalPages = Math.max(1, Math.ceil(total / pageSize))
    const page = Math.min(Math.max(Math.trunc(query?.page ?? 1), 1), totalPages)
    const start = (page - 1) * pageSize
    return {
      sessions: all.slice(start, start + pageSize),
      total,
      page,
      pageSize,
      totalPages,
    }
  }

  deleteSession(id: string): BotSessionRecord | undefined {
    const existing = this.getSessionById(id)
    if (!existing) return undefined
    this.db.prepare('DELETE FROM sessions WHERE id = ?').run(id)
    return existing
  }

  countSessions(botId: string): { total: number; running: number } {
    const row = this.db
      .prepare("SELECT COUNT(*) as total, SUM(CASE WHEN status = 'running' THEN 1 ELSE 0 END) as running FROM sessions WHERE bot_id = ?")
      .get(botId) as { total?: number; running?: number } | undefined
    return {
      total: Number(row?.total ?? 0),
      running: Number(row?.running ?? 0),
    }
  }

  createSession(input: Omit<BotSessionRecord, 'id' | 'createdAt' | 'updatedAt'>): BotSessionRecord {
    const now = new Date().toISOString()
    const id = randomUUID()
    this.db
      .prepare(`
        INSERT INTO sessions (
          id, bot_id, source, connector_id, chat_id, chat_name, chat_type, thread_key,
          root_message_id, title, origin_user_id, origin_user_name, harness, model,
          reasoning_effort, permission_mode, directory, native_session_id, bound, status,
          last_error, turn_count, last_message_preview, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        id,
        input.botId,
        input.source,
        input.connectorId,
        input.chatId,
        input.chatName,
        input.chatType,
        input.threadKey,
        input.rootMessageId,
        input.title,
        input.originUserId,
        input.originUserName,
        input.harness,
        input.model ?? null,
        input.reasoningEffort ?? null,
        input.permissionMode,
        input.directory,
        input.nativeSessionId ?? null,
        input.bound ? 1 : 0,
        input.status,
        input.lastError ?? null,
        input.turnCount,
        input.lastMessagePreview,
        now,
        now,
      )
    return this.getSessionById(id)!
  }

  updateSession(
    id: string,
    patch: Partial<
      Pick<
        BotSessionRecord,
        | 'chatName'
        | 'nativeSessionId'
        | 'status'
        | 'lastError'
        | 'turnCount'
        | 'lastMessagePreview'
        | 'model'
        | 'reasoningEffort'
        | 'permissionMode'
        | 'directory'
      >
    >,
  ): BotSessionRecord | undefined {
    const current = this.getSessionById(id)
    if (!current) return undefined
    const next = {
      chatName: patch.chatName ?? current.chatName,
      nativeSessionId: patch.nativeSessionId !== undefined ? patch.nativeSessionId : current.nativeSessionId,
      status: patch.status ?? current.status,
      lastError: patch.lastError !== undefined ? patch.lastError : current.lastError,
      turnCount: patch.turnCount ?? current.turnCount,
      lastMessagePreview: patch.lastMessagePreview ?? current.lastMessagePreview,
      model: patch.model !== undefined ? patch.model : current.model,
      reasoningEffort: patch.reasoningEffort !== undefined ? patch.reasoningEffort : current.reasoningEffort,
      permissionMode: patch.permissionMode ?? current.permissionMode,
      directory: patch.directory ?? current.directory,
      updatedAt: new Date().toISOString(),
    }
    this.db
      .prepare(`
        UPDATE sessions
        SET chat_name = ?, native_session_id = ?, status = ?, last_error = ?,
            turn_count = ?, last_message_preview = ?, model = ?, reasoning_effort = ?,
            permission_mode = ?, directory = ?, updated_at = ?
        WHERE id = ?
      `)
      .run(
        next.chatName,
        next.nativeSessionId ?? null,
        next.status,
        next.lastError ?? null,
        next.turnCount,
        next.lastMessagePreview,
        next.model ?? null,
        next.reasoningEffort ?? null,
        next.permissionMode,
        next.directory,
        next.updatedAt,
        id,
      )
    return this.getSessionById(id)
  }

  deleteBotData(botId: string): void {
    this.db.prepare('DELETE FROM bot_threads WHERE bot_id = ?').run(botId)
    this.db.prepare('DELETE FROM sessions WHERE bot_id = ?').run(botId)
    this.db.prepare('DELETE FROM seen_messages WHERE bot_id = ?').run(botId)
    this.db.prepare('DELETE FROM logs WHERE bot_id = ?').run(botId)
  }

  recordThreadRefs(botId: string, chatId: string, sessionRecordId: string, refs: Array<string | undefined>): void {
    const unique = [...new Set(refs.map(r => r?.trim()).filter((r): r is string => Boolean(r)))]
    if (unique.length === 0) return
    const now = new Date().toISOString()
    const stmt = this.db.prepare(`
      INSERT INTO bot_threads (bot_id, chat_id, ref_id, session_record_id, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(bot_id, chat_id, ref_id) DO UPDATE SET
        session_record_id = excluded.session_record_id,
        updated_at = excluded.updated_at
    `)
    for (const refId of unique) {
      stmt.run(botId, chatId, refId, sessionRecordId, now)
    }
  }

  findSessionByThreadRefs(botId: string, chatId: string, refs: Array<string | undefined>): BotSessionRecord | undefined {
    const unique = [...new Set(refs.map(r => r?.trim()).filter((r): r is string => Boolean(r)))]
    if (unique.length === 0) return undefined
    const placeholders = unique.map(() => '?').join(', ')
    const direct = this.db
      .prepare(
        `SELECT s.* FROM bot_threads bt
         JOIN sessions s ON s.id = bt.session_record_id
         WHERE bt.bot_id = ? AND bt.chat_id = ? AND bt.ref_id IN (${placeholders})
         ORDER BY bt.updated_at DESC
         LIMIT 1`,
      )
      .get(botId, chatId, ...unique) as Record<string, unknown> | undefined
    if (direct) return this.mapSession(direct)

    // Backwards-compatible fallback for threads created before bot_threads existed:
    // match against previously handled user message IDs or bot reply message IDs in this bot's turns.
    const fromTurns = this.db
      .prepare(
        `SELECT s.* FROM turns t
         JOIN sessions s ON s.id = t.session_record_id
         WHERE t.bot_id = ? AND s.chat_id = ?
           AND (t.feishu_message_id IN (${placeholders}) OR t.reply_message_id IN (${placeholders}))
         ORDER BY t.started_at DESC
         LIMIT 1`,
      )
      .get(botId, chatId, ...unique, ...unique) as Record<string, unknown> | undefined
    return fromTurns ? this.mapSession(fromTurns) : undefined
  }

  createTurn(input: Omit<SessionTurnRecord, 'id' | 'startedAt'>): SessionTurnRecord {
    const id = randomUUID()
    const startedAt = new Date().toISOString()
    this.db
      .prepare(`
        INSERT INTO turns (
          id, session_record_id, bot_id, feishu_message_id, reply_message_id,
          sender_open_id, sender_name, user_text, assistant_text, status, error, started_at, completed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        id,
        input.sessionRecordId,
        input.botId,
        input.feishuMessageId,
        input.replyMessageId ?? null,
        input.senderOpenId,
        input.senderName,
        input.userText,
        input.assistantText ?? null,
        input.status,
        input.error ?? null,
        startedAt,
        input.completedAt ?? null,
      )
    return this.getTurnById(id)!
  }

  getTurnById(id: string): SessionTurnRecord | undefined {
    const row = this.db.prepare('SELECT * FROM turns WHERE id = ?').get(id) as Record<string, unknown> | undefined
    return row ? this.mapTurn(row) : undefined
  }

  updateTurn(
    id: string,
    patch: Partial<Pick<SessionTurnRecord, 'replyMessageId' | 'assistantText' | 'status' | 'error' | 'completedAt'>>,
  ): SessionTurnRecord | undefined {
    const current = this.getTurnById(id)
    if (!current) return undefined
    this.db
      .prepare(`
        UPDATE turns
        SET reply_message_id = ?, assistant_text = ?, status = ?, error = ?, completed_at = ?
        WHERE id = ?
      `)
      .run(
        patch.replyMessageId !== undefined ? patch.replyMessageId : (current.replyMessageId ?? null),
        patch.assistantText !== undefined ? patch.assistantText : (current.assistantText ?? null),
        patch.status ?? current.status,
        patch.error !== undefined ? patch.error : (current.error ?? null),
        patch.completedAt !== undefined ? patch.completedAt : (current.completedAt ?? null),
        id,
      )
    return this.getTurnById(id)
  }

  listTurns(sessionRecordId: string): SessionTurnRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM turns WHERE session_record_id = ? ORDER BY started_at ASC')
      .all(sessionRecordId) as Record<string, unknown>[]
    return rows.map(row => this.mapTurn(row))
  }

  markStaleRunningAsStopped(): void {
    const now = new Date().toISOString()
    this.db
      .prepare("UPDATE sessions SET status = 'stopped', updated_at = ? WHERE status = 'running'")
      .run(now)
    this.db
      .prepare("UPDATE turns SET status = 'stopped', completed_at = ?, error = 'Service restarted' WHERE status IN ('queued', 'running')")
      .run(now)
  }

  pruneOldLogs(retentionDays = LOG_RETENTION_DAYS, nowMs = Date.now()): number {
    this.lastPrunedAt = nowMs
    const cutoff = new Date(nowMs - retentionDays * 24 * 60 * 60_000).toISOString()
    const result = this.db.prepare('DELETE FROM logs WHERE at < ?').run(cutoff)
    return Number(result.changes)
  }

  private maybePruneLogs(): void {
    if (Date.now() - this.lastPrunedAt >= PRUNE_INTERVAL_MS) {
      this.pruneOldLogs()
    }
  }

  clearLogs(): void {
    this.db.prepare('DELETE FROM logs').run()
  }

  appendLog(entry: Omit<RuntimeLogEntry, 'id' | 'at'>): RuntimeLogEntry {
    this.maybePruneLogs()
    const record: RuntimeLogEntry = {
      id: randomUUID(),
      at: new Date().toISOString(),
      ...entry,
    }
    this.db
      .prepare('INSERT INTO logs (id, at, level, bot_id, connector_id, session_id, message) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(
        record.id,
        record.at,
        record.level,
        record.botId ?? null,
        record.connectorId ?? null,
        record.sessionId ?? null,
        record.message,
      )
    return record
  }

  listLogs(filter?: {
    botId?: string
    connectorId?: string
    level?: string
    search?: string
    limit?: number
  }): RuntimeLogEntry[] {
    this.maybePruneLogs()
    const limit = Math.min(Math.max(filter?.limit ?? 200, 1), 1000)
    const where: string[] = []
    const params: (string | number)[] = []

    if (filter?.botId) {
      where.push('bot_id = ?')
      params.push(filter.botId)
    }
    if (filter?.connectorId) {
      where.push('connector_id = ?')
      params.push(filter.connectorId)
    }
    if (filter?.level && filter.level !== 'all') {
      where.push('level = ?')
      params.push(filter.level)
    }
    if (filter?.search?.trim()) {
      where.push('LOWER(message) LIKE ?')
      params.push(`%${filter.search.trim().toLowerCase()}%`)
    }

    const sql = `SELECT * FROM logs${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY at DESC LIMIT ?`
    params.push(limit)
    const rows = this.db.prepare(sql).all(...params) as Record<string, unknown>[]
    return rows.map(row => ({
      id: String(row.id),
      at: String(row.at),
      level: row.level as RuntimeLogEntry['level'],
      ...(typeof row.bot_id === 'string' && row.bot_id ? { botId: row.bot_id } : {}),
      ...(typeof row.connector_id === 'string' && row.connector_id ? { connectorId: row.connector_id } : {}),
      ...(typeof row.session_id === 'string' && row.session_id ? { sessionId: row.session_id } : {}),
      message: String(row.message),
    }))
  }
}
