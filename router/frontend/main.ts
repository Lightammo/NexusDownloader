import { createApp, h, reactive } from 'vue'
import { createPinia } from 'pinia'
import Queue from './Queue.vue'

const filters = reactive({ selected: '', counts: {} as Record<string, number> })
const labels: Record<string,string> = { '':'全部', present:'已落盘', pending:'等待落盘', missing:'缺失' }
createApp({
  render: () => Object.entries(labels).map(([key,label]) => h('button', {
    key, class: ['chip', { active: filters.selected === key }],
    'data-status':key, 'aria-pressed': filters.selected === key
  }, [label, h('b', filters.counts[key] || 0)]))
}).mount('#status-chips')

export function filter(rows: {status:string}[], selected:string) {
  const counts: Record<string,number> = {}
  for (const row of rows) counts[row.status] = (counts[row.status] || 0) + 1
  filters.counts = { ...counts, '':rows.length }
  filters.selected = selected
}
createApp(Queue).use(createPinia()).mount('#queue-box')
