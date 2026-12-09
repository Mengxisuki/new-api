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
// 财务总览的两组“结论数字”。
//
// MoneyInSummary（第 1 章）：把实收、退款、净收入排成“收到 − 退回 = 净赚”的算式。
// 旧版七张同样大小的卡片平铺，读者分不清哪些数字属于所选时段、哪些是当前快照，
// 也看不出它们之间的加减关系；拆成算式后，结论数字高亮，关系一目了然。
//
// MoneyHeldSummary（第 4 章）：挂帐待收、未兑换码、钱包余额、消耗额度四张卡片，
// 统一放在“还没到手的钱”下面，避免与第 1 章的收入数字混在一起被误加。
//
// 两组卡片的名称、数值和说明文案沿用原有翻译键，保持各语言用词不变。
// 图标按“钱的流向”挑选：进账箭头朝里、退款箭头朝外，存钱罐表示最终留下的钱。
import {
  ArrowDownLeft, // 实收：钱流进来。
  ArrowUpRight, // 退款：钱流出去。
  Flame, // 消耗额度。
  HandCoins, // 挂帐待收：别人欠我们的钱。
  PiggyBank, // 净收入：最终留下的钱。
  Ticket, // 未兑换的售出码。
  Wallet, // 钱包余额。
} from 'lucide-react'
import { useTranslation } from 'react-i18next' // 卡片名称与说明沿用原有翻译键。

// 界面语言码需经 toIntlLocale 转成合法的 Intl 语言标签后再格式化金额。
import { toIntlLocale } from '@/i18n/languages'
// 钱包余额和消耗是平台额度而非人民币，沿用站点额度格式与单位。
import { formatQuota } from '@/lib/format'

import type { FinanceOverview } from '../api' // 总览接口经 zod 解析后的数据。
import { formatCNY } from '../constants' // 人民币金额统一格式化。
import { MoneyTile } from './money-tile' // 所有结论数字共用同一种卡片。

// 两张卡片之间的运算符号：把“收到 − 退回 = 净收入”画成一道算式，
// 一眼就能看出三个数字的关系。符号只是视觉提示，对读屏隐藏，含义由卡片解释文字承担。
function Operator(props: { symbol: string }) {
  // symbol 只会是“−”或“=”。
  return (
    <div
      aria-hidden='true'
      // 窄屏时卡片纵向堆叠，符号单独占一行居中；宽屏时夹在两张卡片之间。
      className='text-muted-foreground flex items-center justify-center text-2xl font-light lg:px-1'
    >
      {/* 圆形底色让“−”“=”在空白里足够醒目，又不会被误认为可点击按钮。 */}
      <span className='bg-muted flex size-9 items-center justify-center rounded-full'>
        {props.symbol}
      </span>
    </div>
  )
}

// 第 1 章：所选时段的钱。三个数字都属于所选时段，排成算式，结论“净收入”高亮。
// 金额全部来自服务端汇总，组件只格式化不做加减，避免前后端口径不一致。
export function MoneyInSummary(props: { data: FinanceOverview }) {
  const { t, i18n } = useTranslation()
  // 在渲染时计算语言，切换界面语言后金额格式随之更新。
  const locale = toIntlLocale(i18n.resolvedLanguage || i18n.language)
  const data = props.data // 下方多处读取，取个短名。
  return (
    // 五列网格：卡片、符号、卡片、符号、卡片；符号列只占自身宽度。
    <div className='grid gap-2 lg:grid-cols-[1fr_auto_1fr_auto_1fr]'>
      <MoneyTile
        label={t('Cash received')}
        value={formatCNY(data.received_cents, locale)} // 所选时段所有业务线的人民币实收。
        hint={t('Includes invoice surcharges of {{amount}}.', {
          amount: formatCNY(data.invoice_fee_cents, locale),
        })}
        icon={ArrowDownLeft}
        tone='success' // 进账用绿色。
      />
      <Operator symbol='−' />
      <MoneyTile
        label={t('Refunds')}
        value={formatCNY(data.refund_cents, locale)} // 只含平台内登记的退款。
        hint={t(
          'Refunds recorded on the platform. Refunds issued directly in the payment provider console are not included.'
        )}
        icon={ArrowUpRight}
        tone='destructive' // 退出去的钱用红色。
      />
      <Operator symbol='=' />
      <MoneyTile
        label={t('Net revenue')}
        value={formatCNY(data.net_cents, locale)} // 服务端算好的实收减退款，前端不再自行相减。
        hint={t('Cash received minus refunds in the selected period.')}
        icon={PiggyBank}
        tone='primary'
        highlight // 算式的结果，是这一章最想让读者记住的数字。
      />
    </div>
  )
}

// 第 4 章：还没到手的钱。挂帐、未兑换码和钱包余额都是“当前快照”，不随时段变化；
// 消耗额度属于所选时段。四者都不是现金收入，解释文字里逐一说明，避免被误加进收入。
export function MoneyHeldSummary(props: { data: FinanceOverview }) {
  const { t, i18n } = useTranslation()
  const locale = toIntlLocale(i18n.resolvedLanguage || i18n.language)
  const data = props.data
  return (
    // 手机一列、平板两列、宽屏四列，四个数字始终同样大小，不暗示谁更重要。
    <div className='grid gap-3 sm:grid-cols-2 xl:grid-cols-4'>
      <MoneyTile
        label={t('Outstanding on-account')}
        value={formatCNY(data.credit.outstanding_cents, locale)} // 当前未结清挂帐余额快照。
        hint={t(
          'Current balance across {{count}} unsettled entries. Not counted as revenue until settled.',
          { count: data.credit.outstanding_count }
        )}
        icon={HandCoins}
        tone='warning' // 别人欠的钱需要跟进，用提醒色。
      />
      <MoneyTile
        label={t('Unredeemed sold codes')}
        value={formatCNY(data.redemption.unredeemed_sale_cents, locale)} // 已售未兑换码的登记售价，不是现金。
        hint={t(
          'Current registered value of {{count}} sold codes awaiting redemption. Gifted: {{gifted}}, unclassified: {{unknown}}. Not cash received.',
          {
            count: data.redemption.unredeemed_sale_count,
            gifted: data.redemption.unredeemed_gift_count,
            unknown: data.redemption.unredeemed_unknown_count,
          }
        )}
        icon={Ticket}
        tone='chart-4' // 与兑换码业务线在图表中的紫色呼应。
      />
      <MoneyTile
        label={t('Wallet balance held')}
        value={formatQuota(data.wallet_balance_quota)} // 平台额度单位，不能与人民币相加。
        hint={t(
          'Current wallet quota, including bonuses and manual adjustments. Not a cash balance.'
        )}
        icon={Wallet}
        tone='info' // 中性信息色：这是存量，不是要处理的问题。
      />
      {/* 看板统计关闭时没有消耗记录，显示“不可用”而不是 0，避免误读为没人使用。 */}
      <MoneyTile
        label={t('Quota consumed')}
        value={
          data.consumption_available
            ? formatQuota(data.consumed_quota)
            : t('Not available')
        }
        hint={
          data.consumption_available
            ? t('Usage billed in the selected period.')
            : t(
                'Usage statistics are turned off, so consumption is not recorded.'
              )
        }
        icon={Flame}
        tone='chart-2' // 火焰表示“被烧掉的额度”，与余额区分。
      />
    </div>
  )
}
