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
// 测试范围：顶部导航中的“常见问答”入口。
// 保护的行为：入口位于“文档”右侧；点击弹出与系统公告同款的小窗；问答可展开；可关闭；
// 无条目时显示空状态；后台关闭问答时不显示入口。
// 只替换网络与路由链接两个外部边界，链接生成、导航渲染和弹窗都是真实实现。
import { QueryClient, QueryClientProvider } from '@tanstack/react-query' // status 查询需要真实的查询客户端。
import { render, screen, within } from '@testing-library/react' // 按角色与文字查询，模拟用户视角。
import userEvent from '@testing-library/user-event' // 真实的点击事件序列，覆盖焦点与弹层交互。
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
  vi,
} from 'vitest'

// 被测对象是“导航链接生成 + 顶部导航渲染”的真实组合，与控制台头部一致。
import { TopNav } from '@/components/layout/components/top-nav'
import { useTopNavLinks } from '@/hooks/use-top-nav-links' // FAQ 入口由此 Hook 插入导航列表。
// 只在统一 api 实例上替换 GET，其余网络层逻辑（拦截器、解析）保持真实。
import { api } from '@/lib/api'

// 只替换网络边界和路由链接；导航链接生成、弹窗和问答列表都是真实实现。
vi.mock('@tanstack/react-router', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tanstack/react-router')>()),
  Link: ({ to, ...rest }: { to: string } & React.ComponentProps<'a'>) => (
    // 路由链接替换为普通锚点，页面无需完整路由上下文。
    <a href={to} {...rest} />
  ),
}))

// jsdom 没有 Element.getAnimations，滚动区域组件会在定时器里调用它；仅在本文件内补一个空实现。
const getAnimationsDescriptor = Object.getOwnPropertyDescriptor(
  HTMLElement.prototype,
  'getAnimations'
)
// 返回空动画列表即可让滚动区域认为没有进行中的动画。
beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, 'getAnimations', {
    configurable: true, // 允许 afterAll 恢复或删除。
    value: () => [],
  })
})
// 测试结束后恢复原始属性，避免影响同一进程中的其他测试文件。
afterAll(() => {
  if (getAnimationsDescriptor) {
    Object.defineProperty(
      HTMLElement.prototype,
      'getAnimations',
      getAnimationsDescriptor
    )
  } else {
    Reflect.deleteProperty(HTMLElement.prototype, 'getAnimations')
  }
})

// 与控制台头部相同的接线：链接来自 /api/status，再交给 TopNav 渲染。
function Harness() {
  const links = useTopNavLinks() // 根据 status 生成导航项。
  return <TopNav links={links} />
}

// 每个用例使用全新的查询缓存，并清掉 status 的本地快照，防止上一个用例的开关残留。
let client: QueryClient
beforeEach(() => {
  window.localStorage.clear() // status 会持久化快照，必须清掉。
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } }) // 关闭重试，失败立即可见。
})
afterEach(() => {
  client.clear()
  vi.restoreAllMocks() // 恢复 api.get 替身。
})

// 以给定的 /api/status 内容挂载导航；这里只有 status 一个请求，因此统一返回同一份数据。
function mount(status: Record<string, unknown>) {
  vi.spyOn(api, 'get').mockImplementation(async () => ({
    data: { success: true, data: status }, // 与 /api/status 的真实响应结构一致。
  }))
  render(
    <QueryClientProvider client={client}>
      <Harness />
    </QueryClientProvider>
  )
}

// 最小问答样例：一条问题和一条答案，足以验证展开与配色接线。
const FAQ = [
  {
    id: 1,
    question: 'How do I get an API key?', // 问题文字，默认可见。
    answer: 'Open the keys page.', // 答案文字，展开后才可见。
  },
]

test('常见问答开启时入口紧跟在文档右侧，点击后弹出问答小窗并可关闭', async () => {
  // 准备：开启问答，并配置外部文档链接，导航里同时出现 Docs 与 FAQ。
  mount({ faq_enabled: true, faq: FAQ, docs_link: 'https://docs.example.com' })
  // FAQ 渲染为按钮而不是链接，因为点击它不跳转页面。
  const trigger = await screen.findByRole('button', { name: 'FAQ' })
  // 桌面导航按顺序排列入口，FAQ 必须紧接在 Docs 之后。
  const nav = screen.getByRole('navigation') // 桌面导航容器。
  const labels = [...nav.children].map((node) => node.textContent) // 按渲染顺序读取每个入口的文字。
  expect(labels[labels.indexOf('Docs') + 1]).toBe('FAQ')

  // 操作：点击入口后弹出带标题的小窗，问题默认收起。
  await userEvent.click(trigger)
  const popup = await screen.findByRole('dialog') // 弹层以对话框角色暴露给辅助技术。
  expect(
    within(popup).getByText('How do I get an API key?')
  ).toBeInTheDocument()
  // 点击问题展开答案，答案对用户可见。
  await userEvent.click(within(popup).getByText('How do I get an API key?'))
  expect(await within(popup).findByText('Open the keys page.')).toBeVisible()

  // 底部关闭按钮与系统公告弹窗一致，点击后小窗消失。
  await userEvent.click(within(popup).getByRole('button', { name: 'Close' }))
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument() // 关闭后弹层从文档中移除。
})

test('常见问答开启但没有条目时小窗显示空状态', async () => {
  // 开关打开但管理员还没填写任何问答：入口仍在，小窗给出空状态而不是空白。
  mount({ faq_enabled: true, faq: [] })
  await userEvent.click(await screen.findByRole('button', { name: 'FAQ' })) // 打开空的问答小窗。
  expect(
    await screen.findByText('No FAQ entries available')
  ).toBeInTheDocument()
})

test('后台关闭常见问答时导航不显示入口', async () => {
  // 即使 status 里仍有旧问答数据，后台开关关闭时也不显示入口。
  mount({ faq_enabled: false, faq: FAQ })
  // 先等到 Docs 出现，确认 status 已加载完成，再断言 FAQ 不存在，避免过早断言。
  expect(await screen.findByText('Docs')).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'FAQ' })).not.toBeInTheDocument()
})
