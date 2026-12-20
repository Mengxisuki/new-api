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

/**
 * 网站入口的公告确认窗口。
 * 系统公告优先，之后逐条展示时间线内容，沿用服务端的发布时间顺序。
 * 等账户快照或访客的两个公开来源加载完成后再选择第一条，避免先后返回造成弹窗顺序跳变。
 * 这里只渲染当前待确认公告，后续内容不进入对话框的焦点范围。
 * 已确认的版本由通知状态过滤；刷新页面会从剩余的第一条继续。
 * 登录用户的确认写入账户，访客确认保存在当前浏览器。
 * 依靠根路由统一挂载，页面跳转和顶部导航的不同布局不会再开一个弹窗。
 * 时间线开关在读取数据时生效，此处只处理仍待确认的可见条目。
 * 使用普通对话框承载富文本，标题和正文都可供键盘及辅助技术访问。
 * 把用户确认保存到共享状态，铃铛也能立即更新未确认数量。
 * 同一公告的正文、发布时间与备注共用一个确认按钮。
 * 以内容版本作为窗口键，更新到达时不会继承上一版本的滚动位置。
 * 这里不依赖管理端的类型选项，五种时间线样式都走同一确认流程。
 */
import { Check } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Dialog } from '@/components/dialog'
import { RichContent } from '@/components/rich-content'
import { Button } from '@/components/ui/button'
import {
  useAnnouncementConfirmation,
  useNotificationContent,
} from '@/hooks/use-notifications'
import { handleServerError } from '@/lib/handle-server-error'
import { formatDateTimeObject } from '@/lib/time'

export function NotificationConfirmationDialog() {
  const { t } = useTranslation()
  const {
    notice,
    noticeVersion,
    noticeUnread,
    unreadAnnouncements,
    loading,
    queryKey,
  } = useNotificationContent()
  const confirmation = useAnnouncementConfirmation()
  // 查询中的空数组属于加载状态。失败的单个来源会结束加载，
  // 因此另一来源仍可展示，后续成功重试时再读取缺少的一组。
  const next = unreadAnnouncements[0] // 始终只取首条，不在窗口内预览后续条目。
  if (loading || (!noticeUnread && !next)) return null

  // 把确认动作绑定到当前展示的内容和版本，点击时只推进一条。
  const announcement = noticeUnread ? undefined : next
  // 正文和确认回调从同一条快照取值，避免内容更新时误确认别的条目。
  const item = announcement?.item
  const onConfirm = () =>
    confirmation.mutate(
      {
        version: announcement?.key ?? noticeVersion,
        notice: announcement ? undefined : notice,
        queryKey,
      },
      { onError: (error) => handleServerError(error, t('Failed to save')) }
    )

  // 发布日期和备注是时间线的可选信息。旧配置的备注可能不是文本。
  const publishDate = item?.publishDate // 站点公告接口没有日期字段。
  const extra = typeof item?.extra === 'string' ? item.extra : ''

  return (
    <Dialog
      // 每条公告独立建立焦点与滚动位置，长公告之后从下一条开头阅读。
      // 站点公告的键带来源前缀，正文相同的两类公告也有独立生命周期。
      key={announcement?.key ?? `notice:${notice}`}
      open
      disablePointerDismissal // 点击遮罩不改变确认状态。
      showCloseButton={false} // 只给当前公告提供一个完结动作。
      // 取消 Esc 等默认关闭事件，关闭条件由当前公告是否已确认决定。
      onOpenChange={(_, details) => details.cancel()}
      // 标题区标明公告来源，正文仍使用管理员填写的原文。
      title={announcement ? t('Timeline') : t('System Notice')}
      description={
        publishDate ? formatDateTimeObject(new Date(publishDate)) : undefined
      }
      // 长正文在公共对话框的内容区滚动，页脚保留确认入口。
      contentClassName='sm:max-w-lg'
      bodyClassName='space-y-3 break-words' // 连续文本在窄屏留在对话框内。
      // 勾号是装饰，按钮的文字提供可访问名称，也支持键盘触发。
      footer={
        <Button
          type='button'
          onClick={onConfirm}
          disabled={confirmation.isPending}
        >
          <Check aria-hidden='true' />
          {t('I have read this')}
        </Button>
      }
    >
      {/* 复用铃铛的富文本渲染与清理规则，保持公告中的链接和格式。 */}
      <RichContent breaks content={item?.content ?? notice} />
      {/* 时间线的额外备注跟随同一条公告展示和确认。 */}
      {extra && (
        <RichContent
          breaks
          content={extra}
          className='text-muted-foreground text-sm'
        />
      )}
    </Dialog>
  )
}
