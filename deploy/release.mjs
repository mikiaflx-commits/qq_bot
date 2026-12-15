import fs from 'node:fs';
import {randomUUID} from 'node:crypto';
import {basename,dirname,isAbsolute,join,resolve} from 'node:path';

const shaPattern=/^[0-9a-f]{40}$/;
const linkPattern=/^(?:\.\/)?releases\/[0-9a-f]{40}$/;
const busy=new Set();
const stat=path=>fs.lstatSync(path,{throwIfNoEntry:false});
const directory=path=>stat(path)?.isDirectory()===true;

// 只向部署调用方暴露固定错误码，底层异常可能带日志、路径或凭据。
export class ReleaseError extends Error {
  constructor(code){
    super(code);
    this.name='ReleaseError';
    this.code=code;
    this.rolledBack=code==='ACTIVATION_FAILED';
  }
}
function requireSafe(condition,code='INVALID_LAYOUT'){
  if(!condition)throw new ReleaseError(code);
}

function syncDirectory(path){
  if(process.platform==='win32')return;
  const fd=fs.openSync(path,'r');
  try {fs.fsyncSync(fd);} finally {fs.closeSync(fd);}
}

function validateDirectories(ctx){
  requireSafe(directory(ctx.root) && fs.realpathSync.native(ctx.root)===ctx.root &&
    directory(ctx.releases) && directory(ctx.data));
}

// 服务应只有一个部署进程。额外阻止同进程内的启动恢复与部署互相覆盖。
async function run(options,work){
  const {root,restart,check}=options??{};
  requireSafe(typeof root==='string' && isAbsolute(root) && resolve(root)===root &&
    dirname(root)!==root && typeof restart==='function' && typeof check==='function');
  requireSafe(!busy.has(root),'RELEASE_BUSY');
  busy.add(root);
  try {
    const ctx={root,restart,check,current:join(root,'current'),releases:join(root,'releases'),
      data:join(root,'private'),pending:join(root,'.release-pending.json')};
    validateDirectories(ctx);
    return await work(ctx);
  } catch(error) {
    if(error instanceof ReleaseError)throw error;
    throw new ReleaseError('RELEASE_IO');
  } finally {busy.delete(root);}
}

function current(ctx){
  // 重启或检查期间目录可能已被替换。回滚前重新验证，不能沿新链接写出根目录。
  validateDirectories(ctx);
  requireSafe(stat(ctx.current)?.isSymbolicLink());
  const target=fs.readlinkSync(ctx.current);
  requireSafe(linkPattern.test(target));
  return target;
}

function installed(ctx,link){
  const release=join(ctx.releases,basename(link));
  requireSafe(directory(release) && !stat(join(release,'runtime')));
  const data=join(release,'private');
  requireSafe(stat(data)?.isSymbolicLink());
  const target=fs.readlinkSync(data);
  requireSafe(target==='../../private' || target===ctx.data);
}

function mark(ctx,record){
  const temp=join(ctx.root,'.pending-'+randomUUID());
  fs.writeFileSync(temp,record,{flag:'wx',mode:0o600,flush:true});
  // 用硬链接原子发布完整标记，已有待恢复事务时绝不覆盖。
  try {fs.linkSync(temp,ctx.pending);} finally {fs.unlinkSync(temp);}
  syncDirectory(ctx.root);
}

function readMarker(ctx){
  const s=stat(ctx.pending);
  requireSafe(s?.isFile() && s.size>0 && s.size<=256);
  const fd=fs.openSync(ctx.pending,fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {return fs.readFileSync(fd,'utf8');} finally {fs.closeSync(fd);}
}

function switchTo(ctx,from,to){
  requireSafe(current(ctx)===from);
  installed(ctx,to);
  const temp=join(ctx.root,'.current-'+randomUUID());
  fs.symlinkSync(to,temp,'dir');
  try {fs.renameSync(temp,ctx.current);}
  catch(error){
    if(stat(temp)?.isSymbolicLink() && fs.readlinkSync(temp)===to)fs.unlinkSync(temp);
    throw error;
  }
  syncDirectory(ctx.root);
}

async function startAndCommit(ctx,target,record){
  requireSafe((await ctx.restart())!==false);
  requireSafe((await ctx.check())!==false);
  requireSafe(current(ctx)===target && readMarker(ctx)===record);
  installed(ctx,target);
  fs.unlinkSync(ctx.pending);
  try {syncDirectory(ctx.root);}
  catch(error){
    // 删除标记未能持久化时，回滚前恢复待处理标记。
    mark(ctx,record);
    throw error;
  }
}

async function restore(ctx,record){
  const {previous,sha}=JSON.parse(record);
  requireSafe(typeof previous==='string' && linkPattern.test(previous) &&
    typeof sha==='string' && shaPattern.test(sha) && basename(previous)!==sha);
  const active=current(ctx);
  installed(ctx,previous);
  if(active!==previous){
    requireSafe(active==='releases/'+sha);
    switchTo(ctx,active,previous);
  }
  // 断电也可能发生在切回旧链接之后、旧服务尚未重新启动之前。
  await startAndCommit(ctx,previous,record);
  return {recovered:true,sha:basename(previous),failed:sha};
}

export async function recoverRelease(options){
  return run(options,async ctx=>{
    if(!stat(ctx.pending))return {recovered:false};
    try {return await restore(ctx,readMarker(ctx));}
    catch {throw new ReleaseError('RECOVERY_FAILED');}
  });
}

export async function activateRelease(options){
  return run(options,async ctx=>{
    const {candidate,sha}=options;
    requireSafe(!stat(ctx.pending),'RECOVERY_REQUIRED');
    requireSafe(typeof sha==='string' && shaPattern.test(sha) &&
      candidate===join(ctx.releases,sha) && directory(candidate),'INVALID_RELEASE');
    const previous=current(ctx);
    installed(ctx,previous);
    if(basename(previous)===sha)return {changed:false,sha,previous:sha};
    const data=join(candidate,'private');
    requireSafe(!stat(data) && !stat(join(candidate,'runtime')),'INVALID_RELEASE');
    const target='releases/'+sha,record=JSON.stringify({previous,sha});
    fs.symlinkSync('../../private',data,'dir');
    syncDirectory(candidate);
    syncDirectory(ctx.releases);
    mark(ctx,record);
    try {
      switchTo(ctx,previous,target);
      await startAndCommit(ctx,target,record);
      return {changed:true,sha,previous:basename(previous)};
    } catch {
      try {await restore(ctx,record);}
      catch {throw new ReleaseError('ROLLBACK_FAILED');}
      throw new ReleaseError('ACTIVATION_FAILED');
    }
  });
}
