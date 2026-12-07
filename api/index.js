const express = require('express');
const axios = require('axios');
const { assertPublicUrl, checkHostSync } = require('./_url-guard');
require('./_url-guard').protectAxios(axios);
const cors = require('cors');

const app = express();
const PORT = process.env.PORT || 3000;
app.use(cors());
app.use(express.static('public'));
// Every endpoint that fetches a ?url= refuses private addresses (localhost, LAN, cloud metadata)
app.use(['/proxy', '/playlist', '/api/status', '/api/parse-m3u', '/api/scrape', '/api/drm-key'], async (req, res, next) => {
    const raw = req.query.url;
    if (!raw) return next();
    try {
        await assertPublicUrl(String(raw).split('|')[0]);
        next();
    } catch (e) {
        res.status(400).json({ success: false, error: e.message });
    }
});

const DEFAULT_SOURCE = 'https://fcapi.amitbala1993.workers.dev/';

const HEADER_PROFILES = {
    fancode: { 'User-Agent': '@allinonereborn_links', 'Referer': 'https://fancode.com/', 'Origin': 'https://fancode.com', 'Accept': '*/*' },
    default: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/123.0.0.0 Safari/537.36', 'Referer': 'https://www.google.com/', 'Accept': '*/*', 'Accept-Language': 'en-US,en;q=0.9' }
};

function getHeadersForUrl(url, pipePart) {
    let headers = url && url.includes('fancode.com') ? { ...HEADER_PROFILES.fancode } : { ...HEADER_PROFILES.default };
    if (pipePart && pipePart !== 'none') {
        try {
            const cleaned = pipePart.replace(/^pipe=/, '');
            if (cleaned.startsWith('b64:')) {
                const jsonStr = Buffer.from(cleaned.replace(/^b64:/, ''), 'base64').toString('utf-8');
                Object.entries(JSON.parse(jsonStr)).forEach(([k, v]) => {
                    const lk = k.toLowerCase();
                    if (lk === 'user-agent') headers['User-Agent'] = v;
                    else if (lk === 'referer') headers['Referer'] = v;
                    else if (lk === 'cookie') headers['Cookie'] = v;
                    else if (lk === 'origin') headers['Origin'] = v;
                    else headers[k] = v;
                });
            } else {
                const parts = cleaned.split('&');
                for (const part of parts) {
                    const idx = part.indexOf('=');
                    if (idx === -1) continue;
                    const k = part.substring(0, idx).toLowerCase();
                    const v = part.substring(idx + 1);
                    if (k === 'user-agent') headers['User-Agent'] = decodeURIComponent(v);
                    else if (k === 'referer') headers['Referer'] = decodeURIComponent(v);
                    else if (k === 'cookie') headers['Cookie'] = v; // Do not decode cookie, Akamai needs exact %2f
                    else if (k === 'origin') headers['Origin'] = decodeURIComponent(v);
                    else headers[k] = decodeURIComponent(v);
                }
            }
        } catch (e) { console.error('[Header Parse Error]', e.message); }
    }
    return headers;
}

function universalParser(data) {
    const streams = [];
    const seenUrls = new Set();
    const sourceHeaders = (data && typeof data === 'object' && !Array.isArray(data) && data.headers) ? data.headers : {};
    function findStreams(obj) {
        if (!obj || typeof obj !== 'object') return;
        if (Array.isArray(obj)) { obj.forEach(findStreams); return; }
        const streamKeywords = ['stream_url', 'url', 'link', 'm3u8', 'src', 'playback_url', 'live_url'];
        const urlKey = streamKeywords.find(k => { const v = obj[k]; return v && typeof v === 'string' && (v.startsWith('http') || v.includes('.m3u8')); });
        if (urlKey) {
            const rawUrl = obj[urlKey];
            if (!seenUrls.has(rawUrl)) {
                seenUrls.add(rawUrl);
                let finalUrl = rawUrl;
                if (Object.keys(sourceHeaders).length > 0) finalUrl += `|b64:${Buffer.from(JSON.stringify(sourceHeaders)).toString('base64')}`;
                const titleKeys = ['match', 'title', 'name', 'label', 'display_name', 'match_name', 'tournament'];
                const logoKeys = ['image', 'logo', 'thumb', 'poster', 'thumbnail', 'match_logo'];
                const catKeys = ['category', 'genre', 'group', 'type'];
                streams.push({
                    url: finalUrl,
                    name: obj[titleKeys.find(k => obj[k] && typeof obj[k] === 'string')] || 'Unknown Stream',
                    logo: obj[logoKeys.find(k => obj[k] && typeof obj[k] === 'string' && obj[k].startsWith('http'))] || '',
                    group: obj[catKeys.find(k => obj[k] && typeof obj[k] === 'string')] || 'General',
                });
            }
        }
        Object.values(obj).forEach(v => { if (v && typeof v === 'object') findStreams(v); });
    }
    findStreams(data);
    return streams;
}

function parseM3U(content) {
    const streams = []; const lines = content.split('\n'); let cur = null, pH = {}, pD = {};
    lines.forEach(line => {
        line = line.trim();
        if (line.startsWith('#EXTINF:')) { cur = { name: line.split(',').pop().trim() || 'Unknown', logo: (line.match(/tvg-logo="([^"]+)"/) || [])[1] || '', group: (line.match(/group-title="([^"]+)"/) || [])[1] || 'General', url: '', drm: null }; }
        else if (line.startsWith('#EXTVLCOPT:')) { const o = line.replace('#EXTVLCOPT:', '').split('='); if (o.length >= 2) pH[o[0].trim().replace('http-', '')] = o.slice(1).join('=').trim(); }
        else if (line.startsWith('#EXTHTTP:')) { try { Object.assign(pH, JSON.parse(line.replace('#EXTHTTP:', ''))); } catch (e) {} }
        else if (line.startsWith('#KODIPROP:')) { const p = line.replace('#KODIPROP:', '').split('='); if (p.length >= 2) { if (p[0].includes('license_type')) pD.type = p.slice(1).join('=').trim(); if (p[0].includes('license_key')) pD.key = p.slice(1).join('=').trim(); } }
        else if (line.startsWith('http')) {
            let finalUrl = line;
            if (Object.keys(pH).length > 0) finalUrl += `|b64:${Buffer.from(JSON.stringify(pH)).toString('base64')}`;
            if (cur) { cur.url = finalUrl; if (Object.keys(pD).length > 0) cur.drm = { ...pD }; streams.push(cur); cur = null; }
            else streams.push({ name: 'Direct Stream', url: finalUrl, logo: '', group: 'General', drm: Object.keys(pD).length > 0 ? { ...pD } : null });
            pH = {}; pD = {};
        }
    });
    return streams;
}

// CORS preflight handler
app.options('/proxy', (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', '*');
    res.setHeader('Access-Control-Max-Age', '86400');
    res.sendStatus(204);
});

app.all('/proxy', async (req, res) => {
    const targetUrl = req.query.url; const pipe = req.query.pipe || 'none';
    if (!targetUrl) return res.status(400).send('URL required');
    
    const headers = getHeadersForUrl(targetUrl, pipe);
    const method = req.method.toLowerCase() === 'head' ? 'get' : req.method.toLowerCase();
    
    console.log(`[Proxy] ${req.method} ${targetUrl.substring(0, 80)}`);
    console.log(`[Proxy Headers] UA=${(headers['User-Agent']||'').substring(0,30)} Cookie=${headers['Cookie'] ? 'YES('+headers['Cookie'].length+'ch)' : 'NO'} Origin=${headers['Origin']||'none'}`);
    
    try {
        const resp = await axios({
            method,
            url: targetUrl,
            headers,
            responseType: 'arraybuffer',
            timeout: 25000,
            maxRedirects: 10,
            validateStatus: () => true,  // Don't throw on any status
            data: method === 'post' ? req.body : undefined
        });
        
        const content = resp.data;
        const ct = (resp.headers['content-type'] || '').toLowerCase();
        const base = targetUrl.substring(0, targetUrl.lastIndexOf('/') + 1);
        
        console.log(`[Proxy] ← ${resp.status} ${targetUrl.substring(0, 60)}`);
        
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', '*');
        
        // Forward important response headers
        if (resp.headers['content-range']) res.setHeader('Content-Range', resp.headers['content-range']);
        if (resp.headers['accept-ranges']) res.setHeader('Accept-Ranges', resp.headers['accept-ranges']);
        
        // If upstream returned error, forward it directly
        if (resp.status >= 400) {
            res.setHeader('Content-Type', ct || 'text/plain');
            return res.status(resp.status).send(content);
        }
        
        if (targetUrl.includes('.m3u8') || ct.includes('mpegurl') || ct.includes('m3u')) {
            const lines = content.toString('utf8').split('\n').map(line => {
                const t = line.trim(); if (!t) return '';
                if (t.startsWith('#')) return t.replace(/URI="([^"]+)"/g, (_, p) => `URI="${p.startsWith('http') ? p : new URL(p, base).href}"`);
                return t.startsWith('http') ? t : new URL(t, base).href;
            });
            res.setHeader('Content-Type', 'application/x-mpegURL'); return res.send(lines.join('\n'));
        }
        if (targetUrl.includes('.mpd') || ct.includes('dash') || ct.includes('xml')) {
            let xml = content.toString('utf8');
            xml = xml.replace(/<BaseURL>([^<]+)<\/BaseURL>/g, function(match, p1) {
                if (p1.startsWith('http')) return match;
                try { return '<BaseURL>' + new URL(p1, base).href + '</BaseURL>'; }
                catch(e) { return match; }
            });
            if (!xml.includes('<BaseURL>')) {
                xml = xml.replace(/<Period([^>]*)>/, '<Period$1><BaseURL>' + base + '</BaseURL>');
            }
            res.setHeader('Content-Type', 'application/dash+xml');
            return res.send(xml);
        }
        res.setHeader('Content-Type', ct || 'application/octet-stream'); res.send(content);
    } catch (e) {
        console.error(`[Proxy Fail] ${e.message}`);
        res.status(e.response ? e.response.status : 500).send(e.message);
    }
});

app.get('/playlist', async (req, res) => {
    const rawUrl = req.query.url || DEFAULT_SOURCE; const [baseUrl, pipe] = rawUrl.split('|');
    try {
        const resp = await axios.get(baseUrl, { headers: getHeadersForUrl(baseUrl, pipe), timeout: 15000 });
        const streams = universalParser(resp.data);
        let m3u = '#EXTM3U\n';
        streams.forEach((s, i) => { m3u += `#EXTINF:-1 tvg-id="s${i}" tvg-name="${s.name}" tvg-logo="${s.logo}" group-title="${s.group}", ${s.name}\n${s.url}\n\n`; });
        res.setHeader('Content-Type', 'application/x-mpegURL'); res.setHeader('Access-Control-Allow-Origin', '*'); res.send(m3u);
    } catch (e) { res.status(500).send(`Error: ${e.message}`); }
});

app.get('/api/status', async (req, res) => {
    const rawUrl = req.query.url || DEFAULT_SOURCE; const [baseUrl, pipe] = rawUrl.split('|');
    try {
        const resp = await axios.get(baseUrl, { headers: getHeadersForUrl(baseUrl, pipe), timeout: 15000 });
        const streams = universalParser(resp.data);
        res.json({ success: true, total: streams.length, streams });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.get('/api/parse-m3u', async (req, res) => {
    if (!req.query.url) return res.status(400).json({ success: false, error: 'URL required' });
    try {
        const headers = { ...HEADER_PROFILES.default, 'Accept': 'text/plain, */*' };
        const resp = await axios.get(req.query.url, { headers, timeout: 20000, maxRedirects: 10 });
        const content = resp.data;
        if (typeof content === 'object') return res.json({ success: true, total: 0, streams: universalParser(content) });
        const streams = parseM3U(String(content));
        res.json({ success: true, total: streams.length, streams });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});


// DRM Key Proxy — fetches key server-side to avoid CORS
app.get('/api/drm-key', async (req, res) => {
    const keyUrl = req.query.url;
    if (!keyUrl) return res.status(400).json({ error: 'URL required' });
    try {
        const response = await axios.get(keyUrl, {
            headers: { ...HEADER_PROFILES.default },
            timeout: 10000
        });
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Content-Type', 'application/json');
        res.json(response.data);
    } catch (e) {
        console.error('[DRM Key Error]', e.message);
        res.status(500).json({ error: e.message });
    }
});

module.exports = app;
