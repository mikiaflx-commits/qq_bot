import {test} from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import fs from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {request} from 'node:http';
import {allowed,decode,hash,maxBytes} from './bundle.mjs';
import {receiver} from './receiver.mjs';
import {production} from './production.mjs';

const sha='b'.repeat(40);
const files={'cloud.mjs':'','cloud.test.mjs':'','web/index.html':'密码登录','web/ui.js':'',
  'web/style.css':'','web/mark.svg':'',
  'package.json':JSON.stringify({name:'qq-private-digest'}),
  'package-lock.json':JSON.stringify({name:'qq-private-digest',lockfileVersion:3,packages:{'':{}}})};
const payload=(extra={})=>Buffer.from(JSON.stringify({sha,files:{...files,...extra}}));

test('只接收有明确清单的程序和网页文件，拒绝目录穿越、私有配置和部署程序',()=>{
  assert.deepEqual(decode(payload(),sha),files);
  for(const name of ['../cloud.mjs','private/admin.hash','web/../x.js','/etc/file','release/.env',
    'web/../private/file.js','web\\x.js','web/.file.js','deploy/receiver.mjs','current','runtime/bin/node',
    'node_modules/foo.js','demo.mjs','.git/config','web/index.html\n','web/priv.tar.gz']){
    assert.equal(allowed(name),false,name);
    assert.throws(()=>decode(payload({[name]:'x'}),sha));
  }
  assert.throws(()=>decode(payload(),'c'.repeat(40)));
  assert.throws(()=>decode(Buffer.alloc(maxBytes+1),sha));
  assert.throws(()=>decode(payload({'package-lock.json':JSON.stringify({name:'qq-private-digest',
    lockfileVersion:3,packages:{'':{},'node_modules/x':{resolved:'file:../../private'}}})}),sha));
});

test('未签名、错误摘要、篡改的版本和冲突请求均不会触发部署',async t=>{
  let count=0;
  const gate=Promise.withResolvers(),accepted=Promise.withResolvers();
  const server=receiver(async(id,digest,received)=>{
    count++;
    assert.deepEqual(received,files);
    accepted.resolve();
    await gate.promise;
    return 'active';
  },async(token,digest)=>{
    if(token!=='test-only-valid'||hash(payload())!==digest)throw Error();
    return {sha,runNumber:2,attempt:1};
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{gate.resolve();server.close();});
  const send=(headers={},body=payload(),path='/_deploy/qq-bot')=>new Promise((ok,fail)=>{
    const req=request({port:server.address().port,host:'127.0.0.1',path,method:'POST',headers:{
      host:'bot.mikiaflx.uk','x-forwarded-proto':'https','content-type':'application/json',
      authorization:'Bearer test-only-valid','x-content-sha256':hash(payload()),...headers}},res=>{
      res.resume();res.on('end',()=>ok(res.statusCode));
    });
    req.on('error',fail);
    req.end(body);
  });
  assert.equal(await send({'x-forwarded-proto':'http'}),404);
  assert.equal(await send({host:'other.invalid'}),404);
  assert.equal(await send({authorization:''}),403);
  assert.equal(await send({authorization:'Bearer test-only-wrong'}),403);
  assert.equal(await send({'x-content-sha256':'a'.repeat(64)}),403);
  assert.equal(await send({},payload({'x.mjs':'edited'})),400);
  assert.equal(count,0);
  const result=send();
  await accepted.promise;
  assert.equal(await send(),409);
  gate.resolve();
  assert.equal(await result,200);
  assert.equal(count,1);
});

test('Linux 上重试、失败回滚、持久化防重放和清理旧版本不触碰共享数据',
  {skip:process.platform==='win32'},async t=>{
    const root=fs.realpathSync(fs.mkdtempSync(join(tmpdir(),'prod-')));
    t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
    const old='a'.repeat(40),next='c'.repeat(40),latest='d'.repeat(40);
    const release=id=>join(root,'releases',id);
    const current=()=>fs.realpathSync(join(root,'current'));
    for(const dir of [release(old),join(root,'private'),join(root,'automation')])fs.mkdirSync(dir,{recursive:true});
    fs.symlinkSync('releases/'+old,join(root,'current'));
    fs.symlinkSync('../../private',join(release(old),'private'));
    const data=join(root,'private','data');
    fs.writeFileSync(data,'kept');
    let fail=true,hits=0;
    const create=()=>production(root,{root,restart(){hits++;},check(){
      if(fail&&current()===release(sha))throw Error('simulate broken server');
    }},dir=>{
      assert.equal(fs.existsSync(join(dir,'private')),false);
      assert.equal(fs.readFileSync(join(dir,'web/index.html'),'utf8'),'密码登录');
    });
    const push=(s,n,attempt=1)=>create().deploy({sha:s,runNumber:n,attempt},hash(payload()),files);
    await assert.rejects(push(sha,3),{code:'ACTIVATION_FAILED'});
    assert.equal(current(),release(old));
    assert.equal(await push(sha,3),'duplicate');
    assert.equal(await push(old,1),'stale');
    fail=false;
    assert.equal(await push(sha,3,2),'active');
    assert.equal(await push(sha,3,2),'active');
    assert.equal(hits,3);
    assert.equal(await push(next,4),'active');
    assert.equal(await push(latest,5),'active');
    assert.equal(await push(sha,3,3),'stale');
    assert.equal(current(),release(latest));
    assert.ok(!fs.existsSync(release(sha)));
    assert.ok(fs.existsSync(release(next)));
    assert.ok(fs.existsSync(release(old)));
    assert.equal(fs.readFileSync(data,'utf8'),'kept');
  });
