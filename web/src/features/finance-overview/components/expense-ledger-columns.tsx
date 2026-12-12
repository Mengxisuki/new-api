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
// 支出台账的列定义：每类支出显示哪些列、每列怎么读。
//
// 设计取舍：
// - 旧版三类支出共用一张表（名称、类型、金额、剩余余额、操作），订阅和其他支出的
//   “剩余余额”只能显示“—”，充值以外的行还空出操作列，读起来参差不齐。
// - 现在按类型各配一套列，只放这一类真正需要的信息：
//   订阅 → 服务期、每天花费、已用天数；充值采购 → 剩余、已用、更新余额；
//   代充值 → 被充值账号、实付、应收、这单赚了多少、办理人；其他 → 金额、付款日。
// - 数据请求、分栏切换和余额草稿状态留在台账面板，本文件是无状态的纯组合，便于单独阅读。
//
// 数据约定：
// - 订阅的 coverage_end 是排他边界（结束日次日零点），展示最后一天时要减一秒。
// - 充值采购的“已用”= 付款金额 − 当前剩余，二者都来自服务端，不在浏览器累计历史消耗。
// - 代充值的“这单赚了”= 应收 − 实付，只是单笔对照；平台收入仍以代充值订单为准，此处不汇总。
import type { TFunction } from 'i18next' // 表头文字由调用方传入的 t() 翻译。

import {
  StaticRowActions,
  type StaticDataTableColumn,
} from '@/components/data-table' // 行内编辑/删除沿用公共行操作组件。 // 列结构沿用公共静态表格的约定。
import { Button } from '@/components/ui/button'
import { formatNumber } from '@/lib/format'
import { cn } from '@/lib/utils' // 按盈亏切换文字颜色。 // 百分比按界面语言格式化。

import type { FinanceExpense } from '../api' // 行数据即接口返回的支出记录。
import { formatCNY } from '../constants' // 人民币金额格式化。
import { formatShanghaiDay } from '../lib/range' // 日期统一按上海自然日显示。
import {
  BalanceUpdateCell,
  NameCell,
  PaidCell,
  ProgressCell,
} from './expense-ledger-cells' // 单元格组件集中在同目录文件中。

const DAY = 86400 // 上海固定 UTC+8、无夏令时，天数按 86400 秒整除即可。

type Column = StaticDataTableColumn<FinanceExpense> // 本文件所有列的类型别名。

// 订阅服务期天数：后端以左闭右开的上海零点保存，相减后正好是包含结束日的天数；至少按一天算。
function serviceDays(item: FinanceExpense): number {
  return Math.max(
    1,
    Math.round((item.coverage_end - item.coverage_start) / DAY)
  )
}

// 列定义依赖的上下文：翻译、金额格式语言、当前时间，以及充值行内更新余额所需的状态与回调。
export type ExpenseColumnContext = {
  t: TFunction // 表头与单元格文字的翻译函数。
  locale: Intl.LocalesArgument // 已经过 toIntlLocale 转换的合法语言标签。
  nowSec: number // 每次渲染取一次，同一张表里所有进度条使用同一个“现在”。
  canWrite: boolean // 只有财务写权限才显示行内余额更新列。
  balanceDrafts: Record<number, string> // 每条充值采购各自的余额草稿，互不覆盖。
  onDraftChange: (id: number, value: string) => void // 按支出编号保存余额草稿。
  onUpdateBalance: (id: number, remainingCents: number) => void // 提交新的剩余余额（分）。
  updating: boolean
  onDownloadPaymentImage: (id: number) => void // 下载经认证的图片，表格本身不请求附件。
  downloadingPaymentImage: boolean
  canManage: boolean // 仅 Root 显示修改与删除操作列。
  onEdit: (item: FinanceExpense) => void
  onDelete: (item: FinanceExpense) => void // 有一笔余额正在保存时禁用所有更新按钮，避免并发提交。
}

// 生成各类支出各自的列：每类只放读者真正需要的信息，不再共用一套列导致大片“—”。
// 返回值按 kind 索引，台账面板根据当前分栏取用。
export function expenseColumns(
  ctx: ExpenseColumnContext
): Record<FinanceExpense['kind'], Column[]> {
  const t = ctx.t // 简化下方大量表头的书写。
  // 各类共用的第一列：名称 + 备注（代充值的名称即套餐名）。
  const name: Column = {
    id: 'name', // 列键与翻译分离，切换语言不改变列身份。
    header: t('Name'), // 第一列统一叫“名称”。
    cell: (item) => <NameCell item={item} />,
  }
  // 订阅和充值共用的“已支付”列。
  const paid: Column = {
    id: 'paid', // 订阅与充值共用。
    header: t('Paid'), // 金额和付款日合在一格。
    cell: (item) => <PaidCell item={item} />,
  }

  // 订阅：看服务期、每天分摊多少、已经用了几天。
  const subscription: Column[] = [
    name,
    paid,
    {
      id: 'period', // 订阅专属。
      header: t('Service period'), // 服务从哪天到哪天。
      // 第一行写“开始 → 最后一天”，第二行写总天数，读者不用自己数日历。
      cell: (item) => (
        <div className='tabular-nums'>
          <div>
            {formatShanghaiDay(item.coverage_start)} →{' '}
            {formatShanghaiDay(item.coverage_end - 1)}
          </div>
          <div className='text-muted-foreground text-xs'>
            {t('{{count}} days', { count: serviceDays(item) })}
          </div>
        </div>
      ),
    },
    {
      id: 'per-day', // 订阅专属。
      header: t('Cost per day'),
      cellClassName: 'tabular-nums', // 金额按位对齐。
      // 与后端按天线性摊销一致；这里只展示约数，期间成本以服务端汇总为准。
      cell: (item) =>
        formatCNY(
          Math.round(item.amount_cents / serviceDays(item)),
          ctx.locale
        ),
    },
    {
      id: 'progress', // 订阅专属。
      header: t('Days used'),
      cell: (item) => {
        const days = serviceDays(item) // 总天数至少为 1，避免除以零。
        // 当天只要开始就算“第 N 天”，因此向上取整；并限制在 0 到总天数之间。
        const used = Math.min(
          days,
          Math.max(0, Math.ceil((ctx.nowSec - item.coverage_start) / DAY))
        )
        let label = t('Day {{used}} of {{total}}', { used, total: days })
        if (used === 0) label = t('Not started yet') // 未来才开始的续订。
        if (ctx.nowSec >= item.coverage_end) label = t('Finished') // 服务期已过完。
        return (
          <ProgressCell
            percent={(used / days) * 100} // 进度条按已用天数占比填充。
            label={label}
            ariaLabel={`${t('Days used')} ${item.title}`}
          />
        )
      },
    },
  ]

  // 充值采购：看还剩多少、用掉多少；有写权限时可直接在行内更新剩余余额。
  const recharge: Column[] = [
    name,
    paid,
    {
      id: 'left', // 充值采购专属。
      header: t('Balance left'),
      cellClassName: 'tabular-nums font-medium', // 剩余余额是这一类最关心的数字，加粗显示。
      cell: (item) => formatCNY(item.remaining_balance_cents, ctx.locale), // 最近一次登记的余额。
    },
    {
      id: 'used', // 充值采购专属。
      header: t('Used up'),
      cell: (item) => {
        // 已用 = 付款金额 − 当前剩余；金额和百分比同时显示，进度条只是辅助。
        const used = item.amount_cents - item.remaining_balance_cents
        const percent =
          item.amount_cents > 0 ? (used / item.amount_cents) * 100 : 0
        // 百分比保留一位小数，并按界面语言格式化小数点。
        const percentText = formatNumber(
          Math.round(percent * 10) / 10,
          ctx.locale
        )
        return (
          <ProgressCell
            percent={percent} // 进度条按已用金额占比填充。
            label={`${formatCNY(used, ctx.locale)} (${percentText}%)`}
            ariaLabel={`${t('Used up')} ${item.title}`}
          />
        )
      },
    },
  ]
  // 只读用户不出现这一列，而不是显示一排禁用的输入框。
  if (ctx.canWrite) {
    recharge.push({
      id: 'update', // 仅写权限可见。
      header: t('Update balance'),
      cell: (item) => (
        <BalanceUpdateCell
          item={item}
          draft={ctx.balanceDrafts[item.id] ?? ''} // 没有草稿时显示空输入框。
          busy={ctx.updating} // 任一行保存中时全部禁用。
          onDraftChange={(value) => ctx.onDraftChange(item.id, value)}
          onSubmit={(remaining) => ctx.onUpdateBalance(item.id, remaining)}
        />
      ),
    })
  }

  // 代充值：名称列即套餐名，“已支付”列即实付；另列账号、应收、差额和办理人，方便逐单核对。
  const accountRecharge: Column[] = [
    name,
    {
      id: 'account',
      header: t('Recharged account'),
      cellClassName: 'break-all', // 邮箱或长账号允许在任意位置换行，不撑宽表格。
      cell: (item) => item.recharge_account,
    },
    paid,
    {
      id: 'receivable',
      header: t('Due from customer'),
      cellClassName: 'tabular-nums',
      cell: (item) => formatCNY(item.receivable_cents, ctx.locale), // 客户该付的钱，只作对照。
    },
    {
      id: 'margin',
      header: t('Earned on this order'),
      cell: (item) => {
        const margin = item.receivable_cents - item.amount_cents
        // 赚钱显示绿色、亏钱显示红色；正负号同时写出，不单靠颜色区分。
        return (
          <span
            className={cn(
              'font-medium tabular-nums',
              margin < 0 ? 'text-destructive' : 'text-success'
            )}
          >
            {margin > 0 ? '+' : ''}
            {formatCNY(margin, ctx.locale)}
          </span>
        )
      },
    },
    { id: 'handler', header: t('Handled by'), cell: (item) => item.handler },
  ]

  // 其他支出：一次性花掉，只需要金额和日期。
  const other: Column[] = [
    name,
    {
      id: 'amount', // 其他支出专属。
      header: t('Amount (CNY)'), // 沿用财务总览其他表格的金额表头。
      cellClassName: 'tabular-nums font-medium',
      cell: (item) => formatCNY(item.amount_cents, ctx.locale),
    },
    {
      id: 'date', // 其他支出专属。
      header: t('Payment date'),
      cellClassName: 'tabular-nums',
      cell: (item) => formatShanghaiDay(item.occurred_at), // 付款当天即全部计入成本。
    },
  ]

  const columnsByKind = {
    subscription,
    recharge,
    account_recharge: accountRecharge,
    other,
  }
  // 四类共用付款图片列。历史支出没有图片时只显示空值。
  const paymentImage: Column = {
    id: 'payment-image', // 四个分栏沿用相同的列标识。
    header: t('Payment image'),
    cell: (item) =>
      item.has_payment_image ? ( // 只依赖服务端标识，不逐行探测附件。
        <Button
          variant='link'
          size='sm'
          className='h-auto px-0'
          aria-label={`${t('Download payment image')} ${item.title}`} // 区分同页多笔支出的下载入口。
          disabled={ctx.downloadingPaymentImage} // 请求结束后允许用户重试。
          onClick={() => ctx.onDownloadPaymentImage(item.id)} // 由面板统一处理下载失败。
        >
          {t('Download')}
        </Button>
      ) : (
        '—'
      ),
  }
  // 附件属于读取权限，放在 Root 专属操作列之前。
  for (const columns of Object.values(columnsByKind)) columns.push(paymentImage)

  // Root 在每一类的最后一列获得“修改 / 删除”；其他角色看不到这一列，服务端也会拒绝。
  if (ctx.canManage) {
    const actions: Column = {
      id: 'actions',
      header: t('Actions'),
      className: 'w-20',
      cell: (item) => (
        <StaticRowActions
          editLabel={`${t('Edit expense')} ${item.title}`} // 名称带上支出标题，读屏能分清是哪一行。
          deleteLabel={t('Delete')}
          menuLabel={`${t('Actions')} ${item.title}`}
          onEdit={() => ctx.onEdit(item)}
          onDelete={() => ctx.onDelete(item)}
        />
      ),
    }
    for (const columns of Object.values(columnsByKind)) columns.push(actions)
  }
  return columnsByKind // 键与后端 kind 枚举一一对应。
}
