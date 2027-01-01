// Netflix & YouTube 底层字幕流拦截器 (运行在 MAIN world，绕过 YouTube TrustedTypes CSP，零报错)
(() => {
  'use strict';

  try {
    if (window.__nfAiSubInterceptorInstalled) return;
    window.__nfAiSubInterceptorInstalled = true;

    let lastLoadedYtUrl = '';

    function broadcastCues(cues, platform = 'unknown') {
      if (!cues || cues.length === 0) return;
      try {
        window.postMessage(
          {
            source: 'NF_AI_SUB_INTERCEPTOR',
            type: 'SUBTITLE_TRACK_LOADED',
            platform,
            cues
          },
          '*'
        );
      } catch (_) {}
    }

    /**
     * 规范化 YouTube 字幕时间轴：
     * YouTube 自动生成字幕 (ASR) 的两条连续事件时间往往重叠（上一行停留时间覆盖到下一行开始后）。
     * 将上一句的 end 截断到下一句的 begin，确保按 video.currentTime 查表时 100% 精准切换！
     */
    function normalizeYouTubeCues(rawCues) {
      if (!rawCues || rawCues.length === 0) return [];
      const sorted = rawCues
        .filter((c) => c && c.text && c.text.trim())
        .sort((a, b) => a.begin - b.begin);

      const cleaned = [];
      for (let i = 0; i < sorted.length; i++) {
        const cur = { ...sorted[i] };
        if (cleaned.length > 0 && cleaned[cleaned.length - 1].text === cur.text) {
          cleaned[cleaned.length - 1].end = Math.max(cleaned[cleaned.length - 1].end, cur.end);
          continue;
        }
        if (i + 1 < sorted.length && cur.end > sorted[i + 1].begin) {
          cur.end = sorted[i + 1].begin;
        }
        if (cur.end - cur.begin > 0.04) {
          cleaned.push(cur);
        }
      }
      return cleaned;
    }

    // ==================== 1. 解析 Netflix TTML / DFXP / XML 与 YouTube XML/SRV3 字幕 ====================
    function parseSubtitleXml(xmlText) {
      if (
        !xmlText ||
        (!xmlText.includes('<p ') && !xmlText.includes('<tt') && !xmlText.includes('<text '))
      ) {
        return [];
      }

      try {
        const parser = new DOMParser();
        const doc = parser.parseFromString(xmlText, 'text/xml');

        // YouTube XML / SRV3 格式
        const ytTextNodes = doc.querySelectorAll('transcript > text, timedtext > body > p');
        if (ytTextNodes && ytTextNodes.length > 0 && !doc.querySelector('tt')) {
          const rawCues = [];
          ytTextNodes.forEach((node) => {
            const text = (node.textContent || '').replace(/\s+/g, ' ').trim();
            if (!text) return;
            if (node.hasAttribute('t')) {
              const begin = (parseFloat(node.getAttribute('t')) || 0) / 1000;
              const dur = (parseFloat(node.getAttribute('d')) || 3000) / 1000;
              rawCues.push({ begin, end: begin + dur, text });
            } else {
              const begin = parseFloat(node.getAttribute('start')) || 0;
              const dur = parseFloat(node.getAttribute('dur')) || 3;
              rawCues.push({ begin, end: begin + dur, text });
            }
          });
          if (rawCues.length > 0) return normalizeYouTubeCues(rawCues);
        }

        // Netflix TTML 格式
        const pNodes = doc.querySelectorAll('p');
        if (!pNodes || pNodes.length === 0) return [];

        const ttRoot = doc.querySelector('tt');
        const tickRateAttr =
          ttRoot?.getAttribute('ttp:tickRate') || ttRoot?.getAttribute('tickRate');
        const tickRate = tickRateAttr ? parseFloat(tickRateAttr) : 10000000;

        function parseTime(raw) {
          if (!raw) return 0;
          if (raw.endsWith('t')) {
            return parseFloat(raw.slice(0, -1)) / tickRate;
          }
          const parts = raw.split(':');
          if (parts.length >= 3) {
            const h = parseFloat(parts[0]) || 0;
            const m = parseFloat(parts[1]) || 0;
            const s = parseFloat(parts[2].replace(',', '.')) || 0;
            return h * 3600 + m * 60 + s;
          }
          return parseFloat(raw) || 0;
        }

        const cues = [];
        pNodes.forEach((p) => {
          const clone = p.cloneNode(true);
          clone.querySelectorAll('br').forEach((br) => br.replaceWith('\n'));
          const text = (clone.textContent || '')
            .split('\n')
            .map((line) => line.replace(/\s+/g, ' ').trim())
            .filter(Boolean)
            .join('\n')
            .trim();

          if (!text) return;

          const begin = parseTime(p.getAttribute('begin'));
          const end = parseTime(p.getAttribute('end'));
          cues.push({ begin, end, text });
        });

        return cues;
      } catch (_) {
        return [];
      }
    }

    // ==================== 2. 解析 YouTube JSON3 (/api/timedtext?fmt=json3) 字幕 ====================
    function parseYouTubeJson3(jsonText) {
      if (!jsonText || !jsonText.includes('"events"')) return [];
      try {
        const data = JSON.parse(jsonText);
        if (!Array.isArray(data.events)) return [];

        const rawCues = [];
        for (const ev of data.events) {
          if (!Array.isArray(ev.segs)) continue;
          const text = ev.segs
            .map((s) => s.utf8 || '')
            .join('')
            .replace(/\n+/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
          if (!text) continue;

          const begin = (ev.tStartMs || 0) / 1000;
          const dur = (ev.dDurationMs || 3500) / 1000;
          rawCues.push({
            begin,
            end: begin + dur,
            text
          });
        }
        return normalizeYouTubeCues(rawCues);
      } catch (_) {
        return [];
      }
    }

    function inspectAndBroadcast(url, bodyText) {
      if (!bodyText || typeof bodyText !== 'string') return;
      const urlStr = String(url || '');

      if (urlStr.includes('/api/timedtext') || bodyText.includes('"wireMagic"')) {
        const ytJsonCues = parseYouTubeJson3(bodyText);
        if (ytJsonCues.length > 0) {
          broadcastCues(ytJsonCues, 'youtube');
          return;
        }
        const ytXmlCues = parseSubtitleXml(bodyText);
        if (ytXmlCues.length > 0) {
          broadcastCues(ytXmlCues, 'youtube');
          return;
        }
      }

      if (bodyText.includes('<tt') || bodyText.includes('http://www.w3.org/ns/ttml')) {
        const nfCues = parseSubtitleXml(bodyText);
        if (nfCues.length > 0) {
          broadcastCues(nfCues, 'netflix');
        }
      }
    }

    const originalFetch = window.fetch;

    // ==================== 3. 从 Performance 资源记录或 Player 对象主动获取已加载的 YouTube 字幕 URL ====================
    async function recoverExistingYouTubeTimedText() {
      if (!location.hostname.includes('youtube.com')) return;
      try {
        // 方法 A: 从浏览器 PerformanceResourceTiming 中直接找到 YouTube 播放器最近一次请求的完整签名 /api/timedtext URL（含 pot 令牌）
        if (window.performance && typeof window.performance.getEntriesByType === 'function') {
          const resources = window.performance.getEntriesByType('resource') || [];
          for (let i = resources.length - 1; i >= 0; i--) {
            const name = resources[i]?.name || '';
            if (name.includes('/api/timedtext') && !name.includes('__nf_ai_clone=1')) {
              if (name !== lastLoadedYtUrl) {
                lastLoadedYtUrl = name;
                const sep = name.includes('?') ? '&' : '?';
                const res = await originalFetch(`${name}${sep}__nf_ai_clone=1`);
                if (res.ok) {
                  const txt = await res.text();
                  inspectAndBroadcast(name, txt);
                  return;
                }
              }
              break;
            }
          }
        }
      } catch (_) {}
    }

    if (location.hostname.includes('youtube.com')) {
      window.addEventListener('yt-navigate-finish', () => {
        lastLoadedYtUrl = '';
        setTimeout(recoverExistingYouTubeTimedText, 400);
      });
      setTimeout(recoverExistingYouTubeTimedText, 300);
      setInterval(recoverExistingYouTubeTimedText, 2000);
    }

    // 1. 仅对疑似字幕请求拦截 fetch，绝不克隆大体积音视频流
    if (typeof originalFetch === 'function') {
      window.fetch = async function (...args) {
        const response = await originalFetch.apply(this, args);
        try {
          const reqUrl = typeof args[0] === 'string' ? args[0] : args[0]?.url || '';
          if (reqUrl.includes('__nf_ai_clone=1')) return response;

          const isYoutubeSub = reqUrl.includes('/api/timedtext');
          const contentType = (response.headers?.get('content-type') || '').toLowerCase();
          const contentLength = parseInt(response.headers?.get('content-length') || '0', 10);

          const isPotentialNetflixSub =
            location.hostname.includes('netflix.com') &&
            !contentType.includes('video') &&
            !contentType.includes('audio') &&
            !reqUrl.includes('/range/') &&
            contentLength < 1500000;

          if (isYoutubeSub || isPotentialNetflixSub) {
            if (isYoutubeSub) lastLoadedYtUrl = reqUrl;
            const cloned = response.clone();
            cloned
              .text()
              .then((txt) => inspectAndBroadcast(reqUrl, txt))
              .catch(() => {});
          }
        } catch (_) {}
        return response;
      };
    }

    // 2. 安全拦截 XMLHttpRequest 请求
    const originalOpen = XMLHttpRequest.prototype.open;
    const originalSend = XMLHttpRequest.prototype.send;

    XMLHttpRequest.prototype.open = function (method, url, ...rest) {
      try {
        this._interceptUrl = String(url || '');
      } catch (_) {}
      return originalOpen.call(this, method, url, ...rest);
    };

    XMLHttpRequest.prototype.send = function (...args) {
      try {
        this.addEventListener('load', function () {
          try {
            const url = this._interceptUrl || '';
            if (url.includes('/videoplayback') || url.includes('/range/')) return;

            if (url.includes('/api/timedtext')) {
              lastLoadedYtUrl = url;
            }

            let txt = '';
            const rType = this.responseType;
            if (rType === '' || rType === 'text') {
              txt = this.responseText;
            } else if (rType === 'json' && this.response) {
              txt = JSON.stringify(this.response);
            } else if (rType === 'arraybuffer' && this.response instanceof ArrayBuffer) {
              if (this.response.byteLength > 0 && this.response.byteLength < 1024 * 1024) {
                txt = new TextDecoder('utf-8').decode(this.response);
              }
            }
            if (txt) {
              inspectAndBroadcast(url, txt);
            }
          } catch (_) {}
        });
      } catch (_) {}
      return originalSend.apply(this, args);
    };
  } catch (_) {}
})();
