export interface QueueItem {
  modId: string | number
  fileId: string | number
  uri: string
  exactBytes?: number
  replace?: boolean
  modName?: string
  version?: string
}
export interface Batch {
  gameDomain: string
  gameId: string | number
  slug: string
  name: string
  revision?: number
  gapSeconds?: number
  limit?: number
  suffix?: boolean
  items: QueueItem[]
}
export interface Lease {
  id: number
  lease: string
  modId: string
  fileId: string
  gameDomain: string
  gameId: string
}
export type Resolution = Pick<Lease, 'id' | 'lease'> & {
  url?: string
  code?: string
  retryAfterSeconds?: number
}
export type DesktopMessage =
  | { type: 'nd:queueSubmit', body: Batch }
  | { type: 'nd:queueClaim' }
  | { type: 'nd:queueResult', body: Resolution }
  | { type: 'nd:pair', code: string }
  | { type: 'nd:queueWake' }
export type DesktopEvent = 'queue' | 'ready'
export type ClaimReply = { ok: boolean, job?: Lease, wait?: number, idle?: boolean, error?: string }
