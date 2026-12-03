import {
  REDACTED,
  redactHeaders,
  redactUrl,
  redactingSerializers,
} from './log-redaction';

describe('log redaction', () => {
  it('redacts credential headers and keeps the rest', () => {
    expect(
      redactHeaders({
        authorization: 'Bearer eyJ.secret.sig',
        'proxy-authorization': 'Basic abc',
        cookie: 'ps_admin_refresh=abc',
        'x-backoffice-proxy-secret': 's3cret',
        'x-access-token': 'sk-live',
        'x-api-key': 'k',
        'x-push-token': 'fcm-token',
        'x-hub-signature-256': 'sha256=abc',
        'x-device-imei': '356938035643809',
        'x-device-id': 'device-1',
        'user-agent': 'node',
        'content-type': 'application/json',
        host: 'api.example',
        'x-device-platform': 'android',
      }),
    ).toEqual({
      authorization: REDACTED,
      'proxy-authorization': REDACTED,
      cookie: REDACTED,
      'x-backoffice-proxy-secret': REDACTED,
      'x-access-token': REDACTED,
      'x-api-key': REDACTED,
      'x-push-token': REDACTED,
      'x-hub-signature-256': REDACTED,
      'x-device-imei': REDACTED,
      'x-device-id': REDACTED,
      'user-agent': 'node',
      'content-type': 'application/json',
      host: 'api.example',
      'x-device-platform': 'android',
    });
  });

  it('redacts secret query values in the URL, keeping the path and other parameters', () => {
    expect(
      redactUrl(
        '/auth/admin/accept-invite?token=abc123&page=2&api_key=k&bvn=12345678901',
      ),
    ).toBe(
      '/auth/admin/accept-invite?token=%5BREDACTED%5D&page=2&api_key=%5BREDACTED%5D&bvn=%5BREDACTED%5D',
    );
    expect(redactUrl('/admin/clients?page=1')).toBe('/admin/clients?page=1');
    expect(redactUrl('/health')).toBe('/health');
  });

  it('serializes requests and responses with secrets redacted', () => {
    const req = redactingSerializers.req({
      id: 1,
      method: 'GET',
      url: '/x?token=t',
      query: { token: 't', page: '1' },
      headers: { authorization: 'Bearer t', accept: '*/*' },
    });
    expect(req).toEqual({
      id: 1,
      method: 'GET',
      url: `/x?token=${encodeURIComponent(REDACTED)}`,
      query: { token: REDACTED, page: '1' },
      headers: { authorization: REDACTED, accept: '*/*' },
    });
    expect(
      redactingSerializers.res({
        statusCode: 200,
        headers: { 'set-cookie': ['a=b'], 'content-type': 'text/plain' },
      }),
    ).toEqual({
      statusCode: 200,
      headers: { 'set-cookie': REDACTED, 'content-type': 'text/plain' },
    });
  });
});
