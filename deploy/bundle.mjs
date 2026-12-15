import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {lstatSync,readFileSync} from 'node:fs';
import {join} from 'node:path';

export const endpoint='https://bot.mikiaflx.uk/_deploy/qq-bot';
export const maxBytes=4*1024*1024;
export const hash=data=>createHash('sha256').update(data).digest('hex');
const required=['package.json','package-lock.json','cloud.mjs','cloud.test.mjs',
  'web/index.html','web/ui.js','web/style.css','web/mark.svg'];

// The receiver has its own installed copy of this policy. No archives, links,
// environment files, workflow code or systemd units enter an application release.
export function allowed(path){
  return /^(?:package(?:-lock)?\.json|[a-zA-Z0-9_-]+(?:\.test)?\.mjs|web\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+\.(?:html|js|css|svg))$/.test(path)
    && !['demo.mjs','worker.mjs'].includes(path);
}

export function decode(data,sha){
  if(!Buffer.isBuffer(data)||data.length>maxBytes)throw Error('Invalid bundle size');
  const payload=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(data));
  if(!/^[a-f0-9]{40}$/.test(sha)||payload.sha!==sha)throw Error('Commit mismatch');
  const {files}=payload;
  if(!files||typeof files!=='object'||Array.isArray(files)||Object.keys(files).length>400||
    !required.every(name=>Object.hasOwn(files,name))||
    !Object.entries(files).every(([name,body])=>allowed(name)&&typeof body==='string'&&!body.includes('\0')))
    throw Error('Unexpected release files');
  const pkg=JSON.parse(files['package.json']);
  const lock=JSON.parse(files['package-lock.json']);
  if(pkg.name!=='qq-private-digest'||lock.name!==pkg.name||lock.lockfileVersion!==3||
    !Object.hasOwn(lock.packages,'')||Object.entries(lock.packages).some(([path,item])=>path!==''&&
      (!/^node_modules\/(?:@[\w.-]+\/)?[\w.-]+(?:\/node_modules\/(?:@[\w.-]+\/)?[\w.-]+)*$/.test(path)||
      path.split('/').some(p=>p==='.'||p==='..')||item.link||
      !/^https:\/\/registry\.npmjs\.org\//.test(item.resolved)||!/^sha512-/.test(item.integrity))))
    throw Error('Expected a pinned npm registry lockfile');
  return files;
}

export function bundle(root,sha){
  const paths=execFileSync('git',['ls-files','-z'],{cwd:root,encoding:'utf8'}).split('\0');
  const files={};
  for(const name of paths.filter(allowed)){
    const path=join(root,name);
    if(!lstatSync(path).isFile())throw Error('Non-regular release file');
    files[name]=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(readFileSync(path));
  }
  const body=Buffer.from(JSON.stringify({sha,files}));
  decode(body,sha);
  return body;
}
