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
// 控制台概览的“运行时间”面板。
//
// 数据来源变化：旧版读取外部 Uptime Kuma 状态页（/api/uptime/status），需要另行部署监控服务；
// 现在读取 /api/perf-metrics/groups，即模型性能指标按分组的汇总，
// 其中既有真实用户流量，也有“模型性能指标”设置里的定时轮测，因此冷门模型也有数据。
//
// 读法：每个分组一行标题，右侧是组内各模型成功率的等权平均和平均延迟；
// 下面逐个列出模型，按成功率从低到高排列，需要关注的模型排在最上面。
// 显示开关仍沿用系统设置中原 Uptime Kuma 的启用项（status.uptime_kuma_enabled）。
// 使用 React Query 管理加载、刷新与失败重试，替代旧版手写的 useEffect 请求。
import { useQuery } from '@tanstack/react-query'
import { Activity, RotateCw } from 'lucide-react' // 标题图标沿用旧版运行时间面板，刷新图标表示手动刷新。
import { useTranslation } from 'react-i18next' // 所有可见文字经 t() 渲染。

// 失败时在面板内显示可重试的错误，不再把接口异常静默当成“没有监控”。
import { ErrorState } from '@/components/error-state'
import { Button } from '@/components/ui/button' // 标题栏的刷新按钮。
import { IconBadge } from '@/components/ui/icon-badge' // 标题图标底色与概览其他面板一致。
import { ScrollArea } from '@/components/ui/scroll-area' // 分组多时在固定高度内滚动。
// 数据与模型广场、性能指标设置页同源，统一由 performance-metrics 模块访问接口。
import { getPerfMetricsGroups } from '@/features/performance-metrics/api'
// 成功率分级配色与格式化只在 performance-metrics 维护一份，本面板直接复用。
import {
  formatLatency, // 毫秒延迟格式化为 ms / s。
  formatUptimePct, // 成功率保留两位小数。
  getSuccessRateDotClass, // 圆点颜色。
  getSuccessRateTextClass, // 百分比文字颜色。
} from '@/features/performance-metrics/lib/format'
import type { PerfGroupHealth } from '@/features/performance-metrics/types' // 分组结果的接口类型。
import { requireServerSuccess } from '@/lib/server-error-message' // 把 success: false 转成查询失败，而不是当成空数据。
import { cn } from '@/lib/utils' // 合并成功率配色与基础样式。

import { PanelWrapper } from '../ui/panel-wrapper' // 概览面板统一外框，负责加载与空状态。

// 与旧版 Uptime Kuma 的 24 小时口径保持一致，管理员看到的时间范围不变。
const UPTIME_WINDOW_HOURS = 24

// 状态圆点与百分比共用成功率分级，颜色规则只在 performance-metrics 维护一份。
function RateDot(props: { rate: number }) {
  return (
    // 圆点只是辅助色标，百分比文字才是信息本体，因此对读屏隐藏。
    <span
      className={cn(
        'inline-block size-2 shrink-0 rounded-full',
        getSuccessRateDotClass(props.rate)
      )}
      aria-hidden='true' // 装饰性色点。
    />
  )
}

// 单个分组：标题行给出组内模型的平均成功率和平均延迟，下方逐个列出模型。
// 输入是服务端汇总好的分组结果：组内平均与模型列表的排序都已在后端完成，这里只负责展示。
function GroupSection(props: { group: PerfGroupHealth }) {
  const { t } = useTranslation()
  const group = props.group // 下方多处读取，取个短名。
  return (
    // 每个分组是一个 section，最后一组不画底部分隔线。
    <section className='border-border/60 border-b last:border-b-0'>
      {/* 分组标题行：浅底色与下面的模型行区分，左侧组名与模型数，右侧延迟与平均成功率。 */}
      <div className='bg-muted/30 border-border/60 flex items-center justify-between gap-2 border-b px-3 py-2 sm:px-5'>
        <div className='flex min-w-0 items-center gap-2'>
          <RateDot rate={group.success_rate} />
          {/* 组名使用正文色，长组名截断而不是把右侧数字挤走。 */}
          <h4 className='text-foreground truncate text-sm font-semibold'>
            {group.group}
          </h4>
          {/* 模型数提示平均值的样本量，样本少时读者会更谨慎。 */}
          <span className='text-muted-foreground shrink-0 text-xs'>
            {t('{{count}} models', { count: group.models.length })}
          </span>
        </div>
        <div className='flex shrink-0 items-baseline gap-2 tabular-nums'>
          <span className='text-muted-foreground font-mono text-xs'>
            {formatLatency(group.avg_latency_ms)}
          </span>
          <span
            className={cn(
              'font-mono text-sm font-semibold',
              getSuccessRateTextClass(group.success_rate)
            )}
            title={t('Average success rate of models in this group')} // 悬停说明这是组内各模型的等权平均。
          >
            {formatUptimePct(group.success_rate)}
          </span>
        </div>
      </div>
      {/* 模型按成功率从低到高排列，最需要关注的模型排在最上面。 */}
      <ul>
        {group.models.map((model) => (
          <li
            key={model.model_name} // 同一分组内模型名唯一。
            className='hover:bg-muted/40 flex items-center justify-between gap-2 px-3 py-2 transition-colors sm:px-5'
          >
            <div className='flex min-w-0 items-center gap-2.5'>
              <RateDot rate={model.success_rate} />
              {/* 模型名使用等宽字体，便于逐字核对版本号。 */}
              <span className='text-foreground truncate font-mono text-xs'>
                {model.model_name}
              </span>
            </div>
            <div className='flex shrink-0 items-baseline gap-2 tabular-nums'>
              <span className='text-muted-foreground font-mono text-xs'>
                {formatLatency(model.avg_latency_ms)}
              </span>
              <span
                className={cn(
                  // 固定宽度让各行百分比右对齐，上下比较更直观。
                  'w-16 text-right font-mono text-xs font-semibold',
                  getSuccessRateTextClass(model.success_rate)
                )}
              >
                {formatUptimePct(model.success_rate)}
              </span>
            </div>
          </li>
        ))}
      </ul>
    </section>
  )
}

// 运行时间面板：按分组展示模型性能指标（真实流量与定时轮测共同写入）的组内平均，
// 替代原先依赖外部 Uptime Kuma 的监控分组，不再需要另行部署监控服务。
export function UptimePanel() {
  const { t } = useTranslation()
  const query = useQuery({
    queryKey: ['perf-metrics-groups', UPTIME_WINDOW_HOURS], // 按时间窗口区分缓存。
    queryFn: async () =>
      requireServerSuccess(await getPerfMetricsGroups(UPTIME_WINDOW_HOURS)), // 业务失败抛错进入错误分支。
    staleTime: 60 * 1000, // 一分钟内重复进入概览不重复请求，与性能健康面板一致。
    retry: false, // 失败立即展示重试按钮，由用户决定是否再试。
    // 失败在面板内显示并提供重试，不再额外弹出全局提示。
    meta: { errorToast: false },
  })
  // 请求未完成或失败时视为空数组，具体状态由 loading / empty / error 分支分别呈现。
  const groups = query.data?.data.groups ?? []

  return (
    <PanelWrapper
      title={
        <span className='flex items-center gap-2'>
          <IconBadge tone='success' size='sm'>
            <Activity />
          </IconBadge>
          {t('Uptime')}
        </span>
      }
      description={t(
        'Average model success rate per group over the last 24 hours, including scheduled probes'
      )}
      loading={query.isLoading} // 首次加载显示骨架屏。
      // 只有请求成功且确实没有数据才显示空状态，失败时走下面的错误分支。
      empty={query.isSuccess && groups.length === 0}
      emptyMessage={t('No model performance data in the last 24 hours')} // 说明是“近 24 小时没有数据”，而不是未配置。
      height='h-80' // 与旧版面板高度一致，概览布局不变。
      contentClassName='p-0' // 分组行自己控制左右留白。
      headerActions={
        <Button
          variant='ghost' // 低调的图标按钮，不抢标题注意力。
          size='sm'
          onClick={() => void query.refetch()}
          disabled={query.isFetching} // 刷新进行中禁用，避免连续点击重复请求。
          className='size-7 p-0'
          aria-label={t('Refresh')} // 纯图标按钮需要文字名称。
        >
          <RotateCw
            className={cn('size-3.5', query.isFetching && 'animate-spin')}
          />
        </Button>
      }
    >
      {/* 错误占满与列表相同的高度，面板在成功与失败之间切换时不跳动。 */}
      {query.isError ? (
        <ErrorState className='h-80' onRetry={() => void query.refetch()} />
      ) : (
        <ScrollArea className='h-80'>
          {groups.map((group) => (
            <GroupSection key={group.group} group={group} />
          ))}
        </ScrollArea>
      )}
    </PanelWrapper>
  )
}
