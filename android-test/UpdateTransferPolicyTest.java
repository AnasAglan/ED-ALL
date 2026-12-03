package app.lovable.edall;

import org.junit.Test;
import static org.junit.Assert.*;

public final class UpdateTransferPolicyTest {
    @Test
    public void appendsOnlyWhenPartialContentStartsAtSavedOffsetAndValidatorsMatch() {
        assertTrue(UpdateTransferPolicy.shouldAppend(1024, 206, "bytes 1024-2047/4096",
            "\"v1\"", "\"v1\"", "", ""));
    }

    @Test
    public void refusesAChangedEntityTag() {
        assertFalse(UpdateTransferPolicy.shouldAppend(1024, 206, "bytes 1024-2047/4096",
            "\"v1\"", "\"v2\"", "", ""));
    }

    @Test
    public void refusesAContentRangeWithWrongStart() {
        assertFalse(UpdateTransferPolicy.shouldAppend(1024, 206, "bytes 0-1023/4096",
            "", "", "", ""));
    }

    @Test
    public void refusesServerThatIgnoresRangeAndReturnsWholeFile() {
        assertFalse(UpdateTransferPolicy.shouldAppend(1024, 200, null, "v1", "v1", "", ""));
        assertTrue(UpdateTransferPolicy.shouldRestartFromBeginning(1024, 200, false));
    }

    @Test
    public void parsesTotalLengthFromContentRange() {
        assertEquals(4096L, UpdateTransferPolicy.parseTotalBytes("bytes 1024-2047/4096", 1024L, 1024L));
        assertEquals(2048L, UpdateTransferPolicy.parseTotalBytes(null, 1024L, 1024L));
        assertEquals(-1L, UpdateTransferPolicy.parseTotalBytes(null, -1L, 1024L));
    }
}
