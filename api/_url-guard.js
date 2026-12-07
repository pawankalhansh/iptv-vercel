// Stops the server's fetch endpoints from being pointed at private addresses:
// this computer (localhost), the home/office network (192.168.x.x, 10.x.x.x),
// or cloud metadata (169.254.169.254). Public internet addresses work as before.
const dns = require('dns');
const net = require('net');
const http = require('http');
const https = require('https');

function isBlockedIp(ip) {
    if (net.isIPv6(ip)) {
        const v = ip.toLowerCase();
        const mapped = v.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
        if (mapped) return isBlockedIp(mapped[1]);
        return v === '::' || v === '::1' || /^f[cd]/.test(v) || /^fe[89ab]/.test(v) || v.startsWith('ff');
    }
    if (!net.isIPv4(ip)) return true;
    const [a, b] = ip.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224 ||
        (a === 100 && b >= 64 && b <= 127) ||   // carrier-grade NAT
        (a === 169 && b === 254) ||             // link-local, cloud metadata
        (a === 172 && b >= 16 && b <= 31) ||
        (a === 192 && b === 168) ||
        (a === 198 && (b === 18 || b === 19));
}

function hostOf(rawUrl) {
    let u;
    try { u = new URL(rawUrl); } catch (e) { throw new Error('Invalid URL'); }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('Only http(s) URLs are allowed');
    return u.hostname.replace(/^\[|\]$/g, '');
}

// Synchronous check for what can be decided without DNS (IP literals, localhost)
function checkHostSync(host) {
    const h = host.toLowerCase();
    if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) {
        throw new Error('Private addresses are not allowed');
    }
    if (net.isIP(h) && isBlockedIp(h)) throw new Error('Private addresses are not allowed');
}

// Full check before a request: resolves the name and refuses it if any address is private
async function assertPublicUrl(rawUrl) {
    const host = hostOf(rawUrl);
    checkHostSync(host);
    if (net.isIP(host)) return;
    const addrs = await dns.promises.lookup(host, { all: true });
    if (!addrs.length || addrs.some(a => isBlockedIp(a.address))) throw new Error('Private addresses are not allowed');
}

// DNS lookup used by every outgoing axios connection, so a redirect or a DNS change
// after the first check still cannot reach a private address
function safeLookup(hostname, options, callback) {
    if (typeof options === 'function') { callback = options; options = {}; }
    dns.lookup(hostname, { ...options, all: true }, (err, addrs) => {
        if (err) return callback(err);
        const bad = addrs.find(a => isBlockedIp(a.address));
        if (bad) return callback(new Error(`Blocked private address for ${hostname}`));
        if (options.all) return callback(null, addrs);
        callback(null, addrs[0].address, addrs[0].family);
    });
}

function protectAxios(axios) {
    axios.defaults.httpAgent = new http.Agent({ lookup: safeLookup, keepAlive: true });
    axios.defaults.httpsAgent = new https.Agent({ lookup: safeLookup, keepAlive: true });
    // redirects to an IP literal skip DNS, so check those here
    axios.defaults.beforeRedirect = (options) => { checkHostSync(String(options.hostname || '').replace(/^\[|\]$/g, '')); };
}

module.exports = { assertPublicUrl, checkHostSync, hostOf, isBlockedIp, protectAxios };
