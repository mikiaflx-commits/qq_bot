import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtempSync,readFileSync,rmSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {archive} from './archive.mjs';

const at=Date.UTC(2026,11,14,16,5,6);
const add={action:'add',group:'乙组',text:'周五休息',kind:'信息',priority:''};
function setup(t) {
  const dir=mkdtempSync(join(tmpdir(),'digest-test-edits-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const key=randomBytes(32);
  const reopen=(app='123456')=>archive(dir,app,key);
  const a=reopen(),file=join(dir,'archive-123456.sqlite');
  const rows=[{at:1000,group:'甲组',items:[
    {text:'提交日期待定',rank:5,quiet:true},
    {text:'准备文稿',rank:1,quiet:false,kind:'任务',priority:'低'}
  ]}];
  const {added,state}=a.commit({rows,owner:'example',seen:['test']});
  const edits=added.map(({id,at,group,text},i)=>({
    id,action:'edit',group,kind:'任务',priority:'高',text:'明天提交文稿'+i,
    expected:{at,text,kind:i?'任务':'未分类',priority:i?'低':''}
  }));
  const snapshot=()=>{
    const db=new DatabaseSync(file,{readOnly:true});
    try {
      return {
        meta:db.prepare('SELECT data FROM metadata').get().data,
        entries:db.prepare('SELECT * FROM entries ORDER BY seq').all()
      };
    } finally {db.close();}
  };
  return {a,reopen,file,rows,edits,state,snapshot};
}

test('确认新增与修改时保持原收录信息，重加密，记录北京时间，绑定与去重密文不变',t=>{
  const {a,reopen,file,rows,edits,state,snapshot}=setup(t);
  const before=snapshot();
  assert.deepEqual(a.loadRows(),rows);
  assert.deepEqual(a.loadChatRows(1000,1001),[{...rows[0],
    items:rows[0].items.map((item,i)=>({...item,id:edits[i].id}))}]);
  assert.deepEqual(a.loadChatRows(0,1000),[]);
  const changes=[edits[0],add],original=structuredClone(changes);
  assert.equal(a.applyChanges(changes,at),2);
  assert.deepEqual(changes,original);
  const after=snapshot();
  assert.deepEqual(after.meta,before.meta);
  assert.deepEqual(after.entries[1],before.entries[1]);
  const first=before.entries[0],edited=after.entries[0];
  for(const key of ['id','batch','seq','at'])assert.equal(edited[key],first[key]);
  assert.notDeepEqual(edited.wrapped,first.wrapped);
  assert.notDeepEqual(edited.payload,first.payload);
  const data=readFileSync(file);
  for(const value of [first.wrapped,first.payload,add.text,edits[0].text,rows[0].items[0].text,'甲组','任务'])
    assert.equal(data.includes(value),false);
  const b=reopen();
  assert.deepEqual(b.read(),state);
  assert.deepEqual(b.loadRows(),[
    {group:'甲组',at:1000,items:[
      {text:edits[0].text,rank:1,kind:'任务',priority:'高',editedAt:at},rows[0].items[1]
    ]},
    {group:'乙组',at,items:[{text:add.text,rank:3,kind:'信息',priority:''}]}
  ]);
  const item=b.list({query:edits[0].text}).items[0];
  assert.equal(item.id,edits[0].id);
  assert.equal(item.stamp,'1970-01-01 08:00:01');
  assert.equal(item.editedStamp,'2026-12-15 00:05:06');
  const added=b.list({kind:'信息'}).items[0];
  assert.ok(!('editedStamp' in added));
  assert.equal(b.loadChatRows(at)[0].items[0].id,added.id);
});

test('群名、时间、文字、分类、优先级必须与确认时一致，后续失败回滚前面的新增和修改',t=>{
  const {a,reopen,edits:[one,two],snapshot}=setup(t);
  const before=snapshot();
  for(const patch of [{at:999},{text:'修改后的内容'},{kind:'信息',priority:''},{priority:'中'}]) {
    assert.throws(()=>a.applyChanges([add,one,{...two,expected:{...two.expected,...patch}}],at),{code:409});
    assert.deepEqual(snapshot(),before);
  }
  assert.throws(()=>a.applyChanges([add,{...one,group:'乙组'}],at),{code:409});
  assert.deepEqual(snapshot(),before);
  const b=reopen();
  b.applyLabels([{id:two.id,kind:'任务',priority:'中'}]);
  const relabeled=snapshot();
  assert.throws(()=>a.applyChanges([one,two],at),{code:409});
  assert.deepEqual(snapshot(),relabeled);
  b.applyChanges([one],at);
  const confirmed=snapshot();
  assert.throws(()=>a.applyChanges([add,one],at+1),{code:409});
  assert.deepEqual(snapshot(),confirmed);
});

test('不接受已删除、已清空或其他机器人记录，不能借编辑恢复记录',t=>{
  const {a,file,edits:[one,two],reopen,snapshot}=setup(t);
  const other=reopen('654321');
  assert.throws(()=>other.applyChanges([add,one],at),{code:409});
  assert.deepEqual(other.loadRows(),[]);
  assert.equal(other.read(),null);
  reopen().remove([two.id]);
  const before=snapshot();
  assert.throws(()=>a.applyChanges([one,add,two],at),{code:409});
  assert.deepEqual(snapshot(),before);
  reopen().clear();
  assert.throws(()=>a.applyChanges([add,one],at),{code:409});
  assert.equal(existsSync(file),false);
});

test('限制 1 至 5 项、文字 600 UTF16 单位，拒绝重复编号、非法字段及缺失原文快照',t=>{
  const {a,edits:[one],snapshot}=setup(t);
  const before=snapshot();
  for(const changes of [null,[],Array(6).fill(add),[null],new Array(2),[one,one],
    [{...one,id:'invalid'}],[{...one,expected:null}],[{...one,expected:{...one.expected,priority:undefined}}],
    ...[{action:'remove'},{id:one.id},{group:' '},{group:'甲'.repeat(25)},{group:'【甲】'},
      {text:'  '},{text:123},{text:'😀'.repeat(300)+'字'},{kind:'未分类'},{kind:'任务'},
      {priority:'高'},{kind:'任务',priority:'未知'}].map(patch=>[add,{...add,...patch}])]) {
    assert.throws(()=>a.applyChanges(changes,at),{code:400});
  }
  for(const time of [NaN,Infinity,-1,null,1.5,Number.MAX_SAFE_INTEGER])
    assert.throws(()=>a.applyChanges([add],time),{code:400});
  assert.deepEqual(snapshot(),before);
  const text='😀'.repeat(300);
  const change={...one,kind:'信息',priority:'',text};
  assert.equal(a.applyChanges([change,...Array(4).fill({...add,kind:'任务',priority:'中'})],at),5);
  assert.deepEqual(a.loadRows()[0].items[0],{kind:'信息',priority:'',text,rank:3,editedAt:at});
  assert.equal(a.list({kind:'任务'}).total,5);
});
