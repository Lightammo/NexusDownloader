<script setup lang="ts">
import { ref,onMounted } from 'vue'
import { api,time,useDesktop } from './store'
const d=useDesktop(),from=ref(''),to=ref('')
const rows=ref<{id:number;name:string;mod_id:string;game:string;url:string;author:string;version:string;last_seen_at:number;count:number}[]>([])
function load(clear=false){
  const start=from.value?new Date(from.value+'T00:00').getTime():0
  const end=to.value?new Date(to.value+'T23:59:59.999').getTime():Date.now()
  if(start>end)return d.notify('开始日期不能晚于结束日期')
  if(clear&&!confirm('清除所选日期范围的浏览记录？'))return
  d.run(async()=>{
    if(clear)await api('visits',{from:start,to:end},'DELETE')
    rows.value=(await api<{visits:typeof rows.value}>('visits?from='+start+'&to='+end)).visits
  })
}
onMounted(()=>load())
</script>
<template>
<section class="panel active">
  <h2>浏览记录</h2><p class="hint">仅显示浏览过但尚未下载的 Mod。</p>
  <div class="toolbar"><label>从 <input type="date" v-model="from"></label><label>至 <input type="date" v-model="to"></label><button @click="load()">刷新</button><button class="danger" @click="load(true)">按范围清除</button></div>
  <div class="table-wrap"><table><thead><tr><th>游戏</th><th>Mod</th><th>作者</th><th>版本</th><th>访问次数</th><th>最后访问</th></tr></thead>
    <tbody><tr v-for="v in rows" :key="v.id"><td>{{v.game}}</td><td><a :href="'https://www.nexusmods.com/'+encodeURIComponent(v.game)+'/mods/'+encodeURIComponent(v.mod_id)" target="_blank" rel="noreferrer">{{v.name||v.mod_id}}</a></td><td>{{v.author}}</td><td>{{v.version}}</td><td>{{v.count}}</td><td>{{time(v.last_seen_at)}}</td></tr>
    <tr v-if="!rows.length"><td colspan="6" class="empty">此时间段内没有未下载的浏览记录</td></tr></tbody>
  </table></div>
</section>
</template>
