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
// 顶部导航的“常见问答”弹窗。
//
// 放置位置：由 useTopNavLinks 在“文档”之后插入一条 popover: 'faq' 的导航项，
// TopNav（控制台头部）与 PublicHeader（公开页头部，含手机全屏菜单）识别后渲染本组件。
// TopNav 的手机下拉菜单不放本入口：菜单项点击后整个菜单会关闭并卸载弹窗。
//
// 显示条件：/api/status 已加载且 faq_enabled 不为 false；与概览页常见问答面板的开关一致。
// 状态：只有“是否打开”一个本地状态；问答数据完全来自 status 缓存，组件不写任何数据。
//
// 易踩坑：
// - 触发器必须是按钮而不是链接，href="#faq" 只作为导航列表的稳定键，不用于跳转。
// - 弹层渲染在 portal 中，层级高于公开页手机菜单的遮罩，菜单打开时也能弹出。
// 图标只用于空状态插画，问答内容本身不带图标。
import { HelpCircle } from 'lucide-react'
// open 状态由组件自己持有：导航只负责摆放入口，不需要知道弹窗是否打开。
import { useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

// 以下均为项目基础组件，弹层的焦点管理、Esc 关闭和点击外部关闭由 Popover 负责。
import { Button } from '@/components/ui/button'
import {
  Empty,
  EmptyHeader, // 空状态的标题区域。
  EmptyMedia, // 空状态图标容器。
  EmptyTitle, // 空状态主文字。
} from '@/components/ui/empty'
import {
  Popover,
  PopoverContent,
  PopoverHeader, // 弹窗标题区。
  PopoverTitle,
  PopoverTrigger, // 导航里的入口按钮。
} from '@/components/ui/popover'
import { ScrollArea } from '@/components/ui/scroll-area' // 问答多时在固定高度内滚动。
// 问答列表与概览面板共用，保证两处的展开方式和配色完全一致。
import { FAQList } from '@/features/dashboard/components/overview/faq-list'
// 读取 /api/status 共享缓存中的 faq 字段，多个入口同时挂载也只请求一次。
import { useFAQ } from '@/features/dashboard/hooks/use-status-data'
import { cn } from '@/lib/utils' // 合并调用方传入的导航文字样式。

interface FAQPopoverProps {
  // 触发按钮沿用所在导航的文字样式，由调用方传入，弹窗本身不关心导航外观。
  className?: string
  // 按钮文字由调用方翻译后传入，便于不同导航沿用各自的 t() 时机。
  children: ReactNode
}

// 顶部导航“常见问答”小窗：交互与系统公告弹窗一致（右对齐弹出、固定高度滚动、底部关闭）。
// 数据复用 /api/status 中的 faq 列表，与控制台常见问答面板同源，不额外发请求。
// 不复用 NotificationPopover：那个组件绑定了公告/通知两个页签和未读计数，问答没有这些概念；
// 这里只组合同一套 Popover 基础组件与相同的尺寸、间距，保持外观一致。
export function FAQPopover(props: FAQPopoverProps) {
  const { t } = useTranslation() // 标题、说明、按钮文字随界面语言切换。
  // 关闭按钮需要主动收起弹窗，因此使用受控的 open 状态。
  const [open, setOpen] = useState(false)
  // 后台关闭问答时 items 为空，入口本身也会被导航隐藏，这里只需处理空列表。
  const { items, loading } = useFAQ()

  // 有条目时放进与公告弹窗同高的滚动区，问答再多也不会撑出屏幕。
  let content: ReactNode = (
    <ScrollArea className='h-[min(52vh,28rem)] pr-3'>
      <FAQList items={items} />
    </ScrollArea>
  )
  // 加载中和无条目都显示同一占位结构，只替换标题文字，避免弹窗高度来回跳动。
  if (loading || items.length === 0) {
    content = (
      <Empty className='min-h-48 border-0 p-4'>
        <EmptyHeader>
          <EmptyMedia variant='icon'>
            <HelpCircle />
          </EmptyMedia>
          <EmptyTitle>
            {loading ? t('Loading...') : t('No FAQ entries available')}
          </EmptyTitle>
        </EmptyHeader>
      </Empty>
    )
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      {/* 触发器渲染为真正的按钮，键盘可聚焦，读屏会播报“按钮，常见问答”。 */}
      <PopoverTrigger
        render={
          <Button
            variant='ghost' // 幽灵按钮没有边框，看起来就是一段导航文字。
            // 去掉按钮默认高度和悬停底色，让它看起来与旁边的导航文字链接一样。
            className={cn(
              'h-auto font-medium hover:bg-transparent',
              props.className
            )}
          />
        }
      >
        {props.children}
      </PopoverTrigger>
      {/* 尺寸、对齐和间距与系统公告弹窗相同；窄屏时宽度收缩到视口内并留出边距。 */}
      <PopoverContent
        align='end' // 右边缘与入口对齐，与系统公告弹窗相同。
        sideOffset={8} // 与导航栏留出 8px 间距。
        className='w-[min(26rem,calc(100vw-1rem))] gap-3 p-3'
      >
        {/* 标题同时作为弹层的可访问名称。 */}
        <PopoverHeader className='gap-1 px-1'>
          <PopoverTitle>{t('FAQ')}</PopoverTitle>
          <p className='text-muted-foreground text-xs'>
            {t('Answers for common access and billing questions')}
          </p>
        </PopoverHeader>
        {content}
        {/* 底部关闭按钮与公告弹窗一致；Esc 和点击外部同样可以关闭。 */}
        <div className='flex justify-end'>
          <Button size='sm' onClick={() => setOpen(false)}>
            {t('Close')}
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  )
}
