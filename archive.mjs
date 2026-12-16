import {DatabaseSync} from 'node:sqlite';
import {createCipheriv,createDecipheriv,randomBytes} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {join} from 'node:path';
import {existsSync,openSync,writeSync,closeSync,fsyncSync,fstatSync,unlinkSync,chmodSync,lstatSync} from 'node:fs';
import {vault} from './vault.mjs';
import {fullStamp} from './digest.mjs';

export class ArchiveError extends Error {
  constructor(code,message) {super(message);this.code=code;}
}

function seal(key,aad,data) {
  const iv=randomBytes(12);
  const cipher=createCipheriv('aes-256-gcm',key,iv);
  cipher.setAAD(Buffer.from(aad));
  const body=Buffer.concat([cipher.update(data),cipher.final()]);
  return Buffer.concat([iv,cipher.getAuthTag(),body]);
}
function openBox(key,aad,data) {
  const decipher=createDecipheriv('aes-256-gcm',key,data.subarray(0,12));
  decipher.setAAD(Buffer.from(aad));
  decipher.setAuthTag(data.subarray(12,28));
  return Buffer.concat([decipher.update(data.subarray(28)),decipher.final()]);
}

function transaction(db,fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result=fn();
    db.exec('COMMIT');
    return result;
  } catch(err) {
    // 部分 Node 22 版本没有 isTransaction。SQLite 也可能已自动回滚，保留原始错误。
    if(db.isTransaction!==false)try {db.exec('ROLLBACK');} catch {}
    throw err;
  }
}

// 只有新格式已提交且通过校验后才移除旧密文。中途重启也不会重复导入。
function retire(file) {
  if(!existsSync(file))return;
  if(!lstatSync(file).isFile())throw new Error('unexpected archive path');
  const fd=openSync(file,'r+');
  try {
    const size=fstatSync(fd).size;
    const blank=Buffer.alloc(65536);
    for(let offset=0;offset<size;) {
      const n=writeSync(fd,blank,0,Math.min(blank.length,size-offset),offset);
      if(!n)throw new Error('overwrite failed');
      offset+=n;
    }
    fsyncSync(fd);
  } finally {closeSync(fd);}
  unlinkSync(file);
}

const id=()=>randomBytes(16).toString('hex');
const pageSize=25;
const invalid=()=>{throw new ArchiveError(400,'请检查筛选条件或所选记录。');};
const stale=()=>{throw new ArchiveError(409,'所选记录已变化，本次未更新。请刷新后重新选择。');};
// 每次重写都会生成新的随机 IV。仅在进程内关联读取版本，不向 AI、网页或数据库增加字段。
const versions=new WeakMap();
const versionOf=payload=>Buffer.from(payload.subarray(0,12)).toString('hex');
function forClassification({id,at,group,item,version}) {
  const entry={id,at,group,text:item.text};
  versions.set(entry,version);
  return entry;
}
function verifyWrites(read,written) {
  // 整批写完后再逐条解密复核，确认最后一次写入没有影响此前的记录。
  for(const entry of written)if(!isDeepStrictEqual(read(entry.id),entry))stale();
  return written.length;
}
function checkIds(ids,max=300) {
  if(!Array.isArray(ids) || !ids.length || ids.length>max || new Set(ids).size!==ids.length)invalid();
  for(const token of ids)if(typeof token!=='string' || !/^[a-f0-9]{32}$/.test(token))invalid();
}
function validLabel(kind,priority) {
  return kind==='任务' ? ['高','中','低'].includes(priority) : kind==='信息' && priority==='';
}
function validTime(at) {
  return Number.isSafeInteger(at) && at>=0 && at<=8640000000000000-8*3600000;
}
function validGroup(group) {
  return typeof group==='string' && !!group && group.length<=24 && group===group.trim() && !/[【】\r\n]/.test(group);
}
function verifySnapshot(entry,group,expected) {
  if(entry.group!==group || entry.at!==expected.at || entry.item.text!==expected.text ||
     (entry.item.kind??'未分类')!==expected.kind || (entry.item.priority??'')!==expected.priority)stale();
}
function exactFields(value,fields) {
  return value && typeof value==='object' && !Array.isArray(value) &&
    Object.keys(value).length===fields.length && fields.every(key=>Object.hasOwn(value,key));
}
function checkTaskDeletes(changes) {
  if(!Array.isArray(changes) || !changes.length || changes.length>5)invalid();
  const ids=changes.map(change=>change?.id);
  checkIds(ids,5);
  for(const change of changes) {
    if(!exactFields(change,['action','id','group','expected']) ||
       change.action!=='delete' || !validGroup(change.group))invalid();
    const {expected}=change;
    if(!exactFields(expected,['at','text','kind','priority']) || !validTime(expected.at) ||
       typeof expected.text!=='string' || !expected.text.trim() ||
       expected.kind!=='任务' || !validLabel(expected.kind,expected.priority))invalid();
  }
  return ids;
}
function checkChanges(changes,at) {
  if(!Array.isArray(changes) || !changes.length || changes.length>5 || !validTime(at))invalid();
  const edits=[];
  for(const change of changes) {
    if(!change || typeof change!=='object' || Array.isArray(change))invalid();
    const {action,group,kind,text,priority,expected}=change;
    // 允许对原有长任务只改优先级。写入事务仍会逐字复核数据库里的旧正文和标签。
    const priorityOnly=action==='edit' && kind==='任务' && expected?.kind==='任务' &&
      text===expected.text && priority!==expected.priority;
    if(!validGroup(group) ||
       typeof text!=='string' || !text.trim() || text.length>(priorityOnly?24000:600) || !validLabel(kind,priority))invalid();
    if(action==='add') {
      if('id' in change || 'expected' in change)invalid();
    } else if(action==='edit') {
      if(!expected || typeof expected!=='object' || Array.isArray(expected) || !validTime(expected.at) ||
         typeof expected.text!=='string' || !(validLabel(expected.kind,expected.priority) ||
         expected.kind==='未分类' && expected.priority===''))invalid();
      edits.push(change.id);
    } else invalid();
  }
  if(edits.length)checkIds(edits);
}
function dateStart(date) {
  if(typeof date!=='string' || !/^\d{4}-\d\d-\d\d$/.test(date))invalid();
  const t=Date.parse(date+'T00:00:00+08:00');
  if(!Number.isFinite(t) || fullStamp(t).slice(0,10)!==date)invalid();
  return t;
}

export function archive(root,appId,master) {
  if(!/^\d{4,24}$/.test(appId) || master.length!==32)throw new Error('invalid archive');
  const file=join(root,'archive-'+appId+'.sqlite');
  const legacy=join(root,'messages-'+appId+'.bin');
  const scope='QQDigest/archive/v1/'+appId+'/';
  function use(fn) {
    const db=new DatabaseSync(file,{enableDoubleQuotedStringLiterals:false});
    try {
      if(process.platform!=='win32')chmodSync(file,0o600);
      db.exec('PRAGMA journal_mode=DELETE; PRAGMA synchronous=EXTRA; PRAGMA temp_store=MEMORY; PRAGMA secure_delete=ON; PRAGMA trusted_schema=OFF;');
      if(db.prepare('PRAGMA secure_delete').get().secure_delete!==1 ||
         db.prepare('PRAGMA journal_mode').get().journal_mode!=='delete')throw new Error('unsafe database settings');
      return fn(db);
    } finally {db.close();}
  }
  function decode(row) {
    const aad=scope+row.id+'/'+row.at+'/'+row.batch;
    const key=openBox(master,aad+'/key',row.wrapped);
    try {
      const data=JSON.parse(openBox(key,aad,row.payload).toString('utf8'));
      return {id:row.id,at:row.at,batch:row.batch,...data};
    } finally {key.fill(0);}
  }
  function encode({id,at,batch,group,item}) {
    const aad=scope+id+'/'+at+'/'+batch;
    const key=randomBytes(32);
    try {
      const payload=seal(key,aad,JSON.stringify({group,item}));
      return {wrapped:seal(master,aad+'/key',key),payload};
    } finally {key.fill(0);}
  }
  function lookup(db) {
    const find=db.prepare('SELECT * FROM entries WHERE id=?');
    return token=>{
      const row=find.get(token);
      if(!row)stale();
      return {...decode(row),version:versionOf(row.payload)};
    };
  }
  function getState(db) {
    const meta=db.prepare('SELECT data FROM metadata WHERE singleton=1').get();
    return meta ? JSON.parse(openBox(master,scope+'state',meta.data).toString('utf8')) : null;
  }
  function inserter(db) {
    const insert=db.prepare('INSERT INTO entries (id,at,batch,wrapped,payload) VALUES (?,?,?,?,?)');
    return (at,batch,group,item)=>{
      const token=id();
      const {wrapped,payload}=encode({id:token,at,batch,group,item});
      if(insert.run(token,at,batch,wrapped,payload).changes!==1)stale();
      return {id:token,at,batch,group,item,version:versionOf(payload)};
    };
  }
  function updater(db) {
    const update=db.prepare('UPDATE entries SET wrapped=?,payload=? WHERE id=?');
    return (entry,item)=>{
      const {wrapped,payload}=encode({...entry,item});
      if(update.run(wrapped,payload,entry.id).changes!==1)stale();
      return {...entry,item,version:versionOf(payload)};
    };
  }
  function save(db,state,added) {
    const insert=inserter(db);
    for(const row of state.rows) {
      const batch=id();
      for(const item of row.items) {
        const inserted=insert(row.at,batch,row.group,item);
        added?.push(forClassification(inserted));
      }
    }
    // 单独存储绑定、去重编号等状态。异步回复完成时不能写回旧消息。
    const next={...state,rows:[]};
    db.prepare('INSERT OR REPLACE INTO metadata VALUES (1,?)').run(seal(master,scope+'state',JSON.stringify(next)));
    return next;
  }
  function readRows(begin=0,end=Number.MAX_SAFE_INTEGER,withIds=false) {
    return use(db=>{
      const rows=[];
      let last;
      for(const raw of db.prepare('SELECT * FROM entries WHERE at>=? AND at<? ORDER BY at,seq').iterate(begin,end)) {
        const {id,batch,at,group,item}=decode(raw);
        if(batch!==last)rows.push({at,group,items:[]});
        rows.at(-1).items.push(withIds ? {...item,id} : item);
        last=batch;
      }
      return rows;
    });
  }
  use(db=>{
    db.exec('CREATE TABLE IF NOT EXISTS metadata(singleton INTEGER PRIMARY KEY CHECK(singleton=1),data BLOB NOT NULL);'+
      'CREATE TABLE IF NOT EXISTS entries(seq INTEGER PRIMARY KEY,id TEXT UNIQUE NOT NULL,at INTEGER NOT NULL,batch TEXT NOT NULL,wrapped BLOB NOT NULL,payload BLOB NOT NULL);'+
      'CREATE INDEX IF NOT EXISTS by_time ON entries(at,seq)');
    const state=getState(db);
    if(!state && existsSync(legacy)) {
      const previous=vault(root,appId,master).read();
      transaction(db,()=>{
        save(db,previous);
        const check=getState(db);
        const actual=Array.from(db.prepare('SELECT * FROM entries ORDER BY seq').iterate(),decode);
        const original=previous.rows.flatMap(r=>r.items.map(item=>({at:r.at,group:r.group,item})));
        if(JSON.stringify({...previous,rows:[]})!==JSON.stringify(check) ||
           JSON.stringify(actual.map(({at,group,item})=>({at,group,item})))!==JSON.stringify(original))throw new Error('archive migration failed');
      });
    }
    if(getState(db)) {
      retire(legacy+'.new');
      retire(legacy);
    } else if(existsSync(legacy+'.new'))throw new Error('incomplete old vault');
  });

  return {
    read:()=>use(getState),
    write:state=>use(db=>transaction(db,()=>save(db,state))),
    commit(state) {
      const added=[];
      const next=use(db=>transaction(db,()=>save(db,state,added)));
      return {state:next,added};
    },
    selected(ids,{chronological=false}={}) {
      checkIds(ids);
      if(!existsSync(file))stale();
      return use(db=>{
        // 网页从新到旧展示。同一次提交的各行收录时间相等，分类时也要按原顺序处理更正。
        const params=ids.map(()=>'?').join(',');
        const rows=db.prepare('SELECT * FROM entries WHERE id IN ('+params+') ORDER BY at,seq').all(...ids);
        if(rows.length!==ids.length)stale();
        const entries=rows.map(row=>forClassification({...decode(row),version:versionOf(row.payload)}));
        if(chronological)return entries;
        const byId=new Map(entries.map(item=>[item.id,item]));
        return ids.map(token=>byId.get(token));
      });
    },
    applyLabels(labels,entries) {
      if(!Array.isArray(labels) || labels.length>300)invalid();
      checkIds(labels.map(label=>label?.id));
      for(const {kind,priority} of labels)if(!validLabel(kind,priority))invalid();
      // 异步分类传入发起时的记录对象，模型可打乱返回顺序，但不能跨记录或覆盖之后的修改。
      let expected;
      if(entries!==undefined) {
        if(!Array.isArray(entries) || entries.length!==labels.length)invalid();
        checkIds(entries.map(entry=>entry?.id));
        expected=new Map(entries.map(entry=>[entry.id,versions.get(entry)]));
      }
      if(!existsSync(file))stale();
      // 只在事务里读取仍存在的原记录，用新密钥就地更新。任何一行失效则整批回滚。
      return use(db=>transaction(db,()=>{
        const read=lookup(db);
        const update=updater(db),written=[];
        for(const {id,kind,priority} of labels) {
          const entry=read(id);
          if(expected && expected.get(id)!==entry.version)stale();
          written.push(update(entry,{...entry.item,kind,priority}));
        }
        return verifyWrites(read,written);
      }));
    },
    loadRows:(begin,end)=>readRows(begin,end),
    loadChatRows:(begin,end)=>readRows(begin,end,true),
    applyChanges(changes,at) {
      checkChanges(changes,at);
      if(!existsSync(file))stale();
      // 在同一写事务里复核用户确认时看到的原文与分类。只操作记录，不覆盖绑定或去重状态。
      return use(db=>transaction(db,()=>{
        const read=lookup(db),insert=inserter(db),update=updater(db),written=[];
        for(const {action,id:token,group,text,kind,priority,expected} of changes) {
          const item={text,kind,priority,rank:kind==='任务'?1:3};
          if(action==='add') {
            written.push(insert(at,id(),group,item));
            continue;
          }
          const entry=read(token);
          verifySnapshot(entry,group,expected);
          written.push(update(entry,{...item,editedAt:at}));
        }
        return verifyWrites(read,written);
      }));
    },
    deleteTasks(changes) {
      const ids=checkTaskDeletes(changes);
      if(!existsSync(file))stale();
      return use(db=>transaction(db,()=>{
        // 持有写锁时逐条解密核对确认时的任务，整批符合才允许删除。
        const read=lookup(db);
        for(const [index,id] of ids.entries()) {
          const entry=read(id);
          if(entry.item.kind!=='任务')stale();
          verifySnapshot(entry,changes[index].group,changes[index].expected);
        }
        const where=' WHERE id IN ('+ids.map(()=>'?').join(',')+')';
        const total=db.prepare('SELECT total_changes() AS n');
        const before=total.get().n;
        const removed=db.prepare('DELETE FROM entries'+where).run(...ids).changes;
        // changes 仅统计 DELETE 本身。再核对附带写入次数和剩余记录，异常时整批回滚。
        if(removed!==ids.length || total.get().n-before!==removed ||
           db.prepare('SELECT 1 FROM entries'+where).get(...ids))stale();
        return removed;
      }));
    },
    list({page=1,query='',group='',from='',to='',kind=''}) {
      if(!Number.isSafeInteger(page) || page<1 || page>1e8 || typeof query!=='string' || query.length>120 ||
         typeof group!=='string' || group.length>24 || !['','任务','信息','未分类'].includes(kind))invalid();
      const begin=from===''?0:dateStart(from);
      const end=to===''?Number.MAX_SAFE_INTEGER:dateStart(to)+86400000;
      if(end<=begin)invalid();
      const keyword=query.trim().toLowerCase();
      return use(db=>{
        const items=[],groups=new Set();
        let total=0,count=0;
        const start=(page-1)*pageSize;
        for(const raw of db.prepare('SELECT * FROM entries ORDER BY at DESC,seq DESC').iterate()) {
          const entry=decode(raw);
          const {id,at,group:name,item}=entry;
          const label=item.kind??'未分类';
          groups.add(name); count++;
          if(at<begin || at>=end || group && group!==name || kind && kind!==label ||
             keyword && !item.text.toLowerCase().includes(keyword))continue;
          if(total++>=start && items.length<pageSize)items.push({id,at,stamp:fullStamp(at),group:name,text:item.text,
            kind:label,priority:item.priority??'',...(item.editedAt!=null?{editedStamp:fullStamp(item.editedAt)}:{})});
        }
        return {items,groups:[...groups],page,pageSize,total,count};
      });
    },
    clear() {
      const count=use(db=>transaction(db,()=>{
        const removed=db.prepare('DELETE FROM entries').run().changes;
        db.exec('DELETE FROM metadata');
        return removed;
      }));
      unlinkSync(file);
      return count;
    },
    remove(ids) {
      checkIds(ids,pageSize);
      return use(db=>transaction(db,()=>{
        const drop=db.prepare('DELETE FROM entries WHERE id=?');
        for(const token of ids) {
          if(drop.run(token).changes!==1)throw new ArchiveError(409,'记录已变化，未删除任何内容。请刷新后重新选择。');
        }
        return ids.length;
      }));
    }
  };
}
