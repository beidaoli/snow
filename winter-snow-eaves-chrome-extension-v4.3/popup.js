const statusEl = document.getElementById('statusMsg');
const autoFrostBtn = document.getElementById('autoFrostBtn');
const soundBtn = document.getElementById('soundBtn');
const roofBtn = document.getElementById('roofBtn');

function updateUI(state) {
  if (!state) return;
  if (typeof state.autoFrost === 'boolean') {
    autoFrostBtn.textContent = state.autoFrost
      ? '冷场自动起雾：智能（播放时不结雾）'
      : '冷场自动起雾：已关闭';
    autoFrostBtn.classList.toggle('active-pill', state.autoFrost);
  }
  if (typeof state.soundOn === 'boolean') {
    soundBtn.textContent = state.soundOn ? '风铃音效：开启' : '风铃音效：静音';
    soundBtn.classList.toggle('active-pill', state.soundOn);
  }
  if (typeof state.showDebugRoofs === 'boolean') {
    roofBtn.classList.toggle('active-pill', state.showDebugRoofs);
  }
}

function sendCmd(cmd) {
  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    const tab = tabs && tabs[0];
    if (!tab || !tab.id) return;
    chrome.tabs.sendMessage(tab.id, { type: 'SNOW_EAVES_CMD', cmd }, (resp) => {
      if (chrome.runtime.lastError) {
        statusEl.style.color = '#b45309';
        statusEl.textContent = '请先刷新一次当前网页（特殊系统页不支持）';
        return;
      }
      if (resp) {
        if (resp.msg) {
          statusEl.style.color = '#0f766e';
          statusEl.textContent = resp.msg;
        }
        updateUI(resp.state);
      }
    });
  });
}

sendCmd('get_status');

document.getElementById('toggleBtn').addEventListener('click', () => sendCmd('toggle'));
document.getElementById('frostBtn').addEventListener('click', () => sendCmd('frost'));
document.getElementById('shedBtn').addEventListener('click', () => sendCmd('shed'));
roofBtn.addEventListener('click', () => sendCmd('debug_roofs'));
soundBtn.addEventListener('click', () => sendCmd('sound'));
autoFrostBtn.addEventListener('click', () => sendCmd('toggle_auto_frost'));
document.getElementById('hostBtn').addEventListener('click', () => sendCmd('toggle_host'));
