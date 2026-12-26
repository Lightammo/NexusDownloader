<script setup lang="ts">
import {computed,ref} from 'vue'
import {useDesktop,size,type Archive} from './store'
const d=useDesktop(),props=defineProps<{files:Archive[]}>()
const failed=ref(new Set<string>())
const shelves=computed(()=>{
  const groups=new Map<string,Archive[]>()
  for(const f of props.files){
    if(!f.gameDomain||['unknown','candidate'].includes(f.identityState||''))continue
    const group=groups.get(f.gameDomain)||[]
    group.push(f)
    groups.set(f.gameDomain,group)
  }
  return Array.from(groups,([game,files])=>{
    const present=files.filter(f=>f.status==='present'&&f.sizeCheck?.verdict!=='mismatch')
    const covers=[...new Set([files[0].gameArt,...present.map(f=>f.image)].filter((url):url is string=>!!url&&!failed.value.has(url)))]
    const art=covers.slice(0,files[0].gameArt===covers[0]?1:3)
    const collections=new Set(files.flatMap(f=>f.sourceCollections?.map(c=>c.id)||[])).size
    return {game,name:files[0].gameName,art,collections,total:files.length,available:present.length,
      bytes:present.reduce((n,f)=>n+(f.occupied||f.size),0),
      issues:files.filter(f=>f.status!=='present'||!f.image||!f.author||!f.mod_name||f.copies>1||f.sizeCheck?.verdict==='mismatch').length}
  })
})
</script>
<template>
<div v-if="shelves.length" class="shelves">
  <button v-for="s in shelves" :key="s.game" class="game-book" @click="d.game=s.game">
    <div class="art">
      <div v-if="s.art.length" class="covers">
        <img v-for="url in s.art" :key="url" :src="url" loading="lazy" alt="" @error="failed.add(url)">
      </div>
      <span v-else class="initial">{{s.name.slice(0,2).toUpperCase()}}</span>
      <span v-if="s.issues" class="pending">{{s.issues}} 项待查</span>
      <strong>{{s.name}}</strong>
    </div>
    <div class="facts">
      <span>{{s.total}} 个文件<span v-if="s.collections"> · {{s.collections}} 个合集</span></span><span title="按可用文件的副本路径合计">{{size(s.bytes)}}</span>
    </div>
    <div class="meter"><i :style="{width:100*s.available/s.total+'%'}"></i></div>
    <div class="facts availability"><span>可用 {{s.available}} / {{s.total}}</span><span>{{Math.round(100*s.available/s.total)}}%</span></div>
  </button>
</div>
<div v-else class="blank">
  <h3>{{d.files.length?'没有符合条件的游戏':'从第一份归档开始'}}</h3>
  <p>已关联游戏的归档会出现在书架上。未识别的文件可以在整理中心核对。</p>
  <button class="primary" @click="d.tab='health'">前往整理中心</button>
</div>
</template>
<style scoped>
.shelves{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(258px,100%),1fr));gap:20px}
.game-book{display:block;padding:0 0 15px;overflow:hidden;max-width:460px;text-align:left;border:1px solid var(--line);background:var(--panel);border-radius:12px}
.game-book:hover{border-color:var(--accent);background:var(--panel-2)}
.art{aspect-ratio:1.52;position:relative;display:grid;place-items:center;background:#222c49;isolation:isolate}
.art:after{content:"";position:absolute;inset:0;background:linear-gradient(transparent 32%,#10131bf2);z-index:-1}
.covers{position:absolute;inset:0;display:grid;grid-auto-flow:column;grid-template-rows:repeat(2,minmax(0,1fr));grid-auto-columns:1fr;gap:2px;z-index:-2}
.covers img{width:100%;height:100%;object-fit:cover}
.covers img:first-child{grid-row:span 2;grid-column:span 2}
.covers img:nth-child(2):last-child{grid-row:span 2}
.initial{font-size:68px;font-weight:800;color:#687da8}
.art strong{position:absolute;bottom:14px;left:16px;right:16px;color:white;font-size:22px;white-space:normal;overflow-wrap:anywhere}
.pending{position:absolute;top:12px;right:12px;background:#10131be6;color:var(--warn);padding:4px 9px;border-radius:6px;font-size:12px}
.facts{display:flex;justify-content:space-between;margin:14px 16px 0;font-variant-numeric:tabular-nums}
.availability{color:var(--muted);font-size:12px;margin-top:7px}
.meter{margin:12px 16px 0;height:4px;background:var(--field);border-radius:3px;overflow:hidden}
.meter i{display:block;background:var(--good);height:100%}
.blank{text-align:center;padding:10vh 5%;color:var(--muted)}
@media(max-height:650px){
  .art{aspect-ratio:auto;height:clamp(105px,22vh,142px)}
  .art strong{font-size:18px;bottom:9px}
  .facts,.meter{margin-top:8px}
  .game-book{padding-bottom:9px}
}
</style>
