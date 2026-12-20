/*
Copyright (C) 2023-2026 QuantumNous

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as
published by the Free Software Foundation, either version 3 of the
License, or (at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program. If not, see <https://www.gnu.org/licenses/>.

For commercial licensing, please contact support@quantumnous.com
*/
import { api, getFreshAuthHeaders } from '@/lib/api'
import { requireServerSuccess } from '@/lib/server-error-message'
import { useAuthStore } from '@/stores/auth-store'

import type {
  AnnouncementItem,
  FlowQuotaDataItem,
  QuotaDataItem,
} from './types'

// ============================================================================
// Dashboard APIs
// ============================================================================

// 登录时同一份快照携带系统公告和账户确认状态，访客只收到公开时间线。
export async function getTimelineAnnouncements(signal: AbortSignal) {
  const res = await api.get<{
    success: boolean
    message?: string
    announcements_enabled: boolean
    data: AnnouncementItem[]
    notice?: { content: string; version: string }
    confirmed_versions?: string[]
  }>('/api/announcements', { signal, disableDuplicate: true })
  const snapshot = requireServerSuccess(res.data)
  if (!Array.isArray(snapshot.data)) {
    throw new Error('Invalid announcement response')
  }
  // 保留快照及版本，供登录用户的铃铛、弹窗和概览共同订阅。
  return {
    ...snapshot,
    data: snapshot.announcements_enabled ? snapshot.data : [],
  }
}

// 只提交当前弹窗的版本。账户与分组由服务器从登录会话解析。
export async function confirmAnnouncement(version: string, sessionID: string) {
  // 先续期，再确认仍是打开弹窗时的会话，避免刷新期间切换账户导致确认写给另一人。
  const headers = await getFreshAuthHeaders()
  if (useAuthStore.getState().auth.session?.sid !== sessionID) {
    throw new DOMException('Announcement session changed', 'AbortError')
  }
  const res = await api.post(
    '/api/announcements/confirm',
    { version },
    {
      headers: { ...headers, 'X-Auth-Session': sessionID },
      skipAuthRefresh: true, // 请求失败后由用户重试，避免 HTTP 层用新会话重放。
      skipErrorHandler: true,
    }
  )
  requireServerSuccess(res.data)
}

// ----------------------------------------------------------------------------
// Quota & Usage Data
// ----------------------------------------------------------------------------

// Get user quota data within a time range
// Admin users get all users' data by default.
export async function getUserQuotaDates(
  params: {
    start_timestamp: number
    end_timestamp: number
    default_time?: string
    username?: string
  },
  isAdmin = false
) {
  const endpoint = isAdmin ? '/api/data' : '/api/data/self'
  const res = await api.get<{ success: boolean; data: QuotaDataItem[] }>(
    endpoint,
    { params }
  )
  return res.data
}

// ----------------------------------------------------------------------------
// System Monitoring
// ----------------------------------------------------------------------------

export async function getUserQuotaDataByUsers(params: {
  start_timestamp: number
  end_timestamp: number
}) {
  const res = await api.get<{ success: boolean; data: QuotaDataItem[] }>(
    '/api/data/users',
    { params }
  )
  return res.data
}

export async function getFlowQuotaDates(
  params: {
    start_timestamp: number
    end_timestamp: number
    default_time?: string
    username?: string
  },
  isAdmin = false
) {
  const endpoint = isAdmin ? '/api/data/flow' : '/api/data/flow/self'
  const res = await api.get<{
    success: boolean
    data?: FlowQuotaDataItem[]
    message?: string
  }>(endpoint, { params })
  return res.data
}
