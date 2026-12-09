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
// 测试范围：财务总览第 3 章“支出台账”的分栏展示与登记表单。
// 保护的行为：
// - 三类支出分栏展示，各栏只出现本类需要的列（订阅有服务期，充值有剩余与已用）。
// - 只读用户看不到登记入口与行内余额更新。
// - 登记表单的每个日期框都有可见标题与说明；服务期颠倒、余额超过付款时按字段报错且不提交。
// - 提交时金额按字符串换成整数分，服务期结束日保存为次日零点。
// 测试数据均为虚构金额，不涉及真实账本。
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
// 日期框用 fireEvent.change 写入：jsdom 的 date 输入不支持逐字键入。
import { fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event' // 文本与点击使用真实事件序列。
import { afterEach, beforeEach, expect, test, vi } from 'vitest'

// 只替换统一 api 实例的 GET/POST；分栏、表格、登记表单和金额/日期换算都走真实实现。
import { api } from '@/lib/api'
import { useAuthStore } from '@/stores/auth-store' // 切换 Root 与普通财务身份。

import { ExpenseLedgerPanel } from '../components/expense-ledger-panel' // 直接挂载台账面板，不经过整页权限逻辑。

const DAY = 1793462400 // 上海 2026-11-01 00:00
const MONTH_END = DAY + 30 * 86400 // 上海 2026-12-01 00:00，即 11 月 30 日的排他边界。
// 各类支出共有的字段默认值，单条记录只覆盖与本类相关的字段。
const base = {
  note: '', // 没有备注。
  created_at: DAY,
  updated_at: DAY,
  coverage_start: 0, // 非订阅类型服务期为 0。
  coverage_end: 0,
  remaining_balance_cents: 0, // 非充值类型余额为 0。
  receivable_cents: 0, // 非代充值没有应收、账号和办理人。
  recharge_account: '',
  handler: '',
  balance_locked: false, // 默认没有余额消耗流水，编辑不受限。
}
// 虚构台账：一笔 30 天订阅、一笔用掉六成的充值采购、一笔代充值、一笔一次性支出。
const items = [
  {
    ...base,
    id: 1,
    kind: 'subscription', // 第一笔：订阅。
    title: 'Cloud server',
    amount_cents: 30000, // 300 元。
    occurred_at: DAY, // 付款日上海零点。
    coverage_start: DAY, // 服务开始日上海零点。
    coverage_end: MONTH_END, // 服务到 11 月 30 日（含）。
    note: 'INV-1', // 备注显示在名称下方。
  },
  {
    ...base,
    id: 2,
    kind: 'recharge', // 第二笔：充值采购。
    title: 'Model credits',
    amount_cents: 10000, // 100 元。
    occurred_at: DAY,
    remaining_balance_cents: 4000, // 还剩 40 元，已用 60%。
  },
  {
    ...base,
    id: 4,
    kind: 'account_recharge', // 第四笔：代充值，实付 120 元、应收 150 元，赚 30 元。
    title: 'ChatGPT Plus monthly', // 套餐名。
    amount_cents: 12000, // 实付 120 元。
    occurred_at: DAY,
    receivable_cents: 15000, // 应收 150 元。
    recharge_account: 'buyer@example.com', // 被充值账号。
    handler: 'Alice', // 办理人。
  },
  {
    ...base,
    id: 3,
    kind: 'other', // 第三笔：一次性支出。
    title: 'Domain',
    amount_cents: 5000,
    occurred_at: DAY + 86400, // 11 月 2 日付款。
  },
]

// 每个用例使用全新的查询缓存，GET 统一返回上面的虚构台账。
let client: QueryClient
beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  vi.spyOn(api, 'get').mockResolvedValue({
    data: {
      success: true,
      data: {
        start: DAY,
        end: MONTH_END,
        cash_cents: 45000, // 付出去的钱：汇总值由服务端给出。
        cost_cents: 41000, // 真正用掉的钱：同样来自服务端。
        items,
      },
    },
  })
})
// 清理缓存与网络替身，用例之间互不影响。
afterEach(() => {
  client.clear()
  vi.restoreAllMocks()
  useAuthStore.getState().auth.reset('complete') // 清掉 Root 登录态。
})

// 以 Root（超级管理员）身份登录，只有 Root 能看到修改与删除。
function loginAsRoot() {
  useAuthStore.getState().auth.setUser({ id: 1, username: 'root', role: 100 })
}

// 以给定写权限挂载台账面板，时段固定为 2026 年 11 月。
function mount(canWrite = true) {
  render(
    <QueryClientProvider client={client}>
      <ExpenseLedgerPanel start={DAY} end={MONTH_END} canWrite={canWrite} />
    </QueryClientProvider>
  )
}

// 打开登记弹窗并填写所有类型都需要的三项基本信息，返回弹窗容器供后续断言。
async function openFormWithBasics(title: string, amount: string) {
  await userEvent.click(
    await screen.findByRole('button', { name: 'Record an expense' })
  )
  const dialog = await screen.findByRole('dialog') // 登记弹窗以对话框角色出现。
  await userEvent.type(
    within(dialog).getByLabelText('What did we pay for?'),
    title
  )
  await userEvent.type(
    within(dialog).getByLabelText('How much did we pay? (CNY)'), // 金额框。
    amount
  )
  fireEvent.change(within(dialog).getByLabelText('Payment date'), {
    target: { value: '2026-11-01' }, // 付款日统一填 11 月 1 日。
  })
  return dialog
}

// 写入订阅服务期的开始与结束日（均为 YYYY-MM-DD，结束日包含当天）。
function fillCoverage(dialog: HTMLElement, start: string, end: string) {
  fireEvent.change(within(dialog).getByLabelText('Service starts on'), {
    target: { value: start }, // 开始日。
  })
  fireEvent.change(within(dialog).getByLabelText('Service ends on'), {
    target: { value: end }, // 结束日。
  })
}

test('订阅栏只列订阅并给出服务期、每日花费；切到充值栏显示剩余与已用而不显示服务期', async () => {
  mount()
  // 默认打开订阅栏：服务期以“开始 → 最后一天”展示，300 元 / 30 天 = 每天 10 元。
  const subscriptionRow = await screen.findByRole('row', {
    name: /Cloud server/,
  })
  expect(
    within(subscriptionRow).getByText('2026-11-01 → 2026-11-30')
  ).toBeInTheDocument()
  expect(within(subscriptionRow).getByText('30 days')).toBeInTheDocument() // 总天数含结束日当天。
  expect(within(subscriptionRow).getByText('CN¥10.00')).toBeInTheDocument() // 每天花费。
  // 其他类型的记录不会混进订阅栏。
  expect(screen.queryByText('Model credits')).not.toBeInTheDocument()

  // 切到充值采购栏：剩余 40 元，已用 60 元（60%），且没有服务期这一列。
  await userEvent.click(screen.getByRole('tab', { name: /Supplier top-up/ }))
  const rechargeRow = screen.getByRole('row', { name: /Model credits/ }) // 充值采购行。
  expect(within(rechargeRow).getByText('CN¥40.00')).toBeInTheDocument() // 剩余余额。
  expect(within(rechargeRow).getByText('CN¥60.00 (60%)')).toBeInTheDocument() // 已用金额与百分比。
  expect(
    screen.queryByRole('columnheader', { name: 'Service period' })
  ).not.toBeInTheDocument()
  expect(screen.queryByText('Cloud server')).not.toBeInTheDocument() // 订阅记录不会出现在充值栏。
})

test('没有写权限时不显示登记入口和行内余额更新', async () => {
  mount(false) // 以只读权限挂载。
  await screen.findByRole('row', { name: /Cloud server/ }) // 等台账加载完成再断言入口不存在。
  // 只读用户看不到登记按钮，而不是看到一个点不动的按钮。
  expect(
    screen.queryByRole('button', { name: 'Record an expense' })
  ).not.toBeInTheDocument()
  // 充值栏同样没有“更新余额”这一列。
  await userEvent.click(screen.getByRole('tab', { name: /Supplier top-up/ }))
  expect(
    screen.queryByRole('columnheader', { name: 'Update balance' })
  ).not.toBeInTheDocument()
})

test('登记订阅时每个日期框都有标题和说明，结束日早于开始日时在结束日报错且不提交', async () => {
  const post = vi.spyOn(api, 'post') // 记录是否发出保存请求。
  mount()
  const dialog = await openFormWithBasics('Cloud server', '300')
  // 三个日期框分别有可见标题与说明，不再只靠浏览器的空白日期占位。
  expect(
    within(dialog).getByLabelText('Payment date')
  ).toHaveAccessibleDescription('The day the money was paid out.')
  expect(
    within(dialog).getByLabelText('Service starts on')
  ).toHaveAccessibleDescription('The first day the service can be used.')
  // 操作：把结束日填得比开始日早，然后尝试保存。
  fillCoverage(dialog, '2026-11-10', '2026-11-01') // 结束日比开始日早九天。
  await userEvent.click(screen.getByRole('button', { name: 'Save expense' }))

  // 结果：错误挂在结束日上并标记为无效，不会发出保存请求。
  expect(
    await within(dialog).findByText(
      'The end date must not be earlier than the start date.'
    )
  ).toBeInTheDocument()
  expect(within(dialog).getByLabelText('Service ends on')).toHaveAttribute(
    'aria-invalid', // 出错的输入框标记为无效。
    'true'
  )
  expect(post).not.toHaveBeenCalled()
})

test('登记订阅提交时金额换成整数分、结束日按次日零点保存，并提示每天约多少钱', async () => {
  const post = vi
    .spyOn(api, 'post')
    .mockResolvedValue({ data: { success: true, data: items[0] } }) // 保存成功并返回一条合法记录。
  mount()
  // 带小数的金额用来确认换算走字符串拆分，300.5 元必须正好是 30050 分。
  const dialog = await openFormWithBasics('Cloud server', '300.5')
  fillCoverage(dialog, '2026-11-01', '2026-11-30') // 整个 11 月。
  // 填完服务期即时提示天数和每日花费，帮助用户发现填错月份。
  expect(
    within(dialog).getByText('30 days in total, about CN¥10.02 per day')
  ).toBeInTheDocument()
  await userEvent.click(screen.getByRole('button', { name: 'Save expense' }))

  // 结束日 11 月 30 日保存为 12 月 1 日零点（左闭右开），其余不适用字段为 0。
  await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(1)) // 只提交一次。
  expect(post).toHaveBeenCalledWith('/api/finance/expenses', {
    kind: 'subscription',
    title: 'Cloud server',
    amount_cents: 30050, // 300.5 元 → 30050 分，没有浮点误差。
    occurred_at: DAY,
    coverage_start: DAY,
    coverage_end: MONTH_END,
    remaining_balance_cents: 0, // 订阅没有余额。
    receivable_cents: 0, // 订阅不带代充值专属字段。
    recharge_account: '',
    handler: '',
    note: '',
  })
})

test('切换为充值采购后只要求剩余余额，余额超过付款金额时拒绝提交', async () => {
  const post = vi.spyOn(api, 'post')
  mount()
  const dialog = await openFormWithBasics('Model credits', '100')
  // 操作：选择“充值采购”卡片，服务期字段随之消失，出现剩余余额字段。
  await userEvent.click(
    within(dialog).getByRole('radio', { name: /Supplier top-up/ })
  )
  expect(
    within(dialog).queryByLabelText('Service starts on')
  ).not.toBeInTheDocument()
  // 剩余 120 元比付出的 100 元还多，多半是两个框填反了。
  await userEvent.type(
    within(dialog).getByLabelText('How much is left right now? (CNY)'),
    '120' // 剩余比付款还多。
  )
  await userEvent.click(screen.getByRole('button', { name: 'Save expense' }))

  // 结果：在余额字段下给出原因，不发出保存请求。
  expect(
    await within(dialog).findByText(
      'The remaining balance cannot be more than the amount paid'
    )
  ).toBeInTheDocument()
  expect(post).not.toHaveBeenCalled()
})

test('代充值栏列出被充值账号、实付、应收、这单赚了多少和办理人', async () => {
  mount()
  await screen.findByRole('row', { name: /Cloud server/ }) // 等台账加载完再断言。
  // 操作：切到代充值栏。
  await userEvent.click(screen.getByRole('tab', { name: /Account top-up/ })) // 代充值分栏。
  const row = screen.getByRole('row', { name: /ChatGPT Plus monthly/ }) // 按套餐名定位这一行。
  // 结果：账号、实付、应收、差额（150 − 120 = +30）和办理人都在同一行。
  expect(within(row).getByText('buyer@example.com')).toBeInTheDocument()
  expect(within(row).getByText('CN¥120.00')).toBeInTheDocument()
  expect(within(row).getByText('CN¥150.00')).toBeInTheDocument()
  expect(within(row).getByText('+CN¥30.00')).toBeInTheDocument()
  expect(within(row).getByText('Alice')).toBeInTheDocument()
})

test('登记代充值时询问套餐名、实付、应收、被充值账号与办理人，并按分提交', async () => {
  const post = vi
    .spyOn(api, 'post')
    .mockResolvedValue({ data: { success: true, data: items[2] } }) // 返回一条合法的代充值记录。
  mount()
  await userEvent.click(
    await screen.findByRole('button', { name: 'Record an expense' })
  )
  const dialog = await screen.findByRole('dialog') // 编辑弹窗。
  // 操作：先选代充值卡片，名称和金额的标题随之改成“套餐名”和“实付”。
  await userEvent.click(
    within(dialog).getByRole('radio', { name: /Account top-up/ })
  )
  await userEvent.type(
    within(dialog).getByLabelText('Package name'),
    'ChatGPT Plus monthly'
  )
  await userEvent.type(
    within(dialog).getByLabelText('Actually paid (CNY)'),
    '120'
  )
  fireEvent.change(within(dialog).getByLabelText('Payment date'), {
    target: { value: '2026-11-01' },
  })
  // 先不填账号和办理人直接保存：两个框分别提示必填，不发请求。
  await userEvent.type(
    within(dialog).getByLabelText('Due from customer (CNY)'),
    '150'
  )
  await userEvent.click(screen.getByRole('button', { name: 'Save expense' }))
  expect(await within(dialog).findAllByText('Required')).toHaveLength(2)
  expect(post).not.toHaveBeenCalled()

  // 补齐账号和办理人后再保存。
  await userEvent.type(
    within(dialog).getByLabelText('Recharged account'),
    'buyer@example.com'
  )
  await userEvent.type(within(dialog).getByLabelText('Handled by'), 'Alice')
  await userEvent.click(screen.getByRole('button', { name: 'Save expense' }))

  // 结果：实付与应收都换成整数分，服务期和余额为 0。
  await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(1))
  expect(post).toHaveBeenCalledWith('/api/finance/expenses', {
    kind: 'account_recharge', // 代充值类型。
    title: 'ChatGPT Plus monthly',
    amount_cents: 12000, // 实付 120 元 → 12000 分。
    occurred_at: DAY,
    coverage_start: 0, // 代充值没有服务期。
    coverage_end: 0,
    remaining_balance_cents: 0,
    receivable_cents: 15000, // 应收 150 元 → 15000 分。
    recharge_account: 'buyer@example.com', // 去掉首尾空白后的账号。
    handler: 'Alice', // 办理人原样提交。
    note: '',
  })
})

test('只有 Root 能看到每行的修改与删除，普通财务账号看不到', async () => {
  // 未登录 Root：有登记写权限也没有操作列。
  mount()
  await screen.findByRole('row', { name: /Cloud server/ })
  expect(
    screen.queryByRole('button', { name: /Edit expense/ }) // 没有任何一行出现修改按钮。
  ).not.toBeInTheDocument()
})

test('Root 修改订阅：弹窗回显原值，保存时按修改接口提交新的名称', async () => {
  loginAsRoot() // 以 Root 身份进入。
  const put = vi
    .spyOn(api, 'put') // 拦截修改请求。
    .mockResolvedValue({ data: { success: true, data: items[0] } }) // 修改成功。
  mount()
  await userEvent.click(
    await screen.findByRole('button', { name: 'Edit expense Cloud server' }) // 按支出名称定位行内修改按钮。
  )
  const dialog = await screen.findByRole('dialog')
  // 回显：金额转回元，服务期结束日显示为最后一天（11 月 30 日）。
  expect(
    within(dialog).getByLabelText('How much did we pay? (CNY)')
  ).toHaveValue('300.00') // 30000 分回显为 300.00 元。
  expect(within(dialog).getByLabelText('Service ends on')).toHaveValue(
    '2026-11-30' // 排他边界减一秒后的最后一天。
  )
  const title = within(dialog).getByLabelText('What did we pay for?') // 名称框。
  await userEvent.clear(title) // 清空原名称。
  await userEvent.type(title, 'Cloud server (renamed)')
  await userEvent.click(screen.getByRole('button', { name: 'Save changes' })) // 编辑模式的保存按钮。

  await vi.waitFor(() => expect(put).toHaveBeenCalledTimes(1)) // 只提交一次。
  expect(put).toHaveBeenCalledWith(
    '/api/finance/expenses/1', // 按原记录编号修改。
    expect.objectContaining({
      kind: 'subscription', // 类型不变。
      title: 'Cloud server (renamed)', // 只改了名称。
      amount_cents: 30000, // 其余字段原样提交。
      coverage_end: MONTH_END, // 服务期原样提交。
      note: 'INV-1', // 备注原样提交。
    })
  )
})

test('Root 删除前需二次确认，确认后调用删除接口', async () => {
  loginAsRoot()
  const remove = vi
    .spyOn(api, 'delete') // 拦截删除请求。
    .mockResolvedValue({ data: { success: true } }) // 删除成功。
  mount()
  await userEvent.click(
    await screen.findByRole('button', { name: 'Actions Cloud server' }) // 打开该行的更多操作菜单。
  )
  await userEvent.click(await screen.findByRole('menuitem', { name: 'Delete' })) // 选择删除。
  // 确认框写明名称和金额，并提醒余额变化记录会一起删除。
  const confirm = await screen.findByRole('alertdialog') // 危险操作确认框。
  expect(
    within(confirm).getByText(/Cloud server \(CN¥300\.00\)/) // 确认文案含名称与金额。
  ).toBeInTheDocument()
  expect(remove).not.toHaveBeenCalled() // 打开确认框本身不删除。
  await userEvent.click(within(confirm).getByRole('button', { name: 'Delete' })) // 确认删除。
  await vi.waitFor(() =>
    expect(remove).toHaveBeenCalledWith('/api/finance/expenses/1')
  )
})

test('已登记余额消耗的充值采购：Root 编辑时金额与余额只读并说明原因', async () => {
  loginAsRoot()
  // 准备：把充值采购标记为已有余额消耗流水。
  vi.spyOn(api, 'get').mockResolvedValue({
    data: {
      success: true,
      data: {
        start: DAY,
        end: MONTH_END,
        cash_cents: 0, // 汇总与本用例无关。
        cost_cents: 0,
        items: [{ ...items[1], balance_locked: true }], // 只有一笔已锁定的充值采购。
      },
    },
  })
  mount()
  await userEvent.click(
    await screen.findByRole('tab', { name: /Supplier top-up/ })
  )
  await userEvent.click(
    screen.getByRole('button', { name: 'Edit expense Model credits' })
  )
  const dialog = await screen.findByRole('dialog')
  // 结果：金额和剩余余额只读、类型不能切换，名称仍可修改。
  expect(within(dialog).getByRole('note')).toHaveTextContent(
    /cannot be changed/
  )
  expect(
    within(dialog).getByLabelText('How much did we pay? (CNY)')
  ).toHaveAttribute('readonly')
  expect(
    within(dialog).getByLabelText('How much is left right now? (CNY)')
  ).toHaveAttribute('readonly')
  // Base UI 单选项以 aria-disabled 暴露禁用状态，读屏同样会播报“不可用”。
  expect(
    within(dialog).getByRole('radio', { name: /Subscription/ })
  ).toHaveAttribute('aria-disabled', 'true')
  expect(
    within(dialog).getByLabelText('What did we pay for?')
  ).not.toHaveAttribute('readonly')
})
