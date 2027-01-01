// Netflix AI 字幕实时翻译 - 预翻译 + 高速双引擎 Background Service Worker

const DEFAULT_SETTINGS = {
  enabled: true,
  displayMode: 'bilingual',
  engineMode: 'hybrid',
  provider: 'deepseek',
  apiBaseUrl: 'https://api.deepseek.com/v1',
  apiKey: '',
  model: 'deepseek-chat',
  fontSize: 28,
  textColor: '#FFD700',
  bgOpacity: 0.65,
  useContext: false
};

const MAX_CACHE_SIZE = 5000;
const fastCache = new Map();
const aiCache = new Map();

let activeAiController = null;
let cachedSettings = { ...DEFAULT_SETTINGS };

async function syncSettings() {
  const stored = await chrome.storage.local.get(Object.keys(DEFAULT_SETTINGS));
  cachedSettings = { ...DEFAULT_SETTINGS, ...stored };
}
syncSettings();

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local') {
    for (const [k, { newValue }] of Object.entries(changes)) {
      cachedSettings[k] = newValue;
    }
  }
});

chrome.runtime.onInstalled.addListener(async () => {
  const stored = await chrome.storage.local.get(Object.keys(DEFAULT_SETTINGS));
  const merged = { ...DEFAULT_SETTINGS, ...stored };
  await chrome.storage.local.set(merged);
  cachedSettings = merged;
});

function normalizeKey(text) {
  return (text || '').replace(/\s+/g, ' ').trim();
}

function getLru(map, key) {
  if (!map.has(key)) return null;
  const val = map.get(key);
  map.delete(key);
  map.set(key, val);
  return val;
}

function setLru(map, key, val) {
  if (map.has(key)) map.delete(key);
  else if (map.size >= MAX_CACHE_SIZE) {
    map.delete(map.keys().next().value);
  }
  map.set(key, val);
}

function resolveChatEndpoint(baseUrl) {
  let url = (baseUrl || '').trim().replace(/\/+$/, '');
  if (!url) return 'https://api.openai.com/v1/chat/completions';
  if (url.endsWith('/chat/completions')) return url;
  if (
    url.endsWith('/v1') ||
    url.endsWith('/v1beta/openai') ||
    url.endsWith('/compatible-mode/v1')
  ) {
    return `${url}/chat/completions`;
  }
  return `${url}/v1/chat/completions`;
}

/**
 * 毫秒级单句/多句极速翻译 (Google GTX)
 */
async function translateFastGtx(text) {
  const norm = normalizeKey(text);
  if (!norm) return '';

  const hit = getLru(fastCache, norm);
  if (hit) return hit;

  const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=zh-CN&dt=t&q=${encodeURIComponent(text.trim())}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3500);

  try {
    const res = await fetch(url, { signal: controller.signal });
    clearTimeout(timer);
    if (!res.ok) throw new Error(`GTX HTTP ${res.status}`);
    const data = await res.json();
    const translated = (data?.[0] || [])
      .map((item) => item?.[0] || '')
      .join('')
      .trim();

    if (translated) {
      setLru(fastCache, norm, translated);
    }
    return translated;
  } catch (err) {
    clearTimeout(timer);
    throw err;
  }
}

/**
 * 批量预翻译多句台词（一次请求翻译未来 8~12 句台词，存入缓存供前端 0ms 读取）
 */
async function pretranslateBatch(lines, settings) {
  const uncachedLines = [];
  const resultsMap = {};

  for (const rawLine of lines) {
    const norm = normalizeKey(rawLine);
    if (!norm) continue;
    const aiKey = `${settings.model}::${norm}`;
    const existing = getLru(aiCache, aiKey) || getLru(fastCache, norm);
    if (existing) {
      resultsMap[norm] = existing;
    } else {
      uncachedLines.push(rawLine);
    }
  }

  if (uncachedLines.length === 0) {
    return resultsMap;
  }

  // 1. 先用并发极速引擎在 ~100ms 内把未来这批台词全部预翻译好
  await Promise.all(
    uncachedLines.map(async (line) => {
      try {
        const norm = normalizeKey(line);
        const fastTrans = await translateFastGtx(line);
        if (fastTrans) {
          resultsMap[norm] = fastTrans;
        }
      } catch (_) {}
    })
  );

  // 2. 如果配置了 AI Key 且不是 fast_only，再用 AI 批量一次精翻整批台词（不仅省 Token，而且上下文极其连贯）
  const endpoint = resolveChatEndpoint(settings.apiBaseUrl);
  const isLocal = endpoint.includes('localhost') || endpoint.includes('127.0.0.1');
  const hasAi = (settings.apiKey || isLocal) && settings.engineMode !== 'fast_only';

  if (hasAi) {
    try {
      const numberedInput = uncachedLines
        .map((line, idx) => `[${idx + 1}] ${line.replace(/\n/g, ' / ')}`)
        .join('\n');

      const headers = { 'Content-Type': 'application/json' };
      if (settings.apiKey) {
        headers['Authorization'] = `Bearer ${settings.apiKey.trim()}`;
      }

      const res = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: settings.model || 'deepseek-chat',
          messages: [
            {
              role: 'system',
              content:
                '将每行带编号的影视台词翻译为地道简体中文。严格保持每行开头的 [编号] 格式，只输出译文，不要合并或遗漏行。'
            },
            { role: 'user', content: numberedInput }
          ],
          temperature: 0.1,
          max_tokens: 800,
          stream: false
        })
      });

      if (res.ok) {
        const data = await res.json();
        const content = (data?.choices?.[0]?.message?.content || '')
          .replace(/<think>[\s\S]*?<\/think>/gi, '')
          .trim();

        const outputLines = content.split('\n');
        for (const outLine of outputLines) {
          const match = outLine.match(/^\[(\d+)\]\s*(.+)$/);
          if (match) {
            const idx = parseInt(match[1], 10) - 1;
            const trans = match[2].replace(/\s*\/\s*/g, '\n').trim();
            if (uncachedLines[idx] && trans) {
              const norm = normalizeKey(uncachedLines[idx]);
              setLru(aiCache, `${settings.model}::${norm}`, trans);
              resultsMap[norm] = trans;
            }
          }
        }
      }
    } catch (_) {}
  }

  return resultsMap;
}

/**
 * 单句 AI 大模型翻译
 */
async function translateWithAI(text, contextList = [], settings, abortSignal) {
  const norm = normalizeKey(text);
  if (!norm) return '';

  const cacheKey = `${settings.model}::${norm}`;
  const cached = getLru(aiCache, cacheKey);
  if (cached) return cached;

  const endpoint = resolveChatEndpoint(settings.apiBaseUrl);
  const isLocal = endpoint.includes('localhost') || endpoint.includes('127.0.0.1');

  if (!settings.apiKey && !isLocal) {
    throw new Error('未配置 API Key');
  }

  const systemPrompt =
    '将影视台词精准口语化翻译为简体中文。只输出中文译文，严禁解释或加引号。';

  let userPrompt = text.trim();
  if (settings.useContext && Array.isArray(contextList) && contextList.length > 0) {
    const ctx = contextList.slice(-2).join(' | ');
    userPrompt = `[前文：${ctx}]\n仅翻译：${text.trim()}`;
  }

  const headers = { 'Content-Type': 'application/json' };
  if (settings.apiKey) {
    headers['Authorization'] = `Bearer ${settings.apiKey.trim()}`;
  }

  const timeoutController = new AbortController();
  const timeoutId = setTimeout(() => timeoutController.abort(), 7500);

  if (abortSignal) {
    abortSignal.addEventListener('abort', () => timeoutController.abort(), { once: true });
  }

  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: settings.model || 'deepseek-chat',
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt }
        ],
        temperature: 0.1,
        max_tokens: 120,
        stream: false
      }),
      signal: timeoutController.signal
    });

    clearTimeout(timeoutId);

    if (!response.ok) {
      let errorDetail = `HTTP ${response.status}`;
      try {
        const errJson = await response.json();
        errorDetail = errJson?.error?.message || errJson?.message || errorDetail;
      } catch (_) {}
      throw new Error(`API 错误 (${errorDetail})`);
    }

    const data = await response.json();
    let translated = data?.choices?.[0]?.message?.content?.trim() || '';
    translated = translated.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
    translated = translated.replace(/^["'「『]|["'」』]$/g, '').trim();

    if (translated) {
      setLru(aiCache, cacheKey, translated);
    }
    return translated;
  } finally {
    clearTimeout(timeoutId);
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // 0. 批量预翻译通道（提前把未来 30~60 秒的字幕翻译好返回给页面内存）
  if (message.type === 'PRETRANSLATE_BATCH') {
    (async () => {
      try {
        if (!cachedSettings.enabled) {
          sendResponse({ success: false });
          return;
        }
        const map = await pretranslateBatch(message.payload?.lines || [], cachedSettings);
        sendResponse({ success: true, translations: map });
      } catch (err) {
        sendResponse({ success: false, error: err.message });
      }
    })();
    return true;
  }

  // 1. 极速翻译通道
  if (message.type === 'FAST_TRANSLATE') {
    (async () => {
      try {
        const text = message.payload?.text || '';
        const norm = normalizeKey(text);
        const aiKey = `${cachedSettings.model}::${norm}`;
        const aiHit = getLru(aiCache, aiKey);
        if (aiHit) {
          sendResponse({ success: true, translatedText: aiHit, source: 'ai_cache' });
          return;
        }
        const fastText = await translateFastGtx(text);
        sendResponse({ success: true, translatedText: fastText, source: 'fast' });
      } catch (err) {
        sendResponse({ success: false, error: err.message });
      }
    })();
    return true;
  }

  // 2. AI 大模型精翻通道
  if (message.type === 'TRANSLATE_SUBTITLE') {
    (async () => {
      try {
        if (!cachedSettings.enabled) {
          sendResponse({ success: false, disabled: true });
          return;
        }

        if (activeAiController) {
          activeAiController.abort();
        }
        activeAiController = new AbortController();

        const translatedText = await translateWithAI(
          message.payload.text,
          message.payload.context || [],
          cachedSettings,
          activeAiController.signal
        );

        sendResponse({
          success: true,
          translatedText,
          source: 'ai'
        });
      } catch (error) {
        if (error && error.name === 'AbortError') {
          sendResponse({ success: false, aborted: true });
          return;
        }
        try {
          const fallback = await translateFastGtx(message.payload?.text || '');
          if (fallback) {
            sendResponse({
              success: true,
              translatedText: fallback,
              source: 'fallback'
            });
            return;
          }
        } catch (_) {}

        sendResponse({
          success: false,
          error: error.message || '翻译超时'
        });
      }
    })();
    return true;
  }

  // 3. 测试 API 连通性
  if (message.type === 'TEST_API_CONNECTION') {
    (async () => {
      try {
        const sample = 'Everything happens for a reason.';
        aiCache.delete(`${message.payload.model}::${normalizeKey(sample)}`);
        const start = Date.now();
        const translatedText = await translateWithAI(sample, [], message.payload, null);
        const latency = Date.now() - start;
        sendResponse({ success: true, translatedText, latency });
      } catch (error) {
        sendResponse({
          success: false,
          error: error.message || '连接失败，请检查 Base URL、API Key 或模型名称'
        });
      }
    })();
    return true;
  }
});
