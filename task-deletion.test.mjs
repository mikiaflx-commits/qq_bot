import {test} from 'node:test';
import assert from 'node:assert/strict';
import {deletionRequest, deletionPreview} from './task-deletion.mjs';

const groups=['课程群','课程群二班'];
const id=n=>n.toString(16).padStart(32,'0');
const task=(n,text,priority='中')=>({id:id(n),text,kind:'任务',priority});
const first=task(1,'交报告','低'), second=task(2,'交报告','高');
const rows=[
  {group:groups[0],at:1000,items:[
    {...task(3,'开课通知'),kind:'信息',priority:''},first,
    {id:id(4),text:'请交作业',rank:1}
  ]},
  {group:groups[1],at:2000,items:[second,task(5,'带课本')]}
];
const byContent=(sources,question,data=rows)=>deletionPreview(data,{byContent:true},[],{sources,question},groups);
function rejected(result) {
  assert.ok(!result.changes);
  assert.ok(result.hint);
}

test('页内编号支持常用中文、数字和全角形式，内容匹配与页内编号分开',()=>{
  for(const [text,position] of [['／删除任务 ２',2],['请帮我删除第二项任务',2],['删掉10号任务',10],['移除第十条',10],
    ['把任务 2 删除',2],['请帮我把第一条任务删了',1],['删除历史任务 3',3]])
    assert.equal(deletionRequest(text)?.position,position,text);
  assert.ok(deletionRequest('删除课程群的交报告任务')?.byContent);
  assert.ok(!deletionRequest('历史任务'));
});

for(const [name,examples] of [
  ['无效或复合编号',['删除任务 0','删除第十一条','删除任务一二','删除任务九十','删除任务-1','删除任务一和二','删除任务 2、3','删除任务 1 0','删掉第2、3项任务']],
  ['查阅、假设、否定和确认',['查看已删除的任务','如何删除交报告任务','如果删除任务 1 会怎样','不要删除任务 2','我没有说删除交报告','确认删除']],
  ['混合操作或不明确的批量请求',['删除所有任务','清空任务','删除信息','删除交报告并新增一条任务','把交报告删掉，再把上课调为高优先级','把这几项都删掉']]
])test(name+'不能进入删除预览',()=>{
  const unsafe=examples.filter(text=>{
    const request=deletionRequest(text);
    return request?.position || request?.byContent;
  });
  assert.deepEqual(unsafe,[]);
});

test('同名任务按实际页面顺序定位，不能用模型编号、过期编号或其他记录替代',()=>{
  const request=deletionRequest('删除任务 1');
  const fake={sources:[2],question:'删除【群1】交报告'};
  const preview=deletionPreview(rows,request,[second.id,first.id],fake,groups);
  assert.deepEqual(preview.changes,[{
    action:'delete',id:second.id,group:groups[1],
    expected:{at:2000,text:second.text,kind:'任务',priority:second.priority}
  }]);
  assert.ok(preview.content.includes(groups[1]) && preview.content.includes(second.text));
  assert.match(preview.content,/确认删除/);
  assert.doesNotMatch(preview.content,/确认保存/);
  for(const ids of [undefined,[],[id(6)],[id(3)],[id(4)]])
    rejected(deletionPreview(rows,request,ids,fake,groups));
  rejected(deletionPreview(rows,{position:2},[first.id],fake,groups));
});

test('来源按整份原始记录编号，只接受真实任务，同批任一来源不合格就拒绝整批',()=>{
  const question='删除【群2】的交报告和带课本任务';
  assert.deepEqual(byContent([4,5],question).changes.map(c=>c.id),[second.id,id(5)]);
  for(const sources of [[],[0],[-1],[6],[1.2],['4'],[4,4],[4,1],[4,3],[4,2],null])
    rejected(byContent(sources,question));
  const many=[{group:groups[1],at:2000,items:Array.from({length:6},(_,n)=>task(n,'交作业'+n))}];
  rejected(byContent([1,2,3,4,5,6],'删除【群2】的六份作业',many));
  for(const invalid of [{...first,id:'invalid'},{...first,priority:'无'}])
    rejected(byContent([1],'删除交报告任务',[{...rows[0],items:[invalid]}]));
});

test('内容同名时须消除歧义，明确群名也不能选中另一个群的记录',()=>{
  rejected(byContent([2],'删除交报告任务'));
  rejected(byContent([4],'删除【群1】的交报告任务'));
  rejected(byContent([2],'删除【群9】的交报告任务'));
  rejected(byContent([1],'删除【群1】的交报告任务',[{...rows[0],items:[first,{...first,id:id(6)}]}]));
  assert.equal(byContent([2],'删除【群1】的交报告任务').changes[0].id,first.id);
});

test('长文预览仅展示脱敏首尾，确认快照保留整条服务器原文，不能用模型正文替代',()=>{
  const text='开头联系 example@test.invalid '+'📘'.repeat(1500)+'结束部分';
  const record=task(8,text);
  const data=[{group:groups[0],at:3000,items:[record]}];
  const selection={sources:[1],question:'删除【群1】的开头联系任务',text:'伪造正文',id:second.id};
  const {changes,content}=deletionPreview(data,{byContent:true},[],selection,groups);
  assert.equal(changes[0].expected.text,text);
  assert.equal(changes[0].id,record.id);
  assert.ok(content.length<=1400 && content.isWellFormed());
  assert.match(content,/开头联系.*结束部分/u);
  assert.doesNotMatch(content,/example@test|伪造正文|[0-9a-f]{32}/);
  rejected(byContent([1],'删除【群1】的任务',[{...data[0],items:[task(9,'抽奖')]}]));
});
