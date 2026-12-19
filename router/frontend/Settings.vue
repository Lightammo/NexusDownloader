<script setup lang="ts">
import {ref,onMounted} from 'vue'
import {useDesktop,api} from './store'
const d=useDesktop(),message=ref('')
function pairing(action='status'){
  d.run(async()=>{
    const result=await api<{code?:string;legacy:boolean;paired:boolean;until:number}>('pair/'+action,action==='status'?undefined:{})
    message.value=result.code?'在扩展弹窗中输入 '+result.code+'，两分钟内有效':result.legacy?'兼容模式，首次配对后旧连接失效':result.paired?'已配对，有效至 '+new Date(result.until).toLocaleString():'请重新配对'
  })
}
function change(key:'paused'|'browseTracking',e:Event){
  const el=e.target as HTMLInputElement
  const value=el.checked
  el.checked=!value
  d.run(async()=>{await api(key==='paused'?'pause':'settings',{[key]:value});await d.connect()})
}
onMounted(()=>pairing())
</script>
<template>
<section class="panel active">
  <h2>设置</h2><h3>浏览器扩展</h3>
  <p class="hint" role="status">{{message}}</p>
  <div class="toolbar"><button @click="pairing('issue')">生成配对码</button><button @click="pairing('revoke')">撤销配对</button><button @click="pairing()">刷新状态</button></div>
  <h3>本地助手</h3>
  <label class="switch"><input type="checkbox" :checked="d.status?.browseTracking" @change="change('browseTracking',$event)"> 记录 Nexus 浏览历史</label>
  <label class="switch"><input type="checkbox" :checked="d.status?.paused" @change="change('paused',$event)"> 暂停资源库监控，已下发的文件仍会校验</label>
  <p class="hint">ModTrace {{d.status?.version}} · Windows 桌面版</p>
</section>
</template>
