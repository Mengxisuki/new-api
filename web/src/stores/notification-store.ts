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
import { create } from 'zustand'
import { persist } from 'zustand/middleware'

interface NotificationState {
  // 站点公告只有一个当前内容。再次修改原文时与最近一次确认的内容比较。
  lastReadNotice: string
  // 时间线可同时存在多条公告，按内容版本保存每次单独确认。
  readAnnouncementKeys: string[]
  markNoticeRead: (notice: string) => void
  markAnnouncementRead: (key: string) => void
}

/**
 * 访客确认保存在这个浏览器，登录后由服务器的账户记录决定已读状态。
 * 浏览铃铛只读取状态，确认按钮才写入。
 * 保留无账户标识的历史记录供访客读取，避免共享浏览器误把记录归给某个账户。
 */
export const useNotificationStore = create<NotificationState>()(
  persist(
    (set) => ({
      lastReadNotice: '', // 无确认记录的首次访问应看到非空站点公告。
      readAnnouncementKeys: [], // 从存储恢复前默认为没有已确认版本。

      // 原文会用来比较版本，保留 Markdown 中有意义的空格。
      markNoticeRead: (lastReadNotice) => set({ lastReadNotice }),

      // 只记录当前条目的版本，其余时间线待用户逐条确认。
      markAnnouncementRead: (key) => {
        // 重复确认同一个版本时只保留一份记录。
        set((state) => ({
          // 保存后保留历史已读版本，更新其他公告时不丢失前一条确认。
          readAnnouncementKeys: [
            ...new Set([...state.readAnnouncementKeys, key]),
          ],
        }))
      },
    }),
    {
      // 保留访客确认的存储键。
      name: 'notification-confirmations',
      // 只持久化本次功能使用的确认数据，队列下次随最新接口响应生成。
      partialize: ({ lastReadNotice, readAnnouncementKeys }) => ({
        lastReadNotice, // 系统公告只有一个现行版本。
        readAnnouncementKeys,
      }),
    }
  )
)
