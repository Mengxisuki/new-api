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
// 支出台账表格的单元格组件。
//
// 为什么单独成文件：
// - 列定义（expense-ledger-columns.tsx）是普通函数，按类型组合列；
//   单元格是 React 组件，放在一起会让热更新无法区分组件与普通导出。
// - 各类支出共用名称、付款两种单元格，集中维护可保证同一列在各分栏里读法完全一致。
//
// 展示约定：
// - 金额一律经 formatCNY 显示人民币，组件不做加减或摊销换算。
// - 日期一律按上海自然日展示，与后端统计口径一致。
// - 主信息用正文色，辅助信息（付款日、备注、百分比）用次级色小字，层级一眼可辨。
import { useTranslation } from 'react-i18next' // 单元格内的文字同样随语言切换。

import { Button } from '@/components/ui/button' // 行内“更新”按钮。
import { Input } from '@/components/ui/input' // 行内余额输入框。
// 进度条使用项目基础组件，自带 role=progressbar 与 aria-valuenow。
import { Progress } from '@/components/ui/progress'
import { toIntlLocale } from '@/i18n/languages' // 金额按界面语言格式化前的语言标签转换。

import type { FinanceExpense } from '../api' // 单元格只读取已解析的支出记录。
import { formatCNY } from '../constants' // 人民币金额格式化。
import { isYuanAmount, yuanToCents } from '../lib/expense-form' // 与登记表单共用金额规则。
import { formatShanghaiDay } from '../lib/range' // 日期按上海自然日显示。

// 名称列：标题加粗，备注作为第二行小字，各类支出共用，保证第一列读法一致。
export function NameCell(props: { item: FinanceExpense }) {
  return (
    // 最小宽度防止窄屏时名称被挤成一字一行。
    <div className='min-w-40'>
      <div className='text-foreground font-medium'>{props.item.title}</div>
      {/* 备注保留换行，按纯文本渲染，不解释其中的链接或标签。 */}
      {props.item.note && (
        <div className='text-muted-foreground mt-0.5 text-xs whitespace-pre-wrap'>
          {props.item.note}
        </div>
      )}
    </div>
  )
}

// 付款列：金额在上、付款日在下，一格同时回答“花了多少、哪天花的”。
export function PaidCell(props: { item: FinanceExpense }) {
  const { t, i18n } = useTranslation()
  // 金额格式随界面语言切换，语言码须先转成合法的 Intl 标签。
  const locale = toIntlLocale(i18n.resolvedLanguage || i18n.language)
  return (
    // 等宽数字让上下行金额按位对齐。
    <div className='tabular-nums'>
      <div className='text-foreground font-medium'>
        {formatCNY(props.item.amount_cents, locale)}
      </div>
      <div className='text-muted-foreground text-xs'>
        {t('Paid on {{date}}', {
          date: formatShanghaiDay(props.item.occurred_at),
        })}
      </div>
    </div>
  )
}

// 带说明文字的进度条：数字写在条上方，颜色只做辅助，不单靠颜色传达进度。
// percent 取 0–100；label 是已翻译的文字结论；ariaLabel 用于区分表格中的多根进度条。
export function ProgressCell(props: {
  percent: number
  label: string
  ariaLabel: string
}) {
  return (
    <div className='min-w-32 space-y-1.5'>
      <div className='text-muted-foreground text-xs tabular-nums'>
        {props.label}
      </div>
      {/* 可访问名称带上支出名称，读屏在多行之间切换时能分清是哪一笔。 */}
      <Progress value={props.percent} aria-label={props.ariaLabel} />
    </div>
  )
}

// 充值采购行内的“更新余额”：输入现在供应商账户里还剩多少钱，点击更新。
// 草稿由台账面板按行保存，本组件只负责输入、校验按钮可用性和回调。
export function BalanceUpdateCell(props: {
  item: FinanceExpense // 当前行的充值采购记录。
  draft: string // 该行尚未提交的输入，未输入时为空串。
  busy: boolean // 有一笔更新正在保存时禁用按钮，避免并发写入同一张账本。
  onDraftChange: (value: string) => void // 输入变化时交给面板按行保存。
  onSubmit: (remainingCents: number) => void // 点击更新时提交新的剩余余额（分）。
}) {
  const { t } = useTranslation()
  // 新余额只能减少：大于当前剩余或格式不对时禁用按钮，服务端仍会再次校验。
  const valid =
    isYuanAmount(props.draft) &&
    yuanToCents(props.draft) <= props.item.remaining_balance_cents
  return (
    <div className='flex min-w-56 items-center gap-2'>
      <Input
        className='w-28' // 宽度足够输入六位整数金额。
        inputMode='decimal' // 手机上直接弹出数字键盘。
        // 每行输入框的名称带上支出标题，读屏能分清正在修改哪一笔。
        aria-label={`${t('How much is left right now? (CNY)')} ${props.item.title}`}
        placeholder={t('Left now')} // 提示这里填的是现在剩下的钱，而不是花掉的钱。
        value={props.draft} // 受控输入，草稿保存在面板里。
        onChange={(event) => props.onDraftChange(event.target.value)} // 原样保存输入，校验只影响按钮可用性。
      />
      <Button
        type='button' // 不在任何表单内，避免意外触发提交。
        variant='outline' // 行内次要操作。
        size='sm' // 与输入框同高。
        disabled={props.busy || !valid} // 保存中或输入无效时不可点。
        onClick={() => props.onSubmit(yuanToCents(props.draft))} // 提交前换算为整数分。
      >
        {t('Update')}
      </Button>
    </div>
  )
}
