<script setup lang="ts">
import { ref, watch, onMounted } from 'vue'
import { api,useDesktop,size } from './store'
const props=defineProps<{zone:boolean}>()
const d=useDesktop(),id=ref(''),url=ref(''),manifest=ref(''),working=ref(false)
interface Item{modName:string;modId:string;fileName:string;fileId:string;expectedSize:number;localSize:number;expectedVersion:string;localVersion:string}
interface Report{total:number;name:string;missing:Item[];versionMismatch:Item[];sizeMismatch:Item[];present:Item[]}
interface Entry{source:string;dest:string;filename:string;collection:string;method:string;status:string;message:string}
const report=ref<Report>(),files=ref<Entry[]>([])
const sections={missing:'缺失',versionMismatch:'版本不匹配',sizeMismatch:'大小不一致',present:'已核对'}
function perform(work:()=>Promise<void>){
  if(working.value)return
  working.value=true
  d.run(work).finally(()=>working.value=false)
}
function check(){perform(async()=>{report.value=await api<Report>('collections/check?id='+encodeURIComponent(id.value))})}
function add(byUrl:boolean){
  perform(async()=>{
    const result=await api<{id:string;total:number}>(byUrl?'collections/import-url':'collections/import',byUrl?{url:url.value}:JSON.parse(manifest.value))
    await d.refresh();id.value=result.id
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
watch(id,()=>report.value=undefined)
onMounted(()=>{if(props.zone)zoneAction()})
watch(()=>props.zone,v=>{if(v)zoneAction()})
</script>
<template>
<section class="panel active">
  <h2>{{zone?'Dropzone':'合集管理'}}</h2>
  <p v-if="zone" class="hint">通过硬链接将合集归档集中到临时目录，便于拖入管理器。请勿在临时目录编辑归档。</p>
  <template v-else>
    <form class="toolbar" @submit.prevent="add(true)"><input class="spacer" type="url" required placeholder="粘贴 Nexus 合集网址" v-model.trim="url"><button :disabled="working">从链接导入</button></form>
    <details><summary>从 JSON 清单导入</summary><textarea v-model="manifest" rows="5" aria-label="合集清单" placeholder="粘贴含有 items 或 files 的 JSON 清单"></textarea><button :disabled="working||!manifest" @click="add(false)">导入清单</button></details>
  </template>
  <div class="toolbar">
    <select aria-label="合集" v-model="id"><option value="">选择合集</option><option v-for="c in d.groups" :key="c.id" :value="c.id">{{c.name}} · {{c.total}} 项</option></select>
    <template v-if="zone">
      <button class="primary" :disabled="working||!id" @click="zoneAction('prepare')">准备临时目录</button>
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
    <h3>{{report.name}} · {{report.total}} 项</h3>
    <details v-for="(title,k) in sections" :key="k" :open="k!=='present'&&report[k].length>0">
      <summary>{{title}} · {{report[k].length}}</summary>
      <p v-for="f in report[k]" :key="f.modId+':'+f.fileId">{{f.modName||f.modId}} · {{f.fileName||f.fileId}} · 版本 {{f.expectedVersion||'—'}} / {{f.localVersion||'—'}} · {{size(f.expectedSize)}} / {{size(f.localSize)}}</p>
    </details>
  </template>
</section>
</template>
<style scoped>
details{margin:18px 0;overflow-wrap:anywhere}
summary{cursor:pointer;color:var(--accent-text)}
textarea{display:block;width:100%;margin:12px 0}
</style>
