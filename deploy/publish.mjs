import {setTimeout as delay} from 'node:timers/promises';
import {bundle,endpoint,hash} from './bundle.mjs';

const env=process.env;
const sha=env.GITHUB_SHA;
async function current(){
  const res=await fetch('https://api.github.com/repos/mikiaflx-commits/qq_bot/git/ref/heads/main',{
    headers:{Authorization:'Bearer '+env.GH_TOKEN,Accept:'application/vnd.github+json'},
    redirect:'error',signal:AbortSignal.timeout(15000)
  });
  if(!res.ok)throw Error('Cannot check main');
  const head=(await res.json()).object?.sha;
  if(!/^[a-f0-9]{40}$/.test(head))throw Error('Missing main ref');
  return head===sha;
}
async function identity(digest){
  const url=new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL);
  url.searchParams.set('audience',endpoint+'/'+digest);
  const res=await fetch(url,{
    headers:{Authorization:'Bearer '+env.ACTIONS_ID_TOKEN_REQUEST_TOKEN},
    redirect:'error',signal:AbortSignal.timeout(15000)
  });
  if(!res.ok)throw Error('Cannot request an identity token');
  const token=(await res.json()).value;
  if(!token)throw Error('Missing identity token');
  return token;
}

async function publish(){
  const body=bundle(process.cwd(),sha);
  const digest=hash(body);
  for(let i=0;i<3;i++){
    if(!await current())return console.log('Skipped superseded commit',sha);
    const token=await identity(digest);
    const res=await fetch(endpoint,{
      method:'POST',body,redirect:'error',signal:AbortSignal.timeout(115000),
      headers:{Authorization:'Bearer '+token,'Content-Type':'application/json','X-Content-SHA256':digest}
    }).catch(()=>null);
    if(res?.ok){
      const data=await res.json();
      if(data.sha!==sha||data.status!=='active')throw Error('Unexpected release receipt');
      return console.log('Production verified',sha);
    }
    const status=res?.status||0;
    console.log('Deployment HTTP status',status);
    if(status&&![409,429,502,503,504,520,522,524].includes(status))break;
    await delay(4000*(i+1));
  }
  throw Error('Deployment could not be verified');
}

// Never include the runner's token URL, raw errors or response bodies in logs.
publish().catch(()=>{console.error('Publish failed. Check the qq-deploy service log.');process.exitCode=1;});
