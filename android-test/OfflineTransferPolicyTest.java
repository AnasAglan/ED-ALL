package app.lovable.edall;

import org.junit.Test;
import static org.junit.Assert.*;

public final class OfflineTransferPolicyTest {
    @Test
    public void acceptsAValidatedRangeContinuation() {
        assertTrue(OfflineTransferPolicy.shouldAppend(
            1024L, 206, "bytes 1024-2047/4096", "\"media-v1\"", "\"media-v1\""
        ));
    }

    @Test
    public void rejectsWrongRangeStartAndNonPartialResponses() {
        assertFalse(OfflineTransferPolicy.shouldAppend(
            1024L, 206, "bytes 0-1023/4096", "\"v1\"", "\"v1\""
        ));
        assertFalse(OfflineTransferPolicy.shouldAppend(
            1024L, 200, null, "\"v1\"", "\"v1\""
        ));
    }

    @Test
    public void rejectsRangeWhenEntityValidatorChanges() {
        assertFalse(OfflineTransferPolicy.shouldAppend(
            1024L, 206, "bytes 1024-2047/4096", "\"v1\"", "\"v2\""
        ));
    }

    @Test
    public void rejectsMalformedAndUnknownTotalContentRanges() {
        assertFalse(OfflineTransferPolicy.shouldAppend(
            1024L, 206, "bytes 1024-2047/*", "", ""
        ));
        assertFalse(OfflineTransferPolicy.shouldAppend(
            1024L, 206, "bytes 1024-2047/4096-extra", "", ""
        ));
    }

    @Test
    public void parsesRangeTotalAndRetryableHttpStatuses() {
        assertEquals(4096L, OfflineTransferPolicy.parseTotalBytes("bytes 1024-2047/4096"));
        assertEquals(-1L, OfflineTransferPolicy.parseTotalBytes("bytes 0-1023/*"));
        for (int status : new int[]{408, 425, 429, 500, 502, 503, 504}) {
            assertTrue(OfflineTransferPolicy.isRetryableStatus(status));
        }
        assertFalse(OfflineTransferPolicy.isRetryableStatus(403));
        assertFalse(OfflineTransferPolicy.isRetryableStatus(404));
    }

    @Test
    public void usesBoundedBackoffAndRetryAfter() {
        assertEquals(750L, OfflineTransferPolicy.retryDelayMillis(1, null));
        assertEquals(1500L, OfflineTransferPolicy.retryDelayMillis(2, null));
        assertEquals(2000L, OfflineTransferPolicy.retryDelayMillis(3, "2"));
        assertEquals(15000L, OfflineTransferPolicy.retryDelayMillis(3, "999"));
    }
}
