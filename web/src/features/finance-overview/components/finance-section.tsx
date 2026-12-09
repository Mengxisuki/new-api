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
// useId 为每个章节生成稳定且唯一的标题 id，供 aria-labelledby 关联。
import { useId, type ReactNode } from 'react'

// 财务总览的章节外壳：带序号的大白话标题 + 一句解释，让读者按 1→2→3 的顺序读懂整页。
// 序号只表达阅读顺序，不代表重要性；章节语义由 section + aria-labelledby 提供给辅助技术。
// 输入：step 为章节序号，title/description 为已翻译文案，children 为本章面板。
// 章节之间的间距由页面容器控制，这里只负责标题与内容之间的距离。
export function FinanceSection(props: {
  step: number // 从 1 开始的阅读顺序。
  title: string // 一句话回答“这一章讲什么”，例如“钱花到哪里去了”。
  description: string // 补充一句怎么读，不使用财务术语。
  children: ReactNode // 本章包含的卡片、图表或表格。
}) {
  const headingId = useId()
  return (
    // section 带上可访问名称后，读屏可以按章节跳读。
    <section aria-labelledby={headingId} className='space-y-3'>
      <header className='flex items-start gap-3'>
        {/* 圆形序号只是视觉引导，标题文字已表达含义，因此对读屏隐藏。 */}
        <span
          aria-hidden='true'
          className='bg-primary text-primary-foreground mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-full text-sm font-semibold tabular-nums'
        >
          {props.step}
        </span>
        {/* min-w-0 允许长标题在窄屏换行，而不是把序号挤出容器。 */}
        <div className='min-w-0'>
          {/* 页面标题是 h1，章节标题使用 h2 保持层级连续。 */}
          <h2 id={headingId} className='text-base font-semibold tracking-tight'>
            {props.title}
          </h2>
          <p className='text-muted-foreground text-sm'>{props.description}</p>
        </div>
      </header>
      {props.children}
    </section>
  )
}
