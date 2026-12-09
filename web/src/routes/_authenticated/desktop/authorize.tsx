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
import { createFileRoute } from '@tanstack/react-router'

import { DesktopAuthorize } from '@/features/desktop-authorize'
import { desktopAuthorizeSearchSchema } from '@/features/desktop-authorize/lib/request'

// 桌面客户端授权入口：未登录时由 _authenticated 守卫带着完整查询参数跳转登录，登录后回到这里。
export const Route = createFileRoute('/_authenticated/desktop/authorize')({
  validateSearch: desktopAuthorizeSearchSchema,
  component: DesktopAuthorizeRoute,
})

function DesktopAuthorizeRoute() {
  const search = Route.useSearch()
  return <DesktopAuthorize search={search} />
}
