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
// 常见问答的折叠列表，被两处复用：
// - 控制台概览的“常见问答”面板（faq-panel.tsx）
// - 顶部导航“常见问答”弹窗（components/faq-popover.tsx）
// 配色说明：旧版答案使用 60% 透明度的次级色，在浅色主题下接近禁用态，读起来发灰；
// 现在问题用正文色、答案用正文色 80%，对比度满足 WCAG AA，层级仍然分明。
// 折叠交互（键盘展开、aria-expanded 状态）由项目 Accordion 组件提供。
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from '@/components/ui/accordion'
// 问答内容由管理员以 Markdown 维护，统一经净化后渲染。
import { Markdown } from '@/components/ui/markdown'
import type { FAQItem } from '@/features/dashboard/types'
import { cn } from '@/lib/utils'

// 常见问答折叠列表：控制台面板与顶部导航小窗共用这一份渲染，
// 保证两处的问答顺序、配色和展开交互一致，不各自维护一套样式。
// 问题用正文色加粗，答案用略浅但仍满足对比度的正文色，避免整块发灰难读。
// 输入：items 为 /api/status 返回的原始顺序；className 只用于外层留白，由容器决定。
export function FAQList(props: { items: FAQItem[]; className?: string }) {
  return (
    // 默认全部收起，读者先扫一遍问题列表再挑感兴趣的展开。
    <Accordion className={cn('w-full', props.className)}>
      {props.items.map((item, idx) => {
        // 后端条目可能没有 id，退回到下标保证同一列表内键稳定。
        const key = item.id ?? `faq-${idx}`
        return (
          <AccordionItem
            key={key}
            value={`item-${key}`} // 折叠状态按条目值区分，与渲染键保持同一来源。
            className='border-border/60' // 分隔线减淡，避免问答之间被粗线切碎。
          >
            {/* 问题使用正文色，明确告诉读者“这一行可以点开”。 */}
            <AccordionTrigger className='text-foreground text-start hover:no-underline'>
              <Markdown className='text-sm leading-relaxed font-semibold'>
                {item.question}
              </Markdown>
            </AccordionTrigger>
            <AccordionContent>
              {/* 答案保持正文色的 80% 明度，层级低于问题但不会像禁用态一样发灰。 */}
              <Markdown className='text-foreground/80 text-sm leading-relaxed'>
                {item.answer}
              </Markdown>
            </AccordionContent>
          </AccordionItem>
        )
      })}
    </Accordion>
  )
}
