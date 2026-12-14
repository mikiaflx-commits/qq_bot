import {createAssistant} from './assistant.mjs';

let time = Date.parse('2026-12-14T18:30:00+08:00');
let state;
let pin;
const app = createAssistant({
  groups:['课程群','羽毛球群'],
  store:{read:()=>state, write:next=>{state=next;}},
  now:()=>time,
  notice:(kind,msg) => {if (kind === 'pin') pin=msg;},
  send:(target,text) => {if (!target.msgId) console.log(text);}
});
let seq = 0;
const paste = content => {
  const id = String(++seq);
  return app.receive({kind:'c2c',senderId:'demo',messageId:id,content,
    replyTarget:{scope:'c2c',targetId:'demo',msgId:id}});
};
app.connected();
await paste(pin);
await paste('【课程群】请在周三 18:00 前提交实验报告。\n收到\n请在周三 18:00 前提交实验报告。');
await paste('【课程群】周二的课改到 302 教室，时间不变。');
await paste('【羽毛球群】明晚 7 点在体育馆南门集合。\n谁能多带一副球拍？');
time = Date.parse('2026-12-14T21:00:00+08:00');
await app.tick();
