import {
  EDIT_SESSION_READY_STREAK,
  EDIT_SESSION_WAIT_MARKER,
  EDIT_SESSION_WAIT_MS,
  MICROVM_ROUTE_KEY_SUFFIX,
  MICROVM_TOKEN_KEY_SUFFIX,
} from "./microvm-session";

/**
 * Viewer-request CloudFront Function. It reads two KeyValueStore keys and
 * selects the MicroVM with `updateRequestOrigin`. A missing or expired key
 * returns a waiting page, because the function cannot tell "not propagated
 * yet" from "no session".
 *
 * The runtime is cloudfront-js-2.0. This source is the code that runs there;
 * the tests load it with a stand-in for the `cloudfront` module.
 */
export const microvmRouterSource = (): string => {
  const page = `<!doctype html><meta charset=utf-8><title>Opening edit session</title><p id=m>Opening the edit session…</p><script>var t=Date.now(),n=0;function say(x){document.getElementById("m").textContent=x}function tick(){if(Date.now()-t>${EDIT_SESSION_WAIT_MS}){say("The edit session did not become reachable. Start it again.");return}fetch(location.href,{cache:"no-store",redirect:"manual"}).then(function(r){if(r.type==="opaqueredirect"){n++;return}if(r.status<200||r.status>=400){n=0;return}return r.text().then(function(b){n=b.indexOf(${JSON.stringify(EDIT_SESSION_WAIT_MARKER)})<0?n+1:0})}).catch(function(){n=0}).then(function(){if(n>=${EDIT_SESSION_READY_STREAK})location.reload();else setTimeout(tick,1000)})}tick();</script><!-- ${EDIT_SESSION_WAIT_MARKER} -->`;
  return `import cf from 'cloudfront';
const kvs = cf.kvs();
const ROUTE_SUFFIX = ${JSON.stringify(MICROVM_ROUTE_KEY_SUFFIX)};
const TOKEN_SUFFIX = ${JSON.stringify(MICROVM_TOKEN_KEY_SUFFIX)};
const PAGE = ${JSON.stringify(page)};

function hostName(value) {
  if (!value) return '';
  var withoutPort = String(value).replace(/:\\d+$/, '');
  var host = withoutPort.trim().replace(/\\.$/, '').toLowerCase();
  if (!host || !/^[a-z0-9.-]+$/.test(host)) return '';
  if (host.charAt(0) === '.' || host.charAt(host.length - 1) === '.' || host.indexOf('..') >= 0) return '';
  return host;
}

function originHost(value) {
  var raw = String(value || '').trim();
  if (!raw) return '';
  var lower = raw.toLowerCase();
  if (lower.indexOf('http://') === 0) return '';
  if (lower.indexOf('https://') === 0) raw = raw.slice('https://'.length);
  if (!raw || raw.indexOf('@') >= 0 || raw.indexOf('/') >= 0 || raw.indexOf('?') >= 0 || raw.indexOf('#') >= 0) return '';
  return hostName(raw);
}

function text(status, description, body) {
  return {
    statusCode: status,
    statusDescription: description,
    headers: {
      'content-type': { value: 'text/plain; charset=utf-8' },
      'cache-control': { value: 'no-store' },
    },
    body: body,
  };
}

function waiting() {
  return {
    statusCode: 200,
    statusDescription: 'OK',
    headers: {
      'content-type': { value: 'text/html; charset=utf-8' },
      'cache-control': { value: 'no-store' },
    },
    body: PAGE,
  };
}

async function read(key) {
  try {
    return await kvs.get(key);
  } catch (error) {
    return '';
  }
}

async function handler(event) {
  var request = event.request;
  var header = request.headers.host;
  var host = hostName(header && header.value);
  if (!host) return text(400, 'Bad Request', 'Missing viewer host');
  var routeRaw = await read(host + ROUTE_SUFFIX);
  var token = await read(host + TOKEN_SUFFIX);
  if (!routeRaw || !token) return waiting();
  var route;
  try {
    route = JSON.parse(routeRaw);
  } catch (error) {
    return text(502, 'Bad Gateway', 'Edit session route is invalid');
  }
  if (!route || typeof route.domain !== 'string' || typeof route.expiresAt !== 'number') {
    return text(502, 'Bad Gateway', 'Edit session route is invalid');
  }
  if (route.expiresAt <= Math.floor(Date.now() / 1000)) return waiting();
  var domain = originHost(route.domain);
  if (!domain) return text(502, 'Bad Gateway', 'Session endpoint is invalid');
  var port = route.port === undefined || route.port === '' ? '3000' : String(route.port);
  if (!/^[1-9]\\d{0,4}$/.test(port) || Number(port) > 65535) {
    return text(502, 'Bad Gateway', 'Session port is invalid');
  }
  delete request.headers['x-aws-proxy-auth'];
  delete request.headers['x-aws-proxy-port'];
  cf.updateRequestOrigin({
    domainName: domain,
    hostHeader: domain,
    customHeaders: {
      'x-aws-proxy-auth': token,
      'x-aws-proxy-port': port,
    },
  });
  return request;
}
`;
};
