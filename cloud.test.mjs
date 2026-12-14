import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {EventEmitter,once} from 'node:events';
import {request} from 'node:http';
import {dashboard} from './cloud.mjs';
import {cloudControl} from './cloud-control.mjs';
import {passwordHash} from './web-auth.mjs';

class Fake extends EventEmitter {
  start(signal) {
    this.emit('ready');
    return new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
  }
}

function temp(t) {
  const root=mkdtempSync(join(tmpdir(),'digest-cloud-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  return root;
}

test('云端管理保存、启动、停止、重启恢复与密文保护',async t=>{
  const dir=temp(t);
  let seen;
  const newBot=cfg=>{seen=cfg.appSecret;return new Fake()};
  const service=cloudControl(dir,newBot);
  t.after(()=>service.shutdown());
  const values={appId:'123456',groups:['课程','活动'],appSecret:'secret-v1',revision:0};
  assert.equal(service.status().phase,'new');
  const active=await service.update('save',values);
  assert.equal(active.phase,'online');
  assert.match(active.binding,/^绑定 /);
  assert.equal(seen,'secret-v1');
  assert.ok(!JSON.stringify(active).includes('secret-v1'));
  assert.ok(!readFileSync(join(dir,'settings/messages-0000.bin')).includes('secret-v1'));
  await assert.rejects(service.update('save',values),{code:409});
  await assert.rejects(service.update('save',{...values,groups:[],revision:1}),{code:400});
  await assert.rejects(service.update('save',{...values,appId:'654321',appSecret:'',revision:1}),{code:400});
  await service.update('save',{...values,appSecret:'',revision:1});
  assert.equal(seen,'secret-v1');
  await service.shutdown();
  const resumed=cloudControl(dir,newBot);
  assert.equal(resumed.status().phase,'online');
  assert.deepEqual(resumed.status().groups,values.groups);
  await resumed.update('stop',{revision:2});
  assert.equal(resumed.status().phase,'stopped');
  await resumed.shutdown();
  const stopped=cloudControl(dir,newBot);
  assert.equal(stopped.status().enabled,false);
  assert.equal(stopped.status().binding,'');
  await stopped.update('start',{revision:3});
  assert.equal(stopped.status().phase,'online');
  await stopped.shutdown();
});

test('管理台 HTTPS 边界、登录、修改密码及退出会话',async t=>{
  const dir=temp(t);
  const password='sample-test-password',next='sample-test-password-next';
  const passFile=join(dir,'admin.hash');
  writeFileSync(passFile,await passwordHash(password));
  const control=cloudControl(dir,()=>new Fake());
  const server=dashboard(control,passFile);
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(async()=>{server.close();await control.shutdown();});
  const host='bot.mikiaflx.uk';
  const call=(path,data,cookie='',headers={})=>new Promise((ok,fail)=>{
    const req=request({host:'127.0.0.1',port:server.address().port,path,method:data?'POST':'GET',headers:{
      host,origin:'https://'+host,'Content-Type':'application/json',cookie,'x-forwarded-proto':'https',...headers}},res=>{
      let body='';
      res.on('data',part=>{body+=part;});
      res.on('end',()=>ok({body,code:res.statusCode,cookie:res.headers['set-cookie']?.[0],csp:res.headers['content-security-policy']}));
    });
    req.on('error',fail);
    req.end(data?JSON.stringify(data):undefined);
  });
  const front=await call('/');
  assert.equal(front.code,200);
  assert.match(front.csp,/connect-src 'self';/);
  assert.doesNotMatch(front.body+(await call('/ui.js')).body,/api\.openai\.com|Authorization:\s*Bearer/);
  assert.equal((await call('/',null,'',{'x-forwarded-proto':'http'})).code,308);
  const signedOut=await call('/api/status');
  assert.equal(signedOut.code,401);
  assert.deepEqual(Object.keys(JSON.parse(signedOut.body)),['error']);
  assert.equal((await call('/private/admin.hash')).code,404);
  assert.equal((await call('/api/save',{})).code,401);
  assert.equal((await call('/api/ai',{})).code,401);
  for (const route of ['archive','remove','terminate'])assert.equal((await call('/api/'+route,{})).code,401);
  assert.equal((await call('/api/login',{password},'',{origin:'https://other.invalid'})).code,403);
  for(const headers of [{origin:'null'},{origin:''},{'Content-Type':'text/plain'}]){
    const refused=await call('/api/login',{password},'',headers);
    assert.equal(refused.code,403);
    assert.equal(JSON.parse(refused.body).error,'请求来源无效。');
    assert.equal(refused.cookie,undefined);
  }
  assert.equal((await call('/api/login',{password:'wrong'})).code,403);
  const login=await call('/api/login',{password});
  assert.equal(login.code,200);
  assert.deepEqual(JSON.parse(login.body),JSON.parse(JSON.stringify(control.status())));
  assert.match(login.cookie,/^__Host-digest=/);
  assert.match(login.cookie,/Secure; HttpOnly; SameSite=Strict/);
  const cookie=login.cookie.split(';')[0];
  assert.equal(JSON.parse(login.body).aiEnabled,false);
  assert.equal(JSON.parse(login.body).aiReady,false);
  const saved=await call('/api/save',{appId:'123456',groups:['课程'],appSecret:'testsecret',revision:0},cookie);
  assert.equal(saved.code,200);
  const archive={appId:'123456',revision:1};
  assert.equal((await call('/api/archive',archive,cookie)).code,200);
  assert.equal((await call('/api/remove',archive,cookie)).code,400);
  assert.equal((await call('/api/terminate',{...archive,password:'wrong'},cookie)).code,403);
  assert.equal((await call('/api/remove',archive,cookie,{origin:'https://unrelated.invalid'})).code,403);
  assert.doesNotMatch(saved.body,/testsecret|appSecret/);
  const ai={apiKey:'sk-test-00000000000000000000',enabled:true,revision:1};
  assert.equal((await call('/api/ai',ai,cookie,{origin:'https://other.invalid'})).code,403);
  const changedAI=await call('/api/ai',ai,cookie);
  assert.equal(changedAI.code,200);
  assert.equal(JSON.parse(changedAI.body).aiEnabled,true);
  assert.doesNotMatch(changedAI.body,/sk-test|apiKey|aiKey|testsecret|appSecret/);
  assert.doesNotMatch((await call('/api/status',null,cookie)).body,/sk-test|apiKey|aiKey|testsecret|appSecret/);
  assert.equal((await call('/api/status',null,cookie)).code,200);
  const changed=await call('/api/password',{password,next},cookie);
  assert.equal(changed.code,200);
  assert.equal((await call('/api/status',null,cookie)).code,401);
  const newer=changed.cookie.split(';')[0];
  assert.equal((await call('/api/logout',{},newer)).code,200);
  assert.equal((await call('/api/status',null,newer)).code,401);
  assert.equal((await call('/api/login',{password})).code,403);
  assert.equal((await call('/api/login',{password:next})).code,200);
});

test('独立保存、轮换、关闭与清除 AI 密钥，QQ 连接和绑定不中断',async t=>{
  const dir=temp(t);
  let bot,requests=0,stops=0,starts=0,usedKey;
  const make=opts=>{
    assert.deepEqual(Object.keys(opts).sort(),['appId','appSecret']);
    starts++;
    bot=new Fake();
    bot.sendText=async(target,body)=>bot.emit('reply',body);
    return bot;
  };
  const fakeAI=(key,{onStatus})=>{
    usedKey=key;
    const answer=async()=>{requests++;onStatus('上次整理成功');return '模拟摘要';};
    answer.stop=()=>stops++;
    return answer;
  };
  const service=cloudControl(dir,make,fakeAI);
  const apiKey='sk-fake-'+('a'.repeat(30));
  const settings={revision:0,apiKey,enabled:false};
  await assert.rejects(service.update('ai',{...settings,apiKey:'',enabled:true}),{code:400});
  await assert.rejects(service.update('ai',{...settings,apiKey:'OPENAI_API_KEY='+apiKey}),{code:400});
  const saved=await service.update('ai',settings);
  assert.equal(saved.aiReady,true);
  assert.equal(saved.aiEnabled,false);
  assert.equal(saved.phase,'new');
  assert.ok(!readFileSync(join(dir,'settings/messages-0000.bin')).includes(apiKey));
  await service.shutdown();
  const next=cloudControl(dir,make,fakeAI);
  t.after(()=>next.shutdown());
  assert.equal(next.status().aiReady,true);
  await next.update('save',{appId:'98765',appSecret:'fake',groups:['课程'],revision:1});
  let seq=0;
  async function post(content){
    const messageId=String(++seq);
    const reply=once(bot,'reply');
    bot.emit('message',{}, {kind:'c2c',content,senderId:'u',messageId,
      replyTarget:{scope:'c2c',targetId:'u',msgId:messageId}});
    return (await reply)[0];
  }
  await post(next.status().binding);
  await post('请提交作业');
  assert.match(await post('汇总'),/提交作业/);
  assert.equal(requests,0);
  await next.update('ai',{apiKey:'',enabled:true,revision:2});
  assert.equal(await post('整理'),'模拟摘要');
  assert.equal(usedKey,apiKey);
  assert.equal(next.status().aiStatus,'上次整理成功');
  await next.update('ai',{apiKey:apiKey+'b',enabled:true,revision:3});
  assert.equal(await post('汇总'),'模拟摘要');
  assert.equal(usedKey,apiKey+'b');
  assert.equal(stops,1);
  await next.update('ai',{apiKey:'',enabled:false,revision:4});
  assert.match(await post('汇总'),/提交作业/);
  assert.equal(requests,2);
  assert.equal(stops,2);
  assert.equal(starts,1);
  await next.update('ai',{apiKey:'',enabled:false,remove:true,revision:5});
  assert.equal(next.status().aiReady,false);
  assert.equal(next.status().binding,'bound');
  await assert.rejects(next.update('ai',{apiKey:'',enabled:true,revision:6}),{code:400});
});
