import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createAssistant} from './assistant.mjs';
import {DAY} from './digest.mjs';

const cut=Date.parse('2027-01-01T21:00:00+08:00');
const row=(at,text,item={},group='课程')=>({at,group,items:[{text,...item}]});

function fixture(rows,getAI){
  let sequence=0,erased=0;
  const replies=[];
  const store={
    read:()=>({owner:'me',boundAt:cut-500*DAY,current:'课程',rows:[],seen:[],last:null}),
    write:state=>{assert.deepEqual(state.rows,[],'查询不应变成新记录');return state;},
    loadRows:(begin=0,end=Infinity)=>structuredClone(rows.filter(r=>r.at>=begin && r.at<end)),
    epoch:()=>erased
  };
  const assistant=createAssistant({groups:['课程','社团'],store,getAI,now:()=>cut,
    send:async(target,text)=>{assert.equal(target.targetId,'me');replies.push(text);}});
  const post=async content=>{
    const messageId=String(++sequence);
    await assistant.receive({kind:'c2c',senderId:'me',messageId,content,
      replyTarget:{scope:'c2c',targetId:'me',msgId:messageId}});
    assert.equal(replies.length,sequence);
    return replies.at(-1);
  };
  return {post,remove:index=>{rows.splice(index,1);erased++;}};
}

async function pages(post,command){
  const first=await post(command);
  const count=Number(first.match(/第 1\/(\d+) 页/)?.[1]);
  assert.ok(count>1 && count<100,'应提供可翻页的总页数');
  const results=[first];
  for(let i=2;i<=count;i++){
    const page=await post('下一页');
    assert.ok(page.includes('第 '+i+'/'+count+' 页'));
    results.push(page);
  }
  return results;
}

test('汇总跨年保留超过 180 条，含已移除科目和静默文字，按时间逆序无缺漏',async()=>{
  const rows=Array.from({length:203},(_,i)=>row(cut-(202-i)*DAY,'条目'+i,{},i===0?'旧科目':'课程'));
  for(const i of [50,100])rows[i].items.push({text:'收到',quiet:true});
  const {post}=fixture(rows);
  const all=(await pages(post,'汇总')).join('\n');
  assert.deepEqual(all.match(/条目\d+/g),rows.map(r=>r.items[0].text).reverse());
  assert.match(all,/2026-.*【旧科目】/);
  assert.match(all,/2027-01-01 21:00:00/);
  assert.equal(all.match(/收到/g)?.length,2,'独立归档的相同文字也应逐条展示');
});

test('任务按已保存的优先级和时间排序，分类优先于关键词，任务和信息无需调用 AI',async()=>{
  const rows=[
    row(cut-300*DAY,'旧紧急',{kind:'任务',priority:'高'}),
    row(cut-4*DAY,'常规',{kind:'任务',priority:'中'}),
    row(cut-3*DAY,'新紧急',{kind:'任务',priority:'高'}),
    row(cut-2*DAY,'可选',{kind:'任务',priority:'低'}),
    row(cut-DAY,'请提交的通知已撤销',{kind:'信息',rank:1}),
    row(cut,'收到',{quiet:true,kind:'信息'})
  ];
  const {post}=fixture(rows,()=>async()=>assert.fail('分类查询不应请求模型'));
  const tasks=await post('任务');
  assert.deepEqual(tasks.match(/旧紧急|新紧急|常规|可选/g),['新紧急','旧紧急','常规','可选']);
  assert.doesNotMatch(tasks,/撤销|收到/);
  const info=await post('信息');
  assert.match(info,/收到[\s\S]+通知已撤销/);
  assert.doesNotMatch(info,/紧急|常规|可选/);
});

test('按序号、科目名和页码查询，前后翻页重读归档，删除后不再显示旧正文',async()=>{
  const rows=Array.from({length:12},(_,i)=>row(cut-12+i,'作业'+i+'号',{kind:'任务',priority:'中'}));
  rows.push(row(cut,'社团排练',{kind:'任务',priority:'高'},'社团'));
  const {post,remove}=fixture(rows);
  assert.match(await post('下一页'),/请先/);
  const second=await post('任务 1 第2页');
  assert.match(second,/作业0号/);
  assert.equal(await post('任务 课程 第2页'),second);
  const first=await post('上一页');
  assert.match(first,/作业11号/);
  assert.doesNotMatch(first+second,/社团排练/);
  remove(0);
  const refreshed=await post('下一页');
  assert.match(refreshed,/作业1号/);
  assert.doesNotMatch(refreshed,/作业0号/);
  assert.match(await post('下一页'),/共 2 页/);
  assert.match(await post('任务 2'),/社团排练/);
});

test('长文跨页逐段拼回原文，中文和表情不截断',async()=>{
  const text=Array.from({length:700},(_,i)=>'🌙第'+i+'项。').join('');
  const {post}=fixture([row(cut,'开头'+text+'结尾',{kind:'信息'})]);
  const parts=await pages(post,'信息');
  assert.ok(parts.every(page=>page.length<=1400 && page.isWellFormed()));
  const body=parts.flatMap(page=>[...page.matchAll(/（\d+\/\d+）\n([^\n]+)/g)].map(m=>m[1])).join('');
  assert.equal(body,'开头'+text+'结尾');
});

test('日报和历史仍按单日左闭右开，日报忽略普通静默文字但保留已标注的静默任务',async()=>{
  const {post}=fixture([
    row(cut-DAY-1,'上期通知'),
    row(cut-DAY,'本期起点'),
    row(cut-2,'收到',{quiet:true,kind:'信息'}),
    row(cut-1,'别忘签到',{quiet:true,kind:'任务',priority:'高'}),
    row(cut,'下期起点')
  ]);
  const daily=await post('日报');
  assert.match(daily,/本期起点/);
  assert.match(daily,/别忘签到/);
  assert.doesNotMatch(daily,/上期通知|下期起点|收到/);
  const previous=await post('历史 1');
  assert.match(previous,/上期通知/);
  assert.doesNotMatch(previous,/本期起点|别忘签到|下期起点/);
});
