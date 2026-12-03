'use strict';

(() => {
  const $ = id => document.getElementById(id);
  const ui = {
    version: $('version'), state: $('state'), progress: $('progress'),
    size: $('size'), percent: $('percent'), speed: $('speed'), error: $('error'),
    primary: $('primary'), pause: $('pause'), cancel: $('cancel')
  };
  let busy = false;
  let currentStatus = 'none';

  const text = {
    available: 'يتوفر تحديث جديد. ابدأ تنزيله عندما تكون مستعدًا.',
    downloading: 'جارٍ تنزيل التحديث في الخلفية…',
    paused: 'التنزيل متوقف مؤقتًا.',
    ready: 'اكتمل التنزيل وتم التحقق من سلامة الملف.',
    failed: 'تعذر إكمال التحديث.',
    'up-to-date': 'أنت تستخدم أحدث إصدار.',
    none: 'لا يوجد تحديث متاح حاليًا.'
  };

  function formatSize(bytes) {
    const value = Number(bytes);
    if (!Number.isFinite(value) || value < 0) return '—';
    if (value < 1024) return value.toFixed(0) + ' B';
    if (value < 1024 ** 2) return (value / 1024).toFixed(1) + ' KB';
    if (value < 1024 ** 3) return (value / 1024 ** 2).toFixed(1) + ' MB';
    return (value / 1024 ** 3).toFixed(2) + ' GB';
  }

  function render(state) {
    currentStatus = state.status || 'none';
    ui.version.textContent = state.remoteVersion
      ? 'الإصدار الجديد ' + state.remoteVersion + ' • الحالي ' + (state.currentVersion || '—')
      : 'الإصدار الحالي ' + (state.currentVersion || '—');
    ui.state.textContent = text[currentStatus] || text.failed;

    const downloaded = Number(state.bytesDownloaded) || 0;
    const total = Number(state.totalBytes) || 0;
    const percent = state.percent == null
      ? (total > 0 ? Math.floor(downloaded * 100 / total) : 0)
      : Number(state.percent);
    ui.progress.style.width = Math.max(0, Math.min(100, percent)) + '%';
    ui.size.textContent = formatSize(downloaded) + ' / ' + (total > 0 ? formatSize(total) : 'يُحسب الحجم');
    ui.percent.textContent = percent + '%';
    ui.speed.textContent = 'السرعة: ' + (state.speedBytesPerSecond > 0 ? formatSize(state.speedBytesPerSecond) + '/s' : '—');

    ui.error.hidden = !state.error;
    ui.error.style.display = state.error ? 'block' : 'none';
    ui.error.textContent = state.error || '';

    ui.primary.hidden = !['available','ready','failed'].includes(currentStatus);
    ui.pause.hidden = !['downloading','paused'].includes(currentStatus);
    ui.cancel.hidden = !['downloading','paused'].includes(currentStatus);
    ui.primary.textContent = currentStatus === 'ready' ? 'تثبيت الآن'
      : currentStatus === 'failed' ? 'إعادة المحاولة'
      : currentStatus === 'available' ? 'تنزيل التحديث' : 'جارٍ العمل…';
    ui.pause.textContent = currentStatus === 'paused' ? 'استئناف التنزيل' : 'إيقاف مؤقت';
    ui.primary.disabled = busy;
    ui.pause.disabled = busy;
    ui.cancel.disabled = busy;
  }

  async function act(callback) {
    if (busy) return;
    busy = true;
    try {
      const result = await callback();
      if (result && result.status) render(result);
      else await refresh();
    } catch (error) {
      ui.error.hidden = false;
      ui.error.style.display = 'block';
      ui.error.textContent = error && error.message ? error.message : 'تعذر تنفيذ عملية التحديث.';
    } finally {
      busy = false;
      ui.primary.disabled = false;
      ui.pause.disabled = false;
      ui.cancel.disabled = false;
    }
  }

  async function refresh() {
    const state = await window.edallUpdater.getState();
    render(state);
  }

  ui.primary.addEventListener('click', () => act(() =>
    currentStatus === 'ready' ? window.edallUpdater.installNow() : window.edallUpdater.startDownload()
  ));
  ui.pause.addEventListener('click', () => act(() =>
    currentStatus === 'paused' ? window.edallUpdater.resumeDownload() : window.edallUpdater.pauseDownload()
  ));
  ui.cancel.addEventListener('click', () => act(() => window.edallUpdater.cancelDownload()));

  refresh().catch(error => {
    ui.state.textContent = 'تعذر قراءة حالة التحديث.';
    ui.error.hidden = false;
    ui.error.style.display = 'block';
    ui.error.textContent = error && error.message ? error.message : 'تعذر الاتصال بمدير التحديث.';
  });
  setInterval(() => {
    if (!busy) refresh().catch(() => {});
  }, 1000);
})();
