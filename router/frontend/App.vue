<script setup lang="ts">
import { onMounted, onUnmounted } from 'vue'
import { api, useDesktop } from './store'
import Health from './Health.vue'
import Library from './Library.vue'
import Tasks from './Tasks.vue'
import Visits from './Visits.vue'
import Collections from './Collections.vue'
import Settings from './Settings.vue'
const d=useDesktop()
let poll=0, lastCompletion=0, checking=false
async function watchCare(){
  if(document.hidden||checking)return
  checking=true
  try{
    const p=await api<{completedAt:number;caring:boolean;total:number;failures:number}>('health/progress')
    if(!p.caring&&p.completedAt>lastCompletion){
      lastCompletion=p.completedAt
      d.notify('整理完成，共 '+p.total+' 项，'+p.failures+' 项需复查')
      await Promise.all([d.refresh(),d.connect()])
    }
  }catch{ /* Connection errors are handled by the normal connection check. */ }
  finally{checking=false}
}
onUnmounted(()=>window.clearInterval(poll))
onMounted(()=>d.run(async()=>{
  poll=window.setInterval(watchCare,5000)
  await d.connect()
  await d.refresh()
  window.addEventListener('focus',()=>d.run(d.connect))
}))
</script>
<template>
<aside class="sidebar">
    <div class="brand">
      <svg width="34" height="34" viewBox="0 0 34 34" aria-hidden="true">
        <path fill="#91a9ff" d="M1 28 11 5l6 12-4 8-2-5-4 8z"/>
        <path fill="#d5e3ff" d="M12 28 23 5l10 23h-7l-3-9-5 9z"/>
      </svg>
      ModTrace
    </div>
    <nav id="tabs" aria-label="主导航">
      <button class="tab" data-tab="index" :class="{active:d.tab==='index'}" @click="d.tab='index'"><svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 4h4v16H3zM10 4h4v16h-4zM17 5l4 14"/></svg>资源库</button>
      <button class="tab" data-tab="health" :class="{active:d.tab==='health'}" @click="d.tab='health'"><svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M4 3h16v18H4zM7 8l2 2 4-4M7 15l2 2 4-4M14 9h3M14 16h3"/></svg>整理中心</button>
      <button class="tab" data-tab="tasks" :class="{active:d.tab==='tasks'}" @click="d.tab='tasks'"><svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5"/></svg>下载任务</button>
      <button class="tab" data-tab="visits" :class="{active:d.tab==='visits'}" @click="d.tab='visits'"><svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 4v5h5M3 9a9 9 0 1 1 0 6M12 7v5l3 2"/></svg>浏览记录</button>
      <button class="tab" data-tab="collections" :class="{active:d.tab==='collections'}" @click="d.tab='collections'"><svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 7l10-5 10 5-10 5zM2 12l10 5 10-5M2 17l10 5 10-5"/></svg>合集管理</button>
      <button class="tab" data-tab="dropzone" :class="{active:d.tab==='dropzone'}" @click="d.tab='dropzone'"><svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 7l9-5 9 5v10l-9 5-9-5zM3 7l9 5 9-5M12 12v10M7 5l9 5"/></svg>Dropzone</button>
      <button class="tab" data-tab="settings" :class="{active:d.tab==='settings'}" @click="d.tab='settings'"><svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h4m4 0h8M4 17h9m4 0h3M8 5h4v4H8zM13 15h4v4h-4z"/></svg>设置</button>
    </nav>

    <div class="games" aria-label="按游戏浏览">
      <button class="game" :class="{active:d.game===null}" @click="d.game=null"><span class="game-name">全部游戏</span>{{d.files.length}}</button>
      <button class="game" v-for="g in d.games" :key="g.gameDomain" :class="{active:d.game===g.gameDomain}" @click="d.game=g.gameDomain">
        <span class="game-name">{{g.gameName}}</span><span class="game-missing" v-if="g.missing">缺 {{g.missing}}</span><span class="game-count">{{g.total}}</span>
      </button>
    </div>
    <footer><div class="status" :class="{on:d.status}">{{d.status?(d.status.paused?'监控已暂停':'本地助手已连接'):'连接中…'}}</div><small>{{d.status?.version}}</small></footer>
  </aside>
  <main :aria-busy="!!d.busy">
    <Library v-show="d.tab==='index'" :class="{active:d.tab==='index'}"/>
    <Health v-if="d.tab==='health'"/>
    <Tasks v-if="d.tab==='tasks'"/>
    <Visits v-if="d.tab==='visits'"/>
    <Collections v-if="d.tab==='collections'||d.tab==='dropzone'" :zone="d.tab==='dropzone'"/>
    <Settings v-if="d.tab==='settings'"/>
    <div role="status" class="toast" v-if="d.message">{{d.message}}</div>
  </main>
</template>
<style>
#app{display:contents}
button:focus-visible,a:focus-visible,input:focus-visible,select:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
main[aria-busy=true]{cursor:progress}
.panel td{overflow-wrap:anywhere}
@media(max-width:960px){.index-table{min-width:0}.index-table .col-actions{width:80px}.sidebar{padding:0 8px}body{grid-template-columns:176px minmax(0,1fr)}}
@media(max-width:790px){
  .sidebar .brand{padding:4px 0;font-size:16px}
  .sidebar .brand svg{height:24px}
  .sidebar footer{padding:6px 0}
  .sidebar button.tab,.sidebar .game{padding:4px 8px;font-size:13px}
  #panel-index .index-toolbar{display:grid;grid-template-columns:minmax(110px,1fr) auto auto}
  #panel-index .search-box{min-width:0}
  #panel-index .sort select{max-width:125px}
  #panel-index .lib-head{padding:10px 14px;min-height:72px}
}
@media(max-width:560px){#panel-index .index-toolbar{display:flex}}
</style>
