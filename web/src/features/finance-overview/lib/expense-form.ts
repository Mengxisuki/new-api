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
// 规则来源：后端 model/finance_expense.go 的 ValidateFinanceExpense。
// 前端校验是为了尽早、按字段告诉用户哪里填错；服务端仍是最终裁决，二者必须保持一致。
// 修改任一规则（长度、金额精度、服务期顺序、余额上限）时，需同步检查后端校验与本文件测试。
// 校验文案通过调用方传入的 t() 生成，本文件不直接依赖 React。
import type { TFunction } from 'i18next'
import { z } from 'zod' // 项目统一的表单校验库。

import { expenseKindSchema, type FinanceExpense } from '../api' // 复用接口里的支出类型枚举。
import { subscriptionDay } from '../subscriptions-api'
// 与号池周期表单共用同一个“YYYY-MM-DD → 上海零点 Unix 秒”换算，非法日期返回 NaN。
import { formatShanghaiDay } from './range' // 编辑回显时把 Unix 秒还原为上海日期。

// 支出登记表单的校验与提交换算。表单只保存用户看得懂的“元”和“YYYY-MM-DD”，
// 在提交边界统一换成接口要求的整数分和上海零点 Unix 秒，组件里不再散落换算逻辑。
// 约定：所有日期字段在表单内都是字符串，空串表示“还没填”，NaN 不会进入载荷。

// 文件选择器筛选与表单校验共享格式；服务端仍按实际图片内容检查。
export const PAYMENT_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp']
const PAYMENT_IMAGE_MAX_BYTES = 5 * 1024 * 1024 // 按字节与后端的 5 MiB 上限对齐。

const DAY = 86400 // 上海没有夏令时，一天固定 86400 秒。

// 金额输入允许最多两位小数；超出精度会在分换算时产生舍入，直接拒绝更不易误记。
const YUAN_PATTERN = /^\d+(\.\d{1,2})?$/

// 是否是合法的“元”金额字符串；表单、行内余额更新共用同一规则。
export function isYuanAmount(value: string): boolean {
  return YUAN_PATTERN.test(value.trim()) // 首尾空格是复制粘贴常见噪音，忽略即可。
}

// 元字符串转整数分：先按字符串拆整数与小数部分，避免 0.1 + 0.2 式的浮点误差进入账本。
// 调用前须已通过 isYuanAmount，否则结果没有意义。
export function yuanToCents(value: string): number {
  const [whole, fraction = ''] = value.trim().split('.') // 没有小数点时小数部分为空串。
  return Number(whole) * 100 + Number(fraction.padEnd(2, '0')) // “1.5” 补成 “50” 分。
}

// 校验器依赖 t()，在组件内按当前语言创建，切换语言后错误文案随之更新。
// 字段规则与后端 ValidateFinanceExpense 一致：名称必填且不超过 160 字，金额大于零，
// 订阅必须有结束日不早于开始日的服务期，充值采购的剩余余额不能超过付款金额。
// 服务端仍会再次校验，这里只负责尽早把错误挂到具体字段上。
export function createExpenseFormSchema(
  t: TFunction,
  requirePaymentImage: boolean
) {
  const invalidImage = t('Choose a valid PNG, JPEG or WebP image up to 5 MiB')
  const pickDate = t('Please pick a date') // 多个日期字段共用同一句提示。
  const badAmount = t('Enter an amount with up to two decimal places') // 金额格式错误的统一提示。
  return z
    .object({
      kind: expenseKindSchema, // 与接口解析共用同一个枚举。
      title: z
        .string()
        .trim() // 只去首尾空白，保留中间空格与中文原样。
        .min(1, t('Required'))
        .max(160, t('Maximum 160 characters')), // 后端按 Unicode 字符计数，上限相同。
      amount: z
        .string()
        .trim()
        .regex(YUAN_PATTERN, badAmount) // 先拦住字母、负号和三位以上小数。
        .refine(
          (value) => yuanToCents(value) > 0, // 0 或 0.00 不能入账。
          t('The amount must be greater than zero')
        ),
      occurred: z
        .string()
        .refine((value) => subscriptionDay(value) > 0, pickDate),
      // 只有订阅使用服务期、只有充值采购使用剩余余额；其他类型提交时会被忽略，
      // 因此这里允许空值，再在下方按类型补充必填与先后顺序校验。
      coverageStart: z.string(), // 订阅服务开始日。
      coverageEnd: z.string(), // 订阅服务结束日（含当天）。
      remaining: z.string().trim(), // 充值采购的当前剩余余额（元）。
      // 代充值专属：客户应付金额（元）、被充值的账号、办理人；其他类型提交时忽略。
      receivable: z.string().trim(),
      rechargeAccount: z.string().trim().max(254, t('Maximum 254 characters')),
      handler: z.string().trim().max(64, t('Maximum 64 characters')),
      // 图片单独作为 multipart 文件提交，空值表示未选择。
      paymentImage: z
        .file()
        .min(1, invalidImage) // 空文件没有可用的付款信息。
        .max(PAYMENT_IMAGE_MAX_BYTES, invalidImage)
        .mime(PAYMENT_IMAGE_TYPES, invalidImage)
        // 编辑允许沿用原图；缺图提示在文件字段上独立于类型校验显示。
        .nullable()
        .refine(
          (file) => !requirePaymentImage || file !== null,
          t('Please upload a payment image')
        ),
      // 备注在后端是不限长的文本列，前端不额外设上限。
      note: z.string().trim(),
    })
    .superRefine((values, ctx) => {
      if (values.kind === 'subscription') {
        const start = subscriptionDay(values.coverageStart) // 非法或未填时为 NaN。
        const end = subscriptionDay(values.coverageEnd)
        // 两个日期各自报“未填”，读者能直接看到漏了哪一个。
        for (const [path, day] of [
          ['coverageStart', start], // 开始日。
          ['coverageEnd', end], // 结束日。
        ] as const) {
          if (!(day > 0)) {
            ctx.addIssue({ code: 'custom', path: [path], message: pickDate })
          }
        }
        // 结束日包含当天，同一天开始和结束表示一天的服务，仍然合法；先后颠倒的错误挂在结束日上。
        if (start > 0 && end > 0 && end < start) {
          ctx.addIssue({
            code: 'custom',
            path: ['coverageEnd'], // 挂到结束日上，焦点会跳到这个框。
            message: t('The end date must not be earlier than the start date.'),
          })
        }
      }
      // 代充值：应收、账号、办理人都必填；应收允许 0（赠送），但必须是合法金额。
      if (values.kind === 'account_recharge') {
        if (!isYuanAmount(values.receivable)) {
          ctx.addIssue({
            code: 'custom',
            path: ['receivable'],
            message: badAmount,
          })
        }
        for (const path of ['rechargeAccount', 'handler'] as const) {
          if (values[path] === '') {
            ctx.addIssue({
              code: 'custom',
              path: [path],
              message: t('Required'),
            })
          }
        }
        return
      }
      // 剩余余额选填：留空在提交时按“全部未用”处理，只有填了才校验格式和上限。
      if (values.kind !== 'recharge' || values.remaining === '') return
      if (!isYuanAmount(values.remaining)) {
        ctx.addIssue({
          code: 'custom',
          path: ['remaining'], // 余额格式错误挂在余额框上。
          message: badAmount,
        })
        return
      }
      // 余额不可能比付出去的钱还多，多半是把两个框填反了。
      if (yuanToCents(values.remaining) > yuanToCents(values.amount)) {
        ctx.addIssue({
          code: 'custom',
          path: ['remaining'],
          message: t(
            'The remaining balance cannot be more than the amount paid' // 与后端 remaining > amount 拒绝条件一致。
          ),
        })
      }
    })
}

// 表单值类型由 schema 推导，避免另写接口与校验规则漂移。
export type ExpenseFormValues = z.infer<
  ReturnType<typeof createExpenseFormSchema>
>

// 新建草稿不预填日期，避免未核对真实付款日就按今天入账。
// kind 由调用方传入，通常是用户正在查看的分栏，打开即选中对应类型。
export function emptyExpenseForm(
  kind: FinanceExpense['kind']
): ExpenseFormValues {
  return {
    kind, // 调用方指定的初始类型。
    title: '', // 其余字段全部为空串，等待用户填写。
    amount: '',
    occurred: '',
    coverageStart: '',
    coverageEnd: '',
    remaining: '',
    receivable: '',
    rechargeAccount: '',
    handler: '',
    paymentImage: null, // 浏览器不允许预填文件输入框。
    note: '',
  }
}

// 整数分转回表单里的“元”字符串，固定两位小数，回显时与用户当初输入的写法一致。
function centsToYuan(cents: number): string {
  return (cents / 100).toFixed(2)
}

// 编辑已有支出时把接口记录还原成表单值：金额转元，日期转上海自然日，
// 订阅结束时间是排他边界，回显最后一天要减一秒。不适用于本类型的字段保持空串。
export function expenseToForm(expense: FinanceExpense): ExpenseFormValues {
  const isSubscription = expense.kind === 'subscription'
  const isAccountRecharge = expense.kind === 'account_recharge'
  return {
    kind: expense.kind,
    title: expense.title,
    amount: centsToYuan(expense.amount_cents),
    occurred: formatShanghaiDay(expense.occurred_at),
    coverageStart: isSubscription
      ? formatShanghaiDay(expense.coverage_start)
      : '',
    coverageEnd: isSubscription
      ? formatShanghaiDay(expense.coverage_end - 1)
      : '',
    remaining:
      expense.kind === 'recharge'
        ? centsToYuan(expense.remaining_balance_cents)
        : '',
    receivable: isAccountRecharge ? centsToYuan(expense.receivable_cents) : '',
    rechargeAccount: expense.recharge_account,
    handler: expense.handler,
    paymentImage: null, // 已保存图片由台账的下载入口读取。
    note: expense.note,
  }
}

// 订阅服务期的天数（含结束日），用于表单内实时提示“每天约多少钱”；日期不完整时返回 0。
export function coverageDays(start: string, end: string): number {
  const from = subscriptionDay(start)
  const to = subscriptionDay(end)
  // NaN 比较恒为 false，用取反写法同时挡住未填和非法日期。
  if (!(from > 0) || !(to > 0) || to < from) return 0
  return (to - from) / DAY + 1 // 加一是因为结束日当天也能使用。
}

// 表单值换成接口载荷：结束日加一天形成左闭右开区间；
// 充值采购未填剩余余额时按“尚未使用”处理，即剩余等于付款金额。
// 非订阅类型的服务期、非充值类型的余额、非代充值的应收/账号/办理人固定为零值，
// 与后端“不适用字段必须为零”的校验一致。
export function toExpensePayload(values: ExpenseFormValues) {
  const amountCents = yuanToCents(values.amount) // 已通过校验，可安全换算。
  const isSubscription = values.kind === 'subscription'
  const isAccountRecharge = values.kind === 'account_recharge'
  let remaining = 0 // 非充值类型固定为 0。
  if (values.kind === 'recharge') {
    remaining =
      values.remaining === '' ? amountCents : yuanToCents(values.remaining)
  }
  return {
    kind: values.kind, // 支出类型。
    title: values.title, // 已去除首尾空白的名称。
    amount_cents: amountCents, // 整数分，后端账本不接受小数。
    occurred_at: subscriptionDay(values.occurred), // 付款日的上海零点。
    coverage_start: isSubscription ? subscriptionDay(values.coverageStart) : 0,
    coverage_end: isSubscription
      ? subscriptionDay(values.coverageEnd) + DAY
      : 0, // 排他边界：结束日次日零点。
    remaining_balance_cents: remaining, // 充值采购的剩余余额（分）。
    receivable_cents: isAccountRecharge ? yuanToCents(values.receivable) : 0, // 代充值的应收（分）。
    recharge_account: isAccountRecharge ? values.rechargeAccount : '',
    handler: isAccountRecharge ? values.handler : '',
    note: values.note, // 备注原样提交。
  }
}
