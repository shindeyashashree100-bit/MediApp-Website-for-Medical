import { pagesApiProxyOptionsFromBindings, proxyApiRequest } from '../../src/lib/pages-api-proxy';
import type { PagesApiBindings } from '../../src/lib/pages-api-proxy';

export function onRequest({ request, env }: {
  request: Request;
  env: PagesApiBindings;
}): Promise<Response> {
  return proxyApiRequest(request, fetch, pagesApiProxyOptionsFromBindings(env));
}
