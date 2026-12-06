package app.lovable.edall;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.view.Gravity;
import android.view.View;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;
import android.widget.Toast;

import androidx.core.content.FileProvider;
import androidx.work.BackoffPolicy;
import androidx.work.Constraints;
import androidx.work.Data;
import androidx.work.ExistingWorkPolicy;
import androidx.work.NetworkType;
import androidx.work.OneTimeWorkRequest;
import androidx.work.WorkInfo;
import androidx.work.WorkManager;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.FileInputStream;
import java.security.MessageDigest;
import java.util.Locale;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;

public final class AppUpdateManager {
    private static final String RELEASE_API = "https://api.github.com/repos/AnasAglan/ED-ALL/releases/tags/Android";
    private static final String USER_AGENT = "ED-ALL-Android-Updater";
    private static final String PREFS = "edall_app_updates";
    private static final String UNIQUE_WORK = "edall-apk-update";
    private static final long MAX_APK_BYTES = 200L * 1024L * 1024L;

    private final Activity activity;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final ExecutorService executor = Executors.newSingleThreadExecutor();
    private final AtomicBoolean refreshing = new AtomicBoolean(false);
    private final OkHttpClient http = new OkHttpClient.Builder()
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(30, TimeUnit.SECONDS)
        .callTimeout(45, TimeUnit.SECONDS)
        .followRedirects(true)
        .followSslRedirects(true)
        .build();
    private final WorkManager workManager;

    private AlertDialog updateDialog;
    private TextView titleText;
    private TextView stateText;
    private TextView sizeText;
    private TextView speedText;
    private ProgressBar progressBar;
    private Button primaryButton;
    private Button pauseButton;
    private Button cancelButton;
    private Button closeButton;
    private volatile boolean updateDialogVisible;
    private String currentStatus = "available";

    private final Runnable progressTicker = new Runnable() {
        @Override public void run() {
            if (!updateDialogVisible || activity.isFinishing()) return;
            refreshUpdateState();
            mainHandler.postDelayed(this, 850L);
        }
    };

    public AppUpdateManager(Activity activity) {
        this.activity = activity;
        this.workManager = WorkManager.getInstance(activity.getApplicationContext());
    }

    public void checkAtStartup() {
        executor.execute(() -> {
            try {
                Request request = new Request.Builder()
                    .url(RELEASE_API)
                    .header("User-Agent", USER_AGENT)
                    .header("Accept", "application/vnd.github+json")
                    .get()
                    .build();

                JSONObject release;
                try (Response response = http.newCall(request).execute()) {
                    if (!response.isSuccessful() || response.body() == null) throw new Exception("تعذر فحص تحديثات Android.");
                    release = new JSONObject(response.body().string());
                }

                if (release.optBoolean("draft") || release.optBoolean("prerelease")) return;
                String releaseBody = release.optString("body", "");
                long remoteVersionCode = readLong(releaseBody, "androidVersionCode");
                String remoteVersionName = readString(releaseBody, "androidVersionName");
                if (remoteVersionCode <= currentVersionCode()) {
                    clearInstalledUpdateState(remoteVersionCode);
                    return;
                }

                JSONArray assets = release.optJSONArray("assets");
                JSONObject apk = null;
                if (assets != null) {
                    for (int i = 0; i < assets.length(); i++) {
                        JSONObject candidate = assets.optJSONObject(i);
                        if (candidate != null && "EdAll.apk".equals(candidate.optString("name"))) {
                            apk = candidate;
                            break;
                        }
                    }
                }
                if (apk == null) throw new Exception("الإصدار الجديد لا يحتوي على ملف APK.");
                String downloadUrl = apk.optString("browser_download_url", "");
                String digest = apk.optString("digest", "");
                long expectedBytes = apk.optLong("size", -1L);
                if (!isTrustedDownload(downloadUrl) || !digest.matches("(?i)^sha256:[a-f0-9]{64}$") ||
                    expectedBytes <= 0 || expectedBytes > MAX_APK_BYTES) {
                    throw new Exception("بيانات ملف التحديث غير مكتملة أو غير موثوقة.");
                }
                final String displayVersion = remoteVersionName.isEmpty()
                    ? String.valueOf(remoteVersionCode) : remoteVersionName;
                saveReleaseMetadata(remoteVersionCode, displayVersion, downloadUrl, digest, expectedBytes);
                mainHandler.post(() -> showUpdateDialog(displayVersion));
            } catch (Exception error) {
                // A network error must not block the learning app. Re-open any prior job from local state.
                if (hasSavedUpdate()) {
                    String version = activity.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString("version", "");
                    mainHandler.post(() -> showUpdateDialog(version));
                }
            }
        });
    }

    private long currentVersionCode() throws Exception {
        android.content.pm.PackageInfo info = activity.getPackageManager().getPackageInfo(activity.getPackageName(), 0);
        if (Build.VERSION.SDK_INT >= 28) return info.getLongVersionCode();
        return info.versionCode;
    }

    private static long readLong(String text, String key) {
        Matcher matcher = Pattern.compile("(?m)^" + Pattern.quote(key) + "\\s*=\\s*(\\d+)\\s*$").matcher(text);
        return matcher.find() ? Long.parseLong(matcher.group(1)) : -1L;
    }

    private static String readString(String text, String key) {
        Matcher matcher = Pattern.compile("(?m)^" + Pattern.quote(key) + "\\s*=\\s*([^\\r\\n]+)\\s*$").matcher(text);
        return matcher.find() ? matcher.group(1).trim() : "";
    }

    private static boolean isTrustedDownload(String rawUrl) {
        try {
            Uri uri = Uri.parse(rawUrl);
            return "https".equalsIgnoreCase(uri.getScheme()) &&
                "github.com".equalsIgnoreCase(uri.getHost()) &&
                uri.getPath() != null && uri.getPath().contains("/releases/download/");
        } catch (Exception ignored) {
            return false;
        }
    }

    private void saveReleaseMetadata(long versionCode, String version, String url, String digest, long size) {
        android.content.SharedPreferences prefs = activity.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        long previousVersionCode = prefs.getLong("versionCode", -1L);
        if (previousVersionCode > 0 && previousVersionCode != versionCode) {
            String oldWorkId = prefs.getString("workId", "");
            try {
                if (!oldWorkId.isEmpty()) workManager.cancelWorkById(UUID.fromString(oldWorkId));
            } catch (Exception ignored) {}
            deleteUpdateFiles(prefs.getString("version", ""));
            prefs.edit().remove("workId").remove("etag").remove("lastModified").putString("status", "available").apply();
        }
        prefs.edit()
            .putLong("versionCode", versionCode)
            .putString("version", version)
            .putString("url", url)
            .putString("digest", digest)
            .putLong("expectedBytes", size)
            .apply();
    }

    private boolean hasSavedUpdate() {
        android.content.SharedPreferences prefs = activity.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        return prefs.getLong("versionCode", -1L) > 0 &&
            isTrustedDownload(prefs.getString("url", "")) &&
            prefs.getString("digest", "").matches("(?i)^sha256:[a-f0-9]{64}$");
    }

    private void clearInstalledUpdateState(long remoteVersionCode) {
        android.content.SharedPreferences prefs = activity.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        long savedVersion = prefs.getLong("versionCode", -1L);
        if (savedVersion > 0 && savedVersion <= remoteVersionCode) {
            deleteUpdateFiles(prefs.getString("version", ""));
            prefs.edit().clear().apply();
        }
    }

    private File updateDirectory() {
        return new File(activity.getFilesDir(), "updates");
    }

    private File partialApk(String version) {
        return new File(updateDirectory(), "EdAll-" + version + ".apk.partial");
    }

    private File finalApk(String version) {
        return new File(updateDirectory(), "EdAll-" + version + ".apk");
    }

    private void deleteUpdateFiles(String version) {
        if (version == null || !version.matches("[A-Za-z0-9._-]{1,40}")) return;
        partialApk(version).delete();
        finalApk(version).delete();
    }

    private void showUpdateDialog(String versionName) {
        if (activity.isFinishing() || updateDialogVisible) return;
        LinearLayout root = new LinearLayout(activity);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setPadding(dp(22), dp(12), dp(22), dp(8));
        root.setLayoutDirection(View.LAYOUT_DIRECTION_RTL);

        titleText = new TextView(activity);
        titleText.setText("تحديث ED ALL");
        titleText.setTextSize(17);
        titleText.setTypeface(null, android.graphics.Typeface.BOLD);
        root.addView(titleText, new LinearLayout.LayoutParams(-1, -2));

        stateText = new TextView(activity);
        stateText.setText("الإصدار " + versionName + " متاح. يمكنك تنزيله الآن.");
        stateText.setTextSize(14);
        stateText.setPadding(0, dp(10), 0, dp(14));
        root.addView(stateText, new LinearLayout.LayoutParams(-1, -2));

        progressBar = new ProgressBar(activity, null, android.R.attr.progressBarStyleHorizontal);
        progressBar.setMax(100);
        progressBar.setProgress(0);
        root.addView(progressBar, new LinearLayout.LayoutParams(-1, dp(10)));

        sizeText = new TextView(activity);
        sizeText.setTextSize(12);
        sizeText.setPadding(0, dp(8), 0, 0);
        root.addView(sizeText, new LinearLayout.LayoutParams(-1, -2));

        speedText = new TextView(activity);
        speedText.setTextSize(12);
        root.addView(speedText, new LinearLayout.LayoutParams(-1, -2));

        LinearLayout buttons = new LinearLayout(activity);
        buttons.setOrientation(LinearLayout.VERTICAL);
        buttons.setPadding(0, dp(16), 0, 0);
        root.addView(buttons, new LinearLayout.LayoutParams(-1, -2));

        primaryButton = new Button(activity);
        primaryButton.setText("تنزيل التحديث");
        buttons.addView(primaryButton, new LinearLayout.LayoutParams(-1, dp(48)));
        pauseButton = new Button(activity);
        pauseButton.setText("إيقاف مؤقت");
        buttons.addView(pauseButton, new LinearLayout.LayoutParams(-1, dp(46)));
        cancelButton = new Button(activity);
        cancelButton.setText("إلغاء التنزيل");
        buttons.addView(cancelButton, new LinearLayout.LayoutParams(-1, dp(46)));
        closeButton = new Button(activity);
        closeButton.setText("إغلاق");
        buttons.addView(closeButton, new LinearLayout.LayoutParams(-1, dp(46)));

        updateDialog = new AlertDialog.Builder(activity)
            .setView(root)
            .setCancelable(true)
            .create();
        updateDialog.setOnDismissListener(dialog -> {
            updateDialogVisible = false;
            mainHandler.removeCallbacks(progressTicker);
        });
        primaryButton.setOnClickListener(view -> onPrimaryAction());
        pauseButton.setOnClickListener(view -> pauseOrResume());
        cancelButton.setOnClickListener(view -> cancelDownload());
        closeButton.setOnClickListener(view -> updateDialog.dismiss());
        updateDialog.show();
        updateDialogVisible = true;
        refreshUpdateState();
        mainHandler.removeCallbacks(progressTicker);
        mainHandler.postDelayed(progressTicker, 850L);
    }

    public void resumePendingInstall() {
        if (updateDialogVisible || activity.isFinishing()) return;
        if (hasSavedUpdate()) {
            String version = activity.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString("version", "");
            showUpdateDialog(version);
        }
    }

    private void onPrimaryAction() {
        switch (currentStatus) {
            case "ready":
                installNow();
                break;
            case "paused":
            case "available":
            case "failed":
                enqueueDownload();
                break;
            default:
                break;
        }
    }

    private void enqueueDownload() {
        android.content.SharedPreferences prefs = activity.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        if (!hasSavedUpdate()) {
            setStatus("failed", "بيانات التحديث غير متاحة. أعد فتح التطبيق للبحث عن التحديث.");
            return;
        }
        String version = prefs.getString("version", "");
        Data input = new Data.Builder()
            .putString(AppUpdateDownloadWorker.KEY_URL, prefs.getString("url", ""))
            .putString(AppUpdateDownloadWorker.KEY_VERSION, version)
            .putString(AppUpdateDownloadWorker.KEY_DIGEST, prefs.getString("digest", ""))
            .putLong(AppUpdateDownloadWorker.KEY_EXPECTED_BYTES, prefs.getLong("expectedBytes", -1L))
            .build();
        Constraints constraints = new Constraints.Builder()
            .setRequiredNetworkType(NetworkType.CONNECTED)
            .build();
        OneTimeWorkRequest request = new OneTimeWorkRequest.Builder(AppUpdateDownloadWorker.class)
            .setInputData(input)
            .setConstraints(constraints)
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30L, TimeUnit.SECONDS)
            .addTag(UNIQUE_WORK)
            .build();
        prefs.edit().putString("workId", request.getId().toString()).putString("status", "downloading").apply();
        workManager.enqueueUniqueWork(UNIQUE_WORK, ExistingWorkPolicy.REPLACE, request);
        renderState("downloading", 0L, prefs.getLong("expectedBytes", -1L), 0d, null);
    }

    private void pauseOrResume() {
        if ("paused".equals(currentStatus)) {
            enqueueDownload();
            return;
        }
        String id = activity.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString("workId", "");
        try {
            if (!id.isEmpty()) workManager.cancelWorkById(UUID.fromString(id));
            activity.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putString("status", "paused").apply();
            renderState("paused", 0L, -1L, 0d, null);
        } catch (Exception error) {
            setStatus("failed", "تعذر إيقاف التنزيل مؤقتًا.");
        }
    }

    private void cancelDownload() {
        String id = activity.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString("workId", "");
        String version = activity.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString("version", "");
        try {
            if (!id.isEmpty()) workManager.cancelWorkById(UUID.fromString(id));
        } catch (Exception ignored) {}
        deleteUpdateFiles(version);
        activity.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
            .remove("workId").remove("etag").remove("lastModified").putString("status", "available").apply();
        renderState("available", 0L,
            activity.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getLong("expectedBytes", -1L), 0d, null);
    }

    private void installNow() {
        executor.execute(() -> {
            try {
                android.content.SharedPreferences prefs = activity.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
                String version = prefs.getString("version", "");
                File apk = finalApk(version);
                if (!apk.isFile() || apk.length() < 1024L * 1024L) {
                    throw new Exception("ملف التحديث غير مكتمل.");
                }
                if (!verifySha256(apk, prefs.getString("digest", ""))) {
                    apk.delete();
                    throw new Exception("فشل التحقق من SHA-256. لن يتم تثبيت الملف.");
                }
                mainHandler.post(() -> {
                    try {
                        Uri uri = FileProvider.getUriForFile(activity,
                            activity.getPackageName() + ".fileprovider", apk);
                        Intent install = new Intent(Intent.ACTION_INSTALL_PACKAGE);
                        install.setDataAndType(uri, "application/vnd.android.package-archive");
                        install.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                        install.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                        if (Build.VERSION.SDK_INT >= 26 &&
                            !activity.getPackageManager().canRequestPackageInstalls()) {
                            Intent settings = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                                Uri.parse("package:" + activity.getPackageName()));
                            activity.startActivity(settings);
                            Toast.makeText(activity, "فعّل السماح بتثبيت التطبيقات من ED ALL ثم اضغط تثبيت الآن مجددًا.", Toast.LENGTH_LONG).show();
                            return;
                        }
                        activity.startActivity(install);
                    } catch (Exception error) {
                        Toast.makeText(activity, "تعذر فتح مُثبّت Android: " + error.getMessage(), Toast.LENGTH_LONG).show();
                    }
                });
            } catch (Exception error) {
                mainHandler.post(() -> setStatus("failed", error.getMessage()));
            }
        });
    }

    private void refreshUpdateState() {
        if (!refreshing.compareAndSet(false, true)) return;
        executor.execute(() -> {
            String status = "available";
            long downloaded = 0L;
            long total = -1L;
            double speed = 0d;
            String error = null;
            try {
                android.content.SharedPreferences prefs = activity.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
                String version = prefs.getString("version", "");
                total = prefs.getLong("expectedBytes", -1L);
                status = prefs.getString("status", "available");
                String workId = prefs.getString("workId", "");
                if (!workId.isEmpty()) {
                    WorkInfo info = workManager.getWorkInfoById(UUID.fromString(workId)).get(3, TimeUnit.SECONDS);
                    if (info != null) {
                        if (info.getState() == WorkInfo.State.RUNNING ||
                            info.getState() == WorkInfo.State.ENQUEUED ||
                            info.getState() == WorkInfo.State.BLOCKED) status = "downloading";
                        else if (info.getState() == WorkInfo.State.SUCCEEDED) status = "ready";
                        else if (info.getState() == WorkInfo.State.FAILED) {
                            status = "failed";
                            error = info.getOutputData().getString("error");
                        } else if (info.getState() == WorkInfo.State.CANCELLED && !"paused".equals(status)) status = "available";
                        Data progress = info.getProgress();
                        downloaded = progress.getLong(AppUpdateDownloadWorker.PROGRESS_DOWNLOADED, 0L);
                        total = progress.getLong(AppUpdateDownloadWorker.PROGRESS_TOTAL, total);
                        speed = progress.getDouble(AppUpdateDownloadWorker.PROGRESS_SPEED, 0d);
                    }
                }
                if ("paused".equals(status) || "available".equals(status)) {
                    downloaded = partialApk(version).isFile() ? partialApk(version).length() : 0L;
                }
                if ("ready".equals(status)) {
                    File apk = finalApk(version);
                    if (!apk.isFile() || !verifySha256(apk, prefs.getString("digest", ""))) {
                        status = "failed";
                        error = "تعذر التحقق من ملف التحديث المحفوظ. أعد تنزيله.";
                        apk.delete();
                    } else {
                        downloaded = apk.length();
                        total = apk.length();
                    }
                }
                prefs.edit().putString("status", status).apply();
            } catch (Exception stateError) {
                error = "تعذر قراءة حالة تنزيل التحديث.";
            } finally {
                final String finalStatus = status;
                final long finalDownloaded = downloaded;
                final long finalTotal = total;
                final double finalSpeed = speed;
                final String finalError = error;
                refreshing.set(false);
                mainHandler.post(() -> renderState(finalStatus, finalDownloaded, finalTotal, finalSpeed, finalError));
            }
        });
    }

    private void renderState(String status, long downloaded, long total, double speed, String error) {
        if (!updateDialogVisible || stateText == null) return;
        currentStatus = status;
        String message;
        switch (status) {
            case "downloading": message = "جارٍ تنزيل التحديث في الخلفية…"; break;
            case "paused": message = "التنزيل متوقف مؤقتًا."; break;
            case "ready": message = "اكتمل التنزيل وتم التحقق من سلامة الملف."; break;
            case "failed": message = error == null ? "تعذر إكمال التحديث." : error; break;
            default: message = "الإصدار الجديد متاح. يمكنك تنزيله الآن.";
        }
        stateText.setText(message);
        int percent = total > 0 ? (int) Math.min(100L, downloaded * 100L / total) : 0;
        if ("ready".equals(status)) percent = 100;
        progressBar.setIndeterminate("downloading".equals(status) && total <= 0);
        progressBar.setProgress(percent);
        sizeText.setText(formatSize(downloaded) + " / " + (total > 0 ? formatSize(total) : "يُحسب الحجم") + "  •  " + percent + "%");
        speedText.setText("السرعة: " + (speed > 0 ? formatSize((long) speed) + "/s" : "—"));

        boolean showPrimary = "available".equals(status) || "ready".equals(status) || "failed".equals(status);
        primaryButton.setVisibility(showPrimary ? View.VISIBLE : View.GONE);
        pauseButton.setVisibility(("downloading".equals(status) || "paused".equals(status)) ? View.VISIBLE : View.GONE);
        cancelButton.setVisibility(("downloading".equals(status) || "paused".equals(status) || "failed".equals(status)) ? View.VISIBLE : View.GONE);
        primaryButton.setText("ready".equals(status) ? "تثبيت الآن" :
            ("failed".equals(status) ? "إعادة المحاولة" : "تنزيل التحديث"));
        pauseButton.setText("paused".equals(status) ? "استئناف التنزيل" : "إيقاف مؤقت");
    }

    private void setStatus(String status, String message) {
        renderState(status, 0L, -1L, 0d, message);
    }

    private static String formatSize(long bytes) {
        if (bytes < 0) return "—";
        if (bytes < 1024L) return bytes + " B";
        if (bytes < 1024L * 1024L) return String.format(Locale.getDefault(), "%.1f KB", bytes / 1024d);
        if (bytes < 1024L * 1024L * 1024L) return String.format(Locale.getDefault(), "%.1f MB", bytes / (1024d * 1024d));
        return String.format(Locale.getDefault(), "%.2f GB", bytes / (1024d * 1024d * 1024d));
    }

    private static boolean verifySha256(File file, String expectedDigest) throws Exception {
        if (expectedDigest == null || !expectedDigest.matches("(?i)^sha256:[a-f0-9]{64}$")) return false;
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        try (FileInputStream input = new FileInputStream(file)) {
            byte[] buffer = new byte[64 * 1024];
            int count;
            while ((count = input.read(buffer)) != -1) digest.update(buffer, 0, count);
        }
        StringBuilder actual = new StringBuilder(64);
        for (byte value : digest.digest()) actual.append(String.format(Locale.ROOT, "%02x", value));
        return expectedDigest.substring("sha256:".length()).equalsIgnoreCase(actual.toString());
    }

    private int dp(int value) {
        return Math.round(value * activity.getResources().getDisplayMetrics().density);
    }
}
