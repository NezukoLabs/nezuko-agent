import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
const source=readFileSync(new URL('../../dist/search-ui.js',import.meta.url),'utf8');
function fixture(markdownRenderer){
  class Node{
    constructor(tag){this.tagName=tag;this.children=[];this.dataset={};this._text='';this.className='';this.attributes={};}
    set textContent(text){this._text=String(text);this.children=[];}get textContent(){return this._text+this.children.map(node=>node.textContent).join('');}
    append(...children){for(const child of children){child.parent=this;this.children.push(child);}}replaceChildren(...children){this.children=[];this._text='';this.append(...children);}
    setAttribute(key,value){this.attributes[key]=value;}remove(){if(this.parent)this.parent.children=this.parent.children.filter(node=>node!==this);}
    querySelector(selector){const match=node=>selector.startsWith('.')?node.className.split(' ').includes(selector.slice(1)):node.tagName===selector;const visit=node=>{for(const child of node.children){if(match(child))return child;const found=visit(child);if(found)return found;}};return visit(this);}
  }
  const document={createElement:tag=>new Node(tag),createTextNode:text=>{const node=new Node('#text');node.textContent=text;return node;}};const window={NezukoMarkdownUI:markdownRenderer};vm.runInNewContext(source,{document,window,URL});const container=new Node('article'),body=new Node('div');container.append(body);const walk=node=>[node,...node.children.flatMap(walk)];return {container,body,render:message=>window.NezukoSearchUI.render(body,container,message),walk};
}
test('user messages stay literal when the shared Markdown renderer is available',()=>{
  let called=0;const f=fixture({render(){called++;}});
  f.render({role:'user',content:'**我输入的原样文字** [链接](javascript:alert(1))'});
  assert.equal(called,0);assert.equal(f.body.textContent,'**我输入的原样文字** [链接](javascript:alert(1))');
  assert.equal(f.walk(f.body).filter(node=>node.tagName==='a').length,0);
});
test('search UI renders only allowlisted citations and keeps hostile model/source text inert',()=>{
  const f=fixture(),search={enabled:true,occurred:true,status:'completed',requests:1,calls:[{queries:['<script>query</script>']}],sources:[{id:'one',url:'https://example.com/source',title:'<img src=x onerror=evil()>',domain:'example.com'},{id:'bad',url:'javascript:evil()',title:'bad'}],citations:[{sourceId:'one',start:0,end:3},{sourceId:'bad',start:0,end:1},{sourceId:'made-up',start:0,end:1}]};
  f.render({role:'assistant',content:'资料。<script>evil()</script> https://fake.example/',search});const nodes=f.walk(f.container),links=nodes.filter(node=>node.tagName==='a');
  assert.equal(links.length,2);assert(links.every(link=>link.href==='https://example.com/source'&&link.rel==='noopener noreferrer'));assert(!nodes.some(node=>['script','img','iframe'].includes(node.tagName)));assert(f.body.textContent.includes('<script>evil()</script>'));assert(f.container.textContent.includes('不代表已阅读全文'));assert(!links.some(link=>link.href.includes('fake.example')));
  const panel=f.container.querySelector('.web-search-panel');panel.open=true;f.render({role:'assistant',content:'资料。<script>evil()</script> https://fake.example/',search});assert.equal(panel.open,true);
});
test('armed but unused search shows no fabricated activity, while an actual failed request is visible',()=>{
  const f=fixture();f.render({role:'assistant',content:'你好',search:{enabled:true,occurred:false,status:'not_used',requests:1,sources:[],citations:[]}});assert(!f.container.querySelector('.web-search-panel'));
  f.render({role:'assistant',content:'',search:{enabled:true,occurred:false,status:'failed',requests:1,error:'模型不支持',sources:[]}});assert(f.container.textContent.includes('联网请求失败'));assert(f.container.textContent.includes('模型不支持'));
  f.render({role:'assistant',content:'',search:{enabled:true,occurred:true,status:'failed',requests:1,error:'检索未完成',sources:[]}});assert(f.container.textContent.includes('搜索失败'));assert(f.container.textContent.includes('检索未完成'));
  f.render({role:'assistant',content:'',search:{enabled:true,occurred:true,status:'failed',requests:1,calls:[{status:'completed'}],error:'回答断流',sources:[]}});assert(f.container.textContent.includes('检索已完成，本轮未完成'));
});
test('sources survive an incomplete answer and old failure records do not claim the search itself failed',()=>{
  const f=fixture(),source={id:'actual',url:'https://example.com/real',title:'真实来源',domain:'example.com'};
  const message={role:'assistant',content:'部分回答',search:{enabled:true,occurred:true,status:'answering',requests:1,calls:[{status:'completed',queries:['测试词']}],sources:[source],citations:[{sourceId:'actual',start:0,end:4}]}};
  f.render(message);assert(f.container.textContent.includes('正在生成回答'));assert.equal(f.walk(f.body).filter(node=>node.tagName==='a').length,1);
  const panel=f.container.querySelector('.web-search-panel');panel.open=true;
  message.search.status='answer_incomplete';message.search.error='本轮请求超时，已保留部分来源';f.render(message);
  assert.equal(panel.open,true);assert.equal(panel.dataset.status,'answer_incomplete');assert(f.container.textContent.includes('已取得来源，回答未完成 · 1 个来源'));
  assert(f.container.textContent.includes('本轮请求超时'));assert(f.container.textContent.includes('部分回答'));
  assert.equal(f.walk(f.container).filter(node=>node.tagName==='a').length,2);
  message.search.status='failed';f.render(message);assert(f.container.textContent.includes('已取得部分来源，本轮未完成'));
  assert(!f.container.textContent.includes('搜索失败'));
});
test('status uses only observed events and keeps valid citations after terminal updates',()=>{
  const f=fixture(),source={id:'one',url:'https://example.com/a',title:'旧标题',domain:'example.com'};
  const message={role:'assistant',content:'回答',search:{enabled:true,occurred:true,status:'searching',requests:1,calls:[{status:'in_progress'}],sources:[],citations:[]}};
  f.render(message);assert(f.container.textContent.includes('正在搜索'));
  message.search.calls=[{status:'completed'}];message.search.sources=[source];f.render(message);
  assert(f.container.textContent.includes('已获取来源，等待回答'));
  assert(!f.container.textContent.includes('正在生成回答'));
  message.search.status='answering';message.search.citations=[{sourceId:'one',start:0,end:2}];f.render(message);
  assert(f.container.textContent.includes('正在生成回答'));assert.equal(f.walk(f.body).filter(node=>node.tagName==='a').length,1);
  message.search.status='completed';message.search.sources=[{...source,title:'最终标题'}];f.render(message);
  assert(f.container.textContent.includes('回答已完成'));assert.equal(f.walk(f.body).filter(node=>node.tagName==='a').length,1);
  assert.equal(f.walk(f.body).find(node=>node.tagName==='a').title,'最终标题 · example.com');
  message.search.status='stopped';f.render(message);assert(f.container.textContent.includes('已停止 · 1 个来源'));
});
