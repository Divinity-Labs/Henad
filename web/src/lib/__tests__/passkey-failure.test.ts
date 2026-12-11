import { describe, expect, it } from 'vitest'
import { MeraError } from '@category-labs/mera'
import { describeAccountError, passkeyFailure } from '../send-mera'

const ok = { secure: true, webauthn: true }
const named = (name: string) => Object.assign(new Error('x'), { name })

describe('passkeyFailure', () => {
  it('only blames HTTPS when the page really is not secure', () => {
    expect(passkeyFailure(named('NotAllowedError'), { secure: false, webauthn: true })).toContain('HTTPS')
    expect(passkeyFailure(named('NotAllowedError'), ok)).not.toContain('HTTPS')
  })

  it('says to leave a browser that has no passkeys', () => {
    const text = passkeyFailure(new TypeError('navigator.credentials is undefined'), { secure: true, webauthn: false })
    expect(text).toContain('cannot use passkeys')
    expect(text).toContain('Chrome on Android')
    expect(text).toContain('Telegram')
  })

  it.each([
    ['NotAllowedError', 'closed, timed out'],
    ['AbortError', 'closed, timed out'],
    ['NotSupportedError', 'cannot make the kind of passkey'],
    ['InvalidStateError', 'I already have a passkey'],
    ['SecurityError', 'address bar'],
  ])('explains %s and names it', (name, words) => {
    const text = passkeyFailure(named(name), ok)
    expect(text).toContain(words)
    expect(text).toContain(`(${name})`)
  })

  it('has a plain answer for anything else', () => {
    expect(passkeyFailure(undefined, ok)).toContain('did not complete')
    expect(passkeyFailure('nope', ok)).not.toContain('(')
  })
})

describe('describeAccountError', () => {
  it('reads the browser error Mera kept as the cause', () => {
    const e = new MeraError('PASSKEY_OPERATION_FAILED', 'Passkey creation failed', { cause: named('NotAllowedError') })
    expect(describeAccountError(e)).toContain('(NotAllowedError)')
  })
})
