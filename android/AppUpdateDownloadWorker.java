package app.lovable.edall;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.net.Uri;
import android.os.Build;
import android.os.SystemClock;

import androidx.annotation.NonNull;
import androidx.core.app.NotificationCompat;
import androidx.work.Data;
import androidx.work.ForegroundInfo;
import androidx.work.Worker;
import androidx.work.WorkerParameters;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.security.MessageDigest;
import java.util.Locale;
import java.util.concurrent.TimeUnit;

import okhttp3.Call;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.ResponseBody;

public final class AppUpdateDownloadWorker extends Worker {
    public static final String KEY_URL = "url";
    public static final String KEY_VERSION = "version";
    public static final String KEY_DIGEST = "digest";
    public static final String KEY_EXPECTED_BYTES = "expectedBytes";
    public static final String PROGRESS_DOWNLOADED = "bytesDownloaded";
    public static final String PROGRESS_TOTAL = "totalBytes";
    public static final String PROGRESS_PERCENT = "percent";
    public static final String PROGRESS_SPEED = "speedBytesPerSecond";

    private static final String CHANNEL_ID = "edall_app_updates";
    private static final int NOTIFICATION_ID = 26505;
    private static final long MAX_APK_BYTES = 200L * 1024L * 1024L;
    private static final String PREFS = "edall_app_updates";
    private final OkHttpClient http = new OkHttpClient.Builder()
        .connectTimeout(20, TimeUnit.SECONDS)
        .readTimeout(180, TimeUnit.SECONDS)
        .callTimeout(4, TimeUnit.HOURS)
        .followRedirects(true)
        .followSslRedirects(true)
        .build();

    private volatile Call activeCall;

    public AppUpdateDownloadWorker(@NonNull Context context, @NonNull WorkerParameters params) {
        super(context, params);
    }

    @NonNull
    @Override
    public Result doWork() {
        File partial = null;
        try {
            String url = getInputData().getString(KEY_URL);
            String version = getInputData().getString(KEY_VERSION);
            String expectedDigest = getInputData().getString(KEY_DIGEST);
            long expectedBytes = getInputData().getLong(KEY_EXPECTED_BYTES, -1L);
            if (!isTrustedReleaseUrl(url) || version == null ||
                !version.matches("[A-Za-z0-9._-]{1,40}") ||
                expectedDigest == null || !expectedDigest.matches("(?i)^sha256:[a-f0-9]{64}$")) {
                return Result.failure(errorData("بيانات التحديث غير صالحة."));
            }

            File directory = new File(getApplicationContext().getFilesDir(), "updates");
            if (!directory.exists() && !directory.mkdirs()) {
                return Result.failure(errorData("تعذر إنشاء مجلد التحديثات."));
            }
            partial = new File(directory, "EdAll-" + version + ".apk.partial");
            File destination = new File(directory, "EdAll-" + version + ".apk");
            if (expectedBytes > MAX_APK_BYTES || partial.length() > MAX_APK_BYTES) {
                partial.delete();
                return Result.failure(errorData("حجم ملف التحديث أكبر من الحد المسموح."));
            }

            android.content.SharedPreferences prefs = getApplicationContext()
                .getSharedPreferences(PREFS, Context.MODE_PRIVATE);
            String previousEtag = prefs.getString("etag", "");
            String previousModified = prefs.getString("lastModified", "");
            long offset = partial.isFile() ? partial.length() : 0L;
            Request.Builder requestBuilder = new Request.Builder()
                .url(url)
                .header("User-Agent", "ED-ALL-Android-Updater")
                .header("Accept", "application/octet-stream")
                .get();
            if (offset > 0) {
                requestBuilder.header("Range", "bytes=" + offset + "-");
                String validator = !previousEtag.isEmpty() ? previousEtag : previousModified;
                if (!validator.isEmpty()) requestBuilder.header("If-Range", validator);
            }

            setForegroundAsync(foregroundInfo("جارٍ تنزيل تحديث ED ALL", 0, false)).get(15, TimeUnit.SECONDS);
            Response response = execute(requestBuilder.build());
            boolean append = offset > 0 && UpdateTransferPolicy.shouldAppend(
                offset, response.code(), response.header("Content-Range"),
                previousEtag, response.header("ETag"),
                previousModified, response.header("Last-Modified"));

            if (offset > 0 && response.code() == 416) {
                // The server no longer accepts the saved byte range; restart cleanly.
                response.close();
                partial.delete();
                offset = 0L;
                prefs.edit().remove("etag").remove("lastModified").apply();
                response = execute(new Request.Builder().url(url)
                    .header("User-Agent", "ED-ALL-Android-Updater")
                    .header("Accept", "application/octet-stream")
                    .get().build());
            } else if (offset > 0 && !append && response.code() == 206) {
                response.close();
                partial.delete();
                offset = 0L;
                prefs.edit().remove("etag").remove("lastModified").apply();
                response = execute(new Request.Builder().url(url)
                    .header("User-Agent", "ED-ALL-Android-Updater")
                    .header("Accept", "application/octet-stream")
                    .get().build());
            }

            if (!response.isSuccessful() || response.body() == null) {
                int status = response.code();
                response.close();
                if (status == 408 || status == 429 || status >= 500) return Result.retry();
                return Result.failure(errorData("تعذر تنزيل ملف التحديث من GitHub (HTTP " + status + ")."));
            }

            if (response.code() == 206 && offset == 0L) {
                String range = response.header("Content-Range", "");
                if (!range.toLowerCase(Locale.ROOT).startsWith("bytes 0-")) {
                    response.close();
                    return Result.failure(errorData("استجابة خادم التحديث غير صالحة."));
                }
            }

            ResponseBody body = response.body();
            long contentLength = body.contentLength();
            long totalBytes = UpdateTransferPolicy.parseTotalBytes(
                response.header("Content-Range"), contentLength, append ? offset : 0L);
            if (totalBytes <= 0 && expectedBytes > 0) totalBytes = expectedBytes;
            if (expectedBytes > 0 && totalBytes > 0 && expectedBytes != totalBytes) {
                response.close();
                partial.delete();
                return Result.failure(errorData("حجم ملف التحديث لا يطابق بيانات الإصدار."));
            }
            if (totalBytes > MAX_APK_BYTES) {
                response.close();
                partial.delete();
                return Result.failure(errorData("حجم ملف التحديث أكبر من الحد المسموح."));
            }

            String etag = response.header("ETag");
            String lastModified = response.header("Last-Modified");
            if (etag != null) prefs.edit().putString("etag", etag).apply();
            if (lastModified != null) prefs.edit().putString("lastModified", lastModified).apply();

            MessageDigest sha256 = MessageDigest.getInstance("SHA-256");
            if (append && offset > 0) {
                try (InputStream existing = new java.io.FileInputStream(partial)) {
                    byte[] oldBuffer = new byte[64 * 1024];
                    int read;
                    while ((read = existing.read(oldBuffer)) != -1) sha256.update(oldBuffer, 0, read);
                }
            } else {
                offset = 0L;
            }

            long downloaded = offset;
            long lastSampleBytes = downloaded;
            long lastSampleAt = SystemClock.elapsedRealtime();
            double speed = 0d;
            try (Response closeResponse = response;
                 InputStream input = body.byteStream();
                 FileOutputStream output = new FileOutputStream(partial, append)) {
                byte[] buffer = new byte[64 * 1024];
                int count;
                while ((count = input.read(buffer)) != -1) {
                    if (isStopped()) {
                        output.flush();
                        output.getFD().sync();
                        return Result.failure(errorData("تم إيقاف مهمة التنزيل؛ يمكنك استئنافها من التطبيق."));
                    }
                    downloaded += count;
                    if (downloaded > MAX_APK_BYTES || (totalBytes > 0 && downloaded > totalBytes)) {
                        throw new IOException("تجاوز ملف التحديث الحجم المتوقع.");
                    }
                    output.write(buffer, 0, count);
                    sha256.update(buffer, 0, count);
                    long now = SystemClock.elapsedRealtime();
                    if (now - lastSampleAt >= 500L) {
                        speed = Math.max(0d, (downloaded - lastSampleBytes) * 1000d / (now - lastSampleAt));
                        lastSampleAt = now;
                        lastSampleBytes = downloaded;
                        publishProgress(downloaded, totalBytes, speed);
                    }
                }
                output.flush();
                output.getFD().sync();
            }

            if (totalBytes > 0 && downloaded != totalBytes) return Result.retry();
            if (downloaded < 1024L * 1024L) {
                partial.delete();
                return Result.failure(errorData("ملف التحديث غير مكتمل."));
            }

            StringBuilder actual = new StringBuilder(64);
            for (byte value : sha256.digest()) actual.append(String.format(Locale.ROOT, "%02x", value));
            String expected = expectedDigest.substring("sha256:".length()).toLowerCase(Locale.ROOT);
            if (!expected.equals(actual.toString())) {
                partial.delete();
                return Result.failure(errorData("فشل التحقق من SHA-256 لملف التحديث. لن يتم تثبيته."));
            }

            if (destination.exists() && !destination.delete()) {
                return Result.failure(errorData("تعذر استبدال ملف التحديث السابق."));
            }
            // Both files live in the same private directory; rename is atomic on the same filesystem.
            if (!partial.renameTo(destination)) {
                return Result.failure(errorData("تعذر حفظ ملف التحديث بعد التحقق منه."));
            }

            prefs.edit()
                .putString("status", "ready")
                .putString("version", version)
                .putString("apkPath", destination.getAbsolutePath())
                .remove("etag")
                .remove("lastModified")
                .apply();
            publishProgress(downloaded, downloaded, 0d);
            setForegroundAsync(foregroundInfo("اكتمل تنزيل تحديث ED ALL", 100, true)).get(10, TimeUnit.SECONDS);
            return Result.success(new Data.Builder().putString("apkPath", destination.getAbsolutePath())
                .putString("version", version).build());
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            return Result.retry();
        } catch (IOException networkOrFileError) {
            if (isStopped()) return Result.failure(errorData("توقفت مهمة التنزيل. يمكنك استئنافها من التطبيق."));
            return Result.retry();
        } catch (Exception error) {
            return Result.failure(errorData(error.getMessage() == null ? "تعذر إكمال تنزيل التحديث." : error.getMessage()));
        }
    }

    private Response execute(Request request) throws IOException {
        activeCall = http.newCall(request);
        return activeCall.execute();
    }

    @Override
    public void onStopped() {
        Call call = activeCall;
        if (call != null) call.cancel();
        super.onStopped();
    }

    private void publishProgress(long downloaded, long total, double speed) {
        int percent = total > 0 ? (int) Math.min(100L, downloaded * 100L / total) : 0;
        Data progress = new Data.Builder()
            .putLong(PROGRESS_DOWNLOADED, downloaded)
            .putLong(PROGRESS_TOTAL, total)
            .putInt(PROGRESS_PERCENT, percent)
            .putDouble(PROGRESS_SPEED, speed)
            .build();
        setProgressAsync(progress);
        setForegroundAsync(foregroundInfo("جارٍ تنزيل تحديث ED ALL — " + percent + "%", percent, total <= 0));
    }

    private ForegroundInfo foregroundInfo(String message, int percent, boolean indeterminate) {
        Context context = getApplicationContext();
        NotificationManager manager = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
        if (Build.VERSION.SDK_INT >= 26) {
            NotificationChannel channel = new NotificationChannel(CHANNEL_ID, "تحديثات ED ALL", NotificationManager.IMPORTANCE_LOW);
            channel.setDescription("حالة تنزيل تحديث التطبيق");
            manager.createNotificationChannel(channel);
        }
        Intent launch = context.getPackageManager().getLaunchIntentForPackage(context.getPackageName());
        PendingIntent pending = launch == null ? null : PendingIntent.getActivity(context, 26505, launch,
            PendingIntent.FLAG_UPDATE_CURRENT | (Build.VERSION.SDK_INT >= 23 ? PendingIntent.FLAG_IMMUTABLE : 0));
        NotificationCompat.Builder builder = new NotificationCompat.Builder(context, CHANNEL_ID)
            .setSmallIcon(context.getApplicationInfo().icon)
            .setContentTitle("ED ALL")
            .setContentText(message)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setCategory(NotificationCompat.CATEGORY_PROGRESS)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setProgress(100, percent, indeterminate);
        if (pending != null) builder.setContentIntent(pending);
        Notification notification = builder.build();
        if (Build.VERSION.SDK_INT >= 29) {
            return new ForegroundInfo(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
        }
        return new ForegroundInfo(NOTIFICATION_ID, notification);
    }

    private static Data errorData(String message) {
        return new Data.Builder().putString("error", message).build();
    }

    private static boolean isTrustedReleaseUrl(String rawUrl) {
        try {
            Uri uri = Uri.parse(rawUrl);
            return "https".equalsIgnoreCase(uri.getScheme()) &&
                "github.com".equalsIgnoreCase(uri.getHost()) &&
                (uri.getPath() != null && uri.getPath().contains("/releases/download/"));
        } catch (Exception ignored) {
            return false;
        }
    }
}
