// Delivers reminder messages to ntfy, Discord or Slack.
//
// A saved URL is fetched by the server, so it must not become a way to reach things on the
// server's own network: only http(s), no redirects, a 10-second limit, and every address the
// host name resolves to is checked against private and reserved ranges (on the connection
// itself, so DNS can't be switched between the check and the request). A homelab ntfy needs
// ALLOW_PRIVATE_WEBHOOKS=true.
const dns = require('dns');
const http = require('http');
const https = require('https');
const net = require('net');

const TIMEOUT_MS = 10 * 1000;
const SERVICES = Object.freeze(['ntfy', 'discord', 'slack']);

const PRIVATE = new net.BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) PRIVATE.addSubnet(address, prefix, 'ipv4');
// IPv6: loopback and unspecified (and the old IPv4-compatible ::a.b.c.d), unique-local, link-local, the retired site-local
// range, multicast, and the ranges that carry an IPv4 address inside (NAT64, 6to4, Teredo, SIIT), which could reach an
// IPv4 target through a gateway.
for (const [address, prefix] of [
  ['::', 96], ['::ffff:0:0:0', 96], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['100::', 64], ['2001::', 32], ['2001:db8::', 32],
  ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8],
]) PRIVATE.addSubnet(address, prefix, 'ipv6');
// IPv4-mapped IPv6 addresses (::ffff:10.0.0.1) are checked against the IPv4 ranges by BlockList.
const isPrivateAddress = address => PRIVATE.check(address, net.isIP(address) === 6 ? 'ipv6' : 'ipv4');

// A host from a URL (as URL gives it: IPv4 in any spelling is already plain dotted form, IPv6 in short form) that is
// a private address or a name that always means this machine.
function isPrivateHost(hostname) {
  const host = String(hostname).toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  return !!net.isIP(host) && isPrivateAddress(host);
}

class WebhookError extends Error {}

// The URL as a URL object, or a WebhookError saying what's wrong with it.
function parseWebhookUrl(value) {
  let url;
  try { url = new URL(String(value)); } catch { throw new WebhookError('That isn’t a valid URL'); }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new WebhookError('Only http:// and https:// URLs can be used');
  if (!url.hostname) throw new WebhookError('That isn’t a valid URL');
  return url;
}

// A guess at the service from the URL, for the settings form.
function serviceFor(url) {
  const host = parseWebhookUrl(url).hostname;
  if (/(^|\.)discord(app)?\.com$/.test(host)) return 'discord';
  if (host === 'hooks.slack.com') return 'slack';
  return 'ntfy';
}

// HTTP headers must be ASCII; ntfy accepts RFC 2047 encoded words for anything else.
const headerText = s => /^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s).toString('base64')}?=`;

// The request each service expects for a message with a title, body and optional link.
function requestFor(service, { title, message, link = null, tags = [] }) {
  if (service === 'discord') {
    const content = `**${title}**\n${message}${link ? `\n${link}` : ''}`;
    return { body: JSON.stringify({ content: content.slice(0, 2000) }), headers: { 'content-type': 'application/json' } };
  }
  if (service === 'slack') {
    return { body: JSON.stringify({ text: `*${title}*\n${message}${link ? `\n<${link}>` : ''}` }), headers: { 'content-type': 'application/json' } };
  }
  const headers = { 'content-type': 'text/plain; charset=utf-8', title: headerText(title) };
  if (link) headers.click = link;
  if (tags.length) headers.tags = headerText(tags.join(','));
  return { body: message, headers };
}

// POSTs the message. Resolves on a 2xx answer; rejects with a WebhookError otherwise.
function send(rawUrl, service, content, { allowPrivate = false, timeoutMs = TIMEOUT_MS, resolve: resolver = dns.lookup } = {}) {
  const url = parseWebhookUrl(rawUrl);
  const { body, headers } = requestFor(SERVICES.includes(service) ? service : 'ntfy', content);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!allowPrivate && isPrivateHost(host)) {
    return Promise.reject(Object.assign(new WebhookError('That address is on a private network. Set ALLOW_PRIVATE_WEBHOOKS=true to allow it.'), { code: 'EPRIVATE' }));
  }
  const lookup = (hostname, options, callback) => resolver(hostname, options, (err, address, family) => {
    if (err) return callback(err);
    const all = Array.isArray(address) ? address : [{ address, family }];
    if (!allowPrivate && all.some(a => isPrivateAddress(a.address))) {
      return callback(Object.assign(new WebhookError(`${hostname} is on a private network. Set ALLOW_PRIVATE_WEBHOOKS=true to allow it.`), { code: 'EPRIVATE' }));
    }
    callback(null, address, family);
  });
  return new Promise((resolve, reject) => {
    const lib = url.protocol === 'https:' ? https : http;
    const req = lib.request(url, {
      method: 'POST',
      headers: { ...headers, 'content-length': Buffer.byteLength(body), 'user-agent': 'GetFlashed reminders' },
      lookup,
      // A fresh connection every time: the shared agent pools sockets by host and port, so a socket opened for the admin
      // (private allowed) could be reused by an account that isn't, and the lookup check would never run.
      agent: false,
    }, res => {
      res.resume();   // the answer's body isn't needed
      res.on('end', () => {
        clearTimeout(timer);
        if (res.statusCode >= 200 && res.statusCode < 300) resolve();
        else if (res.statusCode >= 300 && res.statusCode < 400) reject(new WebhookError('The URL redirects somewhere else; use the final address'));
        else reject(new WebhookError(`The service answered ${res.statusCode}`));
      });
    });
    const timer = setTimeout(() => req.destroy(new WebhookError('The service took too long to answer')), timeoutMs);
    req.on('error', e => {
      clearTimeout(timer);
      reject(e instanceof WebhookError ? e : new WebhookError(`Couldn’t reach the service (${e.code || e.message})`));
    });
    req.end(body);
  });
}

module.exports = { SERVICES, TIMEOUT_MS, WebhookError, parseWebhookUrl, serviceFor, requestFor, send, isPrivateAddress, isPrivateHost };
