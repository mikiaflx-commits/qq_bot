import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {ServerResponse} from 'node:http';
import {Readable} from 'node:stream';
import {setImmediate as settle} from 'node:timers/promises';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DAY,defaultPushTime,validPushTime,dayStart,evening,latestCutoff} from './digest.mjs';
import {createAssistant} from './assistant.mjs';
import {cloudControl} from './cloud-control.mjs';
import {dashboard} from './cloud.mjs';
import {passwordHash} from './web-auth.mjs';

const midnight=Date.parse('2026-12-31T16:00:00Z'); // 北京时间 2027 年元旦零点
const minute=60000,hour=60*minute;
const invalidTimes=[undefined,null,0,840,false,{},['08:00'],'','8:00','08:0','08:60','24:00',
  '99:99','-1:00','08:00:00','08:00Z',' 08:00','08:00 ','08:00\n','０８:００','08：00'];

test('严格校验 HH:mm，北京时间按自然日跨年，默认仍在 21:00 切换日报区间',()=>{
  assert.equal(defaultPushTime,'21:00');
  assert.equal(dayStart(midnight-1),midnight-DAY);
  assert.equal(dayStart(midnight),midnight);
  assert.equal(dayStart(midnight+DAY-1),midnight);
  assert.equal(evening(midnight),midnight+21*hour);
  assert.equal(latestCutoff(midnight),midnight-3*hour);
  for(const value of invalidTimes)assert.equal(validPushTime(value),false);
  for(let m=0;m<1440;m++){
    const time=[Math.floor(m/60),m%60].map(n=>String(n).padStart(2,'0')).join(':');
    const cut=midnight+m*minute;
    assert.equal(validPushTime(time),true);
    assert.equal(evening(midnight+13*hour,time),cut);
    assert.equal(latestCutoff(cut-1,time),cut-DAY);
    assert.equal(latestCutoff(cut,time),cut);
  }
});

const incoming=(content,id)=>({kind:'c2c',senderId:'owner',messageId:id,content,
  replyTarget:{scope:'c2c',targetId:'owner',msgId:id}});
function fixture(rows=[]){
  const f={now:midnight,pushes:[],schedule:{pushTime:'21:00',changedAt:0}};
  let state={owner:'owner',boundAt:midnight-10*DAY,current:'课程',rows,seen:[],last:null};
  const store={read:()=>structuredClone(state),write:next=>{state=structuredClone(next);}};
  let reply,seq=0,bot;
  f.restart=()=>{
    bot=createAssistant({groups:['课程'],store,now:()=>f.now,getSchedule:()=>f.schedule,
      send:async(target,content)=>{
        if(target.msgId)reply=content;
        else {
          f.pushes.push(content);
          await f.delivery?.();
        }
      }});
    bot.connected();
  };
  f.change=pushTime=>{f.schedule={pushTime,changedAt:f.now};};
  f.tick=()=>bot.tick();
  f.post=async content=>{
    reply=undefined;
    await bot.receive(incoming(content,String(++seq)));
    return reply;
  };
  f.restart();
  return f;
}

test('23:59 后调整至次日零点可推送，已发当日改晚或重启都不重复',async()=>{
  const f=fixture();
  f.now=midnight-minute-1;
  f.change('23:59');
  await f.tick();
  assert.equal(f.pushes.length,0);
  f.now++;
  await Promise.all([f.tick(),f.tick()]);
  assert.equal(f.pushes.length,1);
  f.now=midnight-1;
  f.change('00:00');
  f.now=midnight;
  await f.tick();
  assert.equal(f.pushes.length,2);
  assert.match(f.pushes[1],/12-31 00:00.*01-01 00:00/);
  f.now+=hour;
  f.change('06:07');
  f.restart();
  f.now=midnight+7*hour;
  await f.tick();
  assert.equal(f.pushes.length,2);
  f.now+=DAY;
  await f.tick();
  assert.equal(f.pushes.length,3);
  assert.match(f.pushes[2],/01-01 06:07.*01-02 06:07/);
});

test('前日晚报跨年迟到的回执不会覆盖元旦零点的推送状态',async()=>{
  const f=fixture(),receipt=Promise.withResolvers();
  f.delivery=()=>f.pushes.length===1?receipt.promise:undefined;
  f.now=midnight-2*minute;
  f.change('23:59');
  f.now+=minute;
  const yesterday=f.tick();
  await settle();
  assert.equal(f.pushes.length,1);
  f.now+=30000;
  f.change('00:00');
  f.now=midnight;
  await f.tick();
  receipt.resolve();
  await yesterday;
  f.restart();
  await f.tick();
  assert.equal(f.pushes.length,2);
  assert.match(f.pushes[1],/01-01 00:00/);
});

test('改为当天已过的时间不补发，次日按新时间触发，日报和历史按新分界回溯',async()=>{
  const cut=midnight+8*hour+15*minute;
  const row=(at,text)=>({group:'课程',at,items:[{text,rank:1}]});
  const f=fixture([row(cut-DAY-1,'上一期结尾'),row(cut-DAY,'本期开头'),
    row(cut-1,'本期结尾'),row(cut,'下期开头')]);
  f.now=cut+1;
  assert.match(await f.post('状态'),/21:00/);
  f.change('08:15');
  await f.tick();
  f.restart();
  f.now=midnight+DAY-1;
  await f.tick();
  assert.equal(f.pushes.length,0);
  for(const command of ['状态','帮助'])assert.match(await f.post(command),/08:15/);
  const latest=await f.post('日报'),previous=await f.post('历史 1');
  assert.match(latest,/本期开头/);
  assert.match(latest,/本期结尾/);
  assert.doesNotMatch(latest,/上一期结尾|下期开头/);
  assert.match(previous,/上一期结尾/);
  assert.doesNotMatch(previous,/本期开头|本期结尾|下期开头/);
  f.now=cut+DAY-1;
  await f.tick();
  assert.equal(f.pushes.length,0);
  f.now++;
  await f.tick();
  assert.equal(f.pushes.length,1);
  assert.match(f.pushes[0],/下期开头/);
  assert.doesNotMatch(f.pushes[0],/本期结尾/);
  assert.equal(await f.post('历史 1'),latest);
});

function directory(t){
  const root=mkdtempSync(join(tmpdir(),'qq-schedule-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  return root;
}

test('保存时间无需重连，运行中的机器人实时采用新时间，重启后保留绑定、设置和去重状态',async t=>{
  let now=midnight+7*hour,starts=0,bot;
  t.mock.method(Date,'now',()=>now);
  const root=directory(t),pushes=[];
  function makeBot(){
    bot=new EventEmitter();
    bot.start=signal=>{
      starts++;
      bot.emit('ready');
      return new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
    };
    bot.sendText=async(target,content)=>{if(!target.msgId)pushes.push(content);};
    return bot;
  }
  let control=cloudControl(root,makeBot);
  t.after(()=>control.shutdown());
  const old=await control.update('save',{appId:'456789',appSecret:'example',groups:['课程'],revision:0});
  assert.equal(old.pushTime,'21:00');
  bot.emit('message',{},incoming(old.binding,'bind'));
  await settle();
  assert.equal(control.status().binding,'bound');
  const changed=await control.update('schedule',{pushTime:'07:03',revision:old.revision});
  assert.equal(changed.pushTime,'07:03');
  assert.equal(changed.binding,'bound');
  assert.equal(starts,1);
  now+=3*minute;
  bot.emit('resumed');
  await settle();
  assert.equal(pushes.length,1);
  assert.match(pushes[0],/07:03/);
  await control.shutdown();
  control=cloudControl(root,makeBot);
  await settle();
  assert.equal(control.status().pushTime,'07:03');
  assert.equal(control.status().binding,'bound');
  assert.equal(starts,2);
  assert.equal(pushes.length,1);
  now=midnight+DAY+11*hour;
  await control.update('schedule',{pushTime:'10:01',revision:changed.revision});
  await control.shutdown();
  control=cloudControl(root,makeBot);
  await settle();
  assert.equal(pushes.length,1);
  now+=DAY;
  bot.emit('resumed');
  await settle();
  assert.equal(pushes.length,2);
  assert.match(pushes[1],/10:01/);
});

test('管理接口要求同源登录，拒绝格式错误和旧版本，未配置机器人也能预设时间',async t=>{
  const root=directory(t),control=cloudControl(root,()=>assert.fail('不应启动机器人'));
  const password='temporary-schedule-test',file=join(root,'admin.hash');
  writeFileSync(file,await passwordHash(password));
  const server=dashboard(control,file);
  t.after(()=>control.shutdown());
  // 直接调用 HTTP 处理函数，不监听端口，也不向外部发送请求。
  const [handle]=server.listeners('request'),host='bot.mikiaflx.uk',origin='https://'+host;
  let cookie='';
  async function post(action,body,source=origin){
    const req=Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]),{
      method:'POST',url:'/api/'+action,httpVersionMajor:1,httpVersionMinor:1,
      headers:{host,origin:source,cookie,'content-type':'application/json','x-forwarded-proto':'https',
        'cf-connecting-ip':'mock-client'}
    });
    const res=new ServerResponse(req);
    let result;
    res.end=data=>{result=JSON.parse(data);};
    await handle(req,res);
    const set=res.getHeader('set-cookie');
    if(set)cookie=[set].flat()[0].split(';')[0];
    return {code:res.statusCode,result};
  }
  const edit={pushTime:'00:05',revision:0};
  assert.equal((await post('schedule',edit)).code,401);
  assert.equal((await post('login',{password})).code,200);
  assert.equal((await post('schedule',edit,'https://other.invalid')).code,403);
  for(const pushTime of invalidTimes)assert.equal((await post('schedule',{pushTime,revision:0})).code,400);
  assert.equal(control.status().revision,0);
  const saved=await post('schedule',edit);
  assert.equal(saved.code,200);
  assert.equal(saved.result.pushTime,'00:05');
  assert.equal(saved.result.revision,1);
  assert.equal((await post('schedule',{...edit,pushTime:'08:15'})).code,409);
  assert.equal((await post('schedule',{...edit,revision:1})).result.revision,1);
  assert.equal(control.status().pushTime,'00:05');
});
