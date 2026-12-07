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
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'

import { api, type ApiRequestConfig } from '@/lib/api'

import { SettingsPageProvider } from '../../components/settings-page-context'
import { MonitoringSettingsSection } from '../monitoring-settings-section'

// 旧测试的 HTTP 拦截和 DOM 不能影响下一次历史查询。
afterEach(() => {
  cleanup() // 卸载组件，停止查询轮询。
  vi.restoreAllMocks() // 恢复 URL 与网络客户端，避免污染同进程其他 UI 用例。
})

// 走真实表单提交与 HTTP 客户端边界，覆盖「先手动试题，再开启周期」。
// 历史查询与保存均通过真实 React Query 流程，仅模拟后端 HTTP。
// 每次渲染创建单独的缓存，确保两轮题目配对不会由上一条用例碰巧满足。
function renderSettings() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } }, // 关闭测试重试，错误请求次数必须可预测。
  })
  // 设置页面把操作按钮挂到标题栏的 portal；提供真实挂载点才能按正常入口保存。
  const actions = document.createElement('div')
  document.body.append(actions) // 用户查询到的保存按钮属于同一份文档。
  // 保留表单上下文、渲染和校验；不用直接调用内部 onSubmit 的办法代替用户点击。
  const view = render(
    <QueryClientProvider client={client}>
      <SettingsPageProvider actionsContainer={actions}>
        <MonitoringSettingsSection
          defaultValues={{
            'perf_metrics_setting.enabled': true, // 按线上入口启用指标采集。
            'perf_metrics_setting.flush_interval': 5, // 保持其他性能选项原值，保存不应写无关字段。
            'perf_metrics_setting.bucket_time': 'hour', // 原有小时桶不应因新增探测设置改变。
            'perf_metrics_setting.retention_days': 0, // 现有指标的保留期独立于任务历史。
            'perf_metrics_setting.probe':
              '{"enabled":false,"minutes":60,"question":""}',
          }}
        />
      </SettingsPageProvider>
    </QueryClientProvider>
  )
  // 标题栏与表单属于不同挂载点，测试结束时两者都需要清理。
  return () => {
    view.unmount() // 卸载表单以取消活跃查询订阅。
    actions.remove() // 移除测试额外创建的标题栏容器。
    client.clear() // 下一轮不能读到本轮的历史结果。
  }
}

// 场景从第一次打开面板开始，验证空表单、手动请求和计划保存三者的先后关系。
it('runs the current question once and saves the schedule as one option', async () => {
  // 初始历史为空，避免已有任务状态影响按钮的可用性。
  vi.spyOn(api, 'get').mockResolvedValue({
    data: { success: true, data: [], total: 0 }, // 没有历史时仍可手动启动第一轮。
  })
  // 即时测试只排队当前问题。验证请求合同即可，后台运行由 Go 集成测试覆盖。
  // 如果实现错误地调用保存接口，后续对 put 的独立断言会失败。
  const post = vi
    .spyOn(api, 'post')
    .mockResolvedValue({ data: { success: true } })
  // 保存操作应当一次写入开关、间隔与问题，避免多个选项部分生效。
  const put = vi
    .spyOn(api, 'put')
    .mockResolvedValue({ data: { success: true } })
  const close = renderSettings()
  try {
    // 以可访问名称查找入口，切换表单状态时仍操作同一个按钮。
    const run = screen.getByRole('button', { name: 'Test all models now' })
    expect(run).toBeDisabled() // 没有题目时不允许触发付费请求。
    // 空题可作为停用草稿保存，开启定时后必须补齐有效题目。
    await userEvent.click(
      screen.getByRole('switch', { name: 'Scheduled model probes' })
    )
    await userEvent.click(screen.getByRole('button', { name: 'Save Changes' }))
    // 异步表单校验必须先显示可读错误，再检查没有提交无效配置。
    await screen.findByText('Enter a probe question')
    expect(put).not.toHaveBeenCalled() // 校验失败不会覆盖之前保存的计划。
    // 输入真实换行而不是反斜杠和字母 n，检测导出及配置的 JSON 转义。
    await userEvent.type(
      screen.getByRole('textbox', { name: 'Probe question' }),
      '0123{Enter}4567'
    )
    await userEvent.click(run) // 只点击一次，验证后台收到单份多行题面。
    expect(post).toHaveBeenCalledWith('/api/system-task/model-probe', {
      question: '0123\n4567', // 立即运行的参数是文本，区别于保存设置的 JSON 字符串。
    })
    // 手动运行不隐式保存设置，只有点保存才启用无人值守调度。
    expect(put).not.toHaveBeenCalled()
    await userEvent.click(screen.getByRole('button', { name: 'Save Changes' }))
    // 等待 mutation 真正写配置，不用定时延迟推断提交已经发生。
    await waitFor(() =>
      expect(put).toHaveBeenCalledWith('/api/option/', {
        key: 'perf_metrics_setting.probe', // 服务端按一个完整选项切换计划。
        value: '{"enabled":true,"minutes":60,"question":"0123\\n4567"}',
      })
    )
  } finally {
    close()
  }
})

// 构造两轮具有独立任务编号的历史，从最新一轮翻到旧轮再导出。
// 即使当前输入框为空，查看历史和导出也必须可用。
it('exports the historical question with its complete answer after paging', async () => {
  // 两轮使用不同题目，检查翻页后没有沿用当前输入框或新一轮的题目。
  const answer = ' 0123456789\n' // 前导空格、零和行尾是样本的一部分。
  vi.spyOn(api, 'get').mockImplementation(
    async (url, config?: ApiRequestConfig) => {
      if (String(url).endsWith('/answers')) {
        return {
          data: {
            success: true,
            data: [
              {
                id: 1,
                model: 'text-test', // 同一模型跨轮复用，不能将模型名当作缓存键。
                group: 'default', // 保留来源分组，供后续按路由比对。
                channel_id: 3, // 不同渠道可声明同一模型，导出须能区分。
                status: 'succeeded', // 只有实际有正文的模型才会显示复制入口。
                answer,
                latency_ms: 2, // 记录与导出都以毫秒为单位。
              },
            ],
          },
        }
      }
      // 模拟服务端的轮次分页。错误的偏移会在页面显示题目的断言处暴露。
      const old = config?.params?.offset === 1
      return {
        data: {
          success: true,
          total: 2,
          data: [
            {
              task_id: old ? 'old' : 'new', // 各轮有不同键，即使模型名相同也能区分。
              status: 'succeeded',
              created_at: 100, // 任务接口使用 Unix 秒，不以本机时间作为断言依据。
              payload: {
                question: old ? 'saved challenge' : 'recent challenge',
              },
            },
          ],
        },
      }
    }
  )
  // 在文件下载边界捕获实际 Blob，验证收到的文件内容，而不是只检查下载按钮。
  let blob: Blob | undefined
  vi.spyOn(URL, 'createObjectURL').mockImplementation((value) => {
    blob = value as Blob // 捕获下载数据，不依赖宿主机下载目录。
    return 'blob:probe'
  })
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  // 测试环境不需要真正触发导航，仍然执行生产代码中的序列化与 URL 清理。
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
  const close = renderSettings()
  try {
    await screen.findByText('recent challenge') // 先证明确实从最新一轮开始。
    await userEvent.click(screen.getByRole('button', { name: 'Next' }))
    // 标题和回答来自两个请求，需分别等待稳定状态后再触发导出。
    await screen.findByText('saved challenge') // 翻页后题目来自服务器历史。
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: 'Export answers (JSON)' })
      ).toBeEnabled()
    )
    await userEvent.click(
      screen.getByRole('button', { name: 'Export answers (JSON)' })
    )
    // JSON 序列化后再解析，仍能区分前导空格、数字中的零和末尾换行。
    expect.assert(blob instanceof Blob) // 确认确实生成了文件后才解析其 UTF-8 内容。
    expect(JSON.parse(await blob.text())).toMatchObject({
      task_id: 'old', // 导出的应是所选历史任务。
      question: 'saved challenge', // 不可导出当前未保存的输入。
      answers: [{ model: 'text-test', answer }],
    })
  } finally {
    close()
  }
})
