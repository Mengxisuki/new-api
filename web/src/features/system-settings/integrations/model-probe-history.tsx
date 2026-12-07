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
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { CopyButton } from '@/components/copy-button'
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from '@/components/ui/accordion'
import { Button } from '@/components/ui/button'
import { api } from '@/lib/api'
import { formatTimestampToDate } from '@/lib/format'
import {
  getServerErrorMessage,
  requireServerSuccess,
} from '@/lib/server-error-message'

import { listSystemTasks } from '../api'

// 题目由批次冻结；每项只保存实际被测模型、路由和可见回答。
// 数据库行与任务记录分开查询。系统任务列表只需返回进度，避免列出所有系统任务时带回长回答。
// 导出沿用后台行对象，保留其创建时间等审计字段；表单只引用本页展示用的字段。
type Answer = {
  task_id: string // 每一行都可追溯到导出文件顶部的题目快照。
  created_at: number // 单模型完成时间，单位是 Unix 秒。
  id: number // 行主键区分当前批次的模型回答。
  model: string // 保留面向用户的模型名。
  group: string // 对应被测渠道所属的实际分组。
  channel_id: number // 多渠道情况下显示实际选路。
  latency_ms: number // 单位沿用广场采样精度。
  status: 'succeeded' | 'failed' | 'skipped' // 跳过表示模型没有文本作答接口。
  answer: string // 展示与复制都引用同一份原文。
  error?: string // 失败或跳过时提供单独原因。
}
// 系统任务与模型共用成功和失败的词条。批次成功时单独显示“已完成”，
// 因为任务遍历成功与其中某个上游能否作答是两件事。
// 页面文案按当前语言翻译；JSON 文件中的状态保留英文枚举，便于脚本筛选。
const labels = {
  pending: 'Pending', // 已入库但仍在等待主节点领取。
  running: 'Running', // 已有执行者；可能只取到部分模型结果。
  succeeded: 'Success',
  failed: 'Failed',
  skipped: 'Skipped', // 不进入广场成功率分母。
} as const

// 导出使用查询到的批次快照；即使设置中的问题已改动也能复核原始配对。
function exportAnswers(taskId: string, question: string, answers: Answer[]) {
  // 使用 JSON 编码保存换行、制表符和前导零。回答必须保持字符串，不能转换成数值。
  // 文件里的问题属于这轮任务，导出操作不会重新向模型发送请求。
  const data = JSON.stringify({ task_id: taskId, question, answers }, null, 2)
  // 每次点击根据当前已取回的行生成文件，不能复用上一页的链接。
  // MIME 类型与扩展名一致，文件可以直接按 JSON 解析。
  const url = URL.createObjectURL(
    new Blob([data], { type: 'application/json' })
  )
  // 下载走本地对象 URL，不需要将管理员样本发往外部下载服务。
  // 名称使用系统生成的 ID，不依赖模型名里的斜杠等特殊字符。
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = `${taskId}.json` // 文件名使用稳定的批次编号，题目不会进入文件路径。
  anchor.click()
  URL.revokeObjectURL(url) // 触发下载后释放可能很大的长回答对象。
}

// 每次只加载一轮，历史翻页复用系统任务接口。运行状态和错误与模型结果分别显示，
// 例如整批已完成时，某个上游仍然可以是失败状态。
export function ModelProbeHistory({ question }: { question: string }) {
  const { t } = useTranslation()
  const client = useQueryClient() // 使用设置页同一份会话缓存来刷新列表。
  // 任务接口按 ID 倒序返回；offset 是轮次偏移，同一页可有多个模型结果。
  // 首次打开面板即显示最近一次任务，刷新浏览器后仍从服务器找回。
  const [offset, setOffset] = useState(0) // 每轮具有独立题目与导出文件。
  // 不使用公共模型性能接口读取正文，任务状态和回答均沿用管理会话。
  // 查询失败时保留错误对象，不能用空列表替代失联的管理接口。
  const history = useQuery({
    queryKey: ['model-probes', offset], // 按轮缓存历史页，避免题目混用。
    queryFn: async () =>
      requireServerSuccess(
        await listSystemTasks(1, { type: 'model_probe', offset })
      ),
    // 首页轻量轮询任务状态，历史页无需持续请求。
    refetchInterval: offset === 0 ? 5000 : false,
  })
  // 列表可能暂时为空，例如首次部署并且尚未发起测试。
  const task = history.data?.data?.[0] // 按任务分页，单页至多有一个批次。
  const active = task?.status === 'running' || task?.status === 'pending' // 运行与排队都受同一个后端租约保护。
  // 表单在一轮执行期间可以继续编辑；历史标题和导出仅使用服务器任务快照。
  // 批次元数据的 payload 使用系统任务的通用类型，这里只读取探测特有的 question。
  const savedQuestion = String(task?.payload?.question ?? '') // 复制或导出均不可改用组件的 question 属性。
  // 将任务 ID 放入查询键，避免翻页过程中较慢的上一轮响应覆盖当前批次。
  // 正文请求依赖任务列表先返回 task_id。切换页面时不展示上一批缓存作为占位。
  const answers = useQuery({
    queryKey: ['model-probe-answers', task?.task_id, task?.status], // 批次进入终态后需要读到最后一次写入。
    // pending 表示尚无执行者，此时无需请求回答表。
    enabled: !!task && task.status !== 'pending',
    // 回答较长，列表数据只携带关联 ID，不在任务列表内重复返回正文。
    queryFn: async () => {
      const res = await api.get<{ success: boolean; data: Answer[] }>(
        `/api/system-task/${task?.task_id}/answers`
      )
      // 管理接口可能以 HTTP 200 返回业务失败，错误需显示在面板中。
      return requireServerSuccess(res.data).data // 失败对象不能被当作空回答数组。
    },
    // 完成后切换缓存键，可以读取最后一批刚写入的回答。
    // 活动任务逐模型提交，新进入页面时也能看到已经落库的一部分。
    // 终态数据不再轮询，历史查看无需一直下载长文本。
    refetchInterval: active ? 5000 : false,
  })
  // 点击立即发送使用当前输入，无需先开启定时计划。
  // 提交按钮与设置页的保存按钮分属不同操作，避免试题时意外启动周期。
  // 服务端返回已有任务冲突时保留当前页面，避免误将已有任务的回答归到新题目。
  // 运行请求可能先于历史查询返回；等待刷新后再恢复按钮，减少重复提交。
  const run = useMutation({
    mutationFn: async () =>
      requireServerSuccess(
        (await api.post('/api/system-task/model-probe', { question })).data
      ),
    // 新任务已经入队，定位到首页，等待服务端回报实际完成结果。
    onSuccess: () => {
      setOffset(0) // 从历史页启动新一轮时也展示新任务。
      return client.invalidateQueries({ queryKey: ['model-probes'] })
    },
  })
  // 排队期间保持按钮禁用；跨页面与多副本间去重由服务器租约保证。
  // 查询失败与空批次区分展示，管理员可以据此判断是否真正没有历史记录。
  // HTTP 状态错误和业务错误沿用通用格式化，接口离线时也能显示原因。
  const error = run.error ?? history.error ?? answers.error // 优先展示本次点击触发的错误。
  return (
    <section className='min-w-0 space-y-3' aria-label={t('Model probes')}>
      <div className='flex flex-wrap items-center justify-between gap-2'>
        {/* 历史与即时操作保留在同一个设置面板，任务不依赖浏览器持续在线。 */}
        <h4 className='text-sm font-medium'>{t('Probe history')}</h4>
        <Button
          size='sm'
          type='button'
          disabled={
            !question.trim() ||
            [...question].length > 8192 ||
            run.isPending ||
            (offset === 0 && active)
          }
          onClick={() => run.mutate()}
        >
          {t('Test all models now')}
        </Button>
      </div>
      {error && (
        <p role='alert' className='text-destructive text-sm'>
          {getServerErrorMessage(error)}
        </p>
      )}
      {history.isPending && <p>{t('Loading...')}</p>}
      {/* 只有查询成功才展示空状态，网络错误不会覆盖为“无记录”。 */}
      {history.isSuccess && !task && (
        <p className='text-muted-foreground text-sm'>{t('No records')}</p>
      )}
      {/* 服务端时间来自任务，翻页时不使用浏览器加载时间。 */}
      {task && (
        <div className='space-y-2 rounded-xl border p-3 text-sm'>
          <div className='flex flex-wrap items-center justify-between gap-2'>
            <span>
              {formatTimestampToDate(task.created_at)} ·{' '}
              {t(
                task.status === 'succeeded' ? 'Completed' : labels[task.status]
              )}
            </span>
            <Button
              type='button'
              variant='outline'
              size='sm'
              disabled={!answers.data?.length || active}
              onClick={() =>
                exportAnswers(task.task_id, savedQuestion, answers.data ?? [])
              }
            >
              {t('Export answers (JSON)')}
            </Button>
          </div>
          {/* 历史题面允许多行，保持与导出文本相同的可读顺序。 */}
          <p className='wrap-anywhere whitespace-pre-wrap'>{savedQuestion}</p>
          {/* 整批错误属于任务元数据，例如数据库不可用；单模型错误在对应行内显示。 */}
          {task.error && <p role='alert'>{task.error}</p>}
          {/* 允许同时展开多个模型，方便对照同一挑战的回答。 */}
          {/* 长模型名允许断行，展开后的原文独立滚动。 */}
          {/* 折叠时仅展示模型、状态与耗时，避免长回答挤占其他结果。 */}
          <Accordion multiple>
            {answers.data?.map((row) => (
              <AccordionItem key={row.id} value={String(row.id)}>
                <AccordionTrigger className='wrap-anywhere'>
                  {row.model} · {t(labels[row.status])} · {row.latency_ms} ms
                </AccordionTrigger>
                <AccordionContent>
                  <div className='mt-2 flex items-center justify-between'>
                    <span className='text-muted-foreground'>
                      {row.group} · {t('Channel')} #{row.channel_id}
                    </span>
                    {/* 失败记录保留诊断信息，但没有可复制的回答。 */}
                    {row.answer && (
                      <CopyButton
                        value={row.answer}
                        aria-label={t('Copy answer')}
                      />
                    )}
                  </div>
                  {/* 错误提示与可见回答分开，避免复制错误说明作为模型输出。 */}
                  {/* 跳过模型的原因同样在这里展示，但不会把它渲染成失败的回答。 */}
                  {row.error && <p>{t(row.error)}</p>}
                  {row.answer && (
                    <pre className='max-h-80 overflow-y-auto wrap-anywhere whitespace-pre-wrap'>
                      {row.answer}
                    </pre>
                  )}
                </AccordionContent>
              </AccordionItem>
            ))}
          </Accordion>
          {/* 已完成的空批次也能够导览；运行中的暂时空结果不输出结论。 */}
          {/* 失败批次仍可能含有已完成的样本，此处只依据实际返回的行数判断。 */}
          {answers.isSuccess && !active && !answers.data.length && (
            <p>{t('No records')}</p>
          )}
        </div>
      )}
      {/* 翻页依据后端轮次数；不能按当前批次模型数量计算。 */}
      {/* 即便当前轮被其他管理员清理，仍提供返回更新一页的入口。 */}
      {(offset > 0 || (history.data?.total ?? 0) > 1) && (
        <div className='flex gap-2'>
          <Button
            type='button'
            size='sm'
            variant='outline'
            disabled={!offset}
            onClick={() => setOffset(offset - 1)}
          >
            {t('Previous')}
          </Button>
          <Button
            type='button'
            size='sm'
            variant='outline'
            disabled={offset + 1 >= (history.data?.total ?? 0)}
            onClick={() => setOffset(offset + 1)}
          >
            {t('Next')}
          </Button>
        </div>
      )}
    </section>
  )
}
