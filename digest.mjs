import {mask} from './protection.mjs';
// 时间按固定的北京时间计算，不依赖 Windows 当前使用的时区。
export const DAY = 86400000;
const HOUR = 3600000;
const BEIJING = 8 * HOUR;
export const defaultPushTime = '21:00';
export function validPushTime(time) {
  return typeof time==='string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time);
}
export function dayStart(ms) {
  return Math.floor((ms + BEIJING) / DAY) * DAY - BEIJING;
}
export function stamp(ms) {
  return new Date(ms + BEIJING).toISOString().slice(5, 16).replace('T', ' ');
}
export function fullStamp(ms) {
  return new Date(ms + BEIJING).toISOString().slice(0,19).replace('T',' ');
}
export function evening(ms,pushTime=defaultPushTime) {
  if(!validPushTime(pushTime))throw new RangeError('invalid push time');
  const [hour,minute]=pushTime.split(':').map(Number);
  return dayStart(ms) + hour * HOUR + minute * 60000;
}
export function latestCutoff(ms,pushTime=defaultPushTime) {
  const today=evening(ms,pushTime);
  return ms<today ? today-DAY : today;
}

const categories = [
  ['变更', /取消|更正|延期|推迟|提前至|改[为到成至期]|调整为|变更|作废|暂停|恢复|暂缓|撤销|更新为/],
  ['待办', /截止|截至|最[晚迟]|务必|提交|交齐|报名|填[报写表]|记得|别忘|请.{0,12}(?:交|带|发|完成|确认|回复|登记|注意|准备|参加|联系)|需[要在]|待办|打卡|接龙|清单|ddl|deadline/i],
  ['安排', /[今明后]天|今晚|明早|周[一二三四五六日天]|星期|礼拜|(?:\d{1,2})\s*[点时月日号:：]|集合|会议|开会|签到|活动|上课|考试|出发|排练/],
  ['通知', /公告|通知|提醒|决定|确定|已定|确认|结果|发布|已发|定稿|重要|结论|全体成员|所有人/],
  ['提问', /[?？]|[吗呢嘛]$|能不能|是否|谁有|怎么|如何/]
];
const filler = /^(?:收到|好的?|好哒|好嘞|嗯+|哦+|谢谢|辛苦了?|ok|[哈呵啊噢]+|\+1|[6]{1,}|[。.…！!，,~～\s]+)[\s!！。~～]*$/i;
const media = /^\[(?:图片|动画表情|表情|语音|视频|文件|聊天记录|QQ红包|小视频)\]$/;
const datePart = '(?:(?:\\d{4}[-/.年])?\\d{1,2}[-/.月]\\d{1,2}日?|昨天|今天|前天)';
const timePart = '(?:上午|下午|晚上)?\\s*\\d{1,2}:\\d\\d(?::\\d\\d)?';
const header = new RegExp('^(?:(?:.{1,50}\\s+)?' + datePart + '\\s+)?' + timePart + '$');
const inlineHeader = new RegExp('^.{1,50}\\s+' + datePart + '\\s+' + timePart + '\\s+');
function shorten(text, n) {
  const ch = Array.from(text);
  return ch.length <= n ? text : ch.slice(0, n - 1).join('') + '…';
}

// 本地提取原句，不依赖外部模型。保留变更、否定和时间，不拼接不同消息中的事实。
export function extract(body,{archive=false}={}) {
  const items = [];
  for (let line of body.split(/\r?\n/)) {
    line = line.replace(/[\u0000-\u001f\u200b\u202a-\u202e\u2066-\u2069]/g,' ').trim();
    if (!line || header.test(line) || media.test(line)) continue;
    line = mask(line.replace(inlineHeader, '').replace(/\s+/g, ' ').trim());
    const bodyOnly = line.replace(/^[^:：]{1,16}[:：]\s*/, '');
    if (archive && line && !media.test(bodyOnly)) {
      const rank=categories.findIndex(([, pattern])=>pattern.test(line));
      items.push({text:line,rank:rank<0?categories.length:rank,quiet:filler.test(bodyOnly)});
      continue;
    }
    if (!line || filler.test(bodyOnly) || media.test(bodyOnly)) continue;
    const parts = Array.from(line).length > 90 ? line.split(/(?<=[。！？!?；])/u) : [line];
    for (const part of parts) {
      const text = part.trim();
      if (!text || filler.test(text)) continue;
      const rank = categories.findIndex(([, pattern]) => pattern.test(text));
      items.push({text:shorten(text, 240), rank:rank < 0 ? categories.length : rank});
    }
  }
  return items;
}

function highlights(rows) {
  const unique = new Map();
  for (const {items,at} of rows) {
    for (const item of items) {
      const key = item.text.replace(/\s+|[。！!]+$/g, '').toLowerCase();
      unique.delete(key);
      unique.set(key, {...item,at});
    }
  }
  const sorted = [...unique.values()].reverse().sort((a,b) => a.rank - b.rank);
  const chosen = [];
  // 第一轮每类取一条，避免连续多条同类通知掩盖其他安排。
  for (const item of sorted) {
    if (!chosen.some(x => x.rank === item.rank)) chosen.push(item);
  }
  for (const item of sorted) {
    if (chosen.length >= 6) break;
    if (!chosen.includes(item)) chosen.push(item);
  }
  chosen.sort((a,b) => a.rank - b.rank);
  return {chosen, total:unique.size};
}

export function digest(rows, groups, begin, end, title, only = '') {
  const selected = only ? [only] : groups;
  const byGroup = selected.map(group => {
    const matching = rows.filter(r => r.group === group && r.at >= begin && r.at < end);
    return {group, count:matching.length, ...highlights(matching)};
  });
  const active = byGroup.filter(g => g.count);
  const out = [title + '  ·  北京时间', stamp(begin) + ' 至 ' + stamp(end)];
  if (!active.length) return [...out, (only ? '【' + only + '】' : '') + '这段时间没有收到你提交的文字。'].join('\n');
  out.push(active.length + ' 个群，共 ' + active.reduce((n,g) => n+g.count, 0) + ' 次提交');
  // 限制整条消息的大小，优先让每个群都有一条摘要。
  const quota = Math.max(1, Math.min(6, Math.floor(12 / active.length)));
  const width = Math.min(92, Math.floor(620 / (active.length * quota)));
  let omitted = false;
  for (const {group, chosen, total} of active) {
    out.push('', '【' + group + '】');
    for (const item of chosen.slice(0, quota)) {
      const label = item.kind ? item.kind+(item.priority?' · '+item.priority:'') : categories[item.rank]?.[0] ?? '摘录';
      out.push('· ' + stamp(item.at) + '  ' + label + '  ' + shorten(item.text, width));
      if (Array.from(item.text).length > width) omitted = true;
    }
    if (total > quota) {
      out.push('另有 ' + (total - quota) + ' 条未展开');
      omitted = true;
    }
  }
  if (omitted) out.push('', '仅列重点，详见原消息。' + (active.length > 1 ? '可在指令后加群名。' : ''));
  return out.join('\n');
}
