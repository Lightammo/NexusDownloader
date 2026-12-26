import { defineStore } from 'pinia'
import { ref } from 'vue'

export interface Game { gameDomain:string; gameName:string; total:number; missing:number }
export interface Group { slug?:string;game_id?:string;game_domain?:string;id:string; name:string; total:number; revision:number }
export interface Archive {
  referenceState?:string;currentReferences?:Group[];historicalReferences?:Group[]
  gameDomain:string;gameName:string;mod_id:string;file_id:string;filename:string;mod_name:string;size:number
  path:string;paths?:string[];copies:number;status:string;sourceCollections:Group[];version:string;author:string
  sourcePage?:string;nexusPage?:string;sourceRevision?:number;sourceKind?:string;occupied?:number;gameArt?:string;
  identityState?:string;evidence?:string;downloaded_at:number;image?:string;summary?:string;official_mod_id?:string;official_file_id?:string;mod_page?:string
  sizeCheck?:{verdict:string;nexus_bytes:number};integrity?:{label:string}
}
type Status = {issues?:number;paused:boolean;browseTracking:boolean;version:string}
export async function api<T=unknown>(route:string,body?:unknown,method=body===undefined?'GET':'POST'):Promise<T> {
  const response=await fetch('/api/'+route,{method,headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})
  const data=await response.json()
  if (!response.ok || !data.ok) throw new Error(data.error || '操作失败')
  return data
}
export const size=(bytes:number)=>!bytes || bytes<0?'—':bytes<1024?bytes+' B':bytes<1048576?(bytes/1024).toFixed(1)+' KB':bytes<1073741824?(bytes/1048576).toFixed(1)+' MB':(bytes/1073741824).toFixed(2)+' GB'
export const time=(ms:number)=>ms?new Date(ms).toLocaleString('zh-CN',{hour12:false}):'—'
export const useDesktop=defineStore('desktop',()=>{
  const tab=ref('index'), game=ref<string|null>(null), games=ref<Game[]>([]), groups=ref<Group[]>([]), files=ref<Archive[]>([])
  const status=ref<Status>(), message=ref(''), busy=ref(0)
  let timer:number
  function notify(value:string) {
    clearTimeout(timer);message.value=value
    timer=window.setTimeout(()=>message.value='',5000)
  }
  async function run(work:()=>Promise<unknown>) {
    busy.value++
    try{await work()}catch(e){notify(e instanceof Error?e.message:'操作失败')}
    finally{busy.value--}
  }
  async function refresh() {
    const data=await api<{games:Game[],files:Archive[],collections:Group[]}>('index')
    files.value=data.files;games.value=data.games;groups.value=data.collections
  }
  async function connect(){status.value=await api<Status>('status')}
  return {tab,game,games,groups,files,status,message,busy,notify,run,refresh,connect}
})
