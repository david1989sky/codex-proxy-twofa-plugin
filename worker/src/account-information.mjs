import { authenticator } from 'otplib'
import { PublicError } from './core.mjs'

export function registerAccountInformation(app, { prefix, upstream, vault, accountDetail, requireVault, ok }) {
  app.get(`${prefix}/groups`, async request => {
    const items = new Map()
    for (let page = 1; page <= 100; page++) {
      const result = await upstream(`/api/admin/account-groups/options?page=${page}&pageSize=100&enabled=true`, request.sessionCookie)
      if (!Array.isArray(result?.items)) throw new PublicError(502, 'RS 返回了无效账号分组')
      for (const group of result.items) {
        if (typeof group?.id !== 'string' || typeof group.name !== 'string' || group.enabled !== true) continue
        items.set(group.id, { id: group.id, name: group.name, color: group.color, enabled: true })
      }
      const totalPages = Number(result.page?.totalPages) || page
      if (page >= totalPages) return ok({ items: [...items.values()] })
    }
    throw new PublicError(502, '账号分组数量超出限制')
  })

  app.get(`${prefix}/accounts/:accountId/credentials/view`, async request => {
    requireVault()
    const account = await accountDetail(request.params.accountId, request.sessionCookie)
    const saved = await vault.get(account.id)
    if (!saved?.credentials) throw new PublicError(404, '此账号尚未保存登录凭据')
    const credentials = saved.credentials
    try {
      if (credentials.email?.toLowerCase() !== account.email?.toLowerCase())
        throw new PublicError(409, '已保存凭据与 RS 账号不一致')
      const exported = await upstream(`/api/admin/accounts/export?accountIds=${encodeURIComponent(account.id)}&confirm=export_sensitive_accounts`, request.sessionCookie)
      // 只接受本次单账号导出；其他账号及 Provider 的认证材料不进入响应。
      const documents = exported?.documents
      const accounts = Array.isArray(documents) ? documents.flatMap(entry => entry?.provider === 'openai' && Array.isArray(entry.document?.accounts) ? entry.document.accounts : []) : []
      if (accounts.length !== 1 || accounts[0].id !== account.id || accounts[0].email?.toLowerCase() !== account.email.toLowerCase())
        throw new PublicError(502, 'RS 返回的账号凭据身份不一致')
      const now = Date.now()
      const generator = authenticator.clone({ epoch: now })
      return ok({
        email: credentials.email,
        password: credentials.password,
        totpSecret: credentials.totpSecret,
        totpCode: generator.generate(credentials.totpSecret.replace(/=+$/, '')),
        totpExpiresAt: (Math.floor(now / 30000) + 1) * 30000,
        refreshToken: typeof accounts[0].refreshToken === 'string' ? accounts[0].refreshToken : null,
        fullCredentials: `${credentials.email}----${credentials.password}----${credentials.totpSecret}`,
      })
    } finally {
      credentials.password = ''
      credentials.totpSecret = ''
    }
  })
}
