import {test} from 'node:test';
import assert from 'node:assert/strict';
import {couldBeCommand,inferCommand} from './command.mjs';

const groups=['班级群','课程群','活动(周末)'];
const prediction=(intent,group=0,period=0,confidence=0.99)=>JSON.stringify({intent,group,period,confidence});
const infer=(text,...args)=>inferCommand(text,groups,async()=>prediction(...args));

test('只有疑似指令的单行文字才请求识别，标签、转发正文、凭证不上传',async()=>{
  let calls=0;
  const ask=async()=>{calls++;return prediction('汇总');};
  for(const text of ['请提交作业','教室改为东楼。','周四考试','明天听讲座','集合地点改到东门','请周四提交。','我的问题',
    '【班级群】帮我看看今天要做什么',' #班级群 今天有啥待办','查看班级群的任务\n查看日报','任务：确认活动时间','按时完成任务','请提交个人信息','/【群】日报','通知：今天报告已取消']){
    assert.equal(couldBeCommand(text),false,text);
    assert.equal(await inferCommand(text,groups,ask),null);
  }
  for(const text of ['帮我查任务 sk-demo-abcdefghijklmn','/汇总 13900000000','/任务 API key=123','/帮助 密码abcd','/绑定 ABCD1234','/删除所有任务','/关闭AI','/管理我的任务','/任务 https://example.com','/查看群号 1234']){
    assert.equal(await inferCommand(text,groups,ask),null,text);
  }
  assert.equal(calls,0);
});

test('口语和简短错别字可转成规范只读指令，切换分类和进入对话必须由用户重发',async()=>{
  for(const [text,intent,group=0,period=0] of [
    ['帮我看看今天要做什么','任务'],['今天有啥待办','任务'],['查看班级群的任务','任务',1],
    ['帮我切到第二个群','切换',2],['汇总一下','汇总'],['汇总 一下','汇总'],['会总','汇总'],['帮我看看课程群的消息','信息',2],
    ['我有哪些群？','群列表'],['查下状态','状态'],['机器人怎么用','帮助'],['请问如何使用','帮助'],
    ['上期日报','历史',0,1],['查看历史 3','历史',0,3],['帮我查看第二个群的历史第3期','历史',2,3],
    ['帮我看看最新的日报','日报'],['打开 AI 模式','使用AI'],['／任物','任务'],['帮我切换到班级群','切换',1],
    ['查下活动(周末)的任务','任务',3],['查看第一个群的通知','信息',1],['最近24小时有什么消息？','信息']
  ]){
    assert.equal(couldBeCommand(text),true,text);
    assert.deepEqual(await infer(text,intent,group,period),{
      command:[intent,period||'',group||''].filter(Boolean).join(' '),confirm:['切换','使用AI'].includes(intent)
    },text);
  }
});

test('意图识别使用严格结构和替换后的群序号，完全不发送群列表',async()=>{
  let request;
  const answer=await inferCommand('查看班级群的任务',groups,async data=>{request=data;return prediction('任务',1);});
  assert.equal(answer?.command,'任务 1');
  assert.equal(request.text.format.strict,true);
  assert.equal(request.text.format.type,'json_schema');
  assert.deepEqual(request.text.format.schema.required,['intent','group','period','confidence']);
  assert.equal(request.text.format.schema.additionalProperties,false);
  assert.match(request.input,/第1个群/);
  assert.doesNotMatch(JSON.stringify(request),/班级群|课程群|活动\(周末\)/);
  assert.ok(request.max_output_tokens>0);
});

test('偏差过大、群名不匹配、日期不支持、多意图、低置信度、模型编造参数均拒绝',async()=>{
  assert.equal(couldBeCommand('/随便'),true);
  for(const args of [
    ['/随便','任务'],['/随便','未知'],['/给我倒杯水','汇总'],['帮我看下任务','日报'],['今天有哪些任务','任务',1],
    ['查看班级群的任务','任务',2],['查下未知群的任务','任务',1],['查下火星的任务','任务'],['/任务 5','任务',5],
    ['/历史 6','历史',0,6],['/历史 2','历史',0,3],['上期日报','日报'],['查看班级群和课程群的消息','信息',1],
    ['帮我看任务和通知','任务'],['查看任务然后删除','任务'],['帮我查一下昨天的任务','任务'],
    ['查看班级群的任务','任务',1,2],['帮我看看任务','任务',0,0,.5],['看任务','任务',0,0,1.1],
    ['切换一下','切换',1],['查看班级群的任务','切换',1],['/帮助','绑定'],['/帮助','关闭']
  ])assert.equal(await infer(...args),null,args.join(' '));
  for (const raw of ['not-json','null','{}','{"intent":"任务","confidence":1,"group":"0","period":0}',
    '{"intent":"任务","confidence":"1","group":0,"period":0}','{"intent":"任务","confidence":1,"group":0,"period":0,"command":"删除"}']){
    assert.equal(await inferCommand('今天有啥待办',groups,async()=>raw),null);
  }
  assert.equal(await inferCommand('汇总一下',groups,async()=>{throw Error('timeout');}),null);
});
