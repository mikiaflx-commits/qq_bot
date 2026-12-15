import {createServer} from 'node:http';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {decode,hash,endpoint,maxBytes} from './bundle.mjs';
import {verifyDeployment} from './oidc.mjs';
import {production} from './production.mjs';

const target=new URL(endpoint);
export function receiver(deploy,verify=verifyDeployment){
  let busy=false;
  const server=createServer({headersTimeout:8000,requestTimeout:20000,maxHeaderSize:16384},async(req,res)=>{
    const reply=(code,data={})=>{
      res.writeHead(code,{'Cache-Control':'no-store',Connection:'close','Content-Type':'application/json'});
      res.end(JSON.stringify(data));
    };
    if(req.method!=='POST'||req.url!==target.pathname||req.headers.host!==target.host||
      req.headers['x-forwarded-proto']!=='https')return reply(404);
    const digest=req.headers['x-content-sha256'];
    const token=/^Bearer ([\w.-]{10,12000})$/.exec(req.headers.authorization||'')?.[1];
    if(!token||typeof digest!=='string'||!/^[a-f0-9]{64}$/.test(digest))return reply(403);
    if(req.headers['content-type']!=='application/json'||req.headers['content-encoding'])return reply(415);
    if(Number(req.headers['content-length'])>maxBytes)return reply(413);
    let identity;
    try{identity=await verify(token,digest);}catch{return reply(403);}
    if(busy)return reply(409);
    busy=true;
    try{
      let files;
      try{
        const chunks=[];
        let length=0;
        for await(const chunk of req){
          length+=chunk.length;
          if(length>maxBytes)return reply(413);
          chunks.push(chunk);
        }
        const data=Buffer.concat(chunks);
        if(hash(data)!==digest)return reply(400);
        files=decode(data,identity.sha);
      }catch{return reply(400);}
      const status=await deploy(identity,digest,files);
      console.log('Run',identity.runNumber,identity.attempt,identity.sha,status);
      return reply(status==='active'?200:422,{sha:identity.sha,status});
    }catch(e){
      const code=['ACTIVATION_FAILED','ROLLBACK_FAILED','RECOVERY_REQUIRED','INVALID_LAYOUT'].includes(e?.code)?e.code:'DEPLOY_FAILED';
      console.error('Run failed',identity.runNumber,identity.attempt,identity.sha,code);
      return reply(500);
    }finally{busy=false;}
  });
  server.maxConnections=32;
  return server;
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  process.umask(0o077);
  const app=production('/home/admin/qq_bot');
  await app.recover();
  const server=receiver(app.deploy);
  server.listen(17692,'127.0.0.1');
  process.once('SIGTERM',()=>server.close());
}
