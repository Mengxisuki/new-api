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
import { z } from 'zod'

// 桌面端拉起浏览器时携带的查询参数。这里只做格式预检，最终校验在服务端完成。
export const desktopAuthorizeSearchSchema = z.object({
  redirect_uri: z.string().catch(''),
  code_challenge: z.string().catch(''),
  code_challenge_method: z.string().catch(''),
  state: z.string().catch(''),
  device_name: z.string().catch(''),
})

export type DesktopAuthorizeSearch = z.infer<
  typeof desktopAuthorizeSearchSchema
>

// 与服务端同一规则：只允许 http://127.0.0.1:<端口>/路径，不带查询串、片段或用户信息。
export function isLoopbackRedirect(raw: string): boolean {
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    return false
  }
  const port = Number(parsed.port)
  return (
    parsed.protocol === 'http:' &&
    parsed.hostname === '127.0.0.1' &&
    parsed.username === '' &&
    parsed.password === '' &&
    parsed.search === '' &&
    parsed.hash === '' &&
    port >= 1024 &&
    port <= 65535
  )
}

// state 由桌面端生成并原样带回，用于防止本机回调被其他页面伪造（CSRF）。
export function isValidDesktopRequest(search: DesktopAuthorizeSearch): boolean {
  return (
    isLoopbackRedirect(search.redirect_uri) &&
    search.code_challenge_method === 'S256' &&
    /^[A-Za-z0-9_-]{43}$/.test(search.code_challenge) &&
    search.state.length >= 16 &&
    search.state.length <= 128 &&
    search.device_name.trim().length > 0 &&
    search.device_name.trim().length <= 40
  )
}

// 构造跳回桌面端的地址：成功带 code，拒绝带 OAuth 标准的 access_denied。
export function buildDesktopCallback(
  redirect: string,
  state: string,
  result: { code: string } | { error: 'access_denied' }
): string {
  const url = new URL(redirect)
  if ('code' in result) url.searchParams.set('code', result.code)
  else url.searchParams.set('error', result.error)
  url.searchParams.set('state', state)
  return url.toString()
}

// 每个固定权限对应权限目录中已有的说明文案，避免重复维护翻译。
export const DESKTOP_SCOPE_LABEL_KEYS: Record<string, string> = {
  'profile:read': 'View your profile, groups, and available models.',
  'api_key:read': 'View API keys and their settings without the full key.',
  'api_key:reveal': 'View complete API keys.',
  'api_key:write': 'Create, edit, and delete API keys.',
  'usage:read': 'View your usage logs, statistics, tasks, and audit logs.',
}
