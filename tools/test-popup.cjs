const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(require.resolve('../extension/popup.js'), 'utf8');
async function check(legacy, count) {
  const fields = {};
  const tab = {title:'Example at Demo Nexus - Mods',url:'https://www.nexusmods.com/demo/mods/42?token=PRIVATE'};
  const messages = [];
  const env = {URL, $:id=>fields[id] ??= {}, chrome:{tabs:{query:async()=>[tab]}},
    send:async message=>{
      messages.push(message);
      if(message.type==='nd:pageSummary') return legacy ? undefined :
        {gameDomain:'demo',modId:'42',referrer:message.url,libraryCount:count};
      assert.deepEqual({...message},{type:'nd:modtraceCheck',game:'demo',modId:'42'});
      return {ok:true,libraryCount:count};
    }};
  vm.runInNewContext(source.slice(source.indexOf('async function renderPage'),source.indexOf('function renderEvents')),env);
  await env.renderPage();
  assert.equal(messages.length,legacy?2:1);
  assert.ok(!JSON.stringify(messages).includes('PRIVATE'));
  assert.equal(fields.pageName.textContent,'Example');
  assert.match(fields.pageHint.textContent,count===1?/已有 1 个文件/:count===0?/尚未入库/:/未能核对/);
}
Promise.all([true,false].flatMap(legacy=>[1,0,null].map(n=>check(legacy,n))))
  .then(()=>console.log('Popup checks passed (6 cases)'));
