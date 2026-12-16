import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {setTimeout as wait} from 'node:timers/promises';
import {WebSocketServer} from 'ws';
import {QQBot} from '@tencent-connect/qqbot-nodejs';
import {connect} from './bridge.mjs';
import {createAnalyzer} from './openai-digest.mjs';

// 使用腾讯 SDK 的真实握手、事件分派和 HTTP 序列化，服务端只监听回环地址。
test('官方 SDK 与本地模拟网关完成绑定、提交、私聊查询和主动日报', {timeout:15000}, async t=>{
  const posts=[];
  const notes={};
  let stored, peer, intent;
  const api = createServer(async(req,res)=>{
    const chunks=[];
    for await (const c of req) chunks.push(c);
    const data=chunks.length ? JSON.parse(Buffer.concat(chunks)) : null;
    res.setHeader('Content-Type','application/json');
    if (req.url==='/app/getAppAccessToken') return res.end(JSON.stringify({access_token:'fake',expires_in:7200}));
    if (req.url==='/gateway') return res.end(JSON.stringify({url:'ws://127.0.0.1:'+api.address().port}));
    posts.push({path:req.url,body:data});
    res.end(JSON.stringify({id:'o'+posts.length,timestamp:new Date().toISOString()}));
  });
  const gateway=new WebSocketServer({server:api});
  const control=new AbortController();
  const requests=[];
  const photos=[];
  const ai=createAnalyzer('sdk-test-only',{readImages:async items=>{
    photos.push(items);
    return ['data:image/png;base64,dGVzdA=='];
  },send:async(_url,opts)=>{
    requests.push(JSON.parse(opts.body));
    const text=requests.at(-1).text?.format?.name==='image_notes'?
      JSON.stringify({items:[{text:'请带练习册',priority:'中',kind:'任务'}]}):'先做作业。';
    return Response.json({status:'completed',output:[{type:'message',content:[{type:'output_text',text}]}]});
  }});
  let enabled=false;
  t.after(()=>{
    control.abort();
    ai.stop();
    peer?.terminate();
    gateway.close();
    api.closeAllConnections();
    api.close();
  });
  api.listen(0,'127.0.0.1');
  await once(api,'listening');
  const address='http://127.0.0.1:'+api.address().port;
  const bot=new QQBot({appId:'12345678',appSecret:'local-mock',baseUrl:address,tokenBaseUrl:address,intents:1<<25});
  let seq=0;
  const dispatch=(type,data)=>peer.send(JSON.stringify({op:0,t:type,s:++seq,d:data}));
  gateway.on('connection',socket=>{
    peer=socket;
    socket.on('message',frame=>{
      const p=JSON.parse(frame);
      if (p.op===2) {
        intent=p.d.intents;
        dispatch('READY',{session_id:'sample-session',user:{id:'bot'}});
      }
      if (p.op===1) peer.send(JSON.stringify({op:11,d:null}));
    });
    socket.send(JSON.stringify({op:10,d:{heartbeat_interval:30000}}));
  });
  let now=Date.parse('2026-12-14T20:59:59+08:00');
  const done=connect({bot,groups:['班级'],signal:control.signal,now:()=>now,getAI:()=>enabled?ai:undefined,
    notice:(k,v)=>{notes[k]=v;},
    store:{read:()=>stored,write:s=>{stored=s;}}});
  async function until(pred,label) {
    for (let retry=0;retry<300;retry++) {
      if (pred()) return;
      await wait(25);
    }
    assert.fail(label+' timed out '+(notes.warning || ''));
  }
  const message=(id,text,sender='me',attachments)=>dispatch('C2C_MESSAGE_CREATE',{
    id,author:{user_openid:sender},timestamp:new Date(now).toISOString(),content:text,attachments
  });
  await until(()=>notes.pin,'ready');
  assert.equal(intent,1<<25);
  message('1',notes.pin);
  await until(()=>posts.length===1,'bind reply');
  assert.equal(posts[0].body.msg_id,'1');
  assert.match(posts[0].body.content,/绑定成功/);
  message('2','汇总','outsider');
  dispatch('GROUP_AT_MESSAGE_CREATE',{id:'group1',author:{member_openid:'me'},group_openid:'club',content:'群内信息'});
  message('3','请在明天 18:00 前提交作业');
  await until(()=>posts.length===2,'submit');
  message('4','汇总');
  await until(()=>posts.length===3,'query');
  assert.equal(posts[2].body.msg_id,'4');
  assert.match(posts[2].body.content,/提交作业/);
  assert.doesNotMatch(posts[2].body.content,/群内信息/);
  now+=2000;
  await until(()=>stored.last?.status==='done','schedule');
  assert.equal(posts.length,4);
  assert.ok(posts.every(x=>x.path==='/v2/users/me/messages'));
  assert.equal(posts[3].body.msg_id,undefined);
  assert.match(posts[3].body.content,/群消息日报/);
  enabled=true;
  message('5','使用AI');
  await until(()=>posts.length===5,'enter chat');
  assert.match(posts[4].body.content,/已进入 AI 对话/);
  message('6','优先做什么？');
  await until(()=>posts.length===6,'chat');
  assert.equal(requests.length,1);
  assert.match(requests[0].input[0].content,/提交作业/);
  assert.equal(posts[5].body.msg_id,'6');
  assert.equal(posts[5].body.content,'【AI 生成】本轮未写入记录\n先做作业。');
  message('7','关闭');
  await until(()=>posts.length===7,'end chat');
  assert.match(posts[6].body.content,/恢复群消息收录/);
  assert.equal(stored.chatActive,false);
  assert.equal(stored.rows.length,1);
  assert.match(posts[3].body.content,/提交作业/);
  const attachments=[{content_type:'image/png',url:'https://multimedia.nt.qq.com.cn/download?sign=test',filename:'study.png'}];
  message('8','','outsider',attachments);
  message('9','','me',attachments);
  message('9','','me',attachments);
  await until(()=>posts.length===8,'picture');
  assert.equal(photos.length,1);
  assert.equal(photos[0][0].url,attachments[0].url);
  assert.equal(posts[7].body.msg_id,'9');
  assert.match(posts[7].body.content,/AI 识图.*已收录/s);
  assert.equal(stored.rows[1].items[0].kind,'任务');
  assert.doesNotMatch(JSON.stringify(stored),/base64|multimedia|sign=test/);
  control.abort();
  await done;
});
