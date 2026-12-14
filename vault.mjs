import {createCipheriv, createDecipheriv, randomBytes} from 'node:crypto';
import {readFileSync, renameSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';

// Windows 界面负责用当前用户的 DPAPI 保存密钥。密文绑定到单个 AppID。
export function vault(directory, appId, key) {
  if (!/^\d{4,24}$/.test(appId) || key.length !== 32) throw new Error('invalid key');
  const file = join(directory, 'messages-' + appId + '.bin');
  const aad = Buffer.from('QQDigest/v1/' + appId);
  return {
    read() {
      let packed;
      try { packed = readFileSync(file); }
      catch (err) { if (err.code === 'ENOENT') return null; throw err; }
      const decipher = createDecipheriv('aes-256-gcm', key, packed.subarray(0,12));
      decipher.setAAD(aad);
      decipher.setAuthTag(packed.subarray(12,28));
      return JSON.parse(Buffer.concat([decipher.update(packed.subarray(28)), decipher.final()]).toString('utf8'));
    },
    write(state) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      cipher.setAAD(aad);
      const body = Buffer.concat([cipher.update(JSON.stringify(state),'utf8'), cipher.final()]);
      writeFileSync(file+'.new', Buffer.concat([iv, cipher.getAuthTag(), body]), {mode:0o600, flush:true});
      renameSync(file+'.new', file);
    }
  };
}
