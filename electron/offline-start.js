'use strict';

(() => {
  const bridge = window.edallDesktop;
  const restart = document.getElementById('restart');
  const saved = document.getElementById('saved');
  const status = document.getElementById('status');
  const say = value => { status.textContent = String(value || ''); };

  restart.addEventListener('click', async () => {
    restart.disabled = true;
    say('جارٍ إعادة تشغيل ED-ALL...');
    try {
      await bridge.restartApp();
    } catch (error) {
      restart.disabled = false;
      say(error && error.message ? error.message : 'تعذرت إعادة تشغيل البرنامج.');
    }
  });

  saved.addEventListener('click', async () => {
    saved.disabled = true;
    say('جارٍ فتح مكتبة التنزيلات...');
    try {
      await bridge.openSavedDownloads();
    } catch (error) {
      saved.disabled = false;
      say(error && error.message ? error.message : 'تعذر فتح التنزيلات المحفوظة.');
    }
  });
})();
