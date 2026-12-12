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
  // 台账只返回附件标识，下载时才请求图片正文。
  has_payment_image: z.boolean(),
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

// 图片和业务字段一同发送，后端验证通过后才会保存支出。
function expenseMultipart(input: FinanceExpenseInput, image: File): FormData {
  // JSON 保留整数分和时间戳的类型，浏览器负责生成包含边界的请求头。
  const data = new FormData()
  data.append('expense', JSON.stringify(input)) // 业务字段作为单个文本部分，避免逐项转换数值。
  data.append('payment_image', image) // 直接传文件，保留付款截图的原始字节。
  return data
}

// 新建要求调用方提供已通过表单校验的文件，所有类型共用同一接口。
export async function createFinanceExpense(
  input: FinanceExpenseInput,
  image: File
) {
  const response = await api.post(
    '/api/finance/expenses',
    expenseMultipart(input, image)
  )
  return expenseSchema.parse(requireServerSuccess(response.data).data) // 业务失败时抛错，弹窗保留本次选图。
}

// 修改与删除仅 Root 网页会话可用。没有选择新文件时，沿用已有的 JSON 修改合同。
export async function updateFinanceExpense(
  id: number,
  input: FinanceExpenseInput,
  image: File | null // 空值表示保留原附件，不能据此清空已上传的凭证。
) {
  // 使用当前编辑记录的编号，表单内容不能指定其他支出。
  const response = await api.put(
    `/api/finance/expenses/${id}`,
    image ? expenseMultipart(input, image) : input // 替换和补传都与本次修改一起提交。
  )
  return expenseSchema.parse(requireServerSuccess(response.data).data)
}

// 付款图片走认证客户端，避免在普通链接中暴露财务资料。
export async function downloadFinanceExpensePaymentImage(
  id: number
): Promise<void> {
  const response = await api.get<Blob>(
    `/api/finance/expenses/${id}/payment-image`,
    {
      responseType: 'blob', // 避免 Axios 将图片按文本解码。
      disableDuplicate: true, // 同一笔支出的图片可能刚被替换，应读取当前版本。
    }
  )
  const blob = response.data
  // 仅根据后端验证过的图片类型命名，忽略上传者的本地文件名。
  const extension = new Map([
    ['image/png', 'png'],
    ['image/jpeg', 'jpg'],
    ['image/webp', 'webp'],
  ]).get(blob.type)
  // 接口错误可能是 JSON，即使 HTTP 请求成功也不能当作图片保存。
  if (!blob.size || !extension) {
    throw new Error('Failed to download payment image')
  }
  // 临时地址限制在下载过程内，不把付款资料存入持久缓存。
  const url = URL.createObjectURL(blob)
  try {
    const link = document.createElement('a')
    link.href = url
    link.download = `expense-${id}.${extension}` // 编号可以与台账对应，文件名不包含账号。
    link.click()
  } finally {
    URL.revokeObjectURL(url) // 下载触发后立即释放临时地址。
  }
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
