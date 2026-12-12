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
import { useMemo, useState } from 'react'

import { useAnnouncements } from '@/features/dashboard/hooks/use-status-data'
import { getNotice, NOTICE_QUERY_KEY } from '@/lib/api'
import { requireServerSuccess } from '@/lib/server-error-message'
import { useNotificationStore } from '@/stores/notification-store'

/**
 * 铃铛和全站弹窗订阅同一份公开数据、同一组确认记录。
 * 两个来源独立缓存，站点公告更新无需重建时间线数组。
 * 后台保存会按来源刷新缓存，正常进入网站仍沿用共享查询去重。
 * 这里统一计算未确认状态，避免两个界面对同一版本采用不同规则。
 * 加载状态单独返回，弹窗可等待两个来源定序，铃铛仍能显示现有角标。
 */
export function useNotificationContent() {
  const { data: noticeResponse, isLoading: noticeLoading } = useQuery({
    queryKey: NOTICE_QUERY_KEY, // 同一入口的多个订阅复用网络请求。
    queryFn: async () => requireServerSuccess(await getNotice()),
    staleTime: 5 * 60 * 1000, // 沿用铃铛的访问期间缓存时长。
  })

  // 与控制台公告面板共享当前会话的筛选结果。
  const { items: announcements, loading: timelineLoading } = useAnnouncements()
  const { lastReadNotice, readAnnouncementKeys } = useNotificationStore()
  // 空白公告不进入队列；展示和确认都使用服务端返回的原文。
  const notice = noticeResponse?.data ?? '' // 配置为空时站点公告无需确认。
  const noticeUnread = Boolean(notice.trim() && notice !== lastReadNotice) // 保留最近确认的版本。

  const unreadAnnouncements = useMemo(() => {
    // 一次建立索引，避免每个公告重复扫描全部浏览器历史。
    const confirmedKeys = new Set(readAnnouncementKeys)
    // 沿用服务端的发布时间顺序，保留所有待确认条目。
    return announcements
      .map((item) => ({ item, key: item.version }))
      .filter(({ key }) => !confirmedKeys.has(key)) // 编辑只影响对应条目的待确认状态。
  }, [announcements, readAnnouncementKeys])

  return {
    notice,
    announcements,
    noticeUnread,
    unreadAnnouncements,
    loading: noticeLoading || timelineLoading, // 后台刷新期间保留已显示的窗口。
  }
}

/**
 * 铃铛展开或切换页签只用于浏览。
 * 角标由未确认条目数派生，用户逐条确认后同步减少。
 * 展开状态和页签各自在其所在页头管理，确认记录则在站点内共享。
 */
export function useNotifications() {
  // 页头切换时重置浏览入口，未确认计数继续来自公告源。
  const [popoverOpen, setPopoverOpen] = useState(false)
  const [activeTab, setActiveTab] = useState<'notice' | 'announcements'>(
    'notice'
  )
  const { notice, announcements, noticeUnread, unreadAnnouncements, loading } =
    useNotificationContent()

  return {
    notice,
    announcements,
    loading,
    // 系统公告只有一份正文，因此最多贡献一个未确认项。
    unreadCount: Number(noticeUnread) + unreadAnnouncements.length,
    popoverOpen, // 铃铛弹层和强制确认弹窗分别维护可见状态。
    setPopoverOpen,
    activeTab,
    setActiveTab,
  }
}
