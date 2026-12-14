import assert from 'node:assert/strict';

// Only probe public pages. No saved passwords or sessions are needed.
const {origin}=new URL(process.argv[2] || 'https://bot.mikiaflx.uk');
assert.ok(origin.startsWith('https://'),'需要 HTTPS 管理台地址');
async function call(path){
  const r=await fetch(origin+path,{
    redirect:'error',signal:AbortSignal.timeout(20000)
  });
  console.log(path,r.status);
  return r;
}
const page=await call('/');
assert.equal(page.status,200);
const html=await page.text();
assert.ok(html.includes('群消息助手'));
assert.match(html,/<input id="pass" type="password"[^>]*>/);
const status=await call('/api/status');
assert.equal(status.status,401);
assert.deepEqual(Object.keys(await status.json()),['error']);
