export const CHAT_SCROLL = {
    paginateThresholdPx: 300,
    paginatePrefetchScreens: 4,
    initialBackfillScreens: 3,
    scrollIdleSettleMs: 140,
    paginationAnchorSettleMs: 128,
    stickyBottomEpsilonPx: 1.5,
    viewportFillSlackPx: 24,
    farFromBottomItems: 20,
    virtualizerBufferPx: 600,
    replyHighlightMs: 1400,
} as const;

export const CHAT_SKELETON = {
    revealDelayMs: 120,
    minVisibleMs: 150,
    compactRowPx: 22,
    normalRowPx: 44,
    tallRowPx: 240,
    pageRows: 20,
} as const;

export const CHAT_EMBED = {
    urlPreviewReservedHeightPx: 280,
    urlPreviewImageHeightPx: 144,
} as const;
