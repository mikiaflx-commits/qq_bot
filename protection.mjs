// 仅做本机基础筛查，原文和模型输出均不发送到第三方审核服务。
export function blocked(text) {
  const compact=text.normalize('NFKC').replace(/[\s\p{Cf}._-]+/gu,'');
  return /色情引流|裸聊招嫖|未成年色情|出售公民信息|买卖个人信息|出售银行卡|代开发票|刷单返利|代刷粉丝|开盒查人|人肉搜索|博彩下注|赌博网站|赌场充值|六合彩|抽奖|有奖竞猜|网络赌博|色情视频|色情交易|有偿约炮|代办假证|出售毒品|招募恐怖分子|煽动民族仇恨|虚假红包|内部返利群/i.test(compact);
}

export function mask(text) {
  return text.replace(/(?:https?:\/\/|www\.)\S+/gi,'〔链接〕')
    .replace(/[\w.+-]+@[\w.-]+\.[a-z]+/gi,'〔邮箱〕')
    .replace(/sk-[\w-]{12,}/gi,'〔密钥〕')
    .replace(/(?:微信号?|微\s*信|[vV][xX]|[qQ]{2}(?:号|群号)?|身份证号?|银行卡号?|账号|帐户|手机号|联系电话|电话号码|电话|密码|口令|密钥|验证码|动态码|AppSecret|API\s*Key)\s*(?:为|是|[:：=])?\s*[A-Za-z0-9_+.-]{4,}/gi,'〔敏感信息〕')
    .replace(/(?<!\d)(?:\+?86[ -]?)?1[3-9]\d[ -]?\d{4}[ -]?\d{4}(?!\d)/g,'〔手机号〕')
    .replace(/(?<!\d)\d{5,}[xX]?(?!\d)/g,'〔号码〕')
    .replace(/(?:生日|出生日期|家庭住址|家庭地址|身份证住址|收货地址|现住址)\s*(?:为|是|[:：=])?\s*[^，。；;\n]+/g,'〔个人资料〕');
}

export function forDelivery(text) {
  if(blocked(text))return '内容未通过基础安全筛查，未发送原文。';
  return mask(text).replace(/腾讯|tencent|wechat|QQ/gi,'平台');
}
