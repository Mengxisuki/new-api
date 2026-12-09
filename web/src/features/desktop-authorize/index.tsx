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
import { useQuery } from '@tanstack/react-query'
import { Check, MonitorSmartphone } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { ErrorState } from '@/components/error-state'
import { SectionPageLayout } from '@/components/layout/components/section-page-layout'
import { LoadingState } from '@/components/loading-state'
import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import {
  SecureVerificationDialog,
  useSecureVerification,
} from '@/features/auth/secure-verification'
import { formatTimestamp } from '@/lib/format'
import { handleServerError } from '@/lib/handle-server-error'
import { AuthOperationError } from '@/lib/secure-verification'

import { confirmDesktopAuthorization, getDesktopAuthorization } from './api'
import {
  buildDesktopCallback,
  DESKTOP_SCOPE_LABEL_KEYS,
  isValidDesktopRequest,
  type DesktopAuthorizeSearch,
} from './lib/request'

interface DesktopAuthorizeProps {
  search: DesktopAuthorizeSearch
}

// 授权页阶段：确认前可操作；完成或拒绝后浏览器已跳回桌面端，只显示结果。
type Phase = 'idle' | 'pending' | 'done' | 'denied'

/**
 * 桌面客户端（Acorn）授权确认页。
 * 输入：桌面端拉起浏览器时附带的 PKCE challenge、回环回调地址、state 和设备名。
 * 输出：二次验证通过后把一次性 code 与 state 跳转回本机回调；拒绝时回传 access_denied。
 */
export function DesktopAuthorize(props: DesktopAuthorizeProps) {
  const { t } = useTranslation()
  const valid = isValidDesktopRequest(props.search)
  const [phase, setPhase] = useState<Phase>('idle')
  const verification = useSecureVerification()
  const controllerRef = useRef<AbortController | null>(null)
  // 权限与到期时间每次打开页面都重新读取，不复用缓存，保证证明上下文与服务端一致。
  const grant = useQuery({
    queryKey: ['desktop-authorize', 'grant'],
    queryFn: getDesktopAuthorization,
    enabled: valid,
    retry: false,
    gcTime: 0,
    meta: { errorToast: false },
  })

  // 离开页面时中止尚未完成的确认请求，避免过期请求继续消费证明。
  useEffect(
    () => () => {
      controllerRef.current?.abort()
      controllerRef.current = null
    },
    []
  )

  const authorize = async () => {
    if (!grant.data || phase !== 'idle') return
    const controller = new AbortController()
    controllerRef.current = controller
    setPhase('pending')
    try {
      // 授权桌面端等同于签发一枚长期令牌，沿用网页创建令牌的二次验证范围。
      const proof = await verification.requestVerification({
        scope: 'access_token.generate',
        context: {
          scopes: grant.data.scopes,
          expires_at: grant.data.expires_at,
        },
      })
      if (!proof || controller.signal.aborted) {
        setPhase('idle')
        return
      }
      const code = await confirmDesktopAuthorization(
        {
          redirect_uri: props.search.redirect_uri,
          code_challenge: props.search.code_challenge,
          code_challenge_method: props.search.code_challenge_method,
          device_name: props.search.device_name.trim(),
          expires_at: grant.data.expires_at,
        },
        proof.proof_token,
        controller.signal
      )
      setPhase('done')
      // 回调是本机桌面端地址，属于外部跳转，不经过应用内路由。
      window.location.assign(
        buildDesktopCallback(props.search.redirect_uri, props.search.state, {
          code,
        })
      )
    } catch (error) {
      if (controller.signal.aborted) return
      const failure = AuthOperationError.from(error)
      if (failure.code !== 'AUTH_CANCELLED') handleServerError(failure)
      setPhase('idle')
    } finally {
      if (controllerRef.current === controller) controllerRef.current = null
    }
  }

  const deny = () => {
    setPhase('denied')
    window.location.assign(
      buildDesktopCallback(props.search.redirect_uri, props.search.state, {
        error: 'access_denied',
      })
    )
  }

  let content
  if (!valid) {
    content = (
      <ErrorState
        title={t('Invalid desktop sign-in request')}
        description={t(
          'This desktop sign-in request is invalid. Start sign-in again from the desktop app.'
        )}
      />
    )
  } else if (grant.isPending) {
    content = <LoadingState message={t('Loading...')} />
  } else if (grant.isError || !grant.data) {
    content = (
      <ErrorState
        title={t('Failed to load the desktop authorization request')}
        onRetry={() => void grant.refetch()}
      />
    )
  } else if (phase === 'done' || phase === 'denied') {
    content = (
      <Card>
        <CardHeader>
          <CardTitle>
            {phase === 'done'
              ? t('Authorization complete')
              : t('Authorization cancelled')}
          </CardTitle>
          <CardDescription>
            {t('Return to Acorn to continue. You can close this page.')}
          </CardDescription>
        </CardHeader>
      </Card>
    )
  } else {
    content = (
      <Card>
        <CardHeader>
          <CardTitle className='flex items-center gap-2'>
            <MonitorSmartphone className='size-5' aria-hidden='true' />
            {t('Authorize Acorn')}
          </CardTitle>
          <CardDescription>
            {t('Acorn on {{device}} is requesting access to your account.', {
              device: props.search.device_name.trim(),
            })}
          </CardDescription>
        </CardHeader>
        <CardContent className='space-y-4'>
          <ul className='space-y-2' aria-label={t('Requested permissions')}>
            {grant.data.scopes.map((scope) => (
              <li key={scope} className='flex items-start gap-2 text-sm'>
                <Check
                  className='text-primary mt-0.5 size-4 shrink-0'
                  aria-hidden='true'
                />
                <span>{t(DESKTOP_SCOPE_LABEL_KEYS[scope] ?? scope)}</span>
              </li>
            ))}
          </ul>
          <p className='text-muted-foreground text-sm'>
            {t('Access expires at {{time}}', {
              time: formatTimestamp(grant.data.expires_at),
            })}
          </p>
          <p className='text-muted-foreground text-sm'>
            {t(
              'Only continue if you just started sign-in from Acorn on this computer. You can revoke this access anytime under Security & Access.'
            )}
          </p>
        </CardContent>
        <CardFooter className='flex justify-end gap-2'>
          <Button
            type='button'
            variant='outline'
            disabled={phase === 'pending'}
            onClick={deny}
          >
            {t('Deny')}
          </Button>
          <Button
            type='button'
            disabled={phase === 'pending'}
            onClick={() => void authorize()}
          >
            {t('Authorize')}
          </Button>
        </CardFooter>
      </Card>
    )
  }

  return (
    <SectionPageLayout>
      <SectionPageLayout.Title>{t('Authorize Acorn')}</SectionPageLayout.Title>
      <SectionPageLayout.Content>
        <div className='mx-auto w-full max-w-lg py-6'>{content}</div>
        <SecureVerificationDialog {...verification.dialogProps} />
      </SectionPageLayout.Content>
    </SectionPageLayout>
  )
}
