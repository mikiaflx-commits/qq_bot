import {test} from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync, sign} from 'node:crypto';
import {verifyDeployment} from './oidc.mjs';

const {privateKey,publicKey} = generateKeyPairSync('rsa', {modulusLength:2048});
const jwk = {...publicKey.export({format:'jwk'}),alg:'RS256',use:'sig',kid:'local-key'};
const jwks = {keys:[jwk]};
const now = 1800000000;
const digest = 'ab'.repeat(32);
const sha = 'bc'.repeat(20);
const workflow = 'mikiaflx-commits/qq_bot/.github/workflows/deploy.yml@refs/heads/main';
const claims = {
  iss:'https://token.actions.githubusercontent.com',
  aud:'https://bot.mikiaflx.uk/_deploy/qq-bot/' + digest,
  sub:'repo:mikiaflx-commits@330775241/qq_bot@1495868716:ref:refs/heads/main',
  repository:'mikiaflx-commits/qq_bot', repository_owner:'mikiaflx-commits',
  repository_owner_id:'330775241', repository_id:'1495868716', repository_visibility:'private',
  sha,workflow_sha:sha,workflow_ref:workflow,ref:'refs/heads/main',ref_type:'branch',
  event_name:'push',base_ref:'',head_ref:'',run_number:'124',run_attempt:'2',
  iat:now-1,nbf:now-601,exp:now+299
};
const expected = {sha,runNumber:124,attempt:2};
const safeError = {message:'Invalid deployment identity'};
const part = value => Buffer.from(JSON.stringify(value)).toString('base64url');
function jwt(overrides={}, headers={}) {
  const head = part({alg:'RS256',typ:'JWT',kid:jwk.kid,x5t:'example-thumbprint',...headers});
  const body = part({...claims,...overrides});
  const data = head+'.'+body;
  return data+'.'+sign('RSA-SHA256',Buffer.from(data),privateKey).toString('base64url');
}
const valid = jwt();
const check = (token, options={}) => verifyDeployment(token,digest,{now,jwks,...options});

test('OIDC accepts only the main branch subjects with both immutable IDs independently verified',async()=>{
  assert.deepEqual(await check(valid),expected);
  const old = jwt({
    sub:'repo:mikiaflx-commits/qq_bot:ref:refs/heads/main',
    repository_owner_id:330775241,repository_id:1495868716,run_number:124,run_attempt:2,
    job_workflow_ref:workflow,job_workflow_sha:sha
  });
  assert.deepEqual(await check(old,{now:()=>now*1000}),expected);
  assert.deepEqual(await check(valid,{now:now*1000}),expected);
});

test('OIDC rejects an unrelated workflow, identity, branch, event or digest even with a valid signature',async()=>{
  for (const altered of [
    {iss:claims.iss+'.example.org'},{iss:claims.iss+'/'},{aud:[claims.aud]},
    {aud:claims.aud.replace('bot.', 'x.bot.')},{aud:claims.aud+'/'},
    {sub:claims.sub.replace('1495868716','1495868717')},{sub:'repo:'+claims.repository+':environment:production'},
    {sub:undefined},{repository:claims.repository+'-other'},{repository_owner:'other'},
    {repository_id:'1495868717'},{repository_owner_id:'330775242'},{repository_visibility:'public'},
    {ref:'refs/heads/dev'},{ref_type:'tag'},{event_name:'workflow_dispatch'},{event_name:'pull_request_target'},
    {base_ref:'main'},{head_ref:'test'},{environment:'production'},
    {workflow_ref:workflow.replace('deploy.yml','other.yml')},{workflow_ref:undefined},
    {workflow_sha:'d'.repeat(40)},{workflow_sha:undefined},{sha:sha.toUpperCase(),workflow_sha:sha.toUpperCase()},
    {job_workflow_ref:'org/other/.github/workflows/deploy.yml@main'},{job_workflow_sha:'f'.repeat(40)}
  ]) await assert.rejects(check(jwt(altered)),safeError);
  for (const hash of [digest.toUpperCase(),'e'.repeat(64),digest.slice(2),digest+' ',null]) {
    await assert.rejects(verifyDeployment(valid,hash,{now,jwks}),safeError);
  }
});

test('OIDC enforces short validity and positive safe decimal counters',async()=>{
  for (const changes of [
    {iat:undefined},{nbf:undefined},{exp:undefined},{iat:String(now)},{exp:now},
    {nbf:now+1},{iat:now+31},{iat:now-400,exp:now+1},{exp:now+3600},{iat:now+10,exp:now+1}
  ]) await assert.rejects(check(jwt(changes)),safeError);
  for (const bad of ['0',0,-1,1.5,'01','1e4','1.0',' 1','1\n','9007199254740992',null,true,['1'],undefined]) {
    for (const field of ['run_attempt','run_number']) {
      await assert.rejects(check(jwt({[field]:bad})),safeError);
    }
  }
  let timestamp = now;
  await assert.rejects(verifyDeployment(valid,digest,{now:()=>timestamp,fetch:async()=>{
    timestamp += 300;
    return Response.json(jwks);
  }}),safeError);
});

test('OIDC rejects unsupported headers, signatures, malformed input and ambiguous key sets',async()=>{
  const [head,body,sig] = valid.split('.');
  for (const token of [
    null,{},'1.2.3',valid+'.',valid+'=',valid+' '.repeat(16384),'Bearer '+valid,
    head+'.'+part({...claims,run_number:'555'})+'.'+sig,
    head+'.'+body+'.'+Buffer.alloc(256).toString('base64url'),
    jwt({},{alg:'none'}),jwt({},{alg:'HS256'}),jwt({},{typ:'other'}),jwt({},{kid:'missing'}),
    jwt({},{jku:'https://example.invalid'}),jwt({},{jwk}),jwt({},{crit:['b64'],b64:false})
  ]) await assert.rejects(check(token),safeError);
  for (const keys of [[],[jwk,jwk],[{...jwk,alg:'RS512'}],[{...jwk,use:'enc'}],
    [{...jwk,kty:'oct'}],[{...jwk,key_ops:['sign']}],[{...jwk,n:'AQAB'}]]) {
    await assert.rejects(check(valid,{jwks:{keys}}),safeError);
  }
});

test('OIDC uses only fixed GitHub JWKS, shares concurrent lookups and bounds bogus kid traffic',async()=>{
  const calls=[];
  const get=token=>verifyDeployment(token,digest,{now,fetch:request});
  async function request(url,options) {
    calls.push({url,options});
    return Response.json(jwks);
  }
  await assert.rejects(get(jwt({iss:'https://example.invalid'})),safeError);
  assert.equal(calls.length,0);
  const results=await Promise.all([get(valid),get(valid),get(valid)]);
  assert.deepEqual(results,[expected,expected,expected]);
  for(let i=0;i<10;i++)await assert.rejects(get(jwt({},{kid:'unknown-'+i})),safeError);
  assert.deepEqual(await get(valid),expected);
  assert.equal(calls.length,1);
  assert.equal(calls[0].url,'https://token.actions.githubusercontent.com/.well-known/jwks');
  assert.equal(calls[0].options.redirect,'error');
  assert.equal(calls[0].options.credentials,'omit');
  assert.ok(calls[0].options.signal instanceof AbortSignal);
});

test('OIDC fails closed and throttles JWKS failures without leaking token or upstream messages',async()=>{
  for (const fail of [
    ()=>{throw new Error('private error '+valid);},
    ()=>new Response('unavailable',{status:503}),
    ()=>Response.json(jwks,{headers:{'content-length':'9999999'}}),
    ()=>Response.json({...jwks,padding:'x'.repeat(65536)}),
    ()=>new Response('invalid json')
  ]) {
    let calls=0;
    const request=async()=>{calls++;return fail();};
    for(let i=0;i<2;i++)await assert.rejects(verifyDeployment(valid,digest,{now,fetch:request}),safeError);
    assert.equal(calls,1);
  }
});
