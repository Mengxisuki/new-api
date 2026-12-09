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
// 图标由调用方按金额含义选择（收入、退款、余额等），这里只约束类型。
import type { LucideIcon } from 'lucide-react'

// IconBadge 提供与站点其他统计卡一致的色调底色。
import { IconBadge, type IconBadgeTone } from '@/components/ui/icon-badge'
import { cn } from '@/lib/utils'

// 金额卡片：图标 + 名称、一个大数字、一句解释。财务总览和支出台账共用，
// 保证同一页里所有“单个数字”的读法一致。名称、数字和解释是同一容器的直接子节点，
// 读屏和测试都能按名称定位到整张卡片。highlight 用于“净收入”这类结论性数字。
// 不复用仪表盘的 SummaryCards：那组卡片绑定了用户额度数据与加载骨架，这里只需纯展示。
export function MoneyTile(props: {
  label: string // 卡片名称，已翻译。
  value: string // 已格式化的金额或额度文本，组件不做任何换算。
  hint: string // 一句口径说明：这个数字包含什么、不包含什么。
  icon: LucideIcon // 与名称一起出现，帮助快速区分“进”和“出”。
  tone: IconBadgeTone // 图标底色；进账偏绿、出账偏红、提醒偏黄。
  highlight?: boolean // 结论性数字加强调底色和更大的字号。
  className?: string // 仅供外层布局追加尺寸，不覆盖内部排版。
}) {
  const Icon = props.icon
  return (
    <div
      className={cn(
        'bg-card rounded-2xl border p-4 shadow-xs',
        // 强调卡片使用主色淡底，与普通卡片区分但不抢走图表注意力。
        props.highlight && 'border-primary/30 bg-primary/5',
        props.className
      )}
    >
      {/* 名称行：图标装饰 + 文字，文字使用正文色，避免整卡发灰。 */}
      <div className='text-foreground flex items-center gap-2 text-sm font-medium'>
        <IconBadge tone={props.tone} size='sm'>
          <Icon />
        </IconBadge>
        {props.label}
      </div>
      {/* 数字使用等宽数字字形，上下几张卡片的金额可以按位对齐比较。 */}
      <div
        className={cn(
          'mt-3 text-2xl font-semibold tracking-tight break-all tabular-nums',
          props.highlight && 'text-primary sm:text-3xl'
        )}
      >
        {props.value}
      </div>
      {/* 说明文字较小，但仍使用满足对比度要求的次级色。 */}
      <p className='text-muted-foreground mt-1.5 text-xs leading-relaxed'>
        {props.hint}
      </p>
    </div>
  )
}
