<script setup lang="ts">
import { computed, ref, watch, onMounted, onUnmounted } from 'vue'
import Shelf from './Shelf.vue'
import { api, useDesktop, size, time, type Archive } from './store'

const d=useDesktop()
const table=ref(false)
const showShelf=computed(()=>!table.value && d.game===null)
const detail=computed(()=>rows.value.find(f=>key(f)===expanded.value))
function switchMode(){
  table.value=showShelf.value
  d.game=null
  expanded.value=''
}
watch(()=>d.game,game=>{if(game===null)table.value=false})
const q=ref(''),source=ref(''),sort=ref('recent'),status=ref(''),expanded=ref(''),page=ref(1)
const width=ref(window.innerWidth)
const resize=()=>width.value=window.innerWidth
const columns=computed(()=>width.value<=560?3:width.value<=990?5:width.value<=1180?6:7)
onMounted(()=>window.addEventListener('resize',resize))
onUnmounted(()=>window.removeEventListener('resize',resize))
const search=ref<HTMLInputElement>(), menu=ref<HTMLDetailsElement>()
const actions=[
  ['导入下载目录','index/import-local'],['从 N 网补全信息','meta/enrich'],['从归档提取信息','meta/from-archives'],
  ['同步 IDM 记录','index/sync'],['用 IDM 记录回填编号','index/idm-backfill'],['识别散装条目','index/identify-loose'],['核对文件大小','index/check-size']
]
const labels:Record<string,string>={'':'全部',present:'已落盘',pending:'等待落盘',missing:'缺失'}
const reference=ref('')
const subset=computed(()=>d.files.filter(f=>(d.game===null||f.gameDomain===d.game)
 &&(!reference.value||f.referenceState===reference.value)
 &&(!source.value||(source.value==='loose'?!f.sourceCollections.length:f.sourceCollections.some(t=>t.id===source.value)))
 &&(!q.value||[f.mod_name,f.filename,f.mod_id,f.author,f.path].join(' ').toLowerCase().includes(q.value.trim().toLowerCase()))))
const counts=computed(()=>Object.fromEntries(Object.keys(labels).map(s=>[s,subset.value.filter(f=>!s||s===f.status).length])))
const rows=computed(()=>subset.value.filter(r=>!status.value||r.status===status.value).sort((a,b)=>sort.value==='size'?b.size-a.size:
  sort.value==='name'?(a.mod_name||a.filename).localeCompare(b.mod_name||b.filename,'zh-CN'):b.downloaded_at-a.downloaded_at))
const pages=computed(()=>Math.max(1,Math.ceil(rows.value.length/100)))
watch([q,reference,source,status,sort,()=>d.game],()=>{page.value=1;expanded.value=''})
watch(pages,n=>page.value=Math.min(n,page.value))
const key=(f:Archive)=>[f.gameDomain,f.mod_id,f.file_id].join('|')
const comparison=ref('')
watch(expanded,()=>comparison.value='')
function compareLocal(f:Archive){
  d.run(async()=>{
    const r=await api<{matches:string[]}>('index/compare-local',{gameDomain:f.gameDomain,modId:f.mod_id,fileId:f.file_id})
    if(expanded.value===key(f))comparison.value=r.matches.length
      ?'与已确认的文件 '+r.matches.join('、')+' 内容一致（SHA-256）。原身份与引用未更改。'
      :'未找到同一 Mod 下内容一致的已确认归档。'
  })
}
const toggle=(f:Archive)=>expanded.value=expanded.value===key(f)?'':key(f)
function url(f:Archive){
  return f.nexusPage||f.sourcePage||''
}
function act(route:string,f?:Archive){
  if(menu.value)menu.value.open=false
  if(route==='index'&&!confirm('从索引移除这条记录？磁盘归档将保留。'))return
  d.run(async()=>{
    const response=await api<Record<string,unknown>>(route,f?{gameDomain:f.gameDomain,modId:f.mod_id,fileId:f.file_id,path:f.path}:{},route==='index'?'DELETE':'POST')
    if(route==='index/open-folder')return
    await Promise.all([d.refresh(),d.connect()])
    if(route==='index/identify'&&response.match){
      d.notify(response.source==='md5'?'已按归档 MD5 找到 Nexus 文件':'已在 Nexus 文件列表核对编号')
      return
    }
    const fields:Record<string,string>={scanned:'扫描',added:'新增',updated:'更新',missing:'缺失',enriched:'补全',fetched:'获取',images:'封面',identified:'识别',mismatch:'大小不符',unknown:'未知',errors:'失败'}
    d.notify(Object.entries(fields).filter(([k])=>typeof response[k]==='number').map(([k,label])=>label+' '+response[k]).join(' · ')||
      (route==='index/identify'&&!response.match?'未找到明确匹配':'操作完成'))
  })
}
function copy(text:string){d.run(async()=>{await navigator.clipboard.writeText(text);d.notify('已复制')})}
function shortcut(e:KeyboardEvent){
  if(d.tab!=='index')return
  if(e.key==='/'&&!['INPUT','TEXTAREA','SELECT'].includes((e.target as HTMLElement).tagName)){e.preventDefault();search.value?.focus()}
  if(e.key==='Escape'){expanded.value='';if(menu.value)menu.value.open=false}
}
onMounted(()=>window.addEventListener('keydown',shortcut))
onUnmounted(()=>window.removeEventListener('keydown',shortcut))
</script>
<template>
<section id="panel-index" class="panel" @click="!menu?.contains($event.target as Node) && menu && (menu.open=false)">
  <div class="lib-head">
    <img v-if="d.game&&subset.find(f=>f.image)" class="game-banner" alt="" :src="subset.find(f=>f.image)?.image">
    <div class="lib-title"><h2>{{d.games.find(g=>g.gameDomain===d.game)?.gameName||'全部游戏'}}</h2>
      <p class="hint">{{subset.length}} 个文件 · {{size(subset.reduce((n,r)=>n+r.size,0))}} · 缺失 {{counts.missing}}</p>
    </div>
    <div class="lib-actions">
      <button id="library-view" @click="switchMode">{{showShelf?'表格视图':'游戏书架'}}</button>
      <button @click="d.tab='health'">整理中心 · {{d.status?.issues||0}} 项身份待查</button>
      <button class="primary" @click="act('index/verify')">同步状态</button>
      <details class="menu-wrap" ref="menu"><summary aria-label="更多操作">•••</summary>
        <div class="menu"><button v-for="[label,path] in actions" :key="path" @click="act(path)">{{label}}</button></div>
      </details>
    </div>
  </div>
  <div class="toolbar index-toolbar">
    <div class="search-box"><input id="search" v-model="q" ref="search" type="search" aria-label="搜索资源库" placeholder="搜索 Mod、文件名或 ID"><kbd>/</kbd></div>
    <label class="sort">合集<select v-model="source"><option value="">全部来源</option><option value="loose">散装</option><option v-for="g in d.groups" :key="g.id" :value="g.id">{{g.name}}</option></select></label>
    <label class="sort">引用<select v-model="reference"><option value="">全部</option><option value="linked">当前合集引用</option><option value="unreferenced">无当前引用</option><option value="review">身份或文件待核对</option></select></label>
    <label class="sort">排序<select v-model="sort"><option value="recent">最近入库</option><option value="name">名称</option><option value="size">体积</option></select></label>
  </div>
  <p v-if="reference==='unreferenced'" class="hint">{{subset.length}} 个文件 · 主归档合计 {{size(subset.reduce((n,f)=>n+f.size,0))}}。仅统计本地当前清单，历史修订或手动安装仍可能需要这些文件。此处不删除归档。</p>
  <Shelf v-if="showShelf" :files="subset"/>
  <template v-else>
  <div id="status-chips" class="chips" role="group" aria-label="按状态筛选">
    <button v-for="(label,s) in labels" :key="s" class="chip" :class="{active:status===s}" :aria-pressed="status===s" @click="status=String(s)">{{label}}<b>{{counts[s]}}</b></button>
  </div>
  <div class="table-wrap"><table class="index-table">
    <thead><tr><th class="col-thumb">归档</th><th>Mod</th><th class="col-version">版本</th><th class="col-size">大小</th><th class="col-source">来源</th><th class="col-status">状态</th><th class="col-actions">操作</th></tr></thead>
    <tbody>
      <template v-for="f in rows.slice((page-1)*100,page*100)" :key="key(f)">
        <tr class="row" tabindex="0" :aria-expanded="expanded===key(f)" @click="toggle(f)" @keydown.enter.self="toggle(f)" @keydown.space.self.prevent="toggle(f)">
          <td><img v-if="f.image" :src="f.image" class="thumb" alt="" loading="lazy" @error="f.image=''"><span v-else class="thumb-fallback">{{f.filename.split('.').pop()?.toUpperCase().slice(0,6)}}</span></td>
          <td><div class="title-line"><span v-if="['unknown','candidate'].includes(f.identityState||'')" class="size-warn">待确认</span><strong class="cell-title">{{f.mod_name||f.filename}}</strong><span v-if="d.game===null" class="game-chip">{{f.gameName}}</span></div><span class="filename" :title="f.filename">{{f.filename}}</span></td>
          <td class="version">{{f.version||'—'}}</td><td class="size">{{size(f.size)}}<span v-if="f.sizeCheck?.verdict==='mismatch'" class="size-warn" title="大小不符">!</span></td>
          <td class="source-cell"><span class="tag" v-for="tag in f.sourceCollections.slice(0,2)" :key="tag.id">{{tag.name}}</span><span v-if="!f.sourceCollections.length" class="loose">散装</span></td>
          <td class="status-cell"><span class="pill" :class="f.status">{{labels[f.status]}}</span><small class="when">{{time(f.downloaded_at).split(' ')[0]}}</small></td>
          <td><button class="ghost" @click.stop="toggle(f)">{{expanded===key(f)?'收起':'详情'}}</button></td>
        </tr>
      </template>
      <tr v-if="!rows.length"><td :colspan="columns" class="empty">{{d.files.length?'没有符合筛选条件的文件':'还没有本地归档'}} <button v-if="!d.files.length" @click="act('index/import-local')">导入下载目录</button></td></tr>
    </tbody>
  </table></div>
  <div class="list-footer"><div class="bar"><i :style="{width:counts.present/Math.max(1,subset.length)*100+'%'}"></i></div>
    <span>{{rows.length}} 项</span><template v-if="pages>1"><button :disabled="page<=1" @click="page--">上一页</button>{{page}} / {{pages}}<button :disabled="page>=pages" @click="page++">下一页</button></template>
  </div>
  </template>
  <template v-for="f in detail?[detail]:[]" :key="key(f)">
    <div class="shade" @click.self="expanded=''">
      <section role="dialog" aria-label="文件详情" aria-modal="true" class="archive-detail">
        <button class="close" @click="expanded=''" aria-label="关闭文件详情">关闭 ×</button>
        <img v-if="f.image" :src="f.image" class="cover" alt="" @error="f.image=''">
        <h2>{{f.mod_name||f.filename}}</h2>
        <p class="hint">{{f.filename}}</p>
        <h3>来源与身份</h3>
        <p v-if="f.sourcePage">下载来源 · {{f.sourcePage}} <span v-if="f.sourceRevision">修订 {{f.sourceRevision}}</span></p>
        <p v-else-if="f.mod_page">索引记录 · {{f.mod_page}}</p>
        <p v-else-if="!url(f)">暂无可用的 Nexus 页面</p>
        <p v-if="f.nexusPage && f.nexusPage.split('?')[0]!==(f.sourcePage||f.mod_page)">关联页面 · <a :href="f.nexusPage" target="_blank" rel="noreferrer">{{f.nexusPage}}</a></p>
        <p v-if="!f.sourcePage&&!f.mod_page&&f.nexusPage" class="hint">根据索引关联，原始下载页面未留存。</p>
        <p v-if="f.official_mod_id&&f.official_file_id">Nexus 匹配结果 · Mod {{f.official_mod_id}} / 文件 {{f.official_file_id}}</p>
            <strong>{{f.identityState==='confirmed'?'身份已确认':f.identityState==='legacy'?'旧索引':'待核实'}}</strong> · {{f.author||'作者未知'}} · {{f.gameName}} · 索引 ID {{f.mod_id}} / {{f.file_id}}
            <p>{{f.evidence}}</p><p>{{f.summary||'暂无简介'}}</p><p>{{time(f.downloaded_at)}} · {{f.copies}} 份副本 · {{f.sizeCheck?.verdict==='match'?'大小一致':f.sizeCheck?.verdict==='mismatch'?'大小不符':f.integrity?.label}} · Nexus 大小 {{size(f.sizeCheck?.nexus_bytes||0)}}</p>
            <h3>本地副本</h3><p v-for="p in f.paths||[f.path]" :key="p">{{p}}</p>
            <h3>合集引用</h3>
            <button v-if="f.referenceState==='review'&&f.status==='present'" :disabled="d.busy>0" @click="compareLocal(f)">与本地已确认归档比对</button>
            <p v-if="comparison" role="status">{{comparison}}</p>
            <p v-if="f.referenceState==='review'">身份或文件状态待核对，未纳入无引用统计。</p>
            <p v-else-if="!f.currentReferences?.length">当前已导入的清单没有引用此文件。</p>
            <p v-for="tag in f.currentReferences" :key="tag.id">{{tag.name}} · 当前修订 {{tag.revision}}</p>
            <p v-for="tag in f.historicalReferences" :key="tag.id+'#'+tag.revision">{{tag.name}} · 历史修订 {{tag.revision}} 仍需此文件</p>
            <div class="toolbar"><a v-if="url(f)" :href="url(f)" target="_blank" rel="noreferrer">{{f.sizeCheck?.verdict==='mismatch'?'重新下载':'在 Nexus 打开'}}</a>
              <button @click="act('index/identify',f)">识别来源</button>
              <button v-if="f.nexusPage&&['confirmed','legacy'].includes(f.identityState||'')" :disabled="d.busy>0" @click="act('meta/enrich',f)">从 Nexus 补全资料</button>
              <button :disabled="!f.path" @click="act('index/open-folder',f)">定位文件</button>
              <button :disabled="!f.path" @click="copy(f.path)">复制路径</button><button @click="copy(f.filename)">复制文件名</button><button class="danger" @click="act('index',f)">移除索引</button>
            </div>

      </section>
    </div>
  </template>
</section>
</template>
<style scoped>
details.menu-wrap{background:none;padding:0;border:none;margin:0}summary{cursor:pointer;list-style:none;padding:8px 12px;background:var(--panel-2);border-radius:8px}
.lib-actions{flex-wrap:wrap;justify-content:flex-end;max-width:70%}
@media(max-width:850px){.lib-head{align-items:flex-start;flex-direction:column;padding:14px}.lib-actions{max-width:100%;justify-content:flex-start}}
.game-banner{position:absolute;z-index:-1;border-radius:inherit;inset:0;width:100%;height:100%;object-fit:cover;opacity:.24;pointer-events:none}
.shade{position:fixed;inset:0;z-index:40;display:flex;justify-content:flex-end;background:#05081499}
.archive-detail{width:min(490px,100%);padding:24px;background:var(--panel);line-height:1.7;overflow:auto;overflow-wrap:anywhere;box-shadow:-12px 0 40px #05081455}
.archive-detail .close{float:right;margin-bottom:14px}
.archive-detail .cover{width:100%;max-height:300px;object-fit:contain;border-radius:10px;margin-bottom:16px;background:var(--bg)}
.archive-detail p{color:var(--muted)}
.archive-detail h3{margin-top:24px;color:var(--accent-text)}
.archive-detail .toolbar{margin:14px 0 0}
.search-box input{padding-left:14px}
</style>
