import { DatabaseSync } from 'node:sqlite';
import { randomUUID, createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { normalizeSearch } from './search.mjs';

const ACTIVE = new Set(['running', 'streaming', 'cancelling']);
const FINAL = new Set(['done', 'stopped', 'error', 'interrupted', 'truncated']);
const id = prefix => `${prefix}_${randomUUID()}`;
const hashId = (...parts) => createHash('sha256').update(parts.join('\0')).digest('hex');
const stamp = value => Number.isFinite(Number(value)) ? Math.max(0, Math.floor(Number(value))) : Date.now();
const parse = value => value ? JSON.parse(value) : null;
const conflict = message => Object.assign(new Error(message), { status: 409, code: 'CONFLICT' });
const missing = message => Object.assign(new Error(message), { status: 404, code: 'NOT_FOUND' });
// LIKE 的通配符按字面匹配：反斜杠、百分号、下划线前面加反斜杠，SQL 里配 ESCAPE '\'。
const escapeLike = value => String(value).replace(/[\\%_]/g, '\\$&');

// Only application-owned normalized transcript data belongs here. Native checkpoints
// remain opaque references owned by their adapter, never executable state in this DB.
export class AppHistoryStore {
  constructor(file, { redact = value => value } = {}) {
    mkdirSync(path.dirname(file), { recursive: true });
    this.redact = value => String(redact(String(value ?? '')));
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS app_schema (version INTEGER NOT NULL);
      INSERT INTO app_schema(version) SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM app_schema);
      CREATE TABLE IF NOT EXISTS app_revision (id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL);
      INSERT OR IGNORE INTO app_revision VALUES(1,0);
      CREATE TABLE IF NOT EXISTS conversations (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, backend_id TEXT NOT NULL,
        model TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        source_conversation_id TEXT REFERENCES conversations(id), branch_message_id TEXT,
        preview TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'done'
      );
      CREATE TABLE IF NOT EXISTS backend_sessions (
        id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES conversations(id),
        backend_id TEXT NOT NULL, native_session_id TEXT NOT NULL, backend_version TEXT NOT NULL DEFAULT '',
        checkpoint_ref TEXT, watermark TEXT, sync_error TEXT NOT NULL DEFAULT '',
        synced_at INTEGER, needs_sync INTEGER NOT NULL DEFAULT 1,
        UNIQUE(backend_id,native_session_id), UNIQUE(conversation_id,backend_id)
      );
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES conversations(id),
        mapping_id TEXT REFERENCES backend_sessions(id), native_run_id TEXT, client_request_id TEXT,
        backend_id TEXT NOT NULL, model TEXT NOT NULL DEFAULT '', status TEXT NOT NULL,
        native_status TEXT, native_ended_at INTEGER,
        error TEXT NOT NULL DEFAULT '', started_at INTEGER NOT NULL, ended_at INTEGER,
        UNIQUE(mapping_id,native_run_id), UNIQUE(conversation_id,client_request_id)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS runs_one_writer ON runs(conversation_id)
        WHERE status IN ('running','streaming','cancelling');
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES conversations(id),
        run_id TEXT REFERENCES runs(id), seq INTEGER NOT NULL, role TEXT NOT NULL CHECK(role IN ('user','assistant')),
        content_json TEXT NOT NULL, text TEXT NOT NULL DEFAULT '', status TEXT NOT NULL, native_status TEXT,
        note TEXT NOT NULL DEFAULT '', backend_id TEXT NOT NULL, model TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL, mapping_id TEXT REFERENCES backend_sessions(id), source_entry_id TEXT,
        source_seq INTEGER, source_message_id TEXT REFERENCES messages(id),
        UNIQUE(conversation_id,seq), UNIQUE(mapping_id,source_entry_id)
      );
      CREATE INDEX IF NOT EXISTS messages_conversation_seq ON messages(conversation_id,seq);
      CREATE INDEX IF NOT EXISTS messages_run ON messages(run_id,role);
      CREATE INDEX IF NOT EXISTS messages_source_message ON messages(source_message_id) WHERE source_message_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS runs_conversation ON runs(conversation_id,started_at);
      CREATE INDEX IF NOT EXISTS backend_sessions_sync ON backend_sessions(backend_id,needs_sync);
      CREATE TABLE IF NOT EXISTS conversation_versions (
        conversation_id TEXT NOT NULL, start_revision INTEGER NOT NULL, end_revision INTEGER,
        title TEXT NOT NULL, backend_id TEXT NOT NULL, model TEXT NOT NULL, created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL, source_conversation_id TEXT, branch_message_id TEXT,
        preview TEXT NOT NULL, status TEXT NOT NULL, PRIMARY KEY(conversation_id,start_revision)
      );
      CREATE INDEX IF NOT EXISTS versions_page ON conversation_versions(updated_at DESC,conversation_id DESC,start_revision,end_revision);
    `);
    const version = this.db.prepare('SELECT version FROM app_schema').get().version;
    if (version !== 1) { this.db.close(); throw new Error('Unsupported application history schema version'); }
    this.statements = new Map();
  }

  sql(sql) { if (!this.statements.has(sql)) this.statements.set(sql, this.db.prepare(sql)); return this.statements.get(sql); }
  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); this.db.exec('COMMIT'); return result; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  cleanIdentifier(value, label) {
    const text = this.redact(value);
    if (!text || text.length > 512 || /[\x00-\x1f]/.test(text)) throw new Error(`Invalid ${label}`);
    return text;
  }
  normalizeContent(value, fallback = '') {
    const blocks = Array.isArray(value) ? value : [{ type: 'text', text: typeof value === 'string' ? value : fallback }];
    const output = [];
    for (const block of blocks) {
      if (!block || typeof block !== 'object') continue;
      if (['text', 'summary'].includes(block.type) && typeof block.text === 'string') output.push({ type: block.type, text: this.redact(block.text) });
      if(block.type==='web_search'){const data=normalizeSearch(block.data,this.redact);if(data)output.push({type:'web_search',data});}
      if(block.type==='tool_call'){const data=normalizeToolCall(block.data,this.redact);if(data)output.push({type:'tool_call',data});}
      if(block.type==='compaction'){const data=normalizeCompaction(block);if(data)output.push(data);}
      if(block.type==='thinking'){const data=normalizeThinking(block,this.redact);if(data)output.push(data);}
      if (block.type === 'steer') {
        const runId = typeof block.runId === 'string' ? this.redact(block.runId).slice(0, 128) : '';
        if (runId) output.push({ type: 'steer', runId, partial: this.redact(String(block.partial || '')).slice(0, 810) });
      }
      if (block.type === 'attachment') {
        // Attachment references only; no credentials, arbitrary metadata, tools or system prompts.
        const reference = block.ref ?? block.uri ?? block.url;
        if (typeof reference !== 'string' || !reference || reference.length > 4096 || /^(data|javascript):/i.test(reference)) continue;
        let ref = this.redact(reference);
        if (/^https?:/i.test(ref)) { try { const url = new URL(ref); url.username = ''; url.password = ''; url.search = ''; url.hash = ''; ref = url.href; } catch { continue; } }
        // 文档附件另带概要：类型、页数、交给模型的字数、原文字数、是否截断。
        const count = value => Number.isSafeInteger(value) && value >= 0;
        output.push({ type: 'attachment', ref, ...(typeof block.name === 'string' ? { name: this.redact(block.name).slice(0,256) } : {}), ...(typeof block.mimeType === 'string' ? { mimeType: this.redact(block.mimeType).slice(0,128) } : {}), ...(typeof block.modelRef === 'string' && /^upload:[a-f0-9]{64}\.(png|jpg|webp|gif)$/.test(block.modelRef) ? { modelRef: block.modelRef } : {}), ...(['pdf', 'docx', 'xlsx', 'pptx', 'text'].includes(block.kind) ? { kind: block.kind } : {}), ...(count(block.pages) ? { pages: block.pages } : {}), ...(count(block.chars) ? { chars: block.chars } : {}), ...(count(block.totalChars) ? { totalChars: block.totalChars } : {}), ...(typeof block.truncated === 'boolean' ? { truncated: block.truncated } : {}) });
      }
    }
    return output;
  }
  textOf(blocks) { return blocks.filter(block => ['text', 'summary'].includes(block.type)).map(block => block.text).join('\n'); }
  rowConversation(row) {
    if (!row) return null;
    return { id: row.id ?? row.conversation_id, title: row.title, backendId: row.backend_id, model: row.model, createdAt: row.created_at, updatedAt: row.updated_at, sourceConversationId: row.source_conversation_id, branchMessageId: row.branch_message_id, preview: row.preview, status: row.status };
  }
  rowMessage(row) {
    const blocks=parse(row.content_json),search=blocks?.find(block=>block.type==='web_search')?.data,tools=(blocks||[]).filter(block=>block.type==='tool_call').map(block=>block.data);
    // 这一轮里发生过的压缩：取最近一次，count 是本轮压缩次数。
    const thinkingBlock=(blocks||[]).find(block=>block.type==='thinking'),thinking=thinkingBlock?{text:thinkingBlock.text||'',enabled:thinkingBlock.enabled===true,...(Number.isSafeInteger(thinkingBlock.startedAt)?{startedAt:thinkingBlock.startedAt}:{}),...(Number.isSafeInteger(thinkingBlock.endedAt)?{endedAt:thinkingBlock.endedAt}:{})}:null;
    const compactions=(blocks||[]).filter(block=>block.type==='compaction'),compaction=compactions.length?{reason:compactions.at(-1).reason,tokensBefore:compactions.at(-1).tokensBefore,at:compactions.at(-1).at,count:compactions.length}:null;
    // 这一轮整理出的长期记忆改动（页面在回复下面显示一行小字）。
    const memoryBlock=(blocks||[]).find(block=>block.type==='memory'),memory=memoryBlock?{changes:memoryBlock.changes,at:memoryBlock.at}:null;
    // 开场问候：这段对话开头祢豆子先说的那一句（addGreeting 写入），记着当时的人设和时间。
    const greetingBlock=(blocks||[]).find(block=>block.type==='greeting'),greeting=greetingBlock?{persona:greetingBlock.persona,at:greetingBlock.at}:null;
    // 到点提醒时她说的那句话（addAssistantNote 写入）：是哪一条提醒、原定的时间、晚没晚。
    const reminderBlock=(blocks||[]).find(block=>block.type==='reminder'),reminder=reminderBlock?{id:reminderBlock.reminderId,at:reminderBlock.at,late:reminderBlock.late===true,persona:reminderBlock.persona}:null;
    return { id: row.id, turnId: row.run_id ?? row.id, runId: row.run_id, seq: row.seq, role: row.role, content: row.text, structuredContent: blocks, status: row.status, note: row.note, backendId: row.backend_id, model: row.model, createdAt: row.created_at, sourceMessageId: row.source_message_id,...(search?{search}:{}),...(tools.length?{tools}:{}),...(compaction?{compaction}:{}),...(thinking?{thinking}:{}),...(memory?{memory}:{}),...(greeting?{greeting}:{}),...(reminder?{reminder}:{}) };
  }
  rowRun(row) { return row ? { id: row.id, runId: row.id, conversationId: row.conversation_id, mappingId: row.mapping_id, nativeRunId: row.native_run_id, clientRequestId: row.client_request_id, backendId: row.backend_id, model: row.model, status: row.status, nativeStatus: row.native_status, nativeEndedAt: row.native_ended_at, error: row.error, startedAt: row.started_at, endedAt: row.ended_at } : null; }
  rowMapping(row) { return row ? { id: row.id, conversationId: row.conversation_id, backendId: row.backend_id, nativeSessionId: row.native_session_id, backendVersion: row.backend_version, checkpointRef: parse(row.checkpoint_ref), watermark: parse(row.watermark), syncError: row.sync_error, syncedAt: row.synced_at, needsSync: Boolean(row.needs_sync) } : null; }
  conversation(conversationId) { return this.rowConversation(this.sql('SELECT * FROM conversations WHERE id=?').get(conversationId)); }
  // 历史里最早那段对话的创建时间（毫秒），认识纪念日从这一天算起；还没有对话时是 null。
  firstConversationAt() { const at = this.sql('SELECT MIN(created_at) AS at FROM conversations WHERE created_at>0').get()?.at; return Number.isSafeInteger(at) ? at : null; }
  // 最早那段对话的时刻和标题（我们的回忆的“第一次见面”用）；没有对话是 null。
  firstConversation() { const row = this.sql('SELECT created_at AS at, title FROM conversations WHERE created_at>0 ORDER BY created_at, id LIMIT 1').get(); return row && Number.isSafeInteger(row.at) ? { at: row.at, title: String(row.title || '') } : null; }
  // 小本子的日记用：一段时间里（毫秒，含起点不含终点）用户发消息的时间，看哪些天有对话；以及这段时间里的消息文字（按时间排，带对话标题）。
  userMessageTimes(from, to) { return this.sql("SELECT created_at AS at FROM messages WHERE role='user' AND created_at>=? AND created_at<? ORDER BY created_at").all(from, to).map(row => row.at); }
  // 时间感（recent.mjs）：对方在所有对话里的最后一条消息的时刻和那段对话（“好久不见”用），没有是 null；
  // 一段对话里按先后的最后一条消息的时刻（谁说的都算，“隔了一阵”用），空对话是 null。只读查询。
  lastUserMessage() { const row = this.sql("SELECT created_at AS at, conversation_id AS conversationId FROM messages WHERE role='user' AND created_at>0 ORDER BY created_at DESC LIMIT 1").get(); return row && Number.isSafeInteger(row.at) ? { at: row.at, conversationId: row.conversationId } : null; }
  lastMessageAt(conversationId) { const at = this.sql('SELECT created_at AS at FROM messages WHERE conversation_id=? ORDER BY seq DESC LIMIT 1').get(conversationId)?.at; return Number.isSafeInteger(at) && at > 0 ? at : null; }
  // 一段对话里的一条消息（“记进回忆”用），没有是 null。只读查询。
  message(conversationId, messageId) { const row = this.sql('SELECT * FROM messages WHERE conversation_id=? AND id=?').get(conversationId, messageId); return row ? this.rowMessage(row) : null; }
  // 她画过的画（小本子的“她画的画”）：画画工具（draw_picture）画好了的那几次，结果里的每一个 upload: 引用一张。每张带着那段对话、那条回复、
  // 画好的时刻（工具记下的结束时刻，没有就用那条回复的时刻）、画的时候的描述（工具参数里的 prompt）和画幅。从新到旧：画好的时刻、回复、同一条回复里后画的在前。
  // 画失败的、还在画的、没有引用的不算；删掉的对话、重新生成掉的回复里的画跟着没了（消息已经删了；分支不带工具记录）。图片文件还在不在由调用方查。只读查询。
  drawings() {
    const out = [];
    for (const row of this.sql(`SELECT m.id AS messageId, m.conversation_id AS conversationId, m.created_at AS createdAt, m.content_json AS content, c.title AS title FROM messages m JOIN conversations c ON c.id=m.conversation_id WHERE m.role='assistant' AND m.content_json LIKE '%"name":"draw_picture"%'`).all()) {
      let index = 0;
      for (const block of parse(row.content) || []) {
        const data = block?.type === 'tool_call' ? block.data : null;
        if (data?.name !== 'draw_picture' || data.status !== 'done') continue;
        const { prompt, shape } = drawingArgs(data.args);
        for (const ref of Array.isArray(data.refs) ? data.refs : []) {
          if (typeof ref !== 'string' || !/^upload:[a-f0-9]{64}\.(png|jpg|webp)$/.test(ref)) continue;
          out.push({ id: ref.slice(7), conversationId: row.conversationId, messageId: row.messageId, title: String(row.title || ''), at: Number.isSafeInteger(data.endedAt) && data.endedAt > 0 ? data.endedAt : row.createdAt, index: index++, prompt, shape });
        }
      }
    }
    return out.sort((a, b) => b.at - a.at || (a.messageId < b.messageId ? 1 : a.messageId > b.messageId ? -1 : 0) || b.index - a.index);
  }
  messagesBetween(from, to) { return this.sql('SELECT m.conversation_id AS conversationId, c.title AS title, m.role AS role, m.text AS text, m.created_at AS createdAt FROM messages m JOIN conversations c ON c.id=m.conversation_id WHERE m.created_at>=? AND m.created_at<? ORDER BY m.created_at, m.seq').all(from, to); }
  run(runId) { return this.rowRun(this.sql('SELECT * FROM runs WHERE id=?').get(runId)); }
  activeRuns() { return this.sql("SELECT * FROM runs WHERE status IN ('running','streaming','cancelling') ORDER BY started_at,id").all().map(row => this.rowRun(row)); }
  runsForConversation(conversationId) { return this.sql('SELECT * FROM runs WHERE conversation_id=? ORDER BY started_at,id').all(conversationId).map(row => this.rowRun(row)); }
  findNative(backendId,nativeSessionId) { return this.rowMapping(this.sql('SELECT * FROM backend_sessions WHERE backend_id=? AND native_session_id=?').get(backendId,nativeSessionId)); }
  bindNativeRun(runId,nativeRunId) {
    return this.transaction(() => {
      const run = this.run(runId); if (!run) throw missing('Run not found');
      nativeRunId = this.cleanIdentifier(nativeRunId,'native run id');
      const bound = this.sql('SELECT id FROM runs WHERE mapping_id=? AND native_run_id=?').get(run.mappingId,nativeRunId);
      if (bound && bound.id !== runId) throw conflict('Native run already belongs to another application run');
      if (run.nativeRunId !== runId && run.nativeRunId !== nativeRunId) throw conflict('Application run already has a different native run');
      this.sql('UPDATE runs SET native_run_id=? WHERE id=?').run(nativeRunId,runId);
      return this.run(runId);
    });
  }
  mapping(conversationId, backendId) {
    const row = backendId ? this.sql('SELECT * FROM backend_sessions WHERE conversation_id=? AND backend_id=?').get(conversationId, backendId) : this.sql('SELECT b.* FROM backend_sessions b JOIN conversations c ON c.id=b.conversation_id AND c.backend_id=b.backend_id WHERE c.id=?').get(conversationId);
    return this.rowMapping(row);
  }
  mappings({ backendId, needsSync } = {}) {
    return this.sql('SELECT * FROM backend_sessions WHERE (? IS NULL OR backend_id=?) AND (? IS NULL OR needs_sync=?) ORDER BY id').all(backendId ?? null, backendId ?? null, needsSync == null ? null : Number(needsSync), needsSync == null ? null : Number(needsSync)).map(row => this.rowMapping(row));
  }
  version(conversationId) {
    this.sql('UPDATE app_revision SET revision=revision+1 WHERE id=1').run();
    const revision = this.sql('SELECT revision FROM app_revision WHERE id=1').get().revision;
    this.sql('UPDATE conversation_versions SET end_revision=? WHERE conversation_id=? AND end_revision IS NULL').run(revision,conversationId);
    this.sql(`INSERT INTO conversation_versions SELECT id,?,NULL,title,backend_id,model,created_at,updated_at,source_conversation_id,branch_message_id,preview,status FROM conversations WHERE id=?`).run(revision,conversationId);
  }
  touch(conversationId, { updatedAt, title } = {}) {
    const last = this.sql('SELECT * FROM messages WHERE conversation_id=? ORDER BY seq DESC LIMIT 1').get(conversationId);
    const prior = this.conversation(conversationId), nextTime = Math.max(prior.updatedAt,stamp(updatedAt));
    const nextTitle = title == null ? prior.title : this.redact(title).slice(0,200), nextModel = last?.model || prior.model;
    if (prior.updatedAt === nextTime && prior.title === nextTitle && prior.preview === (last?.text.slice(0,120) ?? '') && prior.status === (last?.status ?? 'done') && prior.model === nextModel) return;
    this.sql('UPDATE conversations SET updated_at=MAX(updated_at,?),title=COALESCE(?,title),preview=?,status=?,model=CASE WHEN ? != \'\' THEN ? ELSE model END WHERE id=?').run(stamp(updatedAt),title == null ? null : this.redact(title).slice(0,200),last?.text.slice(0,120) ?? '',last?.status ?? 'done',last?.model ?? '',last?.model ?? '',conversationId);
    this.version(conversationId);
  }
  createInside({ id: conversationId = id('c'), title = '新的对话', backendId = 'pi', backendVersion = '', nativeSessionId = randomUUID(), model = '', sourceConversationId = null, branchMessageId = null, createdAt, updatedAt } = {}) {
    conversationId = this.cleanIdentifier(conversationId,'conversation id');
    backendId = this.cleanIdentifier(backendId,'backend id');
    nativeSessionId = this.cleanIdentifier(nativeSessionId,'native session id');
    const existing = this.conversation(conversationId);
    if (existing) throw conflict('Conversation already exists');
    this.sql('INSERT INTO conversations(id,title,backend_id,model,created_at,updated_at,source_conversation_id,branch_message_id) VALUES(?,?,?,?,?,?,?,?)').run(conversationId,this.redact(title).slice(0,200),backendId,this.redact(model),stamp(createdAt),stamp(updatedAt ?? createdAt),sourceConversationId,branchMessageId);
    this.sql('INSERT INTO backend_sessions(id,conversation_id,backend_id,native_session_id,backend_version) VALUES(?,?,?,?,?)').run(id('b'),conversationId,backendId,nativeSessionId,this.redact(backendVersion));
    this.version(conversationId);
    return { conversation: this.conversation(conversationId), mapping: this.mapping(conversationId,backendId) };
  }
  createConversation(options) { return this.transaction(() => this.createInside(options)); }
  view(conversationId) {
    const conversation = this.conversation(conversationId);
    if (!conversation) throw missing('Conversation not found');
    const messages = this.sql('SELECT * FROM messages WHERE conversation_id=? ORDER BY seq').all(conversationId).map(row => this.rowMessage(row));
    return { conversation, messages, busy: Boolean(this.sql("SELECT 1 FROM runs WHERE conversation_id=? AND status IN ('running','streaming','cancelling')").get(conversationId)) };
  }
  list({ limit = 40, before = null } = {}) {
    limit = Math.min(100,Math.max(1,Math.floor(Number(limit) || 40)));
    const revision = before?.revision ?? this.sql('SELECT revision FROM app_revision WHERE id=1').get().revision;
    if (!Number.isSafeInteger(revision) || revision < 0 || before && (!Number.isSafeInteger(before.updatedAt) || typeof before.id !== 'string')) throw Object.assign(new Error('Invalid history cursor'),{status:400});
    const rows = this.sql(`SELECT * FROM conversation_versions WHERE start_revision<=? AND (end_revision IS NULL OR end_revision>?) AND (? IS NULL OR updated_at<? OR (updated_at=? AND conversation_id<?)) ORDER BY updated_at DESC,conversation_id DESC LIMIT ?`).all(revision,revision,before?.updatedAt ?? null,before?.updatedAt ?? null,before?.updatedAt ?? null,before?.id ?? null,limit+1);
    const more = rows.length > limit, selected = rows.slice(0,limit), last = selected.at(-1);
    return { sessions: selected.map(row => this.rowConversation(row)), nextCursor: more ? { revision, updatedAt:last.updated_at,id:last.conversation_id } : null };
  }
  beginRun({ conversationId, runId = id('r'), backendId, model = '', text = '', content, searchEnabled=false,thinkingEnabled=false,clientRequestId = null, userMessageId = `m_${runId}_user`, assistantMessageId = `m_${runId}_assistant` }) {
    return this.transaction(() => {
      const conversation = this.conversation(conversationId);
      if (!conversation) throw missing('Conversation not found');
      backendId ??= conversation.backendId;
      if (backendId !== conversation.backendId) throw conflict('Use a branch to change backends');
      const blocks = this.normalizeContent(content,text), cleanText = this.textOf(blocks);
      const byRequest = clientRequestId ? this.sql('SELECT * FROM runs WHERE conversation_id=? AND client_request_id=?').get(conversationId,clientRequestId) : null;
      const existing = this.run(byRequest?.id ?? runId);
      if (existing) {
        const rows = this.sql('SELECT * FROM messages WHERE run_id=? ORDER BY seq').all(existing.id);
        const user = rows.find(row => row.role === 'user');
        const priorSearch=this.rowMessage(rows.find(row=>row.role==='assistant')).search?.enabled===true;
        if(priorSearch!==searchEnabled)throw conflict('Request already has a different search setting');
        if((this.rowMessage(rows.find(row=>row.role==='assistant')).thinking?.enabled===true)!==thinkingEnabled)throw conflict('Request already has a different thinking setting');
        if (existing.conversationId !== conversationId || existing.backendId !== backendId || user?.content_json !== JSON.stringify(blocks)) throw conflict('Run ID or request ID belongs to a different request');
        return { run: existing, userMessage: this.rowMessage(user), assistantMessage: this.rowMessage(rows.find(row => row.role === 'assistant')), reused: true };
      }
      if (this.sql("SELECT 1 FROM runs WHERE conversation_id=? AND status IN ('running','streaming','cancelling')").get(conversationId)) throw conflict('This conversation already has an active run');
      const mapping = this.mapping(conversationId,backendId); if (!mapping) throw missing('Backend mapping not found');
      const now = Date.now(), seq = this.sql('SELECT COALESCE(MAX(seq),0)+1 AS seq FROM messages WHERE conversation_id=?').get(conversationId).seq;
      this.sql('INSERT INTO runs(id,conversation_id,mapping_id,native_run_id,client_request_id,backend_id,model,status,started_at) VALUES(?,?,?,?,?,?,?,?,?)').run(this.cleanIdentifier(runId,'run id'),conversationId,mapping.id,runId,clientRequestId == null ? null : this.cleanIdentifier(clientRequestId,'request id'),backendId,this.redact(model),'running',now);
      const insert = this.sql('INSERT INTO messages(id,conversation_id,run_id,seq,role,content_json,text,status,backend_id,model,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)');
      insert.run(this.cleanIdentifier(userMessageId,'user message id'),conversationId,runId,seq,'user',JSON.stringify(blocks),cleanText,'done',backendId,this.redact(model),now);
      const search=searchEnabled?[{type:'web_search',data:normalizeSearch({enabled:true,status:'enabled'})}]:[];
      // 打开深度思考的运行先放一个空的思考块：记下这一轮的开关（重放时核对），思考文字随后写入。
      const thought=thinkingEnabled?[{type:'thinking',enabled:true,text:''}]:[];
      insert.run(this.cleanIdentifier(assistantMessageId,'assistant message id'),conversationId,runId,seq+1,'assistant',JSON.stringify([...search,...thought]),'','streaming',backendId,this.redact(model),now);
      this.sql('UPDATE backend_sessions SET needs_sync=1 WHERE id=?').run(mapping.id);
      this.touch(conversationId,{updatedAt:now,...(seq === 1 ? {title:Array.from(cleanText.replace(/\s+/g,' ').trim()).slice(0,42).join('') || conversation.title} : {})});
      const rows = this.sql('SELECT * FROM messages WHERE run_id=? ORDER BY seq').all(runId);
      return { run:this.run(runId),userMessage:this.rowMessage(rows[0]),assistantMessage:this.rowMessage(rows[1]),reused:false };
    });
  }
  checkpointRun(runId,{ text, content, status = 'streaming', note = '' } = {}) {
    if (!ACTIVE.has(status)) throw new Error('Checkpoint status must remain active');
    return this.transaction(() => {
      const run = this.run(runId); if (!run) throw missing('Run not found');
      if (!ACTIVE.has(run.status)) return run;
      const blocks = this.normalizeContent(content,text);const existing=this.sql("SELECT content_json FROM messages WHERE run_id=? AND role='assistant' ORDER BY seq DESC LIMIT 1").get(runId);
      const search=parse(existing?.content_json)?.find(block=>block.type==='web_search');if(search&&!blocks.some(block=>block.type==='web_search'))blocks.push(search);
      keepToolCalls(blocks,existing);
      this.sql('UPDATE messages SET text=?,content_json=?,status=?,note=? WHERE run_id=? AND role=\'assistant\' AND source_entry_id IS NULL').run(this.textOf(blocks),JSON.stringify(blocks),status,this.redact(note),runId);
      this.sql('UPDATE runs SET status=? WHERE id=?').run(status,runId);
      this.sql('UPDATE backend_sessions SET needs_sync=1 WHERE id=?').run(run.mappingId);
      // Stream checkpoints do not reorder the sidebar or create catalog versions.
      return this.run(runId);
    });
  }
  saveSearchInside(runId,value){
    let data=normalizeSearch(value,this.redact);if(!data)return;
    const row=this.sql("SELECT * FROM messages WHERE run_id=? AND role='assistant' ORDER BY seq DESC LIMIT 1").get(runId);if(!row)return;
    const run=this.run(runId);
    if(FINAL.has(run.status)&&['enabled','searching','answering'].includes(data.status)&&data.requests){
      const hasSources=data.sources.length>0,searchCompleted=data.calls.some(call=>call.status==='completed');
      const status=run.status==='stopped'?'stopped':run.status==='error'?(hasSources||searchCompleted?'answer_incomplete':'interrupted'):'interrupted';
      const error=data.error||(hasSources?'本轮请求未完成，已保留部分来源。':searchCompleted?'检索已返回，但本轮回答未完整保存。':'本轮联网请求已结束，无法确认具体中断阶段。');
      data={...data,status,error};
    }
    const blocks=(parse(row.content_json)||[]).filter(block=>block.type!=='web_search');blocks.push({type:'web_search',data});
    this.sql('UPDATE messages SET content_json=? WHERE id=?').run(JSON.stringify(blocks),row.id);
    if(row.status==='error'&&['failed','answer_incomplete'].includes(data.status)&&data.error){this.sql('UPDATE messages SET note=? WHERE id=?').run(data.error,row.id);this.sql('UPDATE runs SET error=? WHERE id=?').run(data.error,runId);}
  }
  saveSearch(runId,value){return this.transaction(()=>this.saveSearchInside(runId,value));}
  // 压缩标记记在这一轮最后一条回复上，按原生条目标识合并：实时事件带原因，对账补上漏掉的。
  saveCompactionInside(runId,value){
    const incoming=normalizeCompaction({type:'compaction',...value});if(!incoming)return;
    const row=this.sql("SELECT * FROM messages WHERE run_id=? AND role='assistant' ORDER BY seq DESC LIMIT 1").get(runId);if(!row)return;
    const blocks=parse(row.content_json)||[];const index=incoming.entryId?blocks.findIndex(block=>block.type==='compaction'&&block.entryId===incoming.entryId):-1;
    if(index>=0){const merged=normalizeCompaction({...blocks[index],...stripEmpty(incoming),reason:incoming.reason==='auto'?blocks[index].reason:incoming.reason});if(JSON.stringify(merged)===JSON.stringify(blocks[index]))return;blocks[index]=merged;}else blocks.push(incoming);
    this.sql('UPDATE messages SET content_json=? WHERE id=?').run(JSON.stringify(blocks),row.id);
  }
  saveCompaction(runId,value){return this.transaction(()=>this.saveCompactionInside(runId,value));}
  // 思考过程写在这一轮最后一条回复上；已有的开关标记保留。
  saveThinking(runId,value){
    return this.transaction(()=>{
      const row=this.sql("SELECT * FROM messages WHERE run_id=? AND role='assistant' ORDER BY seq DESC LIMIT 1").get(runId);if(!row)return;
      const blocks=parse(row.content_json)||[],prior=blocks.find(block=>block.type==='thinking'),next=normalizeThinking({...value,type:'thinking',enabled:prior?.enabled===true||value?.enabled===true},this.redact);if(!next)return;
      this.sql('UPDATE messages SET content_json=? WHERE id=?').run(JSON.stringify([...blocks.filter(block=>block.type!=='thinking'),next]),row.id);
    });
  }
  // 这一轮整理出的长期记忆改动记在这一轮最后一条回复的 content_json 里：{type:'memory',changes:[{op,id,content,category}],at}。
  // 不改表结构；检查点、结束和对账重写正文时保留它，分支复制时不带。回复已经不在（比如对话刚被删除）时什么都不做。
  saveMemoryNote(runId,changes){
    return this.transaction(()=>{
      const row=this.sql("SELECT * FROM messages WHERE run_id=? AND role='assistant' ORDER BY seq DESC LIMIT 1").get(runId);if(!row)return false;
      const note=normalizeMemoryNote({changes,at:Date.now()},this.redact);if(!note)return false;
      this.sql('UPDATE messages SET content_json=? WHERE id=?').run(JSON.stringify([...(parse(row.content_json)||[]).filter(block=>block.type!=='memory'),note]),row.id);return true;
    });
  }
  memoryNote(runId){const row=this.sql("SELECT content_json FROM messages WHERE run_id=? AND role='assistant' ORDER BY seq DESC LIMIT 1").get(runId);return (parse(row?.content_json)||[]).find(block=>block.type==='memory')?.changes||[];}
  saveToolCall(runId,value){
    return this.transaction(()=>{
      const incoming=normalizeToolCall(value,this.redact);if(!incoming)return;
      const row=this.sql("SELECT * FROM messages WHERE run_id=? AND role='assistant' ORDER BY seq DESC LIMIT 1").get(runId);if(!row)return;
      const blocks=parse(row.content_json)||[];const index=blocks.findIndex(block=>block.type==='tool_call'&&block.data?.id===incoming.id);
      // 同一次调用的三个阶段合并成一个块：后来的字段覆盖，缺的字段沿用。
      const merged=index>=0?normalizeToolCall({...blocks[index].data,...stripEmpty(incoming)},this.redact):incoming;
      if(index>=0)blocks[index]={type:'tool_call',data:merged};else blocks.push({type:'tool_call',data:merged});
      this.sql('UPDATE messages SET content_json=? WHERE id=?').run(JSON.stringify(blocks),row.id);
    });
  }
  finishRun(runId,{ text, content, status = 'done', error = '', note = '', endedAt } = {}) {
    if (!FINAL.has(status)) throw new Error('Invalid terminal run status');
    return this.transaction(() => this.finishInside(runId,{text,content,status,error,note,endedAt}));
  }
  finishInside(runId,{text,content,status,error = '',note = '',endedAt} = {}) {
    const run = this.run(runId); if (!run) throw missing('Run not found');
    const blocks = text !== undefined || content !== undefined ? this.normalizeContent(content,text) : null;
    const target = this.sql("SELECT * FROM messages WHERE run_id=? AND role='assistant' ORDER BY seq DESC LIMIT 1").get(runId);
    if (target) {
      const search=parse(target.content_json)?.find(block=>block.type==='web_search');if(blocks&&search&&!blocks.some(block=>block.type==='web_search'))blocks.push(search);
      if(blocks)keepToolCalls(blocks,target);
      // Final native entries are canonical. Accumulated stream text may contain
      // multiple assistant turns when an adapter executes tools, so it must not
      // replace every native message or concatenate them into the final one.
      const persistText = blocks && (!target.source_entry_id || !FINAL.has(target.native_status));
      this.sql('UPDATE messages SET text=COALESCE(?,text),content_json=COALESCE(?,content_json),status=?,note=? WHERE id=?').run(persistText ? this.textOf(blocks) : null,persistText ? JSON.stringify(blocks) : null,status,this.redact(note),target.id);
      this.sql("UPDATE messages SET status=? WHERE run_id=? AND role='assistant' AND id<>? AND status IN ('running','streaming','cancelling')").run(status,runId,target.id);
    }
    this.sql('UPDATE runs SET status=?,error=?,ended_at=? WHERE id=?').run(status,this.redact(error),stamp(endedAt),runId);
    this.touch(run.conversationId,{updatedAt:endedAt});
    return this.run(runId);
  }
  markMappingSyncError(mappingId,error) { this.sql('UPDATE backend_sessions SET needs_sync=1,sync_error=? WHERE id=?').run(this.redact(error?.message ?? error).slice(0,2000),mappingId); }
  recoverInterruptedRuns() {
    return this.transaction(() => {
      const rows = this.sql("SELECT * FROM runs WHERE status IN ('running','streaming','cancelling')").all();
      for (const row of rows) {
        this.finishInside(row.id,{status:'interrupted',note:'服务中断，已保留最后保存的内容'});
        this.sql('UPDATE backend_sessions SET needs_sync=1 WHERE id=?').run(row.mapping_id);
      }
      return rows.length;
    });
  }
  bindSourceEntries(conversationId, entries, backendId) {
    return this.transaction(() => {
      const mapping = this.mapping(conversationId,backendId);
      if (!mapping) throw missing('Backend mapping not found');
      for (const entry of entries) {
        const row = this.sql('SELECT * FROM messages WHERE id=? AND conversation_id=?').get(entry.messageId,conversationId);
        if (!row || !row.source_message_id) throw conflict('Only copied branch messages may bind seed entries');
        const sourceEntryId = this.cleanIdentifier(entry.sourceEntryId,'source entry id');
        if (row.source_entry_id && row.source_entry_id !== sourceEntryId) throw conflict('Branch message already has a different source entry');
        this.sql('UPDATE messages SET mapping_id=?,source_entry_id=?,source_seq=?,native_status=status WHERE id=?').run(mapping.id,sourceEntryId,Number.isSafeInteger(entry.sourceSeq) ? entry.sourceSeq : null,row.id);
      }
      return entries.length;
    });
  }
  // 开场问候：用户回复时，作为这段空对话的第一条助手消息写进来，不属于任何运行。它已由适配器作为种子写进原生会话，
  // 这里直接绑定到那条原生条目（和分支复制的消息一样），对账时就不会再导入一次。同一条重复写入时原样返回。
  // gift：特别的日子她送的那张画（gifts.mjs，{date, ref, prompt, shape, at}），存成和画画工具画的一样的一块（draw_picture，画好了），
  // 页面照样显示在这句问候里、点开看大图，小本子“她画的画”也从这里认出来。
  addGreeting(conversationId, { messageId, text, persona = 'human', model = '', createdAt, sourceEntryId, sourceSeq, gift = null }) {
    return this.transaction(() => {
      const conversation = this.conversation(conversationId); if (!conversation) throw missing('Conversation not found');
      messageId = this.cleanIdentifier(messageId, 'greeting message id');
      const existing = this.sql('SELECT * FROM messages WHERE id=?').get(messageId);
      if (existing) { if (existing.conversation_id !== conversationId) throw conflict('Greeting belongs to another conversation'); return this.rowMessage(existing); }
      if (this.sql('SELECT 1 FROM messages WHERE conversation_id=?').get(conversationId)) throw conflict('A greeting only opens an empty conversation');
      const mapping = this.mapping(conversationId, conversation.backendId); if (!mapping) throw missing('Backend mapping not found');
      const [body] = this.normalizeContent([{ type: 'text', text: String(text ?? '') }]), at = stamp(createdAt);
      if (!body?.text.trim()) throw Object.assign(new Error('Greeting text is empty'), { status: 400 });
      const blocks = [body, { type: 'greeting', persona: persona === 'demon' ? 'demon' : 'human', at }];
      const drawn = gift && /^upload:[a-f0-9]{64}\.(png|jpg|webp)$/.test(String(gift.ref)) ? normalizeToolCall({ id: `gift_${String(gift.date || '').replace(/-/g, '')}`, name: 'draw_picture', label: '画画', status: 'done', args: JSON.stringify({ prompt: String(gift.prompt || ''), shape: gift.shape || 'square' }), result: '画好了，送给你。', refs: [gift.ref], startedAt: Number.isSafeInteger(gift.at) ? gift.at : at, endedAt: Number.isSafeInteger(gift.at) ? gift.at : at }, this.redact) : null;
      if (drawn) blocks.push({ type: 'tool_call', data: drawn });
      this.sql('INSERT INTO messages(id,conversation_id,seq,role,content_json,text,status,native_status,note,backend_id,model,created_at,mapping_id,source_entry_id,source_seq) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(messageId, conversationId, 1, 'assistant', JSON.stringify(blocks), body.text, 'done', 'done', '', conversation.backendId, this.redact(model), at, mapping.id, this.cleanIdentifier(sourceEntryId, 'source entry id'), Number.isSafeInteger(sourceSeq) ? sourceSeq : null);
      this.touch(conversationId, { updatedAt: at });
      return this.rowMessage(this.sql('SELECT * FROM messages WHERE id=?').get(messageId));
    });
  }
  // 不属于任何运行、由应用写进来的一条助手消息（到点提醒时她说的那句话）：已经由适配器作为原生条目追加进会话（或作为新会话的种子），这里接在对话末尾，
  // 直接绑定到那条原生条目，对账时就不会再导入一次。content_json 里多一个标记块（block，比如 {type:'reminder',reminderId,persona,late,at}），
  // 检查点、结束和对账重写正文时保留。同一条重复写入时原样返回。
  addAssistantNote(conversationId, { messageId, text, block = null, model = '', createdAt, sourceEntryId, sourceSeq }) {
    return this.transaction(() => {
      const conversation = this.conversation(conversationId); if (!conversation) throw missing('Conversation not found');
      messageId = this.cleanIdentifier(messageId, 'note message id');
      const existing = this.sql('SELECT * FROM messages WHERE id=?').get(messageId);
      if (existing) { if (existing.conversation_id !== conversationId) throw conflict('Note belongs to another conversation'); return this.rowMessage(existing); }
      const mapping = this.mapping(conversationId, conversation.backendId); if (!mapping) throw missing('Backend mapping not found');
      const [body] = this.normalizeContent([{ type: 'text', text: String(text ?? '') }]), at = stamp(createdAt);
      if (!body?.text.trim()) throw Object.assign(new Error('Note text is empty'), { status: 400 });
      const blocks = [body, ...(block && typeof block === 'object' && ['reminder'].includes(block.type) ? [JSON.parse(JSON.stringify(block))] : [])];
      const seq = this.sql('SELECT COALESCE(MAX(seq),0)+1 AS seq FROM messages WHERE conversation_id=?').get(conversationId).seq;
      this.sql('INSERT INTO messages(id,conversation_id,seq,role,content_json,text,status,native_status,note,backend_id,model,created_at,mapping_id,source_entry_id,source_seq) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(messageId, conversationId, seq, 'assistant', JSON.stringify(blocks), body.text, 'done', 'done', '', conversation.backendId, this.redact(model), at, mapping.id, this.cleanIdentifier(sourceEntryId, 'source entry id'), Number.isSafeInteger(sourceSeq) ? sourceSeq : null);
      this.touch(conversationId, { updatedAt: at });
      return this.rowMessage(this.sql('SELECT * FROM messages WHERE id=?').get(messageId));
    });
  }
  observeNativeRun(runId,{status,endedAt,error = ''}) {
    const run = this.run(runId);
    if (!run || !FINAL.has(status)) return false;
    // Stable provenance distinguishes a new native result from replay of one
    // already observed before the application added a timeout/error outcome.
    const nativeEndedAt = endedAt == null ? run.nativeEndedAt ?? run.endedAt ?? run.startedAt : stamp(endedAt);
    const changed = run.nativeStatus !== status || run.nativeEndedAt !== nativeEndedAt;
    const apply = changed || ACTIVE.has(run.status) || run.status === 'interrupted' && run.nativeStatus == null;
    if (apply) {
      this.sql('UPDATE runs SET status=?,error=?,ended_at=?,native_status=?,native_ended_at=? WHERE id=?').run(status,this.redact(error),nativeEndedAt,status,nativeEndedAt,runId);
      this.sql("UPDATE messages SET status=? WHERE run_id=? AND role='assistant' AND (status IN ('running','streaming','cancelling','interrupted') OR native_status IS NULL)").run(status,runId);
    }
    return apply;
  }

  reconcile(snapshot,{conversationId} = {}) {
    return this.transaction(() => {
      const backendId = this.cleanIdentifier(snapshot.backendId,'backend id'), nativeSessionId = this.cleanIdentifier(snapshot.nativeSessionId,'native session id');
      let mapping = this.rowMapping(this.sql('SELECT * FROM backend_sessions WHERE backend_id=? AND native_session_id=?').get(backendId,nativeSessionId));
      if (mapping && conversationId && mapping.conversationId !== conversationId) throw conflict('Native session belongs to another application conversation');
      if (!mapping) {
        if (conversationId && this.conversation(conversationId)) throw conflict('Existing application conversation has a different native session');
        ({mapping} = this.createInside({id:conversationId,title:snapshot.title,backendId,backendVersion:snapshot.backendVersion,nativeSessionId,model:snapshot.model,createdAt:snapshot.createdAt,updatedAt:snapshot.updatedAt}));
      }
      conversationId = mapping.conversationId;
      let imported = 0, seq = this.sql('SELECT COALESCE(MAX(seq),0) AS seq FROM messages WHERE conversation_id=?').get(conversationId).seq;
      const runByEntry = new Map();
      for (const nativeRun of snapshot.runs ?? []) {
        for (const entryId of nativeRun.userSourceEntryIds ?? []) runByEntry.set(entryId,nativeRun.nativeRunId);
        if (nativeRun.assistantSourceEntryId) runByEntry.set(nativeRun.assistantSourceEntryId,nativeRun.nativeRunId);
      }
      let fallbackRun = '';
      const nativeRuns = new Map((snapshot.runs ?? []).map(run => [run.nativeRunId,run]));
      const appliedNativeRuns = new Set();
      for (const entry of snapshot.entries ?? []) {
        if (!['user','assistant'].includes(entry.role) || !entry.sourceEntryId) continue;
        const sourceEntryId = this.cleanIdentifier(entry.sourceEntryId,'source entry id');
        if (entry.role === 'user') fallbackRun = `entry:${sourceEntryId}`;
        const nativeRunId = this.cleanIdentifier(entry.nativeRunId ?? runByEntry.get(sourceEntryId) ?? (fallbackRun || `entry:${sourceEntryId}`),'native run id');
        let run = this.rowRun(this.sql('SELECT * FROM runs WHERE mapping_id=? AND native_run_id=?').get(mapping.id,nativeRunId));
        const terminal = nativeRuns.get(nativeRunId), nativeStatus = FINAL.has(terminal?.status) ? terminal.status : null;
        const entryStatus = entry.role === 'user' ? 'done' : FINAL.has(entry.status) || ACTIVE.has(entry.status) ? entry.status : 'interrupted';
        if (!run) {
          const runId = `r_import_${hashId(mapping.id,nativeRunId)}`;
          // Historical projection creates terminal records; only beginRun obtains a live writer lock.
          const status = nativeStatus ?? (entry.role === 'assistant' && FINAL.has(entryStatus) ? entryStatus : 'interrupted');
          this.sql('INSERT INTO runs(id,conversation_id,mapping_id,native_run_id,backend_id,model,status,error,started_at,ended_at) VALUES(?,?,?,?,?,?,?,?,?,?)').run(runId,conversationId,mapping.id,nativeRunId,backendId,this.redact(entry.model ?? snapshot.model),status,this.redact(terminal?.error),stamp(terminal?.startedAt ?? entry.createdAt),stamp(terminal?.endedAt ?? entry.createdAt));
          run = this.run(runId);
        }
        let row = this.sql('SELECT * FROM messages WHERE mapping_id=? AND source_entry_id=?').get(mapping.id,sourceEntryId);
        if (!row) row = this.sql('SELECT * FROM messages WHERE run_id=? AND role=? AND source_entry_id IS NULL AND source_message_id IS NULL ORDER BY seq LIMIT 1').get(run.id,entry.role);
        const blocks = this.normalizeContent(entry.content,entry.text); let text = this.textOf(blocks);
        const priorSearch=row&&parse(row.content_json)?.find(block=>block.type==='web_search');if(priorSearch&&!blocks.some(block=>block.type==='web_search'))blocks.push(priorSearch);
        if(row)keepToolCalls(blocks,row);
        // 应用库里已有的用户消息以应用库为准：原生记录里是交给模型的文字（可能加了打断说明或文档正文），
        // 应用库保留用户输入的原文、steer 标记和附件引用。原生条目不会再变，所以这样不会丢内容，同一请求的重放也能对上。
        if(entry.role==='user'&&row){const prior=parse(row.content_json)||[],own=prior.filter(block=>['text','steer','attachment'].includes(block.type));if(own.some(block=>block.type==='text')){const rest=blocks.filter(block=>!['text','steer','attachment'].includes(block.type));blocks.length=0;blocks.push(...own,...rest);text=this.textOf(blocks);}}
        // A stale streaming snapshot cannot regress an already terminal message.
        const preventRegression = row && FINAL.has(row.status) && ACTIVE.has(entryStatus);
        const awaitingNativeFinal = ACTIVE.has(run.status) || run.status === 'interrupted' && run.nativeStatus == null;
        const immutableUnchanged = row && row.source_seq != null && row.source_entry_id === sourceEntryId && row.native_status === entryStatus && (entry.sourceSeq == null || row.source_seq === entry.sourceSeq) && (!awaitingNativeFinal || row.source_message_id != null) && (!appliedNativeRuns.has(run.id) || row.source_message_id != null);
        if (preventRegression) {
          // Associate a recovered placeholder even when its terminal app status
          // prevents an older native stream snapshot from replacing its content.
          this.sql('UPDATE messages SET mapping_id=?,source_entry_id=?,source_seq=?,native_status=COALESCE(native_status,?) WHERE id=?').run(mapping.id,sourceEntryId,Number.isSafeInteger(entry.sourceSeq) ? entry.sourceSeq : null,entryStatus,row.id);
          continue;
        }
        const values = [JSON.stringify(blocks),text,entryStatus,entryStatus,this.redact(entry.note),row?.source_message_id ? row.model : this.redact(entry.model ?? snapshot.model),mapping.id,sourceEntryId,Number.isSafeInteger(entry.sourceSeq) ? entry.sourceSeq : null];
        if (row && !immutableUnchanged) this.sql('UPDATE messages SET content_json=?,text=?,status=?,native_status=?,note=?,model=?,mapping_id=?,source_entry_id=?,source_seq=? WHERE id=?').run(...values,row.id);
        else if (!row) {
          this.sql('INSERT INTO messages(content_json,text,status,native_status,note,model,mapping_id,source_entry_id,source_seq,id,conversation_id,run_id,seq,role,backend_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(...values,`m_import_${hashId(mapping.id,sourceEntryId)}`,conversationId,run.id,++seq,entry.role,backendId,stamp(entry.createdAt)); imported++;
        }
        // An entry's terminal status is authoritative only when it is an assistant.
        if (nativeStatus || entry.role === 'assistant' && FINAL.has(entryStatus)) {
          if (this.observeNativeRun(run.id,{status:nativeStatus ?? entryStatus,error:terminal?.error,endedAt:terminal?.endedAt ?? entry.createdAt})) appliedNativeRuns.add(run.id);
        }
      }
      for (const nativeRun of snapshot.runs ?? []) {
        if (!FINAL.has(nativeRun.status)) continue;
        const run = this.rowRun(this.sql('SELECT * FROM runs WHERE mapping_id=? AND native_run_id=?').get(mapping.id,nativeRun.nativeRunId));
        if (run) this.observeNativeRun(run.id,nativeRun);
      }
      for(const search of snapshot.searches||[]){const run=this.sql('SELECT id FROM runs WHERE mapping_id=? AND native_run_id=?').get(mapping.id,search.nativeRunId);if(run)this.saveSearchInside(run.id,search.search);}
      for(const item of snapshot.compactions||[]){const run=typeof item?.nativeRunId==='string'?this.sql('SELECT id FROM runs WHERE mapping_id=? AND native_run_id=?').get(mapping.id,item.nativeRunId):null;if(run)this.saveCompactionInside(run.id,{entryId:item.entryId,tokensBefore:item.tokensBefore,at:item.at});}
      // Both databases commit independently. A native snapshot is replayable; this
      // watermark is committed only after every projected entry is safely stored.
      const opaque = value => value == null ? null : JSON.stringify(this.sanitizeOpaque(value));
      this.sql('UPDATE backend_sessions SET backend_version=?,checkpoint_ref=?,watermark=?,sync_error=\'\',synced_at=?,needs_sync=? WHERE id=?').run(this.redact(snapshot.backendVersion),opaque(snapshot.checkpointRef),opaque(snapshot.watermark),Date.now(),snapshot.incomplete ? 1 : 0,mapping.id);
      this.touch(conversationId,{updatedAt:snapshot.updatedAt ?? snapshot.createdAt,title:snapshot.title});
      return {conversationId,imported,mapping:this.mapping(conversationId,backendId)};
    });
  }
  sanitizeOpaque(value) {
    // A reference/watermark may be a scalar or a small public identifier object.
    if (typeof value === 'string') return this.redact(value);
    if (typeof value === 'number' || typeof value === 'boolean' || value == null) return value;
    if (Array.isArray(value)) return value.map(item => this.sanitizeOpaque(item));
    const result = {};
    for (const [key,item] of Object.entries(value)) if (!/key|secret|token|password|authorization|prompt|message|content|state/i.test(key)) result[this.redact(key)] = this.sanitizeOpaque(item);
    return result;
  }
  branchConversation({sourceConversationId,throughMessageId,backendId,backendVersion = '',nativeSessionId, title,model = '',capabilities = {text:true,summary:true,attachments:[]}}) {
    return this.transaction(() => {
      const source = this.view(sourceConversationId);
      if (source.busy) throw conflict('Wait for the current run to finish or cancel before branching');
      const boundary = throughMessageId ? source.messages.find(message => message.id === throughMessageId) : source.messages.at(-1);
      if (throughMessageId && !boundary) throw missing('Branch message not found');
      const result = this.createInside({title:title ?? `${source.conversation.title} · 分支`,backendId,backendVersion,nativeSessionId,model,sourceConversationId,branchMessageId:boundary?.id ?? null});
      let seq = 0;
      for (const message of source.messages) {
        if (message.seq > (boundary?.seq ?? 0) || message.status !== 'done') continue;
        const attachments = Array.isArray(capabilities.attachments) ? capabilities.attachments.filter(type => typeof type === 'string') : [];
        const blocks = this.normalizeContent(message.structuredContent).filter(block => {
          if (block.type === 'text') return capabilities.text === true;
          if (block.type === 'summary') return capabilities.summary === true;
          if (block.type === 'web_search') return capabilities.text === true;
          if (block.type === 'attachment') return typeof block.mimeType === 'string' && attachments.some(type => type === block.mimeType || /^[^/]+\/\*$/.test(type) && block.mimeType.startsWith(type.slice(0,-1)));
          return false;
        });
        if (!blocks.length) continue;
        this.sql('INSERT INTO messages(id,conversation_id,seq,role,content_json,text,status,note,backend_id,model,created_at,source_message_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(id('m'),result.conversation.id,++seq,message.role,JSON.stringify(blocks),this.textOf(blocks),'done','',message.backendId,message.model,message.createdAt,message.id);
      }
      this.touch(result.conversation.id);
      return {...result,conversation:this.conversation(result.conversation.id),messages:this.view(result.conversation.id).messages};
    });
  }
  // 重新生成 / 编辑：找到要替换的那一轮的起点。sourceEntryId 是这条用户消息在 Pi 里的条目，previousEntryId 是它之前最近一条已绑定的条目。
  turnBoundary(conversationId, messageId) {
    const row = this.sql("SELECT seq,source_entry_id FROM messages WHERE conversation_id=? AND id=? AND role='user'").get(conversationId, messageId);
    if (!row) return null;
    const prior = this.sql('SELECT source_entry_id FROM messages WHERE conversation_id=? AND seq<? AND source_entry_id IS NOT NULL ORDER BY seq DESC LIMIT 1').get(conversationId, row.seq);
    return { seq: row.seq, sourceEntryId: row.source_entry_id || null, previousEntryId: prior?.source_entry_id || null };
  }
  // 删掉这一轮和它之后的全部消息与运行记录。对账从不删行，所以这里必须显式删；分支对这些消息的引用先解除。
  pruneFrom(conversationId, seq) {
    return this.transaction(() => {
      const prior = this.conversation(conversationId);
      if (!prior) throw missing('Conversation not found');
      const runs = this.sql('SELECT DISTINCT run_id AS id FROM messages WHERE conversation_id=? AND seq>=? AND run_id IS NOT NULL').all(conversationId, seq).map(row => row.id);
      this.sql('UPDATE messages SET source_message_id=NULL WHERE source_message_id IN (SELECT id FROM messages WHERE conversation_id=? AND seq>=?)').run(conversationId, seq);
      this.sql('UPDATE conversations SET branch_message_id=NULL WHERE branch_message_id IN (SELECT id FROM messages WHERE conversation_id=? AND seq>=?)').run(conversationId, seq);
      const removed = Number(this.sql('DELETE FROM messages WHERE conversation_id=? AND seq>=?').run(conversationId, seq).changes);
      for (const id of runs) if (!this.sql('SELECT 1 FROM messages WHERE run_id=? LIMIT 1').get(id)) this.sql('DELETE FROM runs WHERE id=?').run(id);
      this.touch(conversationId, { updatedAt: prior.updatedAt });
      return { removed, runs: runs.length };
    });
  }
  // 改名：只换标题。updated_at 传当前值，所以在列表里的位置不变；touch 会写一条新的列表版本。
  renameConversation(conversationId, title) {
    return this.transaction(() => {
      const prior = this.conversation(conversationId);
      if (!prior) throw missing('Conversation not found');
      this.touch(conversationId, { updatedAt: prior.updatedAt, title });
      return this.conversation(conversationId);
    });
  }
  // 删除一段对话在应用库里的全部记录。先解除分支对它的引用，再按 消息 → 运行 → 映射 → 列表版本 → 会话 的顺序删，整个过程在一个事务里。
  // 返回只被这段对话引用过的上传文件引用（upload:...），由调用方尽力删除文件。
  deleteConversation(conversationId) {
    return this.transaction(() => {
      if (!this.conversation(conversationId)) return { deleted: false, conversationId, detachedBranches: [], uploadRefs: [] };
      const refs = new Set();
      for (const row of this.sql('SELECT content_json FROM messages WHERE conversation_id=?').all(conversationId)) for (const block of parse(row.content_json) || []) {
        if (block?.type === 'attachment' && typeof block.ref === 'string' && block.ref.startsWith('upload:')) refs.add(block.ref);
        // 给模型看的小图（modelRef）和原图一起清理。
        if (block?.type === 'attachment' && typeof block.modelRef === 'string' && block.modelRef.startsWith('upload:')) refs.add(block.modelRef);
        if (block?.type === 'tool_call') for (const ref of block.data?.refs || []) if (typeof ref === 'string' && ref.startsWith('upload:')) refs.add(ref);
      }
      const branches = this.sql('SELECT id FROM conversations WHERE source_conversation_id=?').all(conversationId).map(row => row.id);
      this.sql('UPDATE messages SET source_message_id=NULL WHERE source_message_id IN (SELECT id FROM messages WHERE conversation_id=?)').run(conversationId);
      this.sql('UPDATE conversations SET source_conversation_id=NULL,branch_message_id=NULL WHERE source_conversation_id=?').run(conversationId);
      this.sql('DELETE FROM messages WHERE conversation_id=?').run(conversationId);
      this.sql('DELETE FROM runs WHERE conversation_id=?').run(conversationId);
      this.sql('DELETE FROM backend_sessions WHERE conversation_id=?').run(conversationId);
      this.sql('DELETE FROM conversation_versions WHERE conversation_id=?').run(conversationId);
      this.sql('DELETE FROM conversations WHERE id=?').run(conversationId);
      this.sql('UPDATE app_revision SET revision=revision+1 WHERE id=1').run();
      for (const branchId of branches) this.version(branchId);
      const uploadRefs = [...refs].filter(ref => !this.sql("SELECT 1 FROM messages WHERE content_json LIKE ? ESCAPE '\\' LIMIT 1").get('%' + escapeLike(ref) + '%'));
      return { deleted: true, conversationId, detachedBranches: branches, uploadRefs };
    });
  }
  // 搜索标题和消息正文。查询词作为绑定参数传入，通配符已转义；最多 50 段对话，按最近更新排序。
  searchConversations(query, { limit = 50 } = {}) {
    limit = Math.min(50, Math.max(1, Math.floor(Number(limit) || 50)));
    const pattern = '%' + escapeLike(query) + '%';
    const rows = this.sql("SELECT c.*,(c.title LIKE ?1 ESCAPE '\\') AS title_hit,EXISTS(SELECT 1 FROM messages m WHERE m.conversation_id=c.id AND m.text LIKE ?1 ESCAPE '\\') AS message_hit FROM conversations c WHERE c.title LIKE ?1 ESCAPE '\\' OR EXISTS(SELECT 1 FROM messages m WHERE m.conversation_id=c.id AND m.text LIKE ?1 ESCAPE '\\') ORDER BY c.updated_at DESC,c.id DESC LIMIT ?2").all(pattern, limit + 1);
    const hit = this.sql("SELECT id,role,text FROM messages WHERE conversation_id=?1 AND text LIKE ?2 ESCAPE '\\' ORDER BY seq DESC LIMIT 1");
    const sessions = rows.slice(0, limit).map(row => {
      const message = row.message_hit ? hit.get(row.id, pattern) : null;
      return { ...this.rowConversation(row), match: row.title_hit && message ? 'both' : message ? 'message' : 'title', snippet: message ? snippetOf(message.text, query) : '', snippetRole: message?.role ?? null, messageId: message?.id ?? null };
    });
    return { query, sessions, truncated: rows.length > limit, nextCursor: null };
  }
  close() { this.db.close(); }
}

// 搜索片段：命中处前面留 10 个字、后面留 50 个字，空白压成一个空格；SQLite 的 LIKE 只对 ASCII 字母不分大小写，这里同样处理。
function snippetOf(text, query, before = 10, after = 50) {
  const fold = value => value.replace(/[A-Z]/g, letter => letter.toLowerCase());
  const flat = String(text || '').replace(/\s+/g, ' ').trim(), at = fold(flat).indexOf(fold(String(query)));
  if (at < 0) return Array.from(flat).slice(0, before + after).join('');
  const head = Array.from(flat.slice(0, at)), tail = Array.from(flat.slice(at + query.length));
  return (head.length > before ? '…' : '') + head.slice(-before).join('') + flat.slice(at, at + query.length) + tail.slice(0, after).join('') + (tail.length > after ? '…' : '');
}

// 工具调用块：只保留可展示的文字，长度有上限；密钥经过 redact。
const TOOL_STATUS = new Set(['running', 'done', 'error']);
function clip(value, max, redact) { const text = typeof value === 'string' ? value : value == null ? '' : String(value); return redact(text).slice(0, max); }
function stripEmpty(data) { const out = {}; for (const [key, value] of Object.entries(data || {})) if (value !== undefined && value !== '' && !(Array.isArray(value) && !value.length)) out[key] = value; return out; }
function normalizeToolCall(value, redact) {
  if (!value || typeof value !== 'object') return null;
  const id = clip(value.id, 128, redact), name = clip(value.name, 80, redact);
  if (!id || !name) return null;
  const data = { id, name, status: TOOL_STATUS.has(value.status) ? value.status : 'running' };
  const label = clip(value.label, 80, redact); if (label) data.label = label;
  const args = clip(value.args, 2048, redact); if (args) data.args = args;
  const progress = clip(value.progress, 2048, redact); if (progress) data.progress = progress;
  const result = clip(value.result, 8192, redact); if (result) data.result = result;
  const error = clip(value.error, 512, redact); if (error) data.error = error;
  const refs = Array.isArray(value.refs) ? value.refs.filter(ref => typeof ref === 'string' && ref && ref.length <= 512 && !/^(data|javascript):/i.test(ref)).map(ref => redact(ref)).slice(0, 8) : [];
  if (refs.length) data.refs = refs;
  if (Number.isSafeInteger(value.startedAt)) data.startedAt = value.startedAt;
  if (Number.isSafeInteger(value.endedAt)) data.endedAt = value.endedAt;
  return data;
}
// 画画工具的参数（记下的是 JSON 文字，最多 2048 字，可能被截断）：画面描述 prompt 和画幅 shape。截断了读不成 JSON 时，从文字里认出 prompt 的开头。
function drawingArgs(text) {
  const raw = typeof text === 'string' ? text : '';
  try { const value = JSON.parse(raw); return { prompt: typeof value?.prompt === 'string' ? value.prompt : '', shape: ['square', 'portrait', 'landscape'].includes(value?.shape) ? value.shape : '' }; } catch {}
  const found = /"prompt"\s*:\s*"((?:[^"\\]|\\.)*)/.exec(raw)?.[1] || '';
  let prompt = found; try { prompt = JSON.parse(`"${found.replace(/\\(u[0-9a-fA-F]{0,3})?$/, '')}"`); } catch {}
  return { prompt, shape: '' };
}
// 工具调用、压缩标记、记忆改动、开场问候和到点提醒的标记只由应用写入，重写正文（检查点、结束、对账）时保留。
function keepToolCalls(blocks, row) {
  if (!row) return;
  const prior = parse(row.content_json) || [];
  for (const type of ['tool_call', 'compaction', 'memory', 'greeting', 'reminder']) if (!blocks.some(block => block.type === type)) for (const block of prior) if (block.type === type) blocks.push(block);
  // 思考过程：应用实时写入的块带起止时间和开关标记，优先保留；应用库里没有时才用原生记录里的文字。
  const thought = prior.find(block => block.type === 'thinking');
  if (thought) { for (let index = blocks.length - 1; index >= 0; index--) if (blocks[index].type === 'thinking') blocks.splice(index, 1); blocks.push(!thought.text && thought.enabled ? { ...thought } : thought); }
}
// 记忆改动：最多 20 项，每项的内容最多 200 字并隐去密钥；id 和分类只收简单的字母数字。
const MEMORY_OPS = new Set(['add', 'update', 'delete']);
// 一次修改之前的样子：内容、分类和近况安排的日子。
const normalizeBefore = (before, redact) => ({ content: Array.from(redact(before.content)).slice(0, 200).join(''), ...(typeof before.category === 'string' && /^[a-z]{1,20}$/.test(before.category) ? { category: before.category } : {}), ...Object.fromEntries(['when', 'followUpOn'].filter(key => typeof before[key] === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(before[key])).map(key => [key, before[key]])) });
function normalizeMemoryNote(value, redact) {
  const changes = (Array.isArray(value?.changes) ? value.changes : []).filter(change => change && MEMORY_OPS.has(change.op) && typeof change.content === 'string' && change.content.trim()).slice(0, 20)
    .map(change => ({ op: change.op, ...(typeof change.id === 'string' && /^[a-z0-9]{1,40}$/i.test(change.id) ? { id: change.id } : {}), content: Array.from(redact(change.content)).slice(0, 200).join(''), ...(typeof change.category === 'string' && /^[a-z]{1,20}$/.test(change.category) ? { category: change.category } : {}), ...(change.op === 'update' && typeof change.before?.content === 'string' && change.before.content.trim() ? { before: normalizeBefore(change.before, redact) } : {}) }));
  return changes.length ? { type: 'memory', changes, at: Number.isSafeInteger(value.at) && value.at > 0 ? value.at : Date.now() } : null;
}
const THINKING_CHARS = 20000;
function normalizeThinking(value, redact) {
  if (!value || typeof value !== 'object') return null;
  const text = redact(String(value.text ?? '')).slice(0, THINKING_CHARS), data = { type: 'thinking', text };
  if (value.enabled === true) data.enabled = true;
  if (Number.isSafeInteger(value.startedAt) && value.startedAt > 0) data.startedAt = value.startedAt;
  if (Number.isSafeInteger(value.endedAt) && value.endedAt > 0) data.endedAt = value.endedAt;
  return text || data.enabled ? data : null;
}
function normalizeCompaction(value) {
  if (!value || typeof value !== 'object') return null;
  const entryId = typeof value.entryId === 'string' && /^[-a-zA-Z0-9_:.]{1,128}$/.test(value.entryId) ? value.entryId : undefined;
  const reason = ['threshold', 'overflow', 'manual'].includes(value.reason) ? value.reason : 'auto';
  const data = { type: 'compaction', reason };
  if (entryId) data.entryId = entryId;
  if (Number.isSafeInteger(value.tokensBefore) && value.tokensBefore >= 0) data.tokensBefore = value.tokensBefore;
  const at = typeof value.at === 'string' ? Date.parse(value.at) : value.at;
  if (Number.isSafeInteger(at) && at > 0) data.at = at;
  return data;
}
