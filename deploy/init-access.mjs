import {passwordHash} from '../web-auth.mjs';
import {randomBytes} from 'node:crypto';
import {writeFileSync,existsSync,mkdirSync} from 'node:fs';
mkdirSync('private',{mode:0o700,recursive:true});
if (existsSync('private/admin.hash') || existsSync('private/管理台初始密码.txt')) throw new Error('已生成初始密码，请勿覆盖。');
const secret=randomBytes(18).toString('base64url');
const passwordRecord=await passwordHash(secret);
writeFileSync('private/管理台初始密码.txt','\uFEFF'+secret+'\r\n',{mode:0o600,flag:'wx'});
writeFileSync('private/admin.hash',passwordRecord,{mode:0o600,flag:'wx'});
