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
import { useQuery } from '@tanstack/react-query'

import { useStatus } from '@/hooks/use-status'
import { TIMELINE_ANNOUNCEMENTS_QUERY_KEY } from '@/lib/api'
import { useAuthStore } from '@/stores/auth-store'

import { getTimelineAnnouncements } from '../api'
import type { ApiInfoItem, FAQItem } from '../types'

/**
 * Get specific list from status data
 */
export function useStatusData<T = unknown>(
  enabledKey: string,
  dataKey: string
): { items: T[]; loading: boolean } {
  const { status, loading } = useStatus()
  const enabled = status ? status[enabledKey] !== false : false
  const items = (enabled ? status?.[dataKey] || [] : []) as T[]

  return { items, loading }
}

/**
 * Get API info list
 */
export function useApiInfo() {
  return useStatusData<ApiInfoItem>('api_info_enabled', 'api_info')
}

// 页面复用同一个会话快照。查询键同时包含分组，切换账户后重新拉取。
// 账户确认留在内存缓存，其他设备通过接口读取服务器记录。
export function useAnnouncementSnapshot() {
  const sessionID = useAuthStore((state) => state.auth.session?.sid)
  const group = useAuthStore((state) => state.auth.user?.group)
  const queryKey = [
    ...TIMELINE_ANNOUNCEMENTS_QUERY_KEY,
    sessionID,
    group,
  ] as const
  const query = useQuery({
    queryKey,
    queryFn: ({ signal }) => getTimelineAnnouncements(signal),
    refetchOnWindowFocus: true, // 重新聚焦时读取在另一台设备完成的确认。
  })

  return { query, queryKey }
}

// 概览面板只需要可见的时间线条目，不参与公告确认。
export function useAnnouncements() {
  const { query } = useAnnouncementSnapshot()
  return { items: query.data?.data ?? [], loading: query.isLoading }
}

/**
 * Get FAQ list
 */
export function useFAQ() {
  return useStatusData<FAQItem>('faq_enabled', 'faq')
}

/**
 * Get dashboard content panel visibility
 */
export function useDashboardContentVisibility() {
  const { status } = useStatus()
  const hasStatus = Boolean(status)

  return {
    apiInfo: hasStatus && status?.api_info_enabled !== false,
    announcements: hasStatus && status?.announcements_enabled !== false,
    faq: hasStatus && status?.faq_enabled !== false,
    uptimeKuma: hasStatus && status?.uptime_kuma_enabled !== false,
  }
}
