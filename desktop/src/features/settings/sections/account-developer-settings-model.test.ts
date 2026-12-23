import { describe, expect, it } from "vitest";
import {
  formatBytes,
  formatSearchJobState,
  formatTimestamp,
  getSearchIndexActivity,
  searchJobIsCancelable,
} from "./account-developer-settings-model";
import type { SearchIndexStatus } from "@/core/types";

const translate = (_key: string, options: { defaultValue: string }) => options.defaultValue;

describe("account-developer-settings-model", () => {
  it("formats byte counts", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(1024)).toBe("1.0 KB");
  });

  it("formats valid timestamps and ignores invalid ones", () => {
    expect(formatTimestamp(null)).toBeNull();
    expect(formatTimestamp(Number.NaN)).toBeNull();
    expect(formatTimestamp(0)).toEqual(expect.any(String));
  });

  it("identifies cancelable search jobs and formats states", () => {
    expect(searchJobIsCancelable("queued")).toBe(true);
    expect(searchJobIsCancelable("running")).toBe(true);
    expect(searchJobIsCancelable("completed")).toBe(false);
    expect(formatSearchJobState(translate, "cancelled")).toBe("Cancelled");
  });

  it("does not let a completed job hide unfinished room history", () => {
    const status: SearchIndexStatus = {
      historyWindowDays: 90,
      historyLimitedRooms: 0,
      requestLimitedRooms: 0,
      crawlerRunning: false,
      currentRoomId: null,
      deferredEvents: 0,
      errorCount: 0,
      indexedEncryptedRooms: 2,
      lastError: null,
      lastIndexedTimestamp: null,
      pendingCheckpoints: 1,
      rebuildJob: {
        jobId: "job",
        processedRooms: 3,
        roomIds: null,
        state: "completed",
        totalRooms: 3,
      },
      totalEncryptedRooms: 3,
      roomBreakdown: [],
    };

    expect(getSearchIndexActivity(status)).toBe("paused");
    expect(getSearchIndexActivity({ ...status, pendingCheckpoints: 0, requestLimitedRooms: 1 })).toBe("paused");
    expect(getSearchIndexActivity({ ...status, pendingCheckpoints: 0, deferredEvents: 19 })).toBe("idle");
  });

  it("reports active crawler work without inventing a percentage", () => {
    const status: SearchIndexStatus = {
      historyWindowDays: 90,
      historyLimitedRooms: 0,
      requestLimitedRooms: 0,
      crawlerRunning: true,
      currentRoomId: "!room:example.org",
      deferredEvents: 0,
      errorCount: 0,
      indexedEncryptedRooms: 2,
      lastError: null,
      lastIndexedTimestamp: null,
      pendingCheckpoints: 1,
      rebuildJob: {
        jobId: "completed-job",
        processedRooms: 3,
        roomIds: null,
        state: "completed",
        totalRooms: 3,
      },
      totalEncryptedRooms: 3,
      roomBreakdown: [],
    };

    expect(getSearchIndexActivity(status)).toBe("indexing");
    expect(getSearchIndexActivity({ ...status, currentRoomId: null, pendingCheckpoints: 0 }))
      .toBe("idle");
    expect(getSearchIndexActivity({ ...status, crawlerRunning: false, pendingCheckpoints: 0 }))
      .toBe("idle");
    expect(getSearchIndexActivity({ ...status, crawlerRunning: false, rebuildJob: { ...status.rebuildJob!, state: "queued" } }))
      .toBe("indexing");
  });
});
