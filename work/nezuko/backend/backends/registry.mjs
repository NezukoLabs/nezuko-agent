export class BackendUnavailable extends Error {
  constructor(message='此执行后端当前不可用，仍可阅读已保存的历史。'){super(message);this.status=503;this.code='BACKEND_UNAVAILABLE';}
}

/**
 * Backend adapter contract (v1):
 * descriptor {id,label,version,available,capabilities:{text,summary,attachments,webSearch?}}
 * listNativeSessions() -> native descriptors (no API credentials required)
 * createSession({nativeSessionId,title,seedMessages}) -> {bindings?}
 * openSession({nativeSessionId,config}) -> void; no opaque object leaves adapter
 * run({nativeSessionId,runId,message,config,signal,onEvent,searchEnabled}) -> normalized result
 * searchEnabled is immutable for a run. A capable adapter emits search events
 * {type:'search',search:<application search DTO>} and includes searches in durable
 * reconciliation snapshots. Credentials never belong in that DTO.
 * cancel({nativeSessionId,runId}) cancels only the expected native operation;
 * callers await their run promise for durable settlement. Never dispose on detach.
 * readSnapshot({nativeSessionId,afterSeq?}) reads durable reconciliation records.
 * Optional watchSession({nativeSessionId,config,onSnapshot}) -> display watch:
 * {snapshot,unsubscribe(),resnapshot()}. Snapshots are ephemeral normalized
 * {backendId,nativeSessionId,nativeRunId,isRunning,operationStatus,streamingText,
 * startedAt,endedAt,error,messages:[{sourceEntryId,role,content,status}]}.
 * The initial snapshot and subsequent updates share a consistent event boundary.
 * Unsubscribe releases display events only, never cancels or closes execution.
 * Pi uses its public watch/reducer; adapters without watch retain delta events.
 * recoverSession({nativeSessionId}) uses backend's native recovery without model calls
 * probeSession({nativeSessionId}), closeSession({nativeSessionId}), close()
 * Optional renameSession({nativeSessionId,title}) -> {title}: stores the title where
 * readSnapshot reads snapshot.title from; without it a rename is kept only by the app.
 * Optional deleteSession({nativeSessionId}) -> {deleted}: closes and permanently removes
 * the native session and forgets cached state; an already missing session resolves with
 * deleted:false; any other failure throws and leaves the session usable. Without it the
 * application refuses to delete conversations of this backend.
 * run() also receives systemContext: text the application appends to the system prompt for this run
 * (the local date and time, and the long-term memory when it is on). An adapter adds it after its own
 * system prompt, keeps the system role, and leaves it out of summary requests.
 * run() also receives persona: 'human' or 'demon', the state of Nezuko that config.env (PERSONA) chose when
 * the message was sent. The adapter builds its system prompt for it (persona.mjs); summaries stay neutral.
 * With config.chatSplit (CHAT_SPLIT, on unless off) that prompt also asks her to chat in one to three short
 * paragraphs, which the page shows as separate bubbles.
 * run() also receives toolContext: an object handed to the tools of this run (the conversation id and, while
 * config.reminders is on, the reminder service of reminders.mjs). Tools with a `feature` property are offered to
 * the model only while config[feature] is not false; the four reminder tools have feature 'reminders'.
 * Optional appendMessage({nativeSessionId,role,text,createdAt}) -> {sourceEntryId,sourceSeq}: adds one message at the
 * end of an idle native session (her line when a reminder is due), so the model sees it in the next turn. Without it
 * a due reminder starts a new conversation instead.
 * Optional complete({config,systemPrompt,prompt,maxTokens,signal}) -> {text,truncated}: a one-off text
 * request through the same provider, without opening a session or writing native records. The application
 * uses it to update the long-term memory after a turn, and to write the opening greeting of a new conversation
 * (greeting.mjs); without it the memory is only managed by hand and there is no greeting.
 * The opening greeting reaches the backend as the only seed message of createSession() when the first message
 * of a new conversation is sent: an assistant message that must be in the model context before that message.
 * Events: started(nativeRunId), text_delta(text), message_committed(sourceEntryId),
 * completed/stopped/failed. Service commits app history before browser 'done'.
 */
export class BackendRegistry {
  constructor(adapters=[]){this.adapters=new Map();for(const adapter of adapters)this.register(adapter);}
  register(adapter){
    const required=['listNativeSessions','createSession','openSession','run','cancel','readSnapshot','recoverSession','probeSession','closeSession','close'];
    if(!adapter?.descriptor?.id||required.some(name=>typeof adapter[name]!=='function'))throw new TypeError('Invalid backend adapter');
    if(this.adapters.has(adapter.descriptor.id))throw new Error('Duplicate backend id');
    this.adapters.set(adapter.descriptor.id,adapter);return this;
  }
  get(id){const backend=this.adapters.get(id);if(!backend||!backend.descriptor.available)throw new BackendUnavailable();return backend;}
  list(){return [...this.adapters.values()].map(adapter=>({...adapter.descriptor}));}
  async close(){await Promise.allSettled([...this.adapters.values()].map(adapter=>adapter.close()));}
}
