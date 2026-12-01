/** Idempotent projection through adapter public APIs. It never reads config.env,
 * invokes models, drives recovery, or writes backend-private database tables. */
export async function importNativeHistory({store,registry,backendId='pi'}){
  const backend=registry.get(backendId),report={backendId,sessions:0,conversationsAdded:0,messagesAdded:0,failures:0};
  const native=await backend.listNativeSessions();
  for(const descriptor of native){
    const prior=store.findNative(backendId,descriptor.nativeSessionId);
    try{
      const snapshot=await backend.readSnapshot({nativeSessionId:descriptor.nativeSessionId});
      const result=store.reconcile(snapshot);report.sessions++;report.messagesAdded+=result.imported;if(!prior)report.conversationsAdded++;
    }catch{report.failures++;if(prior)store.markMappingSyncError(prior.id,'原生历史暂时无法同步；已保存的应用历史仍可阅读。');}
    finally{await backend.closeSession({nativeSessionId:descriptor.nativeSessionId}).catch(()=>{});}
  }
  return report;
}
