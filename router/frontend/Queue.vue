<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { defineStore } from 'pinia'

type Job = { id:number, filename:string, state:string, subdir:string, reason:string, referrer:string }
const labels: Record<string,string> = {
  queued:'等待浏览器解析', resolving:'获取链接', retry:'等待重试', verification:'等待验证',
  sent:'等待落盘', completed:'已落盘', skipped:'已跳过', paused:'已暂停', cancelled:'已取消', failed:'失败'
}
const useQueue = defineStore('downloads', () => {
  const jobs = ref<Job[]>([])
  const error = ref('')
  const seconds = ref(0)
  const busy = ref(false)
  async function sync(id?:number, action?:string) {
    if (busy.value) return
    busy.value = true
    try {
      if (id) {
        const result = await fetch('/desktop/control', {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id,action})})
        const reply = await result.json()
        if (!reply.ok) throw new Error(reply.error)
        document.dispatchEvent(new Event('tasks-changed'))
      }
      const response = await fetch('/desktop/queue')
      const data = await response.json()
      if (!data.ok) throw new Error(data.error)
      jobs.value = data.jobs
      seconds.value = Math.ceil((data.cooldown-Date.now())/1000)
      error.value = ''
    } catch (e) { error.value = e instanceof Error ? e.message : '队列暂时不可用' }
    finally { busy.value = false }
  }
  return {jobs,seconds,error,busy,sync}
})
const queue = useQueue()
const showHistory = ref(false)
const active = computed(() => queue.jobs.filter(j => !['cancelled','skipped','completed'].includes(j.state)))
const visible = computed(() => showHistory.value ? queue.jobs : active.value)
const refresh = () => queue.sync()
let timer:number
onMounted(() => {
  document.addEventListener('queue-refresh',refresh)
  timer = window.setInterval(() => {
    if (!document.hidden && document.querySelector('#panel-tasks.active')) refresh()
  },3000)
})
onUnmounted(() => { clearInterval(timer); document.removeEventListener('queue-refresh',refresh) })
</script>
<template>
  <section v-if="queue.jobs.length || queue.error" class="downloads">
    <div class="toolbar">
      <strong>合集队列</strong>
      <span>{{ active.length }} 项待完成</span>
      <span v-if="queue.seconds>0">限流冷却 {{queue.seconds}} 秒</span>
      <label><input type="checkbox" v-model="showHistory"> 显示历史</label>
    </div>
    <p v-if="queue.error" role="alert">{{ queue.error }} <button @click="refresh">重试</button></p>
    <div class="queue-list" v-if="visible.length">
      <article v-for="job in visible" :key="job.id" :class="job.state">
        <div><strong>{{job.filename}}</strong><small>{{job.subdir}}</small></div>
        <div>{{labels[job.state] || job.state}}<small>{{job.reason}}</small></div>
        <div>
          <a v-if="job.state==='verification' && /^https:\/\/www\.nexusmods\.com\//.test(job.referrer)" :href="job.referrer" target="_blank" rel="noreferrer">打开验证页</a>
          <button v-if="['queued','resolving','retry'].includes(job.state)" :disabled="queue.busy" @click="queue.sync(job.id,'pause')">暂停</button>
          <button v-if="['failed','paused','verification','cancelled'].includes(job.state)" :disabled="queue.busy" @click="queue.sync(job.id,'resume')">{{job.state==='failed'?'重试':'继续'}}</button>
          <button v-if="!['completed','sent','cancelled','skipped'].includes(job.state)" :disabled="queue.busy" @click="queue.sync(job.id,'cancel')">取消</button>
        </div>
      </article>
    </div>
    <p v-if="active.length" class="hint">保留一个 Nexus Mods 页面以获取链接。已下发的传输请在 IDM 管理。</p>
  </section>
</template>
<style scoped>
.downloads{background:var(--panel);padding:12px 16px;border-radius:var(--radius)}
.toolbar label{margin-left:auto}
.queue-list{max-height:33vh;overflow:auto}
article{display:grid;grid-template-columns:minmax(0,1.5fr) minmax(0,1fr) auto;align-items:center;gap:16px;padding:10px 8px;border-top:1px solid var(--line);border-left:3px solid var(--accent);overflow-wrap:anywhere}
article.failed,article.verification{border-left-color:var(--warn)}
article.completed{border-left-color:var(--good)}
small{display:block;color:var(--muted);margin-top:4px;font-size:12px}
button{margin-left:6px}
:focus-visible{outline:2px solid var(--accent)}
@media(max-width:780px){article{grid-template-columns:1fr 1fr}article div:last-child{grid-column:1/-1}}
</style>
