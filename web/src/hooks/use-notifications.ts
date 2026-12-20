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
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useMemo, useState } from 'react'

import {
  confirmAnnouncement,
  type getTimelineAnnouncements,
} from '@/features/dashboard/api'
import { useAnnouncementSnapshot } from '@/features/dashboard/hooks/use-status-data'
import type { AnnouncementItem } from '@/features/dashboard/types'
import { getNotice, NOTICE_QUERY_KEY } from '@/lib/api'
import {
  getServerErrorStatus,
  requireServerSuccess,
} from '@/lib/server-error-message'
import { useAuthStore } from '@/stores/auth-store'
import { useNotificationStore } from '@/stores/notification-store'

const EMPTY_ANNOUNCEMENTS: AnnouncementItem[] = []

/**
 * 登录后只用账户快照，访客只用浏览器记录。
 * 旧浏览器确认记录没有账户标识，因此仅保留给访客使用。
 * 账户读取失败时保持等待确认的队列为空，避免误判为所有公告均未读。
 */
export function useNotificationContent() {
  const signedIn = useAuthStore((state) => Boolean(state.auth.session))
  const { query: snapshot, queryKey } = useAnnouncementSnapshot()
  const guestNotice = useQuery({
    queryKey: NOTICE_QUERY_KEY,
    queryFn: async () => requireServerSuccess(await getNotice()),
    enabled: !signedIn,
    staleTime: 5 * 60 * 1000,
  })
  const guest = useNotificationStore()
  const loaded =
    !signedIn ||
    Boolean(snapshot.data?.notice && snapshot.data.confirmed_versions)
  // 等账户记录和正文一起到达，避免先闪出一条已确认的公告。
  const notice =
    (signedIn ? snapshot.data?.notice?.content : guestNotice.data?.data) ?? ''
  const noticeVersion = snapshot.data?.notice?.version ?? ''
  const readVersions = signedIn
    ? snapshot.data?.confirmed_versions
    : guest.readAnnouncementKeys
  const noticeUnread = signedIn
    ? loaded && Boolean(noticeVersion && !readVersions?.includes(noticeVersion))
    : Boolean(notice.trim() && notice !== guest.lastReadNotice)
  const announcements = loaded
    ? (snapshot.data?.data ?? EMPTY_ANNOUNCEMENTS)
    : EMPTY_ANNOUNCEMENTS

  // 已读列表、铃铛数量和确认队列都从同一快照派生。
  const unreadAnnouncements = useMemo(() => {
    const confirmedKeys = new Set(readVersions)
    return announcements
      .map((item) => ({ item, key: item.version }))
      .filter(({ key }) => !confirmedKeys.has(key))
  }, [announcements, readVersions])

  return {
    notice,
    noticeVersion,
    announcements,
    noticeUnread,
    unreadAnnouncements,
    queryKey,
    loading: snapshot.isLoading || (!signedIn && guestNotice.isLoading),
  }
}

// 只有确认弹窗需要写入。成功后更新发起请求的会话缓存，避免串到切换后的账户。
export function useAnnouncementConfirmation() {
  const client = useQueryClient()
  const guest = useNotificationStore()
  return useMutation({
    mutationFn: async ({
      notice,
      version,
      queryKey,
    }: {
      notice?: string
      version: string
      queryKey: ReturnType<typeof useAnnouncementSnapshot>['queryKey']
    }) => {
      // 访客没有账户可写，沿用当前浏览器中的确认记录。
      if (!queryKey[1]) {
        if (notice === undefined) guest.markAnnouncementRead(version)
        else guest.markNoticeRead(notice)
        return
      }
      await confirmAnnouncement(version, queryKey[1])
      // 先关掉可能携带旧状态的刷新，再写入已经持久化的版本。
      await client.cancelQueries({ queryKey, exact: true })
      client.setQueryData<Awaited<ReturnType<typeof getTimelineAnnouncements>>>(
        queryKey,
        (current) =>
          current && {
            ...current,
            confirmed_versions: [
              ...new Set([...(current.confirmed_versions ?? []), version]),
            ],
          }
      )
    },
    onError: (error, { queryKey }) => {
      // 如果发布版本已经更新，拉取新公告；普通失败保留当前弹窗供用户重试。
      if (getServerErrorStatus(error) === 409) {
        void client.invalidateQueries({ queryKey, exact: true })
      }
    },
  })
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
