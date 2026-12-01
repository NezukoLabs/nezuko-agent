// Test-only adapter. This file is never registered or copied into desktop builds.
export class FakeBackend {
  descriptor={id:'test-python',label:'Test Python adapter',version:'test',available:true,capabilities:{text:true,summary:true,attachments:['image/*']}};
  constructor(){this.sessions=new Map();this.runCalls=0;}
  async listNativeSessions(){return [...this.sessions.keys()].map(nativeSessionId=>({nativeSessionId}));}
  async createSession({nativeSessionId,title,seedMessages=[]}){
    let session=this.sessions.get(nativeSessionId);if(!session){session={nativeSessionId,title,createdAt:Date.now(),updatedAt:Date.now(),entries:[],runs:[]};this.sessions.set(nativeSessionId,session);}
    const bindings=[];
    for(const message of seedMessages){const sourceEntryId='seed_'+message.id;let entry=session.entries.find(row=>row.sourceEntryId===sourceEntryId);if(!entry){entry={sourceEntryId,sourceSeq:session.entries.length+1,role:message.role,content:message.structuredContent,status:'done',model:'fake',createdAt:Date.now()};session.entries.push(entry);}bindings.push({messageId:message.id,sourceEntryId,sourceSeq:entry.sourceSeq});}
    return {nativeSessionId,bindings};
  }
  async openSession({nativeSessionId}){if(!this.sessions.has(nativeSessionId))throw new Error('Missing fake session');}
  async run({nativeSessionId,runId,message,onEvent}){
    const session=this.sessions.get(nativeSessionId);this.runCalls++;const nativeRunId='native_'+runId;onEvent?.({type:'started',nativeRunId});
    const user={sourceEntryId:'user_'+runId,sourceSeq:session.entries.length+1,nativeRunId,role:'user',content:[{type:'text',text:message}],status:'done',model:'fake',createdAt:Date.now()};session.entries.push(user);
    onEvent?.({type:'text_delta',text:'test reply'});const assistant={...user,sourceEntryId:'assistant_'+runId,sourceSeq:session.entries.length+1,role:'assistant',content:[{type:'text',text:'test reply'}]};session.entries.push(assistant);session.updatedAt=Date.now();session.runs.push({nativeRunId,status:'done',startedAt:user.createdAt,endedAt:session.updatedAt,userSourceEntryIds:[user.sourceEntryId],assistantSourceEntryId:assistant.sourceEntryId});return {text:'test reply',status:'done',nativeRunId};
  }
  async readSnapshot({nativeSessionId,afterSeq=0}){const s=this.sessions.get(nativeSessionId);if(!s)throw new Error('Missing fake session');return {...s,backendId:this.descriptor.id,backendVersion:'test',model:'fake',entries:s.entries.filter(e=>e.sourceSeq>afterSeq&&!e.abandoned),checkpointRef:{tipId:s.entries.at(-1)?.sourceEntryId},watermark:{entrySeq:s.entries.length}};}
  async recoverSession(){} async cancel(){} async closeSession(){} async close(){}
  async navigateBefore({nativeSessionId,entryId}){const session=this.sessions.get(nativeSessionId);if(!session)throw new Error('Missing fake session');const at=session.entries.findIndex(row=>row.sourceEntryId===entryId);if(at<0)return {moved:false};for(const row of session.entries.slice(at))row.abandoned=true;return {moved:true};}
  async renameSession({nativeSessionId,title}){const session=this.sessions.get(nativeSessionId);if(!session)throw new Error('Missing fake session');session.title=title;return {title};}
  async deleteSession({nativeSessionId}){return {deleted:this.sessions.delete(nativeSessionId)};}
  async probeSession({nativeSessionId}){return {available:this.sessions.has(nativeSessionId)};}
}
