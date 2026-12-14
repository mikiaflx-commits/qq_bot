import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {setImmediate} from 'node:timers/promises';

const modelDefaults={
  aiModels:[
    {id:'gpt-6-luna',name:'GPT-6 Luna'},
    {id:'gpt-6.2-sol',name:'GPT-6.2 Sol'},
    {id:'gpt-6.1-terra',name:'GPT-6.1 Terra'},
    {id:'gpt-6.3-astra',name:'GPT-6.3 Astra'},
    {id:'gpt-5.4-mini',name:'GPT-5.4 mini'},
    {id:'gpt-5.4-nano',name:'GPT-5.4 nano'}
  ],
  summaryModel:'gpt-6-luna',chatModel:'gpt-6.2-sol',
  defaultSummaryModel:'gpt-6-luna',defaultChatModel:'gpt-6.2-sol'
};

function page(){
  function node(tag='') {
    const children=[];
    let text='';
    return {tag,children,value:'',hidden:false,checked:false,disabled:false,dataset:{},classList:{toggle(){}},
      setAttribute(){},focus(){},showModal(){this.open=true;},close(){this.open=false;this.onclose?.();},reset(){},append(...parts){children.push(...parts);},
      get textContent(){return text+children.map(c=>c.textContent).join('');},
      set textContent(value){children.length=0;text=value;},
      querySelectorAll(selector){return children.flatMap(c=>[...(c.tag===selector?[c]:[]),...c.querySelectorAll(selector)]);}
    };
  }
  const html=readFileSync(new URL('./web/index.html',import.meta.url),'utf8');
  const nodes=new Map();
  for(const [,id] of html.matchAll(/\bid="([^"]+)"/g)){
    assert.ok(!nodes.has(id));
    nodes.set(id,node());
  }
  const el=id=>{assert.ok(nodes.has(id),'missing #'+id);return nodes.get(id);};
  el('ai').reset=()=>{el('apiKey').value='';};
  const document={getElementById:el,createElement:node,addEventListener(){},querySelectorAll:()=>[]};
  return {el,document};
}

test('管理台绑定提示、显示收录及修改时间、记录筛选、选择确认、刷新和退出后清除正文',async()=>{
  const {el,document}=page();
  const state={...modelDefaults,configured:true,appId:'123456',archiveApps:['123456'],groups:['课业'],binding:'绑定 TEST',
    phase:'online',revision:1,aiStatus:'',changed:1,erased:0};
  let accept=false;
  const rows=['活动地点改到东门','请带资料'].map((text,i)=>({id:'id'+i,text,group:'课业',stamp:'2026-12-14 20:00:00',at:1}));
  rows[0].editedStamp='2026-12-15 09:01:02';
  const calls=[];
  let records=rows.slice();
  async function fetch(path,options){
    const body=options.body && JSON.parse(options.body);
    calls.push({path,body});
    if(path==='/api/archive'){
      const items=records.filter(item=>!body.query || item.text.includes(body.query));
      return Response.json({...state,page:1,total:items.length,count:records.length,pageSize:25,items});
    }
    if(path==='/api/remove'){
      records=records.filter(r=>!body.ids.includes(r.id));
      state.changed++;state.erased++;
      return Response.json({...state,removed:body.ids.length});
    }
    return Response.json(state);
  }
  runInNewContext(readFileSync(new URL('./web/ui.js',import.meta.url),'utf8'),{
    document,fetch,AbortSignal,window:{addEventListener(){}},setInterval(){},confirm:()=>accept
  });
  await setImmediate();
  assert.equal(el('copy').disabled,true);
  assert.doesNotMatch(el('code').textContent,/TEST/);
  el('acceptBinding').checked=true;el('acceptBinding').onchange();
  assert.equal(el('code').textContent,'绑定 TEST');
  await el('showRecords').onclick();
  assert.equal(el('classifyRecords').hidden,true);
  const times=el('items').querySelectorAll('time');
  assert.deepEqual(times.map(t=>t.textContent),['收录 2026-12-14 20:00:00','修改 2026-12-15 09:01:02','收录 2026-12-14 20:00:00']);
  assert.equal(times[1].dateTime,'2026-12-15T09:01:02+08:00');
  assert.match(el('items').textContent,/请带资料/);
  el('keyword').value='东门';
  await el('filters').onsubmit({preventDefault(){}});
  assert.doesNotMatch(el('items').textContent,/请带资料/);
  el('choosePage').checked=true;el('choosePage').onchange();
  await el('removeRecords').onclick();
  assert.equal(records.length,2);
  accept=true;
  await el('removeRecords').onclick();
  assert.deepEqual(calls.find(c=>c.path==='/api/remove').body.ids,['id0']);
  assert.equal(records.length,1);
  await el('clearFilters').onclick();
  assert.match(el('items').textContent,/请带资料/);
  assert.doesNotMatch(el('items').textContent,/东门|修改 2026/);
  await el('exit').onclick();
  assert.equal(el('items').textContent,'');
});

test('登录和退出的同源 POST 显式覆盖 no-referrer，保留对跨站及重定向的限制',async()=>{
  const {el,document}=page();
  const calls=[];
  const status={...modelDefaults,configured:false,enabled:false,appId:'',groups:[],phase:'new',
    binding:'',revision:0,aiEnabled:false,aiReady:false,aiStatus:''};
  async function fetch(path,options) {
    calls.push({path,options});
    if(path==='/api/status')return Response.json({error:'请重新登录。'},{status:401});
    return Response.json(path==='/api/login'?status:{});
  }
  runInNewContext(readFileSync(new URL('./web/ui.js',import.meta.url),'utf8'),{
    document,fetch,AbortSignal,window:{addEventListener(){}},setInterval(){}
  });
  await setImmediate();
  assert.equal(el('access').hidden,false);
  assert.equal(el('panel').hidden,true);
  assert.equal(el('loginError').textContent,'');
  assert.equal(el('pass').disabled,false);
  el('pass').value='local-test-only';
  await el('signin').onsubmit({preventDefault(){}});
  assert.equal(el('panel').hidden,false);
  assert.equal(el('pass').value,'');
  const fields=['secret','apiKey','old','fresh','repeat','retirePassword','keyword'];
  for(const id of fields)el(id).value='local-draft';
  await el('exit').onclick();
  assert.equal(el('access').hidden,false);
  assert.equal(el('panel').hidden,true);
  assert.equal(el('loginError').textContent,'');
  for(const id of fields)assert.equal(el(id).value,'');
  assert.deepEqual(JSON.parse(calls.at(-2).options.body),{password:'local-test-only'});
  assert.deepEqual(JSON.parse(calls.at(-1).options.body),{});
  assert.deepEqual(calls.map(c=>c.path),['/api/status','/api/login','/api/logout']);
  assert.equal(calls[0].options.referrerPolicy,undefined);
  for(const {options} of calls.slice(1)){
    assert.equal(options.method,'POST');
    assert.equal(options.mode,'same-origin');
    assert.equal(options.referrerPolicy,'same-origin');
    assert.equal(options.redirect,'error');
    assert.equal(options.headers['Content-Type'],'application/json');
    assert.equal(options.headers.Origin,undefined);
  }
});

test('会话过期时清空敏感输入并返回密码登录页，密码错误或来源无效时可继续重试',async()=>{
  const {el,document}=page();
  const status={...modelDefaults,configured:true,enabled:true,appId:'123456',groups:['课程'],phase:'online',
    binding:'bound',revision:1,aiEnabled:false,aiReady:false,aiStatus:''};
  const replies=[
    Response.json(status),
    Response.json({error:'请重新登录。'},{status:401}),
    Response.json({error:'管理密码不正确。'},{status:403}),
    Response.json({error:'请求来源无效。'},{status:403}),
    Response.json(status)
  ];
  let poll;
  runInNewContext(readFileSync(new URL('./web/ui.js',import.meta.url),'utf8'),{
    document,fetch:async()=>replies.shift(),AbortSignal,window:{addEventListener(){}},setInterval:fn=>{poll=fn;}
  });
  await setImmediate();
  assert.equal(el('panel').hidden,false);
  el('secret').value='draft';
  el('apiKey').value='draft';
  el('items').textContent='私聊正文';
  poll();await setImmediate();
  assert.equal(el('panel').hidden,true);
  assert.equal(el('access').hidden,false);
  assert.match(el('loginError').textContent,/重新登录/);
  assert.doesNotMatch(el('loginError').textContent,/网络/);
  for(const id of ['secret','apiKey','names','appid'])assert.equal(el(id).value,'');
  assert.equal(el('items').textContent,'');
  for(const error of [/管理密码不正确/,/刷新/]){
    el('pass').value='bad';
    await el('signin').onsubmit({preventDefault(){}});
    assert.match(el('loginError').textContent,error);
    assert.equal(el('pass').value,'');
    assert.equal(el('login').disabled,false);
    assert.equal(el('panel').hidden,true);
  }
  el('pass').value='test';
  await el('signin').onsubmit({preventDefault(){}});
  assert.equal(el('panel').hidden,false);
  assert.equal(el('loginError').textContent,'');
  assert.equal(replies.length,0);
});

// 模拟管理台初始会话，检查两张表单、自动同步和退出时的行为。
test('管理台两份草稿互不覆盖，AI 需显式开启，密钥在保存和退出时清空',async()=>{
  const {el,document}=page();
  let status={...modelDefaults,configured:false,enabled:false,appId:'',groups:[],phase:'new',binding:'',revision:0,
    aiEnabled:false,aiReady:false,aiStatus:''};
  let confirmed=false,poll,consent;
  const calls=[];
  const fetch=async(path,opts)=>{
    const body=opts.body && JSON.parse(opts.body);
    calls.push({path,body});
    if(path==='/api/ai')status={...status,aiReady:true,aiEnabled:body.enabled,revision:status.revision+1};
    if(path==='/api/save')status={...status,appId:body.appId,configured:true,groups:body.groups,revision:status.revision+1};
    return Response.json(status);
  };
  runInNewContext(readFileSync(new URL('./web/ui.js',import.meta.url),'utf8'),{
    document,fetch,AbortSignal,window:{addEventListener(){}},setInterval:fn=>{poll=fn;},confirm:text=>{consent=text;return confirmed;}
  });
  await setImmediate();
  assert.equal(el('enableAI').checked,false);
  assert.equal(el('panel').hidden,false);
  const submit=async id=>{el(id).onsubmit({preventDefault(){}});await setImmediate();};
  el('appid').value='123456';el('secret').value='test';el('names').value='课程';
  el('config').oninput();
  el('apiKey').value='sample';el('enableAI').checked=true;
  el('ai').oninput();
  await submit('ai');
  assert.match(consent,/疑似指令的单行文字、可选群序号和历史查询范围/);
  assert.match(consent,/新收录的文字会自动发送给摘要模型分类/);
  assert.match(consent,/保存分类及任务建议优先级/);
  assert.match(consent,/临时读取原图并发给 OpenAI，不保存原图/);
  assert.match(consent,/隐私无法自动遮盖，请先手动去除/);
  assert.match(consent,/摘要模型提取图片文字并归档/);
  assert.match(consent,/对话模型看图回答，不写入归档/);
  assert.match(consent,/全部未删除文字/);
  assert.match(consent,/单独发「确认保存」才会写入预览/);
  assert.match(consent,/模型适用要求和数据授权/);
  assert.equal(calls.length,1);
  confirmed=true;
  await submit('ai');
  assert.equal(calls.at(-1).path,'/api/ai');
  assert.equal(calls.at(-1).body.revision,0);
  assert.equal(el('apiKey').value,'');
  assert.equal(el('secret').value,'test');
  assert.equal(el('aiState').textContent,'已启用');
  el('apiKey').value='draft';el('ai').oninput();
  el('summaryModel').value='gpt-5.4-mini';el('summaryModel').onchange();
  await submit('config');
  assert.equal(calls.at(-1).body.revision,1);
  assert.equal(el('secret').value,'');
  assert.equal(el('apiKey').value,'draft');
  assert.equal(el('summaryModel').value,'gpt-5.4-mini');
  status.chatActive=true;
  await poll();await setImmediate();
  assert.equal(el('chatActive').hidden,false);
  assert.equal(el('apiKey').value,'draft');
  await el('exit').onclick();
  assert.equal(el('panel').hidden,true);
  assert.equal(el('apiKey').value,'');
});

test('管理台可按分类筛选、重试并保存所选任务优先级，其他机器人不能调用分类',async()=>{
  const {el,document}=page();
  const state={...modelDefaults,configured:true,appId:'123456',archiveApps:['123456','987654'],groups:['课业'],
    binding:'bound',phase:'online',revision:4,aiStatus:'',aiEnabled:true,aiReady:true,changed:11,erased:3};
  const rows=[
    {id:'a',text:'请交作业',kind:'未分类',priority:''},
    {id:'b',text:'活动改期',kind:'信息',priority:''},
    {id:'c',text:'准备材料',kind:'任务',priority:'中'}
  ].map(data=>({...data,group:'课业',stamp:'2026-12-14 20:00:00',at:1}));
  const calls=[];
  let poll,confirmed=false,prompt,failed=true;
  async function fetch(path,opts){
    const body=opts.body && JSON.parse(opts.body);
    calls.push({path,body});
    if(path==='/api/archive'){
      const items=rows.filter(r=>!body.kind || r.kind===body.kind);
      return Response.json({...state,appId:body.appId,page:body.page,total:items.length,count:rows.length,pageSize:25,items});
    }
    if(path==='/api/classify'){
      if(failed)return Response.json({error:'暂时无法分类。'},{status:503});
      Object.assign(rows[0],{kind:'任务',priority:'高'});
      state.changed++;
      return Response.json({updated:1,changed:state.changed,erased:state.erased});
    }
    return Response.json(state);
  }
  runInNewContext(readFileSync(new URL('./web/ui.js',import.meta.url),'utf8'),{
    document,fetch,AbortSignal,window:{addEventListener(){}},setInterval:fn=>{poll=fn;},confirm:text=>{prompt=text;return confirmed;}
  });
  await setImmediate();
  await el('showRecords').onclick();
  assert.match(el('items').textContent,/任务 · 建议中优先级/);
  assert.match(el('items').textContent,/未分类/);
  assert.match(el('items').textContent,/信息/);
  assert.equal(el('classifyRecords').hidden,false);
  assert.equal(el('classifyRecords').disabled,true);
  state.changed++;
  await poll();await setImmediate();
  assert.match(el('archiveInfo').textContent,/分类已更新/);
  const search=async kind=>{el('recordKind').value=kind;await el('filters').onsubmit({preventDefault(){}});};
  await search('未分类');
  assert.equal(calls.at(-1).body.kind,'未分类');
  assert.doesNotMatch(el('items').textContent,/活动改期|准备材料/);
  el('choosePage').checked=true;el('choosePage').onchange();
  assert.equal(el('classifyRecords').disabled,false);
  await el('classifyRecords').onclick();
  assert.match(prompt,/OpenAI 分类/);
  assert.doesNotMatch(prompt,/删除|清除/);
  assert.equal(calls.at(-1).path,'/api/archive');
  confirmed=true;
  await el('classifyRecords').onclick();
  assert.match(el('archiveInfo').textContent,/暂时无法分类/);
  assert.match(el('items').textContent,/请交作业/);
  assert.equal(el('classifyRecords').disabled,false);
  failed=false;
  await el('classifyRecords').onclick();
  assert.deepEqual(calls.at(-2),{path:'/api/classify',body:{ids:['a'],appId:'123456',erased:3,revision:4}});
  assert.equal(calls.at(-1).body.kind,'未分类');
  assert.match(el('archiveInfo').textContent,/已保存 1 条分类结果/);
  assert.doesNotMatch(el('items').textContent,/请交作业/);
  await search('任务');
  assert.match(el('items').textContent,/任务 · 建议高优先级/);
  assert.doesNotMatch(el('items').textContent,/活动改期/);
  await el('clearFilters').onclick();
  assert.equal(el('recordKind').value,'');
  assert.match(el('items').textContent,/活动改期/);
  el('recordApp').value='987654';await el('recordApp').onchange();
  assert.equal(el('classifyRecords').hidden,true);
  el('choosePage').checked=true;el('choosePage').onchange();
  await el('classifyRecords').onclick();
  assert.equal(calls.at(-1).path,'/api/archive');
});

test('可在关闭 AI 时分别设置模型，恢复推荐组合无需启用，进行中的对话可只切换模型',async()=>{
  const {el,document}=page();
  const status={...modelDefaults,configured:true,enabled:true,appId:'123456',groups:['课程'],phase:'online',binding:'bound',
    revision:1,aiEnabled:false,aiReady:false,aiStatus:''};
  let poll;
  const posts=[];
  async function fetch(path,opts){
    assert.equal(opts.mode,'same-origin');
    assert.equal(opts.redirect,'error');
    if(opts.body) {
      assert.equal(path,'/api/ai');
      const body=JSON.parse(opts.body);
      posts.push(body);
      Object.assign(status,{summaryModel:body.summaryModel,chatModel:body.chatModel,revision:status.revision+1,aiEnabled:body.enabled});
    }
    return Response.json(status);
  }
  runInNewContext(readFileSync(new URL('./web/ui.js',import.meta.url),'utf8'),{
    document,fetch,AbortSignal,window:{addEventListener(){}},setInterval:fn=>{poll=fn;},confirm:()=>assert.fail('只切换模型无需启用或重复确认')
  });
  const save=async()=>{el('ai').onsubmit({preventDefault(){}});await setImmediate();};
  await setImmediate();
  for(const id of ['summaryModel','chatModel']){
    assert.deepEqual(el(id).children.map(o=>o.value),modelDefaults.aiModels.map(m=>m.id));
    assert.equal(el(id).value,modelDefaults[id]);
  }
  assert.equal(el('savedSummary').textContent,'GPT-6 Luna');
  assert.equal(el('savedChat').textContent,'GPT-6.2 Sol');
  el('summaryModel').value='gpt-5.4-nano';el('summaryModel').onchange();
  el('chatModel').value='gpt-6.1-terra';el('chatModel').onchange();
  await poll();await setImmediate();
  assert.equal(el('savedSummary').textContent,'GPT-6 Luna');
  await save();
  assert.deepEqual(posts[0],{apiKey:'',enabled:false,summaryModel:'gpt-5.4-nano',chatModel:'gpt-6.1-terra',revision:1});
  assert.equal(el('savedSummary').textContent,'GPT-5.4 nano');
  assert.equal(el('savedChat').textContent,'GPT-6.1 Terra');
  el('resetModels').onclick();
  assert.equal(posts.length,1);
  assert.equal(el('enableAI').checked,false);
  assert.equal(el('summaryModel').value,'gpt-6-luna');
  assert.equal(el('chatModel').value,'gpt-6.2-sol');
  await save();
  assert.equal(posts[1].enabled,false);
  status.aiEnabled=true;status.aiReady=true;status.chatActive=true;status.revision++;
  await poll();await setImmediate();
  el('chatModel').value='gpt-6-luna';el('chatModel').onchange();
  await save();
  assert.deepEqual(posts[2],{apiKey:'',enabled:true,summaryModel:'gpt-6-luna',chatModel:'gpt-6-luna',revision:4});
  assert.equal(el('chatActive').hidden,false);
  assert.equal(el('savedChat').textContent,'GPT-6 Luna');
  el('summaryModel').value='gpt-5.4-mini';el('summaryModel').onchange();
  status.summaryModel='gpt-6.3-astra';status.revision++;
  await poll();await setImmediate();
  assert.match(el('issue').textContent,/其他设备/);
  assert.equal(el('savedSummary').textContent,'GPT-6.3 Astra');
  assert.equal(el('summaryModel').value,'gpt-5.4-mini');
});
