<script setup lang="ts">
import { ref, watch, computed, onMounted, onUnmounted } from 'vue'
import { api,useDesktop,size } from './store'
const props=defineProps<{zone:boolean}>()
const d=useDesktop(),id=ref(''),url=ref(''),manifest=ref(''),working=ref(false)
interface Item{optional:boolean;linked:boolean;inQueue:boolean;key:string;gameDomain:string;modName:string;modId:string;fileName:string;fileId:string;expectedSize:number;localSize:number;expectedVersion:string;localVersion:string}
interface Report{history:number[];sharedCount:number;savedBytes:number;pendingCount:number;revision:number;updatedAt:number;total:number;name:string;missing:Item[];versionMismatch:Item[];sizeMismatch:Item[];present:Item[]}
interface Entry{source:string;dest:string;filename:string;collection:string;method:string;status:string;message:string}
const report=ref<Report>(),files=ref<Entry[]>([])
const sections={missing:'缺失',versionMismatch:'版本不匹配',sizeMismatch:'大小不一致',present:'已核对'}
function perform(work:()=>Promise<void>){
  if(working.value)return
  working.value=true
  d.run(work).finally(()=>working.value=false)
}
type Section = keyof typeof sections
type Manifest = {revision:number;name:string;gameDomain:string;items:{optional?:boolean;sizeBytes?:number;gameDomain?:string;modId:string;fileId:string;modName:string;version:string;uri:string}[]}
const preparing=ref(false)
const group=computed(()=>d.groups.find(c=>c.id===id.value))
const section=ref<Section>('missing'), selected=ref<string[]>([]), next=ref<Manifest>()
const search=ref('')
const pendingBytes=computed(()=>report.value?.missing.filter(x=>!x.inQueue).reduce((sum,x)=>sum+Math.max(x.expectedSize,0),0)||0)
let timer=0,polling=false
async function updateProgress(){
  const current=report.value,target=id.value
  if(!current?.missing.length||props.zone||working.value||polling||next.value||document.hidden)return
  polling=true
  try{
    const fresh=await api<Report>('collections/check?id='+encodeURIComponent(target))
    if(report.value!==current||working.value||next.value||props.zone||target!==id.value)return
    if(current.updatedAt!==fresh.updatedAt){selected.value=[];search.value=''}
    report.value=fresh
    const keys=new Set(fresh[section.value].map(x=>x.key))
    selected.value=selected.value.filter(k=>keys.has(k)&&!fresh.missing.some(x=>x.key===k&&x.inQueue))
    if(!fresh.missing.length&&section.value==='missing')section.value='present'
  }catch{d.notify('进度刷新失败，请检查桌面连接')}
  finally{polling=false}
}
onMounted(()=>{timer=window.setInterval(updateProgress,8000)})
onUnmounted(()=>window.clearInterval(timer))
const shown=computed(()=>report.value?.[section.value].filter(x=>(x.modName+' '+x.fileName).toLowerCase().includes(search.value.trim().toLowerCase()))||[])
const historical=ref(false)
const members=computed(()=>report.value?Object.keys(sections).flatMap(k=>report.value![k as Section]):[])
const required=computed(()=>members.value.filter(x=>!x.optional))
const ready=computed(()=>report.value?.present.filter(x=>!x.optional).length||0)
const estimate=computed(()=>{
  const local=new Set(d.files.filter(f=>f.status==='present'&&f.sizeCheck?.verdict!=='mismatch'&&f.identityState==='confirmed').map(f=>f.gameDomain+'|'+f.mod_id+':'+f.file_id))
  const needed=next.value?.items.filter(x=>!x.optional)||[]
  const missing=needed.filter(x=>!local.has((x.gameDomain||next.value!.gameDomain)+'|'+x.modId+':'+x.fileId))
  return {reuse:needed.length-missing.length,missing:missing.length,bytes:missing.reduce((n,x)=>n+(x.sizeBytes||0),0)}
})
const diff=computed(()=>{
  if(!next.value||!report.value)return []
  const before=new Map(members.value.map(x=>[x.key,x]))
  const changes:string[]=[]
  const incoming=next.value.items.map(x=>({...x,key:(x.gameDomain||next.value!.gameDomain)+'|'+x.modId+':'+x.fileId}))
  for(const x of incoming){
    const old=before.get(x.key)
    if(!old)continue
    if(old.expectedVersion!==x.version||old.fileName!==x.uri||old.optional!==!!x.optional||old.expectedSize!==(x.sizeBytes||0))
      changes.push('资料或要求变化 · '+(x.modName||x.uri)+' · '+(x.optional?'可选':'必选'))
    before.delete(x.key)
  }
  const original=new Set(members.value.map(x=>x.key))
  const added=incoming.filter(x=>!original.has(x.key))
  for(const x of added){
    const name=x.modName||x.uri
    const prev=[...before.values()].filter(m=>m.modId===x.modId&&m.gameDomain===(x.gameDomain||next.value!.gameDomain))
    if(prev.length!==1||added.filter(y=>y.modId===x.modId).length!==1){
      changes.push('新增 · '+name+' · '+(x.optional?'可选':'必选'))
      continue
    }
    const old=prev[0],v=old.expectedVersion,w=x.version
    const numeric=[v,w].every(n=>/^v?[0-9]+([.][0-9]+)*$/i.test(n))
    const order=numeric?w.replace(/^v/i,'').localeCompare(v.replace(/^v/i,''),'en',{numeric:true}):0
    const kind=v===w?'同版本替换':order>0?'升级':order<0?'降级':'版本变化'
    changes.push(kind+' · '+name+' · '+v+' (#'+old.fileId+') → '+w+' (#'+x.fileId+')')
    before.delete(old.key)
  }
  for(const x of before.values())changes.push('移除引用 · '+(x.modName||x.fileName)+(x.linked?' · 其他合集仍引用':' · 归档保留'))
  return changes
})
function previewHistory(revision:number){
  perform(async()=>{
    await d.refresh()
    const r=await api<{manifest:Manifest}>('collections/history',{collectionId:id.value,revision})
    historical.value=true
    next.value=r.manifest
  })
}
async function readReport(){
  selected.value=[];next.value=undefined;report.value=undefined;search.value=''
  const target=id.value
  if(!target)return
  const r=await api<Report>('collections/check?id='+encodeURIComponent(target))
  if(target!==id.value)return
  report.value=r
  section.value=(props.zone||preparing.value)?'present':(Object.keys(sections) as Section[]).find(k=>r[k].length)||'missing'
  preparing.value=false
}
function check(){perform(readReport)}
function compare(){
  const c=group.value
  if(!c?.slug||!c.game_domain)return
  perform(async()=>{
    const url='https://www.nexusmods.com/games/'+encodeURIComponent(c.game_domain!)+'/collections/'+encodeURIComponent(c.slug!)
    await d.refresh()
    const reply=await api<{manifest:Manifest}>('collections/import-url',{url,preview:true})
    if(c.id===id.value){historical.value=false;next.value=reply.manifest}
  })
}
function applyRevision(){
  if(working.value||!next.value||!confirm('更新本地清单？现有归档会保留，不会自动下载。'))return
  perform(async()=>{
    const body=historical.value?{collectionId:id.value,revision:next.value!.revision}:next.value
    const r=await api<{id:string}>(historical.value?'collections/restore':'collections/import',{...body,previousUpdate:report.value?.updatedAt})
    await d.refresh();id.value=r.id;await readReport()
  })
}
function processSelected(){
  const zone=section.value==='present'
  if(!selected.value.length||!confirm((zone?'为所选文件创建临时硬链接':'将所选缺项加入下载队列')+'（'+selected.value.length+' 项）？'))return
  perform(async()=>{
    const result=await api<{added:number;merged:number;reused:number;prepared:number;files:Entry[]}>(zone?'dropzone/prepare':'collections/fill',{collectionId:id.value,keys:selected.value,updatedAt:report.value?.updatedAt})
    d.notify(zone?'已准备 '+result.prepared+' 项':'已加入 '+result.added+' 项，合并 '+result.merged+' 项，复用 '+result.reused+' 项')
    selected.value=[]
    if(zone){files.value=result.files;d.tab='dropzone'}else await readReport()
  })
}
watch(search,()=>selected.value=[])
watch(section,()=>{selected.value=[];search.value=''})
function add(byUrl:boolean){
  perform(async()=>{
    const result=await api<{id:string;total:number}>(byUrl?'collections/import-url':'collections/import',byUrl?{url:url.value}:JSON.parse(manifest.value))
    await d.refresh();id.value=result.id;await readReport()
    d.notify('已导入 '+result.total+' 个文件')
  })
}
function zoneAction(action=''){
  perform(async()=>{
    if(action==='clean'&&!confirm('移除由本应用创建的临时硬链接？源归档将保留。'))return
    const result=await api<{files:Entry[];prepared:number;expected:number;removed:number}>('dropzone'+(action?'/'+action:''),action?{collectionId:id.value}:undefined)
    if(result.files)files.value=result.files
    if(action==='prepare')d.notify('已准备 '+result.prepared+' / '+result.expected+' 项')
    if(action==='clean')d.notify('已清理 '+result.removed+' 个临时入口')
  })
}
watch(id,()=>{if(!working.value)check()})
onMounted(()=>{if(props.zone)zoneAction();else id.value=d.groups[0]?.id||''})
watch(()=>props.zone,v=>{if(v)zoneAction();else if(!id.value)id.value=d.groups[0]?.id||'';else check()})
</script>
<template>
<section class="panel active">
  <h2>{{zone?'Dropzone':'合集工作台'}}</h2>
  <p v-if="zone" class="hint">通过硬链接将合集归档集中到临时目录，便于拖入管理器。请勿在临时目录编辑归档。</p>
  <template v-else>
    <form class="toolbar" @submit.prevent="add(true)"><input class="spacer" type="url" required placeholder="粘贴 Nexus 合集网址" v-model.trim="url"><button :disabled="working">从链接导入</button></form>
    <details><summary>从 JSON 清单导入</summary><textarea v-model="manifest" rows="5" aria-label="合集清单" placeholder="粘贴含有 items 或 files 的 JSON 清单"></textarea><button :disabled="working||!manifest" @click="add(false)">导入清单</button></details>
  </template>
  <div class="toolbar">
    <div v-if="!zone" class="picker">
      <button v-for="c in d.groups" :key="c.id" :disabled="working" :class="{primary:c.id===id}" @click="id=c.id">{{c.name}} · {{c.total}} 项</button>
      <p v-if="!d.groups.length" class="hint">导入 Nexus 合集，查看本地完成度与缺失文件。</p>
    </div>
    <select v-else :disabled="working" aria-label="合集" v-model="id"><option value="">选择合集</option><option v-for="c in d.groups" :key="c.id" :value="c.id">{{c.name}} · {{c.total}} 项</option></select>
    <template v-if="zone">
      <button class="primary" :disabled="working||!id" @click="preparing=true;d.tab='collections'">筛选后准备</button>
      <button :disabled="working||!id" @click="zoneAction('open')">打开目录</button>
      <button class="danger" :disabled="working||!files.length" @click="zoneAction('clean')">清理临时目录</button>
    </template>
    <button v-else :disabled="working||!id" @click="check">检查完整性</button>
  </div>
  <progress v-if="working" aria-label="正在处理"></progress>
  <div v-if="zone" class="table-wrap"><table>
    <thead><tr><th>文件</th><th>源路径</th><th>合集</th><th>临时路径</th><th>方式</th><th>状态</th></tr></thead>
    <tbody><tr v-for="(f,i) in files" :key="i"><td>{{f.filename||f.source?.split('\\').pop()}}</td><td>{{f.source}}</td><td>{{f.collection}}</td><td>{{f.dest}}</td><td>{{f.method}}</td><td>{{f.message||f.status}}</td></tr>
      <tr v-if="!files.length"><td class="empty" colspan="6">还没有准备临时目录</td></tr>
    </tbody>
  </table></div>
  <template v-else-if="report">
    <div class="toolbar">
      <h3 class="spacer">{{report.name}} · 修订 {{report.revision||'—'}}</h3>
      <span>必选 {{ready}} / {{required.length}} · 可选 {{report.present.length-ready}} / {{report.total-required.length}}</span>
      <span v-if="report.missing.length">队列中 {{report.pendingCount}} 项 · 待下载 {{report.missing.length-report.pendingCount}} 项 <template v-if="pendingBytes">· 已知 {{size(pendingBytes)}}</template></span>
      <button v-if="report.missing.length" @click="d.tab='tasks'">查看下载任务</button>
      <button v-if="group?.slug&&group.game_domain" :disabled="working" @click="compare">比较最新修订</button>
    </div>
    <p v-if="report.sharedCount" class="shared" title="按当前合集单独保存一份所需的额外空间估算。不同合集的共享体积不可相加。">跨合集共享 {{report.sharedCount}} 份归档 · 免重复下载 {{size(report.savedBytes)}}</p>
    <progress :value="ready" :max="required.length||1"></progress>
    <div v-if="report.history?.length" class="toolbar">历史清单
      <button v-for="rev in report.history" :key="rev" :disabled="working" @click="previewHistory(rev)">比较修订 {{rev}}</button>
    </div>
    <div v-if="next" class="diff">
      <strong>修订 {{report.revision}} → {{next.revision}} · {{diff.length}} 处变化</strong>
      <p>必选项预计复用 {{estimate.reuse}} 份 · 待补 {{estimate.missing}} 份 · 已知体积 {{size(estimate.bytes)}}。切换仅更新引用，不删除文件。</p>
      <p v-for="(change,i) in diff" :key="i">{{change}}</p>
      <button v-if="next.revision!==report.revision" :disabled="working" @click="applyRevision">{{next.revision<report.revision?'回退到此修订':'采用此修订'}}</button>
      <button @click="next=undefined">关闭比较</button>
    </div>
    <div class="toolbar">
      <button v-for="(title,k) in sections" :key="k" :class="{primary:section===k}" @click="section=k">{{title}} {{report[k].length}}</button>
      <input v-model="search" placeholder="筛选文件" aria-label="筛选文件">
    </div>
    <div v-if="section==='present'||section==='missing'" class="toolbar">
      <button v-if="section==='missing'" @click="selected=shown.filter(x=>!x.optional&&!x.inQueue).map(x=>x.key)">仅选必选项</button>
      <button @click="selected=shown.filter(x=>!x.inQueue).map(x=>x.key)">选择当前列表</button>
      <button @click="selected=[]">清空选择</button>
      <button class="primary" :disabled="working||!selected.length||(section==='missing'&&!group?.game_id)" @click="processSelected">{{section==='missing'?'补齐缺项':'准备 Dropzone'}} · {{selected.length}}</button>
      <span v-if="section==='missing'&&!group?.game_id">需要带游戏编号的清单</span>
    </div>
    <div class="table-wrap"><table>
      <thead><tr><th>Mod 与文件</th><th>本地版本 / 清单</th><th>本地大小 / 清单</th></tr></thead>
      <tbody><tr v-for="f in shown" :key="f.key">
        <td><label><input v-if="section==='present'||section==='missing'" type="checkbox" v-model="selected" :disabled="f.inQueue" :value="f.key"> {{f.modName||f.modId}} {{f.optional?'（可选）':''}}</label> <span class="shared" v-if="f.inQueue">已在队列</span><span class="shared" v-else-if="f.linked&&section==='present'">跨合集共享</span><small>{{f.fileName||f.fileId}}</small></td>
        <td>{{f.localVersion||'—'}} / {{f.expectedVersion||'—'}}</td>
        <td>{{f.localSize<0?'—':size(f.localSize)}} / {{f.expectedSize>0?size(f.expectedSize):'未知'}}</td>
      </tr><tr v-if="!shown.length"><td class="empty" colspan="3">当前分类没有符合条件的文件</td></tr></tbody>
    </table></div>
  </template>
</section>
</template>
<style scoped>
.picker{display:flex;gap:8px;overflow:auto;max-width:100%;padding:4px 0}
.picker button{flex:none}
.shared{color:var(--good);font-size:13px}
progress{width:100%;height:9px;accent-color:var(--good);margin:0 0 18px}
small{display:block;color:var(--muted);overflow-wrap:anywhere}
.diff{background:var(--panel-2);padding:16px;max-height:260px;overflow:auto;margin-bottom:16px}
details{margin:18px 0;overflow-wrap:anywhere}
summary{cursor:pointer;color:var(--accent-text)}
textarea{display:block;width:100%;margin:12px 0}
</style>
