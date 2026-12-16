import {fullStamp} from './digest.mjs';

// 翻页只记住查询条件。每次从归档重读，避免把已删除或修改的正文留在内存中。
const order=new Map([['高',0],['中',1],['低',2]]);
const pageLimit=1050;

export function historyPage(rows,{only,filter,page,archive,numbered=false}) {
  const entries=[];
  for(const {at,group,items} of rows) {
    if(only && group!==only)continue;
    for(const item of items) {
      const kind=item.kind || (item.rank===1?'任务':'信息');
      if(filter && kind!==filter)continue;
      entries.push({at,group,item,kind});
    }
  }
  // 任务先按已保存的优先级排列，同级按最新收录优先。汇总和信息按时间倒序。
  entries.reverse();
  if(filter==='任务')entries.sort((a,b)=>(order.get(a.item.priority)??3)-(order.get(b.item.priority)??3));
  const title='全部'+(filter||'记录汇总')+(only?' · 【'+only+'】':'');
  if(!entries.length)return {empty:title+'\n没有符合条件的'+(filter||'记录')+'。'};

  let pages=1,size=0,count=0;
  const lines=[],selected=[],taskIds=[];
  let split=false;
  const seen=new Set();
  for(const {at,group,item,kind} of entries){
    // 桌面版本地提取的同一条重复摘录依旧只在汇总中展示一次。
    if(!archive&&!filter){
      const key=JSON.stringify([group,item.text]);
      if(seen.has(key))continue;
      seen.add(key);
    }
    const label=item.kind?kind+(item.priority?' · '+item.priority:''):kind+'（关键词）';
    const heading=fullStamp(at)+' 【'+group+'】'+label;
    const parts=item.text.match(/[\s\S]{1,460}/gu)??[''];
    for(const [i,part] of parts.entries()){
      const line=heading+(parts.length>1?'（'+(i+1)+'/'+parts.length+'）':'')+'\n'+part;
      const width=line.length+2+(numbered?4:0);
      if(count && (size+width>pageLimit || count>=10)){
        pages++;size=0;count=0;
      }
      size+=width;count++;
      if(pages!==page)continue;
      // 同一长任务在本页的各片段共用一个编号。仅服务端保留对应的数据库 ID。
      if(numbered && !taskIds.includes(item.id))taskIds.push(item.id);
      lines.push((numbered?(taskIds.indexOf(item.id)+1)+'. ':'')+line);
      selected.push({at,group,items:[item]});
      if(parts.length>1 || Array.from(part).length>240)split=true;
    }
  }
  if(page<1 || page>pages)return {empty:title+'共 '+pages+' 页，请输入第 1 至 '+pages+' 页。'};
  const footer=pages>1?'\n\n第 '+page+'/'+pages+' 页 · '+[page>1?'上一页':'',page<pages?'下一页':''].filter(Boolean).join(' / '):'';
  return {title,footer,pages,split,taskIds,rows:selected.reverse(),list:title+' · 北京时间\n'+lines.join('\n\n')};
}
