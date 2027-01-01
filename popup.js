// Netflix AI 字幕翻译 - Popup 控制脚本

const PROVIDER_PRESETS = {
  deepseek: {
    apiBaseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-chat'
  },
  openai: {
    apiBaseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini'
  },
  qwen: {
    apiBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    model: 'qwen-turbo'
  },
  siliconflow: {
    apiBaseUrl: 'https://api.siliconflow.cn/v1',
    model: 'Qwen/Qwen2.5-7B-Instruct'
  },
  groq: {
    apiBaseUrl: 'https://api.groq.com/openai/v1',
    model: 'llama-3.3-70b-versatile'
  },
  ollama: {
    apiBaseUrl: 'http://localhost:11434/v1',
    model: 'qwen2.5:7b'
  }
};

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

// DOM 引用
const enabledToggle = document.getElementById('enabledToggle');
const displayModeButtons = document.querySelectorAll('#displayModeGroup .seg-btn');
const fontSizeInput = document.getElementById('fontSizeInput');
const fontSizeVal = document.getElementById('fontSizeVal');
const textColorInput = document.getElementById('textColorInput');
const engineModeSelect = document.getElementById('engineModeSelect');
const aiConfigBox = document.getElementById('aiConfigBox');
const providerSelect = document.getElementById('providerSelect');
const apiBaseUrlInput = document.getElementById('apiBaseUrlInput');
const apiKeyInput = document.getElementById('apiKeyInput');
const toggleKeyBtn = document.getElementById('toggleKeyBtn');
const modelInput = document.getElementById('modelInput');
const useContextToggle = document.getElementById('useContextToggle');
const testBtn = document.getElementById('testBtn');
const saveBtn = document.getElementById('saveBtn');
const statusBanner = document.getElementById('statusBanner');

let currentDisplayMode = 'bilingual';

function showStatus(message, type = 'info') {
  statusBanner.textContent = message;
  statusBanner.className = `status-banner ${type}`;
}

function updateDisplayModeUI(mode) {
  currentDisplayMode = mode;
  displayModeButtons.forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.mode === mode);
  });
}

function updateEngineModeVisibility(engineMode) {
  if (engineMode === 'fast_only') {
    aiConfigBox.style.opacity = '0.45';
  } else {
    aiConfigBox.style.opacity = '1';
  }
}

// 读取已保存的配置
async function loadSettings() {
  const stored = await chrome.storage.local.get(Object.keys(DEFAULT_SETTINGS));
  const config = { ...DEFAULT_SETTINGS, ...stored };

  enabledToggle.checked = Boolean(config.enabled);
  updateDisplayModeUI(config.displayMode || 'bilingual');

  fontSizeInput.value = config.fontSize || 28;
  fontSizeVal.textContent = config.fontSize || 28;
  textColorInput.value = config.textColor || '#FFD700';

  engineModeSelect.value = config.engineMode || 'hybrid';
  updateEngineModeVisibility(engineModeSelect.value);

  providerSelect.value = config.provider || 'deepseek';
  apiBaseUrlInput.value = config.apiBaseUrl || '';
  apiKeyInput.value = config.apiKey || '';
  modelInput.value = config.model || '';
  useContextToggle.checked = Boolean(config.useContext);
}

// 收集当前表单数据
function collectFormSettings() {
  return {
    enabled: enabledToggle.checked,
    displayMode: currentDisplayMode,
    engineMode: engineModeSelect.value,
    provider: providerSelect.value,
    apiBaseUrl: apiBaseUrlInput.value.trim(),
    apiKey: apiKeyInput.value.trim(),
    model: modelInput.value.trim(),
    fontSize: Number(fontSizeInput.value) || 28,
    textColor: textColorInput.value || '#FFD700',
    useContext: useContextToggle.checked
  };
}

async function saveImmediatePreference(partial) {
  await chrome.storage.local.set(partial);
}

// 事件绑定
enabledToggle.addEventListener('change', () => {
  saveImmediatePreference({ enabled: enabledToggle.checked });
  showStatus(enabledToggle.checked ? '已开启实时字幕翻译' : '已暂停实时字幕翻译', 'info');
});

displayModeButtons.forEach((btn) => {
  btn.addEventListener('click', () => {
    const mode = btn.dataset.mode;
    updateDisplayModeUI(mode);
    saveImmediatePreference({ displayMode: mode });
    showStatus(
      mode === 'bilingual' ? '已切换为：双语字幕叠加' : '已切换为：仅显示简体中文',
      'info'
    );
  });
});

engineModeSelect.addEventListener('change', () => {
  const mode = engineModeSelect.value;
  updateEngineModeVisibility(mode);
  saveImmediatePreference({ engineMode: mode });
  showStatus('翻译速度模式已实时切换！', 'success');
});

fontSizeInput.addEventListener('input', () => {
  const size = Number(fontSizeInput.value);
  fontSizeVal.textContent = size;
  saveImmediatePreference({ fontSize: size });
});

textColorInput.addEventListener('input', () => {
  saveImmediatePreference({ textColor: textColorInput.value });
});

providerSelect.addEventListener('change', () => {
  const preset = PROVIDER_PRESETS[providerSelect.value];
  if (preset) {
    apiBaseUrlInput.value = preset.apiBaseUrl;
    modelInput.value = preset.model;
  }
});

toggleKeyBtn.addEventListener('click', () => {
  const isPassword = apiKeyInput.type === 'password';
  apiKeyInput.type = isPassword ? 'text' : 'password';
  toggleKeyBtn.textContent = isPassword ? '隐藏' : '显示';
});

saveBtn.addEventListener('click', async () => {
  const data = collectFormSettings();
  await chrome.storage.local.set(data);
  showStatus('✅ 配置已保存并立即生效！', 'success');
});

testBtn.addEventListener('click', async () => {
  const data = collectFormSettings();
  await chrome.storage.local.set(data);

  testBtn.disabled = true;
  testBtn.textContent = '测试中...';
  showStatus('正在请求 AI 模型验证响应延迟...', 'info');

  chrome.runtime.sendMessage(
    {
      type: 'TEST_API_CONNECTION',
      payload: data
    },
    (res) => {
      testBtn.disabled = false;
      testBtn.textContent = '测试 AI 连接';

      if (chrome.runtime.lastError || !res) {
        showStatus('连接异常，请重试', 'error');
        return;
      }

      if (res.success) {
        showStatus(
          `✅ AI 连接成功 (耗时 ${res.latency}ms)\n译文：「${res.translatedText}」`,
          'success'
        );
      } else {
        showStatus(`❌ ${res.error}`, 'error');
      }
    }
  );
});

document.addEventListener('DOMContentLoaded', loadSettings);
