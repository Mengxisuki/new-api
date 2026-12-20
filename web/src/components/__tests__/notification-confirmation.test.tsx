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
/**
 * 本文件验证浏览与确认是两种操作，并覆盖真实弹窗和浏览器存储的交接。
 * 测试以公开接口返回的内容为准，不依赖管理员登录或生产数据。
 * 通过公告正文和可访问名称识别当前窗口，避免依赖弹层的样式和文本排版。
 * 重进页面的测试清理查询缓存，同时保留浏览器已确认的版本。
 * 用旧版存储快照、相同 ID 编辑及多条公告覆盖升级和日常发布。
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  cleanup,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterAll, afterEach, beforeAll, expect, test, vi } from 'vitest'

import { NotificationConfirmationDialog } from '@/components/notification-confirmation-dialog'
import { NotificationPopover } from '@/components/notification-popover'
import type { AnnouncementItem } from '@/features/dashboard/types'
import { AnnouncementsSection } from '@/features/system-settings/content/announcements-section'
import { useNotifications } from '@/hooks/use-notifications'
import { api } from '@/lib/api'
import { useAuthStore } from '@/stores/auth-store'
import { useNotificationStore } from '@/stores/notification-store'

// 用真实的铃铛界面验证角标和确认共享同一个状态。
function Bell() {
  const notifications = useNotifications() // 订阅与正式页头一致的 Hook。
  return (
    <NotificationPopover
      {...notifications}
      open={notifications.popoverOpen}
      onOpenChange={notifications.setPopoverOpen} // 点铃铛使用真实展开路径。
      onTabChange={notifications.setActiveTab} // 时间线页签同样走生产回调。
    />
  )
}

// 仅补齐 jsdom 缺失的滚动区域动画 API，测试继续使用真实弹层与滚动组件。
// 这里只保存原属性，便于用例结束后恢复其他测试可能安装的实现。
const animations = Object.getOwnPropertyDescriptor(
  HTMLElement.prototype,
  'getAnimations'
)
beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, 'getAnimations', {
    configurable: true, // 邻近测试可在本组结束后恢复原属性。
    value: () => [], // 测试无实际浏览器动画，滚动组件仍可检测动画状态。
  })
})
afterAll(() => {
  if (animations) {
    Object.defineProperty(HTMLElement.prototype, 'getAnimations', animations)
  } else {
    Reflect.deleteProperty(HTMLElement.prototype, 'getAnimations') // 环境原来没有此接口。
  }
})

// 使用两个不同样式的条目，确保类型不会影响确认资格。
const first: AnnouncementItem = {
  id: 8, // 编辑测试保留此 ID，只有正文发生变化。
  version: 'first-v1', // 接口提供版本，客户端确认时只保存版本键。
  content: 'Timeline announcement',
  publishDate: '2026-12-10T12:00:00Z', // 样例固定在已发布的时间。
  type: 'error', // 旧 UI 的红色类型本身不构成额外的确认动作。
}
const second: AnnouncementItem = {
  ...first, // 样式差异与身份差异不依赖额外字段。
  id: 7, // 样例中的第二条使用独立身份，不能被第一条确认消除。
  version: 'second-v1',
  content: 'Earlier announcement', // 用可见正文判断是否推进了队列。
  type: 'success', // 成功类型同样占用一个独立确认项。
}

// mock 只负责两种公告的公开接口，查询、持久化和 UI 均走生产实现。
// 顺序按服务端的时间线响应给定。关闭配置时仍给出条目，验证开关是否生效。
function mockAnnouncements(
  notice = 'Platform notice',
  announcements = [first],
  enabled = true
) {
  vi.spyOn(api, 'get').mockImplementation(async (url) => ({
    data: {
      // 保留 Axios 响应与 Oak 的两层数据结构，让生产查询执行正常解析。
      success: true,
      data:
        url === '/api/notice' // 系统公告返回文本，时间线接口返回过滤后的列表。
          ? notice
          : announcements,
      ...(url === '/api/announcements'
        ? { announcements_enabled: enabled }
        : {}),
    },
  }))
}

const client = new QueryClient({
  defaultOptions: { queries: { retry: false } }, // 网络替身应一次返回，异常直接暴露。
})
// 默认同时挂铃铛和弹窗，验证它们复用真实查询和确认状态。
// 单测铃铛时单独挂载，因为正式弹窗打开后背景操作会被拦住。
function mount(showConfirmation = true) {
  return render(
    <QueryClientProvider client={client}>
      <Bell />
      {showConfirmation && <NotificationConfirmationDialog />}{' '}
      {/* 模拟根路由挂载点。 */}
    </QueryClientProvider>
  )
}

// 用同一份浏览器快照模拟重新访问：清空内存记录，重新请求两种来源。
async function reopen() {
  cleanup() // 先卸载旧页面和其活动订阅。
  client.clear() // 新一次进入网站需要请求最新公开内容。
  // 通过 store 获取存储键，只把升级前的历史键名固定在旧数据用例。
  const key = useNotificationStore.persist.getOptions().name
  if (!key) throw new Error('Notification storage key is required')
  const snapshot = window.localStorage.getItem(key) // 相同浏览器重进时保留持久化内容。
  // 清内存状态也会触发一次持久化，因此先留存再还原旧快照。
  useNotificationStore.setState(useNotificationStore.getInitialState())
  if (snapshot !== null) window.localStorage.setItem(key, snapshot)
  // 使用持久化中间件的回读流程，避免直接把预期确认结果塞进状态。
  await useNotificationStore.persist.rehydrate()
  mount()
}

// 先卸载订阅者，再清理查询与浏览器数据，避免上一轮的请求污染下一轮。
afterEach(() => {
  cleanup()
  client.clear()
  useAuthStore.getState().auth.reset()
  // 恢复 store 与浏览器快照，避免已确认记录影响下一轮。
  useNotificationStore.setState(useNotificationStore.getInitialState())
  window.localStorage.clear() // 用户确认记录和公开状态快照均需清空。
})

test('打开铃铛并切换到时间线后，两条公告仍等待用户确认', async () => {
  mockAnnouncements()
  const user = userEvent.setup()
  mount(false) // 这个用例只验证浏览铃铛对确认记录没有副作用。

  // 等两种来源加载完毕，再进入铃铛浏览，确保不会因请求先后误判。
  const bell = screen.getByRole('button', { name: 'Notifications' })
  await within(bell).findByText('2') // 初次可见的角标涵盖系统公告及时间线各一条。
  await user.click(bell) // 默认页签展示系统公告。
  await user.click(screen.getByRole('tab', { name: 'Timeline' })) // 旧逻辑在切入页签时整组标记。
  expect(bell).toHaveTextContent('2') // 两次浏览操作都不能消除角标。
})

test('进入网站逐条弹出并等待勾选，刷新从第一条未确认公告继续', async () => {
  mockAnnouncements('Platform notice', [first, second])
  // 旧版打开铃铛时会把公告写入本地，升级后仍需显式确认。
  window.localStorage.setItem(
    'notification-storage', // 旧版用这个位置保存打开铃铛留下的记录。
    JSON.stringify({
      state: {
        lastReadNotice: 'Platform notice', // 旧记录的正文故意与当前公告一致。
        readAnnouncementKeys: ['id:8', 'id:7'], // 旧算法只记录条目 ID。
      },
      version: 0, // 使用旧 store 中间件写入的持久化结构。
    })
  )
  const user = userEvent.setup()
  mount()

  // 第一次访问先展示系统公告，时间线此时没有进入弹窗。
  const notice = await screen.findByRole('dialog', { name: 'System Notice' })
  expect(within(notice).getByText('Platform notice')).toBeVisible()
  expect(screen.queryByText(first.content)).not.toBeInTheDocument() // 首次只挂当前窗口内容。

  // Esc 和点击背景都不能替代确认。
  await user.keyboard('{Escape}') // 覆盖键盘关闭，不代用户确认。
  expect(notice).toBeVisible()
  // 遮罩本来没有可访问名称。用基础组件的 data-slot 找到实际点击面。
  const backdrop = document.querySelector('[data-slot="dialog-overlay"]')
  if (!backdrop) throw new Error('Announcement backdrop was not rendered')
  await user.click(backdrop) // 覆盖指针点在弹层之外的情形。
  expect(notice).toBeVisible()

  // 唯一的确认按钮把队列推进到一条时间线，后面的条目要等下一次确认。
  await user.click(
    within(notice).getByRole('button', { name: 'I have read this' })
  )
  expect(await screen.findByText(first.content)).toBeVisible()
  expect(screen.queryByText(second.content)).not.toBeInTheDocument()

  await reopen() // 刷新时保留浏览器数据，当前窗口本身会被销毁。
  // 刷新前还没点这条的勾，所以它应再次出现；系统公告已确认。
  const timeline = await screen.findByRole('dialog', { name: 'Timeline' })
  expect(within(timeline).getByText(first.content)).toBeVisible() // 恢复未完成的阅读。
  await user.click(
    within(timeline).getByRole('button', { name: 'I have read this' })
  )
  expect(await screen.findByText(second.content)).toBeVisible()
  await user.click(screen.getByRole('button', { name: 'I have read this' }))
  await waitFor(() =>
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  )

  await reopen() // 确认后的又一次访问会重新验证是否还有待处理条目。
  // 等公开数据重新到达后再验证已确认项保持关闭，铃铛没有未读角标。
  await waitFor(() => expect(client.isFetching()).toBe(0))
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  expect(
    screen.getByRole('button', { name: 'Notifications' })
  ).toHaveTextContent(/^$/)
})

test('系统公告更新、同 ID 的时间线编辑和新增条目都会再弹出', async () => {
  mockAnnouncements()
  const user = userEvent.setup()
  mount()

  // 先确认原有两条公告，模拟已使用过网站的浏览器。
  await user.click(
    await screen.findByRole('button', { name: 'I have read this' })
  )
  await user.click(
    await screen.findByRole('button', { name: 'I have read this' })
  )
  await waitFor(() =>
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  )

  // 保留原时间线的 ID，验证版本判定会读取实际内容。
  const edited = {
    ...first,
    content: 'Edited timeline content',
    version: 'first-v2',
  }
  const added = {
    ...second,
    id: 9,
    content: 'New timeline announcement',
    version: 'new-v1',
  }
  mockAnnouncements('Updated platform notice', [added, edited])
  await reopen()

  // 即使历史公告已全确认，两个来源的变化也各自需要确认。
  expect(await screen.findByText('Updated platform notice')).toBeVisible()
  await user.click(screen.getByRole('button', { name: 'I have read this' }))
  expect(await screen.findByText(added.content)).toBeVisible()
  await user.click(screen.getByRole('button', { name: 'I have read this' }))
  expect(await screen.findByText(edited.content)).toBeVisible()
})

test('时间线关停后不使用上次访问缓存中的公告', async () => {
  // 公开状态尚未返回前，本地可能还保存开启时的旧内容。
  window.localStorage.setItem(
    'status',
    JSON.stringify({
      announcements_enabled: true, // 缓存中的开关值与实际服务器状态相反。
      announcements: [first], // 正文仍然存在，单靠过滤空条目不能通过测试。
    })
  )
  mockAnnouncements('', [first], false) // 去掉系统公告，隔离启用开关的行为。
  mount()

  // 接口请求完毕也无需确认，验证关闭开关按现行服务端状态生效。
  await waitFor(() => expect(client.isFetching()).toBe(0))
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  expect(screen.queryByText(first.content)).not.toBeInTheDocument() // 缓存只供其他页面读取。
})

test('弹窗只采用分组公告接口返回的条目', async () => {
  // 旧的全局状态快照可能仍包含对当前账户不可见的正文。
  window.localStorage.setItem(
    'status',
    JSON.stringify({
      announcements_enabled: true,
      announcements: [second],
    })
  )
  mockAnnouncements('', [first])
  mount()

  // 仿照生产接口，仅交付筛选后的正文。弹窗应使用该结果。
  const dialog = await screen.findByRole('dialog', { name: 'Timeline' })
  expect(within(dialog).getByText(first.content)).toBeVisible()
  expect(screen.queryByText(second.content)).not.toBeInTheDocument()
})

// 公告编辑窗有两级保存，先更新表格草稿，再通过保存设置提交给服务器。
// 只替换网络边界，分组下拉、草稿和设置请求都使用正式实现。
test('新增时间线公告时可独立选择两类分组并保存', async () => {
  vi.spyOn(api, 'get').mockResolvedValue({
    data: { success: true, data: ['premium', 'trial'] },
  })
  const save = vi
    .spyOn(api, 'put')
    .mockResolvedValue({ data: { success: true } })
  const user = userEvent.setup()
  render(
    <QueryClientProvider client={client}>
      <AnnouncementsSection enabled data='[]' />
    </QueryClientProvider>
  )

  await user.click(screen.getByRole('button', { name: 'Add Announcement' }))
  const dialog = await screen.findByRole('dialog', { name: 'Add Announcement' })
  await user.type(
    within(dialog).getByRole('textbox', { name: 'Content' }),
    first.content
  )
  // 选择器沿用共用组件的占位名称。表单标签区分可见与排除。
  const visible = within(dialog).getByLabelText('Visible to groups')
  const hidden = within(dialog).getByLabelText('Hidden from groups')
  await waitFor(() => expect(visible).toBeEnabled())
  await user.click(visible)
  await user.click(await screen.findByRole('option', { name: 'premium' }))
  await user.click(hidden)
  await user.click(await screen.findByRole('option', { name: 'trial' }))
  // 多选菜单保持打开以便连续选择，先收起再提交编辑窗。
  await user.keyboard('{Escape}')
  await user.click(within(dialog).getByRole('button', { name: /^Add$/ }))
  await waitFor(() => expect(dialog).not.toBeInTheDocument())
  expect(save).not.toHaveBeenCalled() // 新增先进入表格，点保存设置后才投放。
  await user.click(screen.getByRole('button', { name: 'Save Settings' }))
  await waitFor(() => expect(save).toHaveBeenCalledTimes(1))
  const [url, rawRequest] = save.mock.calls[0] ?? []
  const request = rawRequest as { key: string; value: string } | undefined
  expect(url).toBe('/api/option/')
  expect(request?.key).toBe('console_setting.announcements')
  // 断言实际保存的 JSON，避免两个输入意外写入同一个字段。
  expect(JSON.parse(request?.value ?? '')).toMatchObject([
    {
      content: first.content,
      visible_groups: ['premium'],
      hidden_groups: ['trial'],
    },
  ])
})

test('时间线有 21 条公告时，待确认条数包含第 21 条', async () => {
  // 21 恰好跨过原铃铛仅取前 20 条的限制。
  mockAnnouncements(
    '',
    Array.from({ length: 21 }, (_, index) => ({
      ...first,
      id: index + 1, // 防止重复条目干扰对原截断边界的验证。
      version: `version-${index}`,
      content: `Announcement ${index + 1}`,
    }))
  )
  mount(false)
  const bell = screen.getByRole('button', { name: 'Notifications' })
  expect(await within(bell).findByText('21')).toBeVisible() // 直接断言用户看到的待确认数。
})

// 真实弹窗和查询缓存贯穿整个流程，HTTP 替身只负责模拟账户读写。
// 新设备清空浏览器状态并建立另一会话，另一账户再复用第一台设备的访客记录。
test('确认按账户跨设备恢复，保存成功后才推进，访客记录不会归给账户', async () => {
  const user = userEvent.setup()
  const accountVersions = new Map<number, string[]>()
  const notice = { content: 'Platform notice', version: 'notice-v1' }
  const login = (userId: number, sid: string) => {
    // 模拟认证层已恢复会话，并让请求使用正常的有效令牌路径。
    useAuthStore.getState().auth.setBundle({
      access_token: sid,
      access_expires_at: Math.floor(Date.now() / 1000) + 3600,
      token_type: 'Bearer',
      user: { id: userId, username: `user-${userId}`, role: 1 },
      session: {
        sid,
        current: true,
        login_method: 'password',
        ip: '',
        user_agent: '',
        created_at: 0,
        last_active_at: 0,
        expires_at: 0,
      },
    })
  }
  const get = vi.spyOn(api, 'get').mockImplementation(async () => {
    const account = useAuthStore.getState().auth.user
    if (!account) throw new Error('Expected an authenticated reader')
    return {
      data: {
        success: true,
        announcements_enabled: true,
        data: [first, second],
        notice,
        confirmed_versions: accountVersions.get(account.id) ?? [],
      },
    }
  })
  const post = vi.spyOn(api, 'post').mockImplementation(async (_, body) => {
    const account = useAuthStore.getState().auth.user
    if (!account) throw new Error('Expected an authenticated writer')
    const { id } = account
    const { version } = body as { version: string }
    accountVersions.set(id, [...(accountVersions.get(id) ?? []), version])
    return { data: { success: true } }
  })
  // 首次保存失败时，当前版本仍待确认；下一次点击才会写入账户。
  post.mockResolvedValueOnce({
    data: { success: false, message: 'Write failed' },
  })
  const legacyGuest = useNotificationStore.getState()
  legacyGuest.markNoticeRead(notice.content)
  legacyGuest.markAnnouncementRead(first.version)
  login(1, 'device-one')
  mount()
  const confirm = () => screen.getByRole('button', { name: 'I have read this' })
  await screen.findByRole('dialog', { name: 'System Notice' })
  await user.click(confirm())
  await waitFor(() => expect(confirm()).toBeEnabled())
  expect(screen.getByText(notice.content)).toBeVisible()
  expect(accountVersions.get(1)).toBeUndefined()
  await user.click(confirm())
  expect(await screen.findByText(first.content)).toBeVisible()
  await user.click(confirm())
  expect(await screen.findByText(second.content)).toBeVisible()
  expect(get).not.toHaveBeenCalledWith('/api/notice', expect.anything())
  expect(post).toHaveBeenLastCalledWith(
    '/api/announcements/confirm',
    { version: first.version },
    expect.objectContaining({
      headers: expect.objectContaining({ 'X-Auth-Session': 'device-one' }),
    })
  )

  // 清空浏览器与查询缓存，再以不同会话登录原账户，应从第二条时间线继续。
  cleanup()
  client.clear()
  useNotificationStore.setState(useNotificationStore.getInitialState())
  localStorage.clear()
  login(1, 'device-two')
  mount()
  expect(await screen.findByText(second.content)).toBeVisible()
  expect(screen.queryByText(first.content)).not.toBeInTheDocument()
  expect(screen.queryByText(notice.content)).not.toBeInTheDocument()

  // 保留当前 QueryClient 模拟同一浏览器切换账号，旧账户缓存不能影响新账号。
  cleanup()
  login(2, 'other-account')
  mount()
  expect(await screen.findByText(notice.content)).toBeVisible()
})
