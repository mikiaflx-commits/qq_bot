import {createServer} from 'node:http';
import {readFileSync, mkdirSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {cloudControl,Problem} from './cloud-control.mjs';
import {webAuth} from './web-auth.mjs';
import {ArchiveError} from './archive.mjs';

const hostname='bot.mikiaflx.uk';
const origin='https://'+hostname;
const here=fileURLToPath(new URL('.',import.meta.url));

async function input(req) {
  if (req.headers.origin!==origin || !/^application\/json(;|$)/i.test(req.headers['content-type'] || '')) throw new Problem(403,'请求来源无效。');
  const chunks=[];
  let size=0;
  for await (const chunk of req) {
    size+=chunk.length;
    if (size>8192) throw new Problem(413,'内容过长。');
    chunks.push(chunk);
  }
  try {
    const obj=JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (obj && typeof obj==='object' && !Array.isArray(obj)) return obj;
  } catch {}
  throw new Problem(400,'请求格式无效。');
}

export function dashboard(control,passFile) {
  const auth=webAuth(passFile);
  const files=new Map([['/', ['index.html','text/html']],['/style.css',['style.css','text/css']],['/ui.js',['ui.js','application/javascript']],['/mark.svg',['mark.svg','image/svg+xml']]]);
  const server=createServer({requestTimeout:12000,headersTimeout:10000},async (req,res)=>{
    const reply=(code,body)=>{
      res.writeHead(code,{'Content-Type':'application/json; charset=utf-8'});
      res.end(JSON.stringify(body));
    };
    res.setHeader('Cache-Control','no-store');
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('X-Frame-Options','DENY');
    res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('Permissions-Policy','camera=(),microphone=(),geolocation=()');
    res.setHeader('Strict-Transport-Security','max-age=31536000');
    res.setHeader('Content-Security-Policy',"default-src 'self'; object-src 'none'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'; connect-src 'self'; script-src 'self'; style-src 'self'");
    try {
      if (req.headers.host!==hostname) return reply(421,{});
      if (req.headers['x-forwarded-proto']!=='https') {
        if (req.method!=='GET') return reply(403,{});
        res.writeHead(308,{Location:origin+'/'}); return res.end();
      }
      if (req.method==='GET' && files.has(req.url)) {
        const [file,type]=files.get(req.url);
        const data=readFileSync(join(here,'web',file));
        res.writeHead(200,{'Content-Type':type+'; charset=utf-8'});
        return res.end(data);
      }
      if (req.method==='GET' && req.url==='/api/status') {
        auth.lookup(req);
        return reply(200,control.status());
      }
      if (req.method!=='POST' || !req.url.startsWith('/api/')) return reply(404,{});
      const body=await input(req);
      const action=req.url.slice(5);
      if (action==='login') {
        await auth.verify(req,body.password);
        auth.login(res);
        return reply(200,control.status());
      }
      auth.lookup(req);
      if (action==='logout') {auth.logout(req,res);return reply(200,{});}
      if (action==='password') {await auth.change(req,res,body);return reply(200,{});}
      if (['archive','remove','classify'].includes(action)) return reply(200,await control.manage(action,body));
      if (action==='terminate') {
        await auth.verify(req,body.password);
        auth.lookup(req);
        return reply(200,await control.update(action,body));
      }
      if (!['save','start','stop','ai','schedule'].includes(action)) return reply(404,{});
      return reply(200,await control.update(action,body));
    } catch (e) {
      if (e instanceof Problem || e instanceof ArchiveError) return reply(e.code,{error:e.message});
      return reply(500,{error:'服务器暂时无法处理请求，请稍后重试。'});
    }
  });
  server.maxConnections=64;
  return server;
}

if (process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  process.umask(0o077);
  const dir=join(here,'private');
  mkdirSync(dir,{recursive:true,mode:0o700});
  const control=cloudControl(dir);
  const server=dashboard(control,join(dir,'admin.hash'));
  server.listen(17691,'127.0.0.1');
  const stop=async()=>{
    server.close();
    await control.shutdown();
    process.exit(0);
  };
  process.once('SIGINT',stop);
  process.once('SIGTERM',stop);
}
