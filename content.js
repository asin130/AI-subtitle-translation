// Netflix & YouTube AI 字幕实时翻译 - 0ms 零延迟 + 零报错稳健版 Content Script
(() => {
  'use strict';

  const IS_YOUTUBE = location.hostname.includes('youtube.com');
  const IS_NETFLIX = location.hostname.includes('netflix.com');

  const DEFAULT_SETTINGS = {
    enabled: true,
    displayMode: 'bilingual', // 'bilingual' | 'chinese_only'
    engineMode: 'hybrid',     // 'hybrid' | 'fast_only' | 'ai_only'
    apiKey: '',
    fontSize: 28,
    textColor: '#FFD700',
    bgOpacity: 0.65,
    useContext: false
  };

  let settings = { ...DEFAULT_SETTINGS };
  let lastRawSubtitle = '';
  let lastRenderedTranslation = '';
  let currentRequestToken = 0;
  let lastRenderedToken = 0;
  let recentSubtitles = [];
  let overlayEl = null;
  let domObserver = null;
  let fastPollTimer = null;
  let lookaheadTimer = null;
  let aiDebounceTimer = null;
  let contextInvalidated = false;

  // 本地同步译文字典：normalizeKey(原文) -> 简体中文译文
  const localTranslationMap = new Map();

  // 整支视频的时间轴字幕队列 [{ begin, end, text }]
  let interceptedCues = [];
  let pretranslatedIndices = new Set();
  let isPretranslating = false;

  const TRADITIONAL_CHARS_REGEX = /[個們來對時過會裡說後國學麼點體見將間現樣實動發開還進種面問定經頭長心樣語聽見關門書車電馬魚鳥語愛樂]/;
  const JAPANESE_KANA_REGEX = /[\u3040-\u309F\u30A0-\u30FF]/;
  const KOREAN_HANGUL_REGEX = /[\uAC00-\uD7AF\u1100-\u11FF]/;

  // 检查当前扩展上下文是否有效，一旦检测到插件在后台被刷新，立即静默停止当前旧脚本的一切活动
  function isExtensionAlive() {
    if (contextInvalidated) return false;
    try {
      if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.id) {
        return true;
      }
    } catch (_) {}
    shutdownOldInstance();
    return false;
  }

  function shutdownOldInstance() {
    contextInvalidated = true;
    if (domObserver) {
      try {
        domObserver.disconnect();
      } catch (_) {}
      domObserver = null;
    }
    if (fastPollTimer) {
      clearInterval(fastPollTimer);
      fastPollTimer = null;
    }
    if (lookaheadTimer) {
      clearInterval(lookaheadTimer);
      lookaheadTimer = null;
    }
    if (aiDebounceTimer) {
      clearTimeout(aiDebounceTimer);
      aiDebounceTimer = null;
    }
  }

  // 100% 异常安全的 runtime.sendMessage 封装
  function safeSendMessage(message, callback) {
    if (!isExtensionAlive()) return;
    try {
      chrome.runtime.sendMessage(message, (res) => {
        try {
          if (!isExtensionAlive()) return;
          // 显式读取 lastError 避免控制台警告，同时捕获失效异常
          void chrome.runtime.lastError;
          if (typeof callback === 'function') {
            callback(res);
          }
        } catch (_) {
          shutdownOldInstance();
        }
      });
    } catch (_) {
      shutdownOldInstance();
    }
  }

  function normalizeKey(text) {
    return (text || '').replace(/\s+/g, ' ').trim();
  }

  function isAlreadySimplifiedChinese(text) {
    if (!text) return false;
    if (JAPANESE_KANA_REGEX.test(text) || KOREAN_HANGUL_REGEX.test(text)) return false;
    if (TRADITIONAL_CHARS_REGEX.test(text)) return false;
    const stripped = text.replace(/[\s\d\p{P}\p{S}]/gu, '');
    if (!stripped.length) return true;
    const hanMatches = stripped.match(/[\u4E00-\u9FFF]/g) || [];
    return (hanMatches.length / stripped.length) >= 0.65;
  }

  function applyVisualSettings() {
    const root = document.documentElement;
    if (!root) return;
    root.style.setProperty('--nf-ai-font-size', `${settings.fontSize || 28}px`);
    root.style.setProperty('--nf-ai-text-color', settings.textColor || '#FFD700');
    root.style.setProperty('--nf-ai-bg-opacity', String(settings.bgOpacity ?? 0.65));

    if (document.body) {
      if (settings.enabled) {
        document.body.classList.add('nf-ai-translator-active');
      } else {
        document.body.classList.remove('nf-ai-translator-active');
        clearOverlay();
      }
    }
  }

  function ensureOverlayElement() {
    let playerContainer = null;

    if (IS_YOUTUBE) {
      playerContainer =
        document.querySelector('#movie_player') ||
        document.querySelector('.html5-video-player') ||
        document.body;
    } else {
      playerContainer =
        document.querySelector('.watch-video--player-view') ||
        document.querySelector('.NFPlayer') ||
        document.querySelector('.player-timedtext')?.parentElement ||
        document.body;
    }

    if (!overlayEl) {
      overlayEl = document.createElement('div');
      overlayEl.id = 'nf-ai-subtitle-overlay';
    }

    if (playerContainer && overlayEl.parentElement !== playerContainer) {
      playerContainer.appendChild(overlayEl);
    }

    return overlayEl;
  }

  function clearOverlay() {
    if (overlayEl) {
      overlayEl.innerHTML = '';
      overlayEl.style.opacity = '0';
    }
    lastRenderedTranslation = '';
  }

  function renderSubtitle({ originalText, translatedText, errorMsg = '' }) {
    if (!settings.enabled || !originalText) {
      clearOverlay();
      return;
    }

    if (translatedText) {
      lastRenderedTranslation = translatedText;
    }

    // 在新译文返回的几十毫秒过渡期内，如果存在上一帧译文（尤其是 YouTube 逐词滚动时），保持显示不闪断
    const displayCn = translatedText || lastRenderedTranslation || '';
    if (settings.displayMode === 'chinese_only' && !displayCn && !errorMsg) {
      return;
    }

    const container = ensureOverlayElement();
    if (!container) return;
    container.style.opacity = '1';
    container.innerHTML = '';

    const box = document.createElement('div');
    box.className = 'nf-ai-sub-box';

    if (settings.displayMode === 'bilingual') {
      const origDiv = document.createElement('div');
      origDiv.className = 'nf-ai-sub-orig';
      origDiv.textContent = originalText;
      box.appendChild(origDiv);
    }

    if (errorMsg) {
      const errDiv = document.createElement('div');
      errDiv.className = 'nf-ai-sub-error';
      errDiv.textContent = errorMsg;
      box.appendChild(errDiv);
    } else if (displayCn) {
      const cnDiv = document.createElement('div');
      cnDiv.className = 'nf-ai-sub-cn';
      cnDiv.textContent = displayCn;
      box.appendChild(cnDiv);
    }

    container.appendChild(box);
  }

  // 根据当前 <video> 播放秒数直接从已截获的时间轴里精准查找整句台词
  function findCueByCurrentVideoTime() {
    if (!interceptedCues || interceptedCues.length === 0) return '';
    const video = document.querySelector('video');
    if (!video || (video.paused && video.currentTime === 0)) return '';

    // 提前 0.15 秒匹配时间轴，使中文字幕与说话声音完全同步
    const t = video.currentTime + 0.15;

    const activeLines = [];
    for (let i = 0; i < interceptedCues.length; i++) {
      const cue = interceptedCues[i];
      if (t >= cue.begin && t <= cue.end) {
        activeLines.push(cue.text);
      } else if (cue.begin > t + 5) {
        break;
      }
    }

    if (activeLines.length === 0) return '';
    return [...new Set(activeLines)].join('\n').trim();
  }

  function extractNetflixSubtitleText() {
    const timedTextRoot = document.querySelector('.player-timedtext');
    if (!timedTextRoot) return '';

    const containers = timedTextRoot.querySelectorAll('.player-timedtext-text-container');
    if (!containers || containers.length === 0) return '';

    const lines = [];
    containers.forEach((container) => {
      const clone = container.cloneNode(true);
      clone.querySelectorAll('br').forEach((br) => br.replaceWith('\n'));
      const raw = (clone.textContent || '')
        .split('\n')
        .map((line) => line.replace(/\s+/g, ' ').trim())
        .filter(Boolean)
        .join('\n');
      if (raw) lines.push(raw);
    });

    const uniqueLines = [...new Set(lines)];
    return uniqueLines.join('\n').trim();
  }

  function extractYouTubeSubtitleText() {
    const captionContainer = document.querySelector('.ytp-caption-window-container');
    const hasActiveDomCaption =
      captionContainer && captionContainer.querySelectorAll('.ytp-caption-segment').length > 0;

    // 如果已截获完整时间轴，且当前播放器开启了字幕，优先使用时间轴整句驱动（0ms 命中预翻译，不随逐词跳动）
    if (interceptedCues.length > 0 && hasActiveDomCaption) {
      const timeCue = findCueByCurrentVideoTime();
      if (timeCue) return timeCue;
    }

    if (!captionContainer) return '';
    const windows = captionContainer.querySelectorAll('.caption-window');
    if (!windows || windows.length === 0) return '';

    const lines = [];
    windows.forEach((win) => {
      if (win.style && win.style.display === 'none') return;
      // 按视觉行 (.caption-visual-line) 提取，对于 2 行滚动的自动字幕只取最新正在说的最后一行，避免旧行粘连导致重复翻译
      const visualLines = win.querySelectorAll('.caption-visual-line');
      if (visualLines && visualLines.length > 0) {
        const lastVisualLine = visualLines[visualLines.length - 1];
        const segs = lastVisualLine.querySelectorAll('.ytp-caption-segment');
        const parts = [];
        segs.forEach((s) => {
          const t = (s.textContent || '').replace(/\s+/g, ' ').trim();
          if (t) parts.push(t);
        });
        if (parts.length > 0) {
          lines.push(parts.join(' '));
        }
      } else {
        const segments = win.querySelectorAll('.ytp-caption-segment');
        if (segments && segments.length > 0) {
          const segParts = [];
          segments.forEach((seg) => {
            const t = (seg.textContent || '').replace(/\s+/g, ' ').trim();
            if (t) segParts.push(t);
          });
          if (segParts.length > 0) lines.push(segParts.join(' '));
        }
      }
    });

    const uniqueLines = [...new Set(lines)];
    return uniqueLines.join('\n').trim();
  }

  function extractCurrentPlatformSubtitle() {
    if (IS_YOUTUBE) return extractYouTubeSubtitleText();
    if (IS_NETFLIX) return extractNetflixSubtitleText() || findCueByCurrentVideoTime();
    return '';
  }

  // 后台高速预翻译调度器：提前把未来 120 秒内的台词批量翻译好存入 localTranslationMap
  function scheduleLookaheadPretranslation() {
    if (!isExtensionAlive()) return;
    if (!settings.enabled || isPretranslating || interceptedCues.length === 0) return;

    const video = document.querySelector('video');
    const currentTime = video ? video.currentTime : 0;

    const batchLines = [];
    const batchIndices = [];

    for (let i = 0; i < interceptedCues.length; i++) {
      if (pretranslatedIndices.has(i)) continue;
      const cue = interceptedCues[i];
      if (cue.end >= currentTime - 1 && cue.begin <= currentTime + 120) {
        const norm = normalizeKey(cue.text);
        if (norm && !localTranslationMap.has(norm) && !isAlreadySimplifiedChinese(cue.text)) {
          batchLines.push(cue.text);
          batchIndices.push(i);
          if (batchLines.length >= 18) break;
        } else {
          pretranslatedIndices.add(i);
        }
      }
    }

    if (batchLines.length === 0) return;

    isPretranslating = true;
    batchIndices.forEach((idx) => pretranslatedIndices.add(idx));

    safeSendMessage(
      {
        type: 'PRETRANSLATE_BATCH',
        payload: { lines: batchLines }
      },
      (res) => {
        isPretranslating = false;
        if (res && res.success && res.translations) {
          for (const [normKey, cnText] of Object.entries(res.translations)) {
            localTranslationMap.set(normKey, cnText);
          }
          if (lastRawSubtitle) {
            const currentNorm = normalizeKey(lastRawSubtitle);
            if (localTranslationMap.has(currentNorm)) {
              renderSubtitle({
                originalText: lastRawSubtitle,
                translatedText: localTranslationMap.get(currentNorm)
              });
            }
          }
          scheduleLookaheadPretranslation();
        }
      }
    );
  }

  window.addEventListener('message', (event) => {
    if (!isExtensionAlive()) return;
    if (event.data?.source !== 'NF_AI_SUB_INTERCEPTOR') return;
    if (event.data?.type === 'SUBTITLE_TRACK_LOADED' && Array.isArray(event.data.cues)) {
      interceptedCues = event.data.cues;
      pretranslatedIndices.clear();
      scheduleLookaheadPretranslation();
      handleSubtitleChange();
    }
  });

  function handleSubtitleChange() {
    if (!isExtensionAlive() || !settings.enabled) return;

    const currentText = extractCurrentPlatformSubtitle();

    if (!currentText) {
      if (lastRawSubtitle !== '') {
        lastRawSubtitle = '';
        currentRequestToken++;
        clearOverlay();
      }
      return;
    }

    if (currentText === lastRawSubtitle) {
      return;
    }

    // 如果新字幕不是上一句的前缀延续（即切换到了全新的一句话），清空旧译文占位
    const prevNorm = normalizeKey(lastRawSubtitle);
    const normKey = normalizeKey(currentText);
    if (!prevNorm || !normKey.startsWith(prevNorm)) {
      lastRenderedTranslation = '';
    }

    lastRawSubtitle = currentText;
    const token = ++currentRequestToken;

    // 1. 原字幕已是简体中文 -> 0ms 直接显示
    if (isAlreadySimplifiedChinese(currentText)) {
      lastRenderedToken = token;
      renderSubtitle({
        originalText: currentText,
        translatedText: currentText
      });
      return;
    }

    // 2. 预翻译缓存命中 -> 0.00ms 同帧立即显示中文！
    if (localTranslationMap.has(normKey)) {
      lastRenderedToken = token;
      renderSubtitle({
        originalText: currentText,
        translatedText: localTranslationMap.get(normKey)
      });
      scheduleLookaheadPretranslation();
      return;
    }

    // 3. 立即渲染原文（若为同一句滚动扩展则平滑保留当前已译出的前半句中文，绝不闪断）
    renderSubtitle({
      originalText: currentText,
      translatedText: lastRenderedTranslation
    });

    scheduleLookaheadPretranslation();
    dispatchTranslationRequests(currentText, normKey, token);
  }

  function dispatchTranslationRequests(currentText, normKey, token) {
    if (!isExtensionAlive()) return;

    const mode = settings.engineMode || 'hybrid';
    const hasApiKey = Boolean((settings.apiKey || '').trim());

    // 第一阶段：毫秒级极速翻译（不因后续蹦字而丢弃，只要 token >= lastRenderedToken 立即上屏！）
    if (mode === 'hybrid' || mode === 'fast_only' || !hasApiKey) {
      safeSendMessage(
        {
          type: 'FAST_TRANSLATE',
          payload: { text: currentText }
        },
        (fastRes) => {
          if (fastRes && fastRes.success && fastRes.translatedText) {
            localTranslationMap.set(normKey, fastRes.translatedText);
            if (token >= lastRenderedToken) {
              lastRenderedToken = token;
              renderSubtitle({
                originalText: lastRawSubtitle || currentText,
                translatedText: fastRes.translatedText
              });
            }
          }
        }
      );
    }

    if (mode === 'fast_only' || !hasApiKey) {
      return;
    }

    // 第二阶段：AI 精翻（对连续蹦字做 180ms 稳定收敛后再发 AI 请求，防止每个单词互相 abort）
    if (aiDebounceTimer) clearTimeout(aiDebounceTimer);
    aiDebounceTimer = setTimeout(() => {
      if (!isExtensionAlive() || token !== currentRequestToken) return;

      const contextSnapshot = [...recentSubtitles];
      if (recentSubtitles[recentSubtitles.length - 1] !== currentText) {
        recentSubtitles.push(currentText);
        if (recentSubtitles.length > 3) recentSubtitles.shift();
      }

      safeSendMessage(
        {
          type: 'TRANSLATE_SUBTITLE',
          payload: {
            text: currentText,
            context: contextSnapshot
          }
        },
        (aiRes) => {
          if (!aiRes) return;
          if (aiRes.success && aiRes.translatedText) {
            localTranslationMap.set(normKey, aiRes.translatedText);
            if (token >= lastRenderedToken) {
              lastRenderedToken = token;
              renderSubtitle({
                originalText: lastRawSubtitle || currentText,
                translatedText: aiRes.translatedText
              });
            }
          } else if (mode === 'ai_only' && aiRes.error && token === currentRequestToken) {
            renderSubtitle({
              originalText: currentText,
              translatedText: '',
              errorMsg: aiRes.error
            });
          }
        }
      );
    }, IS_YOUTUBE ? 180 : 20);
  }

  function startSubtitleObserver() {
    if (domObserver) {
      domObserver.disconnect();
    }

    let rafId = null;
    domObserver = new MutationObserver((mutations) => {
      if (!isExtensionAlive() || !settings.enabled) return;

      let relevant = false;
      for (const m of mutations) {
        if (overlayEl && (m.target === overlayEl || overlayEl.contains(m.target))) {
          continue;
        }
        relevant = true;
        break;
      }
      if (!relevant) return;

      if (rafId) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(handleSubtitleChange);
    });

    if (document.body) {
      domObserver.observe(document.body, {
        childList: true,
        subtree: true,
        characterData: true
      });
    }

    if (fastPollTimer) clearInterval(fastPollTimer);
    fastPollTimer = setInterval(() => {
      if (isExtensionAlive() && settings.enabled && document.body) {
        handleSubtitleChange();
      }
    }, 50);

    if (lookaheadTimer) clearInterval(lookaheadTimer);
    lookaheadTimer = setInterval(() => {
      if (isExtensionAlive() && settings.enabled) {
        scheduleLookaheadPretranslation();
      }
    }, 1000);
  }

  async function init() {
    if (!isExtensionAlive()) return;

    try {
      const stored = await chrome.storage.local.get(Object.keys(DEFAULT_SETTINGS));
      if (!isExtensionAlive()) return;
      settings = { ...DEFAULT_SETTINGS, ...stored };
    } catch (_) {
      shutdownOldInstance();
      return;
    }

    if (document.body) {
      applyVisualSettings();
      startSubtitleObserver();
    } else {
      window.addEventListener('DOMContentLoaded', () => {
        if (!isExtensionAlive()) return;
        applyVisualSettings();
        startSubtitleObserver();
      });
    }

    try {
      chrome.storage.onChanged.addListener((changes, areaName) => {
        if (!isExtensionAlive() || areaName !== 'local') return;

        let needReRender = false;
        for (const [key, { newValue }] of Object.entries(changes)) {
          settings[key] = newValue;
          if (
            [
              'enabled',
              'displayMode',
              'engineMode',
              'fontSize',
              'textColor',
              'bgOpacity'
            ].includes(key)
          ) {
            needReRender = true;
          }
        }

        applyVisualSettings();

        if (needReRender && settings.enabled) {
          const saved = lastRawSubtitle;
          lastRawSubtitle = '';
          if (saved) handleSubtitleChange();
        }
      });
    } catch (_) {
      shutdownOldInstance();
    }
  }

  init();
})();
