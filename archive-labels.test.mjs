import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtempSync,readFileSync,rmSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {archive} from './archive.mjs';

function setup(t) {
  const dir=mkdtempSync(join(tmpdir(),'digest-test-labels-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const key=randomBytes(32);
  const reopen=(appId='123456')=>archive(dir,appId,key);
  const file=join(dir,'archive-123456.sqlite');
  const input={owner:'example',seen:[],rows:[
    {at:1000,group:'甲组',items:[{text:'请提交报告',rank:1,quiet:false},{text:'周五休息',rank:2}]},
    {at:2000,group:'乙组',items:[{text:'请提交报告',rank:1}]}
  ]};
  return {a:reopen(),reopen,file,input};
}
const task=id=>({id,kind:'任务',priority:'高'});
const info=id=>({id,kind:'信息',priority:''});

test('提交返回新记录，按编号查询，分类与优先级加密保存，多次打开后可筛选',t=>{
  const {a,reopen,file,input}=setup(t);
  const original=structuredClone(input);
  const {state,added}=a.commit(input);
  assert.deepEqual(input,original);
  assert.deepEqual(state,{...input,rows:[]});
  assert.deepEqual(a.read(),state);
  const [x,y,z]=added.map(i=>i.id);
  assert.deepEqual(added,[
    {id:x,at:1000,group:'甲组',text:'请提交报告'},
    {id:y,at:1000,group:'甲组',text:'周五休息'},
    {id:z,at:2000,group:'乙组',text:'请提交报告'}
  ]);
  assert.deepEqual(a.selected([z,x]),[added[2],added[0]]);
  assert.deepEqual(a.loadRows(),input.rows);
  assert.equal(a.list({kind:'未分类'}).total,3);
  assert.equal(a.list({}).items[0].priority,'');
  const readCipher=()=>{
    const db=new DatabaseSync(file,{readOnly:true});
    try {return db.prepare('SELECT wrapped,payload FROM entries WHERE id=?').get(x);}
    finally {db.close();}
  };
  const before=readCipher();
  assert.equal(a.applyLabels([info(y),task(x)]),2);
  const after=readCipher();
  const data=readFileSync(file);
  for(const s of ['请提交报告','甲组','任务','信息',before.wrapped,before.payload])
    assert.equal(data.includes(s),false);
  assert.ok(data.includes(after.wrapped) && data.includes(after.payload));
  const b=reopen();
  assert.deepEqual(b.read(),state);
  assert.deepEqual(b.selected([y,x]),[added[1],added[0]]);
  assert.deepEqual(b.loadRows()[0].items[0],{...input.rows[0].items[0],kind:'任务',priority:'高'});
  assert.deepEqual(b.loadRows()[1],input.rows[1]);
  assert.equal(b.list({kind:'未分类'}).items[0].id,z);
  assert.equal(b.list({kind:'任务',query:'报告',group:'甲组'}).items[0].priority,'高');
  assert.equal(b.list({kind:'任务',group:'乙组'}).total,0);
  assert.equal(b.list({kind:'信息'}).items[0].id,y);
  assert.equal(b.applyLabels([info(x)]),1);
  assert.equal(b.list({kind:'任务'}).total,0);
  assert.equal(b.list({kind:'信息'}).total,2);
  assert.equal(b.list({kind:'信息'}).items.find(i=>i.id===x).priority,'');
  b.remove([x]);
  const removed=readFileSync(file);
  for(const s of [x,after.wrapped,after.payload])assert.equal(removed.includes(s),false);
});

test('不允许无效分类、重复编号、另一机器人记录或删除后返回的结果，失败全部回滚',t=>{
  const {a,reopen,file,input}=setup(t);
  const {added}=a.commit(input);
  const [x,y,z]=added.map(i=>i.id);
  assert.throws(()=>a.list({kind:'无效'}),{code:400});
  for(const ids of [[],[x,x],[null],[x,'invalid'],[x,{}],new Array(3)])
    assert.throws(()=>a.selected(ids),{code:400});
  for(const labels of [[],[null],[task(x),task(x)],[task(x),{...info(y),priority:'高'}],
    [{...task(x),kind:'其他'}],[{...task(x),priority:'未知'}]])
    assert.throws(()=>a.applyLabels(labels),{code:400});
  assert.throws(()=>reopen('654321').applyLabels([task(x)]),{code:409});
  const b=reopen();
  b.remove([y]);
  assert.throws(()=>a.selected([x,y]),{code:409});
  assert.throws(()=>a.applyLabels([task(x),info(y),task(z)]),{code:409});
  assert.deepEqual(a.list({kind:'未分类'}).items.map(i=>i.id),[z,x]);
  b.clear();
  assert.throws(()=>a.applyLabels([task(x)]),{code:409});
  assert.equal(existsSync(file),false);
});

test('最多处理 300 条记录，保留 write 接口及每条记录的顺序',t=>{
  const {a,input}=setup(t);
  assert.deepEqual(a.write(input),{...input,rows:[]});
  const {added}=a.commit({...input,rows:[{group:'课程',at:3000,items:Array.from({length:300},
    (_,n)=>({rank:1,text:'材料'+n}))}]});
  const ids=added.map(i=>i.id);
  assert.deepEqual(a.selected(ids),added);
  assert.equal(a.applyLabels(ids.map(task)),300);
  assert.equal(a.list({kind:'任务'}).total,300);
  assert.equal(a.list({kind:'未分类'}).total,3);
  const oversized=[...ids,'0'.repeat(32)];
  assert.throws(()=>a.selected(oversized),{code:400});
  assert.throws(()=>a.applyLabels(oversized.map(info)),{code:400});
});

test('自动或手动分类晚于确认修改返回时整批拒绝，按最新记录重试仍可成功',t=>{
  const {a,reopen,input}=setup(t);
  const {added}=a.commit(input);
  const [x,y,z]=added.map(i=>i.id);
  const b=reopen(),{at,text,group}=added[0];
  const edit={action:'edit',id:x,group,text,kind:'任务',priority:'高',
    expected:{at,text,kind:'未分类',priority:''}};
  b.applyChanges([edit],3000);
  assert.throws(()=>a.applyLabels([task(y),info(x),task(z)],added),{code:409});
  assert.equal(b.list({kind:'未分类'}).total,2);
  assert.equal(b.list({kind:'任务'}).items[0].priority,'高');
  const pending=a.selected([x,y]);
  b.applyChanges([{...edit,priority:'低',expected:{at,text,kind:'任务',priority:'高'}}],4000);
  assert.throws(()=>a.applyLabels([info(y),task(x)],pending),{code:409});
  const current=reopen();
  assert.equal(current.list({kind:'任务'}).items[0].priority,'低');
  assert.equal(current.list({kind:'未分类'}).total,2);
  const latest=current.selected([x,y]);
  assert.deepEqual(Reflect.ownKeys(latest[0]).sort(),['at','group','id','text']);
  assert.equal(a.applyLabels([info(y),task(x)],latest),2);
  assert.equal(current.list({kind:'任务'}).items[0].priority,'高');
  assert.equal(current.list({kind:'信息'}).items[0].id,y);
});

test('批量分类必须匹配原选择，禁止错号、重复使用旧快照或未经读取的输入',t=>{
  const {a,input}=setup(t);
  const {added}=a.commit(input);
  const [x,y,z]=added.map(i=>i.id);
  const selected=a.selected([x,y]);
  assert.throws(()=>a.applyLabels([task(y),info(z)],selected),{code:409});
  assert.throws(()=>a.applyLabels([task(y),info(x)],structuredClone(selected)),{code:409});
  assert.equal(a.list({kind:'未分类'}).total,3);
  assert.equal(a.applyLabels([task(y),info(x)],selected),2);
  assert.throws(()=>a.applyLabels([task(x),info(y)],selected),{code:409});
  assert.equal(a.list({kind:'任务'}).items[0].id,y);
});

test('分类完成时核对密文实际内容，静默还原分类会使整批回滚',t=>{
  const {a,input,file}=setup(t);
  const {added}=a.commit(input);
  const db=new DatabaseSync(file);
  try {
    db.exec('CREATE TRIGGER restore AFTER UPDATE ON entries WHEN NEW.seq=2 BEGIN '+
      'UPDATE entries SET wrapped=OLD.wrapped,payload=OLD.payload WHERE id=OLD.id; END');
  } finally {db.close();}
  assert.throws(()=>a.applyLabels(added.map(e=>task(e.id)),added),{code:409});
  assert.equal(a.list({kind:'未分类'}).total,3);
});
