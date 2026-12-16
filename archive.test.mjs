import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,writeFileSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {EventEmitter,once} from 'node:events';
import {archive} from './archive.mjs';
import {vault} from './vault.mjs';
import {cloudControl} from './cloud-control.mjs';
import {createAnalyzer} from './openai-digest.mjs';
import {mask,blocked,forDelivery} from './protection.mjs';

function temp(t){
  const root=mkdtempSync(join(tmpdir(),'qq-records-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  return root;
}
const appId='123456';
const time=Date.parse('2024-01-01T00:00:00+08:00');
const initial={owner:'owner',seen:[],current:'课业',last:null,boundAt:time,rows:[
  {group:'课业',at:time-1,items:[{text:'长期保留的第一条',rank:2}]},
  {group:'班会',at:time,items:[{text:'同批文字甲',rank:1},{text:'同批文字乙',rank:0}]}
]};

test('迁移后旧副本清除，日期和关键词可查，删除销毁所选密文和包裹密钥，重开数据库仍不可见',t=>{
  const dir=temp(t), key=randomBytes(32);
  const old=join(dir,'messages-'+appId+'.bin');
  vault(dir,appId,key).write(initial);
  writeFileSync(old+'.new',readFileSync(old));
  const a=archive(dir,appId,key);
  assert.equal(existsSync(old),false);
  assert.equal(existsSync(old+'.new'),false);
  assert.deepEqual(a.loadRows(),initial.rows);
  assert.deepEqual(a.read(),{...initial,rows:[]});
  const file=join(dir,'archive-'+appId+'.sqlite');
  assert.throws(()=>archive(dir,appId,randomBytes(32)));
  const last=a.list({group:'班会',from:'2024-01-01',to:'2024-01-01'});
  assert.equal(last.total,2);
  assert.equal(last.items[0].stamp,'2024-01-01 00:00:00');
  assert.equal(a.list({to:'2023-12-31'}).items[0].stamp,'2023-12-31 23:59:59');
  assert.throws(()=>a.list({from:'2025-02-29'}),{code:400});
  assert.throws(()=>a.list({from:'2025-02-28',to:'2024-01-01'}),{code:400});
  const selected=a.list({query:'文字甲'}).items[0].id;
  const db=new DatabaseSync(file,{readOnly:true});
  const {payload,wrapped}=db.prepare('SELECT payload,wrapped FROM entries WHERE id=?').get(selected);
  db.close();
  const before=readFileSync(file);
  assert.ok(before.includes(payload) && before.includes(wrapped));
  assert.ok(!before.includes('同批文字甲') && !before.includes('班会'));
  assert.throws(()=>a.remove([selected,selected]),{code:400});
  assert.throws(()=>a.remove([selected,'0'.repeat(32)]),{code:409});
  assert.equal(a.list({}).total,3);
  assert.equal(a.remove([selected]),1);
  const after=readFileSync(file);
  for(const item of [payload,wrapped,selected])assert.equal(after.includes(item),false);
  for(const suffix of ['-journal','-shm','-wal'])assert.equal(existsSync(file+suffix),false);
  const reopened=archive(dir,appId,key);
  assert.deepEqual(reopened.list({}).items.map(i=>i.text),['同批文字乙','长期保留的第一条']);
  assert.equal(reopened.remove(reopened.list({}).items.map(i=>i.id)),2);
  assert.equal(reopened.loadRows().length,0);
  assert.equal(reopened.read().owner,'owner');
});

test('独立的每条文字均能分页查找，保留长正文，不能跨机器人删除',t=>{
  const dir=temp(t), key=randomBytes(32);
  const a=archive(dir,appId,key),b=archive(dir,'654321',key);
  a.write({...initial,rows:[{at:time,group:'课业',items:Array.from({length:53},(_,i)=>({text:i+'内容'+'例'.repeat(500),rank:1}))}]});
  const first=a.list({}),second=a.list({page:2}),last=a.list({page:3});
  assert.deepEqual([first.items.length,second.items.length,last.items.length],[25,25,3]);
  assert.ok(first.items[0].text.length>500);
  const target=second.items[2].id;
  assert.throws(()=>b.remove([target]),{code:409});
  assert.equal(a.remove(first.items.map(i=>i.id)),25);
  assert.equal(a.list({}).total,28);
  assert.equal(a.list({}).items[2].id,target);
});

class Fake extends EventEmitter {
  start(signal) {
    this.emit('ready');
    return new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
  }
  async sendText(target,content){this.emit('reply',content);}
}
const response=text=>Response.json({status:'completed',output:[{type:'message',content:[{type:'output_text',text}]}]});
async function running(t,respond) {
  const root=temp(t),f={seq:0,requests:[],labelRequests:[],photos:[],root};
  const make=()=>f.bot=new Fake();
  const ai=(key,options)=>createAnalyzer(key,{...options,readImages:async (images,opts)=>{
    f.photos.push(images);
    if(f.readImages)return f.readImages(images,opts);
    return images.map(()=> 'data:image/png;base64,dGVzdA==');
  },send:async(url,opts)=>{
    const data=JSON.parse(opts.body);
    if(data.text?.format?.name==='message_labels'){
      f.labelRequests.push({data,saved:f.list().items.map(i=>i.text)});
      if(f.labels)return f.labels(data,opts.signal);
      return response(JSON.stringify({labels:JSON.parse(data.input).messages.map(({index,text})=>
        ({index,kind:text.includes('提交')?'任务':'信息',priority:text.includes('提交')?'高':'无'}))}));
    }
    f.requests.push(data);
    return respond(data,opts.signal);
  }});
  const control=f.control=cloudControl(root,make,ai);
  t.after(()=>control.shutdown());
  f.update=(action,body={})=>control.update(action,{...body,revision:control.status().revision});
  f.list=()=>control.manage('archive',{appId,revision:control.status().revision});
  f.remove=items=>control.manage('remove',{appId,revision:control.status().revision,ids:items.map(i=>i.id),confirm:true,erased:f.list().erased});
  f.post=async (content,attachments)=>{
    const messageId='m'+(++f.seq);
    const reply=once(f.bot,'reply',{signal:AbortSignal.timeout(3000)});
    f.bot.emit('message',{}, {content,attachments,kind:'c2c',messageId,senderId:'user',replyTarget:{scope:'c2c',targetId:'user',msgId:messageId}});
    return (await reply)[0];
  };
  await f.update('save',{appId,appSecret:'fake',groups:['课业']});
  await f.post(control.status().binding);
  await f.update('ai',{enabled:true,apiKey:'sk-fake-aaaaaaaaaaaaaaaaaaaaaaaa'});
  return f;
}

test('删除后下一次追问无旧对话、无已删文字，保留已移除分类的历史，暂停仍可管理',async t=>{
  const f=await running(t,()=>response('上一轮答复'));
  const ack=await f.post('请带资料\n周末放假\n'+'长'.repeat(400)+'尾部文字');
  assert.match(ack,/收录时间 \d{4}-\d\d-\d\d \d\d:\d\d:\d\d/);
  assert.match(f.list().items[0].text,/尾部文字/);
  await f.update('save',{appId,appSecret:'',groups:['新群']});
  assert.equal(f.list().items.length,3);
  await f.post('使用AI');
  await f.post('第一轮问题');
  assert.match(f.requests[0].input[0].content,/请带资料/);
  const old=f.list();
  assert.equal(f.remove([old.items[2]]).removed,1);
  assert.throws(()=>f.control.manage('remove',{...old,revision:f.control.status().revision,confirm:true,ids:[old.items[0].id]}),{code:409});
  await f.post('还有什么？');
  const current=f.requests.at(-1).input;
  assert.equal(current.length,2);
  assert.doesNotMatch(JSON.stringify(current),/第一轮问题|上一轮答复|请带资料/);
  assert.match(current[0].content,/周末放假/);
  assert.match(current[0].content,/尾部文字/);
  assert.equal(f.list().total,2);
  await f.post('关闭');
  await f.update('stop');
  f.remove([f.list().items[1]]);
  await f.update('start');
  assert.equal(f.list().total,1);
  assert.equal(f.control.status().binding,'bound');
  await f.update('terminate',{appId,changed:f.list().changed,erased:f.list().erased,confirm:true});
  assert.equal(f.control.status().configured,false);
  assert.equal(f.control.status().aiReady,false);
  assert.equal(existsSync(join(f.root,'archive-'+appId+'.sqlite')),false);
  assert.throws(()=>f.list(),{code:409});
});

test('删除打断正在生成的摘要，阻止使用旧资料回复或重新写入',async t=>{
  const waiting=Promise.withResolvers();
  const f=await running(t,(data,signal)=>new Promise((_,reject)=>{
    waiting.resolve();
    signal.addEventListener('abort',()=>reject(new Error('aborted')),{once:true});
  }));
  await f.post('旧资料\n留下这句');
  const reply=f.post('汇总');
  await waiting.promise;
  f.remove([f.list().items[1]]);
  assert.match(await reply,/重新查询/);
  assert.deepEqual(f.list().items.map(i=>i.text),['留下这句']);
});

test('摘要和追问先经过服务端，AI 不获得私聊路由，回复须由服务器标注、过滤再交给平台',async t=>{
  const flow=[];
  const f=await running(t,body=>{
    const archive=f.list();
    flow.push({before:archive.items.map(i=>i.text),sent:body.input,store:body.store});
    if(body.text)return response(JSON.stringify({items:[{kind:'信息',summary:'教室更改到东楼',
      reason:'',deadline:'',sources:[1],priority:'无'}],more:false}));
    return response('建议提前出发。电话 13800000000');
  });
  assert.equal(f.requests.length,0);
  await f.post('教室改为东楼。');
  assert.equal(f.requests.length,0);
  const digest=await f.post('汇总');
  assert.match(digest,/AI 生成[\s\S]*【课业】教室更改到东楼/);
  await f.post('使用AI');
  const answer=await f.post('如何安排出发？');
  assert.match(answer,/AI 生成[\s\S]*建议提前出发/);
  assert.doesNotMatch(answer,/13800000000/);
  assert.equal(flow.length,2);
  for(const event of flow){
    assert.deepEqual(event.before,['教室改为东楼。']);
    assert.equal(event.store,false);
    assert.match(JSON.stringify(event.sent),/教室改为东楼/);
    assert.doesNotMatch(JSON.stringify(event.sent),/targetId|senderId|messageId|appSecret|replyTarget|sk-fake|课业/);
  }
  assert.equal(f.list().total,1);
});

test('只在本人私聊收录，风险文字不入库，标识符被遮盖，模型输出也经过筛查',async t=>{
  const f=await running(t,()=>response('刷单返利'));
  const example='电话 13800000000 微信号:demo_user QQ 8888888 生日 2000年1月2日，test@example.com';
  assert.doesNotMatch(mask(example),/13800000000|8888888|demo_user|2000|example.com/);
  assert.equal(blocked('刷 单 返 利'),true);
  assert.doesNotMatch(forDelivery('转发刷单返利'),/刷单/);
  assert.match(await f.post('刷单返利'),/未收录/);
  assert.equal(f.list().total,0);
  await f.post('请周四提交。'+example);
  assert.doesNotMatch(f.list().items[0].text,/13800000000|8888888|demo_user|2000|example.com/);
  await f.post('使用AI');
  const reply=await f.post('如何排期？');
  assert.match(reply,/AI 生成/);
  assert.doesNotMatch(reply,/刷单/);
});

test('收录先落库再分类，识别失败可选择重试，标签参与停用 AI 后的查询',async t=>{
  const f=await running(t,()=>response('unused'));
  const ack=await f.post('请提交报名表\n周末开放自习室');
  assert.match(ack,/任务 1 条，信息 1 条/);
  const {saved,data}=f.labelRequests[0];
  assert.equal(data.store,false);
  assert.deepEqual(saved,['周末开放自习室','请提交报名表']);
  assert.doesNotMatch(data.input,/课业|targetId|user|replyTarget/);
  assert.deepEqual(f.list().items.map(i=>[i.kind,i.priority]),[['信息',''],['任务','高']]);
  f.labels=()=>response('{"labels":[]}');
  assert.match(await f.post('请提交材料'),/暂未分类/);
  const item=f.list().items[0];
  assert.equal(item.kind,'未分类');
  const classify=()=>f.control.manage('classify',{appId,ids:[item.id],erased:f.list().erased,revision:f.control.status().revision});
  f.labels=undefined;
  assert.equal((await classify()).updated,1);
  assert.equal(f.list().items[0].priority,'高');
  await f.update('ai',{apiKey:'',enabled:false});
  await assert.rejects(classify(),{code:400});
  const tasks=await f.post('任务');
  assert.match(tasks,/任务 · 高/);
  assert.doesNotMatch(tasks,/自习室/);
  assert.match(await f.post('信息'),/自习室/);
});

test('删除与分类并发时取消，过期分类结果不能使记录恢复',async t=>{
  const wait=Promise.withResolvers(),result=Promise.withResolvers();
  const f=await running(t,()=>response('unused'));
  f.labels=(_data,signal)=>{wait.resolve(signal);return result.promise;};
  const ack=f.post('请提交调研表');
  const signal=await wait.promise;
  const item=f.list().items[0];
  const retry=f.control.manage('classify',{appId,ids:[item.id],erased:f.list().erased,revision:f.control.status().revision});
  await assert.rejects(retry,{code:409});
  f.remove([item]);
  assert.equal(signal.aborted,true);
  result.resolve(response('{"labels":[{"index":1,"kind":"任务","priority":"高"}]}'));
  assert.match(await ack,/已更新/);
  assert.equal(f.list().total,0);
});

test('自然语言指令只自动执行可验证查询，低置信度提示重输，明确正文保留原句',async t=>{
  let prediction={intent:'任务',group:1,period:0,confidence:.97};
  const f=await running(t,body=>{
    if(body.text.format.name==='command_intent')return response(JSON.stringify(prediction));
    return response(JSON.stringify({items:[{kind:'任务',summary:'提交表格',priority:'高',reason:'今天截止',deadline:'',sources:[1]}],more:false}));
  });
  await f.post('请提交表格');
  assert.match(await f.post('查看课业的任务'),/AI 识别为“任务 1”[\s\S]*提交表格/);
  assert.deepEqual(f.requests.map(r=>r.text.format.name),['command_intent']);
  prediction={intent:'任务',group:0,period:0,confidence:.51};
  assert.match(await f.post('帮我看看今天要做什么'),/重新输入/);
  prediction={...prediction,intent:'使用AI',confidence:.98};
  assert.match(await f.post('打开 AI 模式'),/尚未执行/);
  assert.equal(f.control.status().chatActive,false);
  assert.match(await f.post('/清空记录'),/未执行/);
  assert.equal(f.list().total,1);
  assert.match(await f.post('【课业】打开 AI 模式'),/已收录/);
  assert.equal(f.list().items[0].text,'打开 AI 模式');
  assert.equal(f.requests.length,3);
});

const photos=[{content_type:'image/png',url:'https://multimedia.nt.qq.com.cn/download?sign=sensitive'}];
test('图文收录用摘要模型，图片只在服务器中转，独立保存受保护的文字、标签和优先级',async t=>{
  const f=await running(t,()=>response(JSON.stringify({items:[
    {text:'请交实验报告',kind:'任务',priority:'中'},
    {text:'改在东楼，电话13800000000',kind:'信息',priority:'无'}
  ]})));
  await f.update('ai',{enabled:true,apiKey:'',summaryModel:'gpt-5.4-mini',chatModel:'gpt-6-luna'});
  const reply=await f.post('【课业】下周安排 13900000000',photos);
  assert.match(reply,/AI 识图[\s\S]*任务 · 中[\s\S]*东楼/);
  assert.doesNotMatch(reply,/13800000000|13900000000/);
  assert.equal(f.photos.length,1);
  assert.equal(f.requests.length,1);
  const body=f.requests[0];
  assert.equal(body.model,'gpt-5.4-mini');
  assert.equal(body.store,false);
  assert.equal(body.text.format.name,'image_notes');
  assert.equal(body.input[0].content[1].type,'input_image');
  assert.match(body.input[0].content[1].image_url,/^data:image\/png;base64,/);
  assert.doesNotMatch(JSON.stringify(body),/sensitive|multimedia|13900000000|课业/);
  const saved=f.list().items;
  assert.deepEqual(saved.map(i=>[i.kind,i.priority]),[['信息',''],['任务','中'],['信息','']]);
  assert.equal(new Set(saved.map(i=>i.stamp)).size,1);
  assert.doesNotMatch(JSON.stringify(saved),/sensitive|base64|multimedia|13800000000|13900000000/);
  assert.equal(f.remove([saved[1]]).removed,1);
  assert.doesNotMatch(JSON.stringify(f.list()),/实验报告/);
});

test('聊天只在本轮使用图片，后续只保留文字问答。关闭清空并恢复归档',async t=>{
  const f=await running(t,()=>response('图中有三项任务'));
  await f.update('ai',{enabled:true,apiKey:'',chatModel:'gpt-5.4-mini'});
  await f.post('使用AI');
  assert.match(await f.post('',photos),/图中有三项/);
  assert.equal(f.requests[0].model,'gpt-5.4-mini');
  assert.equal(f.requests[0].input.at(-1).content[1].type,'input_image');
  await f.post('先做哪项');
  const second=JSON.stringify(f.requests[1].input);
  assert.match(second,/图中有三项/);
  assert.doesNotMatch(second,/input_image|base64|sensitive/);
  await f.post('关闭');
  await f.post('使用AI');
  await f.post('重新开始');
  assert.doesNotMatch(JSON.stringify(f.requests[2].input),/图中有三项|本轮附图/);
  assert.equal(f.list().total,0);
});

test('禁用、未选择群、图片不可读或被拦截时不误存，图文独立保留文字',async t=>{
  const f=await running(t,()=>response('{"items":[{"kind":"信息","text":"刷单返利","priority":"无"}]}'));
  await f.update('ai',{enabled:false,apiKey:''});
  assert.match(await f.post('说明文字',photos),/AI 未启用/);
  assert.equal(f.photos.length,0);
  assert.equal(f.list().total,1);
  await f.update('ai',{enabled:true,apiKey:''});
  assert.match(await f.post('【不存在】',photos),/未保存/);
  assert.equal(f.photos.length,0);
  assert.match(await f.post('[图片]',photos),/未能提取/);
  assert.equal(f.list().total,1);
  f.readImages=()=>{throw new Error('QQ image unavailable');};
  assert.match(await f.post('请提交清单',photos),/已收录[\s\S]*未能提取/);
  assert.equal(f.list().items[0].priority,'高');
  assert.equal(f.requests.length,1);
});

test('删除会打断在途图片处理，迟到结果不写回也不发给用户',async t=>{
  const wait=Promise.withResolvers(),result=Promise.withResolvers();
  const f=await running(t,(_data,signal)=>{wait.resolve(signal);return result.promise;});
  const reply=f.post('附图资料',photos);
  const signal=await wait.promise;
  f.remove([f.list().items[0]]);
  assert.equal(signal.aborted,true);
  result.resolve(response('{"items":[{"kind":"信息","priority":"无","text":"过期内容"}]}'));
  assert.doesNotMatch(await reply,/过期内容/);
  assert.equal(f.list().total,0);
});

test('对话中关闭会中断尚未完成的图片下载，不提交图片也不归档',async t=>{
  const wait=Promise.withResolvers(),late=Promise.withResolvers();
  const f=await running(t,()=>response('不应访问模型'));
  f.readImages=(_images,{signal})=>{wait.resolve(signal);return late.promise;};
  await f.post('使用AI');
  const replies=[];
  f.bot.on('reply',text=>replies.push(text));
  f.bot.emit('message',{}, {content:'看图',attachments:photos,kind:'c2c',messageId:'photo',senderId:'user',
    replyTarget:{scope:'c2c',targetId:'user',msgId:'photo'}});
  const signal=await wait.promise;
  await f.post('关闭');
  assert.equal(signal.aborted,true);
  late.resolve(['data:image/png;base64,dGVzdA==']);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(f.requests.length,0);
  assert.equal(replies.length,1);
  assert.equal(f.list().total,0);
});

const taskDraft={action:'add',source:0,group:1,text:'周五交报告',kind:'任务',priority:'高'};
const noticeDraft={action:'add',source:0,group:1,text:'教室改到东楼',kind:'信息',priority:'无'};
const plan=(...changes)=>response(JSON.stringify({changes,needsDetails:false,reply:''}));
test('AI 可查跨年和已移除科目的历史任务，页内编号匹配展示顺序，删除后网页、问答和列表同步清除',async t=>{
  let clock=time;
  t.mock.method(Date,'now',()=>clock);
  const f=await running(t,()=>response('优先做年度项目。'));
  await f.post('提交旧实验报告');
  clock+=400*86400000;
  await f.update('save',{appId,appSecret:'',groups:['新课程']});
  await f.post('【新课程】提交年度项目\n开课通知');
  await f.post('使用AI');
  const list=await f.post('历史任务');
  assert.match(list,/1\. .*新课程.*\n提交年度项目[\s\S]*2\. .*课业.*\n提交旧实验报告/);
  assert.equal(f.requests.length,0);
  assert.match(await f.post('查看历史任务记录，第二条跟第一条哪个更急？'),/优先做年度项目/);
  const call=f.requests.at(-1);
  assert.equal(call.text,undefined);
  const context=JSON.parse(call.input[0].content);
  assert.equal(context.taskCount,2);
  assert.equal(context.messages[0].text,'提交旧实验报告');
  assert.deepEqual(context.taskPage,[{position:1,id:2},{position:2,id:1}]);
  for(const item of f.list().items)assert.ok(!call.input[0].content.includes(item.id));
  const before=f.list();
  const preview=await f.post('删除第2条任务');
  assert.match(preview,/尚未删除[\s\S]*课业.*2024-01-01.*高优先级\n提交旧实验报告[\s\S]*确认删除/);
  assert.doesNotMatch(preview,/年度项目|开课通知/);
  assert.match(await f.post('确认保存'),/没有删除/);
  assert.deepEqual(f.list(),before);
  const receipt=await f.post('确认删除');
  assert.match(receipt,/永久删除 1 条任务/);
  assert.doesNotMatch(receipt,/旧实验报告/);
  assert.equal(f.control.status().chatActive,true);
  assert.equal(f.list().erased,before.erased+1);
  assert.equal(f.list().changed,before.changed+1);
  assert.deepEqual(f.list().items.map(i=>i.text),['开课通知','提交年度项目']);
  assert.match(await f.post('确认删除'),/没有有效/);
  assert.match(await f.post('删除任务 1'),/请先发/);
  assert.equal(f.requests.length,1);
  await f.post('还有什么待办？');
  const after=f.requests.at(-1).input;
  assert.equal(after.length,2);
  assert.deepEqual(JSON.parse(after[0].content).taskPage,[]);
  assert.doesNotMatch(JSON.stringify(after),/旧实验报告|哪个更急/);
  assert.doesNotMatch(await f.post('历史任务'),/旧实验报告/);
});

test('删除预览须送达本人，预览发送中、非本人、重放和迟到的确认不能删除',async t=>{
  const f=await running(t,()=>response('unused'));
  await f.post('提交时间表');
  await f.post('使用AI');
  await f.post('历史任务');
  const send=f.bot.sendText.bind(f.bot),seen=Promise.withResolvers(),delivery=Promise.withResolvers();
  f.bot.sendText=async(target,content)=>{
    if(content.includes('尚未删除')){
      seen.resolve();
      await delivery.promise;
      throw Error('模拟发送失败');
    }
    return send(target,content);
  };
  const event=(content,messageId,senderId='user')=>f.bot.emit('message',{},
    {content,messageId,senderId,kind:'c2c',replyTarget:{scope:'c2c',targetId:senderId,msgId:messageId}});
  event('删除任务 1','preview');
  await seen.promise;
  assert.match(await f.post('确认删除'),/没有有效/);
  const earlyId='m'+f.seq;
  delivery.resolve();
  await new Promise(resolve=>setImmediate(resolve));
  assert.match(await f.post('确认删除'),/没有有效/);
  f.bot.sendText=send;
  assert.match(await f.post('删除任务 1'),/删除预览/);
  event('确认删除','stranger-event','other');
  event('确认删除',earlyId);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(f.list().total,1);
  f.remove(f.list().items);
  assert.match(await f.post('确认删除'),/没有有效/);
  assert.equal(f.list().erased,1);
});

test('按内容匹配只接受独立的来源列表，信息和伪造字段拒绝，取消与确认保存不会删除',async t=>{
  let match;
  const f=await running(t,body=>body.text?.format.name==='task_deletion'?response(JSON.stringify(match)):response('已删除任务'));
  await f.post('提交申请\n讲座活动\n提交报告');
  await f.post('使用AI');
  for(match of [{sources:[2]},{sources:[1,2]},{sources:[1,3],text:'伪造'},{sources:[9]},{sources:[]}]){
    assert.match(await f.post('请删除课业的提交申请任务'),/未删除/);
    assert.match(await f.post('确认删除'),/没有有效/);
  }
  match={sources:[1,3]};
  assert.match(await f.post('删除课业的提交申请和提交报告两条任务'),/提交申请[\s\S]*提交报告/);
  assert.equal(f.requests.at(-1).text.format.name,'task_deletion');
  assert.doesNotMatch(JSON.stringify(f.requests.at(-1).input),/课业/);
  await f.post('取消');
  assert.match(await f.post('确认删除'),/没有有效/);
  assert.equal(f.list().total,3);
  assert.doesNotMatch(await f.post('不要删除任务'),/已删除任务|删除预览/);
  assert.equal(f.requests.at(-1).text,undefined);
  await f.post('删除课业的提交申请和提交报告两条任务');
  assert.match(await f.post('确认删除'),/永久删除 2 条任务/);
  assert.deepEqual(f.list().items.map(i=>i.text),['讲座活动']);
});

test('列表和删除预览分别过期，附件、关闭、网页重分类和普通新问题不能导致误删',async t=>{
  let clock=time;
  t.mock.method(Date,'now',()=>clock);
  const f=await running(t,()=>response('可以先做作业。'));
  await f.post('提交表格');
  await f.post('使用AI');
  await f.post('任务');
  clock+=300000;
  assert.match(await f.post('删除任务 1'),/请先发/);
  const preview=async()=>{
    await f.post('任务');
    assert.match(await f.post('删除任务 1'),/尚未删除/);
  };
  await preview();
  clock+=300000;
  assert.match(await f.post('确认删除'),/没有有效/);
  for(const action of ['取消','关闭','先做什么？','任务','退出','带附件']){
    await preview();
    if(action==='带附件')await f.post('确认删除',[{content_type:'text/plain'}]);
    else await f.post(action);
    assert.match(await f.post('确认删除'),/没有有效/);
    if(action==='关闭')await f.post('使用AI');
  }
  assert.match(await f.post('删除提交表格的任务',photos),/本次未删除/);
  assert.equal(f.photos.length,0);
  await preview();
  const {items,erased}=f.list();
  f.labels=()=>response('{"labels":[{"index":1,"kind":"信息","priority":"无"}]}');
  await f.control.manage('classify',{appId,ids:[items[0].id],erased,revision:f.control.status().revision});
  assert.match(await f.post('确认删除'),/未能删除/);
  assert.equal(f.list().items[0].kind,'信息');
  assert.equal(f.list().erased,erased);
});

test('QQ 和网页共用持久化分类，摘要模型报中不能覆盖已保存的高，即使有新的低优先级记录',async t=>{
  const f=await running(t,()=>response(JSON.stringify({items:[
    {kind:'任务',priority:'中',reason:'误判',summary:'误报中优先级',deadline:'',sources:[1]}
  ],more:false})));
  f.labels=()=>response(JSON.stringify({labels:['高','中','低'].map((priority,i)=>({index:i+1,kind:'任务',priority})).reverse()}));
  await f.post('今晚必须提交实验报告\n本月阅读计划\n有空再做练习');
  const {data}=f.labelRequests[0];
  assert.match(data.instructions,/硬性截止.*为高.*为中.*为低/);
  assert.match(JSON.parse(data.input).now,/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
  assert.deepEqual(f.list().items.map(x=>x.priority),['低','中','高']);
  const tasks=await f.post('任务');
  assert.match(tasks,/任务 · 高\n今晚必须提交实验报告[\s\S]*任务 · 中\n本月阅读计划[\s\S]*任务 · 低\n有空再做练习/);
  assert.doesNotMatch(await f.post('信息'),/实验报告|阅读计划|做练习/);
  assert.equal(f.requests.length,0);
  const summary=await f.post('汇总');
  assert.match(summary,/任务 · 高\n今晚必须提交实验报告/);
  assert.doesNotMatch(summary,/误报|误判/);
  assert.equal(f.requests.length,1);
  assert.equal(await f.post('任务'),tasks);
  const {items,erased}=f.list();
  await f.control.manage('classify',{appId,ids:items.map(i=>i.id),erased,revision:f.control.status().revision});
  assert.deepEqual(JSON.parse(f.labelRequests[1].data.input).messages.map(m=>m.text),items.map(i=>i.text).reverse());
  assert.equal(await f.post('任务'),tasks);
});

test('明确调高或降低时按用户要求保留长正文，确认后回执、网页、QQ 和下一次追问的等级一致',async t=>{
  const text='提交实验报告'+'长'.repeat(720)+'保留结尾';
  const f=await running(t,body=>{
    if(body.text?.format.name!=='archive_plan')return response('建议先做实验。');
    const raw=JSON.stringify({changes:[{...taskDraft,action:'edit',source:1,priority:'中',text:'误改正文'}],
      reply:'已帮你修改',needsDetails:false});
    return Response.json({status:'completed',output:[{type:'message',content:[
      {type:'output_text',text:raw.slice(0,12)},{type:'output_text',text:raw.slice(12)}]}]});
  });
  f.labels=()=>response('{"labels":[{"index":1,"kind":"任务","priority":"中"}]}');
  await f.post(text);
  const original=f.list().items[0];
  await f.post('使用AI');
  for(const [question,level] of [['把实验报告优先级改到高','高'],['降低实验报告的优先级','低']]){
    const preview=await f.post(question);
    assert.match(preview,new RegExp('尚未保存[\\s\\S]+新 · 任务 · '+level+'优先级.*正文不变'));
    assert.doesNotMatch(preview,/已帮你修改|误改正文/);
    assert.notEqual(f.list().items[0].priority,level);
    assert.match(await f.post('确认保存'),new RegExp('已保存 1 条[\\s\\S]*任务 · '+level+'优先级.*实验报告'));
    const fresh=f.list().items[0];
    assert.deepEqual([fresh.priority,fresh.id,fresh.text],[level,original.id,text]);
    const calls=f.requests.length;
    assert.match(await f.post('任务 1'),new RegExp('任务 · '+level+'（1/2）'));
    assert.equal(f.requests.length,calls);
    await f.post('先做什么？');
    assert.equal(JSON.parse(f.requests.at(-1).input[0].content).messages[0].priority,level);
  }
  await f.post('关闭');
  assert.match(await f.post('任务'),/任务 · 低（1\/2）\n提交实验报告[\s\S]*保留结尾/);
  assert.equal(f.labelRequests.length,1);
});

test('普通对话、缺少变更和要求澄清时不能伪称已保存，未确认不落库',async t=>{
  let detail=false;
  const fake='已将实验报告优先级调整为高，保存成功。';
  const f=await running(t,body=>body.text?.format.name==='archive_plan'?
    response(JSON.stringify({reply:fake,changes:[],needsDetails:detail})):response(fake));
  await f.post('实验报告通知');
  const before=f.list().items;
  await f.post('使用AI');
  for(const question of ['现在是什么级别？','别调整优先级','把报告改成任务','把优先级调高']){
    detail=question.endsWith('调高');
    const reply=await f.post(question);
    assert.match(reply,/本轮未写入记录/);
    assert.doesNotMatch(reply,/保存成功|已将实验报告/);
    assert.match(await f.post('确认保存'),/没有有效/);
    assert.deepEqual(f.list().items,before);
  }
  assert.deepEqual(f.requests.map(r=>r.text?.format.name),[undefined,undefined,'archive_plan','archive_plan']);
  assert.doesNotMatch(JSON.stringify(f.requests.at(-1).input),/已将实验报告/);
});

test('只改正文时任务保留后台已有等级，“高数”不表示高优先级',async t=>{
  const f=await running(t,()=>plan({...taskDraft,action:'edit',source:1,priority:'高',text:'高数第二章'}));
  f.labels=()=>response('{"labels":[{"index":1,"kind":"任务","priority":"低"}]}');
  await f.post('做练习');
  await f.post('使用AI');
  assert.match(await f.post('把做练习改为高数第二章'),/新 · 任务 · 低优先级.*高数第二章/);
  assert.match(await f.post('确认保存'),/低优先级/);
  assert.equal(f.list().items[0].priority,'低');
});

test('对话可按要求批量新增，确认前零写入，帮助不影响草稿，确认后可查询且不重复保存',async t=>{
  const f=await running(t,body=>body.text?.format.name==='archive_plan'?plan(taskDraft,noticeDraft):response('先做报告'));
  await f.post('使用AI');
  await f.post('我该先做什么？');
  const preview=await f.post('把你刚才的建议记为任务，把教室改到东楼存为信息');
  assert.match(preview,/尚未保存[\s\S]*课业[\s\S]*周五交报告[\s\S]*信息[\s\S]*东楼[\s\S]*确认保存/);
  assert.equal(f.list().total,0);
  const call=f.requests.at(-1);
  assert.equal(call.text.format.strict,true);
  assert.equal(call.model,f.control.status().chatModel);
  assert.equal(call.store,false);
  assert.equal(JSON.parse(call.input[0].content).currentGroup,1);
  assert.match(call.input.at(-2).content,/先做报告/);
  assert.match(await f.post('帮助'),/确认保存/);
  assert.match(await f.post('确认保存'),/已保存 2 条/);
  assert.match(await f.post('确认保存'),/没有有效/);
  assert.equal(f.requests.length,2);
  assert.equal(f.labelRequests.length,0);
  const items=f.list().items;
  assert.deepEqual(items.map(i=>[i.group,i.kind,i.priority,i.text]),[
    ['课业','信息','','教室改到东楼'],['课业','任务','高','周五交报告']]);
  await f.post('还有哪些事情？');
  const input=f.requests.at(-1).input;
  assert.match(input.at(-2).content,/已确认/);
  assert.equal(JSON.parse(input[0].content).messages.length,2);
  assert.doesNotMatch(JSON.stringify(input),new RegExp('课业|'+items[0].id+'|'+items[1].id));
  await f.post('关闭');
  await f.update('ai',{enabled:false,apiKey:''});
  assert.match(await f.post('任务'),/周五交报告/);
  assert.match(await f.post('信息'),/东楼/);
});

test('对话编辑可以改正文、分类和优先级，保留原编号、所属科目和时间，后续读取新值',async t=>{
  const edit={...taskDraft,action:'edit',source:1,text:'周六交报告'};
  const f=await running(t,body=>body.text?.format.name==='archive_plan'?plan(edit):response('周六'));
  await f.post('周五有报告会');
  const original=f.list().items[0];
  assert.equal(original.kind,'信息');
  await f.post('使用AI');
  const preview=await f.post('把周五报告会的信息改成高优先级任务，周六交报告');
  assert.match(preview,/原 · 信息.*周五有报告会[\s\S]*新 · 任务.*高.*周六交报告/);
  assert.doesNotMatch(JSON.stringify(f.requests),new RegExp(original.id));
  assert.deepEqual(f.list().items[0],original);
  assert.match(await f.post('确认保存'),/修改 1 条/);
  const fresh=f.list().items[0];
  assert.deepEqual([fresh.at,fresh.group,fresh.id],[original.at,original.group,original.id]);
  assert.deepEqual([fresh.kind,fresh.text,fresh.priority],['任务','周六交报告','高']);
  assert.match(fresh.editedStamp,/^\d{4}-\d\d-\d\d /);
  await f.post('现在什么时候交？');
  const data=JSON.parse(f.requests.at(-1).input[0].content);
  assert.equal(data.messages[0].edited,fresh.editedStamp);
  assert.equal(data.messages[0].text,'周六交报告');
  assert.doesNotMatch(JSON.stringify(data),/周五/);
});

test('未选科目时对话中可先问清科目，再生成预览；只允许在配置的科目中新增',async t=>{
  let seq=0;
  const f=await running(t,()=>++seq===1?
    response(JSON.stringify({reply:'要放在哪个科目？',needsDetails:true,changes:[]})):plan(taskDraft));
  await f.post('退出');
  await f.post('使用AI');
  assert.match(await f.post('新增任务，周五交报告'),/哪个科目/);
  assert.match(await f.post('课业'),/确认保存/);
  assert.match(await f.post('确认保存'),/新增 1 条/);
  assert.doesNotMatch(JSON.stringify(f.requests),/课业/);
  assert.match(await f.post('新增任务，周五交报告'),/无法核对/);
  assert.match(await f.post('给课业再新增一项任务'),/确认保存/);
  assert.match(await f.post('取消'),/取消/);
  assert.equal(f.list().total,1);
});

test('取消、退出、切换问题、关闭、停用和删除让旧预览失效，确认不会变成普通收录',async t=>{
  const f=await running(t,body=>body.text?.format.name==='archive_plan'?plan(taskDraft):response('今天有空'));
  await f.post('原有资料');
  await f.post('使用AI');
  for(const command of ['取消','今天有空吗','退出','关闭','删除','停用']){
    assert.match(await f.post('给课业添加一个任务，周五交报告'),/确认保存/);
    if(command==='删除')f.remove(f.list().items);
    else if(command==='停用')await f.update('ai',{apiKey:'',enabled:false});
    else await f.post(command);
    assert.match(await f.post('确认保存'),/没有有效/);
    assert.doesNotMatch(JSON.stringify(f.list().items),/周五|确认保存/);
    if(command==='关闭')await f.post('使用AI');
  }
});

test('对话中拒绝错误编号、错科目、输入异常、篡改字段和删除动作，不把模型输出当指令',async t=>{
  let change;
  const f=await running(t,()=>plan(change));
  await f.post('原有资料');
  await f.post('使用AI');
  for(const fake of [{action:'edit',source:4},{action:'edit',source:1,group:2},{action:'delete'},
    {id:'伪造'},{group:-1},{priority:'无'},{text:'刷单返利'},{text:' '},{text:'长'.repeat(601)}]) {
    change={...taskDraft,...fake};
    assert.match(await f.post('修改原有资料'),/未保存/);
    assert.match(await f.post('确认保存'),/没有有效/);
  }
  assert.deepEqual(f.list().items.map(i=>i.text),['原有资料']);
});

test('分类与编辑冲突时不会被迟到的分类改写，快照已变化时拒绝旧编辑',async t=>{
  const edit={...taskDraft,action:'edit',source:1};
  const f=await running(t,()=>plan(edit));
  await f.post('消息原文');
  const item=f.list().items[0];
  await f.post('使用AI');
  const classify=()=>f.control.manage('classify',{appId,ids:[item.id],erased:f.list().erased,revision:f.control.status().revision});
  const gate=Promise.withResolvers();
  f.labels=()=>gate.promise;
  assert.match(await f.post('改为任务'),/确认保存/);
  const pending=classify();
  assert.match(await f.post('确认保存'),/未能保存/);
  assert.match(await f.post('改为任务'),/确认保存/);
  gate.resolve(response('{"labels":[{"index":1,"kind":"任务","priority":"低"}]}'));
  await pending;
  assert.match(await f.post('确认保存'),/未能保存/);
  assert.equal(f.list().items[0].text,'消息原文');
  assert.equal(f.list().items[0].priority,'低');
});

test('图文和对话中的跨科目新增只在确认后执行，不切换当前科目；同批修改不能移到其他科目',async t=>{
  let draft={...taskDraft,group:2};
  const f=await running(t,()=>plan(draft));
  await f.update('save',{appId,appSecret:'',groups:['课业','数学']});
  await f.post('切换 1');
  await f.post('使用AI');
  assert.match(await f.post('把图中的作业添加到数学的任务里',photos),/新增【数学】/);
  const request=f.requests.at(-1);
  assert.equal(request.input.at(-1).content[1].type,'input_image');
  assert.doesNotMatch(JSON.stringify(request),/课业|数学|sensitive/);
  assert.equal(f.list().total,0);
  await f.post('确认保存');
  assert.equal(f.list().items[0].group,'数学');
  draft={...noticeDraft,action:'edit',source:1,group:1};
  assert.match(await f.post('把这条作业的内容改成信息'),/未保存/);
  await f.post('关闭');
  assert.match(await f.post('状态'),/当前群 · 课业/);
  assert.equal(f.list().items[0].group,'数学');
});
