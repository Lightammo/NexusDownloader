<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { api, size, useDesktop } from './store'

type Asset = {
  author:string;summary:string;nexusPage:string;needsEnrichment:boolean
  selected?:boolean; stamp:string; path:string; filename:string; title:string; image:string; actual:number; expected:number
  game_domain:string; mod_id:string; file_id:string; evidence:string; confidence:number
  issues:string[]; error:string; mediaSource:string; page:string; collection_id:string; revision:number
}
type Report = {rows:Asset[]; caring:boolean; done:number; total:number; failures:number; lastError:string; canUndo:boolean}
const d=useDesktop(), report=ref<Report>(), filter=ref(''), limit=ref(60)
const hashes=ref(false)
const categories=['文件已变化','身份未确认','旧身份待核对','缺少封面','元数据不全','文件缺失','大小不符','重复副本']
const rows=computed(()=>report.value?.rows||[])
const pending=computed(()=>rows.value.filter(a=>a.needsEnrichment).length)
const selected=computed(()=>rows.value.filter(a=>a.selected))
const collection=ref(''), problemsOnly=ref(false)
const collections=computed(()=>Array.from(new Set(rows.value.map(a=>a.collection_id).filter(Boolean))).sort())
const scoped=computed(()=>rows.value.filter(a=>!collection.value||a.collection_id===collection.value))
const problems=computed(()=>scoped.value.filter(a=>a.issues.length))
const visible=computed(()=>(problemsOnly.value?problems.value:scoped.value).filter(a=>!filter.value||a.issues.includes(filter.value)))
let timer=0, closed=false
async function load(){
  clearTimeout(timer)
  const r=await api<Report>('health')
  if(closed)return
  report.value=r
  if(!collections.value.includes(collection.value))collection.value=''
  if(r.caring)timer=window.setTimeout(()=>d.run(load),1600)
  else await Promise.all([d.refresh(),d.connect()])
}
function action(route:string, body:unknown={}){
  d.run(async()=>{await api(route,body);await load()})
}
function accept(list:Asset[]){
  const items=list.map(a=>({path:a.path,stamp:a.stamp,gameDomain:a.game_domain,modId:a.mod_id,fileId:a.file_id}))
  const preview=items.map(i=>i.path+' → '+i.gameDomain+' / '+i.modId+' / '+i.fileId).join('\n')
  if(confirm('请核对以下文件与游戏、Mod、文件编号。确认后可整批撤销。\n'+preview))
    action('health/confirm',{items})
}
onMounted(()=>d.run(load))
onUnmounted(()=>{closed=true;clearTimeout(timer)})
</script>
<template>
<section class="panel active care">
  <h2>整理中心</h2>
  <p class="hint">已有资源库可直接补齐，无需重新扫描。联网核对旧编号和大小，补全关联页面、作者、简介与封面。仅更新索引和缓存，身份候选由你确认。</p>
  <div class="toolbar">
    <button :disabled="report?.caring" @click="action('index/import-local')">扫描目录</button>
    <button class="primary" :disabled="report?.caring||!pending" @click="action('health/run',{online:true,fill:true,hashes})">一键补齐全库 · {{pending}} 项</button>
    <button :disabled="report?.caring||!rows.length" @click="action('health/run')">本地整理全部</button>
    <button :disabled="report?.caring||!rows.length" @click="action('health/retry-media')">重试缺图与失败项</button>
    <label><input type="checkbox" v-model="hashes">无候选时向 Nexus 查询 MD5</label>
    <button :disabled="report?.caring||!report?.canUndo" @click="action('health/undo')">撤销上次整理或确认</button>
    <button @click="d.run(load)">刷新</button>
  </div>
  <p v-if="report?.total" role="status">{{report.caring?'正在整理':'上次整理'}} {{report.done}} / {{report.total}}　{{report.failures}} 项需复查　{{report.lastError}}</p>
  <div class="toolbar">
    <select v-model="collection" aria-label="按来源合集筛选" @change="limit=60;filter='';rows.forEach(a=>a.selected=false)">
      <option value="">所有来源</option><option v-for="c in collections" :key="c">{{c}}</option>
    </select>
    <strong>已核对 {{scoped.length-problems.length}} / {{scoped.length}}</strong>
    <label><input type="checkbox" v-model="problemsOnly" @change="limit=60">只看待处理 {{problems.length}}</label>
    <span v-if="collection">筛选仅影响列表，整理任务仍处理全库</span>
  </div>
  <div class="toolbar">
    <button v-for="key in ['',...categories]" :key="key" :class="{primary:filter===key}" @click="filter=key;limit=60">{{key||'全部'}} {{key?problems.filter(a=>a.issues.includes(key)).length:problemsOnly?problems.length:scoped.length}}</button>
  </div>
  <button v-if="selected.length" :disabled="report?.caring||selected.length>200" @click="accept(selected)">预览并确认所选 {{selected.length}} 项（上限 200）</button>
  <p v-if="!visible.length" class="empty">{{rows.length?'这一类没有待处理项':'扫描下载目录后，可在这里核对归档身份和副本。'}}</p>
  <article v-for="a in visible.slice(0,limit)" :key="a.path">
    <img v-if="a.image" :src="'/api/meta/image/'+a.image" loading="lazy" alt="" @error="a.image=''">
    <span v-else class="blank">{{a.filename.split('.').pop()?.toUpperCase()}}</span>
    <div>
      <strong>{{a.title||a.filename}}</strong>　<span class="issue">{{a.issues.join(' · ')}}</span>
      <p>{{a.author||'作者待补齐'}} · {{a.summary||'暂无简介'}}</p>
      <p v-if="a.nexusPage"><a :href="a.nexusPage" target="_blank" rel="noreferrer">Nexus 关联页面</a> · {{a.page?'已记录下载来源':'按索引编号关联'}}</p>
      <p>{{a.path}}　{{size(a.actual)}} <span v-if="a.expected"> / 预计 {{size(a.expected)}}</span></p>
      <p>{{a.evidence}} {{a.confidence?' · 置信度 '+a.confidence+'/100':''}}　{{a.mediaSource}} {{a.error}}</p>
      <p v-if="a.page||a.collection_id">{{a.page}} {{a.collection_id}} {{a.revision?'修订 '+a.revision:''}}</p>
      <form v-if="a.actual&&a.issues.includes('身份未确认')" @submit.prevent="accept([a])">
        <label><input type="checkbox" v-model="a.selected">选中</label>
        <input v-model.trim="a.game_domain" placeholder="游戏域名" aria-label="游戏域名" required pattern="[a-z0-9_\-]{2,64}">
        <input v-model.trim="a.mod_id" placeholder="Mod 编号" aria-label="Mod 编号" required pattern="[1-9][0-9]{0,15}">
        <input v-model.trim="a.file_id" placeholder="文件编号" aria-label="文件编号" required pattern="[1-9][0-9]{0,15}">
        <button :disabled="report?.caring">核对并确认</button>
      </form>
      <p v-else>{{a.game_domain}} · Mod {{a.mod_id}} / 文件 {{a.file_id}}</p>
    </div>
  </article>
  <button v-if="visible.length>limit" @click="limit+=60">查看更多</button>
</section>
</template>
<style scoped>
article{display:grid;grid-template-columns:80px minmax(0,1fr);gap:18px;padding:18px 0;border-top:1px solid var(--line);overflow-wrap:anywhere}
article p{color:var(--muted);margin:6px 0;font-size:13px}
img,.blank{width:80px;height:68px;object-fit:cover;border-radius:6px}
.blank{background:var(--panel-2);color:var(--muted);display:grid;place-items:center}
.issue{color:var(--warn);font-size:13px}
form,.toolbar{display:flex;gap:8px;flex-wrap:wrap}
form>input{width:130px}
</style>
