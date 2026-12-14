import {scrypt,randomBytes,timingSafeEqual} from 'node:crypto';
import {readFileSync, writeFileSync, renameSync} from 'node:fs';
import {promisify} from 'node:util';
import {Problem} from './cloud-control.mjs';
const derive=promisify(scrypt);
const params={N:32768,r:8,p:1,maxmem:64*1024*1024};
const token=()=>randomBytes(32).toString('base64url');
const ttl=12*3600;
const cookieName='__Host-digest';

export async function passwordHash(password) {
  const salt=randomBytes(16);
  const hash=await derive(password,salt,32,params);
  return JSON.stringify({salt:salt.toString('hex'),hash:hash.toString('hex')});
}
export function webAuth(path) {
  let credential=JSON.parse(readFileSync(path,'utf8'));
  const sessions=new Map(), limits=new Map();
  let checks=0;
  const cookie=(v,age)=>cookieName+'='+v+'; Secure; HttpOnly; SameSite=Strict; Path=/; Max-Age='+age;
  function lookup(req) {
    const value=(req.headers.cookie || '').split(/;\s*/).find(c=>c.startsWith(cookieName+'='));
    const id=value?.slice(cookieName.length+1);
    if (!(sessions.get(id)>Date.now())) throw new Problem(401,'请重新登录。');
    return id;
  }
  async function verify(req,password) {
    const ip=req.headers['cf-connecting-ip'] || req.socket.remoteAddress;
    const now=Date.now();
    for (const [key,entry] of limits) if (entry.expires<=now) limits.delete(key);
    const entry=limits.get(ip) || {expires:now+600000,count:0};
    if (entry.count>=8 || checks>=3 || limits.size>5000) throw new Problem(429,'尝试次数过多，请稍后再试。');
    entry.count++;
    limits.set(ip,entry);
    if (typeof password!=='string' || password.length>256) throw new Problem(400,'请检查管理密码。');
    checks++;
    try {
      const previous=credential;
      const hash=await derive(password, Buffer.from(previous.salt,'hex'),32,params);
      if (previous!==credential || !timingSafeEqual(hash,Buffer.from(credential.hash,'hex'))) throw new Problem(403,'管理密码不正确。');
      limits.delete(ip);
      return previous;
    } finally { checks--; }
  }
  function login(res) {
    for (const [id,expiry] of sessions) if (expiry<=Date.now()) sessions.delete(id);
    while (sessions.size>=12) sessions.delete(sessions.keys().next().value);
    const id=token();
    sessions.set(id,Date.now()+ttl*1000);
    res.setHeader('Set-Cookie',cookie(id,ttl));
  }
  async function change(req,res,{password,next}) {
    const current=await verify(req,password);
    if (typeof next!=='string' || next.trim().length<14 || next.length>128 || next===password) throw new Problem(400,'请使用 14 至 128 位的新管理密码。');
    const record=await passwordHash(next);
    lookup(req);
    if (current!==credential) throw new Problem(409,'管理密码已变化，请重新登录。');
    writeFileSync(path+'.new',record,{mode:0o600,flush:true});
    renameSync(path+'.new',path);
    credential=JSON.parse(record);
    sessions.clear();
    login(res);
  }
  function logout(req,res) {
    sessions.delete(lookup(req));
    res.setHeader('Set-Cookie',cookie('',0));
  }
  return {lookup,verify,login,change,logout};
}
