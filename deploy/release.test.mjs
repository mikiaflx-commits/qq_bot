import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {activateRelease,recoverRelease,ReleaseError} from './release.mjs';

const previous='a'.repeat(40),sha='b'.repeat(40);
const oldLink='./releases/'+previous,newLink='releases/'+sha;
const rejected=code=>error=>error instanceof ReleaseError && error.code===code &&
  error.message===code && !error.cause && error.rolledBack===(code==='ACTIVATION_FAILED');
const stat=path=>fs.lstatSync(path,{throwIfNoEntry:false});

// Windows 沙箱无创建链接的权限。用真实文件的文件号记录链接目标，重命名仍走文件系统。
// Linux 直接运行所有软链接、目录同步及原子替换操作。
function emulateLinksOnWindows(t){
  if(process.platform!=='win32')return;
  const links=new Map(),lstat=fs.lstatSync,readlink=fs.readlinkSync;
  const id=info=>info?.isFile() && !info.size && info.ino;
  t.mock.method(fs,'linkSync',(from,to)=>fs.copyFileSync(from,to,fs.constants.COPYFILE_EXCL));
  t.mock.method(fs,'symlinkSync',(target,path)=>{
    fs.writeFileSync(path,'',{flag:'wx'});
    links.set(id(lstat(path)),target);
  });
  t.mock.method(fs,'readlinkSync',path=>links.get(id(lstat(path)))??readlink(path));
  t.mock.method(fs,'lstatSync',(path,options)=>{
    const info=lstat(path,options);
    if(links.has(id(info)))Object.assign(info,{isFile:()=>false,isSymbolicLink:()=>true});
    return info;
  });
}

function fixture(t){
  emulateLinksOnWindows(t);
  const root=fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(),'digest-release-')));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const releases=join(root,'releases'),old=join(releases,previous),candidate=join(releases,sha);
  const current=join(root,'current'),pending=join(root,'.release-pending.json');
  for(const dir of [releases,old,candidate,join(root,'private'),join(root,'runtime')])fs.mkdirSync(dir);
  fs.symlinkSync('../../private',join(old,'private'),'dir');
  fs.symlinkSync(oldLink,current,'dir');
  const events=[];
  const active=()=>fs.readlinkSync(current);
  const restart=async()=>{events.push('start '+active());};
  const check=async()=>{events.push('check '+active());};
  return {root,releases,old,candidate,current,pending,events,active,
    options:{root,candidate,sha,restart,check}};
}

test('先接入共享数据再切换，重启和检查时均有恢复标记，重复部署不重启',async t=>{
  const f=fixture(t);
  const restart=async()=>{
    assert.ok(stat(f.pending).isFile());
    assert.equal(fs.readlinkSync(join(f.candidate,'private')),'../../private');
    if(process.platform!=='win32')
      assert.equal(fs.realpathSync(join(f.current,'private')),join(f.root,'private'));
    await f.options.restart();
  };
  const check=async()=>{assert.ok(stat(f.pending).isFile());await f.options.check();};
  assert.deepEqual(await activateRelease({...f.options,restart,check}),{changed:true,sha,previous});
  assert.equal(f.active(),newLink);
  assert.equal(stat(f.pending),undefined);
  assert.ok(stat(f.old).isDirectory());
  assert.equal(fs.readlinkSync(join(f.old,'private')),'../../private');
  assert.deepEqual(await activateRelease(f.options),{changed:false,sha,previous:sha});
  assert.deepEqual(await recoverRelease(f.options),{recovered:false});
  assert.deepEqual(f.events,['start '+newLink,'check '+newLink]);
});

for(const stage of ['restart','check']){
  test(stage+' 失败后恢复原链接并重新检查，异常不泄露详细日志',async t=>{
    const f=fixture(t);
    const fail=async()=>{
      await f.options[stage]();
      if(f.active()===newLink){
        if(stage==='restart')throw new Error('sensitive callback output');
        return false;
      }
    };
    await assert.rejects(activateRelease({...f.options,[stage]:fail}),rejected('ACTIVATION_FAILED'));
    assert.equal(f.active(),oldLink);
    assert.equal(stat(f.pending),undefined);
    assert.ok(stat(f.candidate).isDirectory());
    assert.deepEqual(f.events,['start '+newLink,...(stage==='check'?['check '+newLink]:[]),
      'start '+oldLink,'check '+oldLink]);
  });
}

test('回滚服务未恢复时保留标记并阻止新部署，重试成功才清理',async t=>{
  const f=fixture(t),broken={...f.options,check:async()=>false};
  await assert.rejects(activateRelease(broken),rejected('ROLLBACK_FAILED'));
  assert.equal(f.active(),oldLink);
  await assert.rejects(activateRelease(f.options),rejected('RECOVERY_REQUIRED'));
  await assert.rejects(recoverRelease(broken),rejected('RECOVERY_FAILED'));
  assert.ok(stat(f.pending).isFile());
  assert.deepEqual(await recoverRelease(f.options),{recovered:true,sha:previous,failed:sha});
  assert.deepEqual(f.events.slice(-2),['start '+oldLink,'check '+oldLink]);
  assert.equal(stat(f.pending),undefined);
});

test('模拟切换后尚未提交时断电，启动恢复原版本，重复恢复无副作用',async t=>{
  const f=fixture(t);
  let transaction;
  await activateRelease({...f.options,check:async()=>{transaction=fs.readFileSync(f.pending);}});
  fs.writeFileSync(f.pending,transaction,{flag:'wx'});
  assert.equal(f.active(),newLink);
  assert.deepEqual(await recoverRelease(f.options),{recovered:true,sha:previous,failed:sha});
  assert.equal(f.active(),oldLink);
  assert.equal(stat(f.pending),undefined);
  assert.deepEqual(await recoverRelease(f.options),{recovered:false});
  assert.deepEqual(f.events,['start '+newLink,'start '+oldLink,'check '+oldLink]);
});

test('重启期间不允许并发激活或恢复',async t=>{
  const f=fixture(t);
  const gate=Promise.withResolvers();
  const active=activateRelease({...f.options,restart:()=>gate.promise});
  try {
    await assert.rejects(activateRelease(f.options),rejected('RELEASE_BUSY'));
    await assert.rejects(recoverRelease(f.options),rejected('RELEASE_BUSY'));
  } finally {gate.resolve();await active;}
  assert.equal(f.active(),newLink);
});

test('健康检查期间版本目录被链接替换，阻止越界写入并保留恢复标记',async t=>{
  const f=fixture(t),detached=join(f.root,'detached');
  const check=async()=>{
    fs.renameSync(f.releases,detached);
    fs.symlinkSync('detached',f.releases,'dir');
  };
  await assert.rejects(activateRelease({...f.options,check}),rejected('ROLLBACK_FAILED'));
  assert.ok(stat(f.pending).isFile());
  assert.equal(f.active(),newLink);
  assert.equal(fs.readlinkSync(f.releases),'detached');
  fs.unlinkSync(f.releases);
  fs.renameSync(detached,f.releases);
  await recoverRelease(f.options);
  assert.equal(f.active(),oldLink);
});

test('拒绝共享数据链接指向非约定目录',async t=>{
  const f=fixture(t),data=join(f.old,'private');
  fs.unlinkSync(data);
  fs.symlinkSync('../../runtime',data,'dir');
  await assert.rejects(activateRelease(f.options),rejected('INVALID_LAYOUT'));
  assert.equal(fs.readlinkSync(data),'../../runtime');
  assert.equal(stat(join(f.candidate,'private')),undefined);
  assert.deepEqual(f.events,[]);
});

test('拒绝非规范版本号、越界候选目录、预置数据和运行时',async t=>{
  const f=fixture(t);
  for(const params of [{sha:sha.toUpperCase()},{sha:'../'+sha},{sha:sha.slice(1)},
    {candidate:f.root},{candidate:f.old},{candidate:f.releases+'/../releases/'+sha}]){
    await assert.rejects(activateRelease({...f.options,...params}),rejected('INVALID_RELEASE'));
  }
  for(const name of ['private','runtime']){
    const path=join(f.candidate,name);
    fs.mkdirSync(path);
    await assert.rejects(activateRelease(f.options),rejected('INVALID_RELEASE'));
    fs.rmdirSync(path);
    fs.symlinkSync('../../absent',path,'dir');
    await assert.rejects(activateRelease(f.options),rejected('INVALID_RELEASE'));
    assert.equal(fs.readlinkSync(path),'../../absent');
    fs.unlinkSync(path);
  }
  fs.rmdirSync(f.candidate);
  fs.symlinkSync('..',f.candidate,'dir');
  await assert.rejects(activateRelease(f.options),rejected('INVALID_RELEASE'));
  assert.equal(f.active(),oldLink);
  assert.equal(stat(f.pending),undefined);
  assert.deepEqual(f.events,[]);
});

test('拒绝绝对链接、越界链接和非链接的 current，保留原条目',async t=>{
  const f=fixture(t);
  fs.unlinkSync(f.current);
  for(const target of [f.old,'../releases/'+previous,'releases/../releases/'+previous]){
    fs.symlinkSync(target,f.current,'dir');
    await assert.rejects(activateRelease(f.options),rejected('INVALID_LAYOUT'));
    assert.equal(f.active(),target);
    fs.unlinkSync(f.current);
  }
  fs.mkdirSync(f.current);
  await assert.rejects(activateRelease(f.options),rejected('INVALID_LAYOUT'));
  assert.ok(stat(f.current).isDirectory());
  assert.equal(stat(join(f.candidate,'private')),undefined);
  assert.deepEqual(f.events,[]);
});

test('标记损坏、越界、指向无关版本或是符号链接时拒绝恢复，不误删任何条目',async t=>{
  const f=fixture(t);
  for(const raw of ['{','x'.repeat(257),JSON.stringify({previous:'../releases/'+previous,sha}),
    JSON.stringify({previous:newLink,sha:'c'.repeat(40)})]){
    fs.writeFileSync(f.pending,raw);
    await assert.rejects(recoverRelease(f.options),rejected('RECOVERY_FAILED'));
    assert.equal(fs.readFileSync(f.pending,'utf8'),raw);
  }
  fs.unlinkSync(f.pending);
  fs.symlinkSync('current',f.pending,'dir');
  await assert.rejects(recoverRelease(f.options),rejected('RECOVERY_FAILED'));
  assert.equal(fs.readlinkSync(f.pending),'current');
  assert.equal(f.active(),oldLink);
  assert.deepEqual(f.events,[]);
});
