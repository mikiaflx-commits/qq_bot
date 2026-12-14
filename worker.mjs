import {createInterface} from 'node:readline';
import {join} from 'node:path';
import {connect, newBot} from './bridge.mjs';
import {vault} from './vault.mjs';
import {checkGroups} from './assistant.mjs';

// 只接受启动器的匿名管道，不使用命令行参数传递凭证。不输出 SDK 日志或消息文本。
const stdin = createInterface({input:process.stdin, crlfDelay:Infinity});
const controller = new AbortController();
function notice(kind, message) {
  process.stdout.write(kind + '\t' + message + '\n');
}
function stop() {
  controller.abort();
  stdin.close();
  process.stdin.destroy();
}
stdin.on('close', () => controller.abort());
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
stdin.once('line', async line => {
  stdin.on('line', command => { if (command === 'stop') stop(); });
  let stage = '无法读取配置，请检查 AppID、密钥与群名。';
  try {
    const cfg = JSON.parse(line.replace(/^\uFEFF/, ''));
    const groups = checkGroups(cfg.groups);
    const bot = newBot(cfg);
    const directory = join(process.env.LOCALAPPDATA, 'QQPrivateDigest');
    stage = '本机记录无法解密。请确认使用原来的 Windows 账号和配置。';
    const store = vault(directory, cfg.appId, Buffer.from(cfg.key, 'base64'));
    // 独立 Windows 版没有网页管理，保留原来的本地清理策略。
    store.localRetention = true;
    const running = connect({bot, groups, store, notice, signal:controller.signal});
    stage = '连接失败。请检查网络、AppID、AppSecret 和 QQ 开放平台的连接配置。';
    await running;
  } catch {
    if (!controller.signal.aborted) {
      notice('fatal', stage);
      process.exitCode = 1;
    }
  } finally {
    stop();
  }
});
