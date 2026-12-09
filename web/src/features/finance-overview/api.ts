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
import { z } from 'zod'

import { api } from '@/lib/api'
import { requireServerSuccess } from '@/lib/server-error-message'

// 财务总览的接口合同：金额一律是人民币整数分，额度是平台内部单位。
// 在边界用 zod 完整解析，字段缺失直接报错，不用零值伪装成“没有收入”。

// 一个上海自然日内各业务线的实收；day 是该日零点的 Unix 秒。
const dailySchema = z.object({
  day: z.number().int(),
  topup_cents: z.number().int(),
  subscription_cents: z.number().int(),
  recharge_cents: z.number().int(),
  credit_settled_cents: z.number().int(),
  redemption_cents: z.number().int(),
})
export type FinanceDaily = z.infer<typeof dailySchema>

// 欠款用户的名称是当前值，用户被删除后可能为空串，展示时需同时显示编号。
const debtorSchema = z.object({
  user_id: z.number().int(),
  username: z.string(),
  display_name: z.string(),
  cents: z.number().int(),
  count: z.number().int(),
})

const overviewSchema = z.object({
  // 线下实收已包含在业务线中；核销是损失而非现金退款，两者不得重复运算。
  offline_cash_cents: z.number().int(),
  write_off_cents: z.number().int(),
  write_off_count: z.number().int(),
  manual_adjustments: z.array(
    z.object({
      source: z.enum(['quota_adjust', 'subscription_bind']),
      reason: z.string(),
      delta: z.number().int(),
      cash_cents: z.number().int(),
      receivable_cents: z.number().int(),
      count: z.number().int(),
    })
  ),
  start: z.number().int(),
  end: z.number().int(),
  topup_cents: z.number().int(),
  subscription_cents: z.number().int(),
  recharge_cents: z.number().int(),
  credit_settled_cents: z.number().int(), // 挂帐在财务结清时才转入实收。
  redemption_cents: z.number().int(),
  received_cents: z.number().int(),
  refund_cents: z.number().int(),
  net_cents: z.number().int(),
  invoice_fee_cents: z.number().int(), // 已包含在实收里，仅作说明。
  daily: z.array(dailySchema),
  channels: z.array(
    z.object({
      channel: z.string(),
      cents: z.number().int(),
      count: z.number().int(),
    })
  ),
  // 其他网关单列订单存储值，可能是额度面额而非实收，不能与人民币相加。
  other_gateways: z.array(
    z.object({
      provider: z.string(),
      money: z.number(),
      count: z.number().int(),
    })
  ),
  // 除 new_cents 属于查询时段外，挂帐数字都是当前时点快照。
  credit: z.object({
    outstanding_cents: z.number().int(),
    outstanding_count: z.number().int(),
    limit_cents: z.number().int(),
    used_cents: z.number().int(),
    new_cents: z.number().int(),
    aging30_cents: z.number().int(),
    aging60_cents: z.number().int(),
    aging_over_cents: z.number().int(),
    overdue_count: z.number().int(),
    top_debtors: z.array(debtorSchema),
  }),
  wallet_balance_quota: z.number(),
  consumed_quota: z.number(),
  // 看板统计关闭时没有消耗数据，界面必须显示“不可用”而不是零。
  consumption_available: z.boolean(),
  todo: z.object({
    pending_invoices: z.number().int(),
    pending_refunds: z.number().int(),
  }),
  redemption: z.object({
    unredeemed_sale_cents: z.number().int(),
    unredeemed_sale_count: z.number().int(),
    unredeemed_gift_count: z.number().int(),
    unredeemed_unknown_count: z.number().int(),
  }),
})
export type FinanceOverview = z.infer<typeof overviewSchema>

// 第四期支出记录：现金按发生日，成本按订阅覆盖日或充值消耗日统计。
// 支出类型是前后端共同的稳定合同；登记表单复用同一枚举，新增类型只需改这一处。
export const expenseKindSchema = z.enum([
  'subscription',
  'recharge',
  'account_recharge',
  'other',
])
const expenseSchema = z.object({
  id: z.number().int(),
  kind: expenseKindSchema,
  title: z.string(),
  amount_cents: z.number().int(),
  occurred_at: z.number().int(),
  coverage_start: z.number().int(),
  coverage_end: z.number().int(),
  remaining_balance_cents: z.number().int(),
  // 仅代充值使用：应收是客户该付的钱（只用于对比毛利，不计入收入），另记被充值账号与办理人。
  receivable_cents: z.number().int(),
  recharge_account: z.string(),
  handler: z.string(),
  // 充值采购已登记过余额消耗时为 true：修改时类型、金额和剩余余额被锁定。
  balance_locked: z.boolean(),
  note: z.string(),
  created_at: z.number().int(),
  updated_at: z.number().int(),
})
export type FinanceExpense = z.infer<typeof expenseSchema>

const expenseSummarySchema = z.object({
  start: z.number().int(),
  end: z.number().int(),
  cash_cents: z.number().int(),
  cost_cents: z.number().int(),
  items: z.array(expenseSchema),
})
export type FinanceExpenseSummary = z.infer<typeof expenseSummarySchema>

// 支出写入只提交业务字段，操作人和时间由后端会话确定。
export async function getFinanceExpenses(start: number, end: number) {
  const response = await api.get('/api/finance/expenses', {
    params: { start, end },
  })
  return expenseSummarySchema.parse(requireServerSuccess(response.data).data)
}

// 新建与修改共用同一份写入合同；不适用于当前类型的字段由调用方置为零值。
export type FinanceExpenseInput = {
  kind: FinanceExpense['kind']
  title: string
  amount_cents: number
  occurred_at: number
  coverage_start: number
  coverage_end: number
  remaining_balance_cents: number
  receivable_cents: number
  recharge_account: string
  handler: string
  note: string
}

export async function createFinanceExpense(input: FinanceExpenseInput) {
  const response = await api.post('/api/finance/expenses', input)
  return expenseSchema.parse(requireServerSuccess(response.data).data)
}

// 修改与删除仅 Root 网页会话可用，服务端逐请求校验，前端隐藏按钮只是体验。
export async function updateFinanceExpense(
  id: number,
  input: FinanceExpenseInput
) {
  const response = await api.put(`/api/finance/expenses/${id}`, input)
  return expenseSchema.parse(requireServerSuccess(response.data).data)
}

// 删除会连同该支出的余额消耗流水一起移除，且不可恢复，调用前须经二次确认。
export async function deleteFinanceExpense(id: number) {
  const response = await api.delete(`/api/finance/expenses/${id}`)
  requireServerSuccess(response.data)
}

export async function consumeFinanceExpenseBalance(
  id: number,
  remaining_balance_cents: number,
  consumed_at: number
) {
  const response = await api.post(`/api/finance/expenses/${id}/consume`, {
    remaining_balance_cents,
    consumed_at,
  })
  return expenseSchema.parse(requireServerSuccess(response.data).data)
}

// 流水返回每次实际操作的快照，钱包与订阅不适用的字段为 null/零而非虚构余额。
const entrySchema = z.object({
  id: z.number().int(),
  user_id: z.number().int(),
  operator_id: z.number().int(),
  username: z.string(),
  trade_no: z.string(),
  source: z.enum(['quota_adjust', 'subscription_bind']),
  source_id: z.number().int(),
  reason: z.string(),
  mode: z.string(),
  quota_before: z.number().nullable(),
  quota_after: z.number().nullable(),
  delta: z.number(),
  cash_cents: z.number().int(),
  receivable_cents: z.number().int(),
  cash_ref: z.string(),
  note: z.string(),
  original_id: z.number().int(),
  credit_entry_id: z.number().int(),
  created_at: z.number().int(),
})
const entriesSchema = z.object({
  items: z.array(entrySchema),
  total: z.number().int(),
  page: z.number().int(),
  size: z.number().int(),
  delta: z.number(),
})

// 查询范围由总览筛选统一提供，不能显示与上方合计不同期间的记录。
export async function getFinanceAdjustments(
  start: number,
  end: number,
  page: number
) {
  const response = await api.get('/api/finance/adjustments', {
    params: { start, end, p: page, page_size: 20 },
  })
  return entriesSchema.parse(requireServerSuccess(response.data).data)
}

// 查询 [start, end) 时段，时间为 Unix 秒；范围由调用方按上海自然日算好。
// 业务失败（包括无权限）由 requireServerSuccess 抛出，不能当成空数据。
export async function getFinanceOverview(start: number, end: number) {
  const response = await api.get('/api/finance/overview', {
    params: { start, end },
    disableDuplicate: true,
  })
  return overviewSchema.parse(requireServerSuccess(response.data).data)
}
