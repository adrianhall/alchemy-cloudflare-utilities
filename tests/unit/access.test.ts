import { describe, expect, it } from 'vite-plus/test';
import {
  AccessConfigError,
  isPlaceholder,
  parseEmailDomain,
  parseIdpDomainEnv,
  parseIdpList,
  resolvePrivateAccessConfig
} from '../../src/access.ts';

describe('access config parsing', () => {
  describe('isPlaceholder', () => {
    it('identifies angle-bracket placeholders and rejects blanks or real values', () => {
      expect(isPlaceholder('<domain>')).toBe(true);
      expect(isPlaceholder('  <from-dashboard>  ')).toBe(true);
      expect(isPlaceholder('')).toBe(false);
      expect(isPlaceholder('   ')).toBe(false);
      expect(isPlaceholder(undefined)).toBe(false);
      expect(isPlaceholder('example.com')).toBe(false);
    });
  });

  describe('parseEmailDomain', () => {
    it('trims and lowercases valid single bare domains including punycode TLDs', () => {
      expect(parseEmailDomain('example.com')).toEqual({ ok: true, domain: 'example.com' });
      expect(parseEmailDomain('  Sub.Dept.Example.CO.UK  ')).toEqual({
        ok: true,
        domain: 'sub.dept.example.co.uk'
      });
      expect(parseEmailDomain('my-org.xn--p1ai')).toEqual({ ok: true, domain: 'my-org.xn--p1ai' });
    });

    it.each([
      ['undefined', undefined],
      ['blank string', ''],
      ['whitespace only', '   '],
      ['placeholder', '<example.com>'],
      ['email address', 'admin@example.com'],
      ['leading at-sign', '@example.com'],
      ['URL with scheme', 'https://example.com'],
      ['URL with path', 'example.com/app'],
      ['host with port', 'example.com:443'],
      ['wildcard domain', '*.example.com'],
      ['comma-separated list', 'example.com,other.com'],
      ['space-separated list', 'example.com other.com'],
      ['leading dot', '.example.com'],
      ['trailing dot', 'example.com.'],
      ['double dot', 'a..example.com'],
      ['single label', 'localhost'],
      ['IPv4 address', '127.0.0.1'],
      ['leading hyphen in label', '-bad.example.com'],
      ['trailing hyphen in label', 'bad-.example.com'],
      ['overlong domain', `${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(63)}.com`]
    ])('rejects %s', (_label, value) => {
      const result = parseEmailDomain(value);
      expect(result.ok).toBe(false);
    });
  });

  describe('parseIdpDomainEnv', () => {
    it('treats an absent key or undefined value as missing, not unrestricted', () => {
      expect(parseIdpDomainEnv({})).toEqual({ status: 'missing', reason: expect.any(String) });
      expect(parseIdpDomainEnv({ CLOUDFLARE_IDP_DOMAIN: undefined })).toEqual({
        status: 'missing',
        reason: expect.any(String)
      });
    });

    it('treats an explicit empty string as unrestricted', () => {
      expect(parseIdpDomainEnv({ CLOUDFLARE_IDP_DOMAIN: '' })).toEqual({
        status: 'unrestricted',
        domain: ''
      });
    });

    it('normalizes a valid bare domain and rejects placeholders or whitespace', () => {
      expect(parseIdpDomainEnv({ CLOUDFLARE_IDP_DOMAIN: '  Example.COM ' })).toEqual({
        status: 'domain',
        domain: 'example.com'
      });
      expect(parseIdpDomainEnv({ CLOUDFLARE_IDP_DOMAIN: '<domain>' }).status).toBe('invalid');
      expect(parseIdpDomainEnv({ CLOUDFLARE_IDP_DOMAIN: '   ' }).status).toBe('invalid');
      expect(parseIdpDomainEnv({ CLOUDFLARE_IDP_DOMAIN: 'user@example.com' }).status).toBe('invalid');
    });
  });

  describe('parseIdpList', () => {
    it('trims entries and deduplicates preserving order', () => {
      expect(parseIdpList(' idp-1 , idp-2 , idp-1 ')).toEqual({
        ok: true,
        ids: ['idp-1', 'idp-2']
      });
    });

    it.each([
      ['missing', undefined],
      ['empty', ''],
      ['whitespace only', '   '],
      ['placeholder', '<idp-ids>'],
      ['empty entry', 'idp-1,,idp-2'],
      ['leading comma', ',idp-1'],
      ['trailing comma', 'idp-1,'],
      ['whitespace entry', 'idp-1,   ,idp-2'],
      ['placeholder entry', 'idp-1,<placeholder>'],
      ['embedded whitespace', 'idp 1']
    ])('rejects %s', (_label, value) => {
      expect(parseIdpList(value).ok).toBe(false);
    });
  });

  describe('resolvePrivateAccessConfig', () => {
    it('enables instant IdP redirect and email-domain allow policy for one IdP and a bare domain', () => {
      expect(
        resolvePrivateAccessConfig({
          CLOUDFLARE_IDP_LIST: 'idp-google',
          CLOUDFLARE_IDP_DOMAIN: '  Example.COM '
        })
      ).toEqual({
        mode: 'domain',
        domain: 'example.com',
        allowedIdps: ['idp-google'],
        autoRedirectToIdentity: true,
        policyDecision: 'allow',
        policyInclude: [{ emailDomain: { domain: 'example.com' } }]
      });
    });

    it('disables autoRedirectToIdentity when multiple IdPs are configured and deduplicates entries', () => {
      expect(
        resolvePrivateAccessConfig({
          CLOUDFLARE_IDP_LIST: ' idp-google , idp-okta , idp-google ',
          CLOUDFLARE_IDP_DOMAIN: 'corp.example.com'
        })
      ).toEqual({
        mode: 'domain',
        domain: 'corp.example.com',
        allowedIdps: ['idp-google', 'idp-okta'],
        autoRedirectToIdentity: false,
        policyDecision: 'allow',
        policyInclude: [{ emailDomain: { domain: 'corp.example.com' } }]
      });
    });

    it('permits unrestricted allow policy only when CLOUDFLARE_IDP_DOMAIN is explicitly empty string', () => {
      expect(
        resolvePrivateAccessConfig({
          CLOUDFLARE_IDP_LIST: 'idp-github',
          CLOUDFLARE_IDP_DOMAIN: ''
        })
      ).toEqual({
        mode: 'unrestricted',
        domain: null,
        allowedIdps: ['idp-github'],
        autoRedirectToIdentity: true,
        policyDecision: 'allow',
        policyInclude: ['everyone']
      });
    });

    it('fails closed with AccessConfigError when CLOUDFLARE_IDP_LIST or CLOUDFLARE_IDP_DOMAIN is missing or invalid', () => {
      expect(() => resolvePrivateAccessConfig({ CLOUDFLARE_IDP_DOMAIN: 'example.com' })).toThrow(AccessConfigError);
      expect(() => resolvePrivateAccessConfig({ CLOUDFLARE_IDP_LIST: '', CLOUDFLARE_IDP_DOMAIN: '' })).toThrow(
        AccessConfigError
      );
      expect(() => resolvePrivateAccessConfig({ CLOUDFLARE_IDP_LIST: 'idp-1' })).toThrow(AccessConfigError);
      expect(() =>
        resolvePrivateAccessConfig({ CLOUDFLARE_IDP_LIST: 'idp-1', CLOUDFLARE_IDP_DOMAIN: undefined })
      ).toThrow(AccessConfigError);
      expect(() => resolvePrivateAccessConfig({ CLOUDFLARE_IDP_LIST: 'idp-1', CLOUDFLARE_IDP_DOMAIN: '   ' })).toThrow(
        AccessConfigError
      );
      expect(() =>
        resolvePrivateAccessConfig({ CLOUDFLARE_IDP_LIST: 'idp-1', CLOUDFLARE_IDP_DOMAIN: '<domain>' })
      ).toThrow(AccessConfigError);
    });
  });
});
