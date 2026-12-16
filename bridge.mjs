import {QQBot} from '@tencent-connect/qqbot-nodejs';
import {createAssistant} from './assistant.mjs';

export function connect({bot, groups, store, notice, now, signal, getAI, getSchedule}) {
  let online = false;
  const assistant = createAssistant({
    groups, store, now, notice, getAI, getSchedule,
    send: async (target, content) => {
      signal?.throwIfAborted();
      if (target.scope !== 'c2c' || !target.targetId) throw new Error('private only');
      try {
        return await bot.sendText(target,content);
      } catch {
        notice('warning', 'QQ 发送失败或结果未确认，请检查网络、权限和消息额度。');
        throw new Error('delivery');
      }
    }
  });

  function failed(err) {
    if (!signal?.aborted && err?.message !== 'delivery') notice('warning','未能处理消息，请检查存储空间和权限。');
  }
  function check() {
    if (online) assistant.tick().catch(failed);
  }
  function ready() {
    online = true;
    notice('status', '在线');
    assistant.connected();
    check();
  }
  bot.on('ready', ready);
  bot.on('resumed', ready);
  bot.on('disconnected', () => {
    online = false;
    notice('status', '连接中断，正在重连…');
  });
  bot.on('error', () => notice('warning', 'QQ 连接异常，请检查网络和机器人权限。'));
  bot.on('message', (_ctx, msg) => { if (!signal?.aborted) assistant.receive(msg).catch(failed); });
  const interval = setInterval(check, 5000);
  return bot.start(signal).finally(() => clearInterval(interval));
}

export function newBot({appId,appSecret}) {
  // QQ 将单聊和群聊放在同一订阅位，业务层再严格只收 C2C。
  const baseUrl = 'https://api.bot.qq.com';
  return new QQBot({appId, appSecret, baseUrl, tokenBaseUrl:baseUrl, intents:1 << 25, markdownSupport:false});
}
