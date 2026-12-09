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
import { api } from '@/lib/api'
import {
  AuthOperationError,
  authRequestOptions,
  authResult,
} from '@/lib/secure-verification'

// 桌面授权接口：权限与到期时间由服务端固定下发，授权页只负责展示和发起二次验证。

/** 服务端固定的桌面端权限及到期时间（Unix 秒）。 */
export interface DesktopAuthorization {
  scopes: string[]
  expires_at: number
}

/** 确认授权时提交的请求；PKCE challenge 与回调地址原样来自桌面端。 */
export interface DesktopAuthorizeInput {
  redirect_uri: string
  code_challenge: string
  code_challenge_method: string
  device_name: string
  expires_at: number
}

export function getDesktopAuthorization(): Promise<DesktopAuthorization> {
  return authResult(
    api.get('/api/desktop/authorize', authRequestOptions),
    'Failed to load the desktop authorization request'
  )
}

// 证明只能使用一次，因此关闭请求重放并携带调用方的取消信号。
export async function confirmDesktopAuthorization(
  input: DesktopAuthorizeInput,
  proofToken: string,
  signal: AbortSignal
): Promise<string> {
  const result = await authResult<{ code: string }>(
    api.post('/api/desktop/authorize', input, {
      ...authRequestOptions,
      headers: { 'X-Security-Proof': proofToken },
      singleUseAuthorization: true,
      signal,
    }),
    'Failed to authorize the desktop app'
  )
  if (!result?.code) {
    throw new AuthOperationError('Failed to authorize the desktop app')
  }
  return result.code
}
