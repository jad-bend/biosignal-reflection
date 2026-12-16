// Film Clock: forwards the film tab's reports to the study server on this computer, and shows the state on the icon.
//   green ●  following a playing film      grey ‖  paused      red !  the study server isn't answering (npm run dev?)
const SERVER = 'http://localhost:5173';

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  // the film's page asks what session is running (it can't call localhost itself on most sites)
  if (msg?.type === 'session') {
    fetch(`${SERVER}/api/stream/session`)
      .then((r) => r.json())
      .then((s) => reply(s))
      .catch(() => reply({ active: false, offline: true }));
    return true;
  }
  if (msg?.type !== 'clock' || !sender.tab) return;
  const tabId = sender.tab.id;
  fetch(`${SERVER}/api/stream/clock`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(msg.body) })
    .then((r) => {
      if (!r.ok) throw new Error(String(r.status));
      if (msg.body.mark || msg.body.label) return;
      const playing = !msg.body.paused;
      chrome.action.setBadgeText({ tabId, text: playing ? '●' : '‖' });
      chrome.action.setBadgeBackgroundColor({ tabId, color: playing ? '#1f8a4c' : '#777777' });
      chrome.action.setTitle({ tabId, title: `Film Clock: ${playing ? 'following' : 'paused at'} ${fmt(msg.body.t)} · ${msg.body.host}` });
    })
    .catch(() => {
      chrome.action.setBadgeText({ tabId, text: '!' });
      chrome.action.setBadgeBackgroundColor({ tabId, color: '#c0392b' });
      chrome.action.setTitle({ tabId, title: 'Film Clock: the study server is not answering. Is `npm run dev` running?' });
    });
});

function fmt(s) {
  s = Math.max(0, Math.floor(s));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
  return `${h ? `${h}:${String(m).padStart(2, '0')}` : m}:${String(x).padStart(2, '0')}`;
}
