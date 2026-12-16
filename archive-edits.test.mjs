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

test('只改优先级后重启，聊天与归档均能读回全部历史中的高、中、低任务',t=>{
  const {a,reopen,edits:[one,two],state}=setup(t);
  const high={...two,text:two.expected.text};
  const low={...one,text:one.expected.text,priority:'低'};
  const middle={...add,text:'安排会场',kind:'任务',priority:'中'};
  assert.equal(a.applyChanges([high,low,middle],at),3);
  const later=at+10*86400000;
  a.commit({...state,rows:[{at:later,group:'甲组',items:Array.from({length:305},(_,n)=>({text:'普通消息'+n}))}]});
  // 模拟后续的绑定、去重等状态同步，不允许把已提交的修改或新增消息覆盖回旧值。
  a.write(state);
  const b=reopen(),all=b.loadChatRows();
  assert.equal(all.flatMap(row=>row.items).length,308);
  assert.deepEqual(all[0].items.map(i=>[i.id,i.text,i.kind,i.priority,i.editedAt]),[
    [one.id,one.expected.text,'任务','低',at],[two.id,two.expected.text,'任务','高',at]
  ]);
  assert.equal(all[0].at,1000);
  assert.equal(all[1].at,at);
  assert.equal(all[1].items[0].priority,'中');
  assert.deepEqual(b.loadRows().flatMap(r=>r.items).slice(0,3).map(i=>i.priority),['低','高','中']);
  assert.deepEqual(b.loadChatRows(later-86400000,later+1),all.slice(2));
  const saved=b.list({kind:'任务'});
  assert.equal(saved.total,3);
  assert.deepEqual(saved.items.map(i=>i.priority),['中','高','低']);
  assert.equal(saved.items[1].stamp,'1970-01-01 08:00:01');
  assert.equal(saved.items[1].editedStamp,'2026-12-15 00:05:06');
  assert.equal(b.list({page:13}).items.at(-1).id,one.id);
});

test('确认保存逐条解密核对最终写入，插入被忽略或密文被还原时回滚整批',t=>{
  const {a,file,edits:[one],snapshot}=setup(t);
  const before=snapshot();
  for(const trigger of [
    'BEFORE INSERT ON entries BEGIN SELECT RAISE(IGNORE); END',
    'AFTER UPDATE ON entries BEGIN UPDATE entries SET wrapped=OLD.wrapped,payload=OLD.payload WHERE id=OLD.id; END',
    'AFTER INSERT ON entries BEGIN DELETE FROM entries WHERE seq=1; END'
  ]) {
    const db=new DatabaseSync(file);
    try {db.exec('DROP TRIGGER IF EXISTS interfere; CREATE TRIGGER interfere '+trigger);}
    finally {db.close();}
    assert.throws(()=>a.applyChanges([one,add],at),{code:409});
    assert.deepEqual(snapshot(),before);
  }
});

test('原任务超过 600 字时只允许单改优先级，正文最长 24000 字且必须与数据库完全一致',t=>{
  const {a,reopen,state,snapshot}=setup(t);
  const items=[601,24000,24001].map(size=>({text:'甲'.repeat(size-1)+'尾',rank:1,kind:'任务',priority:'中'}));
  const {added}=a.commit({...state,rows:[{at:5000,group:'丙组',items}]});
  const [short,long,oversize]=added.map(({id,group,text,at})=>({
    id,group,text,action:'edit',kind:'任务',priority:'低',expected:{at,text,kind:'任务',priority:'中'}
  }));
  const before=snapshot();
  for(const bad of [
    oversize,{...short,priority:'中'},{...short,text:short.text+'字'},
    {...short,kind:'信息',priority:''},{...short,expected:{...short.expected,kind:'信息',priority:''}},
    {...add,text:short.text,kind:'任务',priority:'高'}
  ])assert.throws(()=>a.applyChanges([add,bad],at),{code:400});
  const altered=long.text.slice(0,-1)+'改';
  assert.throws(()=>a.applyChanges([{...long,text:altered,expected:{...long.expected,text:altered}}],at),{code:409});
  assert.deepEqual(snapshot(),before);
  assert.equal(a.applyChanges([short,{...long,priority:'高'}],at),2);
  const saved=reopen().loadChatRows(5000,5001)[0];
  assert.deepEqual(saved.items.slice(0,2).map(i=>[i.id,i.text,i.priority,i.editedAt]),
    [[short.id,short.text,'低',at],[long.id,long.text,'高',at]]);
  assert.equal(saved.items[2].priority,'中');
  assert.equal(saved.at,5000);
});

function taskDeletes(a) {
  return a.list({kind:'任务'}).items.map(({id,group,at,text,kind,priority})=>({
    action:'delete',id,group,expected:{at,text,kind,priority}
  }));
}

test('确认删除五条历史任务，只删除指定编号，保留同名任务、信息、绑定和去重状态',t=>{
  const {a,file,reopen,state,rows,snapshot}=setup(t);
  const {added}=a.commit({...state,rows:[
    {group:'甲组',at:1000,items:[rows[0].items[1]]},
    {group:'乙组',at,items:['高','低','中','高'].map((priority,i)=>({
      text:i===0?'长'.repeat(23999)+'尾':'资料'+i,kind:'任务',priority,rank:1
    }))}
  ]});
  a.applyChanges([add],at);
  const keep=added[0].id,changes=taskDeletes(a).filter(c=>c.id!==keep);
  const original=structuredClone(changes),before=snapshot();
  const removed=new Set(changes.map(c=>c.id));
  assert.equal(a.deleteTasks(changes),5);
  assert.deepEqual(changes,original);
  assert.deepEqual(snapshot(),{meta:before.meta,entries:before.entries.filter(e=>!removed.has(e.id))});
  const data=readFileSync(file);
  for(const entry of before.entries.filter(e=>removed.has(e.id))) {
    for(const value of [entry.id,entry.wrapped,entry.payload])assert.equal(data.includes(value),false);
  }
  for(const suffix of ['-journal','-wal','-shm'])assert.equal(existsSync(file+suffix),false);
  const b=reopen();
  assert.deepEqual(b.read(),state);
  assert.deepEqual(taskDeletes(b).map(c=>c.id),[keep]);
  assert.equal(b.list({kind:'信息'}).total,1);
  assert.equal(b.list({kind:'未分类'}).total,1);
  assert.equal(b.loadChatRows().flatMap(r=>r.items).length,3);
  assert.throws(()=>b.deleteTasks(changes),{code:409});
  assert.throws(()=>b.applyLabels([{id:changes[0].id,kind:'任务',priority:'低'}]),{code:409});
  assert.equal(b.deleteTasks(taskDeletes(b)),1);
  assert.equal(b.list({kind:'任务'}).total,0);
  assert.equal(b.remove([b.list({kind:'信息'}).items[0].id]),1);
});

test('任务删除拒绝混合指令、非任务、重复编号、超量和不完整快照',t=>{
  const {a,edits:[edit],snapshot}=setup(t);
  const [one]=taskDeletes(a),before=snapshot();
  const oversized=Array.from({length:6},(_,i)=>({...one,id:String(i).padStart(32,'0')}));
  for(const changes of [null,{},[],[null],new Array(2),[one,one],oversized,[one,edit],[one,add],
    ...[{action:'remove'},{action:'edit'},{id:'bad'},{text:'附带改写'},{group:''},{group:'【甲组】'},
      {expected:null},{expected:{}},{expected:[]}
    ].map(patch=>[{...one,...patch}]),
    ...[{at:NaN},{at:-1},{at:1.5},{text:' '},{text:123},{kind:'未分类',priority:''},
      {kind:'信息',priority:''},{priority:'无'},{priority:undefined},{other:true}
    ].map(patch=>[{...one,expected:{...one.expected,...patch}}])
  ])assert.throws(()=>a.deleteTasks(changes),{code:400});
  assert.throws(()=>a.applyChanges([one],at),{code:400});
  assert.deepEqual(snapshot(),before);
});

test('同批任一任务与确认时不符、被重分类或已删除时拒绝整批，不能跨机器人删除',t=>{
  const {a,reopen,edits:[unclassified],file,snapshot}=setup(t);
  a.applyChanges([add,{...add,text:'带文件',kind:'任务',priority:'中'}],at);
  const [one,two]=taskDeletes(a),before=snapshot();
  const info=a.list({kind:'信息'}).items[0];
  for(const other of [
    {...two,group:'其他组'},
    ...[{at:999},{text:two.expected.text+' '},{priority:'高'}].map(patch=>({
      ...two,expected:{...two.expected,...patch}
    })),
    {...two,id:unclassified.id,expected:{...two.expected,text:unclassified.expected.text}},
    {...one,id:info.id,expected:{...one.expected,text:info.text}}
  ]) {
    assert.throws(()=>a.deleteTasks([one,other]),{code:409});
    assert.deepEqual(snapshot(),before);
  }
  assert.throws(()=>reopen('654321').deleteTasks([one]),{code:409});
  const b=reopen();
  b.applyLabels([{id:two.id,kind:'信息',priority:''}]);
  const relabeled=snapshot();
  assert.throws(()=>a.deleteTasks([one,two]),{code:409});
  assert.deepEqual(snapshot(),relabeled);
  b.remove([two.id]);
  const after=snapshot();
  assert.throws(()=>a.deleteTasks([one,two]),{code:409});
  assert.deepEqual(snapshot(),after);
  b.clear();
  assert.throws(()=>a.deleteTasks([one]),{code:409});
  assert.equal(existsSync(file),false);
});

test('忽略删除、恢复旧记录、额外删除或 SQLite 执行出错都会回滚',t=>{
  const {a,file,snapshot}=setup(t);
  a.applyChanges([{...add,kind:'任务',priority:'中'}],at);
  const changes=taskDeletes(a),before=snapshot();
  for(const [sql,expected] of [
    ['BEFORE DELETE ON entries WHEN OLD.seq=3 BEGIN SELECT RAISE(IGNORE); END',{code:409}],
    ['AFTER DELETE ON entries WHEN OLD.seq=3 BEGIN INSERT INTO entries VALUES '+
      '(OLD.seq,OLD.id,OLD.at,OLD.batch,OLD.wrapped,OLD.payload); END',{code:409}],
    ['AFTER DELETE ON entries WHEN OLD.seq=3 BEGIN DELETE FROM entries WHERE seq=1; END',{code:409}],
    ["AFTER DELETE ON entries WHEN OLD.seq=3 BEGIN SELECT RAISE(FAIL,'test failure'); END",/test failure/]
  ]) {
    const db=new DatabaseSync(file);
    try {db.exec('DROP TRIGGER IF EXISTS interfere; CREATE TRIGGER interfere '+sql);}
    finally {db.close();}
    assert.throws(()=>a.deleteTasks(changes),expected);
    assert.deepEqual(snapshot(),before);
  }
});
