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
// 测试范围：概览“运行时间”面板改读模型性能指标分组汇总后的展示契约。
// 保护的行为：按分组展示服务端给出的组内平均值与模型列表；无数据时显示空状态；
// 接口失败时显示可重试的错误，而不是像旧版那样静默显示为空。
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, within } from '@testing-library/react' // 按角色与文字查询，模拟用户视角。
import userEvent from '@testing-library/user-event' // 真实点击重试按钮。
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
  vi,
} from 'vitest'

// 只替换统一 api 实例的 GET，查询缓存、错误处理与渲染均为真实实现。
import { api } from '@/lib/api'

// 被测面板直接挂载，不经过概览页的权限与布局逻辑。
import { UptimePanel } from '../uptime-panel'

// jsdom 没有 Element.getAnimations，滚动区域组件会在定时器里调用它；仅在本文件内补一个空实现。
const getAnimationsDescriptor = Object.getOwnPropertyDescriptor(
  // jsdom 没有 getAnimations，滚动区域会在定时器中调用。
  HTMLElement.prototype,
  'getAnimations'
)
beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, 'getAnimations', {
    configurable: true, // 允许 afterAll 恢复或删除。
    value: () => [], // 没有进行中的动画。
  })
})
afterAll(() => {
  if (getAnimationsDescriptor) {
    Object.defineProperty(
      HTMLElement.prototype,
      'getAnimations',
      getAnimationsDescriptor
    )
  } else {
    Reflect.deleteProperty(HTMLElement.prototype, 'getAnimations') // 原本不存在就删除，恢复 jsdom 原状。
  }
})

// 每个用例独立的查询缓存，关闭自动重试，失败用例能立即进入错误状态。
let client: QueryClient
beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
})
// 清理缓存与 GET 替身，保证用例之间没有共享状态。
afterEach(() => {
  client.clear() // 丢弃本用例的查询缓存。
  vi.restoreAllMocks() // 恢复 api.get。
})

// 挂载面板；面板只发一个请求，替身的返回值即接口响应。
function mount() {
  render(
    <QueryClientProvider client={client}>
      <UptimePanel />
    </QueryClientProvider>
  )
}

// 构造分组接口的成功响应，窗口时间与断言无关，固定为 0。
function groupsResponse(groups: unknown[]) {
  return {
    data: { success: true, data: { window_start: 0, window_end: 0, groups } }, // 与接口真实响应结构一致。
  }
}

test('按分组展示组内模型的平均成功率与延迟，并列出每个模型', async () => {
  // 准备：default 组里一个模型全失败、一个全成功，服务端给出的组内平均为 50%。
  const get = vi.spyOn(api, 'get').mockResolvedValue(
    groupsResponse([
      {
        group: 'default', // 分组名作为区块标题。
        success_rate: 50, // 服务端算好的组内等权平均。
        avg_latency_ms: 1500, // 组内模型平均延迟，显示为 1.50s。
        models: [
          { model_name: 'model-a', success_rate: 0, avg_latency_ms: 2000 }, // 成功率最低的模型排在前面。
          { model_name: 'model-b', success_rate: 100, avg_latency_ms: 1000 }, // 全部成功的模型。
        ],
      },
    ])
  )
  mount()
  // 组名是分组区块的标题，按标题定位整个分组，断言只在该分组内查找。
  const group = (
    await screen.findByRole('heading', { name: 'default' })
  ).closest('section') as HTMLElement // 分组区块的容器。
  // 分组标题行显示服务端给出的组内平均值，不在浏览器重新计算。
  expect(within(group).getByText('50.00%')).toBeInTheDocument()
  expect(within(group).getByText('1.50s')).toBeInTheDocument()
  // 组下逐个列出模型及各自的成功率。
  expect(within(group).getByText('model-a')).toBeInTheDocument()
  expect(within(group).getByText('100.00%')).toBeInTheDocument()
  // 面板固定查询近 24 小时，与旧版 Uptime Kuma 的时间范围一致。
  expect(get).toHaveBeenCalledWith('/api/perf-metrics/groups', {
    params: { hours: 24 },
  })
})

test('没有任何性能数据时显示空状态而不是空白列表', async () => {
  // 准备：性能指标关闭或尚无流量时，接口成功但没有任何分组。
  vi.spyOn(api, 'get').mockResolvedValue(groupsResponse([]))
  mount()
  // 结果：给出明确说明，读者不会误以为面板还在加载。
  expect(
    await screen.findByText('No model performance data in the last 24 hours')
  ).toBeInTheDocument()
})

test('接口失败时显示可重试的错误，重试成功后展示分组', async () => {
  // 准备：第一次返回业务失败，第二次恢复正常。
  const get = vi
    .spyOn(api, 'get')
    .mockResolvedValueOnce({ data: { success: false, message: 'boom' } }) // 第一次：业务失败。
    .mockResolvedValue(
      groupsResponse([
        { group: 'vip', success_rate: 100, avg_latency_ms: 800, models: [] }, // 第二次：恢复正常。
      ])
    )
  mount()
  // 操作：失败不会被当成“没有数据”，而是给出重试按钮。
  await userEvent.click(await screen.findByRole('button', { name: 'Retry' }))
  // 结果：重试后展示分组，且确实重新请求了一次。
  expect(
    await screen.findByRole('heading', { name: 'vip' })
  ).toBeInTheDocument()
  expect(get).toHaveBeenCalledTimes(2) // 失败一次、重试一次，没有自动重试。
})
