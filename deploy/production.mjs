import fs from 'node:fs';
import {get} from 'node:http';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {setTimeout as delay} from 'node:timers/promises';
import {dirname,join} from 'node:path';
import {activateRelease,recoverRelease} from './release.mjs';

const run=promisify(execFile);
const validSha=s=>typeof s==='string'&&/^[0-9a-f]{40}$/.test(s);
const active=root=>fs.realpathSync(join(root,'current'));

function probe(path,status){
  return new Promise((ok,fail)=>{
    const req=get({hostname:'127.0.0.1',port:17691,path,agent:false,
      headers:{Host:'bot.mikiaflx.uk','X-Forwarded-Proto':'https'},
      signal:AbortSignal.timeout(2000)},res=>{
      let body='';
      res.setEncoding('utf8');
      res.on('data',c=>body+=c);
      res.on('error',fail);
      res.on('end',()=>{
        if(res.statusCode!==status||res.headers['cache-control']!=='no-store')return fail(Error('HTTP'));
        ok(body);
      });
    });
    req.on('error',fail);
  });
}

export function service(root){
  const systemctl=(...args)=>run('systemctl',['--user',...args,'qq-digest.service'],{timeout:16000});
  return {
    root,
    restart:()=>systemctl('restart'),
    async check(){
      let previous;
      for(let i=0;i<16;i++){
        await delay(500);
        try{
          const pid=(await systemctl('show','-p','MainPID','--value')).stdout.trim();
          if(!/^[1-9]\d*$/.test(pid)||fs.realpathSync('/proc/'+pid+'/cwd')!==active(root))throw Error();
          const [html,status]=await Promise.all([probe('/',200),probe('/api/status',401)]);
          if(!html.includes('id="signin"')||typeof JSON.parse(status).error!=='string')throw Error();
          if(previous===pid)return;
          previous=pid;
        }catch{previous=undefined;}
      }
      throw Error('HEALTH_CHECK');
    }
  };
}

// Tests run before the private link exists. Do not forward HTTP credentials to subprocesses.
async function prepare(dir,root){
  const bin=join(root,'runtime/node/bin');
  const env={HOME:process.env.HOME,PATH:bin+':/usr/bin:/bin',TZ:'Asia/Shanghai',CI:'true'};
  const options={cwd:dir,env,maxBuffer:1024*1024,killSignal:'SIGKILL'};
  await run(join(bin,'npm'),['ci','--ignore-scripts','--no-fund','--no-audit','--fetch-retries=1',
    '--fetch-timeout=12000','--prefer-offline'],{...options,timeout:42000});
  await run(process.execPath,['--check','web/ui.js'],{...options,timeout:5000});
  await run(process.execPath,['--test'],{...options,timeout:36000});
}

// Only releases created by this receiver qualify for pruning. Never descend
// through the link to shared settings, or operate while rollback is pending.
function removeOwned(root,sha){
  if(!validSha(sha)||fs.existsSync(join(root,'.release-pending.json')))return;
  const dir=join(root,'releases',sha);
  if(!fs.existsSync(dir)||fs.realpathSync(dir)!==dir||active(root)===dir)return;
  const marker=join(dir,'.managed');
  if(!fs.lstatSync(marker,{throwIfNoEntry:false})?.isFile()||fs.readFileSync(marker,'utf8')!==sha)return;
  const link=join(dir,'private');
  if(fs.lstatSync(link,{throwIfNoEntry:false})){
    if(!fs.lstatSync(link).isSymbolicLink()||fs.readlinkSync(link)!=='../../private')return;
    fs.unlinkSync(link);
  }
  fs.rmSync(dir,{recursive:true});
}

export function production(root,ops=service(root),build=prepare,activate=activateRelease){
  const state=join(root,'automation','last-run.json');
  const releases=join(root,'releases');
  function remember(record){
    fs.writeFileSync(state+'.new',JSON.stringify(record),{mode:0o600,flush:true});
    fs.renameSync(state+'.new',state);
    const fd=fs.openSync(dirname(state),'r');
    try{fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
  }
  return {
    recover:()=>recoverRelease(ops),
    async deploy({sha,runNumber,attempt},digest,files){
      if(!validSha(sha)||fs.realpathSync(releases)!==releases)throw Error('LAYOUT');
      const prior=fs.existsSync(state)?JSON.parse(fs.readFileSync(state,'utf8')):null;
      if(prior&&(runNumber<prior.runNumber||(runNumber===prior.runNumber&&
        (sha!==prior.sha||digest!==prior.digest||attempt<prior.attempt))))return 'stale';
      const candidate=join(releases,sha);
      const same=active(root)===candidate;
      if(prior&&runNumber===prior.runNumber&&attempt===prior.attempt&&!same)return 'duplicate';
      if(fs.existsSync(join(root,'.release-pending.json')))throw Error('RECOVERY_REQUIRED');
      const record={sha,runNumber,attempt,digest};
      remember(record);
      if(same){
        await ops.check();
        return 'active';
      }
      removeOwned(root,sha);
      fs.mkdirSync(candidate,{mode:0o700});
      fs.writeFileSync(join(candidate,'.managed'),sha,{flag:'wx',mode:0o600});
      try{
        for(const [name,body] of Object.entries(files)){
          const path=join(candidate,name);
          fs.mkdirSync(dirname(path),{recursive:true,mode:0o700});
          fs.writeFileSync(path,body,{flag:'wx',mode:0o600});
        }
        await build(candidate,root);
        const result=await activate({...ops,candidate,sha});
        try{
          for(const old of fs.readdirSync(releases)){
            if(old!==sha&&old!==result.previous)removeOwned(root,old);
          }
        }catch{console.warn('Release cleanup deferred');}
        return 'active';
      }catch(error){
        removeOwned(root,sha);
        throw error;
      }
    }
  };
}
