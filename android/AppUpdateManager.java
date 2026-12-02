package app.lovable.edall;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.widget.Toast;

import androidx.core.content.FileProvider;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.security.MessageDigest;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.ResponseBody;

public final class AppUpdateManager {
    private static final String RELEASE_API = "https://api.github.com/repos/AnasAglan/ED-ALL/releases/tags/Android";
    private static final String USER_AGENT = "ED-ALL-Android-Updater";
    private static final long MAX_APK_BYTES = 200L * 1024L * 1024L;

    private final Activity activity;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final ExecutorService executor = Executors.newSingleThreadExecutor();
    private final OkHttpClient http = new OkHttpClient.Builder()
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(180, TimeUnit.SECONDS)
        .followRedirects(true)
        .followSslRedirects(true)
        .build();

    private volatile File pendingApk;
    private volatile boolean installerLaunched;
    private volatile boolean permissionPromptShown;

    public AppUpdateManager(Activity activity) {
        this.activity = activity;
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
                    if (!response.isSuccessful() || response.body() == null) return;
                    release = new JSONObject(response.body().string());
                }

                if (release.optBoolean("draft") || release.optBoolean("prerelease")) return;
                String releaseBody = release.optString("body", "");
                long remoteVersionCode = readLong(releaseBody, "androidVersionCode");
                String remoteVersionName = readString(releaseBody, "androidVersionName");
                if (remoteVersionCode <= currentVersionCode()) return;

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
                if (apk == null) return;
                String downloadUrl = apk.optString("browser_download_url", "");
                String digest = apk.optString("digest", "");
                if (!isTrustedDownload(downloadUrl) || !digest.matches("(?i)^sha256:[a-f0-9]{64}$")) return;

                final String displayVersion = remoteVersionName.isEmpty()
                    ? String.valueOf(remoteVersionCode) : remoteVersionName;
                final JSONObject selectedApk = apk;
                mainHandler.post(() -> showUpdatePrompt(displayVersion, selectedApk));
            } catch (Exception ignored) {
                // Network failure must never block access to the learning app.
            }
        });
    }

    private long currentVersionCode() throws Exception {
        PackageInfo info = activity.getPackageManager().getPackageInfo(activity.getPackageName(), 0);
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
            return "https".equalsIgnoreCase(uri.getScheme())
                && "github.com".equalsIgnoreCase(uri.getHost());
        } catch (Exception ignored) {
            return false;
        }
    }

    private void showUpdatePrompt(String versionName, JSONObject apk) {
        if (activity.isFinishing() || (Build.VERSION.SDK_INT >= 17 && activity.isDestroyed())) return;
        new AlertDialog.Builder(activity)
            .setTitle("يتوفر تحديث جديد لـ ED ALL")
            .setMessage("الإصدار " + versionName + " متاح الآن. هل تريد تنزيله وتثبيته؟\n\nسيظهر هذا التنبيه مجددًا عند فتح التطبيق إذا اخترت «لاحقًا».")
            .setPositiveButton("تحديث الآن", (dialog, which) -> downloadApk(apk))
            .setNegativeButton("لاحقًا", (dialog, which) -> dialog.dismiss())
            .setCancelable(true)
            .show();
    }

    private void downloadApk(JSONObject apk) {
        Toast.makeText(activity, "جارٍ تنزيل تحديث ED ALL والتحقق منه…", Toast.LENGTH_LONG).show();
        executor.execute(() -> {
            File partial = null;
            try {
                String url = apk.getString("browser_download_url");
                String expected = apk.getString("digest").substring("sha256:".length()).toLowerCase(Locale.ROOT);
                File directory = new File(activity.getCacheDir(), "updates");
                if (!directory.exists() && !directory.mkdirs()) throw new Exception("تعذر تجهيز مساحة التحديث.");
                File destination = new File(directory, "EdAll-update.apk");
                partial = new File(directory, "EdAll-update.apk.partial");

                Request request = new Request.Builder()
                    .url(url)
                    .header("User-Agent", USER_AGENT)
                    .header("Accept", "application/octet-stream")
                    .get()
                    .build();

                MessageDigest sha256 = MessageDigest.getInstance("SHA-256");
                long bytesWritten = 0;
                try (Response response = http.newCall(request).execute()) {
                    if (!response.isSuccessful() || response.body() == null) {
                        throw new Exception("تعذر تنزيل ملف التحديث من GitHub.");
                    }
                    ResponseBody responseBody = response.body();
                    long declaredLength = responseBody.contentLength();
                    if (declaredLength > MAX_APK_BYTES) throw new Exception("حجم ملف التحديث أكبر من الحد المسموح.");
                    try (InputStream input = responseBody.byteStream();
                         FileOutputStream output = new FileOutputStream(partial, false)) {
                        byte[] buffer = new byte[64 * 1024];
                        int count;
                        while ((count = input.read(buffer)) != -1) {
                            bytesWritten += count;
                            if (bytesWritten > MAX_APK_BYTES) throw new Exception("حجم ملف التحديث أكبر من الحد المسموح.");
                            sha256.update(buffer, 0, count);
                            output.write(buffer, 0, count);
                        }
                        output.getFD().sync();
                    }
                }

                StringBuilder actual = new StringBuilder();
                for (byte value : sha256.digest()) actual.append(String.format(Locale.ROOT, "%02x", value));
                if (!expected.equals(actual.toString())) {
                    throw new Exception("تعذر التحقق من سلامة ملف التحديث. لن يتم تثبيته.");
                }
                if (bytesWritten < 1024L * 1024L) throw new Exception("ملف التحديث غير مكتمل.");
                if (destination.exists() && !destination.delete()) throw new Exception("تعذر استبدال ملف التحديث السابق.");
                if (!partial.renameTo(destination)) throw new Exception("تعذر حفظ ملف التحديث بعد التحقق منه.");
                pendingApk = destination;
                mainHandler.post(this::resumePendingInstall);
            } catch (Exception error) {
                if (partial != null) partial.delete();
                mainHandler.post(() -> Toast.makeText(activity,
                    error.getMessage() == null ? "تعذر إكمال التحديث." : error.getMessage(),
                    Toast.LENGTH_LONG).show());
            }
        });
    }

    public void resumePendingInstall() {
        File apk = pendingApk;
        if (apk == null || !apk.isFile() || installerLaunched || activity.isFinishing()) return;
        if (Build.VERSION.SDK_INT >= 26 && !activity.getPackageManager().canRequestPackageInstalls()) {
            if (permissionPromptShown) return;
            permissionPromptShown = true;
            new AlertDialog.Builder(activity)
                .setTitle("السماح بتثبيت تحديث ED ALL")
                .setMessage("يتطلب Android السماح لهذا التطبيق بتثبيت تحديثه. افتح إعدادات المصدر وفعّل السماح، ثم ارجع إلى ED ALL.")
                .setPositiveButton("فتح الإعدادات", (dialog, which) -> {
                    Intent settings = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.parse("package:" + activity.getPackageName()));
                    activity.startActivity(settings);
                })
                .setNegativeButton("لاحقًا", (dialog, which) -> {
                    pendingApk = null;
                    permissionPromptShown = false;
                    if (apk.exists()) apk.delete();
                })
                .show();
            return;
        }

        try {
            Uri contentUri = FileProvider.getUriForFile(
                activity, activity.getPackageName() + ".fileprovider", apk);
            Intent install = new Intent(Intent.ACTION_INSTALL_PACKAGE);
            install.setDataAndType(contentUri, "application/vnd.android.package-archive");
            install.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            install.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            installerLaunched = true;
            activity.startActivity(install);
        } catch (Exception error) {
            installerLaunched = false;
            Toast.makeText(activity, "تعذر فتح مُثبّت Android: " + error.getMessage(), Toast.LENGTH_LONG).show();
        }
    }
}