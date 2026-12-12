package app.lovable.edall;

import java.util.regex.Matcher;
import java.util.regex.Pattern;

public final class OfflineTransferPolicy {
    private static final Pattern CONTENT_RANGE = Pattern.compile(
        "^bytes\\s+(\\d+)-(\\d+)/(\\d+)$",
        Pattern.CASE_INSENSITIVE
    );

    private OfflineTransferPolicy() {}

    public static boolean shouldAppend(
        long savedOffset,
        int statusCode,
        String contentRange,
        String expectedValidator,
        String responseValidator
    ) {
        if (savedOffset <= 0L || statusCode != 206 || contentRange == null) return false;
        Matcher matcher = CONTENT_RANGE.matcher(contentRange.trim());
        if (!matcher.matches()) return false;
        try {
            long start = Long.parseLong(matcher.group(1));
            long end = Long.parseLong(matcher.group(2));
            long total = Long.parseLong(matcher.group(3));
            if (start != savedOffset || end < start || total <= end) return false;
            // If-Range already asks the server to return a full 200 response
            // when the entity changed. Some providers omit ETag on 206 responses;
            // compare it when present, but do not reject a valid range solely because
            // the response omitted the validator header.
            if (expectedValidator != null && !expectedValidator.isEmpty() &&
                responseValidator != null && !responseValidator.isEmpty() &&
                !expectedValidator.equals(responseValidator)) {
                return false;
            }
            return true;
        } catch (NumberFormatException ignored) {
            return false;
        }
    }

    public static long parseTotalBytes(String contentRange) {
        if (contentRange == null) return -1L;
        Matcher matcher = CONTENT_RANGE.matcher(contentRange.trim());
        if (!matcher.matches()) return -1L;
        try { return Long.parseLong(matcher.group(3)); }
        catch (NumberFormatException ignored) { return -1L; }
    }

    public static boolean isRetryableStatus(int status) {
        return status == 408 || status == 425 || status == 429 ||
            status == 500 || status == 502 || status == 503 || status == 504;
    }

    public static long retryDelayMillis(int attempt, String retryAfter) {
        int ordinal = Math.max(1, Math.min(8, attempt));
        if (retryAfter != null && !retryAfter.trim().isEmpty()) {
            try {
                long seconds = Long.parseLong(retryAfter.trim());
                return Math.max(250L, Math.min(15000L, seconds * 1000L));
            } catch (NumberFormatException ignored) {
                // RFC 7231 date-form Retry-After is intentionally ignored here;
                // the bounded exponential delay below remains safe.
            }
        }
        return Math.min(12000L, 750L * (1L << (ordinal - 1)));
    }
}
