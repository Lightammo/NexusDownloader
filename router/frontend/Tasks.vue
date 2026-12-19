<script setup lang="ts">
import { onMounted,onUnmounted,ref,watch } from 'vue'
import { useDesktop,api,time,type Group } from './store'
import Queue from './Queue.vue'
interface Task { gameDomain:string;gameName:string;modId:string;fileId:string;filename:string;modName:string;version:string;status:string;lastError:string;managed:boolean;updatedAt:number;collections:Group[] }
const d=useDesktop(),tasks=ref<Task[]>([]),game=ref('*'),status=ref('')
const labels:Record<string,string>={queued:'待下发',dispatched:'已交给 IDM',paused:'已暂停',cancelled:'已取消',skipped:'已跳过',completed:'已落盘',failed:'失败'}
let sequence=0
async function load(){
  const id=++sequence
  const params=new URLSearchParams({status:status.value})
  if(game.value!=='*')params.set('game',game.value||'_none_')
  const data=await api<{tasks:Task[]}>('tasks?'+params)
  if(sequence===id)tasks.value=data.tasks
}
function refresh(){d.run(load)}
function control(task:Task,action:string){
  d.run(async()=>{await api('tasks/control',{gameDomain:task.gameDomain,modId:task.modId,fileId:task.fileId,action});await load()})
}
watch([game,status],refresh)
let timer:number
onMounted(()=>{refresh();timer=window.setInterval(()=>{if(!document.hidden)refresh()},8000);document.addEventListener('tasks-changed',refresh)})
onUnmounted(()=>{clearInterval(timer);document.removeEventListener('tasks-changed',refresh)})
</script>
<template>
<section class="panel active" id="panel-tasks">
  <h2>下载任务</h2><div id="queue-box"><Queue/></div>
  <div class="toolbar">
    <select v-model="game" aria-label="任务游戏"><option value="*">全部游戏</option><option v-for="g in d.games" :key="g.gameDomain" :value="g.gameDomain">{{g.gameName}}</option></select>
    <select v-model="status" aria-label="任务状态"><option value="">全部状态</option><option v-for="(v,k) in labels" :value="k" :key="k">{{v}}</option></select>
    <button @click="refresh">刷新任务</button>
  </div>
  <div class="table-wrap"><table>
    <thead><tr><th>游戏</th><th>Mod / 文件</th><th>来源</th><th>状态</th><th>更新时间</th><th>操作</th></tr></thead>
    <tbody><tr v-for="t in tasks" :key="[t.gameDomain,t.modId,t.fileId].join(':')">
      <td>{{t.gameName}}</td><td>{{t.modName||t.filename}}<small class="cell-sub">{{t.filename}} · {{t.modId}} / {{t.fileId}} {{t.version}}</small></td>
      <td>{{t.collections.map(c=>c.name).join('、')||'散装'}}</td><td><span :class="['pill',t.status]">{{labels[t.status]||t.status}}</span></td><td>{{time(t.updatedAt)}}</td>
      <td>{{t.lastError}}<template v-if="!t.managed">
        <button v-if="t.status==='queued'" @click="control(t,'pause')">暂停</button>
        <button v-if="['paused','cancelled'].includes(t.status)" @click="control(t,'resume')">恢复</button>
        <button v-if="['paused','queued'].includes(t.status)" @click="control(t,'cancel')">取消</button>
      </template></td>
    </tr><tr v-if="!tasks.length"><td colspan="6" class="empty">没有符合条件的下载任务</td></tr></tbody>
  </table></div>
</section>
</template>
