'use strict';
(() => {
  const globe='<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c-5 5-5 13 0 18M12 3c5 5 5 13 0 18"/></svg>';
  const textNode=text=>document.createTextNode(String(text));
  function link(source,number){
    const a=document.createElement('a');a.href=source.url;a.target='_blank';a.rel='noopener noreferrer';a.className='web-citation';a.textContent=`[${number}]`;a.title=`${source.title} · ${source.domain}`;a.setAttribute('aria-label',`来源 ${number}：${source.title}`);return a;
  }
  function safeSources(search){
    const rows=[];for(const source of search?.sources||[]){try{const url=new URL(source.url);if(!['http:','https:'].includes(url.protocol)||url.username||url.password||rows.some(s=>s.id===source.id))continue;rows.push({...source,url:url.href,domain:url.hostname});}catch{}}return rows;
  }
  function statusLabel(search,sourceCount){
    switch(search.status){
      case 'searching':
        if((search.calls||[]).some(call=>call.status==='completed'))return sourceCount?'已获取来源，等待回答':'检索已完成，等待回答';
        return '正在搜索';
      case 'answering':return '正在生成回答';
      case 'completed':return '回答已完成';
      case 'answer_incomplete':return sourceCount?'已取得来源，回答未完成':'本轮回答未完成';
      case 'failed':
        if(sourceCount)return '已取得部分来源，本轮未完成';
        if(search.calls?.length&&search.calls.every(call=>call.status==='completed'))return '检索已完成，本轮未完成';
        return search.occurred?'搜索失败':'联网请求失败';
      case 'stopped':return '已停止';
      case 'interrupted':return '本轮中断';
      default:return '检索活动';
    }
  }
  function render(body,container,message){
    const search=message.role==='assistant'?message.search:null,text=String(message.content||''),sources=safeSources(search),byId=new Map(sources.map((s,i)=>[s.id,{source:s,number:i+1}]));
    const citations=(search?.citations||[]).filter(c=>byId.has(c.sourceId));
    if(message.role==='assistant'&&window.NezukoMarkdownUI?.render){
      // Citation offsets belong to the raw Markdown. The shared renderer maps
      // them into the Markdown AST before sanitizing, then renders both themes.
      window.NezukoMarkdownUI.render(body,text,{sources,citations},message.status);
    }else{
      const key=JSON.stringify([text,citations,sources.map(s=>[s.id,s.url,s.title])]);
      if(body.dataset.webKey!==key){
        body.dataset.webKey=key;body.classList?.remove('markdown-body');body.replaceChildren();const offsets=new Map();
        for(const c of citations)if(Number.isInteger(c.end)&&Number.isInteger(c.start)&&c.start>=0&&c.end>=c.start&&c.end<=text.length&&!(c.end>0&&/[\uD800-\uDBFF]/.test(text[c.end-1])&&/[\uDC00-\uDFFF]/.test(text[c.end]||''))){const ids=offsets.get(c.end)||new Set();ids.add(c.sourceId);offsets.set(c.end,ids);}
        let start=0;for(const [end,ids] of [...offsets].sort((a,b)=>a[0]-b[0])){body.append(textNode(text.slice(start,end)));for(const id of ids){const item=byId.get(id);body.append(link(item.source,item.number));}start=end;}body.append(textNode(text.slice(start)));
      }
    }
    let panel=container.querySelector('.web-search-panel');
    const visible=search?.enabled&&(search.occurred||search.requests>0&&['failed','answer_incomplete','stopped','interrupted'].includes(search.status));
    if(!visible){panel?.remove();return;}
    if(!panel){panel=document.createElement('details');panel.className='web-search-panel';const summary=document.createElement('summary');const detail=document.createElement('div');detail.className='web-search-detail';panel.append(summary,detail);container.append(panel);}
    const infoKey=JSON.stringify(search);if(panel.dataset.key===infoKey)return;panel.dataset.key=infoKey;
    panel.dataset.status=search.status;
    panel.querySelector('summary').textContent=`联网搜索 · ${statusLabel(search,sources.length)}${sources.length?' · '+sources.length+' 个来源':''}`;
    const detail=panel.querySelector('.web-search-detail');detail.replaceChildren();
    const queries=[...new Set((search.calls||[]).flatMap(call=>call.queries||[]))];
    if(queries.length){const p=document.createElement('p');p.className='web-search-queries';p.textContent='查询词：'+queries.join('；');detail.append(p);}
    if(search.error){const error=document.createElement('p');error.className='web-search-error';error.textContent=search.error;detail.append(error);}
    if(sources.length){
      const label=document.createElement('p');label.className='web-search-label';label.textContent=`已获取 ${sources.length} 个来源 · 检索摘要，不代表已阅读全文`;detail.append(label);
      const list=document.createElement('ol');list.className='web-sources';
      sources.forEach((source,index)=>{const item=document.createElement('li');const a=link(source,index+1);a.className='web-source-link';a.textContent=source.title||source.domain;const url=document.createElement('span');url.className='web-source-url';url.textContent=source.domain+' · '+source.url;item.append(a,url);list.append(item);});detail.append(list);
      const note=document.createElement('p');note.className='web-search-note';note.textContent=citations.length?'引用已关联到本轮实际来源；关联有效不代表所有事实已核实。':'接口未提供可定位的引用；以下为本轮实际返回的来源。';detail.append(note);
    }else if(search.occurred){const note=document.createElement('p');note.className='web-search-note';note.textContent='接口确认了搜索活动，但尚未提供可展示的来源。';detail.append(note);}
  }
  window.NezukoSearchUI=Object.freeze({globe,render});
})();
