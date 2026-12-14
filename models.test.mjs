import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter,once} from 'node:events';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {cloudControl} from './cloud-control.mjs';
import {aiModels,createAnalyzer,defaultSummaryModel,defaultChatModel} from './openai-digest.mjs';

const defaults={summaryModel:'gpt-6-luna',chatModel:'gpt-6.2-sol'};
const at=Date.parse('2026-12-14T10:00:00+08:00');
const context={groups:['课程'],rows:[{at,group:'课程',items:[{text:'教室改到东楼'}]}],
  begin:at-1000,end:at+1000,title:'模拟摘要'};
const question=()=>({...context,text:'接下来做什么？',history:[],signal:new AbortController().signal});
const response=text=>Response.json({status:'completed',output:[
  {type:'message',phase:'final_answer',content:[{type:'output_text',text}]}
]});
const digest=name=>response(JSON.stringify({items:[{
  kind:'信息',summary:name,sources:[1],priority:'无',reason:'',deadline:''
}],more:false}));
const directory=t=>{
  const dir=mkdtempSync(join(tmpdir(),'qq-model-test-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return dir;
};

function mock(t,reply) {
  const selection={...defaults},calls=[],notices=[];
  const ai=createAnalyzer('offline-only',{
    getModels:()=>selection,
    onStatus:message=>notices.push(message),
    send:async(url,options)=>{
      const body=JSON.parse(options.body);
      calls.push({url,body});
      return reply(body,selection);
    }
  });
  t.after(()=>ai.stop());
  return {ai,selection,calls,notices};
}

test('无需密钥即可分别保存两种模型，关闭时不调用，重启后恢复并兼容旧表单',async t=>{
  const root=directory(t);
  let created=0;
  const unexpected=()=>{created++;throw new Error('应保持禁用');};
  let control=cloudControl(root,unexpected,unexpected);
  t.after(()=>control.shutdown());
  const initial=control.status();
  assert.equal(defaultSummaryModel,defaults.summaryModel);
  assert.equal(defaultChatModel,defaults.chatModel);
  assert.equal(initial.summaryModel,defaultSummaryModel);
  assert.equal(initial.chatModel,defaultChatModel);
  assert.deepEqual(initial.aiModels,aiModels);
  const disabled={enabled:false,apiKey:''};
  const s=await control.update('ai',{...disabled,revision:0,summaryModel:'gpt-5.4-mini'});
  assert.equal(s.summaryModel,'gpt-5.4-mini');
  assert.equal(s.chatModel,defaultChatModel);
  assert.equal(s.aiReady,false);
  assert.equal(s.aiEnabled,false);
  await assert.rejects(control.update('ai',{...disabled,revision:0,chatModel:'gpt-6.1-terra'}),{code:409});
  await control.update('ai',{...disabled,revision:1,chatModel:'gpt-5.4-mini'});
  await control.shutdown();
  control=cloudControl(root,unexpected,unexpected);
  for(const state of [control.status(),await control.update('ai',{...disabled,revision:2})]){
    assert.equal(state.summaryModel,'gpt-5.4-mini');
    assert.equal(state.chatModel,'gpt-5.4-mini');
    assert.equal(state.aiReady,false);
    assert.equal(state.aiEnabled,false);
  }
  assert.equal(created,0);
});

test('模型必须来自服务端名单，错误值不改变任一已保存设置',async t=>{
  const control=cloudControl(directory(t),()=>assert.fail('不应连接'));
  t.after(()=>control.shutdown());
  const before=control.status();
  for(const field of ['summaryModel','chatModel']){
    for(const value of ['','gpt-6-luna ','not-listed','https://example.invalid','__proto__',null,42,{},['gpt-6-luna']]){
      const update={...defaults,revision:before.revision,apiKey:'',enabled:false,[field]:value};
      await assert.rejects(control.update('ai',update),{code:400});
      assert.deepEqual(control.status(),before);
    }
  }
});

test('同一摘要按模型区分缓存和并发请求，切换后旧响应不能覆盖当前状态',async t=>{
  const gate=Promise.withResolvers();
  const {ai,calls,selection,notices}=mock(t,body=>body.model===defaultSummaryModel?gate.promise:digest('新模型结果'));
  const first=ai(context),duplicate=ai(context);
  assert.equal(calls.length,1);
  selection.summaryModel='gpt-6.1-terra';
  assert.match(await ai(context),/新模型结果/);
  const activeStatus=notices.at(-1);
  gate.resolve(digest('原模型结果'));
  for(const result of await Promise.all([first,duplicate]))assert.match(result,/原模型结果/);
  assert.equal(notices.at(-1),activeStatus);
  assert.match(await ai(context),/新模型结果/);
  assert.deepEqual(calls.map(c=>c.body.model),[defaultSummaryModel,selection.summaryModel]);
  selection.chatModel='gpt-5.4-mini';
  assert.match(await ai(context),/新模型结果/);
  assert.equal(calls.length,2);
});

test('旧模型无权限时不自动切换，主动改选模型后不会沿用旧模型的冷却期',async t=>{
  const {ai,selection,calls}=mock(t,body=>body.model===defaultSummaryModel?
    new Response('ignored',{status:404}):digest('新选择可用'));
  assert.equal(await ai(context),null);
  assert.equal(await ai(context),null);
  assert.equal(calls.length,1);
  selection.summaryModel='gpt-6.2-sol';
  assert.match(await ai(context),/新选择可用/);
  assert.equal(calls.length,2);
});

test('每个可选模型都通过同一个服务端接口，使用相应推理参数及严格摘要格式',async t=>{
  const {ai,calls,selection}=mock(t,body=>body.text?digest('确认'):response('收到问题'));
  const efforts=new Map([
    ['gpt-6-luna','none'],['gpt-6.1-terra','none'],['gpt-6.2-sol','low'],
    ['gpt-6.3-astra','low'],['gpt-5.4-mini','none'],['gpt-5.4-nano','none']
  ]);
  assert.deepEqual(new Set(aiModels.map(m=>m.id)),new Set(efforts.keys()));
  for(const [id,effort] of efforts) {
    selection.summaryModel=id;
    selection.chatModel=id;
    assert.match(await ai(context),/确认/);
    assert.equal((await ai.chat(question())).content,'收到问题');
    const [summary,chat]=calls.slice(-2);
    for(const {url,body} of [summary,chat]){
      assert.equal(url,'https://api.openai.com/v1/responses');
      assert.equal(body.model,id);
      assert.equal(body.reasoning.effort,effort);
      assert.equal(body.store,false);
      assert.equal(body.previous_response_id,undefined);
      if(effort==='low')assert.ok(body.max_output_tokens>2500);
    }
    assert.equal(summary.body.text.format.strict,true);
    assert.equal(chat.body.text,undefined);
  }
});

test('指令识别和逐条分类使用摘要模型，每次分类的所有批次固定使用开始时的选择',async t=>{
  const {ai,calls,selection}=mock(t,(body,selected)=>{
    if(body.text.format.name==='command_intent')return response(JSON.stringify({intent:'任务',period:0,group:0,confidence:.99}));
    const {messages}=JSON.parse(body.input);
    selected.summaryModel='gpt-6.1-terra';
    return response(JSON.stringify({labels:messages.map(({index})=>({index,kind:'信息',priority:'无'}))}));
  });
  const entries=Array.from({length:62},(_,i)=>({id:'test-'+i,at,group:'课程',text:'集合时间有变动'}));
  const classified=await ai.classify(entries);
  assert.deepEqual(classified.map(r=>r.id),entries.map(r=>r.id));
  assert.ok(calls.length>1);
  assert.ok(calls.every(c=>c.body.model===defaultSummaryModel));
  assert.equal((await ai.command('今天有啥待办',context.groups)).command,'任务');
  assert.equal(calls.at(-1).body.model,selection.summaryModel);
});

test('长历史追问从并发证据提取到最终回答使用同一对话模型，下一轮才切换',async t=>{
  const {ai,calls,selection,notices}=mock(t,(body,selected)=>{
    selected.chatModel='gpt-6.1-terra';
    return response('已查阅');
  });
  const q=question();
  q.rows=[{at,group:'课程',items:Array.from({length:420},(_,i)=>({text:i+'集合'.repeat(120)}))}];
  assert.match((await ai.chat(q)).content,/已查阅/);
  assert.ok(calls.length>=4);
  assert.ok(calls.every(c=>c.body.model===defaultChatModel));
  assert.ok(JSON.parse(calls.at(-1).body.input[0].content).evidence.length>=3);
  assert.equal(notices.length,0);
  await ai.chat(question());
  assert.equal(calls.at(-1).body.model,selection.chatModel);
});

test('在管理台切换模型不中断私聊，原有上下文继续可用，关闭后清除',async t=>{
  const root=directory(t);
  const calls=[];
  let connections=0,instances=0,seq=0;
  const bot=new EventEmitter();
  bot.start=signal=>{
    connections++;
    bot.emit('ready');
    return new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
  };
  bot.sendText=async(_,content)=>bot.emit('reply',content);
  const control=cloudControl(root,()=>bot,(_,opts)=>{
    instances++;
    return createAnalyzer('test-only',{...opts,send:async(url,{body})=>{
      calls.push(JSON.parse(body));
      return response('先做报告');
    }});
  });
  t.after(()=>control.shutdown());
  async function post(content){
    const messageId=String(++seq);
    const result=once(bot,'reply',{signal:AbortSignal.timeout(2500)});
    bot.emit('message',{}, {kind:'c2c',senderId:'owner',messageId,content,
      replyTarget:{scope:'c2c',targetId:'owner',msgId:messageId}});
    return (await result)[0];
  }
  const update=(action,body)=>control.update(action,{...body,revision:control.status().revision});
  const settings=await update('save',{appId:'456789',appSecret:'mock',groups:['课程']});
  await post(settings.binding);
  await update('ai',{apiKey:'sk-fake-abcdefghijklmnop',enabled:true});
  await post('使用AI');
  assert.match(await post('如何安排时间？'),/先做报告/);
  assert.equal(calls.at(-1).model,defaultChatModel);
  await update('ai',{apiKey:'',enabled:true,summaryModel:'gpt-5.4-mini'});
  await post('下一步呢？');
  assert.equal(calls.at(-1).model,defaultChatModel);
  const swapped=await update('ai',{apiKey:'',enabled:true,chatModel:'gpt-6.1-terra'});
  assert.equal(swapped.chatActive,true);
  assert.equal(swapped.summaryModel,'gpt-5.4-mini');
  assert.equal(swapped.binding,'bound');
  assert.doesNotMatch(JSON.stringify(swapped),/sk-fake/);
  await post('能再详细一点吗？');
  const last=calls.at(-1);
  assert.equal(last.model,'gpt-6.1-terra');
  assert.deepEqual(last.input.slice(1).map(m=>m.content),['如何安排时间？','先做报告','下一步呢？','先做报告','能再详细一点吗？']);
  await post('关闭');
  await post('使用AI');
  await post('重新开始');
  assert.equal(calls.at(-1).input.length,2);
  assert.equal(connections,1);
  assert.equal(instances,1);
});
