package app.lovable.edall;

import java.util.regex.Matcher;
import java.util.regex.Pattern;

public final class UpdateTransferPolicy {
    private static final Pattern CONTENT_RANGE =
        Pattern.compile("^bytes\\s+(\\d+)-(\\d+)/(\\d+|\\*)$", Pattern.CASE_INSENSITIVE);

    private UpdateTransferPolicy() {}

    public static boolean shouldAppend(
        long existingBytes,
        int responseCode,
        String contentRange,
        String previousEtag,
        String responseEtag,
        String previousLastModified,
        String responseLastModified
    ) {
        if (existingBytes <= 0 || responseCode != 206 || contentRange == null) return false;
        Matcher matcher = CONTENT_RANGE.matcher(contentRange.trim());
        if (!matcher.matches()) return false;
        try {
            if (Long.parseLong(matcher.group(1)) != existingBytes) return false;
            if (Long.parseLong(matcher.group(2)) < existingBytes) return false;
        } catch (NumberFormatException invalid) {
            return false;
        }
        if (previousEtag != null && !previousEtag.isEmpty() &&
            !previousEtag.equals(responseEtag)) return false;
        return previousLastModified == null || previousLastModified.isEmpty() ||
            previousLastModified.equals(responseLastModified);
    }

    public static long parseTotalBytes(String contentRange, long contentLength, long offset) {
        if (contentRange != null) {
            Matcher matcher = CONTENT_RANGE.matcher(contentRange.trim());
            if (matcher.matches() && !"*".equals(matcher.group(3))) {
                try { return Long.parseLong(matcher.group(3)); }
                catch (NumberFormatException ignored) {}
            }
        }
        return contentLength > 0 ? offset + contentLength : -1L;
    }

    public static boolean shouldRestartFromBeginning(long existingBytes, int responseCode, boolean appendAllowed) {
        if (existingBytes <= 0) return false;
        return responseCode == 200 || !appendAllowed;
    }
}
