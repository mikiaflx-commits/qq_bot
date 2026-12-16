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

test('北京时间可独立保存，轮询、保存推送时间及其他表单时保留各自草稿',async()=>{
  const {el,document}=page();
  const status={...modelDefaults,configured:true,enabled:true,appId:'123456',groups:['课程'],phase:'online',
    binding:'bound',revision:7,aiEnabled:true,aiReady:true,aiStatus:'',chatActive:true};
  const posts=[];
  let poll;
  async function fetch(path,opts){
    if(opts.body){
      const body=JSON.parse(opts.body);
      posts.push({path,body});
      status.revision++;
      if(path==='/api/schedule')status.pushTime=body.pushTime;
      if(path==='/api/save')status.groups=body.groups;
      if(path==='/api/ai')status.chatModel=body.chatModel;
    }
    return Response.json(status);
  }
  runInNewContext(readFileSync(new URL('./web/ui.js',import.meta.url),'utf8'),{
    document,fetch,AbortSignal,window:{addEventListener(){}},setInterval:fn=>{poll=fn;}
  });
  const save=async id=>{await el(id).onsubmit({preventDefault(){}});await setImmediate();};
  await setImmediate();
  assert.equal(el('savedPushTime').textContent,'21:00');
  assert.equal(el('pushTime').value,'21:00');
  status.pushTime='06:15';status.revision++;
  poll();await setImmediate();
  assert.equal(el('savedPushTime').textContent,'06:15');
  assert.equal(el('pushTime').value,'06:15');
  el('secret').value='draft';el('names').value='班会';el('config').oninput();
  el('apiKey').value='draft';el('chatModel').value='gpt-6-luna';el('ai').oninput();
  el('pushTime').value='00:00';el('schedule').oninput();
  poll();await setImmediate();
  assert.equal(el('pushTime').value,'00:00');
  assert.equal(el('savedPushTime').textContent,'06:15');
  await save('schedule');
  assert.deepEqual(posts,[{path:'/api/schedule',body:{revision:8,pushTime:'00:00'}}]);
  assert.equal(el('savedPushTime').textContent,'00:00');
  assert.match(el('scheduleInfo').textContent,/已保存.*北京时间 00:00/);
  assert.equal(el('chatActive').hidden,false);
  assert.equal(el('secret').value,'draft');
  assert.equal(el('names').value,'班会');
  assert.equal(el('apiKey').value,'draft');
  assert.equal(el('chatModel').value,'gpt-6-luna');
  el('pushTime').value='23:59';el('pushTime').onchange();
  await save('config');
  await save('ai');
  assert.equal(posts[1].body.revision,9);
  assert.equal(posts[2].body.revision,10);
  assert.equal(el('pushTime').value,'23:59');
  assert.equal(el('savedPushTime').textContent,'00:00');
  await save('schedule');
  assert.deepEqual(posts.at(-1),{path:'/api/schedule',body:{revision:11,pushTime:'23:59'}});
  assert.equal(el('savedPushTime').textContent,'23:59');
  await save('schedule');
  assert.equal(posts.length,4);
});

test('推送时间限制为 HH:mm，提交失败或有其他设备更改时不误报保存成功',async()=>{
  const {el,document}=page();
  const html=readFileSync(new URL('./web/index.html',import.meta.url),'utf8');
  assert.match(html,/<input type="time" id="pushTime" step="60" required/);
  assert.match(html,/今天已尝试推送.*新时间已过.*明天/);
  assert.doesNotMatch(html,/21:00|21 点/);
  const status={...modelDefaults,configured:false,enabled:false,appId:'',groups:[],phase:'new',binding:'',
    revision:0,aiEnabled:false,aiReady:false,aiStatus:'',pushTime:'18:45'};
  let poll,posts=0;
  async function fetch(path){
    if(path==='/api/schedule'){
      posts++;
      return Response.json({error:'设置已变化，请刷新。'},{status:409});
    }
    return Response.json(status);
  }
  runInNewContext(readFileSync(new URL('./web/ui.js',import.meta.url),'utf8'),{
    document,fetch,AbortSignal,window:{addEventListener(){}},setInterval:fn=>{poll=fn;}
  });
  await setImmediate();
  const save=async time=>{
    el('pushTime').value=time;el('schedule').oninput();
    await el('schedule').onsubmit({preventDefault(){}});
  };
  for(const time of ['','24:00','07:60','8:00','17:42:12']){
    await save(time);
    assert.match(el('scheduleInfo').textContent,/有效时间/);
  }
  assert.equal(posts,0);
  await save('09:06');
  assert.equal(posts,1);
  assert.match(el('scheduleInfo').textContent,/请刷新/);
  assert.equal(el('savedPushTime').textContent,'18:45');
  status.revision++;status.pushTime='07:32';
  poll();await setImmediate();
  assert.equal(el('savedPushTime').textContent,'07:32');
  assert.equal(el('pushTime').value,'09:06');
  assert.match(el('issue').textContent,/其他设备/);
  await el('exit').onclick();
  assert.equal(el('savedPushTime').textContent,'');
  assert.equal(el('pushTime').value,'');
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

test('自动刷新任务、信息和各档优先级，保留操作中的筛选与选择，已分类任务可重新评估',async()=>{
  const {el,document}=page();
  const state={...modelDefaults,configured:true,appId:'123456',archiveApps:['123456'],groups:['课业'],
    binding:'bound',phase:'online',revision:4,aiStatus:'',aiEnabled:true,aiReady:true,changed:2,erased:0};
  const rows=['高','中','低',''].map((priority,i)=>({
    id:'id'+i,text:'记录'+i,kind:'任务',priority,group:'课业',stamp:'2026-12-14 20:00:00',at:1
  }));
  const calls=[];
  let poll,prompt,wait;
  async function fetch(path,opts){
    const body=opts.body && JSON.parse(opts.body);
    calls.push({path,body});
    if(path==='/api/archive'){
      if(wait)await wait.promise;
      const items=rows.filter(r=>!body.kind || r.kind===body.kind);
      return Response.json({...state,page:body.page,total:items.length,count:rows.length,pageSize:25,items});
    }
    if(path==='/api/classify'){
      rows[1].priority='低';state.changed++;
      return Response.json({updated:1,changed:state.changed,erased:state.erased});
    }
    return Response.json(state);
  }
  runInNewContext(readFileSync(new URL('./web/ui.js',import.meta.url),'utf8'),{
    document,fetch,AbortSignal,window:{addEventListener(){}},setInterval:fn=>{poll=fn;},confirm:text=>{prompt=text;return true;}
  });
  await setImmediate();
  const sync=async()=>{poll();await setImmediate();};
  const badges=()=>el('items').querySelectorAll('span').map(node=>node.textContent);
  await el('showRecords').onclick();
  assert.deepEqual(badges(),['任务 · 建议高优先级','任务 · 建议中优先级','任务 · 建议低优先级','任务']);
  Object.assign(rows[0],{kind:'信息',priority:''});
  rows[1].priority='高';state.changed++;
  await sync();
  assert.deepEqual(badges(),['信息','任务 · 建议高优先级','任务 · 建议低优先级','任务']);
  el('recordKind').value='任务';
  state.changed++;
  await sync();
  assert.equal(calls.at(-1).path,'/api/status');
  assert.equal(el('recordKind').value,'任务');
  await el('filters').onsubmit({preventDefault(){}});
  wait=Promise.withResolvers();
  state.changed++;
  await sync();
  assert.equal(calls.at(-1).body.kind,'任务');
  const first=el('items').querySelectorAll('input')[0];
  first.checked=true;first.onchange();
  wait.resolve();await setImmediate();
  await sync();
  assert.equal(calls.at(-1).path,'/api/status');
  assert.match(el('archiveInfo').textContent,/保留你的操作/);
  assert.equal(el('items').querySelectorAll('input')[0].checked,true);
  await el('classifyRecords').onclick();
  assert.match(prompt,/替换所选记录的分类和优先级，包括你手动确认过的结果/);
  assert.equal(calls.at(-2).path,'/api/classify');
  assert.deepEqual(calls.at(-2).body.ids,['id1']);
  assert.equal(badges()[0],'任务 · 建议低优先级');
  el('retire').open=true;
  state.changed++;
  await sync();
  assert.equal(calls.at(-1).path,'/api/status');
  assert.equal(el('retire').open,true);
  el('retire').open=false;
  Object.assign(rows[1],{kind:'信息',priority:''});
  await sync();
  assert.equal(calls.at(-1).body.kind,'任务');
  assert.doesNotMatch(el('items').textContent,/记录1/);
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
