import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, writeFileSync, unlinkSync, rmdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {createAssistant, checkGroups} from './assistant.mjs';
import {DAY, extract, digest, stamp} from './digest.mjs';
import {vault} from './vault.mjs';

const cut = Date.parse('2026-12-14T21:00:00+08:00');
function fixture(groups=['班级','社团']) {
  const f = {time:cut-3600000, out:[], n:0};
  const store = {read:()=>f.saved, write:state=>{f.saved=structuredClone(state);}};
  f.start = () => {
    f.assistant=createAssistant({groups,store,now:()=>f.time,
      notice:(type,value)=>{f[type]=value;},
      send:async (target,content)=>{
        f.out.push({target,content});
        if (f.fail) throw new Error('blocked');
      }
    });
    f.assistant.connected();
  };
  f.start();
  f.post=async (content,senderId='owner',opts={})=>{
    const messageId=String(++f.n);
    const n=f.out.length;
    await f.assistant.receive({senderId, content, messageId, kind:'c2c',
      replyTarget:{scope:'c2c', targetId:senderId, msgId:messageId}, ...opts});
    return f.out[n]?.content;
  };
  return f;
}

test('绑定必须使用仍有效的本机指令，拒绝群和非本人',async ()=>{
  const f=fixture();
  assert.equal(await f.post(f.pin,'other',{kind:'group'}),undefined);
  assert.equal(await f.post('绑定 1111'),undefined);
  assert.equal(await f.post('汇总'),undefined);
  assert.equal(f.saved,undefined);
  const old=f.pin;
  f.time+=16*60000;
  assert.equal(await f.post(old),undefined);
  await f.assistant.tick();
  assert.notEqual(old,f.pin);
  assert.match(await f.post(f.pin),/成功/);
  assert.equal(await f.post(f.pin,'other'),undefined);
  assert.equal(await f.post('汇总','other'),undefined);
  assert.equal(await f.post('汇总','owner',{replyTarget:{targetId:'other',scope:'c2c',msgId:'8'}}),undefined);
  assert.equal(f.saved.owner,'owner');
  assert.equal(f.out.length,1);
});

test('标签、选群、重启、查询、事件去重和附件限制',async ()=>{
  const f=fixture();
  await f.post(f.pin);
  assert.match(await f.post('时间变了'),/未保存/);
  assert.match(await f.post('切换 1'),/班级/);
  await f.post('请提交作业\n收到\n请提交作业');
  await f.post('【社团】集合地点改到东门');
  await f.post('#社团 谁能借个球？');
  await f.post('【社团】秘密','owner',{messageId:'3',replyTarget:{targetId:'owner',scope:'c2c',msgId:'3'}});
  assert.match(await f.post('【未知】未授权消息'),/未保存/);
  assert.match(await f.post('','owner',{attachments:[{url:'https://example.org'}]}),/没有收到/);
  f.start();
  assert.equal(f.saved.current,'班级');
  const one=await f.post('汇总 1');
  assert.equal(one.match(/请提交作业/g).length,1);
  assert.doesNotMatch(one,/东门|收到|未授权消息|秘密/);
  const two=await f.post('/汇总 社团');
  assert.match(two,/东门/);
  assert.match(two,/谁能/);
  assert.doesNotMatch(two,/作业|秘密/);
  assert.equal(f.saved.rows.length,3);
  assert.ok(f.out.every(r=>r.target.scope==='c2c' && r.target.targetId==='owner' && r.target.msgId));
});

test('北京时间 21 点跨日边界、手动查询、重连与重复定时器',async ()=>{
  const f=fixture(['班级']);
  f.time=cut-DAY-2000;
  await f.post(f.pin);
  f.time=cut-DAY-1;
  await f.post('更早的消息');
  f.time=cut-DAY;
  await f.post('昨晚通知');
  f.time=cut-1;
  await f.post('今晚提交作业');
  await f.assistant.tick();
  assert.match(await f.post('汇总'),/昨晚通知/);
  f.time=cut;
  await f.post('明日活动');
  await Promise.all([f.assistant.tick(),f.assistant.tick()]);
  f.start();
  f.time+=55*60000;
  await f.assistant.tick();
  const push=f.out.filter(r=>!r.target.msgId);
  assert.equal(push.length,1);
  assert.deepEqual(push[0].target,{scope:'c2c',targetId:'owner'});
  assert.match(push[0].content,/昨晚通知/);
  assert.match(push[0].content,/今晚提交/);
  assert.doesNotMatch(push[0].content,/更早的消息|明日活动/);
  assert.equal(await f.post('日报'),push[0].content);
  f.time=cut+DAY+100000;
  await f.assistant.tick();
  assert.match(f.out.at(-1).content,/明日活动/);
  assert.equal(f.saved.last.status,'done');
  assert.equal(await f.post('历史 1'),push[0].content);
  assert.match(await f.post('历史 6'),/回查/);
});

test('推送失败不会循环重试，仍可查询日报',async ()=>{
  const f=fixture();
  await f.post(f.pin);
  await f.post('【班级】周四考试');
  f.time=cut+120000;
  f.fail=true;
  await f.assistant.tick();
  assert.equal(f.saved.last.status,'failed');
  f.start();
  await f.assistant.tick();
  assert.equal(f.out.filter(r=>!r.target.msgId).length,1);
  f.fail=false;
  assert.match(await f.post('状态'),/未成功/);
  assert.match(await f.post('日报'),/周四考试/);
});

test('首次绑定晚于截止时间不会补发过去的报告，仅过期去重编号被清理',async ()=>{
  const f=fixture(['班级']);
  f.time=cut+5000;
  await f.assistant.tick(); // 刷新已过期的绑定码
  await f.post(f.pin);
  await f.post('下次集合');
  await f.assistant.tick();
  assert.equal(f.out.length,2);
  f.time+=370*DAY+1;
  await f.assistant.tick();
  assert.equal(f.saved.rows.length,1);
  assert.equal(f.saved.rows[0].items[0].text,'下次集合');
  assert.equal(f.saved.seen.length,0);
  assert.equal(f.saved.owner,'owner');
});

test('输入边界、日期、脱敏、原句提取与长摘要',()=>{
  for (const invalid of [[], ['a','a'], [''], ['【A】'], ['a\nb'], ['x'.repeat(25)]]) assert.throws(()=>checkGroups(invalid));
  assert.equal(stamp(cut),'12-14 21:00');
  const items=extract('小李 2026/12/13 16:08:31\n集合时间 17:00\n小张：收到\n[图片]\n明天改到 306\n手机13800000000，验证码123456，详情 https://example.org');
  assert.equal(items.length,3);
  assert.doesNotMatch(JSON.stringify(items),/13800000000|123456|example|收到|小李/);
  const groups=Array.from({length:12},(_,i)=>'群'.repeat(22)+i);
  const rows=groups.map(group=>({group,at:12,items:extract('请提交'+'材料'.repeat(80))}));
  const report=digest(rows,groups,0,20,'晚报');
  for (const group of groups) assert.ok(report.includes(group));
  assert.ok(report.length<1500);
});

test('存储为密文，切换 AppID 隔离，篡改或密钥错误时拒绝读取',()=>{
  const root=mkdtempSync(join(tmpdir(),'qq-private-test-'));
  const key=randomBytes(32);
  const file=join(root,'messages-12345.bin');
  const store=vault(root,'12345',key);
  const state={owner:'private-identifier',rows:['私密文字样例']};
  store.write(state);
  try {
    store.write(state);
    assert.deepEqual(store.read(),state);
    const data=readFileSync(file);
    assert.ok(!data.includes('私密文字样例') && !data.includes(state.owner));
    assert.equal(vault(root,'23456',key).read(),null);
    assert.throws(()=>vault(root,'12345',randomBytes(32)).read());
    data[35]^=1;
    writeFileSync(file,data);
    assert.throws(()=>store.read());
  } finally {
    unlinkSync(file);
    rmdirSync(root);
  }
});
