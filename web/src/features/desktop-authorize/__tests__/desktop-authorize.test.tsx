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
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { api, type ApiRequestConfig } from '@/lib/api'
import { useAuthStore } from '@/stores/auth-store'

import { DesktopAuthorize } from '..'
import {
  buildDesktopCallback,
  isLoopbackRedirect,
  type DesktopAuthorizeSearch,
} from '../lib/request'

// 桌面授权页的回归：参数预检、二次验证上下文、回调跳转与拒绝路径。
// 只替换网络请求与 window.location，组件、校验函数与二次验证弹窗均使用真实实现。

const scopes = [
  'api_key:read',
  'api_key:reveal',
  'api_key:write',
  'profile:read',
  'usage:read',
]
const expiresAt = 1_900_000_000
const validSearch: DesktopAuthorizeSearch = {
  redirect_uri: 'http://127.0.0.1:53682/callback',
  code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
  code_challenge_method: 'S256',
  state: 'state-0123456789abcdef',
  device_name: 'MacBook',
}

const assign = vi.fn()

beforeEach(() => {
  assign.mockReset()
  useAuthStore.getState().auth.setUser({ id: 1, username: 'owner', role: 1 })
  const realWindow = window
  vi.stubGlobal(
    'window',
    new Proxy(realWindow, {
      get(target, property) {
        if (property === 'location') return { ...target.location, assign }
        return Reflect.get(target, property, target)
      },
    })
  )
  vi.spyOn(api, 'get').mockImplementation(
    async (url, config?: ApiRequestConfig) => {
      if (url === '/api/desktop/authorize') {
        return {
          data: { success: true, data: { scopes, expires_at: expiresAt } },
        }
      }
      if (url === '/api/verify/methods') {
        return {
          data: {
            success: true,
            data: {
              scope: config?.params?.scope,
              methods: [{ method: 'password', available: true }],
              oauth_providers: [],
              password_encryption_enabled: false,
            },
          },
        }
      }
      throw new Error(`Unexpected GET ${url}`)
    }
  )
  vi.spyOn(api, 'post').mockImplementation(async (url, data) => {
    if (url === '/api/verify') {
      return {
        data: {
          success: true,
          data: {
            proof_token: 'one-use-proof',
            scope: (data as { scope: string }).scope,
            method: 'password',
            expires_at: Math.floor(Date.now() / 1000) + 60,
          },
        },
      }
    }
    if (url === '/api/desktop/authorize') {
      return { data: { success: true, data: { code: 'one-time-code' } } }
    }
    throw new Error(`Unexpected POST ${url}`)
  })
})

afterEach(() => {
  cleanup()
  useAuthStore.getState().auth.reset()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function renderPage(search: DesktopAuthorizeSearch) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  render(
    <QueryClientProvider client={client}>
      <DesktopAuthorize search={search} />
    </QueryClientProvider>
  )
}

describe('desktop authorize request helpers', () => {
  it('accepts only loopback IP redirects without query, fragment or user info', () => {
    expect(isLoopbackRedirect('http://127.0.0.1:53682/callback')).toBe(true)
    for (const unsafe of [
      'https://127.0.0.1:53682/callback',
      'http://localhost:53682/callback',
      'http://127.0.0.1/callback',
      'http://127.0.0.1:80/callback',
      'http://127.0.0.1:53682/callback?next=x',
      'http://127.0.0.1:53682/callback#x',
      'http://a@127.0.0.1:53682/callback',
      'not a url',
    ]) {
      expect(isLoopbackRedirect(unsafe), unsafe).toBe(false)
    }
  })

  it('returns the state with either the code or access_denied', () => {
    const granted = new URL(
      buildDesktopCallback(validSearch.redirect_uri, 'state-x', { code: 'c' })
    )
    expect(granted.searchParams.get('code')).toBe('c')
    expect(granted.searchParams.get('state')).toBe('state-x')
    const denied = new URL(
      buildDesktopCallback(validSearch.redirect_uri, 'state-x', {
        error: 'access_denied',
      })
    )
    expect(denied.searchParams.get('error')).toBe('access_denied')
    expect(denied.searchParams.get('code')).toBeNull()
  })
})

describe('desktop authorize page', () => {
  it('rejects an invalid request without contacting the server', async () => {
    renderPage({ ...validSearch, redirect_uri: 'https://evil.example/cb' })
    expect(
      await screen.findByText('Invalid desktop sign-in request')
    ).toBeVisible()
    expect(api.get).not.toHaveBeenCalled()
  })

  it('verifies with the server-fixed grant and redirects back with the code', async () => {
    renderPage(validSearch)
    const user = userEvent.setup()
    expect(
      await screen.findByText('View complete API keys.')
    ).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Authorize' }))
    await user.type(
      await screen.findByLabelText('Password', { selector: 'input' }),
      'current-password'
    )
    await user.click(screen.getByRole('button', { name: 'Verify' }))

    await waitFor(() => expect(assign).toHaveBeenCalledTimes(1))
    const callback = new URL(assign.mock.calls[0][0] as string)
    expect(callback.origin + callback.pathname).toBe(validSearch.redirect_uri)
    expect(callback.searchParams.get('code')).toBe('one-time-code')
    expect(callback.searchParams.get('state')).toBe(validSearch.state)

    const verify = vi
      .mocked(api.post)
      .mock.calls.find(([url]) => url === '/api/verify')
    expect(verify?.[1]).toMatchObject({
      scope: 'access_token.generate',
      context: { scopes, expires_at: expiresAt },
    })
    const confirm = vi
      .mocked(api.post)
      .mock.calls.find(([url]) => url === '/api/desktop/authorize')
    expect(confirm?.[1]).toEqual({
      redirect_uri: validSearch.redirect_uri,
      code_challenge: validSearch.code_challenge,
      code_challenge_method: 'S256',
      device_name: 'MacBook',
      expires_at: expiresAt,
    })
    expect(confirm?.[2]?.headers).toEqual({
      'X-Security-Proof': 'one-use-proof',
    })
    expect(await screen.findByText('Authorization complete')).toBeVisible()
  })

  it('sends access_denied back to the desktop app when the user denies', async () => {
    renderPage(validSearch)
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Deny' }))
    expect(assign).toHaveBeenCalledTimes(1)
    const callback = new URL(assign.mock.calls[0][0] as string)
    expect(callback.searchParams.get('error')).toBe('access_denied')
    expect(callback.searchParams.get('state')).toBe(validSearch.state)
    expect(
      vi
        .mocked(api.post)
        .mock.calls.some(([url]) => url === '/api/desktop/authorize')
    ).toBe(false)
  })
})
