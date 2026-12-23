use std::time::Duration;

use matrix_sdk::ruma::{
    events::rtc::notification::NotificationType, owned_event_id, room_id, user_id,
};
use matrix_sdk_test::{JoinedRoomBuilder, event_factory::EventFactory};

use super::*;
use crate::event_bus::AppEvent;

async fn recv_ignored_users_changed(
    events: &mut tokio::sync::broadcast::Receiver<AppEvent>,
) -> AppEvent {
    loop {
        let event = events
            .recv()
            .await
            .expect("ignored-user event receiver remains open");
        if matches!(event, AppEvent::IgnoredUsersChanged { .. }) {
            return event;
        }
    }
}

#[tokio::test]
async fn repeated_start_owns_one_event_handler_generation() -> Result<()> {
    let context = TestContext::new()?;
    let server = MatrixMockServer::new().await;
    let session = client_session(server.client_builder().build().await);
    context
        .manager
        .try_insert_session(session.clone())
        .expect("client runtime is registered");

    context.manager.start_sync(CLIENT_ID).await?;
    let first = context
        .manager
        .registered_sync_service(CLIENT_ID)
        .expect("first sync is registered");
    context.manager.start_sync(CLIENT_ID).await?;
    let current = context
        .manager
        .registered_sync_service(CLIENT_ID)
        .expect("replacement sync is registered");
    let mut events = context.manager.events.subscribe();
    let room_id = room_id!("!typing:example.org");
    let typing_user = user_id!("@bob:example.org");
    let event_factory = EventFactory::new().sender(typing_user);
    let notification_event_id = owned_event_id!("$first-notification:example.org");

    server
        .sync_room(
            &session.client,
            JoinedRoomBuilder::new(room_id)
                .add_typing(event_factory.typing(vec![typing_user]))
                .add_timeline_event(
                    event_factory
                        .rtc_notification(NotificationType::Ring)
                        .event_id(&notification_event_id),
                ),
        )
        .await;

    let mut typing_events = Vec::new();
    let mut call_events = Vec::new();
    while let Ok(event) = events.try_recv() {
        match event {
            AppEvent::TypingChanged { .. } => typing_events.push(event),
            AppEvent::RtcCallIncoming { .. } => call_events.push(event),
            _ => {}
        }
    }
    assert_eq!(typing_events.len(), 1);
    assert_eq!(call_events.len(), 1);
    assert!(matches!(
        &typing_events[0],
        AppEvent::TypingChanged {
            client_id,
            room_id: actual_room_id,
            user_ids,
        } if client_id == CLIENT_ID
            && actual_room_id == room_id.as_str()
            && user_ids == &[typing_user.to_string()]
    ));
    assert!(matches!(
        &call_events[0],
        AppEvent::RtcCallIncoming {
            client_id,
            room_id: actual_room_id,
            notification_event_id: actual_event_id,
            caller_id,
            ..
        } if client_id == CLIENT_ID
            && actual_room_id == room_id.as_str()
            && actual_event_id == notification_event_id.as_str()
            && caller_id == typing_user.as_str()
    ));

    assert!(first.clone().start().await.is_err());
    tokio::time::timeout(Duration::from_secs(2), async {
        current.stop().await;
        current.stop().await;
    })
    .await
    .expect("repeated sync stop remains non-blocking");

    let stopped_notification_id = owned_event_id!("$stopped-notification:example.org");
    server
        .sync_room(
            &session.client,
            JoinedRoomBuilder::new(room_id)
                .add_typing(event_factory.typing(vec![typing_user]))
                .add_timeline_event(
                    event_factory
                        .rtc_notification(NotificationType::Ring)
                        .event_id(&stopped_notification_id),
                ),
        )
        .await;
    while let Ok(event) = events.try_recv() {
        assert!(
            !matches!(
                event,
                AppEvent::TypingChanged { .. } | AppEvent::RtcCallIncoming { .. }
            ),
            "stopped sync generations must not dispatch Matrix event handlers"
        );
    }
    Ok(())
}

#[tokio::test]
async fn repeated_start_owns_one_ignored_user_watcher() -> Result<()> {
    let context = TestContext::new()?;
    let server = MatrixMockServer::new().await;
    let session = client_session(server.client_builder().build().await);
    context
        .manager
        .try_insert_session(session.clone())
        .expect("client runtime is registered");

    context.manager.start_sync(CLIENT_ID).await?;
    let first = context
        .manager
        .registered_sync_service(CLIENT_ID)
        .expect("first sync is registered");
    context.manager.start_sync(CLIENT_ID).await?;
    let current = context
        .manager
        .registered_sync_service(CLIENT_ID)
        .expect("replacement sync is registered");
    let mut events = context.manager.events.subscribe();
    let ignored_user = user_id!("@ignored:example.org");
    let ignored_users_event = EventFactory::new().ignored_user_list([ignored_user.to_owned()]);

    server
        .mock_sync()
        .ok_and_run(&session.client, move |builder| {
            builder.add_global_account_data(ignored_users_event);
        })
        .await;

    let first_event = tokio::time::timeout(
        Duration::from_secs(2),
        recv_ignored_users_changed(&mut events),
    )
    .await
    .expect("active ignored-user watcher emits an event");
    assert!(matches!(
        first_event,
        AppEvent::IgnoredUsersChanged {
            client_id,
            user_ids,
        } if client_id == CLIENT_ID && user_ids == [ignored_user.to_owned()]
    ));
    assert!(
        tokio::time::timeout(
            Duration::from_millis(500),
            recv_ignored_users_changed(&mut events),
        )
        .await
        .is_err(),
        "only the replacement sync generation may watch ignored users"
    );

    assert!(first.clone().start().await.is_err());
    tokio::time::timeout(Duration::from_secs(2), async {
        current.stop().await;
        current.stop().await;
    })
    .await
    .expect("repeated sync stop remains non-blocking");

    let changed_user = user_id!("@changed:example.org");
    let changed_users_event = EventFactory::new().ignored_user_list([changed_user.to_owned()]);
    server
        .mock_sync()
        .ok_and_run(&session.client, move |builder| {
            builder.add_global_account_data(changed_users_event);
        })
        .await;
    assert!(
        tokio::time::timeout(
            Duration::from_millis(500),
            recv_ignored_users_changed(&mut events),
        )
        .await
        .is_err(),
        "stopped sync generations must abort ignored-user watchers"
    );
    Ok(())
}
