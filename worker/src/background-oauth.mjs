import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { PublicError } from './core.mjs'

export const oauthClientId = 'app_EMoamEEZ73f0CkXaXp7hrann'
export const oauthRedirectUri = 'http://127.0.0.1:1455/auth/callback'

// 固定公共客户端端点与 RS OpenAI Provider 一致，不接受调用方提供的 URL。
export function createBackgroundOAuth() {
  const verifier = randomBytes(48).toString('base64url')
  const state = randomBytes(32).toString('base64url')
  const flowId = randomUUID()
  let completed = false
  const url = new URL('https://auth.openai.com/oauth/authorize')
  for (const [key, value] of Object.entries({ response_type: 'code', client_id: oauthClientId,
    redirect_uri: oauthRedirectUri, code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256', state,
    scope: 'openid profile email offline_access api.connectors.read api.connectors.invoke',
    id_token_add_organizations: 'true', codex_cli_simplified_flow: 'true', originator: 'codex_cli_rs',
  })) url.searchParams.set(key, value)
  return async (path, _cookie, body) => {
    if (path === '/api/admin/accounts/oauth/start' && !completed) return { flowId, authorizationUrl: url.href }
    if (path !== '/api/admin/accounts/oauth/complete' || completed || body?.flowId !== flowId)
      throw new PublicError(400, '后台 OAuth 操作无效')
    let callback
    try { callback = new URL(body.callbackUrl) } catch { throw new PublicError(400, '后台 OAuth 回调无效') }
    if (`${callback.origin}${callback.pathname}` !== oauthRedirectUri || callback.hash
      || callback.searchParams.getAll('state').length !== 1 || callback.searchParams.get('state') !== state
      || callback.searchParams.getAll('code').length !== 1 || !callback.searchParams.get('code')
      || callback.searchParams.get('code').length > 8192 || callback.searchParams.has('error'))
      throw new PublicError(400, '后台 OAuth 回调无效')
    completed = true
    return { code: callback.searchParams.get('code'), verifier }
  }
}
