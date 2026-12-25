/** Raised when a request does not come from this app's own page on 127.0.0.1. */
export class LocalRequestError extends Error {
  readonly status = 403;
  readonly code = 'forbidden_origin';
  constructor() { super('forbidden_origin'); this.name = 'LocalRequestError'; }
}

/**
 * Only this app's own page (or a local CLI) on 127.0.0.1 may call the API. Reads need it too: they return
 * project data, saved answers, and settings.
 * A literal loopback Host blocks DNS rebinding; Origin and Fetch Metadata block other sites.
 * This is not authentication.
 */
export function requireLocalRequest(request: Request, mutation = false): void {
  const url = new URL(request.url);
  const host = request.headers.get('host') || url.host;
  // Next may normalize request.url to localhost: use the literal Host authority, never forwarded headers.
  if (url.protocol !== 'http:' || !/^127\.0\.0\.1(?::[0-9]{1,5})?$/.test(host)) throw new LocalRequestError();
  const origin = request.headers.get('origin');
  const site = request.headers.get('sec-fetch-site');
  const expectedOrigin = `http://${host}`;
  if ((origin && origin !== expectedOrigin) || (site && site !== 'same-origin' && site !== 'none')) throw new LocalRequestError();
  if (mutation && (origin !== expectedOrigin || !request.headers.get('content-type')?.startsWith('application/json'))) {
    throw new LocalRequestError();
  }
}
