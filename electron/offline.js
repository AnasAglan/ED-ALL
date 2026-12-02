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
  const activeList = document.getElementById('activeDownloads');
  const activeCount = document.getElementById('activeCount');
  let activeItems = [];
  let unsubscribeProgress = null;
  let unsubscribeRefresh = null;

  let selected = null;
  let separateAudio = false;
  let syncTimer = null;

  const say = message => { status.textContent = String(message || ''); };
  const formatSpeed = value => {
    const bytes = Math.max(0, Number(value) || 0);
    if (bytes < 1024) return Math.round(bytes) + ' B/s';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB/s';
    return (bytes / (1024 * 1024)).toFixed(2) + ' MB/s';
  };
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

  function renderActiveDownloads(items) {
    activeItems = Array.isArray(items) ? items.filter(item => ['preparing','downloading','paused'].includes(item.status)) : [];
    activeList.replaceChildren();
    activeCount.textContent = activeItems.length + ' تنزيل';
    if (!activeItems.length) {
      const empty = document.createElement('div');
      empty.className = 'empty';
      empty.textContent = 'لا توجد تنزيلات قيد التنفيذ حاليًا. ستظهر هنا تلقائيًا أثناء التنزيل.';
      activeList.appendChild(empty);
      return;
    }
    for (const item of activeItems) {
      const card = document.createElement('article');
      card.className = 'active-item';
      const head = document.createElement('div');
      head.className = 'active-head';
      const heading = document.createElement('h3');
      heading.textContent = item.title || 'فيديو ED-ALL';
      const state = document.createElement('span');
      state.className = 'active-state';
      state.textContent = item.status === 'paused' ? 'متوقف مؤقتًا' : item.status === 'preparing' ? 'جارٍ التجهيز' : 'جارٍ التنزيل';
      head.append(heading, state);
      const track = document.createElement('div');
      track.className = 'progress-track';
      const fill = document.createElement('div');
      fill.className = 'progress-fill';
      fill.style.width = Number.isFinite(Number(item.percent)) ? Math.max(0, Math.min(100, Number(item.percent))) + '%' : '12%';
      track.appendChild(fill);
      const meta = document.createElement('div');
      meta.className = 'progress-meta';
      const downloaded = Number(item.bytesDownloaded) || 0;
      const total = Number(item.totalBytes) || 0;
      const size = document.createElement('span');
      size.textContent = total > 0
        ? formatSize(downloaded) + ' / ' + formatSize(total) + ' • ' + Math.max(0, Math.min(100, Number(item.percent) || 0)) + '%'
        : formatSize(downloaded) + ' • جارٍ حساب الحجم';
      const speedText = document.createElement('span');
      speedText.textContent = formatSpeed(item.speedBytesPerSecond);
      meta.append(size, speedText);
      const controls = document.createElement('div');
      controls.className = 'active-actions';
      const toggle = document.createElement('button');
      toggle.textContent = item.status === 'paused' ? 'استئناف' : 'إيقاف مؤقت';
      toggle.addEventListener('click', async () => {
        toggle.disabled = true;
        try {
          if (item.status === 'paused') await bridge.resumeDownload(item.id);
          else await bridge.pauseDownload(item.id);
        } catch (error) { say(error && error.message || 'تعذر التحكم في التنزيل.'); }
        finally { toggle.disabled = false; }
      });
      const cancel = document.createElement('button');
      cancel.className = 'danger';
      cancel.textContent = 'إلغاء التنزيل';
      cancel.addEventListener('click', async () => {
        if (!confirm('هل تريد إلغاء هذا التنزيل وحذف الجزء غير المكتمل؟')) return;
        cancel.disabled = true;
        try { await bridge.cancelDownload(item.id); }
        catch (error) { say(error && error.message || 'تعذر إلغاء التنزيل.'); cancel.disabled = false; }
      });
      controls.append(toggle, cancel);
      card.append(head, track, meta, controls);
      activeList.appendChild(card);
    }
  }

  async function refreshActiveDownloads() {
    if (!bridge || typeof bridge.getActiveDownloads !== 'function') return;
    try { renderActiveDownloads(await bridge.getActiveDownloads()); }
    catch (error) { say(error && error.message || 'تعذر قراءة التنزيلات الجارية.'); }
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
    await refreshActiveDownloads();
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
  audio.addEventListener('waiting', () => {
    // The video remains the master clock; never freeze the picture because audio buffers.
  });
  audio.addEventListener('canplay', () => {
    if (!separateAudio || video.paused) return;
    try { audio.currentTime = video.currentTime; } catch (_) {}
    audio.play().catch(() => {});
  });
  audio.addEventListener('error', () => {
    if (separateAudio) {
      audio.pause();
      say('تعذر تشغيل المسار الصوتي؛ يستمر الفيديو ويمكن إعادة المحاولة.');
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

  if (bridge && typeof bridge.onDownloadProgress === 'function') {
    unsubscribeProgress = bridge.onDownloadProgress(item => {
      if (item && ['completed','failed','cancelled'].includes(item.status)) {
        refreshActiveDownloads();
        refresh();
      } else refreshActiveDownloads();
    });
  }
  if (bridge && typeof bridge.onDownloadsRefresh === 'function') {
    unsubscribeRefresh = bridge.onDownloadsRefresh(() => { refresh(); });
  }
  window.addEventListener('beforeunload', () => {
    if (unsubscribeProgress) unsubscribeProgress();
    if (unsubscribeRefresh) unsubscribeRefresh();
  });
  refresh();
})();
