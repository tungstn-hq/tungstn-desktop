use std::time::{Duration, Instant};

use matrix_sdk::{
    deserialized_responses::TimelineEvent, test_utils::mocks::RoomContextResponseTemplate,
};

use super::*;

#[tokio::test]
#[ignore = "manual timed replay of the synthetic room context"]
async fn measure_recorded_timeline_open() {
    let fixture = RoomResolutionFixture::new().await;
    let server = &fixture.primary_server;
    server.mock_room_state_encryption().plain().mount().await;
    server.mock_get_members().ok(vec![]).mount().await;
    let mut events: Vec<_> = include_str!("timeline_open_room.jsonl")
        .lines()
        .map(|line| {
            TimelineEvent::from_plaintext(serde_json::from_str(line).expect("fixture event"))
        })
        .collect();
    let event_count = events.len();
    let after = events.split_off(13);
    let target = events.pop().expect("fixture has a target");
    events.reverse(); // Matrix /context returns events_before newest first.
    server
        .mock_room_event_context()
        .room(owned_room_id(JOINED_ROOM_ID))
        .match_event_id()
        .ok(RoomContextResponseTemplate::new(target)
            .events_before(events)
            .events_after(after))
        .mount()
        .await;

    let mut samples = [Vec::new(), Vec::new()];
    let mut sizes = [Vec::new(), Vec::new()];
    // Ten warmups keep every measured generation number two digits wide.
    for round in 0..45 {
        for slot in 0..2 {
            let mode = (round + slot) % 2;
            let mut args = json!({"clientId":fixture.primary_client_id,"roomId":JOINED_ROOM_ID,
                "eventId":"$record12","numContextEvents":50});
            if mode == 1 {
                args["itemsOnly"] = json!(true);
            }
            let started = Instant::now();
            let opened = dispatch(&fixture.state, "open_room_timeline_around_event", args)
                .await
                .expect("focused room opens");
            let envelope = json!({"id":"1","type":"response","ok":opened});
            let wire = serde_json::to_string(&envelope).expect("serialize response");
            let elapsed = started.elapsed();
            let items = envelope["ok"]["initialItems"]
                .as_array()
                .expect("ordered items");
            assert_eq!(
                items.iter().filter(|row| row["type"] == "Event").count(),
                event_count
            );
            assert!(items.iter().any(|row| row["type"] == "DateDivider"));
            if round >= 5 {
                sizes[mode].push(wire.len() + 1); // stdout appends LF.
                samples[mode].push(elapsed);
            }
        }
    }
    for (mode, times) in samples.iter_mut().enumerate() {
        times.sort_unstable();
        sizes[mode].sort_unstable();
        let ms = |d: Duration| d.as_secs_f64() * 1000.0;
        eprintln!(
            "itemsOnly={} n={} bytes={}..{} median_ms={:.3} p95_ms={:.3}",
            mode == 1,
            times.len(),
            sizes[mode][0],
            sizes[mode][39],
            (ms(times[19]) + ms(times[20])) / 2.0,
            ms(times[37])
        );
    }
    fixture.cleanup();
}
