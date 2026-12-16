import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createAnalyzer,defaultSummaryModel,defaultChatModel,aiModels} from './openai-digest.mjs';
import {createAssistant} from './assistant.mjs';
import {DAY} from './digest.mjs';

const cut=Date.parse('2026-12-14T21:00:00+08:00');
const format=text=>Response.json({status:'completed',output:[{type:'message',content:[{type:'output_text',text}]}]});
const summary=(...items)=>format(JSON.stringify({items,more:false}));
const task={kind:'任务',summary:'提交申请',priority:'高',reason:'今晚截止',deadline:'今晚 22 点',sources:[1,2]};
const info={kind:'信息',summary:'例会已取消',priority:'无',reason:'',deadline:'',sources:[3]};
const optional={...task,priority:'低',reason:'可自愿参加',summary:'报名合唱',deadline:'下周五',sources:[4]};

function fixture(t,respond,options={}){
  const calls=[],out=[],status=[];
  const f={clock:cut-3600000,seq:0,calls,out,status};
  const send=async(url,opts)=>{
    const body=JSON.parse(opts.body);
    calls.push({url,opts,body});
    return respond(body,opts);
  };
  const ai=createAnalyzer('fake-credential',{send,now:()=>f.clock,onStatus:v=>status.push(v),...options});
  t.after(()=>ai.stop());
  f.ai=ai;
  f.start=()=>{
    f.bot=createAssistant({groups:['课程群','活动群'],now:()=>f.clock,getAI:()=>f.disabled?undefined:ai,
      store:{read:()=>f.state,write:value=>{f.state=structuredClone(value);}},
      send:async(target,content)=>out.push({target,content}),
      notice:(type,value)=>{f[type]=value;}});
    f.bot.connected();
  };
  f.start();
  f.post=async(content,senderId='me',messageId=String(++f.seq))=>{
    const from=out.length;
    await f.bot.receive({kind:'c2c',content,messageId,senderId,
      replyTarget:{scope:'c2c',targetId:senderId,msgId:messageId}});
    return out.slice(from).find(o=>o.target.msgId===messageId)?.content;
  };
  f.collect=async()=>{
    await f.post(f.pin);
    await f.post('【课程群】请提交申请，联系 13900000001，sk-test-0000000000000');
    await f.post('【课程群】截止改为今晚 22 点');
    await f.post('【活动群】例会取消\n自愿报名合唱');
  };
  return f;
}

test('多次提交后才按需整理，按优先级和群显示，筛掉缺乏原文依据的截止日期',async t=>{
  const f=fixture(t,body=>JSON.parse(body.input).messages.length===2?summary(task):summary(optional,info,task));
  await f.collect();
  await f.post('汇总','stranger');
  assert.equal(f.calls.length,0);
  const result=await f.post('汇总');
  assert.match(result,/\[高\] 【课程群】提交申请\n   截止 今晚 22 点 · 今晚截止/);
  assert.ok(result.indexOf('[高]')<result.indexOf('[低]'));
  assert.match(result,/【活动群】例会已取消/);
  assert.doesNotMatch(result,/下周五/);
  const {url,opts,body}=f.calls[0];
  assert.equal(url,'https://api.openai.com/v1/responses');
  assert.equal(opts.redirect,'error');
  assert.equal(body.model,defaultSummaryModel);
  assert.equal(body.model,'gpt-6-luna');
  assert.equal(body.reasoning.effort,'none');
  assert.equal(body.store,false);
  assert.equal(body.text.format.strict,true);
  assert.doesNotMatch(body.input,/课程群|活动群|13900000001|sk-test|fake-credential/);
  assert.deepEqual(JSON.parse(body.input).messages.map(m=>m.group),[1,1,2,2]);
  assert.doesNotMatch(await f.post('任务'),/例会/);
  assert.doesNotMatch(await f.post('信息'),/提交申请|合唱/);
  assert.equal(f.calls.length,1);
  assert.doesNotMatch(await f.post('任务 1'),/例会|合唱/);
  assert.equal(f.calls.length,1);
  assert.doesNotMatch(await f.post('汇总 1'),/例会|合唱/);
  assert.equal(f.calls.length,2);
  assert.doesNotMatch(f.calls[1].body.input,/例会|合唱/);
  f.clock+=16*60000;
  await f.post('汇总');
  assert.equal(f.calls.length,3);
});

test('手动汇总逐页整理，遗漏来源时展示整页记录，翻页只提交下一页的原文',async t=>{
  const f=fixture(t,()=>summary({...info,summary:'只概括一条',sources:[1]}));
  await f.post(f.pin);
  f.clock-=180*DAY;
  await f.post('【课程群】'+Array.from({length:13},(_,i)=>'材料'+i+'号').join('\n'));
  f.clock+=180*DAY;
  const first=await f.post('汇总');
  assert.equal(JSON.parse(f.calls[0].body.input).messages.length,10);
  assert.match(first,/材料12号[\s\S]*材料3号[\s\S]*下一页/);
  assert.doesNotMatch(first,/材料2号|只概括一条/);
  const second=await f.post('下一页');
  assert.deepEqual(JSON.parse(f.calls[1].body.input).messages.map(m=>m.text),['材料0号','材料1号','材料2号']);
  assert.match(second,/材料2号[\s\S]*材料0号[\s\S]*上一页/);
  assert.doesNotMatch(second,/材料3号|只概括一条/);
});

test('相同请求并发时复用结果，等待期间的提交不会丢失，21 点只推送一次',async t=>{
  const gate=Promise.withResolvers();
  const f=fixture(t,async()=>{await gate.promise;return summary(task);});
  await f.collect();
  const a=f.post('汇总'),b=f.post('总结');
  await f.post('【课程群】新增内容');
  assert.equal(f.calls.length,1);
  gate.resolve();
  await Promise.all([a,b]);
  assert.equal(f.state.rows.length,4);
  f.clock=cut;
  await Promise.all([f.bot.tick(),f.bot.tick()]);
  assert.equal(f.calls.length,2);
  assert.match(f.calls[1].body.input,/新增内容/);
  assert.equal(f.out.filter(o=>!o.target.msgId).length,1);
  assert.match(f.out.at(-1).content,/群消息日报 · AI 整理/);
  assert.equal(await f.post('日报'),f.out.find(o=>!o.target.msgId).content);
  assert.equal(f.calls.length,2);
});

test('密钥无效、额度不足、跨群引用及异常输出都会回退，错误内容不会泄漏',async t=>{
  for (const response of [new Response('sensitive',{status:401}),new Response('sensitive',{status:429}),
    summary({...task,sources:[1,3]}),format('sensitive'),Response.json({status:'incomplete',output:[]})]) {
    const f=fixture(t,()=>response);
    await f.collect();
    const result=await f.post('汇总');
    assert.match(result,/规则摘要/);
    assert.match(result,/请提交申请/);
    assert.match(f.status.at(-1),/失败/);
    assert.doesNotMatch(result+JSON.stringify(f.status),/sensitive|fake-credential|sk-test/);
    await f.post('汇总');
    assert.equal(f.calls.length,1);
  }
});

test('对话携带摘录和前文，按先后回答，问答不写入消息，退出清空上下文并恢复收录',async t=>{
  const f=fixture(t,()=>format('先完成【群1】的申请。'));
  await f.collect();
  await f.post('切换 1');
  assert.equal(await f.post('使用AI','stranger'),undefined);
  assert.equal(f.state.chatActive,undefined);
  assert.match(await f.post('使用AI'),/已进入 AI 对话/);
  assert.equal(f.calls.length,0);
  assert.equal(await f.post('结束','stranger'),undefined);
  const [a,b]=await Promise.all([f.post('课程群的事怎么安排？验证码 123456'),f.post('那我只有半小时呢？')]);
  assert.match(a,/【课程群】/);
  assert.match(b,/先完成/);
  assert.equal(f.calls.length,2);
  const input=f.calls[1].body.input;
  assert.equal(f.calls[1].body.model,defaultChatModel);
  assert.equal(f.calls[1].body.model,'gpt-6.2-sol');
  assert.equal(f.calls[1].body.reasoning.effort,'low');
  assert.equal(f.calls[1].body.store,false);
  assert.equal(f.calls[1].body.tools,undefined);
  assert.equal(JSON.parse(input[0].content).messages.length,4);
  assert.deepEqual(input.map(m=>m.role),['user','user','assistant','user']);
  assert.match(input[1].content,/【群1】/);
  assert.match(input[2].content,/先完成/);
  assert.match(input[3].content,/半小时/);
  assert.doesNotMatch(JSON.stringify(input),/课程群|123456|sk-test|13900000001/);
  assert.doesNotMatch(JSON.stringify(f.state),/半小时|怎么安排|先完成/);
  assert.equal(f.state.rows.length,3);
  assert.match(await f.post('任务'),/请提交申请/);
  assert.equal(f.calls.length,2);
  assert.match(await f.post('汇总 我刚才的建议'),/先完成/);
  assert.equal(f.calls.length,3);
  assert.match(await f.post('关闭'),/清空本次问答上下文.*恢复群消息收录/);
  assert.equal(f.state.chatActive,false);
  assert.match(await f.post('明天听讲座'),/已收录/);
  await f.post('使用ai');
  await f.post('有新活动吗');
  assert.equal(f.calls.at(-1).body.input.length,2);
  assert.match(f.calls.at(-1).body.input[0].content,/听讲座/);
});

test('关闭立即取消在途及排队问题，重复事件不重复计费',async t=>{
  const started=Promise.withResolvers();
  const f=fixture(t,(body,opts)=>new Promise((_,reject)=>{
    started.resolve();
    opts.signal.addEventListener('abort',()=>reject(new Error('cancelled')),{once:true});
  }));
  await f.collect();
  await f.post('使用AI');
  const a=f.post('先做什么','me','unique');
  await started.promise;
  await f.post('先做什么','me','unique');
  const b=f.post('第二个问题');
  assert.match(await f.post('关闭'),/已结束/);
  await Promise.all([a,b]);
  assert.equal(f.calls.length,1);
  assert.equal(f.calls[0].opts.signal.aborted,true);
  assert.match(f.out.at(-1).content,/已结束/);
  assert.equal(f.status.length,0);
});

test('AI 关闭时不调用，重启后仍在对话模式，失败不转成任务，晚报不受对话影响',async t=>{
  const f=fixture(t,body=>body.text?summary(task):new Response('secret',{status:401}));
  f.disabled=true;
  await f.collect();
  assert.match(await f.post('使用AI'),/暂未启用/);
  assert.match(await f.post('任务'),/关键词/);
  assert.equal(f.calls.length,0);
  f.disabled=false;
  await f.post('使用AI');
  f.start();
  assert.equal(f.chat,true);
  assert.match(await f.post('请帮我整理'),/仍在对话/);
  assert.doesNotMatch(JSON.stringify(f.state),/请帮我整理/);
  f.clock=cut;
  await f.bot.tick();
  assert.match(f.out.at(-1).content,/群消息日报 · AI 整理/);
  assert.equal(f.state.chatActive,true);
  f.disabled=true;
  assert.match(await f.post('我的问题'),/未归档/);
  await f.post('结束');
  assert.equal(f.state.chatActive,false);
});

test('对话覆盖全部历史，超过 180 条和一年仍保留，问答最多保留十轮',async t=>{
  const f=fixture(t,()=>format('建议按顺序处理'));
  await f.post(f.pin);
  await f.post('【课程群】过期摘录');
  f.clock+=370*DAY+10;
  await f.post('【活动群】'+Array.from({length:200},(_,i)=>'安排第'+i+'天的活动').join('\n'));
  await f.post('使用AI');
  for(let i=0;i<12;i++) assert.match(await f.post('第'+i+'次追问'),/AI 生成/);
  const input=f.calls.at(-1).body.input;
  assert.equal(input.length,22);
  assert.equal(input[1].content,'第1次追问');
  const packed=JSON.parse(input[0].content);
  assert.equal(packed.messages.length,201);
  assert.match(packed.messages.at(-1).text,/199/);
  assert.match(input[0].content,/过期摘录/);
  assert.match(packed.messages[0].submitted,/^2026-12-14 20:00:00$/);
});

test('长历史分批提交每条文字，跨批合并证据，任何一批失败不继续生成',async t=>{
  for (const fail of [false,true]){
    const all=[];
    const f=fixture(t,body=>{
      const data=JSON.parse(body.input[0].content);
      if(data.messages) {
        all.push(...data.messages.map(m=>m.id));
        if(fail && data.batch===2)return new Response('',{status:429});
        return format('第'+data.batch+'批证据');
      }
      if(data.evidence?.length>=2)return format('依据合并结果');
      throw new Error('unexpected data');
    });
    await f.post(f.pin);
    for(let batch=0;batch<6;batch++)
      await f.post('【课程群】'+Array.from({length:100},(_,i)=>'第'+i+'项'+'新'.repeat(120)).join('\n'));
    await f.post('使用AI');
    const reply=await f.post('看看过去全部的事情');
    if(fail) {
      assert.match(reply,/未能取得完整/);
      assert.ok(f.calls.every(c=>!JSON.parse(c.body.input[0].content).evidence));
    } else {
      assert.match(reply,/分批检索全部 600 条/);
      assert.deepEqual(all.sort((a,b)=>a-b),Array.from({length:600},(_,i)=>i+1));
    }
  }
});
