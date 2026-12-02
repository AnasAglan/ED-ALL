'use strict';

(() => {
  const bridge = window.edallDesktop;
  const list = document.getElementById('downloads');
  const status = document.getElementById('status');
  const video = document.getElementById('video');
  const audio = document.getElementById('audio');
  const nowPlaying = document.getElementById('nowPlaying');
  const refreshButton = document.getElementById('refresh');
  const backButton = document.getElementById('back');
  const speed = document.getElementById('speed');
  const count = document.getElementById('count');
  const quality = document.getElementById('quality');

  let selected = null;
  let separateAudio = false;
  let syncTimer = null;

  const say = message => { status.textContent = String(message || ''); };
  const formatSize = value => {
    const bytes = Number(value) || 0;
    if (bytes < 1024 * 1024) return Math.round(bytes / 1024) + ' KB';
    return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
  };
  const stopPlayback = () => {
    if (syncTimer) clearInterval(syncTimer);
    syncTimer = null;
    video.pause();
    audio.pause();
    video.removeAttribute('src');
    audio.removeAttribute('src');
    video.load();
    audio.load();
    separateAudio = false;
  };

  const applyPlaybackSpeed = () => {
    const rate = Math.max(0.5, Math.min(2, Number(speed && speed.value) || 1));
    video.playbackRate = rate;
    audio.playbackRate = rate;
  };

  async function play(entry) {
    stopPlayback();
    selected = entry;
    nowPlaying.textContent = entry.title || 'درس محفوظ';
    if (quality) quality.textContent = 'الجودة: ' + String(entry.height || '—') + 'p';
    video.src = 'edmedia://offline-v/' + encodeURIComponent(entry.id);
    video.load();
    if (entry.hasSeparateAudio) {
      audio.src = 'edmedia://offline-a/' + encodeURIComponent(entry.id);
      audio.load();
      separateAudio = true;
    }
    applyPlaybackSpeed();
    say('يتم فتح مساري الصورة والصوت المشفّرين والتحقق منهما...');
    // Call both play() methods in the same user gesture. Starting audio only
    // from the video promise callback can lose the browser's media activation.
    const startPromises = [video.play()];
    if (separateAudio) {
      audio.currentTime = video.currentTime;
      audio.playbackRate = video.playbackRate;
      audio.volume = video.volume;
      audio.muted = video.muted;
      startPromises.push(audio.play());
    }
    Promise.all(startPromises).then(() => {
      if (separateAudio && !syncTimer) {
        syncTimer = setInterval(() => {
          if (video.paused || audio.paused) return;
          const drift = audio.currentTime - video.currentTime;
          if (Math.abs(drift) > 0.18) audio.currentTime = video.currentTime;
        }, 400);
      }
      say('يعمل الدرس من مساري الصوت والصورة المشفّرين.');
    }).catch(() => {
      video.pause();
      audio.pause();
      say('تعذر بدء مساري الصوت والصورة معًا. تحقق من سلامة التنزيل ثم أعد المحاولة.');
    });
  }

  function render(items) {
    list.replaceChildren();
    if (!items.length) {
      const empty = document.createElement('div');
      empty.className = 'empty';
      empty.textContent = 'لا توجد تنزيلات محفوظة بعد. افتح درساً داخل البرنامج واختر «حفظ مشفّر دون اتصال».';
      list.appendChild(empty);
      return;
    }

    for (const entry of items) {
      const card = document.createElement('article');
      card.className = 'item' + (selected && selected.id === entry.id ? ' selected' : '');
      const title = document.createElement('h3');
      title.textContent = entry.title || 'درس محفوظ';
      const meta = document.createElement('div');
      meta.className = 'meta';
      const date = entry.createdAt ? new Date(entry.createdAt).toLocaleString() : '';
      const expiresAt = entry.expiresAt ? new Date(entry.expiresAt).toLocaleDateString() : '';
      meta.textContent = [
        String(entry.height || '') + 'p',
        formatSize(entry.sizeBytes),
        date ? 'تاريخ التنزيل ' + date : '',
        expiresAt ? 'ينتهي ' + expiresAt : 'تنتهي الصلاحية بعد 30 يومًا',
        entry.hasSeparateAudio ? 'صورة وصوت منفصلان ومشفّران' : 'مسار فيديو محفوظ'
      ].filter(Boolean).join(' • ');

      const controls = document.createElement('div');
      controls.className = 'item-actions';
      const playButton = document.createElement('button');
      playButton.className = 'primary';
      playButton.textContent = 'تشغيل';
      playButton.addEventListener('click', () => play(entry).catch(error => say(error.message)));

      const deleteButton = document.createElement('button');
      deleteButton.className = 'danger';
      deleteButton.textContent = 'حذف';
      deleteButton.addEventListener('click', async () => {
        if (!confirm('حذف هذا الملف المشفّر نهائياً من هذا الجهاز؟')) return;
        deleteButton.disabled = true;
        try {
          await bridge.deleteOfflineDownload(entry.id);
          if (selected && selected.id === entry.id) {
            stopPlayback();
            selected = null;
            nowPlaying.textContent = 'اختر درساً محفوظاً لتشغيله';
          }
          await refresh();
          say('تم حذف التنزيل المشفّر.');
        } catch (error) {
          say(error && error.message ? error.message : 'تعذر حذف التنزيل.');
          deleteButton.disabled = false;
        }
      });

      controls.append(playButton, deleteButton);
      card.append(title, meta, controls);
      list.appendChild(card);
    }
  }

  async function refresh() {
    if (!bridge || typeof bridge.listOfflineDownloads !== 'function') {
      say('واجهة مكتبة التنزيلات غير متاحة في هذه الصفحة.');
      return;
    }
    refreshButton.disabled = true;
    try {
      const items = await bridge.listOfflineDownloads();
      render(Array.isArray(items) ? items : []);
      if (count) count.textContent = (Array.isArray(items) ? items.length : 0) + ' تنزيل';
      if (!items || !items.length) say('لا توجد تنزيلات محفوظة بعد. احفظ درسًا من مشغّل المنصة ليظهر هنا.');
    } catch (error) {
      render([]);
      say(error && error.message ? error.message : 'تعذر قراءة مكتبة التنزيلات.');
    } finally {
      refreshButton.disabled = false;
    }
  }

  video.addEventListener('playing', () => {
    // A fallback for resume/recovery only; normal playback starts both tracks
    // together from play(entry) to retain the user's media gesture.
    if (!separateAudio || !audio.paused) return;
    audio.currentTime = video.currentTime;
    audio.playbackRate = video.playbackRate;
    audio.volume = video.volume;
    audio.muted = video.muted;
    audio.play().catch(() => {
      video.pause();
      say('تعذر تشغيل المسار الصوتي المشفّر.');
    });
  });
  video.addEventListener('pause', () => audio.pause());
  video.addEventListener('waiting', () => audio.pause());
  video.addEventListener('seeking', () => audio.pause());
  video.addEventListener('seeked', () => {
    if (!separateAudio || video.paused) return;
    audio.currentTime = video.currentTime;
    audio.play().catch(() => {});
  });
  video.addEventListener('timeupdate', () => {
    if (separateAudio && !audio.paused && Math.abs(audio.currentTime - video.currentTime) > 0.25) {
      audio.currentTime = video.currentTime;
    }
  });
  video.addEventListener('ratechange', () => { audio.playbackRate = video.playbackRate; if (speed) speed.value = String(video.playbackRate); });
  video.addEventListener('volumechange', () => { audio.volume = video.volume; audio.muted = video.muted; });
  video.addEventListener('ended', () => { audio.pause(); if (syncTimer) clearInterval(syncTimer); syncTimer = null; });
  video.addEventListener('error', () => say('تعذر قراءة الملف المشفّر؛ قد يكون الملف ناقصاً أو تالفاً.'));
  audio.addEventListener('error', () => {
    if (separateAudio) {
      video.pause();
      say('تعذر التحقق من المسار الصوتي المشفّر.');
    }
  });

  if (speed) speed.addEventListener('change', applyPlaybackSpeed);
  refreshButton.addEventListener('click', refresh);
  backButton.addEventListener('click', async () => {
    backButton.disabled = true;
    try {
      await bridge.returnToPlatform();
    } catch (error) {
      say(error && error.message ? error.message : 'تعذر العودة إلى المنصة.');
      backButton.disabled = false;
    }
  });

  refresh();
})();
