(function () {
  'use strict';

  const PROFILE_PREFIX = 'loop-revisited-profile:';

  document.addEventListener('DOMContentLoaded', () => {
    document.querySelectorAll('.lr-app').forEach((root) => initLoopRevisited(root));
  });

  function initLoopRevisited(root) {
    const params = new URLSearchParams(window.location.search);
    const serverUrl = normalizeServerUrl(root.dataset.server || window.LOOP_REVISITED_SERVER_URL || window.location.origin || 'http://localhost:4000');
    const roomId = (root.dataset.room || params.get('room') || 'main').trim() || 'main';
    const profileKey = PROFILE_PREFIX + serverUrl + ':' + roomId;

    let socket = null;
    let state = null;
    let library = [];
    let meId = null;
    let joined = false;
    let wantsJoin = false;
    let soundEnabled = false;
    let lastStateReceivedAt = Date.now();
    let currentAudioKey = null;
    let progressTimer = null;
    let profile = loadProfile(profileKey);

    root.innerHTML = renderShell(roomId, serverUrl, profile);

    const els = {
      status: root.querySelector('[data-lr-status]'),
      usersCount: root.querySelector('[data-lr-users-count]'),
      djsCount: root.querySelector('[data-lr-djs-count]'),
      name: root.querySelector('[data-lr-name]'),
      avatar: root.querySelector('[data-lr-avatar]'),
      avatarPreview: root.querySelector('[data-lr-avatar-preview]'),
      join: root.querySelector('[data-lr-join]'),
      uploadForm: root.querySelector('[data-lr-upload-form]'),
      uploadTitle: root.querySelector('[data-lr-upload-title]'),
      uploadArtist: root.querySelector('[data-lr-upload-artist]'),
      uploadTrack: root.querySelector('[data-lr-upload-track]'),
      uploadAutoQueue: root.querySelector('[data-lr-upload-autoqueue]'),
      uploadStatus: root.querySelector('[data-lr-upload-status]'),
      search: root.querySelector('[data-lr-search]'),
      slots: root.querySelector('[data-lr-slots]'),
      now: root.querySelector('[data-lr-now]'),
      progress: root.querySelector('[data-lr-progress]'),
      reactions: root.querySelector('[data-lr-reactions]'),
      audience: root.querySelector('[data-lr-audience]'),
      library: root.querySelector('[data-lr-library]'),
      queue: root.querySelector('[data-lr-queue]'),
      messages: root.querySelector('[data-lr-messages]'),
      chatForm: root.querySelector('[data-lr-chat-form]'),
      chatInput: root.querySelector('[data-lr-chat-input]'),
      audio: root.querySelector('[data-lr-audio]'),
      toast: root.querySelector('[data-lr-toast]'),
    };

    els.name.value = profile.name || '';
    renderAvatarPreview();
    bindEvents();
    renderAll();
    connectSocket();
    loadLibrary();
    progressTimer = window.setInterval(() => {
      updateProgress();
      syncAudioWithState(false);
    }, 900);

    window.addEventListener('beforeunload', () => {
      if (progressTimer) window.clearInterval(progressTimer);
    });

    function bindEvents() {
      els.join.addEventListener('click', () => {
        profile.name = (els.name.value || '').trim() || randomName();
        persistProfile();
        wantsJoin = true;
        soundEnabled = true;
        joinRoom();
        syncAudioWithState(true);
      });

      els.name.addEventListener('change', () => {
        profile.name = (els.name.value || '').trim() || randomName();
        persistProfile();
        if (joined && socket && socket.connected) socket.emit('updateProfile', profilePayload());
        renderAvatarPreview();
      });

      els.avatar.addEventListener('change', handleAvatarUpload);
      els.uploadForm.addEventListener('submit', handleTrackUpload);
      els.search.addEventListener('input', renderLibrary);
      els.chatForm.addEventListener('submit', (event) => {
        event.preventDefault();
        const text = (els.chatInput.value || '').trim();
        if (!text) return;
        if (!joined) return showToast('先进入房间，再聊天。');
        socket.emit('chatMessage', { text });
        els.chatInput.value = '';
      });

      root.addEventListener('click', (event) => {
        const button = event.target.closest('[data-action]');
        if (!button || !root.contains(button)) return;
        const action = button.dataset.action;

        if (action === 'take-slot') {
          if (!joined) return showToast('先进入房间，再上 DJ 台。');
          socket.emit('takeDjSlot', { slotIndex: Number(button.dataset.slot) });
        }

        if (action === 'leave-slot') {
          if (!joined) return;
          socket.emit('leaveDjSlot');
        }

        if (action === 'enqueue') {
          if (!joined) return showToast('先进入房间，再加入候播。');
          socket.emit('enqueueTrack', { trackId: button.dataset.trackId });
        }

        if (action === 'remove-queued') {
          if (!joined) return;
          socket.emit('removeQueuedTrack', { queueId: button.dataset.queueId });
        }

        if (action === 'reaction') {
          if (!joined) return showToast('先进入房间，再互动。');
          socket.emit('reaction', { type: button.dataset.reaction });
        }

        if (action === 'skip-current') {
          if (!joined) return;
          socket.emit('skipCurrent');
        }

        if (action === 'enable-sound') {
          soundEnabled = true;
          syncAudioWithState(true);
          showToast('声音已开启。浏览器如果仍然拦截，请再点一次播放/启用声音。');
        }
      });
    }

    function connectSocket() {
      setStatus('正在连接 Node 服务……', false);
      loadSocketIo(serverUrl)
        .then(() => {
          const socketConfig = getSocketConfig(serverUrl);
          socket = window.io(socketConfig.origin, {
            path: socketConfig.path,
            transports: ['websocket', 'polling'],
            withCredentials: false,
          });

          socket.on('connect', () => {
            setStatus('已连接', true);
            if (wantsJoin) joinRoom();
          });

          socket.on('disconnect', () => {
            setStatus('连接断开，正在等待重连', false);
            joined = false;
            meId = null;
            renderAll();
          });

          socket.on('connect_error', (error) => {
            setStatus('连接失败', false);
            showToast('连不上 Loop Revisited Node 服务：' + (error && error.message ? error.message : '未知错误'));
          });

          socket.on('joinedRoom', (payload) => {
            meId = payload.userId;
            joined = true;
            setStatus('已进入房间', true);
            renderAll();
          });

          socket.on('roomState', (payload) => {
            state = payload;
            lastStateReceivedAt = Date.now();
            renderAll();
            syncAudioWithState(true);
          });

          socket.on('libraryUpdated', (payload) => {
            library = Array.isArray(payload.tracks) ? payload.tracks : [];
            renderLibrary();
          });

          socket.on('toast', (payload) => {
            showToast(payload && payload.text ? payload.text : '操作失败。');
          });
        })
        .catch((error) => {
          setStatus('Socket.IO 客户端加载失败', false);
          showToast('无法从 Node 服务加载 Socket.IO 客户端：' + error.message);
        });
    }

    function joinRoom() {
      if (!socket || !socket.connected) {
        showToast('正在连接 Node 服务，连接成功后会自动进入房间。');
        return;
      }
      socket.emit('joinRoom', profilePayload());
    }

    function profilePayload() {
      return {
        roomId,
        name: profile.name || randomName(),
        avatarUrl: profile.avatarUrl || '',
      };
    }

    async function loadLibrary() {
      try {
        const data = await fetchJson(serverUrl + '/api/tracks');
        library = Array.isArray(data.tracks) ? data.tracks : [];
        renderLibrary();
      } catch (error) {
        showToast('曲库加载失败：' + error.message);
      }
    }

    async function handleAvatarUpload(event) {
      const file = event.target.files && event.target.files[0];
      if (!file) return;
      if (!file.type.startsWith('image/')) return showToast('头像请选择图片文件。');

      const formData = new FormData();
      formData.append('avatar', file);
      try {
        showToast('头像上传中……');
        const data = await fetchJson(serverUrl + '/api/upload-avatar', { method: 'POST', body: formData });
        profile.avatarUrl = data.url;
        persistProfile();
        renderAvatarPreview();
        if (joined && socket && socket.connected) socket.emit('updateProfile', profilePayload());
        showToast('头像已更新。');
      } catch (error) {
        showToast('头像上传失败：' + error.message);
      } finally {
        event.target.value = '';
      }
    }

    async function handleTrackUpload(event) {
      event.preventDefault();
      const file = els.uploadTrack.files && els.uploadTrack.files[0];
      if (!file) return showToast('先选择一首 mp3 或其他音频文件。');

      const title = (els.uploadTitle.value || '').trim() || stripFileExt(file.name);
      const artist = (els.uploadArtist.value || '').trim() || 'Unknown Artist';

      els.uploadStatus.textContent = '读取音频时长……';
      const durationMs = await getAudioDurationMs(file).catch(() => 180000);
      const formData = new FormData();
      formData.append('track', file);
      formData.append('title', title);
      formData.append('artist', artist);
      formData.append('durationMs', String(durationMs || 180000));

      try {
        els.uploadStatus.textContent = '上传中……';
        const data = await fetchJson(serverUrl + '/api/upload-track', { method: 'POST', body: formData });
        els.uploadStatus.textContent = '上传成功。';
        els.uploadTitle.value = '';
        els.uploadArtist.value = '';
        els.uploadTrack.value = '';
        if (data.track) {
          library = [data.track].concat(library.filter((track) => track.id !== data.track.id));
          renderLibrary();
          if (els.uploadAutoQueue.checked && joined && socket && socket.connected) {
            socket.emit('enqueueTrack', { trackId: data.track.id });
          }
        }
      } catch (error) {
        els.uploadStatus.textContent = '上传失败。';
        showToast('上传失败：' + error.message);
      }
    }

    function persistProfile() {
      try {
        window.localStorage.setItem(profileKey, JSON.stringify(profile));
      } catch (error) {
        // Ignore storage errors; the app can still work without persistence.
      }
    }

    function renderAvatarPreview() {
      els.avatarPreview.innerHTML = avatarHtml(profile.name || 'Me', profile.avatarUrl, 'lr-avatar--small');
    }

    function renderAll() {
      const hasMusic = Boolean(state && state.current);
      root.classList.toggle('lr-music-on', hasMusic);
      renderTopStats();
      renderSlots();
      renderNow();
      renderAudience();
      renderLibrary();
      renderQueue();
      renderMessages();
      updateProgress();
    }

    function renderTopStats() {
      const users = state && Array.isArray(state.users) ? state.users : [];
      const djs = state && Array.isArray(state.djs) ? state.djs.filter(Boolean) : [];
      els.usersCount.textContent = String(users.length);
      els.djsCount.textContent = String(djs.length);
      els.join.textContent = joined ? '更新资料 / 启用声音' : '进入房间 / 启用声音';
    }

    function renderSlots() {
      const maxDjs = state && state.maxDjs ? state.maxDjs : 5;
      const usersById = getUsersById();
      const djs = state && Array.isArray(state.djs) ? state.djs : [];
      const html = [];

      for (let index = 0; index < maxDjs; index += 1) {
        const userId = djs[index] || null;
        const user = userId ? usersById.get(userId) : null;
        const isCurrent = Boolean(state && state.current && state.current.slotIndex === index);
        const isMe = Boolean(user && user.id === meId);
        const slotClasses = ['lr-dj-slot'];
        if (isCurrent) slotClasses.push('lr-dj-slot--current');

        if (user) {
          html.push(`
            <div class="${slotClasses.join(' ')}">
              <div class="lr-seat-number">DJ ${index + 1}</div>
              <div class="lr-avatar-wrap">${avatarHtml(user.name, user.avatarUrl, isCurrent ? 'lr-avatar--playing' : 'lr-avatar--dancing')}</div>
              <div class="lr-name" title="${escapeAttr(user.name)}">${escapeHtml(user.name)}</div>
              ${isMe ? '<button class="lr-button lr-button--red lr-button--small" data-action="leave-slot">下台</button>' : '<div class="lr-empty-note">' + (isCurrent ? '正在播放' : '等待轮到') + '</div>'}
            </div>
          `);
        } else {
          html.push(`
            <div class="${slotClasses.join(' ')}">
              <div class="lr-seat-number">DJ ${index + 1}</div>
              <div class="lr-avatar-wrap"><div class="lr-avatar lr-muted">?</div></div>
              <div class="lr-empty-note">空位</div>
              <button class="lr-button lr-button--green lr-button--small" data-action="take-slot" data-slot="${index}">上台</button>
            </div>
          `);
        }
      }

      els.slots.innerHTML = html.join('');
    }

    function renderNow() {
      const current = state && state.current ? state.current : null;
      const reactions = state && state.reactions ? state.reactions : { love: 0, meh: 0, clap: 0 };
      const isMine = current && current.userId === meId;

      if (!current) {
        els.now.innerHTML = `
          <div class="lr-now-title">等待下一首歌</div>
          <div class="lr-now-sub">上 DJ 台并把歌曲加入候播列表，系统会按 1 → 5 号位轮流播放。</div>
          <div class="lr-progress"><span data-lr-progress></span></div>
        `;
      } else {
        els.now.innerHTML = `
          <div class="lr-now-title" title="${escapeAttr(current.track.title)}">${escapeHtml(current.track.title)}</div>
          <div class="lr-now-sub">${escapeHtml(current.track.artist)} · DJ ${escapeHtml(current.userName || '')} · <span data-lr-time>00:00 / ${formatMs(current.durationMs)}</span></div>
          <div class="lr-progress"><span data-lr-progress></span></div>
          <div class="lr-actions" style="margin-top:10px">
            <button class="lr-button lr-button--blue lr-button--small" data-action="enable-sound">启用声音</button>
            ${isMine ? '<button class="lr-button lr-button--red lr-button--small" data-action="skip-current">切掉我的歌</button>' : ''}
          </div>
        `;
      }

      els.reactions.innerHTML = `
        <button class="lr-button lr-button--small" data-action="reaction" data-reaction="love">喜欢 ${Number(reactions.love || 0)}</button>
        <button class="lr-button lr-button--small" data-action="reaction" data-reaction="meh">一般 ${Number(reactions.meh || 0)}</button>
        <button class="lr-button lr-button--small" data-action="reaction" data-reaction="clap">鼓掌 ${Number(reactions.clap || 0)}</button>
      `;
      updateProgress();
    }

    function renderAudience() {
      const users = state && Array.isArray(state.users) ? state.users : [];
      const djs = new Set(state && Array.isArray(state.djs) ? state.djs.filter(Boolean) : []);
      const audience = users.filter((user) => !djs.has(user.id));
      if (!audience.length) {
        els.audience.innerHTML = '<div class="lr-empty-note">台下暂时没人，房间显得很复古、很空旷。</div>';
        return;
      }
      els.audience.innerHTML = audience
        .map((user) => `
          <div class="lr-audience-card" title="${escapeAttr(user.name)}">
            ${avatarHtml(user.name, user.avatarUrl, 'lr-avatar--small lr-avatar--dancing')}
            <span class="lr-name">${escapeHtml(user.name)}</span>
          </div>
        `)
        .join('');
    }

    function renderLibrary() {
      if (!els.library) return;
      const query = (els.search.value || '').trim().toLowerCase();
      const tracks = library
        .filter((track) => {
          if (!query) return true;
          return (track.title + ' ' + track.artist).toLowerCase().includes(query);
        })
        .slice(0, 80);

      if (!tracks.length) {
        els.library.innerHTML = '<div class="lr-empty-note">曲库为空。先上传 mp3，上传成功后会出现在这里。</div>';
        return;
      }

      els.library.innerHTML = tracks
        .map((track) => `
          <div class="lr-track">
            <div>
              <div class="lr-track-title" title="${escapeAttr(track.title)}">${escapeHtml(track.title)}</div>
              <div class="lr-track-meta">${escapeHtml(track.artist || 'Unknown Artist')} · ${formatMs(track.durationMs)}</div>
            </div>
            <button class="lr-button lr-button--small" data-action="enqueue" data-track-id="${escapeAttr(track.id)}">候播</button>
          </div>
        `)
        .join('');
    }

    function renderQueue() {
      const queue = state && state.queues && meId ? state.queues[meId] || [] : [];
      if (!queue.length) {
        els.queue.innerHTML = '<div class="lr-empty-note">你的候播列表为空。曲库里点“候播”，上台后就会轮到你。</div>';
        return;
      }
      els.queue.innerHTML = queue
        .map((track, index) => `
          <div class="lr-queue-item">
            <div>
              <div class="lr-queue-title">${index + 1}. ${escapeHtml(track.title)}</div>
              <div class="lr-queue-meta">${escapeHtml(track.artist || 'Unknown Artist')} · ${formatMs(track.durationMs)}</div>
            </div>
            <button class="lr-button lr-button--red lr-button--small" data-action="remove-queued" data-queue-id="${escapeAttr(track.queueId)}">移除</button>
          </div>
        `)
        .join('');
    }

    function renderMessages() {
      const messages = state && Array.isArray(state.messages) ? state.messages.slice(-60) : [];
      if (!messages.length) {
        els.messages.innerHTML = '<div class="lr-empty-note">还没有聊天。第一句可以是：这首有点 2012。</div>';
        return;
      }
      els.messages.innerHTML = messages
        .map((message) => {
          const cls = message.type === 'chat' ? 'lr-message' : 'lr-message lr-message--' + escapeAttr(message.type || 'system');
          const meta = message.type === 'chat' ? `${escapeHtml(message.name || 'Looper')} · ${formatClock(message.at)}` : formatClock(message.at);
          return `
            <div class="${cls}">
              <div class="lr-message-meta">${meta}</div>
              <div class="lr-message-text">${escapeHtml(message.text || '')}</div>
            </div>
          `;
        })
        .join('');
      els.messages.scrollTop = els.messages.scrollHeight;
    }

    function updateProgress() {
      const bar = root.querySelector('[data-lr-progress]');
      const time = root.querySelector('[data-lr-time]');
      const current = state && state.current ? state.current : null;
      if (!bar) return;
      if (!current) {
        bar.style.width = '0%';
        return;
      }
      const elapsedMs = getElapsedMs(current);
      const pct = Math.max(0, Math.min(100, (elapsedMs / current.durationMs) * 100));
      bar.style.width = pct + '%';
      if (time) time.textContent = `${formatMs(elapsedMs)} / ${formatMs(current.durationMs)}`;
    }

    function syncAudioWithState(force) {
      const audio = els.audio;
      const current = state && state.current ? state.current : null;
      if (!audio) return;

      if (!current || !current.track || !current.track.url) {
        if (!audio.paused) audio.pause();
        currentAudioKey = null;
        return;
      }

      const nextKey = current.queueId || current.track.id + ':' + current.startedAt;
      const elapsedSeconds = Math.max(0, getElapsedMs(current) / 1000);
      if (currentAudioKey !== nextKey) {
        currentAudioKey = nextKey;
        audio.src = current.track.url;
        audio.load();
      }

      if (Number.isFinite(elapsedSeconds) && Math.abs((audio.currentTime || 0) - elapsedSeconds) > 1.35) {
        try {
          audio.currentTime = elapsedSeconds;
        } catch (error) {
          // Some browsers reject currentTime changes before metadata is ready.
        }
      }

      if (!soundEnabled) return;
      const playPromise = audio.play();
      if (playPromise && typeof playPromise.catch === 'function') {
        playPromise.catch(() => {
          if (force) showToast('浏览器拦截了自动播放，请点“启用声音”。');
        });
      }
    }

    function getElapsedMs(current) {
      if (!current || !state) return 0;
      const estimatedServerNow = Number(state.serverTime || Date.now()) + (Date.now() - lastStateReceivedAt);
      return Math.max(0, Math.min(current.durationMs || 0, estimatedServerNow - Number(current.startedAt || estimatedServerNow)));
    }

    function getUsersById() {
      const map = new Map();
      const users = state && Array.isArray(state.users) ? state.users : [];
      users.forEach((user) => map.set(user.id, user));
      return map;
    }

    function setStatus(text, online) {
      els.status.textContent = text;
      els.status.classList.toggle('lr-pill--live', Boolean(online));
      els.status.classList.toggle('lr-pill--offline', !online);
    }

    function showToast(text) {
      if (!els.toast) return;
      els.toast.textContent = text;
      els.toast.classList.add('is-visible');
      window.clearTimeout(showToast._timer);
      showToast._timer = window.setTimeout(() => els.toast.classList.remove('is-visible'), 3600);
    }

    function avatarHtml(name, avatarUrl, extraClass) {
      const classes = ['lr-avatar'];
      if (extraClass) classes.push(extraClass);
      if (avatarUrl) {
        return `<div class="${classes.join(' ')}"><img src="${escapeAttr(avatarUrl)}" alt="${escapeAttr(name || 'avatar')}" loading="lazy"></div>`;
      }
      return `<div class="${classes.join(' ')}">${escapeHtml(initials(name))}</div>`;
    }
  }

  function renderShell(roomId, serverUrl) {
    return `
      <div class="lr-frame">
        <div class="lr-topbar">
          <div class="lr-brand">
            <div class="lr-title">Loop Revisited</div>
            <div class="lr-room-label">Room: ${escapeHtml(roomId)}</div>
          </div>
          <div class="lr-status">
            <span class="lr-pill lr-pill--offline" data-lr-status>未连接</span>
            <span class="lr-pill">听众 <b data-lr-users-count>0</b></span>
            <span class="lr-pill">DJ <b data-lr-djs-count>0</b>/5</span>
          </div>
        </div>

        <div class="lr-grid">
          <div class="lr-stage-card">
            <section class="lr-stage" aria-label="Loop Revisited DJ stage">
              <div class="lr-disco" aria-hidden="true"></div>
              <div class="lr-neon">Social DJ Room</div>
              <div class="lr-dj-slots" data-lr-slots></div>
              <div class="lr-booth">
                <div class="lr-turntable" aria-hidden="true"></div>
                <div class="lr-now" data-lr-now></div>
                <div class="lr-turntable" aria-hidden="true"></div>
              </div>
              <div class="lr-reactions" data-lr-reactions></div>
              <div class="lr-audience" data-lr-audience></div>
            </section>

            <section class="lr-panel lr-queue-panel">
              <h3 class="lr-section-title">我的候播列表</h3>
              <div class="lr-queue-list" data-lr-queue></div>
            </section>
          </div>

          <aside class="lr-side">
            <section class="lr-panel">
              <h3 class="lr-section-title">入场资料</h3>
              <div class="lr-login">
                <div style="display:flex; align-items:center; gap:10px">
                  <div data-lr-avatar-preview></div>
                  <div class="lr-helper">头像会在播放时左右摇头；当前 DJ 摇得最明显。</div>
                </div>
                <label class="lr-label">昵称
                  <input class="lr-input" type="text" data-lr-name maxlength="36" placeholder="你的昵称">
                </label>
                <label class="lr-label">上传头像
                  <input class="lr-file" type="file" data-lr-avatar accept="image/*">
                </label>
                <button class="lr-button lr-button--blue" type="button" data-lr-join>进入房间 / 启用声音</button>
                <div class="lr-helper">Node 服务：${escapeHtml(serverUrl)}</div>
              </div>
            </section>

            <section class="lr-panel">
              <h3 class="lr-section-title">音乐库</h3>
              <form class="lr-upload-form" data-lr-upload-form>
                <label class="lr-label">歌名
                  <input class="lr-input" type="text" data-lr-upload-title maxlength="80" placeholder="留空则用文件名">
                </label>
                <label class="lr-label">艺人
                  <input class="lr-input" type="text" data-lr-upload-artist maxlength="80" placeholder="Unknown Artist">
                </label>
                <label class="lr-label">上传 mp3 / 音频
                  <input class="lr-file" type="file" data-lr-upload-track accept="audio/*,.mp3,.m4a,.wav,.ogg,.flac">
                </label>
                <label class="lr-helper"><input type="checkbox" data-lr-upload-autoqueue checked> 上传后自动加入我的候播</label>
                <button class="lr-button" type="submit">上传到曲库</button>
                <div class="lr-helper" data-lr-upload-status>上传后的音乐会成为这个 Node 服务的公共曲库。</div>
              </form>
              <label class="lr-label" style="margin-top:12px">搜索曲库
                <input class="lr-input" type="search" data-lr-search placeholder="歌名 / 艺人">
              </label>
              <div class="lr-library-list" data-lr-library></div>
            </section>

            <section class="lr-panel">
              <h3 class="lr-section-title">聊天室</h3>
              <div class="lr-chat-list" data-lr-messages></div>
              <form class="lr-chat-form" data-lr-chat-form>
                <input class="lr-input" type="text" data-lr-chat-input maxlength="240" placeholder="说点什么……">
                <button class="lr-button lr-button--small" type="submit">发送</button>
              </form>
            </section>
          </aside>
        </div>

        <audio data-lr-audio preload="auto" crossorigin="anonymous"></audio>
        <div class="lr-toast" data-lr-toast role="status" aria-live="polite"></div>
      </div>
    `;
  }

  function loadProfile(key) {
    try {
      const raw = window.localStorage.getItem(key);
      if (raw) {
        const parsed = JSON.parse(raw);
        return {
          name: parsed.name || randomName(),
          avatarUrl: parsed.avatarUrl || '',
        };
      }
    } catch (error) {
      // Ignore broken local storage data.
    }
    return { name: randomName(), avatarUrl: '' };
  }

  function getSocketConfig(serverUrl) {
    try {
      const url = new URL(serverUrl, window.location.href);
      const basePath = url.pathname.replace(/\/$/, '');
      return {
        origin: url.origin,
        path: (basePath || '') + '/socket.io',
      };
    } catch (error) {
      return { origin: serverUrl, path: '/socket.io' };
    }
  }

  function loadSocketIo(serverUrl) {
    if (window.io) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = serverUrl + '/socket.io/socket.io.js';
      script.async = true;
      script.onload = () => resolve();
      script.onerror = () => reject(new Error('script load failed'));
      document.head.appendChild(script);
    });
  }

  async function fetchJson(url, options) {
    const response = await window.fetch(url, options || {});
    let data = null;
    try {
      data = await response.json();
    } catch (error) {
      data = null;
    }
    if (!response.ok) {
      throw new Error((data && data.error) || response.status + ' ' + response.statusText);
    }
    return data || {};
  }

  function getAudioDurationMs(file) {
    return new Promise((resolve) => {
      const audio = document.createElement('audio');
      const url = URL.createObjectURL(file);
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        URL.revokeObjectURL(url);
        resolve(value);
      };
      audio.preload = 'metadata';
      audio.onloadedmetadata = () => {
        const duration = Number.isFinite(audio.duration) ? audio.duration * 1000 : 180000;
        finish(Math.max(5000, Math.min(duration, 2 * 60 * 60 * 1000)));
      };
      audio.onerror = () => finish(180000);
      window.setTimeout(() => finish(180000), 2500);
      audio.src = url;
    });
  }

  function normalizeServerUrl(url) {
    return String(url || '').trim().replace(/\/$/, '') || 'http://localhost:4000';
  }

  function randomName() {
    const names = ['Echo Fox', 'Mixtape Cat', 'Neon Panda', 'Looper', 'Tape Rider', 'Orange Beat'];
    return names[Math.floor(Math.random() * names.length)] + ' ' + String(Math.floor(Math.random() * 90 + 10));
  }

  function initials(name) {
    const text = String(name || '?').trim();
    if (!text) return '?';
    const parts = text.split(/\s+/).filter(Boolean);
    if (parts.length >= 2 && /^[a-z0-9]/i.test(parts[0])) {
      return (parts[0][0] + parts[1][0]).toUpperCase();
    }
    return Array.from(text)[0].toUpperCase();
  }

  function formatMs(value) {
    const totalSeconds = Math.max(0, Math.floor(Number(value || 0) / 1000));
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return String(minutes).padStart(2, '0') + ':' + String(seconds).padStart(2, '0');
  }

  function formatClock(value) {
    const date = new Date(Number(value || Date.now()));
    return String(date.getHours()).padStart(2, '0') + ':' + String(date.getMinutes()).padStart(2, '0');
  }

  function stripFileExt(filename) {
    return String(filename || '').replace(/\.[^/.]+$/, '') || 'Untitled Track';
  }

  function escapeHtml(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }

  function escapeAttr(value) {
    return escapeHtml(value).replace(/`/g, '&#096;');
  }
})();
