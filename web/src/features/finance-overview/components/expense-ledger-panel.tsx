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
// 支出台账面板（财务总览第 3 章“钱花到哪里去了”）。
//
// 页面结构：
// 1. 两张对照卡片：“付出去的钱”（现金视图）与“真正用掉的钱”（成本视图）。
// 2. 分栏标签：订阅 / 充值采购 / 其他，每个标签带条数。
// 3. 一句话说明当前分栏怎么算钱。
// 4. 当前分栏的表格，列由 expense-ledger-columns.tsx 按类型生成。
// 5. 有写权限时，标题右侧提供“登记一笔支出”，充值行内提供“更新余额”。
//
// 状态归属：当前分栏、弹窗开关、各行余额草稿都是本面板的本地状态；
// 现金和成本两个汇总数字只来自接口，不在浏览器根据明细重新计算，避免与服务端口径不一致。
// 权限：读取复用财务读取权限，写入复用财务写权限；前端隐藏入口只是体验，服务端仍会逐请求校验。
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query' // 台账读取用 query，余额更新用 mutation。
// 钞票表示“付出去”，天平表示“按实际用量称出来的成本”。
import { Banknote, Plus, Scale } from 'lucide-react'
import { useState } from 'react' // 分栏、弹窗、余额草稿都是面板本地状态。
import { useTranslation } from 'react-i18next' // 所有可见文字经 t() 渲染，支持七种语言。

// 表格、加载与错误状态均复用项目公共组件，保持与财务总览其他面板一致。
import { ConfirmDialog } from '@/components/confirm-dialog' // 删除前的二次确认，复用通用危险操作弹窗。
import { StaticDataTable } from '@/components/data-table'
import { ErrorState } from '@/components/error-state'
import { LoadingState } from '@/components/loading-state'
import { Button } from '@/components/ui/button' // 标题右侧的登记入口。
import { IconBadge } from '@/components/ui/icon-badge' // 分栏说明前的类型图标。
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs' // 四类支出的分栏切换。
import { PanelWrapper } from '@/features/dashboard/components/ui/panel-wrapper' // 与财务总览其他面板共用同一外框。
import { toIntlLocale } from '@/i18n/languages' // 金额与条数按界面语言格式化。
import { formatNumber } from '@/lib/format' // 分栏标签上的条数。
import { handleServerError } from '@/lib/handle-server-error'
import { ROLE } from '@/lib/roles' // Root 角色值。
import { useAuthStore } from '@/stores/auth-store' // 读取当前登录者角色。 // 余额更新失败时保留服务端给出的原因。

import {
  consumeFinanceExpenseBalance,
  deleteFinanceExpense,
  downloadFinanceExpensePaymentImage,
  getFinanceExpenses,
  type FinanceExpense,
} from '../api' // 接口函数在边界完成 zod 解析。
import { EXPENSE_KINDS, formatCNY } from '../constants' // 分栏顺序、文案与图标的唯一来源。
import { ExpenseFormDialog } from './expense-form-dialog' // 登记一笔支出的弹窗。
import { expenseColumns } from './expense-ledger-columns' // 按类型生成表格列。
import { MoneyTile } from './money-tile' // 与第 1、4 章共用的金额卡片。

type Kind = FinanceExpense['kind'] // 订阅 / 充值采购 / 其他。

// 支出台账：顶部两张卡片分别回答“付出去多少钱”和“实际用掉多少钱”，
// 下方按订阅 / 充值采购 / 代充值 / 其他四栏分开列出，每栏只显示这类支出真正需要的列，
// 不再把所有类型塞进同一张表导致大片“—”。现金与成本数字都以服务端汇总为准，组件内不互相推导。
// 输入：start/end 为财务总览当前时段（左闭右开 Unix 秒）；canWrite 决定是否显示登记与更新入口。
export function ExpenseLedgerPanel(props: {
  start: number // 查询时段开始（含），上海零点 Unix 秒。
  end: number // 查询时段结束（不含）。
  canWrite: boolean // 是否具备财务写权限。
}) {
  const { t, i18n } = useTranslation()
  const locale = toIntlLocale(i18n.resolvedLanguage || i18n.language) // 每次渲染按当前语言计算，切换语言后立即生效。
  const client = useQueryClient() // 余额更新后用于刷新台账。
  // 默认打开“订阅”栏：它是最常见、也最需要看服务期的一类。
  const [kind, setKind] = useState<Kind>('subscription')
  const [dialogOpen, setDialogOpen] = useState(false) // 登记弹窗默认关闭。
  // 只有 Root 可以修改和删除已登记的支出，与号池周期的人工配置同一权限边界。
  const canManage = useAuthStore(
    (state) => state.auth.user?.role === ROLE.SUPER_ADMIN
  )
  // 正在编辑 / 待确认删除的记录；null 表示没有打开对应弹窗。
  const [editing, setEditing] = useState<FinanceExpense | null>(null)
  const [deleting, setDeleting] = useState<FinanceExpense | null>(null)
  // 确认框开关与目标分开保存：关闭动画期间仍显示原名称和金额，不会闪出空白文案。
  const [deleteOpen, setDeleteOpen] = useState(false)
  // 每条充值采购独立保存输入中的余额，更新一条不会清掉另一条的草稿。
  const [balanceDrafts, setBalanceDrafts] = useState<Record<number, string>>({})
  // 汇总沿用财务总览的同一日期窗口；请求失败必须可见并可重试，不能当成“没有支出”。
  const query = useQuery({
    queryKey: ['finance-expenses', props.start, props.end], // 时段变化即视为不同查询，旧结果不会串到新时段。
    queryFn: () => getFinanceExpenses(props.start, props.end), // 接口返回汇总与明细。
  })
  // 余额减少的差额和发生时间由服务端记录，客户端只提交新的剩余余额。
  const consume = useMutation({
    mutationFn: (input: { id: number; remaining: number }) =>
      consumeFinanceExpenseBalance(
        input.id,
        input.remaining,
        Math.floor(Date.now() / 1000) // 消耗时间记为点击更新的这一刻。
      ),
    onSuccess: (_data, input) => {
      // 只清掉刚保存成功那一行的草稿，其他行正在输入的数字保持不变。
      setBalanceDrafts((current) => {
        const next = { ...current }
        delete next[input.id]
        return next
      })
      // 重新取回汇总，让“真正用掉的钱”立刻反映这次消耗。
      void client.invalidateQueries({ queryKey: ['finance-expenses'] })
    },
    onError: (error) => handleServerError(error, t('Failed to save expense')),
  })
  // 删除成功后关闭确认框并刷新台账；失败时保留确认框并显示原因，便于重试。
  const remove = useMutation({
    mutationFn: (id: number) => deleteFinanceExpense(id),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: ['finance-expenses'] })
      setDeleteOpen(false)
    },
    onError: (error) =>
      handleServerError(error, t('Delete failed. Please retry.')),
  })

  // 下载由用户主动触发，认证、失败提示和忙碌状态跟随现有请求模式。
  const downloadPaymentImage = useMutation({
    mutationFn: downloadFinanceExpensePaymentImage, // 通过支出编号读取，下载不刷新金额汇总。
    onError: (error) =>
      handleServerError(error, t('Failed to download payment image')),
  })
  const items = query.data?.items ?? [] // 加载中按空列表处理，分栏条数显示 0。
  // 列定义集中在 expense-ledger-columns，这里只提供运行时上下文。
  const columnsByKind = expenseColumns({
    t,
    locale,
    nowSec: Math.floor(Date.now() / 1000), // 订阅进度条的“今天”。
    canWrite: props.canWrite, // 决定是否生成“更新余额”列。
    balanceDrafts,
    onDraftChange: (id, value) =>
      setBalanceDrafts((current) => ({ ...current, [id]: value })),
    onUpdateBalance: (id, remaining) => consume.mutate({ id, remaining }),
    onDownloadPaymentImage: downloadPaymentImage.mutate,
    downloadingPaymentImage: downloadPaymentImage.isPending, // 避免连续点击造成重复下载。
    updating: consume.isPending, // 保存中禁用所有行的更新按钮。
    canManage,
    onEdit: setEditing,
    onDelete: (item) => {
      remove.reset() // 清掉上一次删除失败的提示。
      setDeleting(item)
      setDeleteOpen(true)
    },
  })
  // 未知类型不会出现（接口在边界用 zod 枚举校验），这里退回第一项只是为了类型收窄。
  const activeKind =
    EXPENSE_KINDS.find((option) => option.value === kind) ?? EXPENSE_KINDS[0]
  const ActiveIcon = activeKind.icon // 组件变量需大写开头才能作为 JSX 标签。

  return (
    <PanelWrapper
      title={t('Expense ledger')} // 面板标题沿用原有翻译键。
      description={t('Every payment we made, sorted by kind.')} // 一句话说明这块面板放的是什么。
      headerActions={
        // 登记入口放在标题右侧，没有写权限时整个按钮不出现，而不是显示为禁用。
        props.canWrite ? (
          <Button size='sm' onClick={() => setDialogOpen(true)}>
            <Plus data-icon='inline-start' />
            {t('Record an expense')}
          </Button>
        ) : undefined
      }
    >
      {query.isLoading && <LoadingState />}
      {query.isError && <ErrorState onRetry={() => void query.refetch()} />}
      {query.data && !query.isError && (
        <div className='space-y-4'>
          {/* 现金看“钱什么时候离开账户”，成本看“钱什么时候真正被用掉”，两张卡片并排对照。 */}
          <div className='grid gap-3 sm:grid-cols-2'>
            <MoneyTile
              label={t('Paid out')} // 现金视图：钱什么时候离开账户。
              value={formatCNY(query.data.cash_cents, locale)} // 付款日落在本时段的支出合计。
              hint={t('Money that left our account in this period.')} // 说明只按付款日统计。
              icon={Banknote} // 钞票图标表示付出去的现金。
              tone='destructive' // 出账用红色，与第 1 章的退款同色。
            />
            <MoneyTile
              label={t('Actually used')} // 成本视图：钱什么时候真正被用掉。
              value={formatCNY(query.data.cost_cents, locale)} // 订阅按天摊销 + 充值实际消耗 + 其他支出。
              hint={t(
                'Subscriptions count only the days inside this period; top-ups count only what was spent.'
              )}
              icon={Scale} // 天平表示按实际用量称出来的成本。
              tone='warning' // 与现金卡区分，提示这是另一种口径。
            />
          </div>

          {/* 分栏标签带条数，切换前就知道哪一类有记录。 */}
          <Tabs value={kind} onValueChange={(value) => setKind(value as Kind)}>
            <TabsList aria-label={t('Expense type')}>
              {EXPENSE_KINDS.map((option) => (
                <TabsTrigger
                  key={option.value} // 类型值唯一。
                  value={option.value} // 与后端枚举一致。
                  className='gap-1.5 px-3 text-xs' // 名称与条数之间留出间距。
                >
                  {t(option.labelKey)}
                  <span className='bg-muted text-muted-foreground rounded-full px-1.5 text-[11px] tabular-nums'>
                    {formatNumber(
                      items.filter((item) => item.kind === option.value).length,
                      locale
                    )}
                  </span>
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>

          {/* 每栏顶部一句话解释这类支出怎么算，读者不需要懂财务术语。 */}
          <div className='bg-muted/40 flex items-start gap-2.5 rounded-xl px-3 py-2.5'>
            <IconBadge tone={activeKind.tone} size='sm'>
              <ActiveIcon />
            </IconBadge>
            <p className='text-foreground/80 text-sm'>
              {t(activeKind.descriptionKey)}
            </p>
          </div>

          {/* 接口已按付款时间倒序返回，表格保持原顺序，最新的一笔在最上面。 */}
          <StaticDataTable<FinanceExpense>
            data={items.filter((item) => item.kind === kind)} // 只显示当前分栏的记录。
            getRowKey={(item) => item.id} // 以支出编号作为行键，余额草稿也按编号保存。
            columns={columnsByKind[kind]} // 每类支出使用自己的列。
            emptyContent={t('Nothing recorded in this category yet')} // 空分栏给出明确说明。
          />
        </div>
      )}
      {/* 以当前分栏为 key：切换分栏后再打开弹窗，会预选对应类型并得到一份全新的草稿。 */}
      {props.canWrite && (
        <ExpenseFormDialog
          key={kind}
          open={dialogOpen} // 由标题右侧按钮打开。
          defaultKind={kind} // 预选当前分栏的类型。
          onOpenChange={setDialogOpen} // 取消、保存成功或按 Esc 时关闭。
        />
      )}
      {/* Root 编辑：条件挂载，每次打开都以所选记录的最新值初始化表单。 */}
      {editing && (
        <ExpenseFormDialog
          key={editing.id}
          open
          defaultKind={editing.kind}
          expense={editing}
          onOpenChange={(open) => {
            if (!open) setEditing(null)
          }}
        />
      )}
      {/* 删除不可恢复：确认文案写明名称、金额，以及余额消耗记录会一并删除。 */}
      <ConfirmDialog
        open={deleteOpen}
        onOpenChange={(open) => {
          if (!open && !remove.isPending) setDeleteOpen(false)
        }}
        title={t('Delete expense')}
        desc={t(
          'Delete {{title}} ({{amount}})? Its balance update records will be deleted too. This cannot be undone.',
          {
            title: deleting?.title,
            amount: deleting ? formatCNY(deleting.amount_cents, locale) : '',
          }
        )}
        destructive
        confirmText={t('Delete')}
        isLoading={remove.isPending}
        handleConfirm={() => {
          if (deleting) remove.mutate(deleting.id)
        }}
      >
        {remove.isError && (
          <p role='alert' className='text-destructive text-sm'>
            {t('Delete failed. Please retry.')}
          </p>
        )}
      </ConfirmDialog>
    </PanelWrapper>
  )
}
