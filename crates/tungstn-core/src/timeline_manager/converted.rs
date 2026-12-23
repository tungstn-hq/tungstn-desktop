use crate::timeline::{TimelineEventData, TimelineItemData};

#[derive(Clone)]
pub(super) struct ConvertedTimelineEvent {
    pub(super) data: TimelineEventData,
    pub(super) is_local_echo: bool,
    pub(super) local_transaction_id: Option<String>,
    pub(super) local_sent_event_id: Option<String>,
    pub(super) remote_transaction_id: Option<String>,
}

#[derive(Clone)]
pub(super) enum ConvertedTimelineItem {
    Event(ConvertedTimelineEvent),
    Virtual(TimelineItemData),
}
