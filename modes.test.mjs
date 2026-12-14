import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createAssistant} from './assistant.mjs';

async function bound(groups=['科目']) {
  let assistant, saved, pin, seq=0, time=1700000000000;
  const calls=[], replies=[], rows=[];
  const store={
    read:()=>structuredClone(saved),
    write(next) {
      rows.push(...structuredClone(next.rows));
      saved=structuredClone({...next,rows:[]});
      return {state:structuredClone(saved),added:[]};
    },
    loadRows:()=>structuredClone(rows),
    applyChanges:()=>{calls.push('applyChanges');return 1;}
  };
  const ai=Object.assign(async()=>{calls.push('summary');}, {
    signal:new AbortController().signal,
    command:async()=>{calls.push('command');},
    describe:async()=>{calls.push('describe');return [{text:'图片文字'}];},
    chat:async({text,history,workspace})=>{
      calls.push({text,current:workspace.current,history:history.map(m=>m.content)});
      return {question:text,content:'回答',raw:'回答'};
    }
  });
  function start() {
    assistant=createAssistant({groups,store,getAI:()=>ai,now:()=>time,
      notice:(type,value)=>{if(type==='pin')pin=value;},
      send:async(_,content)=>{replies.push(content);}
    });
    assistant.connected();
  }
  async function post(content,{senderId='owner',attachments}={}) {
    const messageId=String(++seq),index=replies.length;
    await assistant.receive({kind:'c2c',messageId,senderId,content,attachments,
      replyTarget:{scope:'c2c',targetId:senderId,msgId:messageId}});
    return replies[index];
  }
  start();
  await post(pin);
  assert.equal(saved.owner,'owner');
  return {post,start,calls,rows,ai,advance:delta=>{time+=delta;},get state(){return saved;}};
}

test('预览只由本人确认，5 分钟到期，不能在预览生成前确认，也不能重复提交',async()=>{
  const f=await bound();
  const generated=Promise.withResolvers();
  f.ai.chat=()=>generated.promise;
  await f.post('使用AI');
  const first=f.post('保存今天的任务');
  await f.post('确认保存');
  assert.deepEqual(f.calls,[]);
  generated.resolve({changes:[{action:'add'}],content:'预览',raw:'尚未保存的变更预览',question:'新增'});
  await first;
  await f.post('确认保存',{senderId:'other'});
  f.advance(300000);
  await f.post('确认保存');
  assert.deepEqual(f.calls,[]);
  await f.post('添加任务');
  f.advance(299999);
  await f.post('确认保存');
  await f.post('确认保存');
  assert.deepEqual(f.calls,['applyChanges']);
});

test('取消会使尚未完成的草稿作废，不把草稿写入持久化的聊天状态',async()=>{
  const f=await bound();
  const generated=Promise.withResolvers();
  f.ai.chat=()=>generated.promise;
  await f.post('使用AI');
  const first=f.post('新增任务');
  await f.post('取消');
  generated.resolve({changes:[{action:'add',text:'新的任务正文'}],content:'预览',raw:'尚未保存的变更预览',question:'新增'});
  await first;
  await f.post('确认保存');
  assert.deepEqual(f.calls,[]);
  await f.post('新增任务');
  assert.doesNotMatch(JSON.stringify(f.state),/新的任务正文|变更预览/);
  f.start();
  await f.post('确认保存');
  assert.deepEqual(f.calls,[]);
});

for(const chat of [false,true]) {
  test((chat?'AI 对话':'收录')+'中，帮助与 /帮助均在本地回复且保持原有模式和科目',async()=>{
    const f=await bound();
    if(chat)await f.post('使用AI');
    for(const command of ['帮助','/帮助']) {
      const help=(await f.post(command))?.replace(/\s/g,'');
      for(const word of ['退出','切换','使用AI','确认保存','关闭'])assert.ok(help?.includes(word),word);
      assert.equal(!!f.state.chatActive,chat);
      assert.equal(f.state.current,'科目');
      assert.deepEqual(f.calls,[]);
      assert.deepEqual(f.rows,[]);
    }
  });
}

test('只有一个科目也能退出，重启后文字和纯图都不自动收录，标签仅生效一次',async()=>{
  const f=await bound();
  assert.equal(f.state.current,'科目');
  assert.ok(await f.post('退出'));
  assert.equal(f.state.current,'');
  f.start();
  assert.equal(f.state.current,'');
  await f.post('周四考试');
  await f.post('',{attachments:[{content_type:'image/png'}]});
  assert.deepEqual(f.rows,[]);
  assert.deepEqual(f.calls,[]);
  await f.post('【科目】明天听讲座');
  assert.equal(f.state.current,'');
  await f.post('周四考试');
  assert.equal(f.rows.length,1);
  await f.post('切换 1');
  assert.equal(f.state.current,'科目');
  await f.post('请提交作业');
  assert.deepEqual(f.rows.map(r=>[r.group,r.items[0].text]),[['科目','明天听讲座'],['科目','请提交作业']]);
});

test('对话中退出只清空科目，问答记忆保留到关闭，关闭后仍未选科目',async()=>{
  const f=await bound();
  await f.post('使用AI');
  await f.post('先做什么？');
  await f.post('/帮助');
  await f.post('退出');
  assert.equal(f.state.current,'');
  assert.equal(f.state.chatActive,true);
  await f.post('然后呢？');
  assert.deepEqual(f.calls,[
    {text:'先做什么？',current:'科目',history:[]},
    {text:'然后呢？',current:'',history:['先做什么？','回答']}
  ]);
  await f.post('关闭');
  assert.equal(f.state.chatActive,false);
  assert.equal(f.state.current,'');
  await f.post('周四考试');
  assert.deepEqual(f.rows,[]);
  assert.equal(f.calls.length,2);
  await f.post('使用AI');
  await f.post('重新开始');
  assert.deepEqual(f.calls.at(-1),{text:'重新开始',current:'',history:[]});
});

test('带科目标签的退出和帮助按正文收录，保留原选科目',async()=>{
  const f=await bound(['科目','其他']);
  await f.post('切换 2');
  await f.post('【科目】退出');
  await f.post('【科目】帮助');
  assert.equal(f.state.current,'其他');
  assert.deepEqual(f.rows.map(r=>[r.group,r.items[0].text]),[['科目','退出'],['科目','帮助']]);
  assert.deepEqual(f.calls,[]);
});

test('非绑定用户不能获得帮助、退出科目或改变对话模式',async()=>{
  const f=await bound();
  for(const chat of [false,true]){
    if(chat)await f.post('使用AI');
    const before=structuredClone(f.state);
    for(const command of ['帮助','/帮助','退出','使用AI','关闭','【科目】退出'])
      assert.equal(await f.post(command,{senderId:'other'}),undefined);
    assert.deepEqual(f.state,before);
    assert.deepEqual(f.calls,[]);
    assert.deepEqual(f.rows,[]);
  }
});
